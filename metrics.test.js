// Tests for Results: what the app accepts as YouTube numbers, and what those numbers say by strategy, style and tag.
// Run with `npm test`. node --test gives each file its own process, so the throwaway database below cannot clash with anything.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// db.js opens the database the moment it is imported, so the throwaway path has to be set before that.
const tmp = mkdtempSync(join(tmpdir(), 'cutlist-metrics-test-'));
process.env.CUTLIST_DB = join(tmp, 'test.db');

const { db, setVideoSlug } = await import('./db.js');
const {
  METRIC_FIELDS, KIND_FIELDS, normalizePeriod, parseMetrics, getMetrics, metricsSummary,
  bestMetrics, saveMetrics, deleteMetrics, syncResultItems, resultStats, analytics,
  resultsCondition, videosNeedingResults,
} = await import('./metrics.js');

test('teardown removes the throwaway database', (t) => t.after(() => rmSync(tmp, { recursive: true, force: true })));

// ---------- fixtures ----------

const run = (sql, ...args) => db.prepare(sql).run(...args);
const today = new Date();
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysBack = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return iso(d); };

const strategyId = (name, goal = '') => Number(run('INSERT INTO strategies (name, goal) VALUES (?, ?)', name, goal).lastInsertRowid);
const tagId = (name) => Number(run('INSERT INTO tags (name) VALUES (?)', name).lastInsertRowid);
const styleId = (name) => Number(run('INSERT INTO styles (name, json_file) VALUES (?, ?)', name, `test-${name.toLowerCase()}.json`).lastInsertRowid);

function makeVideo({ title, status = 'Published', publish_date = iso(today), strategy_id = null } = {}) {
  const id = Number(run('INSERT INTO videos (title, status, publish_date, strategy_id) VALUES (?, ?, ?, ?)',
    title || `Video ${Date.now()} ${Math.random()}`, status, publish_date, strategy_id).lastInsertRowid);
  setVideoSlug(id, title || `Video ${id}`);
  return id;
}

const tagVideo = (videoId, tag) => run('INSERT OR IGNORE INTO video_tags (video_id, tag_id) VALUES (?, ?)', videoId, typeof tag === 'number' ? tag : tagId(tag));
const styleVideo = (videoId, style) => run('INSERT OR IGNORE INTO video_styles (video_id, style_id) VALUES (?, ?)', videoId, typeof style === 'number' ? style : styleId(style));
const addChecklist = (videoId, text) => run('INSERT INTO video_checklist_items (video_id, stage, text, position) VALUES (?, ?, ?, 0)', videoId, 'Publish', text);
const checklist = (videoId) => Object.fromEntries(db.prepare('SELECT text, done FROM video_checklist_items WHERE video_id = ?').all(videoId).map((r) => [r.text, !!r.done]));
const row = (videoId, period) => db.prepare('SELECT * FROM video_metrics WHERE video_id = ? AND period = ?').get(videoId, period);

const badRequest = (fn) => {
  try { fn(); } catch (e) { return e; }
  throw new Error('expected a rejection');
};

// Every test starts from an empty channel: analytics() ranks whatever is in the database, and
// the tests would otherwise be counting each other's videos. Starter tags stay put so that
// shorts_tag_id in settings keeps pointing at a tag that exists.
beforeEach(() => {
  db.exec('DELETE FROM video_metrics; DELETE FROM video_checklist_items; DELETE FROM video_tags; DELETE FROM video_styles; DELETE FROM video_slugs; DELETE FROM videos;');
  db.exec('DELETE FROM strategies; DELETE FROM styles;');
});

// ---------- periods ----------

test('period labels are tidy but forgiving', () => {
  assert.equal(normalizePeriod('48H'), '48h');
  assert.equal(normalizePeriod('  30 Days  '), '30 days');
  assert.equal(normalizePeriod('7d'), '7d');
  assert.equal(normalizePeriod(''), '48h', 'nothing at all means the standard first checkpoint');
  assert.equal(normalizePeriod(null), '48h');
});

