// YouTube: link each video to its YouTube ID, sign in to Google once, and pull each checkpoint's
// numbers from the YouTube Analytics API, so nobody has to copy them out of Studio.
//
// Sign-in uses an OAuth client the user makes in their own Google Cloud project ("Desktop app"
// type), with a loopback redirect back to this server. The tokens stay in the local database.
// Impressions and CTR are not offered by the Analytics API, so they are still typed by hand.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, renameSync, unlinkSync, createReadStream, statSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { db, registerSchema, HOSTED, context, dataDir } from './db.js';

// Hosted, one Google client for the whole server connects every creator's channel. hosted.js
// supplies it (admins set it in /admin; until then it is the sign-in client from .env).
let hostedClient = () => ({ id: process.env.GOOGLE_CLIENT_ID || '', secret: process.env.GOOGLE_CLIENT_SECRET || '' });
export const setHostedClient = (fn) => { hostedClient = fn; };
const PUBLIC_URL = (process.env.CUTLIST_PUBLIC_URL || '').replace(/\/+$/, '');
import { localToday } from './schedule.js';
import { METRIC_FIELDS, STD_PERIODS, saveMetrics } from './metrics.js';

// UTC in SQLite's datetime('now') format, which the browser's timeAgo() reads.
const sqlNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const bad = (m, status = 400) => { const e = new Error(m); e.status = status; return e; };

// ---------- schema ----------

// videos.youtube_id and video_metrics.source are added in db.js, before metrics.js reads them.
registerSchema(function youtubeSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS youtube_auth (
      id            INTEGER PRIMARY KEY CHECK (id = 1),
      client_id     TEXT NOT NULL DEFAULT '',
      client_secret TEXT NOT NULL DEFAULT '',
      refresh_token TEXT NOT NULL DEFAULT '',
      access_token  TEXT NOT NULL DEFAULT '',
      expires_at    INTEGER NOT NULL DEFAULT 0,      -- ms since epoch
      channel_id    TEXT NOT NULL DEFAULT '',
      channel_title TEXT NOT NULL DEFAULT '',
      uploads_id    TEXT NOT NULL DEFAULT '',        -- the channel's uploads playlist
      connected_at  TEXT,
      last_sync_at  TEXT,
      last_sync_day TEXT,
      last_error    TEXT NOT NULL DEFAULT ''
    );
    INSERT OR IGNORE INTO youtube_auth (id) VALUES (1);
    -- The latest totals YouTube shows for a video (views, likes, comments right now).
    CREATE TABLE IF NOT EXISTS youtube_stats (
      video_id     INTEGER PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
      published_at TEXT,
      views        INTEGER,
      likes        INTEGER,
      comments     INTEGER,
      fetched_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );
    -- The thumbnail YouTube shows for a linked video, saved in the workspace's thumbnails/ folder.
    CREATE TABLE IF NOT EXISTS youtube_thumbs (
      video_id   INTEGER PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE,
      youtube_id TEXT NOT NULL,
      size       TEXT NOT NULL DEFAULT '',     -- maxresdefault, sddefault or hqdefault; '' when there is none yet
      etag       TEXT NOT NULL DEFAULT '',
      checked_at INTEGER NOT NULL,             -- ms since epoch
      changed_at INTEGER NOT NULL DEFAULT 0    -- when the picture last changed; busts the browser's cache
    );
  `);
});

// ---------- the link field ----------

const ID_RE = /^[A-Za-z0-9_-]{11}$/;

/**
 * A YouTube video ID from whatever the user pasted: the ID itself, a watch, youtu.be, Shorts,
 * live or embed link, or a Studio link. Empty means "no link".
 */
export function parseYouTubeId(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  if (ID_RE.test(s)) return s;
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { throw bad('That is not a YouTube link'); }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|live|embed|v)\/([^/?#]+)/)?.[1];
  } else if (host === 'studio.youtube.com') id = u.pathname.match(/^\/video\/([^/?#]+)/)?.[1];
  if (!id || !ID_RE.test(id)) throw bad('That is not a YouTube video link (paste the link from the Share button, or the video ID)');
  return id;
}

export const youtubeUrl = (id, short = false) => (id ? (short ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}`) : null);

