// Results: the YouTube numbers logged after publishing, and what they say by strategy, style and tag.
import { db } from './db.js';
import { getSettings, isShort, localToday } from './schedule.js';
import { thumbnailUrl } from './youtube.js';

export const METRIC_FIELDS = ['views', 'impressions', 'ctr', 'avd', 'apv', 'subs', 'comments', 'likes', 'engaged', 'swipe', 'long_views'];
export const INT_FIELDS = ['views', 'impressions', 'subs', 'comments', 'likes', 'engaged', 'long_views'];   // integers
export const DEC_FIELDS = ['ctr', 'avd', 'apv', 'swipe'];                                                  // decimals
// What YouTube Studio shows for each kind. Shorts have no impressions or CTR: they are judged on
// how many viewers chose to watch instead of swiping away (swipe, a percent), on engaged views
// (views without the replays) and on how many views they sent to the long video (long_views).
export const KIND_FIELDS = {
  long: ['views', 'impressions', 'ctr', 'avd', 'apv', 'subs', 'comments', 'likes'],
  short: ['views', 'engaged', 'swipe', 'avd', 'apv', 'long_views', 'subs', 'comments', 'likes'],
};
export const STD_PERIODS = ['48h', '30d'];
export const PERIOD_LABELS = { '48h': '48 hours after publishing', '30d': '30 days after publishing' };

const RANGES = { views: [0, 1e9], impressions: [0, 1e10], apv: [0, 1000], subs: [0, 1e7], comments: [0, 1e7], likes: [0, 1e7], ctr: [0, 100], avd: [0, 1440],
  engaged: [0, 1e9], swipe: [0, 100], long_views: [0, 1e9] };
const KINDS = ['long', 'short', 'all'];
const PERIOD_RE = /^[a-z0-9][a-z0-9 ._+-]{0,19}$/;
// A checkpoint labelled 48 or 30 ticks the matching checklist item, the way shorts.js ticks the link item.
const TICKS = [['48', /48\s*hours?/i], ['30', /30\s*days?/i]];
// views and counts read as integers, rates to 1dp, watch time to 2dp
const PRECISION = { views: 0, impressions: 0, ctr: 1, avd: 2, apv: 1, subs_per_1k: 1, comments_per_1k: 1, engaged: 0, swipe: 1, long_views: 0 };

const bad = (message) => { const err = new Error(message); err.status = 400; return err; };
const round = (x, dp) => (typeof x === 'number' && Number.isFinite(x) ? Number(x.toFixed(dp)) : null);
const hasNumbers = (row) => !!row && METRIC_FIELDS.some((f) => row[f] != null);
// SQL for "this snapshot has a real number in it", optionally qualified by a table alias.
// A row holding only a note is not a logged result: an empty field is not a zero.
export const numbersSql = (alias = '') => `(${METRIC_FIELDS.map((f) => `${alias ? `${alias}.` : ''}${f} IS NOT NULL`).join(' OR ')})`;
const ANY_NUMBER = numbersSql();

// One SQL rule for "this video has numbers", shared by the list filter, the dashboard and analytics
// so the three can never disagree. A video that is not published yet cannot have numbers, so
// nothing is ever waiting on it.
const loggedSql = (table) => `EXISTS (SELECT 1 FROM video_metrics m WHERE m.video_id = ${table}.id AND ${numbersSql('m')})`;
const waitingSql = (table) => [`${table}.status = 'Published'`, `NOT ${loggedSql(table)}`];

/** Whether a video has any numbers logged (for the Videos list). */
export const videoHasNumbers = (id) => !!db.prepare(`SELECT 1 FROM videos v WHERE v.id = ? AND ${loggedSql('v')}`).get(id);

// The WHERE fragments behind GET /api/videos?results=open|done.
export const resultsCondition = (mode) =>
  mode === 'open' ? waitingSql('v') : mode === 'done' ? [loggedSql('v')] : [];

const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return localToday(d); };

// ---------- input ----------

// '48H ' → '48h'; nothing at all means the standard first checkpoint.
export function normalizePeriod(v) {
  const s = String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!s) return STD_PERIODS[0];
  if (!PERIOD_RE.test(s)) throw bad('Checkpoints are labelled like "48h" or "30 days"');
  return s;
}

