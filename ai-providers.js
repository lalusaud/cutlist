// AI providers: any server that speaks the OpenAI chat-completions API — a model on the
// DGX Spark through Ollama, vLLM or Open WebUI, LM Studio, OpenRouter and so on.
// The API key stays in the local database and is never sent back to the browser.
import { db, registerSchema, HOSTED } from './db.js';

// Hosted, everyone uses the one model the server is set up with (and pays for):
// CUTLIST_AI_BASE_URL, CUTLIST_AI_KEY, CUTLIST_AI_MODEL, CUTLIST_AI_VISION=1.
export const HOSTED_PROVIDER = HOSTED ? {
  id: 0, name: process.env.CUTLIST_AI_NAME || 'Cutlist AI',
  base_url: String(process.env.CUTLIST_AI_BASE_URL || '').replace(/\/+$/, ''), api_key: process.env.CUTLIST_AI_KEY || '',
  model: process.env.CUTLIST_AI_MODEL || '', vision: process.env.CUTLIST_AI_VISION === '1', is_default: 1,
} : null;

registerSchema(function providersSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_providers (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
      base_url   TEXT NOT NULL,           -- e.g. http://spark.local:11434/v1 (the part before /chat/completions)
      api_key    TEXT NOT NULL DEFAULT '',
      model      TEXT NOT NULL,
      vision     INTEGER NOT NULL DEFAULT 0, -- the model can look at images (needed to read a reference video)
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
});

const bad = (m, status = 400) => { const e = new Error(m); e.status = status; return e; };

// What the browser sees: everything but the key, plus a hint of which key is saved.
const publicRow = ({ api_key, ...p }) => ({ ...p, vision: !!p.vision, is_default: !!p.is_default, has_key: !!api_key, key_hint: api_key ? `…${api_key.slice(-4)}` : '' });

export const listProviders = () => HOSTED_PROVIDER
  ? (HOSTED_PROVIDER.base_url && HOSTED_PROVIDER.model ? [publicRow(HOSTED_PROVIDER)] : [])
  : db.prepare('SELECT * FROM ai_providers ORDER BY is_default DESC, name').all().map(publicRow);

// The full row, key included, for the server's own calls.
export function getProvider(id) {
  if (HOSTED_PROVIDER) {
    if (!HOSTED_PROVIDER.base_url || !HOSTED_PROVIDER.model) throw bad('The assistant is not set up on this server yet', 503);
    return HOSTED_PROVIDER;
  }
  const row = id ? db.prepare('SELECT * FROM ai_providers WHERE id = ?').get(Number(id))
    : db.prepare('SELECT * FROM ai_providers ORDER BY is_default DESC, id LIMIT 1').get();
  if (!row) throw bad(id ? 'That AI provider no longer exists' : 'Add an AI provider in Settings first', id ? 404 : 400);
  return { ...row, vision: !!row.vision };
}

export function normalizeBaseUrl(u) {
  let s = String(u ?? '').trim().replace(/\/+$/, '');
  s = s.replace(/\/chat\/completions$/, '');
  if (!/^https?:\/\/[^\s/]+/i.test(s)) throw bad('Base URL must start with http:// or https://');
  return s;
}

function parseProvider(body, old = null) {
  const name = String(body.name ?? old?.name ?? '').trim();
  if (!name) throw bad('Give the provider a name');
  if (name.length > 60) throw bad('Name is too long');
  const model = String(body.model ?? old?.model ?? '').trim();
  if (!model) throw bad('Say which model to use');
  // An empty key field on edit means "keep the saved key"; clear_key removes it.
  let api_key = old?.api_key ?? '';
  if (body.clear_key) api_key = '';
  else if (typeof body.api_key === 'string' && body.api_key.trim()) api_key = body.api_key.trim();
  return { name, model, api_key, base_url: normalizeBaseUrl(body.base_url ?? old?.base_url), vision: body.vision ?? old?.vision ? 1 : 0 };
}

function setDefault(id) {
  db.prepare('UPDATE ai_providers SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END').run(id);
}

const unique = (fn) => {
  try { return fn(); } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw bad('A provider with that name already exists', 409);
    throw e;
  }
};

// The headers every request to the provider carries.
export const authHeaders = (p) => ({ 'Content-Type': 'application/json', ...(p.api_key ? { Authorization: `Bearer ${p.api_key}` } : {}) });

// A one-line request to prove the URL, key and model work together.
export async function testProvider(p) {
  const started = Date.now();
  const res = await fetch(`${p.base_url}/chat/completions`, {
    method: 'POST', headers: authHeaders(p), signal: AbortSignal.timeout(120000),
    body: JSON.stringify({ model: p.model, max_tokens: 20, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] }),
  }).catch((e) => { throw bad(`Could not reach ${p.base_url}: ${e.cause?.code || e.message}`); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw bad(`The provider answered ${res.status}: ${data.error?.message || data.error || data.detail || res.statusText}`);
  const reply = String(data.choices?.[0]?.message?.content ?? '').trim();
  return { ok: true, reply: reply.slice(0, 80), ms: Date.now() - started };
}

export function registerProviderRoutes({ route, readJson }) {
  route('GET', '/api/ai/providers', () => listProviders());

  route('POST', '/api/ai/providers', async (req) => {
    const p = parseProvider(await readJson(req));
    const id = unique(() => Number(db.prepare('INSERT INTO ai_providers (name, base_url, api_key, model, vision) VALUES (?, ?, ?, ?, ?)')
      .run(p.name, p.base_url, p.api_key, p.model, p.vision).lastInsertRowid));
    if (!db.prepare('SELECT 1 FROM ai_providers WHERE is_default = 1').get()) setDefault(id);
    return [201, listProviders()];
  });

  route('PUT', '/api/ai/providers/:id', async (req, { id }) => {
    const old = getProvider(Number(id));
    const body = await readJson(req);
    const p = parseProvider(body, old);
    unique(() => db.prepare(`UPDATE ai_providers SET name = ?, base_url = ?, api_key = ?, model = ?, vision = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(p.name, p.base_url, p.api_key, p.model, p.vision, old.id));
    if (body.is_default) setDefault(old.id);
    return listProviders();
  });

  route('DELETE', '/api/ai/providers/:id', (_r, { id }) => {
    const old = getProvider(Number(id));
    db.prepare('DELETE FROM ai_providers WHERE id = ?').run(old.id);
    if (old.is_default) {
      const next = db.prepare('SELECT id FROM ai_providers ORDER BY id LIMIT 1').get();
      if (next) setDefault(next.id);
    }
    return listProviders();
  });

  // Test saved settings, or unsaved ones from the form (the saved key fills in a blank key field).
  route('POST', '/api/ai/providers/test', async (req) => {
    const body = await readJson(req);
    const old = body.id ? getProvider(Number(body.id)) : null;
    return testProvider(parseProvider({ name: 'test', ...body }, old));
  });
}
