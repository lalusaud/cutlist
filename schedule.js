// Publishing calendar: publish dates, the weekly posting goal and what is coming up.
import { db } from './db.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function getSettings() {
  const s = Object.fromEntries(db.prepare('SELECT key, value FROM app_settings').all().map((r) => [r.key, r.value]));
  const tagId = Number(s.shorts_tag_id) || null;
  return {
    goal_long_per_week: Number(s.goal_long_per_week) || 0,
    goal_shorts_per_week: Number(s.goal_shorts_per_week) || 0,
    shorts_per_video: Number(s.shorts_per_video) || 0,
    shorts_tag_id: tagId && db.prepare('SELECT 1 FROM tags WHERE id = ?').get(tagId) ? tagId : null,
  };
}

export const isShort = (tags, settings = getSettings()) =>
  settings.shorts_tag_id != null && tags.some((t) => t.id === settings.shorts_tag_id);

// undefined = not sent (keep what is stored), null = clear, else a valid date.
export function parsePublishDate(body) {
  if (!('publish_date' in body)) return undefined;
  const v = body.publish_date;
  if (v === null || v === '') return null;
  if (!DATE_RE.test(String(v)) || Number.isNaN(Date.parse(v))) {
    const e = new Error('Publish date must be a date like 2026-12-31'); e.status = 400; throw e;
  }
  return String(v);
}

// Today's date on this machine, as YYYY-MM-DD.
export const localToday = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return localToday(d); };

// What the dashboard shows: the next 14 days against the goal, plus anything overdue.
export function scheduleSummary(hydrate) {
  const today = localToday();
  const end = addDays(today, 13);
  const settings = getSettings();
  const upcoming = db.prepare(`SELECT * FROM videos WHERE publish_date BETWEEN ? AND ? AND status != 'Published' ORDER BY publish_date, id`)
    .all(today, end).map(hydrate);
  const overdue = db.prepare(`SELECT * FROM videos WHERE publish_date < ? AND status != 'Published' ORDER BY publish_date, id`)
    .all(today).map(hydrate);
  const unscheduled = db.prepare(`SELECT COUNT(*) AS n FROM videos WHERE publish_date IS NULL AND status != 'Published'`).get().n;
  const shorts = upcoming.filter((v) => v.is_short).length;
  return {
    today, end, settings, upcoming, overdue, unscheduled,
    planned: { long: upcoming.length - shorts, shorts },
    target: { long: settings.goal_long_per_week * 2, shorts: settings.goal_shorts_per_week * 2 },
  };
}

export function registerScheduleRoutes({ route, HttpError, readJson, getVideo, hydrate }) {
  route('GET', '/api/settings', () => getSettings());

  route('PUT', '/api/settings', async (req) => {
    const body = await readJson(req);
    const n = (v) => { const x = Number(v); if (!Number.isInteger(x) || x < 0 || x > 50) throw new HttpError(400, 'Goals must be whole numbers from 0 to 50'); return String(x); };
    const set = db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    if ('goal_long_per_week' in body) set.run('goal_long_per_week', n(body.goal_long_per_week));
    if ('goal_shorts_per_week' in body) set.run('goal_shorts_per_week', n(body.goal_shorts_per_week));
    if ('shorts_per_video' in body) set.run('shorts_per_video', n(body.shorts_per_video));
    if ('shorts_tag_id' in body) set.run('shorts_tag_id', body.shorts_tag_id ? String(Number(body.shorts_tag_id)) : '');
    return getSettings();
  });

  // Videos with a publish date in [from, to], plus unpublished videos without a date.
  route('GET', '/api/calendar', (_r, _p, url) => {
    const from = url.searchParams.get('from'), to = url.searchParams.get('to');
    if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '')) throw new HttpError(400, 'from and to must be dates');
    return {
      today: localToday(),
      settings: getSettings(),
      videos: db.prepare('SELECT * FROM videos WHERE publish_date BETWEEN ? AND ? ORDER BY publish_date, id').all(from, to).map(hydrate),
      overdue: db.prepare(`SELECT * FROM videos WHERE publish_date < ? AND status != 'Published' ORDER BY publish_date, id`).all(localToday()).map(hydrate),
      unscheduled: db.prepare(`SELECT * FROM videos WHERE publish_date IS NULL AND status != 'Published' ORDER BY updated_at DESC`).all().map(hydrate),
    };
  });

  // Set or clear just the publish date (used by drag and drop on the calendar).
  route('PATCH', '/api/videos/:id/schedule', async (req, { id }) => {
    getVideo(Number(id));
    const date = parsePublishDate({ publish_date: null, ...(await readJson(req)) });
    db.prepare(`UPDATE videos SET publish_date = ?, updated_at = datetime('now') WHERE id = ?`).run(date, Number(id));
    return getVideo(Number(id));
  });
}