test('a nonsense period is a 400, not a new checkpoint', () => {
  for (const bad of ['!! bad !!', 'a'.repeat(21), '-leading-dash', '🎉']) {
    const e = badRequest(() => normalizePeriod(bad));
    assert.equal(e.status, 400, `"${bad}" should be rejected`);
    assert.match(e.message, /Checkpoints are labelled/);
  }
});

// ---------- numbers ----------

test('numbers arrive as strings and leave as numbers', () => {
  const { values, hasData } = parseMetrics({ views: ' 42 ', ctr: '4.567', avd: '3', subs: '', likes: null });
  assert.equal(hasData, true);
  assert.equal(values.views, 42);
  assert.equal(values.ctr, 4.57, 'rates keep two decimals');
  assert.equal(values.avd, 3);
  assert.equal(values.subs, null, 'blank means never logged, not zero');
  assert.equal(values.comments, null);
});

test('everything blank is not a snapshot', () => {
  const { hasData } = parseMetrics({ views: '', ctr: null, note: '   ' });
  assert.equal(hasData, false);
});

test('a note alone is still worth saving', () => {
  const { hasData, note } = parseMetrics({ note: 'Thumbnail was the problem.' });
  assert.equal(hasData, false);
  assert.equal(note, 'Thumbnail was the problem.');
});

test('notes are clipped, not truncated into nonsense', () => {
  assert.equal(parseMetrics({ note: 'x'.repeat(5000) }).note.length, 2000);
});

test('sensible bounds, or the request is refused', () => {
  const cases = [
    ['views', -5], ['views', 1e9 + 1], ['ctr', 101], ['ctr', -1], ['avd', 1441], ['likes', 1e8], ['subs', -2],
  ];
  for (const [field, value] of cases) {
    const e = badRequest(() => parseMetrics({ [field]: value }));
    assert.equal(e.status, 400, `${field}=${value} should be refused`);
    assert.match(e.message, new RegExp(field));
  }
  assert.doesNotThrow(() => parseMetrics({ views: 0, ctr: 0, avd: 0, subs: 1e7, comments: 1e7, likes: 1e7 }));
  assert.doesNotThrow(() => parseMetrics({ views: 1e9, ctr: 100, avd: 1440 }));
});

test('a word in a number field is refused', () => {
  const e = badRequest(() => parseMetrics({ views: 'a lot' }));
  assert.equal(e.status, 400);
  assert.match(e.message, /views/);
});

// ---------- saving one video ----------

test('a snapshot is stored once per checkpoint and read back complete', () => {
  const v = makeVideo();
  const first = saveMetrics(v, '48h', { views: 1200, ctr: 5.5, avd: 2.25, subs: 12, comments: 8, likes: 60, note: 'Intro held up.' });
  assert.equal(first.length, 1);
  assert.equal(first[0].views, 1200);
  assert.equal(first[0].label, '48 hours after publishing');
  assert.match(first[0].noted_at, /^\d{4}-\d{2}-\d{2}$/);

  const again = saveMetrics(v, '48h', { views: 1500, ctr: 5.5, avd: 2.25, subs: 12, comments: 8, likes: 60 });
  assert.equal(again.length, 1, 'the same checkpoint updates, it does not duplicate');
  assert.equal(row(v, '48h').views, 1500);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM video_metrics WHERE video_id = ?').get(v).n, 1);
});

test('two checkpoints live side by side, 48 hours first', () => {
  const v = makeVideo();
  saveMetrics(v, '30d', { views: 9000 });
  saveMetrics(v, '48h', { views: 1200 });
  assert.deepEqual(getMetrics(v).map((m) => m.period), ['48h', '30d']);
});

test('noted_at records the first log, not every edit', () => {
  const v = makeVideo();
  saveMetrics(v, '48h', { views: 100 });
  run("UPDATE video_metrics SET noted_at = '2020-01-01' WHERE video_id = ? AND period = '48h'", v);
  saveMetrics(v, '48h', { views: 200 });
  assert.equal(row(v, '48h').noted_at, '2020-01-01');

  const fresh = makeVideo();
  saveMetrics(fresh, '30d', { note: 'only a note yet' });
  assert.equal(row(fresh, '30d').noted_at, iso(today), 'a first-ever log stamps today');
});