/** Store the link, refusing an ID that another video already has. */
export function setYouTubeId(videoId, ytId) {
  if (ytId) {
    const other = db.prepare('SELECT title FROM videos WHERE youtube_id = ? AND id != ?').get(ytId, videoId);
    if (other) throw bad(`That YouTube video is already linked to “${other.title}”`, 409);
  }
  const old = db.prepare('SELECT youtube_id FROM videos WHERE id = ?').get(videoId)?.youtube_id ?? null;
  if (old !== ytId) {
    db.prepare('UPDATE videos SET youtube_id = ? WHERE id = ?').run(ytId, videoId);
    db.prepare('DELETE FROM youtube_stats WHERE video_id = ?').run(videoId);
    dropThumbnail(videoId);
  }
}

/** Extra fields for hydrate(). */
export function youtubeFields(video, short) {
  const st = video.youtube_id ? db.prepare('SELECT * FROM youtube_stats WHERE video_id = ?').get(video.id) : null;
  return {
    youtube_id: video.youtube_id ?? null,
    youtube_url: youtubeUrl(video.youtube_id, short),
    youtube_connected: isConnected(),
    thumbnail_url: thumbnailUrl(video),
    youtube_stats: st ? { views: st.views, likes: st.likes, comments: st.comments, published_at: st.published_at, fetched_at: st.fetched_at } : null,
  };
}

// ---------- the thumbnail ----------
// YouTube's thumbnails are public pictures, so they come without signing in: from the largest
// size there is, checked again twice a day in case the creator changed it.

const THUMB_SIZES = ['maxresdefault', 'sddefault', 'hqdefault'];
const THUMB_EVERY = 12 * 3600e3;
const thumbRow = db.prepare('SELECT * FROM youtube_thumbs WHERE video_id = ?');
const thumbDir = () => { const d = join(dataDir(), 'thumbnails'); mkdirSync(d, { recursive: true }); return d; };
const thumbFile = (videoId) => join(thumbDir(), `${Number(videoId)}.jpg`);

export function thumbnailUrl(video) {
  if (!video.youtube_id) return null;
  const t = thumbRow.get(video.id);
  return t && t.size && t.youtube_id === video.youtube_id ? `/api/videos/${video.id}/thumbnail?v=${t.changed_at}` : null;
}

function dropThumbnail(videoId) {
  db.prepare('DELETE FROM youtube_thumbs WHERE video_id = ?').run(videoId);
  try { unlinkSync(thumbFile(videoId)); } catch { /* none saved */ }
}

/** Save a linked video's thumbnail, or check it hasn't changed. Returns whether there is one. */
export async function fetchThumbnail(videoId, { force = false } = {}) {
  const v = db.prepare('SELECT id, youtube_id FROM videos WHERE id = ?').get(videoId);
  if (!v) return false;
  const old = thumbRow.get(v.id);
  if (!v.youtube_id) { if (old) dropThumbnail(v.id); return false; }
  const same = old?.youtube_id === v.youtube_id;
  if (!force && same && Date.now() - old.checked_at < THUMB_EVERY) return !!old.size;
  const save = (fields) => db.prepare(`INSERT INTO youtube_thumbs (video_id, youtube_id, size, etag, checked_at, changed_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET youtube_id = excluded.youtube_id, size = excluded.size, etag = excluded.etag,
    checked_at = excluded.checked_at, changed_at = excluded.changed_at`)
    .run(v.id, v.youtube_id, fields.size, fields.etag, Date.now(), fields.changed_at);
  for (const size of THUMB_SIZES) {
    // Ask again for the size saved last time, and let YouTube say "not changed".
    const etag = same && old.size === size ? old.etag : '';
    const res = await fetch(`https://i.ytimg.com/vi/${v.youtube_id}/${size}.jpg`, { headers: etag ? { 'If-None-Match': etag } : {}, signal: AbortSignal.timeout(20000) })
      .catch((e) => { throw bad(`Could not reach YouTube: ${e.cause?.code || e.message}`, 502); });
    if (res.status === 304) { save({ size, etag, changed_at: old.changed_at }); return true; }
    if (res.status === 404) continue; // not that size (a small upload has no maxres), or not public yet
    if (!res.ok) throw bad(`YouTube said (${res.status}) for the thumbnail`, 502);
    const tmp = `${thumbFile(v.id)}.part`;
    writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
    renameSync(tmp, thumbFile(v.id));
    save({ size, etag: res.headers.get('etag') || '', changed_at: Date.now() });
    return true;
  }
  // None yet (private, or still processing): try again at the next check.
  if (same && old.size) return true;
  save({ size: '', etag: '', changed_at: 0 });
  return false;
}

