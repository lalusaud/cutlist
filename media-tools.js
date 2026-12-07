// Looking at media for the assistant: frames from a video (via ffmpeg) and still images,
// saved as small JPEGs under data/ai/frames so a chat can show them to the model again.
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, realpathSync, readdirSync } from 'node:fs';
import { join, extname, basename, isAbsolute, sep, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { dataDir, mediaDir, HOSTED } from './db.js';

// The current workspace's folders (see db.js).
const sub = (...p) => { const d = join(dataDir(), 'ai', ...p); mkdirSync(d, { recursive: true }); return d; };
export const framesDir = () => sub('frames');
export const uploadsDir = () => sub('uploads');

const FFMPEG_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
const tool = (name) => FFMPEG_DIRS.map((d) => join(d, name)).find((p) => { try { return statSync(p).isFile(); } catch { return false; } }) || name;
const run = (cmd, args) => new Promise((resolve, reject) =>
  execFile(tool(cmd), args, { maxBuffer: 20 * 1024 * 1024, timeout: 180000 }, (err, stdout, stderr) =>
    err ? reject(new Error(String(stderr || err.message).trim().split('\n').slice(-3).join(' '))) : resolve(stdout)));

const bad = (m) => { const e = new Error(m); e.status = 400; return e; };
export const VIDEO_EXTS = ['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi'];
export const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
export const TEXT_EXTS = ['.md', '.txt', '.srt', '.vtt', '.json', '.csv', '.html', '.yaml', '.yml'];

// Where the assistant may read files: the projects folder, its own uploads, and style previews.
// Hosted, the server's disk is not the creator's: only their uploads and style previews.
export const DEFAULT_FILES_ROOT = join(homedir(), 'YT Projects');
export const filesRootFor = (setting) => (HOSTED ? uploadsDir() : setting || DEFAULT_FILES_ROOT);
export function allowedRoots(filesRoot) {
  const roots = HOSTED ? [uploadsDir(), mediaDir()] : [filesRoot || DEFAULT_FILES_ROOT, uploadsDir(), mediaDir()];
  return roots.map((r) => { try { return realpathSync(r); } catch { return null; } }).filter(Boolean);
}

/** Resolve a path the model gave and refuse anything outside the allowed folders. */
export function safePath(p, filesRoot) {
  let s = String(p ?? '').trim();
  if (!HOSTED && (s === '~' || s.startsWith('~/'))) s = join(homedir(), s.slice(1));
  if (!isAbsolute(s)) s = join(filesRootFor(filesRoot), s);
  const roots = allowedRoots(filesRoot);
  const inside = (f) => roots.some((r) => f === r || f.startsWith(r + sep));
  // Hosted: one answer for "missing" and "not yours", so nothing about the server's disk shows.
  if (HOSTED) {
    const nope = () => bad('Only files attached in this workspace can be read');
    if (!inside(resolve(s))) throw nope();
    let real;
    try { real = realpathSync(s); } catch { throw nope(); }
    if (!inside(real)) throw nope();
    return real;
  }
  let real;
  try { real = realpathSync(s); } catch { throw bad(`Not found: ${s}`); }
  if (!inside(real)) throw bad(`Outside the folders the assistant may read (${roots.join(', ')})`);
  return real;
}

export function listDir(p, filesRoot) {
  const dir = safePath(p || filesRootFor(filesRoot), filesRoot);
  if (!statSync(dir).isDirectory()) throw bad('That is a file, not a folder');
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.'))
    .slice(0, 300)
    .map((e) => {
      const full = join(dir, e.name);
      let size = null;
      try { if (e.isFile()) size = statSync(full).size; } catch {}
      return { name: e.name, path: full, type: e.isDirectory() ? 'folder' : 'file', size };
    });
}

export function readText(p, filesRoot, maxChars = 60000) {
  const file = safePath(p, filesRoot);
  if (!TEXT_EXTS.includes(extname(file).toLowerCase())) throw bad(`Only text files can be read (${TEXT_EXTS.join(' ')})`);
  const text = readFileSync(file, 'utf8');
  return { path: file, chars: text.length, truncated: text.length > maxChars, text: text.slice(0, maxChars) };
}

export async function probe(file) {
  const out = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const j = JSON.parse(out);
  const v = j.streams?.find((s) => s.codec_type === 'video');
  const [n, d] = String(v?.avg_frame_rate || '0/1').split('/').map(Number);
  return {
    duration_s: Number(Number(j.format?.duration || 0).toFixed(2)),
    width: v?.width ?? null, height: v?.height ?? null,
    fps: d ? Number((n / d).toFixed(2)) : null,
    has_audio: !!j.streams?.some((s) => s.codec_type === 'audio'),
    size_mb: Number((Number(j.format?.size || 0) / 1048576).toFixed(1)),
  };
}

/**
 * Evenly spaced frames between start and end (seconds), each a JPEG about 640 px wide.
 * Returns the frame files and the time each one was taken.
 */
export async function extractFrames(p, filesRoot, { count = 6, start = 0, end = null } = {}) {
  const file = safePath(p, filesRoot);
  if (!VIDEO_EXTS.includes(extname(file).toLowerCase())) throw bad(`Not a video file (${VIDEO_EXTS.join(' ')})`);
  const info = await probe(file);
  const n = Math.max(1, Math.min(12, Math.round(count) || 6));
  const from = Math.max(0, Number(start) || 0);
  const to = Math.min(info.duration_s || 0, end == null ? info.duration_s : Number(end));
  if (!(to > from)) throw bad(`Nothing between ${from}s and ${to}s (the video is ${info.duration_s}s long)`);
  const tag = randomBytes(4).toString('hex');
  const frames = [];
  for (let i = 0; i < n; i++) {
    const t = Number((from + ((to - from) * (i + 0.5)) / n).toFixed(2));
    const out = join(framesDir(), `${tag}-${i}.jpg`);
    await run('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', '-y', out]);
    frames.push({ t, path: out });
  }
  return { file, name: basename(file), info, frames };
}

/** A still image, scaled down to a JPEG the model can read. */
export async function prepareImage(p, filesRoot) {
  const file = safePath(p, filesRoot);
  if (!IMAGE_EXTS.includes(extname(file).toLowerCase())) throw bad(`Not an image (${IMAGE_EXTS.join(' ')})`);
  const out = join(framesDir(), `${randomBytes(4).toString('hex')}-img.jpg`);
  await run('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', "scale='min(1024,iw)':-2", '-q:v', '4', '-y', out]);
  return { file, path: out };
}

// A frame file as a data URL, but only if it is one of ours.
export function frameDataUrl(path) {
  const real = realpathSync(path);
  if (!real.startsWith(realpathSync(framesDir()) + sep)) throw new Error('Not a frame file');
  return `data:image/jpeg;base64,${readFileSync(real).toString('base64')}`;
}
