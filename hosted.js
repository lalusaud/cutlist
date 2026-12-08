// The hosted app's front door. Every request passes through here first: it is answered as a
// sign-in request, refused, or run as the signed-in person with their workspace's database
// selected (see db.js). Locally none of this runs.
import { timingSafeEqual } from 'node:crypto';
import { extname } from 'node:path';
import { withWorkspace, INTERNAL_KEY } from './db.js';
import * as A from './accounts.js';
import { setHostedClient } from './youtube.js';
import { libraryStore, ensureLibrary, syncWorkspace } from './library.js';

setHostedClient(A.youtubeClient);

const PUBLIC_ORIGIN = new URL(A.PUBLIC_URL).origin;
// Files anyone may load: the sign-in page and what it needs.
const PUBLIC_FILES = new Set(['/login.html', '/login.js', '/styles.css', '/icons.js', '/favicon.ico', '/favicon.svg']);
// Endpoints that only make sense on the creator's own Mac.
const LOCAL_ONLY = [
  ['POST', /^\/api\/videos\/[^/]+\/open$/],          // open the folder in Finder
  ['POST', /^\/api\/styles\/[^/]+\/reveal$/],        // show the theme file in Finder
  ['POST', /^\/api\/notify\/(test|check)$/],         // macOS notifications
  ['PUT', /^\/api\/ai\/settings$/],                  // a folder on this computer for the assistant
  ['PUT', /^\/api\/youtube\/client$/],               // the hosted app has its own Google client
];

// Shared things only admins change (see library.js). Changes run against the library, then
// reach every workspace.
const LIBRARY_WRITE = /^\/api\/(tags|styles|strategies)(\/|$)/;
const PROVIDER_WRITE = /^\/api\/ai\/providers(\/|$)/;
const READS = new Set(['GET', 'HEAD']);

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
};
const redirect = (res, to, headers = {}) => { res.writeHead(302, { Location: to, 'Cache-Control': 'no-store', ...headers }); res.end(); };