/** After a link is set or changed, in the background. Off where the YouTube checks are off (tests). */
export function queueThumbnail(videoId) {
  if (process.env.CUTLIST_NO_YOUTUBE_SYNC === '1') return;
  fetchThumbnail(videoId, { force: true }).catch((e) => console.error('[youtube] thumbnail:', e.message));
}

/** Every linked video whose thumbnail is due a check. */
export async function refreshThumbnails() {
  const due = db.prepare(`SELECT v.id FROM videos v LEFT JOIN youtube_thumbs t ON t.video_id = v.id
    WHERE v.youtube_id IS NOT NULL AND (t.video_id IS NULL OR t.youtube_id != v.youtube_id OR t.checked_at < ?)`).all(Date.now() - THUMB_EVERY);
  let saved = 0;
  for (const { id } of due) {
    try { if (await fetchThumbnail(id)) saved++; } catch (e) { console.error('[youtube] thumbnail:', e.message); }
  }
  return { checked: due.length, saved };
}

/** Sends the saved picture. Not a JSON route. */
export async function serveThumbnail(res, videoId) {
  const t = thumbRow.get(Number(videoId));
  const file = thumbFile(videoId);
  let size;
  try { size = t?.size && statSync(file).size; } catch { size = 0; }
  if (!size) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"error":"No thumbnail"}'); }
  // The address changes with the picture, so the browser may keep it.
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': size, 'Cache-Control': 'private, max-age=31536000, immutable' });
  return pipeline(createReadStream(file), res).catch(() => {});
}

// ---------- sign-in ----------

const SCOPES = ['https://www.googleapis.com/auth/yt-analytics.readonly', 'https://www.googleapis.com/auth/youtube.readonly'];
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const auth = () => {
  const a = db.prepare('SELECT * FROM youtube_auth WHERE id = 1').get();
  if (!HOSTED) return a;
  const c = hostedClient();
  // A sign-in made with a client the admin has since replaced no longer works: connect again.
  const stale = a.client_id && a.client_id !== c.id;
  return { ...a, client_id: c.id, client_secret: c.secret, ...(stale ? { refresh_token: '', access_token: '', expires_at: 0 } : {}) };
};
const setAuth = (fields) => {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE youtube_auth SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = 1`).run(...keys.map((k) => fields[k]));
};
export const isConnected = () => !!auth().refresh_token;

// Sign-ins in flight: state → { verifier, redirect, back }. Ten minutes to finish.
const pending = new Map();

export function status(port) {
  const a = auth();
  return {
    hosted: HOSTED,
    has_client: !!(a.client_id && a.client_secret),
    client_id: a.client_id,
    secret_hint: a.client_secret ? `…${a.client_secret.slice(-4)}` : '',
    connected: !!a.refresh_token,
    channel_title: a.channel_title, channel_id: a.channel_id,
    connected_at: a.connected_at, last_sync_at: a.last_sync_at, last_error: a.last_error,
    redirect_uri: redirectUri(port),
    linked: db.prepare('SELECT COUNT(*) AS n FROM videos WHERE youtube_id IS NOT NULL').get().n,
    unlinked_published: db.prepare("SELECT COUNT(*) AS n FROM videos WHERE youtube_id IS NULL AND status = 'Published'").get().n,
  };
}

const redirectUri = (port) => (HOSTED && PUBLIC_URL ? `${PUBLIC_URL}/api/youtube/callback` : `http://127.0.0.1:${port}/api/youtube/callback`);

function saveClient(body) {
  if (HOSTED) throw bad('The hosted app connects YouTube with its own Google client', 404);
  const a = auth();
  const client_id = String(body.client_id ?? a.client_id).trim();
  if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(client_id)) throw bad('The client ID ends in .apps.googleusercontent.com');
  // An empty secret field keeps the saved secret.
  const secret = typeof body.client_secret === 'string' && body.client_secret.trim() ? body.client_secret.trim() : a.client_secret;
  if (!secret) throw bad('Paste the client secret too');
  // A different client means the old sign-in no longer applies.
  if (client_id !== a.client_id) setAuth({ refresh_token: '', access_token: '', expires_at: 0, channel_id: '', channel_title: '', uploads_id: '' });
  setAuth({ client_id, client_secret: secret });
}

