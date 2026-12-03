import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const dbPath = process.env.CUTLIST_DB || join(root, 'data', 'cutlist.db');
mkdirSync(dirname(dbPath), { recursive: true });

export const db = new DatabaseSync(dbPath);
db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');

db.exec(`
  CREATE TABLE IF NOT EXISTS tags (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    color      TEXT NOT NULL DEFAULT '#6366f1',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS videos (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    title          TEXT NOT NULL,
    resources_path TEXT NOT NULL DEFAULT '',
    status         TEXT NOT NULL DEFAULT 'Idea',
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- A style's theme lives in data/styles/<json_file>; its preview video in data/styles/media/<preview_file>.
  CREATE TABLE IF NOT EXISTS styles (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    json_file    TEXT NOT NULL UNIQUE,
    preview_file TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS video_styles (
    video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    style_id INTEGER NOT NULL REFERENCES styles(id) ON DELETE CASCADE,
    PRIMARY KEY (video_id, style_id)
  );

  CREATE TABLE IF NOT EXISTS video_tags (
    video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    tag_id   INTEGER NOT NULL REFERENCES tags(id)   ON DELETE CASCADE,
    PRIMARY KEY (video_id, tag_id)
  );
`);

// Seed a few starter tags the first time the app runs.
const tagCount = db.prepare('SELECT COUNT(*) AS n FROM tags').get().n;
if (tagCount === 0) {
  const insert = db.prepare('INSERT INTO tags (name, color) VALUES (?, ?)');
  [
    ['YouTube Shorts', '#ef4444'],
    ['Regular', '#3b82f6'],
    ['Tutorial', '#10b981'],
    ['AI Model', '#a855f7'],
  ].forEach(([name, color]) => insert.run(name, color));
}

export const dataDir = dirname(dbPath);
export const stylesDir = join(dataDir, 'styles');
export const mediaDir = join(stylesDir, 'media');
mkdirSync(mediaDir, { recursive: true });

// Migration: styles are grouped by format ('video' = regular videos, 'short' = YouTube Shorts).
if (!db.prepare('PRAGMA table_info(styles)').all().some((c) => c.name === 'format')) {
  db.exec("ALTER TABLE styles ADD COLUMN format TEXT NOT NULL DEFAULT 'video'");
}
export const STYLE_FORMATS = ['video', 'short'];

export const STATUSES = ['Idea', 'Scripting', 'Filming', 'Editing', 'Published'];

// ---------- briefs & checklists ----------
db.exec(`
  -- One brief per video: the plan written before production starts.
  CREATE TABLE IF NOT EXISTS video_briefs (
    video_id      INTEGER PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
    audience      TEXT NOT NULL DEFAULT '',
    hook          TEXT NOT NULL DEFAULT '',
    keywords      TEXT NOT NULL DEFAULT '',
    title_options TEXT NOT NULL DEFAULT '',
    thumbnail     TEXT NOT NULL DEFAULT '',
    cta           TEXT NOT NULL DEFAULT '',
    notes         TEXT NOT NULL DEFAULT '',
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Checklist templates are copied onto every matching video.
  -- applies_to: 'all' | 'with_tag' | 'without_tag' (tag_id says which tag).
  CREATE TABLE IF NOT EXISTS checklist_templates (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    stage      TEXT NOT NULL DEFAULT 'Editing',
    applies_to TEXT NOT NULL DEFAULT 'all',
    tag_id     INTEGER REFERENCES tags(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS checklist_template_items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    template_id INTEGER NOT NULL REFERENCES checklist_templates(id) ON DELETE CASCADE,
    text        TEXT NOT NULL,
    position    INTEGER NOT NULL DEFAULT 0
  );

  -- Which templates have been applied to which video, so they are applied once.
  CREATE TABLE IF NOT EXISTS video_checklist_templates (
    video_id    INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    template_id INTEGER NOT NULL REFERENCES checklist_templates(id) ON DELETE CASCADE,
    PRIMARY KEY (video_id, template_id)
  );

  CREATE TABLE IF NOT EXISTS video_checklist_items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id    INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    template_id INTEGER REFERENCES checklist_templates(id) ON DELETE SET NULL,
    stage       TEXT NOT NULL,
    text        TEXT NOT NULL,
    done        INTEGER NOT NULL DEFAULT 0,
    done_at     TEXT,
    position    INTEGER NOT NULL DEFAULT 0
  );
`);

