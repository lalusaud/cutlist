import { createServer } from 'node:http';
import { readFile, stat, unlink, rename } from 'node:fs/promises';
import { statSync, readFileSync, writeFileSync, renameSync, unlinkSync, createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { join, extname, dirname, isAbsolute, normalize } from 'node:path';
import { homedir, platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { db, HOSTED, STATUSES, STYLE_FORMATS, stylesDir, mediaDir, setVideoSlug, findVideoId } from './db.js';
// Hosted: accounts, sessions and workspaces in front of everything (see hosted.js).
const hosted = HOSTED ? await import('./hosted.js') : null;
import {
  getBrief, briefComplete, assertCanUseStatus, syncChecklist, getChecklist, checklistProgress, registerPlanningRoutes,
} from './planning.js';
import { parseParentId, setParent, linkFields, shortsFor, videosNeedingShorts } from './shorts.js';
import { parseYouTubeId, setYouTubeId, youtubeFields, registerYouTubeRoutes, handleCallback, startYouTubeSync, queueThumbnail, serveThumbnail } from './youtube.js';
import { isShort, parsePublishDate, localToday, scheduleSummary, registerScheduleRoutes, getSettings } from './schedule.js';
import { editingBrief } from './handoff.js';
import { parseStrategies, setStrategies, strategyFields, scopeFor, registerStrategyRoutes } from './strategies.js';
import { getMetrics, videoHasNumbers, resultsCondition, videosNeedingResults, registerMetricsRoutes } from './metrics.js';
import { syncPromo, getPromoTasks, promoProgress, registerPromotionRoutes } from './promotion.js';
import { registerGrowthRoutes } from './growth.js';
import { startReminders, checkReminders, showNotification } from './notify.js';
import { registerProviderRoutes } from './ai-providers.js';
import { registerAssistantRoutes } from './assistant.js';

const root = dirname(fileURLToPath(import.meta.url));
const publicDir = join(root, 'public');
const PORT = Number(process.env.PORT) || 4321;
// Locally the app can open folders on this machine, so it only listens on this machine.
// Hosted, it sits behind a proxy that terminates HTTPS (HOST=0.0.0.0 in a container).
const HOST = HOSTED ? process.env.HOST || '0.0.0.0' : '127.0.0.1';

// ---------- helpers ----------

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1e6) throw new HttpError(413, 'Request too large');
  }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new HttpError(400, 'Invalid JSON'); }
}

function expandPath(p) {
  if (!p) return '';
  if (p === '~' || p.startsWith('~/')) return join(homedir(), p.slice(1));
  return p;
}

function folderExists(p) {
  const full = expandPath(p);
  if (!full || !isAbsolute(full)) return false;
  try { return statSync(full).isDirectory(); } catch { return false; }
}

const tagsForVideo = db.prepare(`
  SELECT t.id, t.name, t.color FROM tags t
  JOIN video_tags vt ON vt.tag_id = t.id
  WHERE vt.video_id = ? ORDER BY t.name
`);

const stylesForVideo = db.prepare(`
  SELECT s.id, s.name, s.format, s.preview_file FROM styles s
  JOIN video_styles vs ON vs.style_id = s.id
  WHERE vs.video_id = ? ORDER BY s.name
`);

function hydrate(video) {
  const tags = tagsForVideo.all(video.id);
  return {
    ...video,
    tags,
    is_short: isShort(tags),
    skip_shorts: !!video.skip_shorts,
    ...youtubeFields(video, isShort(tags)),
    overdue: !!video.publish_date && video.status !== 'Published' && video.publish_date < localToday(),
    styles: stylesForVideo.all(video.id).map(({ preview_file, ...s }) => ({ ...s, preview_url: previewUrl(preview_file) })),
    folder_exists: HOSTED ? null : folderExists(video.resources_path), // the server's disk is not the creator's
    brief_complete: briefComplete(getBrief(video.id)),
    checklist_progress: checklistProgress(video.id, video.status),
    has_numbers: video.status === 'Published' && videoHasNumbers(video.id),
    ...linkFields(video),
    ...strategyFields(video),
  };
}