function startSignIn(port, back) {
  const a = auth();
  if (!a.client_id || !a.client_secret) throw bad('Save the OAuth client ID and secret first');
  const state = randomBytes(16).toString('hex');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  for (const [k, v] of pending) if (Date.now() - v.at > 600000) pending.delete(k);
  pending.set(state, { verifier, redirect: redirectUri(port), back, at: Date.now(), workspace: context().workspace?.id ?? null });
  const q = new URLSearchParams({
    client_id: a.client_id, redirect_uri: redirectUri(port), response_type: 'code', scope: SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
    code_challenge: challenge, code_challenge_method: 'S256',
  });
  return { url: `${AUTH_URL}?${q}` };
}

async function tokenRequest(params) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params), signal: AbortSignal.timeout(30000),
  }).catch((e) => { throw bad(`Could not reach Google: ${e.cause?.code || e.message}`, 502); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error_description || data.error || res.statusText;
    // A refresh token that Google no longer accepts: the user has to sign in again.
    if (data.error === 'invalid_grant' && params.grant_type === 'refresh_token') {
      setAuth({ refresh_token: '', access_token: '', expires_at: 0, last_error: 'Google ended the sign-in. Connect YouTube again.' });
      throw bad('Google ended the sign-in (this happens after 7 days while the Google project is in Testing). Connect YouTube again in Settings.', 401);
    }
    throw bad(`Google said: ${msg}`, 502);
  }
  return data;
}

async function accessToken() {
  const a = auth();
  if (!a.refresh_token) throw bad('Connect YouTube in Settings first');
  if (a.access_token && a.expires_at > Date.now() + 60000) return a.access_token;
  const t = await tokenRequest({ client_id: a.client_id, client_secret: a.client_secret, refresh_token: a.refresh_token, grant_type: 'refresh_token' });
  setAuth({ access_token: t.access_token, expires_at: Date.now() + (t.expires_in || 3600) * 1000 });
  return t.access_token;
}

async function google(url) {
  const token = await accessToken();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) })
    .catch((e) => { throw bad(`Could not reach YouTube: ${e.cause?.code || e.message}`, 502); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error?.message || data.error || res.statusText;
    if (/has not been used in project|is disabled/i.test(msg)) throw bad(`Turn the API on in your Google Cloud project first. Google said: ${msg}`, 502);
    throw bad(`YouTube said (${res.status}): ${msg}`, res.status === 403 ? 403 : 502);
  }
  return data;
}

