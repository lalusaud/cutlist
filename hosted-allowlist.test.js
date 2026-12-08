// A private hosted server: with CUTLIST_ALLOWED_EMAILS set, only those addresses can sign up.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const data = mkdtempSync(join(tmpdir(), 'cutlist-allowlist-test-'));
const PORT = 4900 + Math.floor(Math.random() * 90);
const B = `http://localhost:${PORT}`;
let server;

before(async () => {
  server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, CUTLIST_MODE: 'hosted', CUTLIST_DATA: data, PORT: String(PORT), HOST: '127.0.0.1',
      CUTLIST_PUBLIC_URL: B, CUTLIST_NO_YOUTUBE_SYNC: '1', CUTLIST_NO_REMINDERS: '1', RESEND_API_KEY: '', GOOGLE_CLIENT_ID: '', CUTLIST_DB: '',
      CUTLIST_ALLOWED_EMAILS: ' Owner@Example.test , second@example.test' },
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

const signUp = (email) => fetch(`${B}/api/auth/signup`, {
  method: 'POST', headers: { Origin: B, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password: 'a-long-password-1' }),
});

test('an address on the list can sign up, in any case', async () => {
  const res = await signUp('owner@EXAMPLE.test');
  assert.equal(res.status, 200, await res.text());
});

test('any other address is refused', async () => {
  const res = await signUp('stranger@example.test');
  assert.equal(res.status, 403);
  assert.match((await res.json()).error, /closed/);
});

test('people with an account still sign in', async () => {
  const res = await fetch(`${B}/api/auth/login`, {
    method: 'POST', headers: { Origin: B, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'owner@example.test', password: 'a-long-password-1' }),
  });
  assert.equal(res.status, 200, await res.text());
});