function getVideo(id) {
  const v = db.prepare('SELECT * FROM videos WHERE id = ?').get(id);
  if (!v) throw new HttpError(404, 'Video not found');
  return { ...hydrate(v), brief: getBrief(id), scope: scopeFor(v), checklist: getChecklist(id), shorts: shortsFor(id).map(hydrate), metrics: getMetrics(id), promo: getPromoTasks(id), promo_progress: promoProgress(id) };
}

function validateVideo(body) {
  const title = String(body.title ?? '').trim();
  if (!title) throw new HttpError(400, 'Title is required');
  const resources_path = String(body.resources_path ?? '').trim();
  const status = STATUSES.includes(body.status) ? body.status : 'Idea';
  const ids = (a) => (Array.isArray(a) ? a.map(Number).filter(Number.isInteger) : []);
  return { title, resources_path, status, publish_date: parsePublishDate(body), parent_id: parseParentId(body), skip_shorts: 'skip_shorts' in body ? !!body.skip_shorts : undefined, youtube_id: 'youtube_url' in body ? parseYouTubeId(body.youtube_url) : undefined, strategies: parseStrategies(body), tagIds: ids(body.tag_ids), styleIds: ids(body.style_ids) };
}

function setSkipShorts(videoId, skip) {
  db.prepare(`UPDATE videos SET skip_shorts = ?, updated_at = datetime('now') WHERE id = ?`).run(skip ? 1 : 0, videoId);
}

function setVideoStyles(videoId, styleIds) {
  db.prepare('DELETE FROM video_styles WHERE video_id = ?').run(videoId);
  const ins = db.prepare('INSERT OR IGNORE INTO video_styles (video_id, style_id) SELECT ?, id FROM styles WHERE id = ?');
  for (const styleId of styleIds) ins.run(videoId, styleId);
}

function setVideoTags(videoId, tagIds) {
  db.prepare('DELETE FROM video_tags WHERE video_id = ?').run(videoId);
  const ins = db.prepare('INSERT OR IGNORE INTO video_tags (video_id, tag_id) SELECT ?, id FROM tags WHERE id = ?');
  for (const tagId of tagIds) ins.run(videoId, tagId);
}

function transaction(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

function validateTag(body) {
  const name = String(body.name ?? '').trim();
  if (!name) throw new HttpError(400, 'Tag name is required');
  if (name.length > 50) throw new HttpError(400, 'Tag name is too long');
  const color = /^#[0-9a-f]{6}$/i.test(body.color) ? body.color : '#6366f1';
  return { name, color };
}

function uniqueGuard(fn) {
  try { return fn(); }
  catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new HttpError(409, 'A tag with that name already exists');
    throw e;
  }
}

// ---------- routes ----------

const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
};

route('GET', '/api/statuses', () => STATUSES);

