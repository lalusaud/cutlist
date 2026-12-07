// Sending email: verification links and password resets.
// With RESEND_API_KEY set, mail goes out through Resend (https://resend.com). Without it, it is
// written to data/outbox.log and the server log, so sign-up works on a development machine.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataRoot } from './db.js';

const FROM = process.env.MAIL_FROM || 'Cutlist <no-reply@cutlist.local>';
export const outbox = []; // the last messages "sent" without a provider (read by the tests)

export async function sendMail({ to, subject, text }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    outbox.push({ to, subject, text, at: Date.now() });
    if (outbox.length > 50) outbox.shift();
    const entry = `--- ${new Date().toISOString()}\nTo: ${to}\nSubject: ${subject}\n\n${text}\n\n`;
    try { appendFileSync(join(dataRoot, 'outbox.log'), entry); } catch {}
    console.log(`[mail] (no RESEND_API_KEY, written to data/outbox.log) ${subject} → ${to}`);
    return { logged: true };
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM, to: [to], subject, text }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.error(`[mail] Resend refused (${res.status}): ${body.slice(0, 300)}`);
    throw Object.assign(new Error('The email could not be sent. Try again in a minute.'), { status: 502 });
  }
  return { sent: true };
}
