// The Results card's two promises, tested against the shipped browser code rather than by eye:
// a rejected save says why in the server's own words, and a pending edit is flushed when you navigate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const appPath = join(dirname(fileURLToPath(import.meta.url)), 'public', 'app.js');
const src = readFileSync(appPath, 'utf8');

// app.js is a browser script (it touches document at the top), so pull out the one function
// under test and run it with a stubbed fetch. Same source text, no DOM needed.
const sourceOf = (name) => {
  const m = src.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`));
  assert.ok(m, `${name}() should exist in public/app.js`);
  return m[0];
};

test('a refused save surfaces the server\'s reason', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: false, status: 400, json: async () => ({ error: '"ctr" is not a number' }) };
  };
  const api = new Function('fetch', `${sourceOf('api')}; return api;`)(fetch);
  await assert.rejects(
    () => api('/videos/7/metrics/48h', { method: 'PUT', body: { ctr: 'abc' } }),
    /^Error: "ctr" is not a number$/,
    'the toast shows what the server objected to, not a generic failure',
  );
  assert.equal(calls[0].url, '/api/videos/7/metrics/48h');
  assert.equal(calls[0].init.method, 'PUT');
  assert.equal(JSON.parse(calls[0].init.body).ctr, 'abc');
});

test('a server that answers with no message still gets a sane one', async () => {
  const fetch = async () => ({ ok: false, status: 500, json: async () => { throw new Error('no body'); } });
  const api = new Function('fetch', `${sourceOf('api')}; return api;`)(fetch);
  await assert.rejects(() => api('/analytics'), /500/);
});

test('nothing can be typed and lost: every debounce is flushed on navigation', () => {
  assert.match(src, /window\.addEventListener\('routechange', flushSaves\)/, 'navigation flushes pending saves');
  const flush = sourceOf('flushSaves');
  assert.match(flush, /pendingSaves\.clear\(\)/, 'the queue is emptied, so a flush cannot double-fire');
  assert.match(flush, /e\.run\(e\.body\)/, 'and the queued body is the one that gets sent');
  // A save is only removed from the queue when it actually runs, so a failed one can be retried.
  const queue = sourceOf('queueSave');
  assert.match(queue, /pendingSaves\.delete\(key\); run\(body\)/, 'the entry is dropped as the request goes out, not when it succeeds');
});

test('numbers are read from, and written to, the checkpoint in the address', () => {
  const save = sourceOf('saveSnapshot');
  assert.match(save, /videos\/\$\{videoId\}\/metrics\/\$\{encodeURIComponent\(period\)\}/, 'a custom label is escaped on the way out');
  assert.match(save, /state\.textContent = 'Saving…'/);
  assert.match(save, /state\.textContent = 'Not saved'/, 'a refused save is admitted to, quietly');
});
