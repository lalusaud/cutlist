// Admins: only they change styles, tags, strategies, AI providers, people and who may sign up.
// What they change is shared, and reaches every workspace.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const data = mkdtempSync(join(tmpdir(), 'cutlist-admin-test-'));
const PORT = 5000 + Math.floor(Math.random() * 400);
const B = `http://localhost:${PORT}`;
let server;

before(async () => {
  server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, CUTLIST_MODE: 'hosted', CUTLIST_DATA: data, PORT: String(PORT), HOST: '127.0.0.1',
      CUTLIST_PUBLIC_URL: B, CUTLIST_NO_YOUTUBE_SYNC: '1', CUTLIST_NO_REMINDERS: '1', RESEND_API_KEY: '', GOOGLE_CLIENT_ID: '', CUTLIST_DB: '',
      CUTLIST_ADMIN_EMAILS: 'boss@example.test', CUTLIST_ALLOWED_EMAILS: '', CUTLIST_AI_BASE_URL: '', CUTLIST_AI_MODEL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 10000);
    server.stdout.on('data', (d) => { if (String(d).includes('listening')) { clearTimeout(t); resolve(); } });
    server.stderr.on('data', (d) => process.stderr.write(d));
  });
});

after(() => {
  server?.kill();
  rmSync(data, { recursive: true, force: true });
});