route('GET', '/api/dashboard', () => {
  const total = db.prepare('SELECT COUNT(*) AS n FROM videos').get().n;
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM videos GROUP BY status').all()) byStatus[r.status] = r.n;
  const byTag = db.prepare(`
    SELECT t.id, t.name, t.color, COUNT(vt.video_id) AS count
    FROM tags t LEFT JOIN video_tags vt ON vt.tag_id = t.id
    GROUP BY t.id ORDER BY count DESC, t.name
  `).all();
  const untagged = db.prepare(`
    SELECT COUNT(*) AS n FROM videos v WHERE NOT EXISTS (SELECT 1 FROM video_tags vt WHERE vt.video_id = v.id)
  `).get().n;
  const recent = db.prepare('SELECT * FROM videos ORDER BY updated_at DESC, id DESC LIMIT 6').all().map(hydrate);
  const byStyle = db.prepare(`
    SELECT s.id, s.name, s.format, COUNT(vs.video_id) AS count
    FROM styles s LEFT JOIN video_styles vs ON vs.style_id = s.id
    GROUP BY s.id ORDER BY s.format DESC, count DESC, s.name
  `).all();
  // Work waiting on each unpublished video: missing scope or brief, or open checklist items for its current stage.
  const nextItem = db.prepare('SELECT text FROM video_checklist_items WHERE video_id = ? AND stage = ? AND done = 0 ORDER BY position, id LIMIT 1');
  const upNext = db.prepare("SELECT * FROM videos WHERE status != 'Published' ORDER BY updated_at DESC").all()
    .map((v) => {
      const h = hydrate(v);
      const p = h.checklist_progress;
      const todo = h.scope_missing[0] ?? (!h.brief_complete ? 'Write the brief'
        : p.stage_done < p.stage_total ? nextItem.get(v.id, v.status)?.text : null);
      return todo ? { id: v.id, slug: v.slug, title: v.title, status: v.status, todo, open: p.stage_total - p.stage_done, brief_complete: h.brief_complete && !h.scope_missing.length } : null;
    })
    .filter(Boolean).slice(0, 8);
  const needsBrief = db.prepare('SELECT id FROM videos').all().filter((r) => !briefComplete(getBrief(r.id))).length;
  return { total, byStatus, byTag, byStyle, untagged, recent, tagCount: byTag.length, upNext, needsBrief, schedule: scheduleSummary(hydrate), needShorts: videosNeedingShorts(hydrate), needResults: videosNeedingResults(hydrate) };
});

