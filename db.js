// The database. Locally there is one file (data/cutlist.db). When hosted, every workspace
// (one creator's channel) has a file of its own under data/workspaces/<id>/, and each request
// runs with its workspace's file selected (see tenant.js). Code everywhere keeps writing
// db.prepare(...) and db.exec(...): `db` sends each call to the file selected for the current
// request, so one creator's queries can never reach another creator's data.
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const root = dirname(fileURLToPath(import.meta.url));
export const HOSTED = process.env.CUTLIST_MODE === 'hosted';
export const dataRoot = process.env.CUTLIST_DATA || (process.env.CUTLIST_DB ? dirname(process.env.CUTLIST_DB) : join(root, 'data'));
const localDbPath = process.env.CUTLIST_DB || join(dataRoot, 'cutlist.db');
mkdirSync(dataRoot, { recursive: true });

// ---------- which database ----------

const scope = new AsyncLocalStorage();
const open = new Map();      // path → { conn, dir }
const schemaSteps = [];      // run on every database when it opens, in the order modules load

/** Tables, columns and starter data a module needs. Runs now on open databases, and on each one opened later. */
export function registerSchema(fn) {
  schemaSteps.push(fn);
  for (const ws of open.values()) scope.run({ ws }, fn);
}

/** Open (once) a workspace's database in dir, bringing its tables up to date. */
export function openWorkspace(dir, file = join(dir, 'cutlist.db')) {
  let ws = open.get(file);
  if (ws) return ws;
  mkdirSync(dir, { recursive: true });
  const conn = new DatabaseSync(file);
  conn.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  ws = { conn, dir, file };
  open.set(file, ws);
  for (const fn of schemaSteps) scope.run({ ws }, fn);
  return ws;
}

/** Close a workspace's database (before its files are deleted). */
export function closeWorkspace(dir) {
  const file = join(dir, 'cutlist.db');
  open.get(file)?.conn.close();
  open.delete(file);
}

// Locally the one database is always selected; hosted, nothing is selected outside a request.
const fallback = HOSTED ? null : openWorkspace(dataRoot, localDbPath);

/** Run fn with a workspace's database selected; everything fn awaits keeps it. */
export const withWorkspace = (ws, fn, extra = {}) => scope.run({ ...scope.getStore(), ...extra, ws }, fn);
/** What the current request runs as: { ws, user, workspace, role } (hosted), or just { ws } locally. */
export const context = () => scope.getStore() ?? (fallback ? { ws: fallback } : {});
const currentWs = () => {
  const ws = scope.getStore()?.ws ?? fallback;
  if (!ws) throw Object.assign(new Error('No workspace selected'), { status: 401 });
  return ws;
};

// A statement prepared once per database, the first time it is used there.
function lazyStatement(sql) {
  const byConn = new WeakMap();
  const stmt = () => {
    const { conn } = currentWs();
    let s = byConn.get(conn);
    if (!s) { s = conn.prepare(sql); byConn.set(conn, s); }
    return s;
  };
  return {
    run: (...a) => stmt().run(...a),
    get: (...a) => stmt().get(...a),
    all: (...a) => stmt().all(...a),
    iterate: (...a) => stmt().iterate(...a),
    get sourceSQL() { return sql; },
  };
}

export const db = {
  prepare: (sql) => lazyStatement(sql),
  exec: (sql) => currentWs().conn.exec(sql),
};

// ---------- the workspace's own folders ----------
// Style themes and preview videos, and the assistant's frames and uploads, live next to the
// workspace's database.
// Hosted, styles are shared: their files live in the library (see library.js), not in a workspace.
export const libraryDir = join(dataRoot, 'library');
const stylesRoot = () => (HOSTED ? libraryDir : currentWs().dir);
export const dataDir = () => currentWs().dir;
export const stylesDir = () => { const d = join(stylesRoot(), 'styles'); mkdirSync(d, { recursive: true }); return d; };
export const mediaDir = () => { const d = join(stylesRoot(), 'styles', 'media'); mkdirSync(d, { recursive: true }); return d; };

