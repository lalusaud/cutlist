// Growth: how each published video is doing and what would most likely widen its reach.
// The advice reads the numbers logged in Results against rough YouTube rules of thumb and
// against the channel's own median, so it gets sharper as more videos are logged.
import { db } from './db.js';
import { getSettings, isShort, localToday } from './schedule.js';
import { bestMetrics, resultStats } from './metrics.js';
import { getBrief } from './planning.js';
import { addDays, promoProgress, syncAllPromo } from './promotion.js';
import { thumbnailUrl } from './youtube.js';

// Rules of thumb, not laws: what a small channel can expect. Shorts are judged on their own.
export const BENCH = {
  long: { ctrLow: 3.5, ctrGood: 6, apvLow: 35, apvGood: 50, subsPer1kLow: 2, commentsPer1kLow: 1, impressionsLow: 1000 },
  short: { apvLow: 70, apvGood: 90, subsPer1kLow: 0.5, swipeLow: 60, swipeGood: 75 },
};

const tagsOf = db.prepare('SELECT t.id FROM tags t JOIN video_tags vt ON vt.tag_id = t.id WHERE vt.video_id = ?');
const daysBetween = (a, b) => Math.round((new Date(b + 'T12:00:00') - new Date(a + 'T12:00:00')) / 86400000);
const fmt = (n, dp = 0) => Number(n).toLocaleString('en', { maximumFractionDigits: dp });

/**
 * What to do next for one video, most useful first. Each tip has a level (fix, tip, good),
 * the area it touches and the advice in plain words.
 */
export function adviceFor({ m, short, daysLive, median, shorts, promo, brief }) {
  const b = BENCH[short ? 'short' : 'long'];
  const out = [];
  const add = (level, area, text) => out.push({ level, area, text });

  if (!m) {
    if (daysLive >= 2) add('fix', 'Numbers', 'Log the numbers from YouTube Studio (Analytics → this video) so the app can tell what is holding it back.');
    else add('tip', 'Numbers', 'Too early to judge. Log the numbers after 48 hours.');
  } else {
    const per1k = (x) => (m.views > 0 && x != null ? (x * 1000) / m.views : null);
    if (short ? m.swipe == null && m.apv == null : m.ctr == null && m.apv == null && m.impressions == null) {
      add('fix', 'Numbers', short
        ? 'Only public counts are logged. Add "viewed vs. swiped away" and average percentage viewed from YouTube Studio: they show whether the first second or the rest of the Short is what holds it back.'
        : 'Only public counts are logged. Add impressions, CTR and average percentage viewed from YouTube Studio: they show whether the thumbnail, the hook or the reach is what holds it back.');
    }
    // The Shorts feed's version of a click: did people stop scrolling for it?
    if (short && m.swipe != null) {
      if (m.swipe < b.swipeLow) add('fix', 'Hook', `Only ${fmt(m.swipe, 1)}% chose to watch instead of swiping away. The first second is the problem: open on the result or the most surprising frame, with words on screen from frame one.`);
      else if (m.swipe >= b.swipeGood) add('good', 'Hook', `${fmt(m.swipe, 1)}% stopped to watch it. The opening works; keep that kind of first frame.`);
    }
    // Click: only long videos have a CTR worth reading; Shorts are swiped, not clicked.
    if (!short && m.ctr != null) {
      if (m.ctr < b.ctrLow) add('fix', 'Click', `CTR is ${fmt(m.ctr, 1)}%, under ~${b.ctrLow}%. The thumbnail and title are the problem, not the video: try a new thumbnail with YouTube's Test & Compare, fewer words, one clear face or object, and a title that opens a question.`);
      else if (m.ctr >= b.ctrGood) add('good', 'Click', `CTR is ${fmt(m.ctr, 1)}%: people click when they see it. Reach is the lever now, not the packaging.`);
    }
    // Retention
    if (m.apv != null) {
      if (m.apv < b.apvLow) add('fix', 'Retention', short
        ? `Viewers watch ${fmt(m.apv)}% of it. Start on the most surprising frame, cut the first second, and make the end loop back to the start.`
        : `Viewers watch ${fmt(m.apv)}% on average. Open the retention graph in Studio, find the first big drop and fix that part in the next video: payoff earlier, no long intro, a picture change every few seconds.`);
      else if (m.apv >= b.apvGood) add('good', 'Retention', `${fmt(m.apv)}% viewed is strong. YouTube keeps showing videos that hold people like this.`);
    } else if (m.avd != null && !short) {
      add('tip', 'Retention', 'Also log "Average percentage viewed" from Studio; minutes alone cannot tell a short video from a weak hook.');
    }
    // Reach: the video works when shown but is not being shown much.
    const lowImpressions = !short && m.impressions != null && m.impressions < b.impressionsLow && daysLive >= 7;
    const clicksWell = short || m.ctr == null || m.ctr >= b.ctrLow;
    if (lowImpressions && clicksWell) add('fix', 'Reach', `Only ${fmt(m.impressions)} impressions. YouTube has not tested it on many people yet, so bring them in yourself: Shorts that point to it, a Reddit post, and an end screen on your other videos.`);
    if (median && m.views != null && median > 0) {
      const ratio = m.views / median;
      if (ratio >= 1.5) add('good', 'Reach', `${fmt(ratio, 1)}× your usual views. Make a follow-up on the same topic while it is warm.`);
      else if (ratio <= 0.5 && daysLive >= 2) add('tip', 'Reach', `About ${fmt(ratio * 100)}% of your usual views. Compare its thumbnail and topic with your best video.`);
    }
    // Subscribers and comments
    const subs = per1k(m.subs);
    if (subs != null && m.views >= 100 && subs < b.subsPer1kLow) add('tip', 'Subscribers', `${fmt(subs, 1)} subscribers per 1,000 views. Give a reason to subscribe ("next week I test…") and point the end screen at your next video.`);
    const comments = per1k(m.comments);
    if (!short && comments != null && m.views >= 100 && comments < b.commentsPer1kLow) add('tip', 'Engagement', 'Few comments. End on a real question and pin it; reply to every comment in the first hour.');
  }

  if (!short && shorts.want && shorts.have < shorts.want) add('fix', 'Shorts', `Only ${shorts.have} of ${shorts.want} Shorts cut. Each Short is a free ad: cut one moment per Short and link it to this video.`);
  if (short && !shorts.linked) add('fix', 'Shorts', 'Link this Short to its full video (Edit → Promotes) and set it as the related video on YouTube.');
  if (promo.total) {
    if (promo.overdue) add('fix', 'Promotion', `${promo.overdue} promotion post${promo.overdue === 1 ? ' is' : 's are'} overdue. See Promotion on this page.`);
    else if (promo.done < promo.total) add('tip', 'Promotion', `${promo.done} of ${promo.total} promotion posts done.`);
  }
  if (!short && brief && !String(brief.keywords || '').trim()) add('tip', 'Search', 'No search phrase in the brief. Add the words people would type, and use them in the title, the first line of the description and the spoken intro.');

  const order = { fix: 0, tip: 1, good: 2 };
  return out.sort((a, b2) => order[a.level] - order[b2.level]);
}

