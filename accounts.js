// Accounts for the hosted app: people, their sign-in, and the workspaces they belong to.
// A workspace is one creator's channel; its data is a database file of its own (see db.js).
// This module has its own small database, data/accounts.db, which never holds channel data.
//
// Sign-in: email and password (scrypt, verified by an emailed link, reset by email) or Google.
// Sessions are random tokens in an HttpOnly cookie; only their SHA-256 is stored.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { dataRoot, openWorkspace, closeWorkspace, withWorkspace } from './db.js';
import { sendMail } from './mail.js';
import { syncWorkspace } from './library.js';

const scrypt = promisify(scryptCb);
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

export const PUBLIC_URL = (process.env.CUTLIST_PUBLIC_URL || `http://localhost:${Number(process.env.PORT) || 4321}`).replace(/\/+$/, '');
const SECURE = PUBLIC_URL.startsWith('https://');
const SESSION_DAYS = 30;
export const COOKIE = SECURE ? '__Host-cutlist' : 'cutlist_session';

export const adb = new DatabaseSync(process.env.CUTLIST_ACCOUNTS_DB || join(dataRoot, 'accounts.db'));
adb.exec(`
  PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS users (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    email             TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name              TEXT NOT NULL DEFAULT '',
    password_hash     TEXT,                -- null: signs in with Google only
    email_verified_at TEXT,
    google_sub        TEXT UNIQUE,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    last_login_at     TEXT
  );
  CREATE TABLE IF NOT EXISTS workspaces (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS memberships (
    workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role         TEXT NOT NULL DEFAULT 'owner',   -- owner | editor
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash   TEXT PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id INTEGER REFERENCES workspaces(id) ON DELETE SET NULL,
    expires_at   INTEGER NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
  -- Links sent by email: kind is verify | reset. One use each.
  CREATE TABLE IF NOT EXISTS email_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at    TEXT
  );
  -- Hosted AI use per person per day, for the daily limit.
  CREATE TABLE IF NOT EXISTS ai_usage (
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day      TEXT NOT NULL,
    messages INTEGER NOT NULL DEFAULT 0,
    tokens   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
  );
  -- Server-wide settings admins change in /admin: allowed_emails (JSON list), ai_daily_messages.
  CREATE TABLE IF NOT EXISTS server_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);
if (!adb.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'is_admin')) {
  adb.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
}

const sha = (s) => createHash('sha256').update(s).digest('hex');
const now = () => Date.now();
const userRow = adb.prepare('SELECT * FROM users WHERE id = ?');
const byEmail = adb.prepare('SELECT * FROM users WHERE email = ?');
export const publicUser = (u) => u && ({ id: u.id, email: u.email, name: u.name, verified: !!u.email_verified_at, has_password: !!u.password_hash, google: !!u.google_sub, is_admin: isAdmin(u) });

// ---------- admins and server settings ----------

// CUTLIST_ADMIN_EMAILS (comma-separated) are always admins; admins can make others admins in /admin.
const ADMIN_EMAILS = String(process.env.CUTLIST_ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
export const adminFromEnv = (u) => !!u && ADMIN_EMAILS.includes(String(u.email).toLowerCase());
export const isAdmin = (u) => !!u && (!!u.is_admin || adminFromEnv(u));

const getSetting = (key) => adb.prepare('SELECT value FROM server_settings WHERE key = ?').get(key)?.value;
const setSetting = (key, value) => adb.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));

// Who may sign up. Starts as CUTLIST_ALLOWED_EMAILS; admins edit it in /admin. Empty: anyone.
const envList = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
if (getSetting('allowed_emails') === undefined) setSetting('allowed_emails', JSON.stringify(envList(process.env.CUTLIST_ALLOWED_EMAILS)));
export const allowedEmails = () => { try { return JSON.parse(getSetting('allowed_emails') || '[]'); } catch { return []; } };
// Assistant messages per person per day. Starts as CUTLIST_AI_DAILY_MESSAGES (default 40).
export const aiDaily = () => Number(getSetting('ai_daily_messages')) || Number(process.env.CUTLIST_AI_DAILY_MESSAGES) || 40;

// The Google client that connects each workspace's YouTube channel. Admins set it in /admin;
// until then it is the Google sign-in client from .env (GOOGLE_CLIENT_ID / _SECRET).
export function youtubeClient() {
  const id = getSetting('youtube_client_id') || '';
  const secret = getSetting('youtube_client_secret') || '';
  return id && secret ? { id, secret, from: 'admin' } : { id: GOOGLE.id, secret: GOOGLE.secret, from: GOOGLE.id ? 'env' : '' };
}
const youtubeSettings = () => {
  const c = youtubeClient();
  return { client_id: c.id, secret_hint: c.secret ? `…${c.secret.slice(-4)}` : '', from: c.from,
    redirect_uri: `${PUBLIC_URL}/api/youtube/callback`, origin: PUBLIC_URL };
};

export function serverSettings() {
  return { allowed_emails: allowedEmails(), ai_daily: aiDaily(), youtube: youtubeSettings() };
}
export function saveServerSettings(body) {
  if ('allowed_emails' in body) {
    const raw = Array.isArray(body.allowed_emails) ? body.allowed_emails : String(body.allowed_emails ?? '').split(/[\s,;]+/);
    const list = [...new Set(raw.map((s) => String(s).trim().toLowerCase()).filter(Boolean))];
    for (const e of list) validEmail(e);
    setSetting('allowed_emails', JSON.stringify(list));
  }
  if ('ai_daily' in body) {
    const n = Math.floor(Number(body.ai_daily));
    if (!(n >= 1 && n <= 10000)) throw bad('Daily messages must be between 1 and 10000');
    setSetting('ai_daily_messages', n);
  }
  if (body.youtube_reset) {
    adb.prepare("DELETE FROM server_settings WHERE key IN ('youtube_client_id', 'youtube_client_secret')").run();
  } else if ('youtube_client_id' in body) {
    const id = String(body.youtube_client_id ?? '').trim();
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(id)) throw bad('The client ID ends in .apps.googleusercontent.com');
    // An empty secret keeps the saved one, when the client is the same.
    const saved = getSetting('youtube_client_id') === id ? getSetting('youtube_client_secret') : '';
    const secret = String(body.youtube_client_secret ?? '').trim() || saved;
    if (!secret) throw bad('Paste the client secret too');
    setSetting('youtube_client_id', id);
    setSetting('youtube_client_secret', secret);
  }
  return serverSettings();
}

// ---------- passwords ----------

const N = 16384;
export async function hashPassword(pw) {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, 64, { N, r: 8, p: 1 });
  return `scrypt$${N}$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
}
export async function checkPassword(pw, stored) {
  const [alg, n, r, p, salt, key] = String(stored || '').split('$');
  if (alg !== 'scrypt') return false;
  const want = Buffer.from(key, 'base64');
  const got = await scrypt(pw, Buffer.from(salt, 'base64'), want.length, { N: Number(n), r: Number(r), p: Number(p) });
  return timingSafeEqual(want, got);
}
// Spend the same time on an unknown email as on a wrong password, so neither gives the other away.
const DUMMY = await hashPassword(randomBytes(12).toString('hex'));

