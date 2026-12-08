// Promotion: what to post where after a video goes out, what is due today, and the
// reminders that tell you so. Tasks come from a plan keyed to the publish date, so moving
// the date moves every open task with it.
import { db, registerSchema } from './db.js';
import { getSettings, isShort, localToday } from './schedule.js';
import { isConnected, checkpointWindow, thumbnailUrl } from './youtube.js';
import { METRIC_FIELDS } from './metrics.js';

export const PLATFORMS = {
  youtube: 'YouTube',
  reddit: 'Reddit',
  x: 'X',
  linkedin: 'LinkedIn',
  tiktok: 'TikTok',
  instagram: 'Instagram Reels',
  facebook: 'Facebook Reels',
  community: 'Forums & Discord',
};

// [key, days after publishing, platform, what to do]
const PLAN = {
  long: [
    ['yt-community', 0, 'youtube', 'Post on the Community tab: the thumbnail and one question'],
    ['yt-pin', 0, 'youtube', 'Pin a comment that asks viewers a question'],
    ['x-clip', 0, 'x', 'Post a 30–60 s clip natively with a one-line hook; link in the first reply'],
    ['reddit-post', 1, 'reddit', 'Write a value-first text post in a subreddit that fits (check its self-promotion rules); link at the end or in a comment'],
    ['linkedin-post', 2, 'linkedin', 'Share one lesson from the video with a native clip or a carousel'],
    ['community-answer', 7, 'community', 'Answer a question in a forum or Discord where this video helps; link it only if it answers the question'],
    ['x-second-wave', 14, 'x', 'Second wave: share a different clip or the key number from the video'],
  ],
  short: [
    ['tiktok-upload', 0, 'tiktok', 'Upload the same vertical clip to TikTok (no other app’s watermark)'],
    ['instagram-upload', 0, 'instagram', 'Upload it to Instagram Reels'],
    ['facebook-upload', 0, 'facebook', 'Upload it to Facebook Reels'],
  ],
};
export const planFor = (kind) => PLAN[kind];

registerSchema(function promotionSchema() {
  db.exec(`
    -- Promotion tasks. plan_key is set for tasks made from the plan (due = publish date + offset_days);
    -- custom tasks have no plan_key and carry their own due_date.
    CREATE TABLE IF NOT EXISTS promo_tasks (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      video_id    INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
      plan_key    TEXT,
      platform    TEXT NOT NULL DEFAULT '',
      text        TEXT NOT NULL,
      offset_days INTEGER,
      due_date    TEXT,
      state       TEXT NOT NULL DEFAULT 'open',   -- open | done | skipped
      post_url    TEXT NOT NULL DEFAULT '',
      done_at     TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (video_id, plan_key)
    );
    CREATE INDEX IF NOT EXISTS idx_promo_video ON promo_tasks (video_id);

    -- The last local day a reminder went out for each due item, so each one nags once a day at most.
    CREATE TABLE IF NOT EXISTS notify_log (key TEXT PRIMARY KEY, day TEXT NOT NULL);
  `);
  {
    const def = db.prepare('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)');
    def.run('promo_platforms', Object.keys(PLATFORMS).join(','));
    def.run('notify_enabled', '1');
    def.run('notify_hour', '9');
  }
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STATES = ['open', 'done', 'skipped'];
const bad = (m) => { const e = new Error(m); e.status = 400; return e; };
export const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return localToday(d); };
const setting = (key) => db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key)?.value ?? '';

export function promoSettings() {
  const platforms = setting('promo_platforms').split(',').filter((p) => p in PLATFORMS);
  const hour = Number(setting('notify_hour'));
  return { platforms, notify_enabled: setting('notify_enabled') === '1', notify_hour: Number.isInteger(hour) ? hour : 9, all_platforms: PLATFORMS };
}

export function savePromoSettings(body) {
  const set = db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  if ('platforms' in body) {
    if (!Array.isArray(body.platforms)) throw bad('platforms must be a list');
    set.run('promo_platforms', body.platforms.filter((p) => p in PLATFORMS).join(','));
  }
  if ('notify_enabled' in body) set.run('notify_enabled', body.notify_enabled ? '1' : '0');
  if ('notify_hour' in body) {
    const h = Number(body.notify_hour);
    if (!Number.isInteger(h) || h < 0 || h > 23) throw bad('Reminder hour must be from 0 to 23');
    set.run('notify_hour', String(h));
  }
  syncAllPromo();
  return promoSettings();
}

const tagsOf = db.prepare('SELECT t.id FROM tags t JOIN video_tags vt ON vt.tag_id = t.id WHERE vt.video_id = ?');
const videoIsShort = (id, settings = getSettings()) => isShort(tagsOf.all(id), settings);

