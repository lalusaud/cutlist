// Video briefs and checklists.
import { db, STATUSES, registerSchema } from './db.js';
import { scopeMissing, syncStrategyItems } from './strategies.js';

export const BRIEF_FIELDS = ['audience', 'hook', 'keywords', 'title_options', 'thumbnail', 'cta', 'notes'];
export const BRIEF_REQUIRED = ['audience', 'hook'];
const APPLIES = ['all', 'with_tag', 'without_tag'];

// ---------- briefs ----------

const emptyBrief = () => Object.fromEntries(BRIEF_FIELDS.map((f) => [f, '']));

export function getBrief(videoId) {
  const row = db.prepare('SELECT * FROM video_briefs WHERE video_id = ?').get(videoId);
  const brief = { ...emptyBrief(), ...(row || {}) };
  delete brief.video_id;
  return brief;
}

export const briefComplete = (brief) => BRIEF_REQUIRED.every((f) => String(brief[f] || '').trim());

export function saveBrief(videoId, body) {
  const b = { ...getBrief(videoId) };
  for (const f of BRIEF_FIELDS) if (f in body) b[f] = String(body[f] ?? '').slice(0, 5000);
  db.prepare(`
    INSERT INTO video_briefs (video_id, ${BRIEF_FIELDS.join(', ')}, updated_at)
    VALUES (?, ${BRIEF_FIELDS.map(() => '?').join(', ')}, datetime('now'))
    ON CONFLICT(video_id) DO UPDATE SET ${BRIEF_FIELDS.map((f) => `${f} = excluded.${f}`).join(', ')}, updated_at = datetime('now')
  `).run(videoId, ...BRIEF_FIELDS.map((f) => b[f]));
  return getBrief(videoId);
}

// A video may only leave the Idea stage once it is scoped: a strategy picked, its
// questions answered, and a brief with an audience and a hook.
export function assertCanUseStatus(videoId, status) {
  if (status === 'Idea') return;
  const fail = (message, code) => { const err = new Error(message); err.status = 400; err.code = code; throw err; };
  const video = videoId ? db.prepare('SELECT * FROM videos WHERE id = ?').get(videoId) : null;
  const missing = scopeMissing(video);
  if (missing.length) fail(`${missing[0]} before moving this video past Idea.`, 'SCOPE_REQUIRED');
  if (!briefComplete(videoId ? getBrief(videoId) : emptyBrief())) {
    fail('Fill in the brief (who it is for and the hook) before moving this video past Idea.', 'BRIEF_REQUIRED');
  }
}

// ---------- checklists ----------

const videoTagIds = (videoId) => new Set(db.prepare('SELECT tag_id FROM video_tags WHERE video_id = ?').all(videoId).map((r) => r.tag_id));

function templateMatches(tpl, tagIds) {
  if (tpl.applies_to === 'with_tag') return tpl.tag_id != null && tagIds.has(tpl.tag_id);
  if (tpl.applies_to === 'without_tag') return tpl.tag_id == null || !tagIds.has(tpl.tag_id);
  return true;
}

function applyTemplate(videoId, tpl) {
  db.prepare('INSERT OR IGNORE INTO video_checklist_templates (video_id, template_id) VALUES (?, ?)').run(videoId, tpl.id);
  const items = db.prepare('SELECT text, position FROM checklist_template_items WHERE template_id = ? ORDER BY position, id').all(tpl.id);
  const add = db.prepare('INSERT INTO video_checklist_items (video_id, template_id, stage, text, position) VALUES (?, ?, ?, ?, ?)');
  items.forEach((it) => add.run(videoId, tpl.id, tpl.stage, it.text, it.position));
}

// Bring a video's checklist in line with its tags: add templates that now match;
// drop templates that no longer match, unless one of their items is already ticked.
export function syncChecklist(videoId) {
  const tagIds = videoTagIds(videoId);
  const applied = new Set(db.prepare('SELECT template_id FROM video_checklist_templates WHERE video_id = ?').all(videoId).map((r) => r.template_id));
  for (const tpl of db.prepare('SELECT * FROM checklist_templates').all()) {
    const matches = templateMatches(tpl, tagIds);
    if (matches && !applied.has(tpl.id)) applyTemplate(videoId, tpl);
    if (!matches && applied.has(tpl.id)) {
      const ticked = db.prepare('SELECT COUNT(*) AS n FROM video_checklist_items WHERE video_id = ? AND template_id = ? AND done = 1').get(videoId, tpl.id).n;
      if (!ticked) {
        db.prepare('DELETE FROM video_checklist_items WHERE video_id = ? AND template_id = ?').run(videoId, tpl.id);
        db.prepare('DELETE FROM video_checklist_templates WHERE video_id = ? AND template_id = ?').run(videoId, tpl.id);
      }
    }
  }
  syncStrategyItems(videoId);
}