// The assistant calls the app's own API over loopback. Hosted, those calls carry this
// process's secret and say who they act for, instead of a session cookie.
export const INTERNAL_KEY = randomBytes(32).toString('hex');
export function internalHeaders() {
  const c = scope.getStore();
  if (!HOSTED || !c?.user) return {};
  return { 'x-cutlist-internal': INTERNAL_KEY, 'x-cutlist-user': String(c.user.id), 'x-cutlist-workspace': String(c.workspace.id) };
}

export const STYLE_FORMATS = ['video', 'short'];
export const STATUSES = ['Idea', 'Scripting', 'Filming', 'Editing', 'Published'];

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

// ---------- tables and starter data ----------

registerSchema(function coreSchema() {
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

  // Migration: styles are grouped by format ('video' = regular videos, 'short' = YouTube Shorts).
  if (!db.prepare('PRAGMA table_info(styles)').all().some((c) => c.name === 'format')) {
    db.exec("ALTER TABLE styles ADD COLUMN format TEXT NOT NULL DEFAULT 'video'");
  }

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
  // youtube_id: the video's ID on YouTube, so its numbers can be pulled (see youtube.js).
  if (!db.prepare('PRAGMA table_info(videos)').all().some((c) => c.name === 'youtube_id')) {
    db.exec('ALTER TABLE videos ADD COLUMN youtube_id TEXT');
  }
  // skip_shorts: this full-length video gets no Shorts, so nothing nags about cutting them.
  if (!db.prepare('PRAGMA table_info(videos)').all().some((c) => c.name === 'skip_shorts')) {
    db.exec('ALTER TABLE videos ADD COLUMN skip_shorts INTEGER NOT NULL DEFAULT 0');
  }

  // ---------- video addresses ----------
  // slug: the video's address in the app (/videos/<slug>), made from its title.
  // video_slugs keeps every slug a video has had, so old links still work after a rename.
  if (!db.prepare('PRAGMA table_info(videos)').all().some((c) => c.name === 'slug')) {
    db.exec('ALTER TABLE videos ADD COLUMN slug TEXT');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS video_slugs (
    slug     TEXT PRIMARY KEY,
    video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE
  )`);

  for (const v of db.prepare('SELECT id, title FROM videos WHERE slug IS NULL').all()) setVideoSlug(v.id, v.title);

  // ---------- strategies ----------
  // A strategy says why a video is made and who it's for. Each video picks a main strategy
  // (strategy_id) and an optional second one (strategy2_id). A strategy adds scoping
  // questions to the brief and steps to the checklist.
  db.exec(`
    CREATE TABLE IF NOT EXISTS strategies (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
      goal       TEXT NOT NULL DEFAULT '',
      summary    TEXT NOT NULL DEFAULT '',
      measure    TEXT NOT NULL DEFAULT '',
      position   INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS strategy_questions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      strategy_id INTEGER NOT NULL REFERENCES strategies(id) ON DELETE CASCADE,
      text        TEXT NOT NULL,
      position    INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS strategy_items (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      strategy_id INTEGER NOT NULL REFERENCES strategies(id) ON DELETE CASCADE,
      stage       TEXT NOT NULL,
      text        TEXT NOT NULL,
      position    INTEGER NOT NULL DEFAULT 0
    );

    -- A video's answers to its strategies' questions.
    CREATE TABLE IF NOT EXISTS video_strategy_answers (
      video_id    INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
      question_id INTEGER NOT NULL REFERENCES strategy_questions(id) ON DELETE CASCADE,
      answer      TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (video_id, question_id)
    );
  `);
  {
    const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    if (!cols('videos').includes('strategy_id')) {
      db.exec('ALTER TABLE videos ADD COLUMN strategy_id INTEGER REFERENCES strategies(id) ON DELETE SET NULL');
      db.exec('ALTER TABLE videos ADD COLUMN strategy2_id INTEGER REFERENCES strategies(id) ON DELETE SET NULL');
    }
    // Checklist items a strategy added carry its id, so they can follow the strategy.
    if (!cols('video_checklist_items').includes('strategy_id')) {
      db.exec('ALTER TABLE video_checklist_items ADD COLUMN strategy_id INTEGER REFERENCES strategies(id) ON DELETE SET NULL');
    }
  }

  // Starter strategies, the first time this feature runs.
  if (db.prepare('SELECT COUNT(*) AS n FROM strategies').get().n === 0) {
    const starters = [
      ['Wide reach', 'New viewers',
        'A broad topic anyone cares about. A curiosity-gap title and thumbnail, no jargon in the first 30 seconds, and the payoff early.',
        'Impressions, and views from Browse and Suggested',
        ['Why would someone with no interest in AI click this?', 'What is the curiosity gap in the title and thumbnail?'],
        [['Scripting', 'No jargon in the first 30 seconds'], ['Editing', 'Title and thumbnail checked with someone outside AI'],
          ['Published', 'Noted impressions and click-through rate after 48 hours']]],
      ['Search / evergreen', 'Steady views from search',
        'Answers a question people type into YouTube. The exact phrase goes in the title and first line, and nothing dates it.',
        'Views from YouTube search after 30 days',
        ['What exact phrase will people type?', 'Which related questions will the video also answer?'],
        [['Scripting', 'The search question is answered in the first 30 seconds'], ['Editing', 'Search phrase in the title and the first line of the description'],
          ['Editing', 'No dates or "new" in the title'], ['Published', 'Checked views from YouTube search after 30 days']]],
      ['Niche target', 'The right viewers',
        'Made for one clear kind of viewer: their words, their setup, their level.',
        'Watch time, and subscribers per 1,000 views',
        ['Describe the one viewer: who they are and what they already know.', 'What words do they use for this problem?'],
        [['Scripting', "Script uses the viewer's own words"], ['Editing', 'Title names the viewer or their setup'],
          ['Published', 'Checked subscribers per 1,000 views']]],
      ['Problem → solution', 'Usefulness',
        'One problem, a fix you have tested, and the result shown on screen.',
        'Average view duration, and saves',
        ['What is the one problem?', 'What is the fix, and how will you show that it works?'],
        [['Scripting', 'Problem stated in the first 15 seconds'], ['Filming', 'The result is shown on screen, not just described'],
          ['Published', 'Checked average view duration']]],
      ['Perspective shift', 'Authority',
        'Shows that something most people believe is wrong or incomplete, and proves it.',
        'Comments and shares',
        ['What do most people believe?', 'What is actually true, and what proof will you show?'],
        [['Scripting', 'The common belief is stated fairly before it is challenged'], ['Scripting', 'Proof planned for the turn'],
          ['Published', 'Checked comments and shares']]],
      ['Proof / trust', 'Credibility',
        'Real tests with real numbers, run on camera, including what disappointed.',
        'Returning viewers',
        ['What will you test live?', 'Which number proves it?', 'What disappointed you?'],
        [['Filming', 'Tests recorded live, with the numbers on screen'], ['Editing', 'The disappointing result is kept in'],
          ['Published', 'Checked returning viewers']]],
      ['Open question', 'Engagement',
        'Ends on a real question viewers want to answer in the comments.',
        'Comments per 1,000 views',
        ['What question do you end on?', 'Why will viewers want to answer it?'],
        [['Scripting', 'The question is set up earlier in the video'], ['Editing', 'Question on screen in the last 10 seconds'],
          ['Published', 'Question pinned as a comment'], ['Published', 'Replied to the first answers']]],
      ['Series / binge', 'Session time',
        'One part of a set, so viewers go straight on to the next.',
        'Views from end screens and playlists',
        ['Which series is this, and which part?', 'What comes next, and why will they want it?'],
        [['Editing', 'End screen points to the next part'], ['Editing', 'Added to the series playlist'],
          ['Published', 'Checked views from end screens and playlists']]],
      ['Shorts funnel', 'Subscribers',
        'Shorts that lead viewers to a long video.',
        'Views from Shorts to the long video',
        ['Which long video does this lead to?', 'What is left unanswered, so viewers click through?'],
        [['Editing', 'Related video link set'], ['Published', 'Checked views from Shorts to the long video']]],
      ['Timely / trend', 'A fast spike',
        'A quick take on news or a new release while people are searching for it.',
        'Views in the first 48 hours',
        ['What is the news or release, and when did it happen?', 'What do you add that others will not?'],
        [['Scripting', 'Planned to publish within 48 hours of the news'], ['Editing', 'The news is named in the title'],
          ['Published', 'Checked views in the first 48 hours']]],
    ];
    const addS = db.prepare('INSERT INTO strategies (name, goal, summary, measure, position) VALUES (?, ?, ?, ?, ?)');
    const addQ = db.prepare('INSERT INTO strategy_questions (strategy_id, text, position) VALUES (?, ?, ?)');
    const addI = db.prepare('INSERT INTO strategy_items (strategy_id, stage, text, position) VALUES (?, ?, ?, ?)');
    starters.forEach(([name, goal, summary, measure, questions, items], p) => {
      const id = addS.run(name, goal, summary, measure, p).lastInsertRowid;
      questions.forEach((q, i) => addQ.run(id, q, i));
      items.forEach(([stage, text], i) => addI.run(id, stage, text, i));
    });
  }

  // ---------- results ----------
  db.exec(`
    -- YouTube numbers logged after publishing, one row per video per checkpoint.
    -- period is a label: the standard '48h' and '30d', or something custom like '7d'.
    CREATE TABLE IF NOT EXISTS video_metrics (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      video_id   INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
      period     TEXT NOT NULL,
      views      INTEGER,
      ctr        REAL,               -- impressions click-through rate, percent
      avd        REAL,               -- average view duration, minutes
      subs       INTEGER,            -- subscribers gained
      comments   INTEGER,
      likes      INTEGER,
      note       TEXT NOT NULL DEFAULT '',   -- the strategy's own measure, in words
      noted_at   TEXT NOT NULL DEFAULT (date('now','localtime')),  -- local day the numbers were first logged
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (video_id, period)
    );
    CREATE INDEX IF NOT EXISTS idx_metrics_video ON video_metrics (video_id);
    CREATE INDEX IF NOT EXISTS idx_metrics_period ON video_metrics (period);
  `);

  // Migration: impressions and average percentage viewed, both straight from YouTube Studio.
  // They tell a thumbnail problem (low CTR) from a reach problem (few impressions) and a hook problem (low % viewed).
  {
    const cols = db.prepare('PRAGMA table_info(video_metrics)').all().map((c) => c.name);
    if (!cols.includes('impressions')) db.exec('ALTER TABLE video_metrics ADD COLUMN impressions INTEGER');
    if (!cols.includes('apv')) db.exec('ALTER TABLE video_metrics ADD COLUMN apv REAL');
    // Where the numbers came from: typed in ('manual') or pulled from YouTube ('youtube').
    if (!cols.includes('source')) db.exec("ALTER TABLE video_metrics ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'");
    // Shorts have no impressions or CTR. Studio shows them engaged views (views less replays),
    // viewed vs. swiped away (percent who chose to watch) and, with a related video set, the views
    // they sent to the long video.
    if (!cols.includes('engaged')) db.exec('ALTER TABLE video_metrics ADD COLUMN engaged INTEGER');
    if (!cols.includes('swipe')) db.exec('ALTER TABLE video_metrics ADD COLUMN swipe REAL');
    if (!cols.includes('long_views')) db.exec('ALTER TABLE video_metrics ADD COLUMN long_views INTEGER');
  }
});