export function parseMetrics(body) {
  const values = {};
  let hasData = false;
  for (const f of METRIC_FIELDS) {
    const v = typeof body[f] === 'string' ? body[f].trim() : body[f];
    if (v === undefined || v === null || v === '') { values[f] = null; continue; }
    const n = Number(v);
    if (!Number.isFinite(n)) throw bad(`"${f}" is not a number`);
    const [lo, hi] = RANGES[f];
    if (n < lo || n > hi) throw bad(`"${f}" must be between ${lo} and ${hi}`);
    // Watch time keeps 4 places: a Short's is typed in seconds and must read back as typed (23 s is 0.3833 min).
    values[f] = round(n, INT_FIELDS.includes(f) ? 0 : f === 'avd' ? 4 : 2);
    hasData = true;
  }
  return { values, note: String(body.note ?? '').slice(0, 2000), hasData };
}

// ---------- one video ----------

const metricRow = db.prepare('SELECT * FROM video_metrics WHERE video_id = ? AND period = ?');

const metricsRows = db.prepare(`
  SELECT id, period, ${METRIC_FIELDS.join(', ')}, note, noted_at, source, updated_at
  FROM video_metrics WHERE video_id = ?
  ORDER BY CASE period WHEN '48h' THEN 0 WHEN '30d' THEN 1 ELSE 2 END, created_at, id
`);

export const getMetrics = (videoId) =>
  metricsRows.all(videoId).map((m) => ({ id: m.id, period: m.period, label: PERIOD_LABELS[m.period] || m.period, ...m }));

// How the two standard checkpoints are doing: which have numbers, which are still empty.
export function metricsSummary(videoId) {
  const have = new Set(db.prepare(`SELECT period FROM video_metrics WHERE video_id = ? AND (${ANY_NUMBER})`)
    .all(videoId).map((r) => r.period));
  const logged = STD_PERIODS.filter((p) => have.has(p));
  return { logged, missing: STD_PERIODS.filter((p) => !have.has(p)), done: logged.length, total: STD_PERIODS.length };
}

// The snapshot to judge the video by: 30 days if it has numbers, else 48 hours.
export function bestMetrics(videoId) {
  return [metricRow.get(videoId, '30d'), metricRow.get(videoId, '48h')].find(hasNumbers) ?? null;
}

export function saveMetrics(videoId, period, body) {
  const p = normalizePeriod(period);
  const { values, note, hasData } = parseMetrics(body);
  const wasEmpty = !hasNumbers(metricRow.get(videoId, p));
  if (!hasData && !note.trim()) {
    db.prepare('DELETE FROM video_metrics WHERE video_id = ? AND period = ?').run(videoId, p);
  } else {
    // noted_at is a day the user reads next to the publish date, so it is a local day like
    // publish_date — date('now') would stamp tomorrow's date after 7pm.
    const day = localToday();
    db.prepare(`
      INSERT INTO video_metrics (video_id, period, ${METRIC_FIELDS.join(', ')}, note, noted_at, updated_at)
      VALUES (?, ?, ${METRIC_FIELDS.map(() => '?').join(', ')}, ?, ?, datetime('now'))
      ON CONFLICT(video_id, period) DO UPDATE SET
        ${METRIC_FIELDS.map((f) => `${f} = excluded.${f}`).join(', ')},
        note = excluded.note,
        noted_at = CASE WHEN ? THEN ? ELSE noted_at END,
        source = 'manual',
        updated_at = datetime('now')
    `).run(videoId, p, ...METRIC_FIELDS.map((f) => values[f]), note, day, wasEmpty ? 1 : 0, day);
  }
  syncResultItems(videoId, p);
  db.prepare(`UPDATE videos SET updated_at = datetime('now') WHERE id = ?`).run(videoId);
  return getMetrics(videoId);
}

export function deleteMetrics(videoId, period) {
  const p = normalizePeriod(period);
  db.prepare('DELETE FROM video_metrics WHERE video_id = ? AND period = ?').run(videoId, p);
  syncResultItems(videoId, p);
  db.prepare(`UPDATE videos SET updated_at = datetime('now') WHERE id = ?`).run(videoId);
  return getMetrics(videoId);
}