async function readJson(req) {
  let raw = '';
  for await (const c of req) { raw += c; if (raw.length > 1e5) throw Object.assign(new Error('Request too large'), { status: 413 }); }
  try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

const clientIp = (req) => (process.env.CUTLIST_TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '') || req.socket.remoteAddress || '';
const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

// A page on another site must not be able to make a signed-in browser change anything here.
function crossSite(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return false;
  const origin = req.headers.origin;
  if (origin) return origin !== PUBLIC_ORIGIN;
  return req.headers['sec-fetch-site'] === 'cross-site';
}

// The assistant's calls to the app's own API: loopback only, carrying this process's secret.
function internalCaller(req) {
  const key = String(req.headers['x-cutlist-internal'] || '');
  if (!key || !isLoopback(req)) return null;
  const a = Buffer.from(key);
  const b = Buffer.from(INTERNAL_KEY);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const user = A.userRow.get(Number(req.headers['x-cutlist-user']));
  const wsId = Number(req.headers['x-cutlist-workspace']);
  const role = user && A.membership(user.id, wsId);
  if (!role) return null;
  const workspace = A.adb.prepare('SELECT id, name FROM workspaces WHERE id = ?').get(wsId);
  return { user, workspace, role, tokenHash: null };
}

function me(s) {
  return {
    mode: 'hosted',
    user: A.publicUser(s.user),
    workspace: s.workspace ? { ...s.workspace, role: s.role } : null,
    workspaces: A.workspacesOf(s.user.id),
    ai: { daily: A.aiDaily(), used: A.aiUsedToday(s.user.id).messages },
    google: A.googleEnabled(),
  };
}

// Sign-in routes that work without a session.
async function publicAuth(req, res, url) {
  const p = url.pathname;
  const ip = clientIp(req);
  if (req.method === 'GET' && p === '/api/auth/config') return json(res, 200, { mode: 'hosted', google: A.googleEnabled() });
  if (req.method === 'GET' && p === '/api/auth/google/start') return redirect(res, A.googleStartUrl());
  if (req.method === 'GET' && p === '/api/auth/google/callback') {
    try {
      const { token } = await A.googleCallback(url);
      return redirect(res, '/', { 'Set-Cookie': A.sessionCookie(token) });
    } catch (e) {
      return redirect(res, `/login.html#error=${encodeURIComponent(e.message)}`);
    }
  }
  if (req.method !== 'POST') return false;
  const routes = {
    '/api/auth/signup': async (b) => { A.limit(`signup:${ip}`, 10, 3600e3); return A.signUp(b); },
    '/api/auth/login': async (b) => { A.limit(`login:${ip}`, 30, 900e3); A.limit(`login:${String(b.email).toLowerCase()}`, 10, 900e3); return A.signIn(b); },
    '/api/auth/forgot': async (b) => { A.limit(`forgot:${ip}`, 5, 3600e3); A.limit(`forgot:${String(b.email).toLowerCase()}`, 3, 3600e3); return A.forgotPassword(b); },
    '/api/auth/reset': async (b) => { A.limit(`reset:${ip}`, 20, 3600e3); return A.resetPassword(b); },
    '/api/auth/verify': async (b) => { A.limit(`verify:${ip}`, 30, 3600e3); return { verified: !!A.verifyEmail(b) }; },
  };
  const fn = routes[p];
  if (!fn) return false;
  const out = await fn(await readJson(req));
  if (out?.token) return json(res, 200, { user: A.publicUser(out.user) }, { 'Set-Cookie': A.sessionCookie(out.token) });
  return json(res, 200, out);
}

// Sign-in routes for someone already signed in.
async function signedInAuth(req, res, url, s) {
  const p = url.pathname;
  const m = req.method;
  if (m === 'GET' && p === '/api/auth/me') return json(res, 200, me(s));
  if (m !== 'POST' && m !== 'PUT') return false;
  const b = await readJson(req);
  if (p === '/api/auth/logout') { A.signOut(s.tokenHash); return json(res, 200, { ok: true }, { 'Set-Cookie': A.clearCookie() }); }
  if (p === '/api/auth/resend-verification') { A.limit(`resend:${s.user.id}`, 3, 3600e3); return json(res, 200, await A.resendVerification(s.user)); }
  if (p === '/api/auth/password') { A.limit(`pw:${s.user.id}`, 10, 3600e3); return json(res, 200, await A.changePassword(s.user, s.tokenHash, b)); }
  if (p === '/api/auth/workspace' && m === 'POST') { A.switchWorkspace(s.user, s.tokenHash, b.id); return json(res, 200, { ok: true }); }
  if (p === '/api/auth/workspace' && m === 'PUT') { A.renameWorkspace(s.user, s.workspace?.id, b.name); return json(res, 200, me(A.sessionFor(req))); }
  if (p === '/api/auth/delete-account') {
    A.limit(`delete:${s.user.id}`, 5, 3600e3);
    const r = await A.deleteAccount(s.user, b);
    return json(res, 200, r, { 'Set-Cookie': A.clearCookie() });
  }
  return false;
}

// /admin's own endpoints: people, and who may sign up / how much the assistant may be used.
async function adminRoutes(req, res, url, s) {
  const p = url.pathname;
  const m = req.method;
  const user = p.match(/^\/api\/admin\/users\/(\d+)$/);
  if (m === 'GET' && p === '/api/admin/users') return json(res, 200, A.listUsers());
  if (m === 'POST' && p === '/api/admin/users') return json(res, 201, await A.adminCreateUser(await readJson(req)));
  if (m === 'PUT' && user) return json(res, 200, await A.adminUpdateUser(user[1], await readJson(req), s.user));
  if (m === 'DELETE' && user) return json(res, 200, A.adminDeleteUser(user[1], s.user));
  if (m === 'GET' && p === '/api/admin/settings') return json(res, 200, A.serverSettings());
  if (m === 'PUT' && p === '/api/admin/settings') return json(res, 200, A.saveServerSettings(await readJson(req)));
  return json(res, 404, { error: 'Not found' });
}

/** Copy the shared library into every workspace. */
export async function syncLibrary() {
  for (const { id } of A.adb.prepare('SELECT id FROM workspaces ORDER BY id').all()) {
    try { syncWorkspace(A.workspaceStore(id)); }
    catch (e) { console.error(`[library → workspace ${id}]`, e.message); }
  }
}

/** At start: make the library the first time (from the first workspace), then bring every workspace up to date. */
export function startLibrary() {
  const first = A.adb.prepare('SELECT id FROM workspaces ORDER BY id LIMIT 1').get();
  if (ensureLibrary(first ? A.workspaceStore(first.id) : null)) console.log('Made the shared library' + (first ? ` from workspace ${first.id}` : ''));
  return syncLibrary();
}

/**
 * Handle a request on the hosted app. `next` runs the normal app (routes, media, static files)
 * and is only called with a signed-in person's workspace selected.
 */
export async function handleHosted(req, res, url, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  if (A.PUBLIC_URL.startsWith('https://')) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  const p = url.pathname;
  try {
    if (crossSite(req)) return json(res, 403, { error: 'Blocked: this request came from another site' });

    if (p.startsWith('/api/auth/') && await publicAuth(req, res, url) !== false) return;

    const s = internalCaller(req) || A.sessionFor(req);
    if (!s) {
      if (p.startsWith('/api/') || p.startsWith('/media/')) return json(res, 401, { error: 'Sign in first' });
      if (PUBLIC_FILES.has(p)) return next(req, res, url);
      // Back to the page they asked for once they're in.
      const back = p + url.search;
      return redirect(res, back === '/' ? '/login.html' : `/login.html?next=${encodeURIComponent(back)}`);
    }
    if (p.startsWith('/api/auth/') && await signedInAuth(req, res, url, s) !== false) return;

    if (LOCAL_ONLY.some(([m, re]) => m === req.method && re.test(p))) {
      return json(res, 404, { error: 'This only works in Cutlist on your own computer' });
    }
    const admin = A.isAdmin(s.user);
    if (p.startsWith('/api/admin/')) {
      if (!admin) return json(res, 403, { error: 'Only admins can do this' });
      return await adminRoutes(req, res, url, s);
    }
    if (!s.workspace) return json(res, 403, { error: 'You are not in any workspace' });
    const ctx = { user: s.user, workspace: s.workspace, role: s.role, tokenHash: s.tokenHash };
    if (!READS.has(req.method) && (LIBRARY_WRITE.test(p) || PROVIDER_WRITE.test(p))) {
      if (!admin) return json(res, 403, { error: 'Only admins can change this. Ask an admin to do it in Admin.' });
      await withWorkspace(libraryStore(), () => next(req, res, url), ctx);
      if (res.statusCode < 400) await syncLibrary();
      return;
    }
    // Static files carry no channel data; everything else runs inside the workspace.
    if (!p.startsWith('/api/') && !p.startsWith('/media/') && extname(p) && PUBLIC_FILES.has(p)) return next(req, res, url);
    return withWorkspace(A.workspaceStore(s.workspace.id), () => next(req, res, url), ctx);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    return json(res, status, { error: e.message || 'Server error' });
  }
}

export const startForEachWorkspace = A.forEachWorkspace;