// Make sure a video has its plan's tasks. A video gets a plan once it is past Idea and has a
// publish date. Tasks for platforms you switched off are removed unless you already acted on them.
export function syncPromo(videoId) {
  const v = db.prepare('SELECT id, status, publish_date FROM videos WHERE id = ?').get(videoId);
  if (!v) return;
  const { platforms } = promoSettings();
  const plan = PLAN[videoIsShort(v.id) ? 'short' : 'long'];
  const keys = new Set(plan.map(([k]) => k));
  // A Short that became a long video (or the other way round) drops the other plan's untouched tasks.
  for (const t of db.prepare("SELECT id, plan_key, platform FROM promo_tasks WHERE video_id = ? AND plan_key IS NOT NULL AND state = 'open'").all(v.id)) {
    if (!keys.has(t.plan_key) || !platforms.includes(t.platform)) db.prepare('DELETE FROM promo_tasks WHERE id = ?').run(t.id);
  }
  if (v.status === 'Idea' || !v.publish_date) return;
  const ins = db.prepare('INSERT OR IGNORE INTO promo_tasks (video_id, plan_key, platform, text, offset_days) VALUES (?, ?, ?, ?, ?)');
  for (const [key, offset, platform, text] of plan) {
    if (platforms.includes(platform)) ins.run(v.id, key, platform, text, offset);
  }
}

export function syncAllPromo() {
  for (const { id } of db.prepare('SELECT id FROM videos').all()) syncPromo(id);
}

const dueOf = (t, publishDate) => (t.plan_key ? (publishDate ? addDays(publishDate, t.offset_days) : null) : t.due_date);

export function getPromoTasks(videoId) {
  const v = db.prepare('SELECT publish_date FROM videos WHERE id = ?').get(videoId);
  return db.prepare('SELECT * FROM promo_tasks WHERE video_id = ?').all(videoId)
    .map((t) => ({ ...t, due: dueOf(t, v?.publish_date), platform_name: PLATFORMS[t.platform] || '' }))
    .sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.id - b.id);
}

export function promoProgress(videoId) {
  const tasks = getPromoTasks(videoId);
  const today = localToday();
  return {
    total: tasks.length,
    done: tasks.filter((t) => t.state !== 'open').length,
    overdue: tasks.filter((t) => t.state === 'open' && t.due && t.due < today).length,
  };
}

// ---------- what is due ----------

const hasNumbers = (row) => !!row && METRIC_FIELDS.some((f) => row[f] != null);

/**
 * Everything waiting on you, with a due date: promotion posts, Shorts to cut, videos to publish
 * and numbers to log. Each item has a stable key, so a reminder can be sent once per day.
 * `until` limits it to items due on or before that day.
 */
export function dueItems({ until = null } = {}) {
  syncAllPromo(); // dates and stages change in many places; the plan catches up here
  const today = localToday();
  const settings = getSettings();
  const items = [];
  const videos = db.prepare('SELECT id, slug, title, status, publish_date, parent_id, skip_shorts, youtube_id FROM videos').all();
  const autoPull = isConnected();
  const shortsCount = db.prepare('SELECT COUNT(*) AS n FROM videos WHERE parent_id = ?');
  const metricRow = db.prepare('SELECT * FROM video_metrics WHERE video_id = ? AND period = ?');
  const ref = (v) => ({ video_id: v.id, slug: v.slug, video_title: v.title, is_short: videoIsShort(v.id, settings), thumbnail_url: thumbnailUrl(v) });

  for (const v of videos) {
    const short = videoIsShort(v.id, settings);
    // Publish day
    if (v.publish_date && v.status !== 'Published' && v.status !== 'Idea') {
      items.push({ key: `publish:${v.id}:${v.publish_date}`, kind: 'publish', due: v.publish_date, ...ref(v),
        text: short ? 'Post this Short on YouTube' : 'Publish this video on YouTube' });
    }
    // Shorts to cut, three days before the long video goes out (or now, if it already has)
    const want = settings.shorts_per_video;
    if (!short && want && !v.skip_shorts && v.status !== 'Idea' && v.publish_date) {
      const have = shortsCount.get(v.id).n;
      if (have < want) {
        items.push({ key: `shorts:${v.id}:${have}`, kind: 'shorts', due: addDays(v.publish_date, -3), ...ref(v),
          text: `Cut ${want - have} more Short${want - have === 1 ? '' : 's'} from this video (${have}/${want})` });
      }
    }
    // Numbers to log
    if (v.status === 'Published' && v.publish_date) {
      for (const [period, days, label] of [['48h', 2, '48-hour'], ['30d', 30, '30-day']]) {
        if (!hasNumbers(metricRow.get(v.id, period))) {
          // A linked video's numbers come in on their own once YouTube has them, so only
          // remind if that has not happened a day after they should have.
          const pulled = autoPull && v.youtube_id;
          const w = checkpointWindow(v.publish_date, period);
          items.push({ key: `results:${v.id}:${period}`, kind: 'results', due: pulled ? addDays(w.ready_on, 1) : addDays(v.publish_date, days), ...ref(v),
            text: pulled ? `The ${label} numbers did not come in from YouTube: pull them on the video's page` : `Log the ${label} numbers from YouTube Studio` });
        }
      }
    }
    // Promotion posts
    for (const t of getPromoTasks(v.id)) {
      if (t.state !== 'open' || !t.due) continue;
      // A plan task for a video that is not out yet waits for the video.
      if (t.plan_key && v.status !== 'Published') continue;
      items.push({ key: `task:${t.id}`, kind: 'promo', task_id: t.id, platform: t.platform, platform_name: t.platform_name,
        due: t.due, text: t.text, ...ref(v) });
    }
  }
  return items
    .filter((i) => !until || i.due <= until)
    .map((i) => ({ ...i, overdue: i.due < today, today: i.due === today }))
    .sort((a, b) => a.due.localeCompare(b.due) || a.video_title.localeCompare(b.video_title));
}

