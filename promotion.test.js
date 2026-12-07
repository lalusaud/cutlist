// Tests for Growth: the posting plan, what counts as due, reminders once a day, and the reach advice.
// Run with `npm test`; uses a throwaway database like metrics.test.js.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'cutlist-promo-test-'));
process.env.CUTLIST_DB = join(tmp, 'test.db');

const { db, setVideoSlug } = await import('./db.js');
const { syncPromo, getPromoTasks, dueItems, takeReminders, savePromoSettings, addDays, planFor } = await import('./promotion.js');
const { adviceFor, BENCH } = await import('./growth.js');
const { localToday } = await import('./schedule.js');

test('teardown removes the throwaway database', (t) => t.after(() => rmSync(tmp, { recursive: true, force: true })));

const today = localToday();
const shortsTag = Number(db.prepare("SELECT value FROM app_settings WHERE key = 'shorts_tag_id'").get().value);
function makeVideo({ title = `V ${Math.random()}`, status = 'Published', publish_date = today, short = false, parent_id = null } = {}) {
  const id = Number(db.prepare('INSERT INTO videos (title, status, publish_date, parent_id) VALUES (?, ?, ?, ?)').run(title, status, publish_date, parent_id).lastInsertRowid);
  setVideoSlug(id, title);
  if (short) db.prepare('INSERT INTO video_tags (video_id, tag_id) VALUES (?, ?)').run(id, shortsTag);
  syncPromo(id);
  return id;
}

beforeEach(() => {
  db.exec('DELETE FROM promo_tasks; DELETE FROM notify_log; DELETE FROM video_metrics; DELETE FROM video_tags; DELETE FROM video_slugs; DELETE FROM videos;');
  savePromoSettings({ platforms: ['youtube', 'reddit', 'x', 'linkedin', 'tiktok', 'instagram', 'facebook', 'community'], notify_enabled: true, notify_hour: 0 });
});

test('a video gets its plan only once it is past Idea and dated', () => {
  const idea = makeVideo({ status: 'Idea' });
  const undated = makeVideo({ status: 'Editing', publish_date: null });
  const ready = makeVideo({ status: 'Editing' });
  assert.equal(getPromoTasks(idea).length, 0);
  assert.equal(getPromoTasks(undated).length, 0);
  assert.equal(getPromoTasks(ready).length, planFor('long').length);
});

test('Shorts get the cross-posting plan, long videos the long one', () => {
  const s = makeVideo({ short: true });
  assert.deepEqual(getPromoTasks(s).map((t) => t.platform).sort(), ['facebook', 'instagram', 'tiktok']);
});

test('plan tasks follow the publish date when it moves', () => {
  const v = makeVideo({ publish_date: '2026-01-10' });
  const reddit = () => getPromoTasks(v).find((t) => t.plan_key === 'reddit-post');
  assert.equal(reddit().due, '2026-01-11');
  db.prepare("UPDATE videos SET publish_date = '2026-02-01' WHERE id = ?").run(v);
  assert.equal(reddit().due, '2026-02-02');
});

test('switching a platform off drops its open posts but keeps the ones done', () => {
  const v = makeVideo();
  const x = getPromoTasks(v).filter((t) => t.platform === 'x');
  db.prepare("UPDATE promo_tasks SET state = 'done' WHERE id = ?").run(x[0].id);
  savePromoSettings({ platforms: ['youtube', 'reddit'] });
  const left = getPromoTasks(v).filter((t) => t.platform === 'x');
  assert.deepEqual(left.map((t) => t.id), [x[0].id]);
  assert.ok(!getPromoTasks(v).some((t) => t.platform === 'linkedin'));
});

test('posts wait for the video to be published; publishing is due on its day', () => {
  const v = makeVideo({ status: 'Editing' });
  const items = dueItems({ until: today }).filter((i) => i.video_id === v);
  assert.ok(items.some((i) => i.kind === 'publish'));
  assert.ok(!items.some((i) => i.kind === 'promo'));
});