function validEmail(e) {
  const s = String(e ?? '').trim().toLowerCase();
  if (s.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw bad('Enter a valid email address');
  return s;
}
function validPassword(p) {
  const s = String(p ?? '');
  if (s.length < 10) throw bad('Use at least 10 characters for the password');
  if (s.length > 200) throw bad('That password is too long');
  return s;
}

// ---------- rate limits (per server process) ----------

const hits = new Map();
export function limit(key, max, windowMs) {
  const t = now();
  const list = (hits.get(key) || []).filter((x) => t - x < windowMs);
  if (list.length >= max) throw bad('Too many attempts. Wait a few minutes and try again.', 429);
  list.push(t);
  hits.set(key, list);
  if (hits.size > 10000) for (const [k, v] of hits) if (!v.some((x) => t - x < windowMs)) hits.delete(k);
}

// ---------- workspaces ----------

export const workspaceDir = (id) => join(dataRoot, 'workspaces', String(Number(id)));
export const workspaceStore = (id) => openWorkspace(workspaceDir(id));

export function createWorkspace(userId, name) {
  const id = Number(adb.prepare('INSERT INTO workspaces (name) VALUES (?)').run(String(name).slice(0, 80) || 'My channel').lastInsertRowid);
  adb.prepare("INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, 'owner')").run(id, userId);
  syncWorkspace(workspaceStore(id)); // creates the database, with the shared styles, tags and strategies
  return id;
}

export const workspacesOf = (userId) => adb.prepare(`
  SELECT w.id, w.name, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
  WHERE m.user_id = ? ORDER BY w.created_at, w.id`).all(userId);

export const membership = (userId, wsId) =>
  adb.prepare('SELECT role FROM memberships WHERE user_id = ? AND workspace_id = ?').get(userId, wsId)?.role ?? null;

/** Run fn once for every workspace, with its database selected (for background jobs). */
export async function forEachWorkspace(fn) {
  for (const { id } of adb.prepare('SELECT id FROM workspaces ORDER BY id').all()) {
    try { await withWorkspace(workspaceStore(id), () => fn(id), { workspaceId: id }); }
    catch (e) { console.error(`[workspace ${id}]`, e.message); }
  }
}

// ---------- sessions ----------

function startSession(userId, wsId = null) {
  const token = randomBytes(32).toString('base64url');
  const ws = wsId && membership(userId, wsId) ? wsId : workspacesOf(userId)[0]?.id ?? null;
  adb.prepare('INSERT INTO sessions (token_hash, user_id, workspace_id, expires_at) VALUES (?, ?, ?, ?)')
    .run(sha(token), userId, ws, now() + SESSION_DAYS * 864e5);
  adb.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(userId);
  return token;
}

export const sessionCookie = (token) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${SECURE ? '; Secure' : ''}`;
export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${SECURE ? '; Secure' : ''}`;

const readCookie = (req) => {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return null;
};

/** The signed-in person for a request: { user, session, workspace, role } or null. */
export function sessionFor(req) {
  const token = readCookie(req);
  if (!token) return null;
  const s = adb.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(sha(token));
  if (!s || s.expires_at < now()) return null;
  const user = userRow.get(s.user_id);
  if (!user) return null;
  let wsId = s.workspace_id;
  let role = wsId ? membership(user.id, wsId) : null;
  if (!role) { // removed from that workspace, or it was deleted: fall back to another one
    wsId = workspacesOf(user.id)[0]?.id ?? null;
    role = wsId ? membership(user.id, wsId) : null;
    adb.prepare('UPDATE sessions SET workspace_id = ? WHERE token_hash = ?').run(wsId, s.token_hash);
  }
  const workspace = wsId ? adb.prepare('SELECT id, name FROM workspaces WHERE id = ?').get(wsId) : null;
  return { user, tokenHash: s.token_hash, workspace, role };
}

const endSessions = (userId, exceptHash = '') => adb.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, exceptHash);

