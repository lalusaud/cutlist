// The shared library, hosted only: the styles, tags, strategies and AI providers that admins
// manage for everyone. It is a database of its own (data/library/cutlist.db) plus the style
// files (data/library/styles/). Admins' changes are made there, then copied into every
// workspace with the same ids, so each workspace's videos keep pointing at the right rows and
// every query that joins them keeps working.
import { existsSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { db, openWorkspace, withWorkspace, libraryDir, HOSTED } from './db.js';
import { syncChecklist } from './planning.js';
import { syncStrategyItems } from './strategies.js';

export const libraryStore = () => openWorkspace(libraryDir);

/** Run fn with the library's database selected (hosted); locally there is only one database. */
export const inLibrary = (fn) => (HOSTED ? withWorkspace(libraryStore(), fn) : fn());

// Parents before children. `unique` columns are set aside before copying so renames can swap.
const SHARED = [
  { table: 'tags', unique: ['name'] },
  { table: 'styles', unique: ['name', 'json_file'] },
  { table: 'strategies', unique: ['name'] },
  { table: 'strategy_questions' },
  { table: 'strategy_items' },
  // So chats can point at a provider. The key never leaves the library.
  { table: 'ai_providers', unique: ['name'], blank: { api_key: '' } },
];

const columns = (conn, table) => conn.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

/** Make dst's shared rows the same as src's: same ids, same values, nothing extra. */
export function copyShared(src, dst, { skip = [] } = {}) {
  const shared = SHARED.filter(({ table }) => !skip.includes(table));
  const rows = Object.fromEntries(shared.map(({ table }) => [table, src.prepare(`SELECT * FROM ${table}`).all()]));
  dst.exec('BEGIN IMMEDIATE');
  try {
    // Remove what the library no longer has, children first.
    for (const { table } of [...shared].reverse()) {
      const keep = new Set(rows[table].map((r) => r.id));
      for (const { id } of dst.prepare(`SELECT id FROM ${table}`).all()) {
        if (keep.has(id)) continue;
        if (table === 'strategies') { // as deleting a strategy in the app does
          dst.prepare('DELETE FROM video_checklist_items WHERE strategy_id = ? AND done = 0').run(id);
          dst.prepare('UPDATE videos SET strategy_id = strategy2_id, strategy2_id = NULL WHERE strategy_id = ?').run(id);
          dst.prepare('UPDATE videos SET strategy2_id = NULL WHERE strategy2_id = ?').run(id);
        }
        dst.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
      }
    }
    for (const { table, unique = [], blank = {} } of shared) {
      if (unique.length) dst.exec(`UPDATE ${table} SET ${unique.map((c) => `${c} = char(1) || id || '-${c}'`).join(', ')}`);
      const have = new Set(columns(dst, table));
      const cols = columns(src, table).filter((c) => have.has(c));
      const upsert = dst.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
        ON CONFLICT(id) DO UPDATE SET ${cols.filter((c) => c !== 'id').map((c) => `${c} = excluded.${c}`).join(', ')}`);
      for (const r of rows[table]) upsert.run(...cols.map((c) => (c in blank ? blank[c] : r[c])));
    }
    dst.exec('COMMIT');
  } catch (e) {
    dst.exec('ROLLBACK');
    throw e;
  }
}

/** Copy the library into one workspace, then bring its videos' checklists in line. */
export function syncWorkspace(ws) {
  copyShared(libraryStore().conn, ws.conn);
  withWorkspace(ws, () => {
    for (const { id } of db.prepare('SELECT id FROM videos').all()) { syncChecklist(id); syncStrategyItems(id); }
  });
}

/**
 * Set the library up the first time: it starts as a copy of the first workspace (its styles,
 * tags and strategies, style files included) and the AI model from .env, so nothing a creator
 * already made is lost. Returns true when it was just made.
 */
export function ensureLibrary(firstWorkspace) {
  const fresh = !existsSync(join(libraryDir, 'cutlist.db'));
  const lib = libraryStore();
  if (!fresh) return false;
  if (firstWorkspace) {
    // A workspace's own AI providers were never used when hosted (and its keys stay put).
    copyShared(firstWorkspace.conn, lib.conn, { skip: ['ai_providers'] });
    const styles = join(firstWorkspace.dir, 'styles');
    if (existsSync(styles)) cpSync(styles, join(libraryDir, 'styles'), { recursive: true, force: false });
  }
  const base = String(process.env.CUTLIST_AI_BASE_URL || '').replace(/\/+$/, '');
  const model = process.env.CUTLIST_AI_MODEL || '';
  if (base && model) {
    lib.conn.prepare('INSERT OR IGNORE INTO ai_providers (name, base_url, api_key, model, vision, is_default) VALUES (?, ?, ?, ?, ?, 1)')
      .run(process.env.CUTLIST_AI_NAME || 'Cutlist AI', base, process.env.CUTLIST_AI_KEY || '', model, process.env.CUTLIST_AI_VISION === '1' ? 1 : 0);
  }
  return true;
}