test('a long video short of Shorts is flagged three days before it goes out', () => {
  const v = makeVideo({ status: 'Editing', publish_date: addDays(today, 10) });
  const item = dueItems().find((i) => i.video_id === v && i.kind === 'shorts');
  assert.equal(item.due, addDays(today, 7));
  makeVideo({ short: true, parent_id: v, status: 'Editing' });
  makeVideo({ short: true, parent_id: v, status: 'Editing' });
  assert.ok(!dueItems().some((i) => i.video_id === v && i.kind === 'shorts'));
});

test('a video with Shorts skipped is never flagged for Shorts', () => {
  const v = makeVideo({ status: 'Editing', publish_date: addDays(today, 2) });
  assert.ok(dueItems().some((i) => i.video_id === v && i.kind === 'shorts'));
  db.prepare('UPDATE videos SET skip_shorts = 1 WHERE id = ?').run(v);
  assert.ok(!dueItems().some((i) => i.video_id === v && i.kind === 'shorts'));
  assert.ok(dueItems().some((i) => i.video_id === v && i.kind === 'publish'), 'other reminders carry on');
});

test('numbers are due 2 and 30 days after publishing, and stop once logged', () => {
  const v = makeVideo({ publish_date: addDays(today, -3) });
  assert.deepEqual(dueItems({ until: today }).filter((i) => i.video_id === v && i.kind === 'results').map((i) => i.key), [`results:${v}:48h`]);
  db.prepare("INSERT INTO video_metrics (video_id, period, views) VALUES (?, '48h', 50)").run(v);
  assert.ok(!dueItems({ until: today }).some((i) => i.video_id === v && i.kind === 'results'));
});

test('each due item is announced once a day, and done posts stop', () => {
  const v = makeVideo();
  const first = takeReminders();
  assert.ok(first.some((i) => i.video_id === v));
  assert.equal(takeReminders().length, 0);
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(23);
  db.exec("UPDATE promo_tasks SET state = 'done'");
  assert.ok(takeReminders(tomorrow).every((i) => i.kind !== 'promo'));
});

test('reminders respect the off switch and the hour', () => {
  makeVideo();
  savePromoSettings({ notify_enabled: false });
  assert.equal(takeReminders().length, 0);
  savePromoSettings({ notify_enabled: true, notify_hour: 23 });
  const early = new Date(); early.setHours(8);
  assert.equal(takeReminders(early).length, 0);
});

const base = { short: false, daysLive: 10, median: null, shorts: { have: 2, want: 2, linked: false }, promo: { total: 0, done: 0, overdue: 0 }, brief: { keywords: 'x' } };
const areas = (a) => a.map((x) => `${x.level}:${x.area}`);

test('low CTR points at the thumbnail, low % viewed at the hook', () => {
  const a = adviceFor({ ...base, m: { views: 500, ctr: BENCH.long.ctrLow - 1, apv: BENCH.long.apvLow - 5 } });
  assert.ok(areas(a).includes('fix:Click'));
  assert.ok(areas(a).includes('fix:Retention'));
});

test('good clicks but few impressions is a reach problem', () => {
  const a = adviceFor({ ...base, m: { views: 80, impressions: 600, ctr: 7, apv: 55 } });
  assert.ok(areas(a).includes('fix:Reach'));
  assert.ok(areas(a).includes('good:Click'));
});

test('missing Shorts, late posts and missing numbers are fixes; fixes come first', () => {
  const a = adviceFor({ ...base, m: null, shorts: { have: 0, want: 2 }, promo: { total: 5, done: 1, overdue: 2 } });
  assert.deepEqual(areas(a).slice(0, 3).sort(), ['fix:Numbers', 'fix:Promotion', 'fix:Shorts']);
  assert.ok(a.every((x, i) => i === 0 || ['fix', 'tip', 'good'].indexOf(a[i - 1].level) <= ['fix', 'tip', 'good'].indexOf(x.level)));
});

test('Shorts are not judged on CTR', () => {
  const a = adviceFor({ ...base, short: true, shorts: { linked: true }, m: { views: 300, ctr: 1, apv: 95 } });
  assert.ok(!areas(a).some((x) => x.endsWith('Click')));
  assert.ok(areas(a).includes('good:Retention'));
});