// Keep the checklist honest about what has actually been logged: a snapshot with numbers
// ticks "…after 48 hours" / "…after 30 days", a cleared one unticks it again.
export function syncResultItems(videoId, period) {
  const p = normalizePeriod(period);
  const tick = TICKS.find(([n]) => p.includes(n));
  if (!tick) return;
  const done = hasNumbers(metricRow.get(videoId, p));
  for (const it of db.prepare('SELECT id, text, done FROM video_checklist_items WHERE video_id = ?').all(videoId)) {
    if (tick[1].test(it.text) && !!it.done !== done) {
      db.prepare(`UPDATE video_checklist_items SET done = ?, done_at = CASE WHEN ? THEN datetime('now') ELSE NULL END WHERE id = ?`)
        .run(done ? 1 : 0, done ? 1 : 0, it.id);
    }
  }
}

// ---------- the numbers themselves ----------

// Median and mean of each measure over the given videos, ignoring blanks.
export function resultStats(rows) {
  const stat = (xs, field) => {
    const nums = xs.filter((x) => typeof x === 'number' && Number.isFinite(x));
    if (!nums.length) return null;
    const sorted = [...nums].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const dp = PRECISION[field];
    return { median: round(median, dp), mean: round(nums.reduce((a, b) => a + b, 0) / nums.length, dp) };
  };
  const per1k = (f) => rows.map((r) => (r.views > 0 && r[f] != null ? r[f] * 1000 / r.views : null));
  const value = (f) => rows.map((r) => (typeof r[f] === 'number' ? r[f] : null));
  return {
    n: rows.length,
    views: stat(value('views'), 'views'),
    ctr: stat(value('ctr'), 'ctr'),
    avd: stat(value('avd'), 'avd'),
    impressions: stat(value('impressions'), 'impressions'),
    apv: stat(value('apv'), 'apv'),
    subs_per_1k: stat(per1k('subs'), 'subs_per_1k'),
    comments_per_1k: stat(per1k('comments'), 'comments_per_1k'),
    engaged: stat(value('engaged'), 'engaged'),
    swipe: stat(value('swipe'), 'swipe'),
    long_views: stat(value('long_views'), 'long_views'),
  };
}

// One query per relation, keyed by video id — analytics() must not go N+1 over the list.
const placeholders = (n) => Array(n).fill('?').join(', ');

function byVideo(ids, sql, pick) {
  const map = new Map(ids.map((id) => [id, []]));
  for (const r of (ids.length ? db.prepare(sql).all(...ids) : [])) map.get(r.video_id)?.push(pick(r));
  return map;
}

/**
 * Rank strategies, styles and tags by the numbers logged for the videos that use them.
 * Shorts and long videos are never mixed in one ranking: their view counts are not comparable.
 */