// ---------- email links ----------

async function emailLink(user, kind) {
  const token = randomBytes(32).toString('base64url');
  const hours = kind === 'reset' ? 1 : 48;
  adb.prepare("UPDATE email_tokens SET used_at = datetime('now') WHERE user_id = ? AND kind = ? AND used_at IS NULL").run(user.id, kind);
  adb.prepare('INSERT INTO email_tokens (token_hash, user_id, kind, expires_at) VALUES (?, ?, ?, ?)').run(sha(token), user.id, kind, now() + hours * 36e5);
  const link = `${PUBLIC_URL}/login.html#${kind}=${token}`;
  if (kind === 'verify') {
    await sendMail({ to: user.email, subject: 'Confirm your email for Cutlist',
      text: `Hi${user.name ? ` ${user.name}` : ''},\n\nConfirm this is your email address for Cutlist:\n${link}\n\nThe link works for 48 hours. If you did not sign up, ignore this email.\n` });
  } else {
    await sendMail({ to: user.email, subject: 'Reset your Cutlist password',
      text: `Someone asked to reset the password for this email on Cutlist.\n\nChoose a new password here:\n${link}\n\nThe link works for one hour. If it was not you, ignore this email: your password stays as it is.\n` });
  }
}

function useToken(token, kind) {
  const row = adb.prepare('SELECT * FROM email_tokens WHERE token_hash = ? AND kind = ?').get(sha(String(token || '')), kind);
  if (!row || row.used_at || row.expires_at < now()) throw bad(kind === 'reset' ? 'This reset link has expired or was already used. Ask for a new one.' : 'This confirmation link has expired or was already used.');
  adb.prepare("UPDATE email_tokens SET used_at = datetime('now') WHERE token_hash = ?").run(row.token_hash);
  return userRow.get(row.user_id);
}