test('clearing every field clears the checkpoint', () => {
  const v = makeVideo();
  saveMetrics(v, '48h', { views: 500, note: 'keep me' });
  const after = saveMetrics(v, '48h', { views: '', note: '' });
  assert.deepEqual(after, []);
  assert.equal(row(v, '48h'), undefined);
});

test('a note alone survives, numbers are not mandatory', () => {
  const v = makeVideo();
  saveMetrics(v, '48h', { note: 'Deleted early, low retention.' });
  assert.equal(row(v, '48h').note, 'Deleted early, low retention.');
  assert.equal(row(v, '48h').views, null);
});

test('deleting a checkpoint leaves the other one alone', () => {
  const v = makeVideo();
  saveMetrics(v, '48h', { views: 100 });
  saveMetrics(v, '30d', { views: 900 });
  const left = deleteMetrics(v, '48h');
  assert.deepEqual(left.map((m) => m.period), ['30d']);
  assert.equal(deleteMetrics(v, 'nosuchperiod').length, 1, 'deleting something absent is not an error');
});

test('deleting a video takes its numbers with it', () => {
  const v = makeVideo();
  saveMetrics(v, '48h', { views: 100 });
  db.prepare('DELETE FROM videos WHERE id = ?').run(v);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM video_metrics WHERE video_id = ?').get(v).n, 0);
});

// ---------- how a video is doing ----------

test('the summary says which checkpoints still need numbers', () => {
  const v = makeVideo();
  assert.deepEqual(metricsSummary(v), { logged: [], missing: ['48h', '30d'], done: 0, total: 2 });
  saveMetrics(v, '48h', { views: 100 });
  assert.deepEqual(metricsSummary(v), { logged: ['48h'], missing: ['30d'], done: 1, total: 2 });
  saveMetrics(v, '30d', { note: 'no numbers yet' });
  assert.deepEqual(metricsSummary(v).logged, ['48h'], 'a note without numbers is not a logged checkpoint');
});

test('the video is judged by 30 days when it has them, else 48 hours', () => {
  const v = makeVideo();
  assert.equal(bestMetrics(v), null);
  saveMetrics(v, '48h', { views: 1200 });
  assert.equal(bestMetrics(v).period, '48h');
  saveMetrics(v, '30d', { note: 'numbers pending' });
  assert.equal(bestMetrics(v).period, '48h', 'an empty 30d does not count');
  saveMetrics(v, '30d', { views: 9000 });
  assert.equal(bestMetrics(v).period, '30d');
});

// ---------- the checklist keeps itself honest ----------

test('logging 48 hours ticks the 48-hour item; clearing unticks it', () => {
  const v = makeVideo();
  addChecklist(v, 'Note views and CTR after 48 hours');
  addChecklist(v, 'Note views and CTR after 30 days');
  saveMetrics(v, '48h', { views: 100 });
  assert.deepEqual(checklist(v), { 'Note views and CTR after 48 hours': true, 'Note views and CTR after 30 days': false });
  saveMetrics(v, '30d', { ctr: 4 });
  assert.deepEqual(checklist(v), { 'Note views and CTR after 48 hours': true, 'Note views and CTR after 30 days': true });
  saveMetrics(v, '48h', { views: '' });
  assert.equal(checklist(v)['Note views and CTR after 48 hours'], false, 'a cleared snapshot goes back to undone');
  assert.equal(db.prepare('SELECT done_at FROM video_checklist_items WHERE video_id = ? AND done = 0').get(v).done_at, null);
});

test('a side checkpoint leaves the standard items alone', () => {
  const v = makeVideo();
  addChecklist(v, 'Note views and CTR after 48 hours');
  saveMetrics(v, '7d', { views: 100 });
  assert.equal(checklist(v)['Note views and CTR after 48 hours'], false);
  syncResultItems(v, '7d');
  assert.equal(checklist(v)['Note views and CTR after 48 hours'], false);
});

// ---------- what the numbers mean ----------