const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font:16px -apple-system,system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 20px;color:#222">
<h1 style="font-size:22px">${title}</h1><p>${body}</p></body>`;
const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Google sends the browser back here after sign-in. Not a JSON route: it answers with a page or a redirect. */
export async function handleCallback(req, res, url) {
  const state = url.searchParams.get('state');
  const p = pending.get(state);
  const html = (code, title, body) => { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page(title, body)); };
  if (!p) return html(400, 'Sign-in expired', 'Go back to Cutlist and click <b>Connect YouTube</b> again.');
  pending.delete(state);
  // Hosted: the channel is saved to the workspace that asked for it, and only for the same person's session.
  if ((context().workspace?.id ?? null) !== p.workspace) return html(400, 'Sign-in mismatch', 'Switch back to the workspace you connected from, and click <b>Connect YouTube</b> again.');
  if (url.searchParams.get('error')) {
    return html(400, 'YouTube was not connected', `Google said: ${escHtml(url.searchParams.get('error'))}. <a href="${p.back}">Back to Cutlist</a>`);
  }
  try {
    const a = auth();
    const t = await tokenRequest({ client_id: a.client_id, client_secret: a.client_secret, code: url.searchParams.get('code') || '',
      code_verifier: p.verifier, redirect_uri: p.redirect, grant_type: 'authorization_code' });
    if (!t.refresh_token) throw bad('Google sent no refresh token. Remove Cutlist at myaccount.google.com/permissions and connect again.');
    const granted = String(t.scope || '').split(' ');
    const missing = SCOPES.filter((s) => !granted.includes(s));
    setAuth({ refresh_token: t.refresh_token, access_token: t.access_token, expires_at: Date.now() + (t.expires_in || 3600) * 1000,
      connected_at: sqlNow(), last_error: '', ...(HOSTED ? { client_id: a.client_id } : {}) });
    if (missing.length) throw bad('Tick both boxes on Google’s screen (YouTube Analytics and your YouTube account), then connect again.');
    const ch = await google('https://www.googleapis.com/youtube/v3/channels?part=snippet,contentDetails&mine=true');
    const c = ch.items?.[0];
    if (!c) throw bad('That Google account has no YouTube channel. Connect again with the account that owns the channel.');
    setAuth({ channel_id: c.id, channel_title: c.snippet?.title || '', uploads_id: c.contentDetails?.relatedPlaylists?.uploads || '' });
    res.writeHead(302, { Location: p.back });
    res.end();
  } catch (e) {
    setAuth({ last_error: e.message });
    html(400, 'YouTube was not connected', `${escHtml(e.message)} <a href="${p.back}">Back to Cutlist</a>`);
  }
}

async function disconnect() {
  const a = auth();
  if (a.refresh_token) {
    await fetch(REVOKE_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: a.refresh_token }), signal: AbortSignal.timeout(15000) }).catch(() => {});
  }
  setAuth({ refresh_token: '', access_token: '', expires_at: 0, channel_id: '', channel_title: '', uploads_id: '', connected_at: null, last_error: '' });
}

// ---------- the channel's uploads (to pick a link from) ----------

export async function recentUploads() {
  const a = auth();
  if (!a.uploads_id) throw bad('Connect YouTube in Settings first');
  const linked = new Map(db.prepare('SELECT youtube_id, title FROM videos WHERE youtube_id IS NOT NULL').all().map((r) => [r.youtube_id, r.title]));
  const out = [];
  let pageToken = '';
  for (let i = 0; i < 4; i++) { // up to 200 uploads
    const q = new URLSearchParams({ part: 'snippet,contentDetails', playlistId: a.uploads_id, maxResults: '50', ...(pageToken ? { pageToken } : {}) });
    const data = await google(`https://www.googleapis.com/youtube/v3/playlistItems?${q}`);
    for (const it of data.items || []) {
      const id = it.contentDetails?.videoId;
      out.push({ id, title: it.snippet?.title || '', published_at: it.contentDetails?.videoPublishedAt || it.snippet?.publishedAt || null, linked_to: linked.get(id) ?? null });
    }
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

// ---------- pulling the numbers ----------

// Each checkpoint is whole days from the day it went up: 48h = that day and the next.
export const CHECKPOINT_DAYS = { '48h': 2, '30d': 30 };
// YouTube Analytics runs about two days behind; asking sooner gets a partial count.
export const LAG_DAYS = 2;
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return localToday(d); };

