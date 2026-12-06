// Content strategies: why a video is made and who it's for.
// A video picks a main strategy and an optional second one. Their questions scope the
// video before it leaves Idea, and their steps are added to its checklist.
import { db, STATUSES } from './db.js';

// measure is here too: the Results card hints what a video's strategy said to look for.
const strategyRow = db.prepare('SELECT id, name, goal, measure FROM strategies WHERE id = ?');
const questionsOf = db.prepare('SELECT id, text FROM strategy_questions WHERE strategy_id = ? ORDER BY position, id');
const itemsOf = db.prepare('SELECT stage, text, position FROM strategy_items WHERE strategy_id = ? ORDER BY position, id');
const answersOf = db.prepare('SELECT question_id, answer FROM video_strategy_answers WHERE video_id = ?');

const chosenIds = (video) => [...new Set([video?.strategy_id, video?.strategy2_id].filter(Boolean))];

// The video's strategies with their questions and this video's answers.
export function scopeFor(video) {
  const answers = new Map(answersOf.all(video.id).map((r) => [r.question_id, r.answer]));
  return chosenIds(video).map((sid) => {
    const s = strategyRow.get(sid);
    return s && { ...s, main: sid === video.strategy_id, questions: questionsOf.all(sid).map((q) => ({ ...q, answer: answers.get(q.id) ?? '' })) };
  }).filter(Boolean);
}

// What still has to happen before the video can leave Idea, as short to-dos.
export function scopeMissing(video) {
  if (!video?.strategy_id) return ['Pick a strategy'];
  const open = scopeFor(video).flatMap((s) => s.questions).filter((q) => !q.answer.trim()).length;
  return open ? [`Answer ${open} strategy question${open === 1 ? '' : 's'}`] : [];
}

// Extra fields for hydrate().
export function strategyFields(video) {
  const get = (id) => (id ? strategyRow.get(id) ?? null : null);
  return { strategy: get(video.strategy_id), strategy2: get(video.strategy2_id), scope_missing: scopeMissing(video) };
}

// strategy_id / strategy2_id from a request body; undefined when neither is sent (keep as is).
export function parseStrategies(body) {
  if (!('strategy_id' in body) && !('strategy2_id' in body)) return undefined;
  const pick = (v) => {
    const id = Number(v) || null;
    if (id && !strategyRow.get(id)) {
      const err = new Error('That strategy no longer exists');
      err.status = 400;
      throw err;
    }
    return id;
  };
  let strategy_id = pick(body.strategy_id);
  let strategy2_id = pick(body.strategy2_id);
  if (!strategy_id) [strategy_id, strategy2_id] = [strategy2_id, null]; // a lone second becomes the main
  if (strategy2_id === strategy_id) strategy2_id = null;
  return { strategy_id, strategy2_id };
}

export function setStrategies(videoId, s) {
  if (!s) return;
  db.prepare('UPDATE videos SET strategy_id = ?, strategy2_id = ? WHERE id = ?').run(s.strategy_id, s.strategy2_id, videoId);
}

// Bring a video's strategy steps in line with its strategies: add missing steps, move
// changed stages, and drop unticked steps that no longer apply. Ticked steps are kept.
export function syncStrategyItems(videoId) {
  const video = db.prepare('SELECT strategy_id, strategy2_id FROM videos WHERE id = ?').get(videoId);
  if (!video) return;
  const chosen = chosenIds(video);
  const rows = db.prepare('SELECT id, strategy_id, stage, text, done FROM video_checklist_items WHERE video_id = ? AND strategy_id IS NOT NULL').all(videoId);
  const add = db.prepare('INSERT INTO video_checklist_items (video_id, strategy_id, stage, text, position) VALUES (?, ?, ?, ?, ?)');
  const move = db.prepare('UPDATE video_checklist_items SET stage = ? WHERE id = ?');
  const drop = db.prepare('DELETE FROM video_checklist_items WHERE id = ?');
  for (const sid of chosen) {
    const items = itemsOf.all(sid);
    for (const it of items) {
      const row = rows.find((r) => r.strategy_id === sid && r.text === it.text);
      if (!row) add.run(videoId, sid, it.stage, it.text, 500 + it.position);
      else if (row.stage !== it.stage) move.run(it.stage, row.id);
    }
    for (const r of rows) if (r.strategy_id === sid && !r.done && !items.some((i) => i.text === r.text)) drop.run(r.id);
  }
  for (const r of rows) if (!chosen.includes(r.strategy_id) && !r.done) drop.run(r.id);
}

// ---------- routes ----------

