// Tests for the YouTube link and the pull from YouTube Analytics, with Google's APIs faked.
// Run with `npm test`; uses a throwaway database like metrics.test.js.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'cutlist-yt-test-'));
process.env.CUTLIST_DB = join(tmp, 'test.db');

const { db, setVideoSlug } = await import('./db.js');
const { parseYouTubeId, setYouTubeId, checkpointWindow, mapAnalytics, pullVideo, syncAll, fetchThumbnail, refreshThumbnails, youtubeFields } = await import('./youtube.js');
const { saveMetrics, getMetrics } = await import('./metrics.js');

test('teardown removes the throwaway database', (t) => t.after(() => rmSync(tmp, { recursive: true, force: true })));

test('a YouTube ID is read from every kind of link', () => {
  const id = 'dQw4w9WgXcQ';
  for (const s of [id, `https://www.youtube.com/watch?v=${id}`, `https://youtube.com/watch?v=${id}&t=42s`, `https://youtu.be/${id}?si=abc`,
    `https://www.youtube.com/shorts/${id}`, `youtube.com/live/${id}`, `https://m.youtube.com/watch?v=${id}`,
    `https://studio.youtube.com/video/${id}/analytics/tab-overview/period-default`, ` ${id} `]) {
    assert.equal(parseYouTubeId(s), id, s);
  }
  assert.equal(parseYouTubeId(''), null);
  assert.equal(parseYouTubeId(null), null);
  for (const s of ['https://vimeo.com/123', 'https://www.youtube.com/@channel', 'not a link', 'https://youtu.be/short']) {
    assert.throws(() => parseYouTubeId(s), /not a YouTube/, s);
  }
});

const vid = (title, extra = {}) => {
  const id = Number(db.prepare("INSERT INTO videos (title, status, publish_date) VALUES (?, 'Published', ?)").run(title, extra.publish_date ?? '2026-11-01').lastInsertRowid);
  setVideoSlug(id, title);
  return id;
};

beforeEach(() => {
  db.exec("DELETE FROM video_metrics; DELETE FROM youtube_stats; DELETE FROM video_slugs; DELETE FROM videos;");
  db.prepare("UPDATE youtube_auth SET client_id = 'x.apps.googleusercontent.com', client_secret = 's', refresh_token = 'r', access_token = 'a', expires_at = ?, channel_id = 'UCme', last_sync_day = NULL WHERE id = 1")
    .run(Date.now() + 3600e3);
});

test('two videos cannot share one YouTube video', () => {
  const a = vid('A');
  const b = vid('B');
  setYouTubeId(a, 'aaaaaaaaaaa');
  assert.throws(() => setYouTubeId(b, 'aaaaaaaaaaa'), /already linked to “A”/);
  setYouTubeId(a, null);
  setYouTubeId(b, 'aaaaaaaaaaa');
});

test('checkpoints are whole days from the publish day, complete two days after they end', () => {
  assert.deepEqual(checkpointWindow('2026-12-06', '48h'), { start: '2026-12-06', end: '2026-12-07', ready_on: '2026-12-09' });
  assert.deepEqual(checkpointWindow('2026-12-06', '30d'), { start: '2026-12-06', end: '2027-01-04', ready_on: '2027-01-06' });
});

test('analytics rows map to Cutlist fields, watch time in minutes', () => {
  const m = mapAnalytics({
    columnHeaders: ['views', 'likes', 'comments', 'averageViewDuration', 'averageViewPercentage', 'subscribersGained'].map((name) => ({ name })),
    rows: [[1234, 56, 7, 245, 41.234, 9]],
  });
  assert.deepEqual(m, { views: 1234, likes: 56, comments: 7, subs: 9, avd: 4.0833, apv: 41.2 });
  // A Short's 23-second watch time survives the trip into minutes and back.
  const s = mapAnalytics({ columnHeaders: [{ name: 'views' }, { name: 'averageViewDuration' }], rows: [[10, 23]] });
  assert.equal(Math.round(s.avd * 60 * 10) / 10, 23);
  assert.equal(mapAnalytics({ columnHeaders: [], rows: [] }), null);
});

// A stand-in for Google: the Data API answers with the video, Analytics with one row per window.
function fakeGoogle({ channelId = 'UCme', publishedAt = '2026-11-01T15:00:00Z' } = {}) {
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    calls.push(u);
    const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (u.pathname === '/youtube/v3/videos') {
      return json({ items: [{ snippet: { publishedAt, channelId }, statistics: { viewCount: '5000', likeCount: '300', commentCount: '40' } }] });
    }
    if (u.hostname === 'youtubeanalytics.googleapis.com') {
      const is48 = u.searchParams.get('endDate') === '2026-11-02';
      return json({
        columnHeaders: ['views', 'likes', 'comments', 'averageViewDuration', 'averageViewPercentage', 'subscribersGained'].map((name) => ({ name })),
        rows: [is48 ? [800, 50, 6, 180, 45, 3] : [4000, 250, 30, 200, 42, 20]],
      });
    }
    return json({ error: { message: 'unexpected' } }, 500);
  };
  return calls;
}