/** The window for a checkpoint, and the first day its numbers are complete. */
export function checkpointWindow(startDay, period) {
  const days = CHECKPOINT_DAYS[period];
  const end = addDays(startDay, days - 1);
  return { start: startDay, end, ready_on: addDays(end, LAG_DAYS) };
}

// The analytics numbers, mapped to Cutlist's fields. avd is minutes in Cutlist, seconds in YouTube.
export function mapAnalytics(data) {
  const cols = (data.columnHeaders || []).map((h) => h.name);
  const row = data.rows?.[0];
  if (!row) return null;
  const get = (n) => { const i = cols.indexOf(n); return i < 0 || row[i] == null ? null : Number(row[i]); };
  const avdSec = get('averageViewDuration');
  return {
    views: get('views'), likes: get('likes'), comments: get('comments'), subs: get('subscribersGained'),
    avd: avdSec == null ? null : Number((avdSec / 60).toFixed(4)),
    apv: get('averageViewPercentage') == null ? null : Number(get('averageViewPercentage').toFixed(1)),
  };
}
const PULLED = ['views', 'likes', 'comments', 'subs', 'avd', 'apv'];

/** The live totals and the real publish moment, from the Data API. */
async function liveStats(videoId, ytId) {
  const data = await google(`https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&id=${ytId}`);
  const it = data.items?.[0];
  if (!it) throw bad('YouTube has no video with that ID (or it is private to another account)', 404);
  if (it.snippet?.channelId && auth().channel_id && it.snippet.channelId !== auth().channel_id) {
    throw bad('That video belongs to another channel, so its analytics are not yours to read', 403);
  }
  const n = (x) => (x == null ? null : Number(x));
  const st = { published_at: it.snippet?.publishedAt ?? null, views: n(it.statistics?.viewCount), likes: n(it.statistics?.likeCount), comments: n(it.statistics?.commentCount) };
  db.prepare(`INSERT INTO youtube_stats (video_id, published_at, views, likes, comments, fetched_at) VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(video_id) DO UPDATE SET published_at = excluded.published_at, views = excluded.views, likes = excluded.likes,
    comments = excluded.comments, fetched_at = excluded.fetched_at`).run(videoId, st.published_at, st.views, st.likes, st.comments);
  return st;
}

const metricRow = db.prepare('SELECT * FROM video_metrics WHERE video_id = ? AND period = ?');

/**
 * Pull a video's checkpoints. A checkpoint whose numbers were typed by hand is kept unless
 * overwrite is set; impressions, CTR, the Shorts numbers and the note are always kept, since YouTube does not send them.
 */
export async function pullVideo(videoId, { overwrite = false, today = localToday() } = {}) {
  const v = db.prepare('SELECT id, title, status, publish_date, youtube_id FROM videos WHERE id = ?').get(videoId);
  if (!v) throw bad('Video not found', 404);
  if (!v.youtube_id) throw bad('Add the video’s YouTube link first (Edit → YouTube link)');
  const live = await liveStats(v.id, v.youtube_id);
  const startDay = live.published_at ? localToday(new Date(live.published_at)) : v.publish_date;
  if (!startDay) throw bad('The video has no publish date yet');
  const results = [];
  for (const period of STD_PERIODS) {
    const w = checkpointWindow(startDay, period);
    const old = metricRow.get(v.id, period);
    const typed = old && old.source !== 'youtube' && PULLED.some((f) => old[f] != null);
    if (today < w.ready_on) { results.push({ period, state: 'not_ready', ...w }); continue; }
    if (typed && !overwrite) { results.push({ period, state: 'kept', ...w }); continue; }
    const q = new URLSearchParams({ ids: 'channel==MINE', startDate: w.start, endDate: w.end, filters: `video==${v.youtube_id}`,
      metrics: 'views,likes,comments,averageViewDuration,averageViewPercentage,subscribersGained' });
    const m = mapAnalytics(await google(`https://youtubeanalytics.googleapis.com/v2/reports?${q}`));
    if (!m || m.views == null) { results.push({ period, state: 'no_data', ...w }); continue; }
    const body = { note: old?.note ?? '' };
    for (const f of METRIC_FIELDS) body[f] = PULLED.includes(f) ? m[f] : old?.[f] ?? null;
    saveMetrics(v.id, period, body);
    db.prepare("UPDATE video_metrics SET source = 'youtube' WHERE video_id = ? AND period = ?").run(v.id, period);
    results.push({ period, state: 'pulled', ...w, numbers: m });
  }
  return { video_id: v.id, title: v.title, live, start_day: startDay, results };
}