// ---------- sign-up and sign-in ----------

// CUTLIST_ALLOWED_EMAILS (comma-separated) closes sign-up to everyone else, for a private server.
// People who already have an account can still sign in.
// (Admins edit the list in /admin; it starts from CUTLIST_ALLOWED_EMAILS.)
function mayJoin(email) {
  const allowed = allowedEmails();
  if (allowed.length && !allowed.includes(email)) throw bad('Sign-up is closed on this server', 403);
}

export async function signUp({ email, password, name }) {
  const e = validEmail(email);
  mayJoin(e);
  const pw = validPassword(password);
  const nm = String(name ?? '').trim().slice(0, 80);
  if (byEmail.get(e)) throw bad('There is already an account with this email. Sign in, or reset the password.', 409);
  const hash = await hashPassword(pw);
  const id = Number(adb.prepare('INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?)').run(e, nm, hash).lastInsertRowid);
  createWorkspace(id, nm ? `${nm}'s channel` : 'My channel');
  await emailLink(userRow.get(id), 'verify').catch((err) => console.error('[mail]', err.message));
  return { user: userRow.get(id), token: startSession(id) };
}

export async function signIn({ email, password }) {
  const e = String(email ?? '').trim().toLowerCase();
  const u = byEmail.get(e);
  const ok = await checkPassword(String(password ?? ''), u?.password_hash || DUMMY);
  if (!u || !u.password_hash || !ok) {
    throw bad(u && !u.password_hash ? 'This account signs in with Google. Use “Continue with Google”, or reset the password to add one.' : 'Wrong email or password', 401);
  }
  return { user: u, token: startSession(u.id) };
}

export async function forgotPassword({ email }) {
  const u = byEmail.get(String(email ?? '').trim().toLowerCase());
  if (u) await emailLink(u, 'reset');
  // Same answer either way, so the form does not reveal who has an account.
  return { ok: true };
}

export async function resetPassword({ token, password }) {
  const pw = validPassword(password);
  const u = useToken(token, 'reset');
  adb.prepare("UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, datetime('now')) WHERE id = ?").run(await hashPassword(pw), u.id);
  endSessions(u.id); // signed out everywhere else
  return { user: userRow.get(u.id), token: startSession(u.id) };
}

export function verifyEmail({ token }) {
  const u = useToken(token, 'verify');
  adb.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, datetime('now')) WHERE id = ?").run(u.id);
  return userRow.get(u.id);
}

export async function resendVerification(user) {
  if (user.email_verified_at) return { ok: true, already: true };
  await emailLink(user, 'verify');
  return { ok: true };
}

export async function changePassword(user, tokenHash, { current, password }) {
  const pw = validPassword(password);
  if (user.password_hash && !(await checkPassword(String(current ?? ''), user.password_hash))) throw bad('The current password is wrong', 401);
  adb.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(pw), user.id);
  endSessions(user.id, tokenHash);
  return { ok: true };
}