export function registerStrategyRoutes({ route, HttpError, readJson, transaction, getVideo, syncChecklist }) {
  const getStrategy = (id) => {
    const s = db.prepare('SELECT * FROM strategies WHERE id = ?').get(id);
    if (!s) throw new HttpError(404, 'Strategy not found');
    s.questions = questionsOf.all(id);
    s.items = itemsOf.all(id).map(({ stage, text }) => ({ stage, text }));
    s.video_count = db.prepare('SELECT COUNT(*) AS n FROM videos WHERE strategy_id = ? OR strategy2_id = ?').get(id, id).n;
    return s;
  };

  const validate = (body) => {
    const str = (v, max) => String(v ?? '').trim().slice(0, max);
    const name = str(body.name, 60);
    if (!name) throw new HttpError(400, 'Strategy name is required');
    const questions = (Array.isArray(body.questions) ? body.questions : []).map((q) => str(q, 300)).filter(Boolean).slice(0, 8);
    const items = (Array.isArray(body.items) ? body.items : [])
      .map((i) => ({ stage: STATUSES.includes(i?.stage) ? i.stage : null, text: str(i?.text, 300) }))
      .filter((i) => i.stage && i.text);
    return { name, goal: str(body.goal, 60), summary: str(body.summary, 600), measure: str(body.measure, 200), questions, items };
  };

  // Keep question ids (and so the videos' answers) when a question is unchanged or
  // reworded in the same place; answers to removed questions go with them.
  const writeQuestions = (sid, questions) => {
    const old = questionsOf.all(sid);
    const kept = new Set();
    const keep = questions.map((text, i) => {
      const match = old.find((q) => q.text === text && !kept.has(q.id)) ?? (old[i] && !kept.has(old[i].id) && !questions.includes(old[i].text) ? old[i] : null);
      if (match) kept.add(match.id);
      return match;
    });
    for (const q of old) if (!kept.has(q.id)) db.prepare('DELETE FROM strategy_questions WHERE id = ?').run(q.id);
    questions.forEach((text, i) => {
      if (keep[i]) db.prepare('UPDATE strategy_questions SET text = ?, position = ? WHERE id = ?').run(text, i, keep[i].id);
      else db.prepare('INSERT INTO strategy_questions (strategy_id, text, position) VALUES (?, ?, ?)').run(sid, text, i);
    });
  };

  const writeItems = (sid, items) => {
    db.prepare('DELETE FROM strategy_items WHERE strategy_id = ?').run(sid);
    const add = db.prepare('INSERT INTO strategy_items (strategy_id, stage, text, position) VALUES (?, ?, ?, ?)');
    items.forEach((it, i) => add.run(sid, it.stage, it.text, i));
  };

  const syncUsers = (sid) => {
    for (const { id } of db.prepare('SELECT id FROM videos WHERE strategy_id = ? OR strategy2_id = ?').all(sid, sid)) syncStrategyItems(id);
  };

  const unique = (fn) => {
    try { return fn(); } catch (e) {
      if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'A strategy with that name already exists');
      throw e;
    }
  };

  route('GET', '/api/strategies', () =>
    db.prepare('SELECT id FROM strategies ORDER BY position, name').all().map((r) => getStrategy(r.id)));

  route('POST', '/api/strategies', async (req) => {
    const s = validate(await readJson(req));
    const id = transaction(() => {
      const pos = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM strategies').get().p;
      const r = unique(() => db.prepare('INSERT INTO strategies (name, goal, summary, measure, position) VALUES (?, ?, ?, ?, ?)')
        .run(s.name, s.goal, s.summary, s.measure, pos));
      writeQuestions(r.lastInsertRowid, s.questions);
      writeItems(r.lastInsertRowid, s.items);
      return Number(r.lastInsertRowid);
    });
    return [201, getStrategy(id)];
  });

  // Edits flow to the videos that use the strategy: new steps are added, changed stages
  // move, and unticked steps that were removed go away.
  route('PUT', '/api/strategies/:id', async (req, { id }) => {
    const old = getStrategy(Number(id));
    const s = validate(await readJson(req));
    transaction(() => {
      unique(() => db.prepare(`UPDATE strategies SET name = ?, goal = ?, summary = ?, measure = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(s.name, s.goal, s.summary, s.measure, old.id));
      writeQuestions(old.id, s.questions);
      writeItems(old.id, s.items);
      syncUsers(old.id);
    });
    return getStrategy(old.id);
  });

  route('DELETE', '/api/strategies/:id', (_r, { id }) => {
    const sid = Number(id);
    getStrategy(sid);
    transaction(() => {
      db.prepare('DELETE FROM video_checklist_items WHERE strategy_id = ? AND done = 0').run(sid); // ticked steps stay
      db.prepare('UPDATE videos SET strategy_id = strategy2_id, strategy2_id = NULL WHERE strategy_id = ?').run(sid);
      db.prepare('UPDATE videos SET strategy2_id = NULL WHERE strategy2_id = ?').run(sid);
      db.prepare('DELETE FROM strategies WHERE id = ?').run(sid);
    });
    return { ok: true };
  });

  // A video's strategies and its answers to their questions, saved together.
  route('PUT', '/api/videos/:id/scope', async (req, { id }) => {
    const video = getVideo(Number(id));
    const body = await readJson(req);
    transaction(() => {
      setStrategies(video.id, parseStrategies(body));
      const answers = body.answers && typeof body.answers === 'object' ? body.answers : {};
      const save = db.prepare(`INSERT INTO video_strategy_answers (video_id, question_id, answer) VALUES (?, ?, ?)
        ON CONFLICT(video_id, question_id) DO UPDATE SET answer = excluded.answer`);
      for (const [qid, answer] of Object.entries(answers)) {
        if (db.prepare('SELECT 1 FROM strategy_questions WHERE id = ?').get(Number(qid))) save.run(video.id, Number(qid), String(answer ?? '').slice(0, 3000));
      }
      syncChecklist(video.id);
      db.prepare(`UPDATE videos SET updated_at = datetime('now') WHERE id = ?`).run(video.id);
    });
    return getVideo(video.id);
  });
}