/**
 * Once a day: fill in every checkpoint that is ready and still empty, for linked, published videos.
 * Never touches a checkpoint that already has numbers.
 */
export async function syncAll({ force = false } = {}) {
  if (!isConnected()) return { skipped: 'not connected' };
  const today = localToday();
  if (!force && auth().last_sync_day === today) return { skipped: 'already synced today' };
  const videos = db.prepare("SELECT id, title FROM videos WHERE status = 'Published' AND youtube_id IS NOT NULL").all();
  const done = [];
  const errors = [];
  for (const v of videos) {
    try {
      const r = await pullVideo(v.id, { overwrite: false, today });
      const pulled = r.results.filter((x) => x.state === 'pulled').map((x) => x.period);
      if (pulled.length) done.push({ title: v.title, periods: pulled });
    } catch (e) {
      errors.push(`${v.title}: ${e.message}`);
      if (e.status === 401) break; // signed out: the rest would fail the same way
    }
  }
  setAuth({ last_sync_at: sqlNow(), last_sync_day: today, last_error: errors.join(' · ').slice(0, 1000) });
  return { videos: videos.length, pulled: done, errors };
}

/** Checks hourly; the first check of each day pulls. */
export function startYouTubeSync(each = (fn) => fn()) {
  const tick = () => each(() => refreshThumbnails().then(() => syncAll()).then((r) => {
    if (r.pulled?.length) console.log(`[youtube] pulled ${r.pulled.map((p) => `${p.title} (${p.periods.join(', ')})`).join('; ')}`);
    if (r.errors?.length) console.error(`[youtube] ${r.errors.join(' · ')}`);
  })).catch((e) => console.error('[youtube] sync failed:', e.message));
  setTimeout(tick, 15000);
  setInterval(tick, 60 * 60 * 1000).unref();
}

// ---------- routes ----------

export function registerYouTubeRoutes({ route, readJson, port }) {
  route('GET', '/api/youtube', () => status(port));
  route('PUT', '/api/youtube/client', async (req) => { saveClient(await readJson(req)); return status(port); });
  route('POST', '/api/youtube/connect', async (req) => {
    const body = await readJson(req);
    // Back to the page the user started from, on the same address they use (localhost or 127.0.0.1).
    const host = /^(localhost|127\.0\.0\.1):\d+$/.test(req.headers.host || '') ? req.headers.host : `127.0.0.1:${port}`;
    // A page of the app to come back to, like /settings. Never another site.
    const back = typeof body.back === 'string' && /^\/(?!\/)[\w\-/?=&.%]*$/.test(body.back) ? body.back : '/settings';
    return startSignIn(port, HOSTED && PUBLIC_URL ? `${PUBLIC_URL}${back}` : `http://${host}${back}`);
  });
  route('POST', '/api/youtube/disconnect', async () => { await disconnect(); return status(port); });
  route('POST', '/api/youtube/sync', async () => ({ ...(await syncAll({ force: true })), status: status(port) }));
  route('GET', '/api/youtube/uploads', () => recentUploads());
  route('POST', '/api/videos/:id/youtube', async (req, { id }) => {
    const body = await readJson(req);
    const out = await pullVideo(Number(id), { overwrite: !!body.overwrite });
    await fetchThumbnail(Number(id), { force: true }).catch(() => {}); // the button also checks for a new thumbnail
    return out;
  });
}