// Starter checklist templates, the first time this feature runs.
if (db.prepare('SELECT COUNT(*) AS n FROM checklist_templates').get().n === 0) {
  const shortsTag = db.prepare("SELECT id FROM tags WHERE name = 'YouTube Shorts'").get()?.id ?? null;
  const addTpl = db.prepare('INSERT INTO checklist_templates (name, stage, applies_to, tag_id) VALUES (?, ?, ?, ?)');
  const addItem = db.prepare('INSERT INTO checklist_template_items (template_id, text, position) VALUES (?, ?, ?)');
  const starters = [
    ['Pre-production', 'Scripting', 'all', null, [
      'Outline or script written', 'Hook rehearsed (first 10 seconds)', 'Style chosen', 'Resources folder set up']],
    ['Before publishing', 'Editing', shortsTag ? 'without_tag' : 'all', shortsTag, [
      'Final title picked from the brief', 'Thumbnail made (2 options to A/B test)', 'Description with links and keywords',
      'Chapters added', 'End screen and cards set', 'Pinned comment drafted']],
    ...(shortsTag ? [['Shorts before publishing', 'Editing', 'with_tag', shortsTag, [
      'Exported vertical 9:16', 'Captions burned in', 'Hook lands in the first 2 seconds', 'Linked to the related long video']]] : []),
    ['After publishing', 'Published', 'all', null, [
      'Replied to comments in the first hour', 'Shared to the community tab and socials', 'Noted views and CTR after 48 hours']],
  ];
  for (const [name, stage, applies, tag, items] of starters) {
    const id = addTpl.run(name, stage, applies, tag).lastInsertRowid;
    items.forEach((text, i) => addItem.run(id, text, i));
  }
}

// ---------- publishing calendar ----------
// publish_date: the planned (or actual, once Published) day the video goes out, YYYY-MM-DD.
if (!db.prepare('PRAGMA table_info(videos)').all().some((c) => c.name === 'publish_date')) {
  db.exec('ALTER TABLE videos ADD COLUMN publish_date TEXT');
}
db.exec(`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
{
  const shortsTag = db.prepare("SELECT id FROM tags WHERE name = 'YouTube Shorts'").get()?.id;
  const def = db.prepare('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)');
  def.run('goal_long_per_week', '1');
  def.run('goal_shorts_per_week', '3');
  def.run('shorts_tag_id', shortsTag ? String(shortsTag) : '');
}

// ---------- Shorts linking ----------
// parent_id: for a Short, the full-length video it promotes.
if (!db.prepare('PRAGMA table_info(videos)').all().some((c) => c.name === 'parent_id')) {
  db.exec('ALTER TABLE videos ADD COLUMN parent_id INTEGER REFERENCES videos(id) ON DELETE SET NULL');
}
db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('shorts_per_video', '2')").run();

// ---------- video addresses ----------
// slug: the video's address in the app (#/videos/<slug>), made from its title.
// video_slugs keeps every slug a video has had, so old links still work after a rename.
if (!db.prepare('PRAGMA table_info(videos)').all().some((c) => c.name === 'slug')) {
  db.exec('ALTER TABLE videos ADD COLUMN slug TEXT');
}
db.exec(`CREATE TABLE IF NOT EXISTS video_slugs (
  slug     TEXT PRIMARY KEY,
  video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE
)`);

export function slugify(text) {
  const s = String(text).toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '')
    .trim().replace(/[\s_-]+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '');
  return s || 'video';
}

// Give a video the slug for its title (adding -2, -3… if another video has used it) and remember it.
export function setVideoSlug(id, title) {
  let base = slugify(title);
  if (/^\d+$/.test(base)) base = `video-${base}`; // plain numbers are video ids
  let slug = base;
  for (let i = 2; db.prepare('SELECT 1 FROM video_slugs WHERE slug = ? AND video_id != ?').get(slug, id); i++) slug = `${base}-${i}`;
  db.prepare('UPDATE videos SET slug = ? WHERE id = ?').run(slug, id);
  db.prepare('INSERT OR IGNORE INTO video_slugs (slug, video_id) VALUES (?, ?)').run(slug, id);
  return slug;
}

// A video id from an address: a slug (current or old) or a plain id.
export function findVideoId(ref) {
  const row = db.prepare('SELECT video_id FROM video_slugs WHERE slug = ?').get(String(ref));
  if (row) return row.video_id;
  return /^\d+$/.test(String(ref)) ? Number(ref) : null;
}

for (const v of db.prepare('SELECT id, title FROM videos WHERE slug IS NULL').all()) setVideoSlug(v.id, v.title);