test('medians, not means, lead the summary', () => {
  const stats = resultStats([
    { views: 1000, ctr: 4, avd: 2.5, subs: 10, comments: 5 },
    { views: 2000, ctr: 6, avd: 3.5, subs: 10, comments: 0 },
    { views: 6000, ctr: 8, avd: 4, subs: 60, comments: 12 },
  ]);
  assert.equal(stats.n, 3);
  assert.deepEqual(stats.views, { median: 2000, mean: 3000 }, 'one outlier must not carry the average');
  assert.deepEqual(stats.ctr, { median: 6, mean: 6 });
  assert.deepEqual(stats.avd, { median: 3.5, mean: 3.33 });
  assert.deepEqual(stats.subs_per_1k, { median: 10, mean: 8.3 });
  assert.deepEqual(stats.comments_per_1k, { median: 2, mean: 2.3 });
});

test('blanks are skipped rather than counted as zero', () => {
  const stats = resultStats([
    { views: 500, ctr: null, avd: undefined, subs: null, comments: 0 },
    { views: 1500, ctr: 2, avd: 1, subs: 3, comments: 3 },
  ]);
  assert.equal(stats.n, 2, 'a video with any number at all still counts');
  assert.deepEqual(stats.views, { median: 1000, mean: 1000 });
  assert.deepEqual(stats.ctr, { median: 2, mean: 2 });
  assert.deepEqual(stats.subs_per_1k, { median: 2, mean: 2 });
});

test('no numbers is stated honestly', () => {
  const stats = resultStats([]);
  assert.equal(stats.n, 0);
  for (const f of ['views', 'ctr', 'avd', 'subs_per_1k', 'comments_per_1k']) assert.equal(stats[f], null);
  assert.deepEqual(resultStats([{ views: 0, ctr: 0, avd: 0, subs: 0, comments: 0 }]).views, { median: 0, mean: 0 }, 'a real zero stays a zero');
});

test('subs per thousand views divides safely at zero views', () => {
  assert.equal(resultStats([{ views: 0, ctr: 1, avd: 1, subs: 5, comments: 5 }]).subs_per_1k, null);
});

// ---------- the analytics page ----------

test('strategies, styles and tags are ranked by the numbers that exist', () => {
  const wide = strategyId('Wide reach test', 'Get discovered');
  const niche = strategyId('Niche test');
  const tag = tagId('Test tag');
  const style = styleId('Test style');

  const a1 = makeVideo({ title: 'Wide one', strategy_id: wide });
  const a2 = makeVideo({ title: 'Wide two', strategy_id: wide });
  const b1 = makeVideo({ title: 'Niche one', strategy_id: niche });
  for (const v of [a1, a2, b1]) tagVideo(v, tag);
  styleVideo(a1, style);
  saveMetrics(a1, '48h', { views: 5000, ctr: 6, avd: 4, subs: 20, comments: 10 });
  saveMetrics(a2, '48h', { views: 1000, ctr: 4, avd: 2, subs: 4, comments: 2 });
  saveMetrics(b1, '48h', { views: 300, ctr: 9, avd: 8, subs: 9, comments: 1 });

  const data = analytics({});
  assert.equal(data.period, 'best');
  assert.equal(data.kind, 'long');
  assert.equal(data.days, 0);
  assert.equal(data.count, 3);

  assert.equal(data.by_strategy.length, 2);
  assert.deepEqual(data.by_strategy.map((s) => [s.name, s.n]), [['Wide reach test', 2], ['Niche test', 1]]);
  assert.deepEqual(data.by_strategy[0].stats.views, { median: 3000, mean: 3000 });
  assert.equal(data.by_strategy[0].goal, 'Get discovered');
  assert.equal(data.by_tag[0].name, 'Test tag');
  assert.equal(data.by_tag[0].n, 3);
  assert.deepEqual(data.by_style.map((s) => [s.name, s.n]), [['Test style', 1]]);

  assert.deepEqual(data.top.map((t) => t.title), ['Wide one', 'Wide two', 'Niche one']);
  assert.equal(data.top[0].views, 5000);
  assert.equal(data.bottom.length, 0, 'three videos is too few to call a worst');
});

