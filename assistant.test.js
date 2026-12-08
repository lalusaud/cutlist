// Tests for the AI provider store and the assistant's file guard. Run with `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'cutlist-ai-test-'));
process.env.CUTLIST_DB = join(tmp, 'test.db');
const { normalizeBaseUrl, listProviders, getProvider } = await import('./ai-providers.js');
const { safePath, readText, listDir } = await import('./media-tools.js');
const { db } = await import('./db.js');

test('teardown removes the throwaway folder', (t) => t.after(() => rmSync(tmp, { recursive: true, force: true })));

test('base URLs are trimmed to the part before /chat/completions', () => {
  assert.equal(normalizeBaseUrl(' http://spark:11434/v1/ '), 'http://spark:11434/v1');
  assert.equal(normalizeBaseUrl('https://x.ai/api/chat/completions'), 'https://x.ai/api');
  assert.throws(() => normalizeBaseUrl('spark:11434'), /http/);
});

test('the API key never leaves the server', () => {
  db.prepare("INSERT INTO ai_providers (name, base_url, api_key, model) VALUES ('P', 'http://x/v1', 'sk-secret-9876', 'm')").run();
  const [p] = listProviders();
  assert.equal(p.api_key, undefined);
  assert.equal(p.key_hint, '…9876');
  assert.equal(getProvider(p.id).api_key, 'sk-secret-9876');
});

test('the assistant only reads inside the allowed folder', () => {
  const root = join(tmp, 'projects');
  mkdirSync(join(root, 'video_1'), { recursive: true });
  writeFileSync(join(root, 'video_1', 'plan.md'), '# Plan');
  writeFileSync(join(tmp, 'secret.txt'), 'no');
  assert.equal(readText('video_1/plan.md', root).text, '# Plan');
  assert.deepEqual(listDir(root, root).map((e) => e.name), ['video_1']);
  assert.throws(() => safePath(join(root, '..', 'secret.txt'), root), /Outside/);
  assert.throws(() => readText(join(root, 'video_1'), root), /text files/);
});

test('the assistant is told to stay on Cutlist and the channel', async () => {
  const { systemPrompt, SCOPE } = await import('./assistant.js');
  const prompt = systemPrompt({ vision: true });
  assert.ok(prompt.includes(SCOPE));
  assert.match(SCOPE, /off topic/);
  assert.match(SCOPE, /coding/);
  // The scope comes before the how-to, so it frames everything after it.
  assert.ok(prompt.indexOf(SCOPE) < prompt.indexOf('How to work:'));
});

test('chats can be archived, brought back and deleted with their messages', async () => {
  const { listChats, setArchived, deleteChat, getChat } = await import('./assistant.js');
  const id = Number(db.prepare("INSERT INTO ai_chats (title) VALUES ('Plan the GPU video')").run().lastInsertRowid);
  db.prepare("INSERT INTO ai_messages (chat_id, role, content) VALUES (?, 'user', 'hi')").run(id);
  assert.ok(listChats().some((c) => c.id === id));

  assert.ok(setArchived(id, true).archived_at);
  assert.ok(!listChats().some((c) => c.id === id));
  assert.ok(listChats({ archived: true }).some((c) => c.id === id));
  assert.equal(getChat(id).messages.length, 1, 'archiving keeps the messages');

  assert.equal(setArchived(id, false).archived_at, null);
  assert.ok(listChats().some((c) => c.id === id));

  deleteChat(id);
  assert.throws(() => getChat(id), /not found/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ai_messages WHERE chat_id = ?').get(id).n, 0);
  assert.throws(() => deleteChat(id), /not found/);
});
