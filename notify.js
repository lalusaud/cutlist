// Desktop reminders: while the app runs, it checks every few minutes for anything due and
// shows one macOS notification for whatever is new today. Each item is announced once a day
// until it is done, from the reminder hour set in Settings.
import { execFile } from 'node:child_process';
import { platform } from 'node:os';
import { takeReminders, reminderText } from './promotion.js';

const EVERY_MS = 5 * 60 * 1000;
// AppleScript string literal: backslashes and quotes escaped, newlines flattened.
const as = (s) => `"${String(s).replace(/[\\"]/g, '\\$&').replace(/\s+/g, ' ').slice(0, 240)}"`;

export function showNotification(title, body) {
  if (platform() !== 'darwin') { console.log(`[reminder] ${title}: ${body}`); return Promise.resolve(false); }
  const script = `display notification ${as(body)} with title "Cutlist" subtitle ${as(title)} sound name "Glass"`;
  return new Promise((resolve) => execFile('osascript', ['-e', script], (err) => resolve(!err)));
}

export function checkReminders() {
  try {
    const items = takeReminders();
    if (!items.length) return [];
    const { title, body } = reminderText(items);
    showNotification(title, body);
    console.log(`[reminder] ${title}`);
    return items;
  } catch (e) {
    console.error('[reminder] check failed:', e.message);
    return [];
  }
}

export function startReminders() {
  setTimeout(checkReminders, 5000);
  setInterval(checkReminders, EVERY_MS).unref();
}