test('a video with no numbers never influences a ranking', () => {
  const s = strategyId('Quiet strategy');
  const v = makeVideo({ title: 'Logged nothing', strategy_id: s });
  const before = analytics({}).by_strategy.find((g) => g.name === 'Quiet strategy');
  assert.equal(before, undefined);
  saveMetrics(v, '48h', { note: 'nothing to report' });
  assert.equal(analytics({}).by_strategy.find((g) => g.name === 'Quiet strategy'), undefined, 'a note is not a number');
});

test('the judge is 30 days when it exists, and 48 hours when it does not', () => {
  const s = strategyId('Period strategy');
  const v = makeVideo({ title: 'Both checkpoints', strategy_id: s });
  saveMetrics(v, '48h', { views: 1000 });
  saveMetrics(v, '30d', { views: 40000 });
  assert.equal(analytics({}).by_strategy[0].stats.views.median, 40000);
  assert.equal(analytics({ period: '48h' }).by_strategy[0].stats.views.median, 1000);
  assert.equal(analytics({ period: '48h' }).period, '48h');
  assert.equal(analytics({ period: '7d' }).count, 0, 'a checkpoint nobody has logged ranks nothing');
});

test('Shorts and long videos are never ranked together', () => {
  const s = strategyId('Kind strategy');
  const shortsTag = db.prepare("SELECT id FROM tags WHERE name = 'YouTube Shorts'").get().id;
  const short = makeVideo({ title: 'A short', strategy_id: s });
  const long = makeVideo({ title: 'A long one', strategy_id: s });
  tagVideo(short, shortsTag);
  saveMetrics(short, '48h', { views: 100 });
  saveMetrics(long, '48h', { views: 200 });

  assert.equal(analytics({ kind: 'long' }).count, 1);
  assert.deepEqual(analytics({ kind: 'long' }).top.map((t) => t.title), ['A long one']);
  assert.equal(analytics({ kind: 'short' }).count, 1);
  assert.deepEqual(analytics({ kind: 'short' }).top.map((t) => t.title), ['A short']);
  assert.equal(analytics({ kind: 'all' }).count, 2);
  assert.equal(analytics({ kind: 'nonsense' }).count, 1, 'an unknown kind falls back to long videos');
});

test('the date window trims old uploads', () => {
  const s = strategyId('Window strategy');
  const recent = makeVideo({ title: 'Fresh', strategy_id: s, publish_date: iso(today) });
  const old = makeVideo({ title: 'Ancient', strategy_id: s, publish_date: daysBack(200) });
  const undated = makeVideo({ title: 'Undated', strategy_id: s, publish_date: null });
  for (const v of [recent, old, undated]) saveMetrics(v, '48h', { views: 100 });

  assert.equal(analytics({}).count, 3);
  assert.deepEqual(analytics({ days: 90 }).top.map((t) => t.title), ['Fresh'], 'no publish date cannot be placed in a window');
  assert.equal(analytics({ days: 400 }).count, 2, 'any window at all needs a publish date');
  assert.equal(analytics({ days: 0 }).count, 3, '0 means no window');
});

test('published videos with nothing logged are listed to chase', () => {
  const missing = makeVideo({ title: 'Numbers never logged', publish_date: daysBack(9) });
  const logged = makeVideo({ title: 'Numbers logged' });
  saveMetrics(logged, '48h', { views: 10 });
  const stillIdea = makeVideo({ title: 'Still an idea', status: 'Idea', publish_date: null });

  const list = analytics({}).missing.map((m) => m.title);
  assert.ok(list.includes('Numbers never logged'));
  assert.ok(!list.includes('Numbers logged'));
  assert.ok(!list.includes('Still an idea'), 'only published videos are chased');
  assert.equal(analytics({}).missing[0].slug, db.prepare('SELECT slug FROM videos WHERE id = ?').get(missing).slug);
  assert.equal(stillIdea > 0, true);
});

