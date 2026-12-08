// The hosted sign-in page: sign in, create an account, forgotten password, and the links
// sent by email (#verify=… and #reset=…). Tokens travel in the fragment, which browsers never
// send to a server or put in a Referer.
const $ = (s) => document.querySelector(s);
const form = $('#auth-form');
const errBox = $('#auth-error');
const note = $('#auth-note');

const MODES = {
  signin: { title: 'Sign in', button: 'Sign in', fields: ['email', 'password'], pw: 'current-password' },
  signup: { title: 'Create your account', button: 'Create account', fields: ['name', 'email', 'password'], pw: 'new-password' },
  forgot: { title: 'Reset your password', button: 'Email me a link', fields: ['email'] },
  reset: { title: 'Choose a new password', button: 'Save password', fields: ['password'], pw: 'new-password' },
};
let mode = 'signin';
let resetToken = '';

const say = (text, kind = 'ok') => { note.textContent = text; note.className = `auth-note ${kind}`; note.hidden = !text; };
const fail = (text) => { errBox.textContent = text; errBox.hidden = !text; };

function setMode(m) {
  mode = m;
  const c = MODES[m];
  $('#auth-title').textContent = c.title;
  $('#auth-submit').textContent = c.button;
  document.querySelectorAll('[data-field]').forEach((el) => { el.hidden = !c.fields.includes(el.dataset.field); });
  const pw = form.password;
  if (c.pw) pw.autocomplete = c.pw;
  $('[data-field="password"]').firstChild.textContent = m === 'reset' ? 'New password ' : 'Password ';
  pw.placeholder = m === 'signup' || m === 'reset' ? 'At least 10 characters' : '';
  document.querySelectorAll('[data-when]').forEach((el) => { el.hidden = !el.dataset.when.split(' ').includes(m); });
  $('[data-go="forgot"]').hidden = m !== 'signin';
  const google = m === 'signin' || m === 'signup';
  $('#google-btn').hidden = !(google && window.GOOGLE);
  $('#or').hidden = !(google && window.GOOGLE);
  fail('');
  (form.querySelector(`[data-field="${c.fields[0]}"] input`))?.focus();
}

// Where to go once signed in: the page that sent them here, if it is a page on this site.
const NEXT = (() => {
  try {
    const u = new URL(new URLSearchParams(location.search).get('next') || '/', location.origin);
    return u.origin === location.origin && u.pathname !== '/login.html' ? u.pathname + u.search + u.hash : '/';
  } catch { return '/'; }
})();

async function post(path, body) {
  const res = await fetch(`/api/auth/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Something went wrong (${res.status})`);
  return data;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  fail('');
  const btn = $('#auth-submit');
  const v = Object.fromEntries(new FormData(form));
  if (MODES[mode].fields.includes('email') && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email.trim())) return fail('Enter a valid email address');
  if ((mode === 'signup' || mode === 'reset') && v.password.length < 10) return fail('Use at least 10 characters for the password');
  btn.disabled = true;
  try {
    if (mode === 'signin') { await post('login', { email: v.email, password: v.password }); location.href = NEXT; }
    else if (mode === 'signup') { await post('signup', { name: v.name, email: v.email, password: v.password }); location.href = '/dashboard'; }
    else if (mode === 'forgot') {
      await post('forgot', { email: v.email });
      say(`If there's an account for ${v.email.trim()}, a reset link is on its way. It works for one hour.`);
      btn.disabled = false;
    } else if (mode === 'reset') { await post('reset', { token: resetToken, password: v.password }); location.href = '/'; }
  } catch (err) {
    fail(err.message);
    btn.disabled = false;
  }
});

document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', (e) => {
  e.preventDefault();
  say('');
  history.replaceState(null, '', '/login.html' + location.search);
  setMode(b.dataset.go);
}));

// What the link in the address bar asks for. The token is cleared from the address bar at once.
async function start() {
  const [cfg, signedIn] = await Promise.all([
    fetch('/api/auth/config').then((r) => r.json()).catch(() => ({})),
    fetch('/api/auth/me').then((r) => r.ok).catch(() => false),
  ]);
  window.GOOGLE = !!cfg.google;
  const h = new URLSearchParams(location.hash.slice(1));
  if (location.hash) history.replaceState(null, '', '/login.html' + location.search);
  if (h.get('reset')) { resetToken = h.get('reset'); setMode('reset'); return; }
  if (h.get('verify')) {
    try {
      await post('verify', { token: h.get('verify') });
      if (signedIn) { location.href = '/dashboard'; return; }
      say('Your email is confirmed. Sign in to carry on.');
    } catch (err) { say(err.message, 'err'); }
  } else if (signedIn) { location.href = NEXT; return; }
  setMode(h.has('signup') ? 'signup' : 'signin');
  if (h.get('error')) say(h.get('error'), 'err');
  if (h.has('deleted')) say('Your account and its data are deleted.');
}
start();
