// Linking Shorts to the full-length video they promote.
import { db } from './db.js';
import { getSettings } from './schedule.js';

const LINK_ITEM = /linked to the related long video/i;

// undefined = not sent (keep what is stored), null = clear, else a video id.
export function parseParentId(body) {
  if (!('parent_id' in body)) return undefined;
  const v = body.parent_id;
  return v === null || v === '' ? null : Number(v) || null;
}

// Store the link for videoId (call after its tags are saved). Only Shorts can be
// linked, and only to a video that is not itself a Short.
export function setParent(videoId, parentId) {
  const { shorts_tag_id } = getSettings();
  const isShortVideo = (id) => shorts_tag_id != null &&
    !!db.prepare('SELECT 1 FROM video_tags WHERE video_id = ? AND tag_id = ?').get(id, shorts_tag_id);
  if (parentId === undefined) {
    parentId = db.prepare('SELECT parent_id FROM videos WHERE id = ?').get(videoId)?.parent_id ?? null;
  }
  if (parentId != null) {
    const err = (m) => { const e = new Error(m); e.status = 400; return e; };
    if (parentId === videoId) throw err('A video cannot promote itself');
    if (!db.prepare('SELECT 1 FROM videos WHERE id = ?').get(parentId)) throw err('That video no longer exists');
    if (isShortVideo(parentId)) throw err('A Short can only link to a full-length video, not another Short');
    if (!isShortVideo(videoId)) parentId = null; // only Shorts carry a link
  }
  db.prepare('UPDATE videos SET parent_id = ? WHERE id = ?').run(parentId, videoId);
  // Keep the "Linked to the related long video" checklist item in step with the link.
  for (const it of db.prepare('SELECT id, text, done FROM video_checklist_items WHERE video_id = ?').all(videoId)) {
    if (LINK_ITEM.test(it.text) && !!it.done !== (parentId != null)) {
      db.prepare(`UPDATE video_checklist_items SET done = ?, done_at = CASE WHEN ? THEN datetime('now') ELSE NULL END WHERE id = ?`)
        .run(parentId != null ? 1 : 0, parentId != null ? 1 : 0, it.id);
    }
  }
}

const parentRow = db.prepare('SELECT id, slug, title, status, publish_date FROM videos WHERE id = ?');
const childCount = db.prepare('SELECT COUNT(*) AS n FROM videos WHERE parent_id = ?');

// Extra fields for hydrate(): the parent (for Shorts), the Shorts count (for full videos)
// and a warning when a Short would go out before the video it points to.
export function linkFields(video) {
  const parent = video.parent_id ? parentRow.get(video.parent_id) ?? null : null;
  let link_warning = null;
  if (parent && video.publish_date) {
    if (!parent.publish_date) link_warning = 'The video it promotes has no publish date yet';
    else if (video.publish_date < parent.publish_date) link_warning = 'Scheduled before the video it promotes, so its link would lead nowhere';
  }
  return { parent, shorts_count: childCount.get(video.id).n, link_warning };
}

export const shortsFor = (videoId) =>
  db.prepare('SELECT * FROM videos WHERE parent_id = ? ORDER BY publish_date IS NULL, publish_date, id').all(videoId);

// Full-length videos in production or published that have fewer Shorts than the target
// (unless Shorts are skipped for them).
export function videosNeedingShorts(hydrate) {
  const target = Number(db.prepare("SELECT value FROM app_settings WHERE key = 'shorts_per_video'").get()?.value) || 0;
  if (!target) return { target, videos: [] };
  const videos = db.prepare("SELECT * FROM videos WHERE status != 'Idea' ORDER BY publish_date IS NULL, publish_date DESC, updated_at DESC").all()
    .map(hydrate).filter((v) => !v.is_short && !v.skip_shorts && v.shorts_count < target);
  return { target, videos };
}