const median = (xs) => {
  const n = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (!n.length) return null;
  const mid = Math.floor(n.length / 2);
  return n.length % 2 ? n[mid] : (n[mid - 1] + n[mid]) / 2;
};

/** One row per published video: its latest numbers, how it compares, and what to do next. */
export function performance() {
  syncAllPromo();
  const settings = getSettings();
  const today = localToday();
  const videos = db.prepare("SELECT * FROM videos WHERE status = 'Published' ORDER BY publish_date DESC, id DESC").all();
  const shortsCount = db.prepare('SELECT COUNT(*) AS n FROM videos WHERE parent_id = ?');

  const rows = videos.map((v) => {
    const short = isShort(tagsOf.all(v.id), settings);
    const m = bestMetrics(v.id);
    return { v, short, m };
  });
  const medians = {
    long: median(rows.filter((r) => !r.short && r.m).map((r) => r.m.views)),
    short: median(rows.filter((r) => r.short && r.m).map((r) => r.m.views)),
  };
  const channel = {
    long: resultStats(rows.filter((r) => !r.short && r.m).map((r) => r.m)),
    short: resultStats(rows.filter((r) => r.short && r.m).map((r) => r.m)),
  };

  // Promotion posts ticked off in the last seven days, across every video.
  const doneThisWeek = db.prepare("SELECT COUNT(*) AS n FROM promo_tasks WHERE state = 'done' AND date(done_at, 'localtime') >= ?").get(addDays(today, -6)).n;

  return {
    today,
    bench: BENCH,
    done_this_week: doneThisWeek,
    channel,
    videos: rows.map(({ v, short, m }) => {
      const daysLive = v.publish_date ? Math.max(0, daysBetween(v.publish_date, today)) : 0;
      const kindRows = rows.filter((r) => r.short === short && r.m);
      const shorts = { have: shortsCount.get(v.id).n, want: v.skip_shorts ? 0 : settings.shorts_per_video, skipped: !!v.skip_shorts, linked: !!v.parent_id };
      const promo = promoProgress(v.id);
      // Only compare against the channel once there are others to compare with.
      const med = kindRows.length >= 3 ? medians[short ? 'short' : 'long'] : null;
      const advice = adviceFor({ m, short, daysLive, median: med, shorts, promo, brief: getBrief(v.id) });
      const fixes = advice.filter((a) => a.level === 'fix').length;
      return {
        id: v.id, slug: v.slug, title: v.title, thumbnail_url: thumbnailUrl(v), publish_date: v.publish_date, days_live: daysLive, is_short: short,
        metrics: m ? { period: m.period, views: m.views, impressions: m.impressions, ctr: m.ctr, avd: m.avd, apv: m.apv, subs: m.subs, comments: m.comments, likes: m.likes,
          engaged: m.engaged, swipe: m.swipe, long_views: m.long_views } : null,
        vs_median: med && m?.views != null ? Number((m.views / med).toFixed(2)) : null,
        shorts, promo, advice,
        verdict: !m ? (daysLive < 2 ? 'Too early' : 'No numbers') : fixes ? 'Needs work' : 'On track',
      };
    }),
  };
}

export function registerGrowthRoutes({ route, getVideo }) {
  route('GET', '/api/growth', () => performance());
  route('GET', '/api/videos/:id/advice', (_r, { id }) => {
    const v = getVideo(Number(id));
    return performance().videos.find((x) => x.id === v.id) ?? null;
  });
}