route('GET', '/api/videos', (req, _p, url) => {
  const q = url.searchParams.get('q')?.trim();
  const tag = Number(url.searchParams.get('tag')) || null;
  const status = url.searchParams.get('status');
  const where = [];
  const args = [];
  if (q) { where.push('(v.title LIKE ? OR v.resources_path LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  if (tag) { where.push('EXISTS (SELECT 1 FROM video_tags vt WHERE vt.video_id = v.id AND vt.tag_id = ?)'); args.push(tag); }
  const style = Number(url.searchParams.get('style')) || null;
  if (style) { where.push('EXISTS (SELECT 1 FROM video_styles vs WHERE vs.video_id = v.id AND vs.style_id = ?)'); args.push(style); }
  if (STATUSES.includes(status)) { where.push('v.status = ?'); args.push(status); }
  const strategy = Number(url.searchParams.get('strategy')) || null;
  if (strategy) { where.push('(v.strategy_id = ? OR v.strategy2_id = ?)'); args.push(strategy, strategy); }
  // "open" is the same rule as dashboard.needResults and analytics().missing, from metrics.js:
  // published with no numbers yet. An unpublished video is not waiting on anything.
  where.push(...resultsCondition(url.searchParams.get('results')));
  const sql = `SELECT v.* FROM videos v ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY v.updated_at DESC, v.id DESC`;
  return db.prepare(sql).all(...args).map(hydrate);
});

// :id here may also be the video's slug, current or old
route('GET', '/api/videos/:id', (_r, { id }) => getVideo(findVideoId(decodeURIComponent(id)) ?? 0));
// The video as instructions for an AI outside Cutlist (copied from the video's page).
route('GET', '/api/videos/:id/ai-brief', (_r, { id }) => {
  const v = getVideo(findVideoId(decodeURIComponent(id)) ?? 0);
  const files = Object.fromEntries(db.prepare('SELECT id, json_file FROM styles').all().map((r) => [r.id, r.json_file]));
  const themes = Object.fromEntries(v.styles.map((st) => [st.id, files[st.id] ? readTheme(files[st.id]) : null]));
  return { text: editingBrief(v, { themes, target: getSettings().shorts_per_video }) };
});

route('POST', '/api/videos', async (req) => {
  const v = validateVideo(await readJson(req));
  assertCanUseStatus(null, v.status);
  const id = transaction(() => {
    const r = db.prepare('INSERT INTO videos (title, resources_path, status, publish_date) VALUES (?, ?, ?, ?)').run(v.title, v.resources_path, v.status, v.publish_date ?? null);
    setVideoSlug(Number(r.lastInsertRowid), v.title);
    setStrategies(Number(r.lastInsertRowid), v.strategies);
    setVideoTags(r.lastInsertRowid, v.tagIds);
    setVideoStyles(r.lastInsertRowid, v.styleIds);
    syncChecklist(Number(r.lastInsertRowid));
    setParent(Number(r.lastInsertRowid), v.parent_id ?? null);
    if (v.skip_shorts) setSkipShorts(Number(r.lastInsertRowid), true);
    if (v.youtube_id) { setYouTubeId(Number(r.lastInsertRowid), v.youtube_id); queueThumbnail(Number(r.lastInsertRowid)); }
    syncPromo(Number(r.lastInsertRowid));
    return Number(r.lastInsertRowid);
  });
  return [201, getVideo(id)];
});

route('PUT', '/api/videos/:id', async (req, { id }) => {
  const old = getVideo(Number(id));
  const v = validateVideo(await readJson(req));
  transaction(() => {
    setStrategies(Number(id), v.strategies); // first, so the Idea check sees the new strategies
    if (v.status !== old.status) assertCanUseStatus(old.id, v.status);
    db.prepare(`UPDATE videos SET title = ?, resources_path = ?, status = ?, publish_date = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(v.title, v.resources_path, v.status, v.publish_date === undefined ? old.publish_date : v.publish_date, Number(id));
    if (v.title !== old.title) setVideoSlug(Number(id), v.title);
    setVideoTags(Number(id), v.tagIds);
    setVideoStyles(Number(id), v.styleIds);
    syncChecklist(Number(id));
    setParent(Number(id), v.parent_id);
    if (v.skip_shorts !== undefined) setSkipShorts(Number(id), v.skip_shorts);
    if (v.youtube_id !== undefined) { setYouTubeId(Number(id), v.youtube_id); if (v.youtube_id && v.youtube_id !== old.youtube_id) queueThumbnail(Number(id)); }
    syncPromo(Number(id));
  });
  return getVideo(Number(id));
});

// Turn Shorts off (or back on) for one full-length video.
route('PATCH', '/api/videos/:id/shorts', async (req, { id }) => {
  const body = await readJson(req);
  if (typeof body.skip !== 'boolean') throw new HttpError(400, 'Send {"skip": true} or {"skip": false}');
  getVideo(Number(id));
  setSkipShorts(Number(id), body.skip);
  return getVideo(Number(id));
});

route('DELETE', '/api/videos/:id', (_r, { id }) => {
  const r = db.prepare('DELETE FROM videos WHERE id = ?').run(Number(id));
  if (!r.changes) throw new HttpError(404, 'Video not found');
  return { ok: true };
});

// Open the video's resources folder in Finder / Explorer / file manager.
route('POST', '/api/videos/:id/open', (_r, { id }) => {
  const video = getVideo(Number(id));
  const full = normalize(expandPath(video.resources_path));
  if (!video.resources_path) throw new HttpError(400, 'This video has no resources folder');
  if (!folderExists(video.resources_path)) throw new HttpError(404, `Folder not found: ${full}`);
  const cmd = platform() === 'darwin' ? 'open' : platform() === 'win32' ? 'explorer' : 'xdg-open';
  execFile(cmd, [full], () => {});
  return { ok: true };
});

route('GET', '/api/tags', () => db.prepare(`
  SELECT t.*, COUNT(vt.video_id) AS video_count
  FROM tags t LEFT JOIN video_tags vt ON vt.tag_id = t.id
  GROUP BY t.id ORDER BY t.name
`).all());

route('POST', '/api/tags', async (req) => {
  const t = validateTag(await readJson(req));
  const r = uniqueGuard(() => db.prepare('INSERT INTO tags (name, color) VALUES (?, ?)').run(t.name, t.color));
  return [201, db.prepare('SELECT * FROM tags WHERE id = ?').get(r.lastInsertRowid)];
});

route('PUT', '/api/tags/:id', async (req, { id }) => {
  const t = validateTag(await readJson(req));
  const r = uniqueGuard(() => db.prepare('UPDATE tags SET name = ?, color = ? WHERE id = ?').run(t.name, t.color, Number(id)));
  if (!r.changes) throw new HttpError(404, 'Tag not found');
  return db.prepare('SELECT * FROM tags WHERE id = ?').get(Number(id));
});

route('DELETE', '/api/tags/:id', (_r, { id }) => {
  const r = db.prepare('DELETE FROM tags WHERE id = ?').run(Number(id));
  if (!r.changes) throw new HttpError(404, 'Tag not found');
  return { ok: true };
});

registerPlanningRoutes({ route, HttpError, readJson, transaction, getVideo });
registerStrategyRoutes({ route, HttpError, readJson, transaction, getVideo, syncChecklist });
registerScheduleRoutes({ route, HttpError, readJson, getVideo, hydrate });
registerMetricsRoutes({ route, HttpError, readJson, getVideo });
registerPromotionRoutes({ route, HttpError, readJson, getVideo });
registerGrowthRoutes({ route, getVideo });
registerProviderRoutes({ route, readJson });
registerAssistantRoutes({ route, readJson, port: PORT });
registerYouTubeRoutes({ route, readJson, port: PORT });

// Send a sample reminder, so you can check macOS shows them (System Settings → Notifications → Script Editor).
route('POST', '/api/notify/test', async () => ({ ok: await showNotification('Reminders are working', 'You will see one of these when a post or a Short is due.') }));
// Check for due items now instead of waiting for the next five-minute tick.
route('POST', '/api/notify/check', () => ({ sent: checkReminders().length }));

// ---------- styles ----------
// Each style's theme is a JSON file in data/styles/, e.g. data/styles/neon-glitch.json:
//   { "name": "Neon Glitch", "preview": "neon-glitch-1a2b3c.mp4", "theme": { ... } }
// The preview video sits in data/styles/media/.

const VIDEO_EXT = { 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/ogg': '.ogv', 'video/x-m4v': '.m4v' };
const MAX_PREVIEW_BYTES = 500 * 1024 * 1024;

const previewUrl = (file) => (file ? `/media/styles/${encodeURIComponent(file)}` : null);

const slugify = (name) =>
  name.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_-]+/g, '-').slice(0, 60) || 'style';

function uniqueJsonFile(name, exceptId = 0) {
  const base = slugify(name);
  let file = `${base}.json`;
  for (let i = 2; db.prepare('SELECT 1 FROM styles WHERE json_file = ? AND id != ?').get(file, exceptId); i++) file = `${base}-${i}.json`;
  return file;
}

function readTheme(jsonFile) {
  try { return JSON.parse(readFileSync(join(stylesDir(), jsonFile), 'utf8')).theme ?? {}; }
  catch { return null; } // missing or hand-edited into invalid JSON
}

function writeStyleFile(row, theme) {
  const doc = { name: row.name, format: row.format || 'video', preview: row.preview_file || null, theme };
  writeFileSync(join(stylesDir(), row.json_file), JSON.stringify(doc, null, 2) + '\n');
}

const styleCount = db.prepare('SELECT COUNT(*) AS n FROM video_styles WHERE style_id = ?');

function getStyle(id) {
  const row = db.prepare('SELECT * FROM styles WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'Style not found');
  const theme = readTheme(row.json_file);
  return {
    ...row,
    theme,
    theme_error: theme === null,
    json_path: join(stylesDir(), row.json_file),
    preview_url: previewUrl(row.preview_file),
    video_count: styleCount.get(row.id).n,
  };
}

function validateStyle(body) {
  const name = String(body.name ?? '').trim();
  if (!name) throw new HttpError(400, 'Style name is required');
  if (name.length > 60) throw new HttpError(400, 'Style name is too long');
  let theme = body.theme ?? {};
  if (typeof theme === 'string') {
    try { theme = JSON.parse(theme || '{}'); } catch (e) { throw new HttpError(400, `Theme is not valid JSON: ${e.message}`); }
  }
  if (theme === null || typeof theme !== 'object' || Array.isArray(theme)) throw new HttpError(400, 'Theme must be a JSON object');
  const format = STYLE_FORMATS.includes(body.format) ? body.format : 'video';
  return { name, theme, format };
}

function styleUniqueGuard(fn) {
  try { return fn(); }
  catch (e) {
    if (String(e.message).includes('styles.name')) throw new HttpError(409, 'A style with that name already exists');
    throw e;
  }
}

route('GET', '/api/styles', () =>
  db.prepare('SELECT id FROM styles ORDER BY format DESC, name').all().map((r) => getStyle(r.id)));

route('GET', '/api/styles/:id', (_r, { id }) => getStyle(Number(id)));

route('POST', '/api/styles', async (req) => {
  const s = validateStyle(await readJson(req));
  const json_file = uniqueJsonFile(s.name);
  const r = styleUniqueGuard(() => db.prepare('INSERT INTO styles (name, json_file, format) VALUES (?, ?, ?)').run(s.name, json_file, s.format));
  writeStyleFile({ name: s.name, json_file, format: s.format }, s.theme);
  return [201, getStyle(Number(r.lastInsertRowid))];
});

route('PUT', '/api/styles/:id', async (req, { id }) => {
  const old = getStyle(Number(id));
  const s = validateStyle(await readJson(req));
  const json_file = s.name === old.name ? old.json_file : uniqueJsonFile(s.name, old.id);
  styleUniqueGuard(() => db.prepare(`UPDATE styles SET name = ?, json_file = ?, format = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(s.name, json_file, s.format, old.id));
  if (json_file !== old.json_file) { try { renameSync(join(stylesDir(), old.json_file), join(stylesDir(), json_file)); } catch {} }
  writeStyleFile({ name: s.name, json_file, format: s.format, preview_file: old.preview_file }, s.theme);
  return getStyle(old.id);
});

route('DELETE', '/api/styles/:id', (_r, { id }) => {
  const s = getStyle(Number(id));
  db.prepare('DELETE FROM styles WHERE id = ?').run(s.id);
  for (const f of [join(stylesDir(), s.json_file), s.preview_file && join(mediaDir(), s.preview_file)]) {
    if (f) { try { unlinkSync(f); } catch {} }
  }
  return { ok: true };
});

// Upload / replace the preview video. Body is the raw file; Content-Type must be a video type.
route('PUT', '/api/styles/:id/preview', async (req, { id }) => {
  const s = getStyle(Number(id));
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = VIDEO_EXT[type];
  if (!ext) throw new HttpError(415, 'Preview must be a video (mp4, webm, mov, m4v or ogv)');
  if (Number(req.headers['content-length']) > MAX_PREVIEW_BYTES) throw new HttpError(413, 'Preview video is larger than 500 MB');

  const file = `${slugify(s.name)}-${randomBytes(3).toString('hex')}${ext}`;
  const tmp = join(mediaDir(), `.upload-${file}`);
  let bytes = 0;
  try {
    await pipeline(req, async function* (src) {
      for await (const chunk of src) {
        bytes += chunk.length;
        if (bytes > MAX_PREVIEW_BYTES) throw new HttpError(413, 'Preview video is larger than 500 MB');
        yield chunk;
      }
    }, createWriteStream(tmp));
    if (!bytes) throw new HttpError(400, 'Empty file');
    await rename(tmp, join(mediaDir(), file));
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }

  db.prepare(`UPDATE styles SET preview_file = ?, updated_at = datetime('now') WHERE id = ?`).run(file, s.id);
  if (s.preview_file) await unlink(join(mediaDir(), s.preview_file)).catch(() => {});
  if (!s.theme_error) writeStyleFile({ ...s, preview_file: file }, s.theme);
  return getStyle(s.id);
});

route('DELETE', '/api/styles/:id/preview', async (_r, { id }) => {
  const s = getStyle(Number(id));
  if (s.preview_file) await unlink(join(mediaDir(), s.preview_file)).catch(() => {});
  db.prepare(`UPDATE styles SET preview_file = NULL, updated_at = datetime('now') WHERE id = ?`).run(s.id);
  if (!s.theme_error) writeStyleFile({ ...s, preview_file: null }, s.theme);
  return getStyle(s.id);
});

// Reveal the style's JSON file in Finder.
route('POST', '/api/styles/:id/reveal', (_r, { id }) => {
  const s = getStyle(Number(id));
  if (platform() === 'darwin') execFile('open', ['-R', s.json_path], () => {});
  else execFile(platform() === 'win32' ? 'explorer' : 'xdg-open', [platform() === 'win32' ? `/select,${s.json_path}` : stylesDir()], () => {});
  return { ok: true };
});

// Stream preview videos with HTTP Range support so the <video> player can seek.
async function serveMedia(req, res, name) {
  const file = join(mediaDir(), name);
  if (name.includes('/') || name.includes('\\') || name.startsWith('.') || !file.startsWith(mediaDir())) throw new HttpError(404, 'Not found');
  let size;
  try { size = (await stat(file)).size; } catch { throw new HttpError(404, 'Not found'); }
  const type = Object.entries(VIDEO_EXT).find(([, e]) => e === extname(file))?.[0] || 'application/octet-stream';
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start < 0) start = 0;
    if (start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { 'Content-Type': type, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes' });
    return pipeline(createReadStream(file, { start, end }), res).catch(() => {});
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes' });
  return pipeline(createReadStream(file), res).catch(() => {});
}

// ---------- static files ----------

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

async function serveStatic(res, pathname) {
  let file = normalize(join(publicDir, decodeURIComponent(pathname)));
  if (!file.startsWith(publicDir)) file = join(publicDir, 'index.html');
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
  } catch {
    file = join(publicDir, 'index.html'); // SPA fallback
  }
  const body = await readFile(file);
  res.writeHead(200, { 'Content-Type': (MIME[extname(file)] || 'application/octet-stream') + '; charset=utf-8' });
  res.end(body);
}

// ---------- server ----------

// Locally there are no accounts; the page asks so it knows which parts to show.
if (!HOSTED) route('GET', '/api/auth/me', () => ({ mode: 'local' }));

async function handle(req, res, url) {
  try {
    if (url.pathname === '/api/youtube/callback' && req.method === 'GET') return await handleCallback(req, res, url);
    const thumb = req.method === 'GET' && url.pathname.match(/^\/api\/videos\/(\d+)\/thumbnail$/);
    if (thumb) return await serveThumbnail(res, thumb[1]);
    if (url.pathname.startsWith('/api/')) {
      for (const r of routes) {
        const m = r.method === req.method && url.pathname.match(r.re);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const out = await r.handler(req, params, url);
        return Array.isArray(out) && typeof out[0] === 'number' && out.length === 2
          ? send(res, out[0], out[1])
          : send(res, 200, out);
      }
      throw new HttpError(404, 'Not found');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    if (url.pathname.startsWith('/media/styles/')) {
      return await serveMedia(req, res, decodeURIComponent(url.pathname.slice('/media/styles/'.length)));
    }
    await serveStatic(res, url.pathname);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    send(res, status, { error: e.message || 'Server error' });
  }
}

if (hosted) await hosted.startLibrary();

createServer((req, res) => {
  const url = new URL(req.url, 'http://cutlist.local');
  return hosted ? hosted.handleHosted(req, res, url, handle) : handle(req, res, url);
}).listen(PORT, HOST, () => {
  console.log(HOSTED ? `Cutlist (hosted) listening on ${HOST}:${PORT}` : `Cutlist running at http://localhost:${PORT}`);
  // macOS notifications are for the local app; hosted reminders will go out by email.
  if (!HOSTED && process.env.CUTLIST_NO_REMINDERS !== '1') startReminders();
  if (process.env.CUTLIST_NO_YOUTUBE_SYNC !== '1') startYouTubeSync(hosted ? hosted.startForEachWorkspace : undefined);
});