const stageIndex = (s) => STATUSES.indexOf(s);

export function getChecklist(videoId) {
  return db.prepare(`
    SELECT i.id, i.stage, i.text, i.done, i.done_at, i.template_id, t.name AS template_name, i.strategy_id, s.name AS strategy_name
    FROM video_checklist_items i LEFT JOIN checklist_templates t ON t.id = i.template_id
    LEFT JOIN strategies s ON s.id = i.strategy_id
    WHERE i.video_id = ?
  `).all(videoId)
    .map((i) => ({ ...i, done: !!i.done }))
    .sort((a, b) => stageIndex(a.stage) - stageIndex(b.stage) || (a.template_id ?? 1e9) - (b.template_id ?? 1e9) || a.id - b.id);
}

// Progress overall and for the video's current stage.
export function checklistProgress(videoId, status) {
  const rows = db.prepare('SELECT stage, done FROM video_checklist_items WHERE video_id = ?').all(videoId);
  const stageRows = rows.filter((r) => r.stage === status);
  return {
    done: rows.filter((r) => r.done).length,
    total: rows.length,
    stage_done: stageRows.filter((r) => r.done).length,
    stage_total: stageRows.length,
  };
}

// ---------- routes ----------

export function registerPlanningRoutes({ route, HttpError, readJson, transaction, getVideo }) {
  route('PUT', '/api/videos/:id/brief', async (req, { id }) => {
    getVideo(Number(id));
    const brief = saveBrief(Number(id), await readJson(req));
    db.prepare(`UPDATE videos SET updated_at = datetime('now') WHERE id = ?`).run(Number(id));
    return { ...brief, complete: briefComplete(brief) };
  });

  route('POST', '/api/videos/:id/checklist', async (req, { id }) => {
    getVideo(Number(id));
    const body = await readJson(req);
    const text = String(body.text ?? '').trim();
    if (!text) throw new HttpError(400, 'Item text is required');
    const stage = STATUSES.includes(body.stage) ? body.stage : 'Idea';
    const r = db.prepare('INSERT INTO video_checklist_items (video_id, stage, text, position) VALUES (?, ?, ?, 999)').run(Number(id), stage, text.slice(0, 300));
    return [201, { id: Number(r.lastInsertRowid) }];
  });

  route('PATCH', '/api/checklist-items/:id', async (req, { id }) => {
    const item = db.prepare('SELECT * FROM video_checklist_items WHERE id = ?').get(Number(id));
    if (!item) throw new HttpError(404, 'Checklist item not found');
    const body = await readJson(req);
    if ('done' in body) {
      db.prepare(`UPDATE video_checklist_items SET done = ?, done_at = CASE WHEN ? THEN datetime('now') ELSE NULL END WHERE id = ?`)
        .run(body.done ? 1 : 0, body.done ? 1 : 0, item.id);
    }
    if ('text' in body) {
      const text = String(body.text ?? '').trim();
      if (!text) throw new HttpError(400, 'Item text is required');
      db.prepare('UPDATE video_checklist_items SET text = ? WHERE id = ?').run(text.slice(0, 300), item.id);
    }
    db.prepare(`UPDATE videos SET updated_at = datetime('now') WHERE id = ?`).run(item.video_id);
    return { ok: true };
  });

  route('DELETE', '/api/checklist-items/:id', (_r, { id }) => {
    const r = db.prepare('DELETE FROM video_checklist_items WHERE id = ?').run(Number(id));
    if (!r.changes) throw new HttpError(404, 'Checklist item not found');
    return { ok: true };
  });

  // ----- templates -----

  const getTemplate = (id) => {
    const t = db.prepare(`
      SELECT t.*, tg.name AS tag_name, tg.color AS tag_color FROM checklist_templates t
      LEFT JOIN tags tg ON tg.id = t.tag_id WHERE t.id = ?
    `).get(id);
    if (!t) throw new HttpError(404, 'Checklist template not found');
    t.items = db.prepare('SELECT text FROM checklist_template_items WHERE template_id = ? ORDER BY position, id').all(id).map((r) => r.text);
    t.video_count = db.prepare('SELECT COUNT(*) AS n FROM video_checklist_templates WHERE template_id = ?').get(id).n;
    return t;
  };

  const validateTemplate = (body) => {
    const name = String(body.name ?? '').trim();
    if (!name) throw new HttpError(400, 'Checklist name is required');
    const stage = STATUSES.includes(body.stage) ? body.stage : 'Editing';
    const applies_to = APPLIES.includes(body.applies_to) ? body.applies_to : 'all';
    const tag_id = applies_to === 'all' ? null : Number(body.tag_id) || null;
    if (applies_to !== 'all' && !tag_id) throw new HttpError(400, 'Pick the tag this checklist depends on');
    if (tag_id && !db.prepare('SELECT 1 FROM tags WHERE id = ?').get(tag_id)) throw new HttpError(400, 'That tag no longer exists');
    const raw = Array.isArray(body.items) ? body.items : String(body.items ?? '').split('\n');
    const items = raw.map((s) => String(s).trim()).filter(Boolean).map((s) => s.slice(0, 300));
    if (!items.length) throw new HttpError(400, 'Add at least one item');
    return { name: name.slice(0, 80), stage, applies_to, tag_id, items };
  };

  const writeItems = (templateId, items) => {
    db.prepare('DELETE FROM checklist_template_items WHERE template_id = ?').run(templateId);
    const add = db.prepare('INSERT INTO checklist_template_items (template_id, text, position) VALUES (?, ?, ?)');
    items.forEach((text, i) => add.run(templateId, text, i));
  };

  const syncAllVideos = () => {
    for (const { id } of db.prepare('SELECT id FROM videos').all()) syncChecklist(id);
  };

  // Videos created before a template existed pick it up when their database opens.
  registerSchema(syncAllVideos);

  route('GET', '/api/checklist-templates', () =>
    db.prepare('SELECT id FROM checklist_templates').all().map((r) => getTemplate(r.id))
      .sort((a, b) => stageIndex(a.stage) - stageIndex(b.stage) || a.name.localeCompare(b.name)));

  route('POST', '/api/checklist-templates', async (req) => {
    const t = validateTemplate(await readJson(req));
    const id = transaction(() => {
      const r = db.prepare('INSERT INTO checklist_templates (name, stage, applies_to, tag_id) VALUES (?, ?, ?, ?)').run(t.name, t.stage, t.applies_to, t.tag_id);
      writeItems(r.lastInsertRowid, t.items);
      syncAllVideos(); // add it to existing matching videos
      return Number(r.lastInsertRowid);
    });
    return [201, getTemplate(id)];
  });

  // Edits flow to videos that already use the template: new items are added and
  // a changed stage moves the template's items. Items removed from the template stay on
  // videos (they may already be ticked), and can be deleted there.
  route('PUT', '/api/checklist-templates/:id', async (req, { id }) => {
    const old = getTemplate(Number(id));
    const t = validateTemplate(await readJson(req));
    transaction(() => {
      db.prepare('UPDATE checklist_templates SET name = ?, stage = ?, applies_to = ?, tag_id = ? WHERE id = ?').run(t.name, t.stage, t.applies_to, t.tag_id, old.id);
      writeItems(old.id, t.items);
      if (t.stage !== old.stage) db.prepare('UPDATE video_checklist_items SET stage = ? WHERE template_id = ?').run(t.stage, old.id);
      const videos = db.prepare('SELECT video_id FROM video_checklist_templates WHERE template_id = ?').all(old.id).map((r) => r.video_id);
      const has = db.prepare('SELECT 1 FROM video_checklist_items WHERE video_id = ? AND template_id = ? AND text = ?');
      const add = db.prepare('INSERT INTO video_checklist_items (video_id, template_id, stage, text, position) VALUES (?, ?, ?, ?, ?)');
      for (const v of videos) t.items.forEach((text, i) => { if (!has.get(v, old.id, text)) add.run(v, old.id, t.stage, text, i); });
      syncAllVideos(); // matching rules may have changed
    });
    return getTemplate(old.id);
  });

  route('DELETE', '/api/checklist-templates/:id', (_r, { id }) => {
    const r = db.prepare('DELETE FROM checklist_templates WHERE id = ?').run(Number(id));
    if (!r.changes) throw new HttpError(404, 'Checklist template not found');
    return { ok: true }; // items already on videos are kept (template_id set to NULL)
  });
}
