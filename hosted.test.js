// The hosted app end to end: a real server in hosted mode on a spare port, with throwaway data
// and a stand-in AI model. Checks that creators can sign up and in, and never see each other's data.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const data = mkdtempSync(join(tmpdir(), 'cutlist-hosted-test-'));
const PORT = 4500 + Math.floor(Math.random() * 400);
const AI_PORT = PORT + 1;
const B = `http://localhost:${PORT}`;
let server;
let model;

// A stand-in for the hosted model: first creates a video through the app's tools, then answers.
function startModel() {
  model = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || '{}');
    const toolsDone = (body.messages || []).filter((m) => m.role === 'tool').length;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (d) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: d }] })}\n\n`);
    if (toolsDone === 0) send({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'create_video', arguments: '{"title":"Made by the assistant"}' } }] });
    else send({ content: 'Done.' });
    res.end('data: [DONE]\n\n');
  }).listen(AI_PORT, '127.0.0.1');
}

before(async () => {
  startModel();
  server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, CUTLIST_MODE: 'hosted', CUTLIST_DATA: data, PORT: String(PORT), HOST: '127.0.0.1',
      CUTLIST_PUBLIC_URL: B, CUTLIST_NO_YOUTUBE_SYNC: '1', CUTLIST_AI_BASE_URL: `http://127.0.0.1:${AI_PORT}/v1`,
      CUTLIST_AI_MODEL: 'stand-in', CUTLIST_AI_DAILY_MESSAGES: '2', RESEND_API_KEY: '', GOOGLE_CLIENT_ID: '', CUTLIST_DB: '' },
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
  model?.close();
  rmSync(data, { recursive: true, force: true });
});

// A tiny browser: keeps its cookie, sends the Origin a browser would.
function browser(origin = B) {
  let cookie = '';
  return async (method, path, body, extra = {}) => {
    const res = await fetch(B + path, {
      method, redirect: 'manual',
      headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extra },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, location: res.headers.get('location') };
  };
}

const alice = browser();
const bob = browser();
const outbox = () => (existsSync(join(data, 'outbox.log')) ? readFileSync(join(data, 'outbox.log'), 'utf8') : '');
// The newest link of a kind in the emails sent to one address.
const lastLink = (kind, to) => outbox().split('--- ').filter((m) => m.includes(`To: ${to}\n`))
  .flatMap((m) => [...m.matchAll(new RegExp(`#${kind}=([\\w-]+)`, 'g'))].map((x) => x[1])).pop();

test('signed out: pages go to sign-in, the API refuses', async () => {
  const anon = browser();
  assert.equal((await anon('GET', '/')).location, '/login.html');
  assert.equal((await anon('GET', '/videos?status=Idea')).location, '/login.html?next=%2Fvideos%3Fstatus%3DIdea');
  assert.equal((await anon('GET', '/login.html')).status, 200);
  assert.equal((await anon('GET', '/api/videos')).status, 401);
  assert.equal((await anon('GET', '/media/styles/x.mp4')).status, 401);
});

test('two creators sign up, each with a workspace and starter data', async () => {
  const a = await alice('POST', '/api/auth/signup', { email: 'alice@example.test', password: 'alice-password-1', name: 'Alice' });
  assert.equal(a.status, 200, a.text);
  assert.equal((await bob('POST', '/api/auth/signup', { email: 'bob@example.test', password: 'bob-password-12', name: 'Bob' })).status, 200);
  const me = (await alice('GET', '/api/auth/me')).json;
  assert.equal(me.workspace.name, "Alice's channel");
  assert.equal(me.user.verified, false);
  assert.ok((await bob('GET', '/api/tags')).json.length > 0, 'starter tags');
  assert.match(outbox(), /Confirm your email/);
});

test("one creator's data never reaches another", async () => {
  const v = (await alice('POST', '/api/videos', { title: 'Alice only' })).json;
  assert.deepEqual((await alice('GET', '/api/videos')).json.map((x) => x.title), ['Alice only']);
  assert.deepEqual((await bob('GET', '/api/videos')).json, []);
  assert.equal((await bob('GET', `/api/videos/${v.id}`)).status, 404);
  assert.equal((await bob('GET', `/api/videos/${v.slug}`)).status, 404);
  assert.equal((await bob('DELETE', `/api/videos/${v.id}`)).status, 404);
  assert.equal((await alice('GET', `/api/videos/${v.id}`)).status, 200, 'still there for Alice');
  assert.ok(existsSync(join(data, 'workspaces', '1', 'cutlist.db')));
  assert.ok(existsSync(join(data, 'workspaces', '2', 'cutlist.db')));
});