test('pulling fills ready checkpoints, keeps impressions, CTR and notes, and stores live totals', async () => {
  const v = vid('Pulled');
  setYouTubeId(v, 'bbbbbbbbbbb');
  saveMetrics(v, '48h', { impressions: 9000, ctr: 5.5, note: 'thumb v2' });
  const calls = fakeGoogle();
  const r = await pullVideo(v, { today: '2026-12-07' });
  assert.deepEqual(r.results.map((x) => x.state), ['pulled', 'pulled']);
  const q = calls.find((c) => c.hostname === 'youtubeanalytics.googleapis.com').searchParams;
  assert.equal(q.get('filters'), 'video==bbbbbbbbbbb');
  assert.equal(q.get('ids'), 'channel==MINE');
  const [m48, m30] = getMetrics(v);
  assert.equal(m48.views, 800);
  assert.equal(m48.avd, 3);
  assert.equal(m48.impressions, 9000);
  assert.equal(m48.ctr, 5.5);
  assert.equal(m48.note, 'thumb v2');
  assert.equal(m48.source, 'youtube');
  assert.equal(m30.views, 4000);
  assert.equal(db.prepare('SELECT views FROM youtube_stats WHERE video_id = ?').get(v).views, 5000);
});

test('a checkpoint is not pulled before YouTube has the whole window', async () => {
  const v = vid('Fresh');
  setYouTubeId(v, 'ccccccccccc');
  fakeGoogle();
  const r = await pullVideo(v, { today: '2026-11-03' });
  assert.deepEqual(r.results.map((x) => [x.period, x.state]), [['48h', 'not_ready'], ['30d', 'not_ready']]);
  assert.equal(r.results[0].ready_on, '2026-11-04');
  assert.equal(getMetrics(v).length, 0);
});

test('numbers typed by hand are kept unless overwrite is asked for', async () => {
  const v = vid('Typed');
  setYouTubeId(v, 'ddddddddddd');
  saveMetrics(v, '48h', { views: 777 });
  fakeGoogle();
  let r = await pullVideo(v, { today: '2026-12-07' });
  assert.equal(r.results[0].state, 'kept');
  assert.equal(getMetrics(v)[0].views, 777);
  r = await pullVideo(v, { today: '2026-12-07', overwrite: true });
  assert.equal(r.results[0].state, 'pulled');
  assert.equal(getMetrics(v)[0].views, 800);
});

test("another channel's video is refused", async () => {
  const v = vid('Theirs');
  setYouTubeId(v, 'eeeeeeeeeee');
  fakeGoogle({ channelId: 'UCsomeoneelse' });
  await assert.rejects(pullVideo(v, { today: '2026-12-07' }), /another channel/);
});

test('the daily sync runs once a day and only for linked, published videos', async () => {
  const linked = vid('Linked');
  setYouTubeId(linked, 'fffffffffff');
  vid('Not linked');
  fakeGoogle();
  const first = await syncAll();
  assert.equal(first.videos, 1);
  assert.equal(first.pulled.length, 1);
  assert.deepEqual(await syncAll(), { skipped: 'already synced today' });
});

// A stand-in for YouTube's picture server: no maxres for this upload, sddefault with an ETag.
function fakeThumbs({ changed = false } = {}) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, etag: opts.headers?.['If-None-Match'] || '' });
    if (u.hostname !== 'i.ytimg.com') throw new Error(`unexpected ${u}`);
    if (u.pathname.endsWith('/maxresdefault.jpg')) return { ok: false, status: 404, headers: new Headers() };
    if (opts.headers?.['If-None-Match'] === '"v1"' && !changed) return { ok: false, status: 304, headers: new Headers() };
    const body = changed ? 'JPEG-two' : 'JPEG-one';
    return { ok: true, status: 200, headers: new Headers({ etag: changed ? '"v2"' : '"v1"' }), arrayBuffer: async () => new TextEncoder().encode(body).buffer };
  };
  return calls;
}

test('a linked video gets the largest thumbnail YouTube has, and keeps it until it changes', async () => {
  const id = vid('Thumb');
  setYouTubeId(id, 'tttttttttt1');
  const row = () => db.prepare('SELECT * FROM videos WHERE id = ?').get(id);
  assert.equal(youtubeFields(row()).thumbnail_url, null, 'none before the first check');
  let calls = fakeThumbs();
  assert.equal(await fetchThumbnail(id), true);
  assert.deepEqual(calls.map((c) => c.path), ['/vi/tttttttttt1/maxresdefault.jpg', '/vi/tttttttttt1/sddefault.jpg']);
  const first = youtubeFields(row()).thumbnail_url;
  assert.match(first, new RegExp(`^/api/videos/${id}/thumbnail\\?v=\\d+$`));
  // Checked again within the day: no request at all.
  calls = fakeThumbs();
  await refreshThumbnails();
  assert.equal(calls.length, 0);
  // Forced and unchanged: YouTube says 304 and the address stays.
  calls = fakeThumbs();
  await fetchThumbnail(id, { force: true });
  assert.equal(calls.at(-1).etag, '"v1"');
  assert.equal(youtubeFields(row()).thumbnail_url, first);
  // The creator changed it: a new picture and a new address.
  await new Promise((r) => setTimeout(r, 5));
  fakeThumbs({ changed: true });
  await fetchThumbnail(id, { force: true });
  assert.notEqual(youtubeFields(row()).thumbnail_url, first);
  // Unlinking drops it.
  setYouTubeId(id, null);
  assert.equal(youtubeFields(row()).thumbnail_url, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM youtube_thumbs WHERE video_id = ?').get(id).n, 0);
});