test('the videos filter, the dashboard and analytics agree on who is waiting', () => {
  const waiting = makeVideo({ title: 'Published, nothing logged', publish_date: daysBack(4) });
  const noteOnly = makeVideo({ title: 'A note but no numbers' });
  const logged = makeVideo({ title: 'Numbers logged' });
  const idea = makeVideo({ title: 'Still an idea', status: 'Idea', publish_date: null });
  saveMetrics(noteOnly, '48h', { note: 'the hook landed, I think' });
  saveMetrics(logged, '48h', { views: 500 });

  const pick = (mode) => {
    const where = resultsCondition(mode);
    return db.prepare(`SELECT id FROM videos v ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`).all().map((r) => r.id).sort();
  };
  const open = pick('open');
  const sorted = (a) => [...a].sort();

  assert.deepEqual(open, sorted([waiting, noteOnly]), 'a note without numbers is still waiting, an unpublished video is not');
  assert.deepEqual(pick('done'), [logged], 'a video is done once it has a real number');
  assert.ok(!open.includes(logged) && !open.includes(idea), 'the two filters never overlap on a video');
  assert.deepEqual(resultsCondition(''), [], 'no filter, no fragments');
  assert.deepEqual(videosNeedingResults((v) => v).videos.map((v) => v.id).sort(), open, 'the dashboard card lists exactly the filter');
  assert.deepEqual(analytics({}).missing.map((m) => m.id).sort(), open, 'the analytics list matches too');
});

test('a missing list survives odd characters in titles', () => {
  makeVideo({ title: 'Risky <img src=x onerror=alert(1)> & "quotes" \'apos\'' });
  const entry = analytics({}).missing.find((m) => m.title.includes('onerror'));
  assert.ok(entry, 'the server sends the text through as it was typed; escaping is the frontend\'s job');
  assert.equal(entry.title, 'Risky <img src=x onerror=alert(1)> & "quotes" \'apos\'');
});

test('every field the analytics page reads is there', () => {
  const data = analytics({});
  for (const key of ['period', 'days', 'kind', 'count', 'channel', 'by_strategy', 'by_style', 'by_tag', 'top', 'bottom', 'missing']) {
    assert.ok(key in data, `analytics() must return ${key}`);
  }
  for (const key of ['n', 'views', 'ctr', 'avd', 'subs_per_1k', 'comments_per_1k']) {
    assert.ok(key in data.channel, `channel stats must carry ${key}`);
  }
});

test('the metric fields the UI builds inputs for are the ones stored', () => {
  assert.deepEqual(METRIC_FIELDS, ['views', 'impressions', 'ctr', 'avd', 'apv', 'subs', 'comments', 'likes', 'engaged', 'swipe', 'long_views']);
  const v = makeVideo();
  const [m] = saveMetrics(v, '48h', Object.fromEntries(METRIC_FIELDS.map((f) => [f, 1])));
  assert.deepEqual(METRIC_FIELDS.filter((f) => m[f] === 1), METRIC_FIELDS);
});

test('Shorts are asked for their own numbers, not impressions and CTR', () => {
  assert.ok(!KIND_FIELDS.short.includes('impressions') && !KIND_FIELDS.short.includes('ctr'));
  for (const f of ['engaged', 'swipe', 'long_views']) assert.ok(KIND_FIELDS.short.includes(f), `Shorts ask for ${f}`);
  assert.ok(!KIND_FIELDS.long.some((f) => ['engaged', 'swipe', 'long_views'].includes(f)), 'long videos are unchanged');
  for (const f of [...KIND_FIELDS.long, ...KIND_FIELDS.short]) assert.ok(METRIC_FIELDS.includes(f), `${f} is stored`);
});

test('Shorts numbers are checked and stored like the rest', () => {
  const v = makeVideo();
  const [m] = saveMetrics(v, '48h', { views: '1500', engaged: '900', swipe: '72.5', long_views: '14', avd: String(23 / 60) });
  assert.equal(m.engaged, 900);
  assert.equal(m.swipe, 72.5);
  assert.equal(m.long_views, 14);
  assert.equal(Math.round(m.avd * 60 * 10) / 10, 23, 'a watch time typed in seconds reads back as typed');
  assert.throws(() => parseMetrics({ swipe: 101 }), /swipe/);
  // A Short with only its own numbers still counts as logged.
  const w = makeVideo();
  saveMetrics(w, '48h', { swipe: 65 });
  assert.equal(metricsSummary(w).done, 1);
  assert.equal(resultStats([{ swipe: 60 }, { swipe: 80 }, { swipe: 70 }]).swipe.median, 70);
});