test('requests from other sites and Mac-only features are refused', async () => {
  const evil = browser('https://evil.example');
  assert.equal((await evil('POST', '/api/auth/login', { email: 'alice@example.test', password: 'alice-password-1' })).status, 403);
  assert.equal((await alice('POST', '/api/notify/test', {})).status, 404);
  assert.equal((await alice('POST', '/api/videos/1/open', {})).status, 404);
  assert.equal((await alice('POST', '/api/ai/providers', { name: 'x', base_url: 'http://169.254.169.254', model: 'm' })).status, 403, 'admins only');
  const forged = await fetch(`${B}/api/videos`, { headers: { 'x-cutlist-internal': 'guess', 'x-cutlist-user': '1', 'x-cutlist-workspace': '1' } });
  assert.equal(forged.status, 401);
});

test('the hosted assistant works inside its own workspace, with a daily limit', async () => {
  const chat = (await alice('POST', '/api/ai/chats', {})).json;
  assert.equal((await alice('POST', `/api/ai/chats/${chat.id}/messages`, { text: 'x', attachments: ['/etc/passwd'] })).status, 400);
  assert.equal((await alice('POST', `/api/ai/chats/${chat.id}/messages`, { text: 'Add a video' })).status, 202);
  for (let i = 0; i < 50 && (await alice('GET', `/api/ai/chats/${chat.id}`)).json.running; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok((await alice('GET', '/api/videos')).json.some((v) => v.title === 'Made by the assistant'));
  assert.ok(!(await bob('GET', '/api/videos')).json.some((v) => v.title === 'Made by the assistant'));
  assert.equal((await bob('GET', `/api/ai/chats/${chat.id}`)).status, 404);
  assert.equal((await alice('POST', `/api/ai/chats/${chat.id}/messages`, { text: 'two' })).status, 202);
  for (let i = 0; i < 50 && (await alice('GET', `/api/ai/chats/${chat.id}`)).json.running; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal((await alice('POST', `/api/ai/chats/${chat.id}/messages`, { text: 'three' })).status, 429);
});

test('email confirmation, wrong passwords, and resetting a password', async () => {
  assert.equal((await alice('POST', '/api/auth/verify', { token: 'not-a-token' })).status, 400);
  assert.equal((await alice('POST', '/api/auth/verify', { token: lastLink('verify', 'alice@example.test') })).status, 200);
  assert.equal((await alice('GET', '/api/auth/me')).json.user.verified, true);
  const anon = browser();
  assert.equal((await anon('POST', '/api/auth/login', { email: 'alice@example.test', password: 'wrong-password' })).status, 401);
  assert.equal((await anon('POST', '/api/auth/signup', { email: 'ALICE@example.test', password: 'another-password' })).status, 409);
  assert.equal((await anon('POST', '/api/auth/forgot', { email: 'nobody@example.test' })).status, 200, 'same answer for unknown emails');
  assert.equal((await anon('POST', '/api/auth/forgot', { email: 'alice@example.test' })).status, 200);
  const token = lastLink('reset', 'alice@example.test');
  assert.ok(token);
  assert.equal((await anon('POST', '/api/auth/reset', { token, password: 'new-alice-password' })).status, 200);
  assert.equal((await anon('POST', '/api/auth/reset', { token, password: 'again-alice-password' })).status, 400, 'one use only');
  assert.equal((await alice('GET', '/api/auth/me')).status, 401, 'other sessions end');
  assert.equal((await anon('GET', '/api/auth/me')).json.user.verified, true, 'a reset proves the email');
  assert.equal((await alice('POST', '/api/auth/login', { email: 'alice@example.test', password: 'new-alice-password' })).status, 200);
});

test('deleting an account deletes its workspace and data', async () => {
  assert.equal((await bob('POST', '/api/auth/delete-account', { password: 'wrong' })).status, 401);
  assert.equal((await bob('POST', '/api/auth/delete-account', { password: 'bob-password-12' })).status, 200);
  assert.ok(!existsSync(join(data, 'workspaces', '2')));
  assert.equal((await bob('GET', '/api/videos')).status, 401);
  assert.equal((await alice('GET', '/api/videos')).status, 200, 'Alice is untouched');
});