// ---------- reminders ----------

/**
 * Items that should be announced now: due today or earlier, not yet announced today, and only
 * from the reminder hour on. Marks them announced. Returns [] when reminders are off.
 */
export function takeReminders(now = new Date()) {
  const s = promoSettings();
  if (!s.notify_enabled || now.getHours() < s.notify_hour) return [];
  const today = localToday(now);
  const last = db.prepare('SELECT day FROM notify_log WHERE key = ?');
  const fresh = dueItems({ until: today }).filter((i) => last.get(i.key)?.day !== today);
  const mark = db.prepare('INSERT INTO notify_log (key, day) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET day = excluded.day');
  for (const i of fresh) mark.run(i.key, today);
  return fresh;
}

// One line for the notification banner: the count, then the first couple of items.
export function reminderText(items) {
  const n = items.length;
  const title = `${n} thing${n === 1 ? '' : 's'} to do for the channel`;
  const lines = items.slice(0, 2).map((i) => `${i.platform_name ? `${i.platform_name}: ` : ''}${i.video_title}`);
  return { title, body: lines.join(' · ') + (n > 2 ? ` · +${n - 2} more` : '') };
}

// ---------- routes ----------

function parseTask(body, { partial = false } = {}) {
  const out = {};
  if (!partial || 'text' in body) {
    const text = String(body.text ?? '').trim();
    if (!text) throw bad('Say what to do');
    if (text.length > 300) throw bad('Keep it under 300 characters');
    out.text = text;
  }
  if (!partial || 'due_date' in body) {
    const d = body.due_date;
    if (d && (!DATE_RE.test(String(d)) || Number.isNaN(Date.parse(d)))) throw bad('Due date must be a date like 2026-12-31');
    out.due_date = d || null;
  }
  if ('platform' in body) out.platform = body.platform in PLATFORMS ? body.platform : '';
  if ('state' in body) {
    if (!STATES.includes(body.state)) throw bad('State is open, done or skipped');
    out.state = body.state;
  }
  if ('post_url' in body) {
    const u = String(body.post_url ?? '').trim();
    if (u && !/^https?:\/\/\S+$/i.test(u)) throw bad('The post link must start with http:// or https://');
    out.post_url = u.slice(0, 500);
  }
  return out;
}

export function registerPromotionRoutes({ route, HttpError, readJson, getVideo }) {
  route('GET', '/api/promo-settings', () => promoSettings());
  route('PUT', '/api/promo-settings', async (req) => savePromoSettings(await readJson(req)));

  route('GET', '/api/due', (_r, _p, url) => {
    const days = Number(url.searchParams.get('days') ?? 0);
    if (!Number.isInteger(days) || days < 0 || days > 365) throw new HttpError(400, 'days must be from 0 to 365');
    return { today: localToday(), items: dueItems({ until: addDays(localToday(), days) }) };
  });

  route('POST', '/api/videos/:id/promo', async (req, { id }) => {
    getVideo(Number(id));
    const t = parseTask(await readJson(req));
    db.prepare('INSERT INTO promo_tasks (video_id, platform, text, due_date) VALUES (?, ?, ?, ?)')
      .run(Number(id), t.platform ?? '', t.text, t.due_date);
    return [201, getPromoTasks(Number(id))];
  });

  route('PATCH', '/api/promo/:id', async (req, { id }) => {
    const row = db.prepare('SELECT * FROM promo_tasks WHERE id = ?').get(Number(id));
    if (!row) throw new HttpError(404, 'Task not found');
    const t = parseTask(await readJson(req), { partial: true });
    if (row.plan_key) delete t.due_date; // plan tasks follow the publish date
    const next = { ...row, ...t };
    db.prepare(`UPDATE promo_tasks SET text = ?, platform = ?, due_date = ?, state = ?, post_url = ?,
      done_at = CASE WHEN ? = 'open' THEN NULL ELSE COALESCE(done_at, datetime('now')) END WHERE id = ?`)
      .run(next.text, next.platform, next.due_date, next.state, next.post_url, next.state, row.id);
    return getPromoTasks(row.video_id);
  });

  route('DELETE', '/api/promo/:id', (_r, { id }) => {
    const row = db.prepare('SELECT * FROM promo_tasks WHERE id = ?').get(Number(id));
    if (!row) throw new HttpError(404, 'Task not found');
    // A plan task would come straight back, so removing one means skipping it.
    if (row.plan_key) db.prepare("UPDATE promo_tasks SET state = 'skipped', done_at = datetime('now') WHERE id = ?").run(row.id);
    else db.prepare('DELETE FROM promo_tasks WHERE id = ?').run(row.id);
    return getPromoTasks(row.video_id);
  });
}