export function signOut(tokenHash) {
  adb.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

export function switchWorkspace(user, tokenHash, wsId) {
  if (!membership(user.id, Number(wsId))) throw bad('You are not in that workspace', 403);
  adb.prepare('UPDATE sessions SET workspace_id = ? WHERE token_hash = ?').run(Number(wsId), tokenHash);
}

export function renameWorkspace(user, wsId, name) {
  if (membership(user.id, wsId) !== 'owner') throw bad('Only the owner can rename the workspace', 403);
  const n = String(name ?? '').trim();
  if (!n) throw bad('Give it a name');
  adb.prepare('UPDATE workspaces SET name = ? WHERE id = ?').run(n.slice(0, 80), wsId);
}

/** Delete the account, and every workspace it alone owns, files and all. */
export async function deleteAccount(user, { password }) {
  if (user.password_hash && !(await checkPassword(String(password ?? ''), user.password_hash))) throw bad('The password is wrong', 401);
  return removeUser(user);
}

function removeUser(user) {
  const owned = adb.prepare(`
    SELECT m.workspace_id AS id FROM memberships m WHERE m.user_id = ? AND m.role = 'owner'
      AND NOT EXISTS (SELECT 1 FROM memberships o WHERE o.workspace_id = m.workspace_id AND o.user_id != m.user_id AND o.role = 'owner')`).all(user.id);
  for (const { id } of owned) {
    closeWorkspace(workspaceDir(id));
    rmSync(workspaceDir(id), { recursive: true, force: true });
    adb.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
  }
  adb.prepare('DELETE FROM users WHERE id = ?').run(user.id);
  return { ok: true, deleted_workspaces: owned.length };
}

// ---------- Google sign-in ----------

export const GOOGLE = { id: process.env.GOOGLE_CLIENT_ID || '', secret: process.env.GOOGLE_CLIENT_SECRET || '' };
export const googleEnabled = () => !!(GOOGLE.id && GOOGLE.secret);
const googlePending = new Map(); // state → { verifier, nonce, at }
const googleRedirect = () => `${PUBLIC_URL}/api/auth/google/callback`;

export function googleStartUrl() {
  if (!googleEnabled()) throw bad('Google sign-in is not set up on this server', 404);
  const state = randomBytes(16).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  const verifier = randomBytes(32).toString('base64url');
  for (const [k, v] of googlePending) if (now() - v.at > 600000) googlePending.delete(k);
  googlePending.set(state, { verifier, nonce, at: now() });
  const q = new URLSearchParams({
    client_id: GOOGLE.id, redirect_uri: googleRedirect(), response_type: 'code', scope: 'openid email profile',
    state, nonce, prompt: 'select_account',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

// The ID token comes straight from Google's token endpoint over TLS, so its claims can be read
// without checking the signature (OpenID Connect Core 3.1.3.7); the claims are still checked.
export function readIdToken(idToken, nonce) {
  const part = String(idToken || '').split('.')[1];
  if (!part) throw bad('Google sent no ID token');
  const c = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(c.iss)) throw bad('That sign-in did not come from Google');
  if (c.aud !== GOOGLE.id) throw bad('That sign-in was for another app');
  if (!c.exp || c.exp * 1000 < now()) throw bad('That sign-in expired. Try again.');
  if (c.nonce !== nonce) throw bad('That sign-in could not be matched. Try again.');
  if (!c.email || !c.email_verified) throw bad('Your Google account has no confirmed email address');
  return { sub: String(c.sub), email: String(c.email).toLowerCase(), name: String(c.name || '') };
}

/** Find or create the person for a Google identity. */
export function userForGoogle({ sub, email, name }) {
  let u = adb.prepare('SELECT * FROM users WHERE google_sub = ?').get(sub);
  if (u) return u;
  u = byEmail.get(email);
  if (u) {
    // Same email, already an account. Google has confirmed the address belongs to this person.
    // If the account's own email was never confirmed, whoever made it may not own the address:
    // drop its password and sessions so only the address owner can get in.
    if (!u.email_verified_at) {
      adb.prepare('UPDATE users SET password_hash = NULL WHERE id = ?').run(u.id);
      endSessions(u.id);
    }
    adb.prepare("UPDATE users SET google_sub = ?, email_verified_at = COALESCE(email_verified_at, datetime('now')), name = CASE WHEN name = '' THEN ? ELSE name END WHERE id = ?").run(sub, name, u.id);
    return userRow.get(u.id);
  }
  mayJoin(email);
  const id = Number(adb.prepare("INSERT INTO users (email, name, google_sub, email_verified_at) VALUES (?, ?, ?, datetime('now'))").run(email, name, sub).lastInsertRowid);
  createWorkspace(id, name ? `${name}'s channel` : 'My channel');
  return userRow.get(id);
}

export async function googleCallback(url) {
  const p = googlePending.get(url.searchParams.get('state'));
  if (!p) throw bad('That sign-in expired. Try again.');
  googlePending.delete(url.searchParams.get('state'));
  if (url.searchParams.get('error')) throw bad(`Google said: ${url.searchParams.get('error')}`);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(20000),
    body: new URLSearchParams({ code: url.searchParams.get('code') || '', client_id: GOOGLE.id, client_secret: GOOGLE.secret,
      redirect_uri: googleRedirect(), grant_type: 'authorization_code', code_verifier: p.verifier }),
  });
  const t = await res.json().catch(() => ({}));
  if (!res.ok) throw bad(`Google said: ${t.error_description || t.error || res.status}`);
  const u = userForGoogle(readIdToken(t.id_token, p.nonce));
  return { user: u, token: startSession(u.id) };
}

// ---------- hosted AI allowance ----------

const today = () => new Date().toISOString().slice(0, 10);
export const aiUsedToday = (userId) => adb.prepare('SELECT messages, tokens FROM ai_usage WHERE user_id = ? AND day = ?').get(userId, today()) ?? { messages: 0, tokens: 0 };
export function takeAiMessage(userId) {
  const daily = aiDaily();
  if (aiUsedToday(userId).messages >= daily) throw bad(`You've used today's ${daily} assistant messages. It resets at midnight UTC.`, 429);
  adb.prepare('INSERT INTO ai_usage (user_id, day, messages) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET messages = messages + 1').run(userId, today());
}
export function addAiTokens(userId, n) {
  if (!n) return;
  adb.prepare('INSERT INTO ai_usage (user_id, day, tokens) VALUES (?, ?, ?) ON CONFLICT(user_id, day) DO UPDATE SET tokens = tokens + ?').run(userId, today(), n, n);
}

export { userRow };

// ---------- users, for admins ----------

const adminView = (u) => ({
  ...publicUser(u), admin_from_env: adminFromEnv(u), created_at: u.created_at, last_login_at: u.last_login_at,
  workspaces: workspacesOf(u.id).map((w) => w.name),
});

export const listUsers = () => adb.prepare('SELECT * FROM users ORDER BY created_at, id').all().map(adminView);

const userOr404 = (id) => userRow.get(Number(id)) ?? (() => { throw bad('That user no longer exists', 404); })();
const adminCount = () => adb.prepare('SELECT * FROM users').all().filter(isAdmin).length;

/** An admin adds someone: confirmed already, with a password the admin gives them, and a workspace. */
export async function adminCreateUser({ email, name, password, is_admin }) {
  const e = validEmail(email);
  if (byEmail.get(e)) throw bad('There is already an account with this email', 409);
  const nm = String(name ?? '').trim().slice(0, 80);
  const hash = await hashPassword(validPassword(password));
  const id = Number(adb.prepare("INSERT INTO users (email, name, password_hash, email_verified_at, is_admin) VALUES (?, ?, ?, datetime('now'), ?)")
    .run(e, nm, hash, is_admin ? 1 : 0).lastInsertRowid);
  createWorkspace(id, nm ? `${nm}'s channel` : 'My channel');
  return adminView(userRow.get(id));
}

export async function adminUpdateUser(id, body, actor) {
  const u = userOr404(id);
  const email = body.email !== undefined ? validEmail(body.email) : u.email;
  if (email !== u.email && byEmail.get(email)) throw bad('There is already an account with this email', 409);
  const name = body.name !== undefined ? String(body.name).trim().slice(0, 80) : u.name;
  let admin = body.is_admin !== undefined ? (body.is_admin ? 1 : 0) : u.is_admin;
  if (!admin && isAdmin(u) && !adminFromEnv(u)) {
    if (u.id === actor.id) throw bad("You can't remove your own admin rights");
    if (adminCount() <= 1) throw bad('Keep at least one admin');
  }
  adb.prepare('UPDATE users SET email = ?, name = ?, is_admin = ? WHERE id = ?').run(email, name, admin, u.id);
  if (body.password) {
    adb.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(validPassword(body.password)), u.id);
    if (u.id !== actor.id) endSessions(u.id); // signed out everywhere with the old password
  }
  return adminView(userRow.get(u.id));
}

export function adminDeleteUser(id, actor) {
  const u = userOr404(id);
  if (u.id === actor.id) throw bad("You can't delete your own account here. Use Settings → Account.");
  if (isAdmin(u) && adminCount() <= 1) throw bad('Keep at least one admin');
  return removeUser(u);
}