function browser() {
  let cookie = '';
  return async (method, path, body) => {
    const res = await fetch(B + path, {
      method, redirect: 'manual',
      headers: { Origin: B, ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
}

const boss = browser();
const ann = browser();

test('admins come from CUTLIST_ADMIN_EMAILS; others are not admins', async () => {
  assert.equal((await boss('POST', '/api/auth/signup', { email: 'boss@example.test', password: 'boss-password-1' })).status, 200);
  assert.equal((await ann('POST', '/api/auth/signup', { email: 'ann@example.test', password: 'ann-password-12' })).status, 200);
  assert.equal((await boss('GET', '/api/auth/me')).json.user.is_admin, true);
  assert.equal((await ann('GET', '/api/auth/me')).json.user.is_admin, false);
});

test('only admins change shared things or use /api/admin', async () => {
  assert.equal((await ann('POST', '/api/tags', { name: 'Mine', color: '#123456' })).status, 403);
  assert.equal((await ann('POST', '/api/styles', { name: 'Mine', format: 'video', theme: {} })).status, 403);
  assert.equal((await ann('POST', '/api/strategies', { name: 'Mine' })).status, 403);
  assert.equal((await ann('POST', '/api/ai/providers', { name: 'x', base_url: 'http://x', model: 'm' })).status, 403);
  assert.equal((await ann('GET', '/api/admin/users')).status, 403);
  assert.equal((await ann('GET', '/api/tags')).status, 200, 'everyone can still read them');
});

test("an admin's changes reach every workspace, with the same ids", async () => {
  const tag = await boss('POST', '/api/tags', { name: 'Livestream', color: '#ff0000' });
  assert.equal(tag.status, 201, tag.text);
  const annTag = (await ann('GET', '/api/tags')).json.find((t) => t.name === 'Livestream');
  assert.equal(annTag?.id, tag.json.id);

  const style = await boss('POST', '/api/styles', { name: 'Shared look', format: 'video', theme: { bg: '#000000' } });
  assert.equal(style.status, 201, style.text);
  const annStyle = (await ann('GET', `/api/styles/${style.json.id}`)).json;
  assert.equal(annStyle.name, 'Shared look');
  assert.equal(annStyle.theme.bg, '#000000', 'the theme file is shared too');

  // Ann's video uses the shared tag; renaming it keeps the link, deleting it drops it.
  const v = (await ann('POST', '/api/videos', { title: 'Ann video', tag_ids: [tag.json.id] })).json;
  assert.equal((await boss('PUT', `/api/tags/${tag.json.id}`, { name: 'Live', color: '#ff0000' })).status, 200);
  assert.deepEqual((await ann('GET', `/api/videos/${v.id}`)).json.tags.map((t) => t.name), ['Live']);
  assert.equal((await boss('DELETE', `/api/tags/${tag.json.id}`)).status, 200);
  assert.deepEqual((await ann('GET', `/api/videos/${v.id}`)).json.tags, []);

  const strategies = (await ann('GET', '/api/strategies')).json;
  assert.equal((await boss('DELETE', `/api/strategies/${strategies[0].id}`)).status, 200);
  assert.equal((await ann('GET', '/api/strategies')).json.length, strategies.length - 1);
});

test('AI providers are shared, and their keys never reach a workspace or the browser', async () => {
  const r = await boss('POST', '/api/ai/providers', { name: 'Spark', base_url: 'http://127.0.0.1:9/v1', model: 'qwen', api_key: 'sk-secret-1234' });
  assert.equal(r.status, 201, r.text);
  const [p] = (await ann('GET', '/api/ai/providers')).json;
  assert.equal(p.name, 'Spark');
  assert.equal(p.key_hint, '…1234');
  assert.ok(!JSON.stringify(p).includes('sk-secret'));
  assert.equal((await ann('POST', '/api/ai/chats', {})).status, 201, 'chats can point at the shared provider');
});

test('admins add, change and remove people', async () => {
  const made = await boss('POST', '/api/admin/users', { email: 'cara@example.test', name: 'Cara', password: 'cara-password-1' });
  assert.equal(made.status, 201, made.text);
  assert.equal(made.json.verified, true);
  const cara = browser();
  assert.equal((await cara('POST', '/api/auth/login', { email: 'cara@example.test', password: 'cara-password-1' })).status, 200);
  assert.ok((await cara('GET', '/api/tags')).json.length, 'a new workspace starts with the shared tags');

  assert.equal((await boss('PUT', `/api/admin/users/${made.json.id}`, { is_admin: true })).json.is_admin, true);
  assert.equal((await cara('GET', '/api/admin/users')).status, 200, 'now an admin');
  const users = (await boss('GET', '/api/admin/users')).json;
  const bossRow = users.find((u) => u.email === 'boss@example.test');
  assert.equal(bossRow.admin_from_env, true);
  assert.equal((await boss('DELETE', `/api/admin/users/${bossRow.id}`)).status, 400, "can't delete yourself");
  assert.equal((await boss('DELETE', `/api/admin/users/${made.json.id}`)).status, 200);
  assert.equal((await cara('GET', '/api/tags')).status, 401);
});

test('admins decide who may sign up and the daily assistant limit', async () => {
  const s = await boss('PUT', '/api/admin/settings', { allowed_emails: 'Dan@example.test\nboss@example.test', ai_daily: 5 });
  assert.equal(s.status, 200, s.text);
  assert.deepEqual({ ...s.json, youtube: undefined }, { allowed_emails: ['dan@example.test', 'boss@example.test'], ai_daily: 5, youtube: undefined });
  assert.equal((await ann('GET', '/api/auth/me')).json.ai.daily, 5);
  const signUp = (email) => browser()('POST', '/api/auth/signup', { email, password: 'a-long-password-1' });
  assert.equal((await signUp('eve@example.test')).status, 403);
  assert.equal((await signUp('dan@example.test')).status, 200);
});

test('admins set the Google client that connects YouTube', async () => {
  const yt = async () => (await boss('GET', '/api/youtube')).json;
  assert.equal((await yt()).has_client, false, 'no .env client in this test');
  assert.equal((await boss('GET', '/api/admin/settings')).json.youtube.redirect_uri, `${B}/api/youtube/callback`);
  assert.equal((await boss('PUT', '/api/admin/settings', { youtube_client_id: 'nope', youtube_client_secret: 'x' })).status, 400);
  assert.equal((await boss('PUT', '/api/admin/settings', { youtube_client_id: '123-abc.apps.googleusercontent.com' })).status, 400, 'needs a secret');
  assert.equal((await ann('PUT', '/api/admin/settings', { youtube_client_id: '123-abc.apps.googleusercontent.com', youtube_client_secret: 's' })).status, 403);
  const s = await boss('PUT', '/api/admin/settings', { youtube_client_id: '123-abc.apps.googleusercontent.com', youtube_client_secret: 'GOCSPX-secret1234' });
  assert.equal(s.status, 200, s.text);
  assert.deepEqual([s.json.youtube.from, s.json.youtube.secret_hint], ['admin', '…1234']);
  assert.ok(!JSON.stringify(s.json).includes('GOCSPX'), 'the secret never comes back');
  assert.equal((await yt()).has_client, true);
  assert.equal((await ann('GET', '/api/youtube')).json.has_client, true, 'every workspace uses it');
  // A blank secret keeps the saved one.
  assert.equal((await boss('PUT', '/api/admin/settings', { youtube_client_id: '123-abc.apps.googleusercontent.com', youtube_client_secret: '' })).json.youtube.secret_hint, '…1234');
  assert.equal((await boss('PUT', '/api/admin/settings', { youtube_reset: true })).json.youtube.from, '');
  assert.equal((await yt()).has_client, false);
});