export function analytics({ period = 'best', days = 0, kind = 'long' } = {}) {
  const settings = getSettings();
  const wanted = period === 'best' ? null : normalizePeriod(period);

  const rows = db.prepare(`
    SELECT v.id, v.slug, v.title, v.status, v.publish_date, v.strategy_id, s.name AS strategy, s.goal AS strategy_goal,
           m.period, m.views, m.impressions, m.ctr, m.avd, m.apv, m.subs, m.comments, m.engaged, m.swipe, m.long_views
    FROM videos v JOIN video_metrics m ON m.video_id = v.id
    LEFT JOIN strategies s ON s.id = v.strategy_id
    WHERE ${wanted ? 'm.period = ?' : `m.period IN (${placeholders(STD_PERIODS.length)})`}
  `).all(...(wanted ? [wanted] : STD_PERIODS));

  // One snapshot per video: 30 days when it has numbers, else 48 hours.
  const chosen = new Map();
  for (const r of rows) {
    if (!hasNumbers(r)) continue;
    const cur = chosen.get(r.id);
    if (!cur || (cur.period !== STD_PERIODS[1] && r.period === STD_PERIODS[1])) chosen.set(r.id, r);
  }

  const ids = [...chosen.keys()];
  const tags = byVideo(ids, `
    SELECT vt.video_id, t.id, t.name, t.color FROM video_tags vt JOIN tags t ON t.id = vt.tag_id
    WHERE vt.video_id IN (${placeholders(ids.length)}) ORDER BY t.name`, (r) => ({ id: r.id, name: r.name, color: r.color }));
  const styles = byVideo(ids, `
    SELECT vs.video_id, s.id, s.name, s.format FROM video_styles vs JOIN styles s ON s.id = vs.style_id
    WHERE vs.video_id IN (${placeholders(ids.length)}) ORDER BY s.name`, (r) => ({ id: r.id, name: r.name, format: r.format }));

  const since = days ? daysAgo(days) : null;
  const scoped = [...chosen.values()].filter((r) => {
    if (since && (!r.publish_date || r.publish_date < since)) return false;
    return kind === 'all' || (kind === 'short') === isShort(tags.get(r.id) || [], settings);
  });

  const groups = { strategy: new Map(), style: new Map(), tag: new Map() };
  const addTo = (map, key, base, row) => {
    let g = map.get(key);
    if (!g) map.set(key, (g = { ...base, n: 0, rows: [] }));
    g.n++; g.rows.push(row);
  };
  for (const r of scoped) {
    if (r.strategy_id) addTo(groups.strategy, r.strategy_id, { id: r.strategy_id, name: r.strategy, goal: r.strategy_goal }, r);
    for (const s of styles.get(r.id) || []) addTo(groups.style, s.id, { id: s.id, name: s.name, format: s.format }, r);
    for (const t of tags.get(r.id) || []) addTo(groups.tag, t.id, { id: t.id, name: t.name, color: t.color }, r);
  }
  const ranked = (map) => [...map.values()]
    .map(({ rows: rs, ...g }) => ({ ...g, stats: resultStats(rs) }))
    .filter((g) => g.n)
    .sort((a, b) => {
      const [x, y] = [a.stats.views, b.stats.views];
      return (!!y - !!x) || ((y?.median ?? 0) - (x?.median ?? 0)) || String(a.name).localeCompare(String(b.name));
    });

  const byViews = [...scoped].sort((a, b) => (b.views ?? -1) - (a.views ?? -1) || a.title.localeCompare(b.title));
  const ytOf = db.prepare('SELECT id, youtube_id FROM videos WHERE id = ?');
  const thumb = (id) => { const v = ytOf.get(id); return v ? thumbnailUrl(v) : null; };
  const title = (r) => ({ id: r.id, slug: r.slug, title: r.title, thumbnail_url: thumb(r.id), views: round(r.views, 0), ctr: round(r.ctr, 1), swipe: round(r.swipe, 1), avd: round(r.avd, 2), strategy: r.strategy });

  return {
    period: wanted ?? 'best',
    days, kind,
    count: scoped.length,
    channel: resultStats(scoped),
    by_strategy: ranked(groups.strategy),
    by_style: ranked(groups.style),
    by_tag: ranked(groups.tag),
    top: byViews.slice(0, 5).map(title),
    bottom: byViews.length >= 4 ? byViews.slice(-3).reverse().map(title) : [],
    // Published videos with nothing logged, whatever their kind or age: the list to chase.
    missing: db.prepare(`
      SELECT id, slug, title, status, publish_date FROM videos
      WHERE ${waitingSql('videos').join(' AND ')}
      ORDER BY publish_date IS NULL, publish_date DESC, id DESC
    `).all(),
  };
}

// Published videos whose numbers were never logged — the mirror of videosNeedingShorts(), and
// the same rule as analytics().missing. A video still in editing cannot have numbers yet.
export function videosNeedingResults(hydrate) {
  const videos = db.prepare(`
    SELECT * FROM videos
    WHERE ${waitingSql('videos').join(' AND ')}
    ORDER BY publish_date IS NULL, publish_date DESC, updated_at DESC
  `).all().map(hydrate);
  return { videos };
}

// ---------- routes ----------

export function registerMetricsRoutes({ route, HttpError, readJson, getVideo }) {
  route('PUT', '/api/videos/:id/metrics/:period', async (req, { id, period }) => {
    getVideo(Number(id));
    return { metrics: saveMetrics(Number(id), period, await readJson(req)) };
  });

  route('DELETE', '/api/videos/:id/metrics/:period', (_r, { id, period }) => {
    getVideo(Number(id));
    return { metrics: deleteMetrics(Number(id), period) };
  });

  route('GET', '/api/analytics', (_r, _p, url) => {
    const days = Number(url.searchParams.get('days') ?? 0);
    if (!Number.isInteger(days) || days < 0 || days > 3650) throw new HttpError(400, 'days must be a whole number from 0 to 3650');
    const kind = url.searchParams.get('kind');
    return analytics({ period: url.searchParams.get('period') || 'best', days, kind: KINDS.includes(kind) ? kind : 'long' });
  });
}
