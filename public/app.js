import { icon, hydrateIcons } from './icons.js';

// Cutlist — single-page front end (no build step).

const $ = (sel, root = document) => root.querySelector(sel);
const view = $('#view');

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  // Hosted: the session ended (signed out elsewhere, or expired).
  if (res.status === 401 && ME?.mode === 'hosted') { location.href = `/login.html?next=${encodeURIComponent(location.pathname + location.search)}`; return new Promise(() => {}); }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Who is signed in. Locally this is just { mode: 'local' }; hosted it names the person and workspace.
let ME = null;
ME = await api('/auth/me').catch(() => ({ mode: 'local' }));
const HOSTED_UI = ME.mode === 'hosted';
document.body.classList.toggle('hosted', HOSTED_UI);
// Admins manage what everyone shares (styles, tags, strategies, AI, people). Locally, you are.
const IS_ADMIN = !HOSTED_UI || !!ME.user?.is_admin;

let toastTimer;
function toast(msg, kind = 'ok') {
  const el = $('#toast');
  el.innerHTML = `${icon(kind === 'err' ? 'alert' : 'check')}<span></span>`;
  el.querySelector('span').textContent = msg;
  el.className = `show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = ''), 2800);
}

const timeAgo = (iso) => {
  const s = (Date.now() - new Date(iso.replace(' ', 'T') + 'Z')) / 1000;
  if (s < 60) return 'just now';
  const units = [[60, 'minute'], [3600, 'hour'], [86400, 'day'], [604800, 'week'], [2629800, 'month'], [31557600, 'year']];
  let [div, name] = units[0];
  for (const u of units) if (s >= u[0]) [div, name] = u;
  const n = Math.floor(s / div);
  return `${n} ${name}${n > 1 ? 's' : ''} ago`;
};

const STATUS_CLASS = { Idea: 's-idea', Scripting: 's-script', Filming: 's-film', Editing: 's-edit', Published: 's-pub' };
const statusPill = (s) => `<span class="status ${STATUS_CLASS[s] || ''}">${esc(s)}</span>`;
const tagChip = (t) => `<span class="chip" style="--c:${esc(t.color)}">${esc(t.name)}</span>`;
const styleChip = (s) =>
  `<button type="button" class="chip style-chip" data-preview-style="${s.id}" title="Preview style">
     ${icon('play')}${esc(s.name)}${s.format === 'short' ? ' <small>Short</small>' : ''}</button>`;

function swatches(theme) {
  const colors = theme && typeof theme.colors === 'object' && theme.colors ? Object.values(theme.colors) : [];
  const hex = colors.filter((c) => typeof c === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(c)).slice(0, 6);
  return hex.length ? `<span class="swatches">${hex.map((c) => `<i style="background:${c}"></i>`).join('')}</span>` : '';
}

function videoPlayer(url, { autoplay = false, controls = true } = {}) {
  if (!url) return `<div class="no-preview"><svg viewBox="0 0 24 24"><path d="M4 6h11a1 1 0 0 1 1 1v2.5l4-2.5v10l-4-2.5V17a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z"/></svg>No preview video</div>`;
  return `<video src="${esc(url)}" ${controls ? 'controls' : ''} ${autoplay ? 'autoplay' : ''} muted loop playsinline preload="metadata"></video>`;
}

// ---------- shared data ----------

let STATUSES = [];
let TAGS = [];
let STYLES = [];
let TEMPLATES = [];
let STRATEGIES = [];
let SETTINGS = {};
async function loadLookups() {
  [STATUSES, TAGS, STYLES, SETTINGS, STRATEGIES, PROMO] = await Promise.all([api('/statuses'), api('/tags'), api('/styles'), api('/settings'), api('/strategies'), api('/promo-settings')]);
  refreshDueBadge();
}

// ---------- router ----------

const routes = {
  dashboard: renderDashboard,
  videos: renderVideos,
  video: renderVideoDetail,
  settings: renderSettings,
  admin: renderAdmin,
  calendar: renderCalendar,
  analytics: renderAnalytics,
  growth: renderGrowth,
  assistant: renderAssistant,
};

let lastPath = null;

// A video's address uses its title slug; old ids still work.
const videoHref = (v) => `/videos/${v.slug || v.id}`;
async function router() {
  const [, first, id] = location.pathname.split('/');
  const page = first || 'dashboard';
  const key = page === 'videos' && id ? 'video' : page;
  const render = routes[key] || renderDashboard;
  document.querySelectorAll('[data-nav]').forEach((a) =>
    a.classList.toggle('active', a.dataset.nav === (key === 'video' ? 'videos' : page)));
  const path = location.pathname;
  const newPage = path !== lastPath;
  lastPath = path;
  try {
    await flushSaves(); // an autosave still waiting lands before the page is drawn again
    await loadLookups();
    await render(id);
    const target = location.hash.length > 1 && document.getElementById(location.hash.slice(1));
    // A #section in the address scrolls to it once, then leaves the address.
    if (target) { target.scrollIntoView({ block: 'start' }); history.replaceState(null, '', location.pathname + location.search); }
    else if (newPage) {
      view.scrollTop = 0;
      view.classList.remove('enter');
      void view.offsetWidth; // restart the animation
      view.classList.add('enter');
    }
  } catch (e) {
    view.innerHTML = `<div class="empty"><h2>Something went wrong</h2><p>${esc(e.message)}</p></div>`;
  }
}
// Pages have plain addresses (/videos/my-video). navigate() changes the address without
// reloading; Back and Forward, and old #/ links, come through popstate and hashchange.
function navigate(to, { replace = false } = {}) {
  const same = to === location.pathname + location.search;
  history[replace || same ? 'replaceState' : 'pushState'](null, '', to);
  window.dispatchEvent(new Event('routechange'));
}
// Old addresses (#/videos/…) from bookmarks, emails and saved chats become plain ones.
function fromHashAddress() {
  if (!location.hash.startsWith('#/')) return false;
  history.replaceState(null, '', location.hash.slice(1));
  return true;
}
fromHashAddress();
window.addEventListener('popstate', () => window.dispatchEvent(new Event('routechange')));
window.addEventListener('hashchange', () => { if (fromHashAddress()) window.dispatchEvent(new Event('routechange')); });
window.addEventListener('routechange', router);
hydrateIcons();

// ---------- dashboard ----------

async function renderDashboard() {
  const [d, due] = await Promise.all([api('/dashboard'), api('/due')]);
  const inProgress = ['Scripting', 'Filming', 'Editing'].reduce((n, s) => n + (d.byStatus[s] || 0), 0);
  const waiting = d.needResults.videos;
  const late = due.items.filter((i) => i.overdue).length;
  const hour = new Date().getHours();
  const hello = hour < 5 ? 'Working late' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const groups = dueGroups(due.items);

  view.innerHTML = `
    <header class="page-head">
      <div><h1>${hello}</h1><p class="sub"><span>${[
        due.items.length ? `${late ? `<strong class="late">${late} late</strong> · ` : ''}${due.items.length} thing${due.items.length === 1 ? '' : 's'} due` : 'Nothing due today',
        inProgress ? `${inProgress} in progress` : '',
        `${d.total} video${d.total === 1 ? '' : 's'} in all`,
      ].filter(Boolean).join(' · ')}</span></p></div>
      <button class="btn primary" data-new-video>${icon('plus')}New video</button>
    </header>

    <nav class="dash-pipe" aria-label="Pipeline">${STATUSES.map((st, i) => `
      ${i ? `<span class="dash-pipe-arrow" aria-hidden="true">${icon('chevron')}</span>` : ''}
      <a class="stage ${STATUS_CLASS[st]}" href="/videos?status=${encodeURIComponent(st)}"><strong>${d.byStatus[st] || 0}</strong><span>${esc(st)}</span></a>`).join('')}
    </nav>

    <div class="cal-layout dash-layout">
      <div class="cal-main">
        ${dashUpNext(d.upNext)}
        ${groups.length ? `<section class="card flush gr-todo dash-due">
          <div class="vd-card-head"><h2>${icon('bell')}Due now <span class="count">${due.items.length}</span></h2><a class="link" href="/growth">Growth ${icon('arrowRight')}</a></div>
          ${groups.slice(0, 3).map(dueGroup).join('')}
          ${groups.length > 3 ? `<a class="dash-more" href="/growth">+${groups.slice(3).reduce((n, g) => n + g.items.length, 0)} more for ${groups.length - 3} other video${groups.length - 3 === 1 ? '' : 's'} on Growth</a>` : ''}
        </section>` : ''}
        <section class="card flush">
          <div class="vd-card-head"><h2>${icon('clock')}Recently updated</h2><a class="link" href="/videos">All videos ${icon('arrowRight')}</a></div>
          ${d.recent.length ? `<ul class="vrows">${d.recent.map(videoRow).join('')}</ul>`
            : `<div class="empty small">${icon('sparkles', 'empty-ic')}<p>No videos yet.</p><button class="btn primary" data-new-video>${icon('plus')}Create your first video</button></div>`}
        </section>
      </div>
      <aside class="cal-side dash-side">
        ${dashSchedule(d.schedule)}
        ${dashAttention(d, waiting)}
      </aside>
    </div>`;
}

// Unpublished videos and the next thing each one needs.
function dashUpNext(list) {
  if (!list.length) return '';
  return `<section class="card flush">
    <div class="vd-card-head"><h2>${icon('zap')}Up next</h2><a class="link" href="/videos">Videos ${icon('arrowRight')}</a></div>
    <ul class="dash-next">${list.slice(0, 6).map((u) => `<li><a href="${videoHref(u)}">
      ${statusPill(u.status)}
      <span class="dash-next-main"><span class="un-title">${esc(u.title)}</span>
        <span class="un-todo ${u.brief_complete ? '' : 'warn'}">${icon(u.brief_complete ? 'checklist' : 'brief')}${esc(u.todo)}${u.open > 1 ? ` <span class="muted">+${u.open - 1} more</span>` : ''}</span></span>
      ${icon('chevron', 'dash-chev')}</a></li>`).join('')}</ul>
  </section>`;
}

// The next 14 days against the posting goal, and what goes out.
function dashSchedule(sc) {
  const { planned, target, upcoming, overdue } = sc;
  const meter = (label, have, want) => `<div class="meter">
    <div class="meter-top"><span>${label}</span><strong>${have}<span class="muted">/${want}</span></strong></div>
    <div class="bar"><i style="width:${want ? Math.min(100, (have / want) * 100) : 0}%;background:${have >= want ? '#10b981' : '#f59e0b'}"></i></div></div>`;
  const short = Math.max(0, target.long - planned.long) + Math.max(0, target.shorts - planned.shorts);
  const list = [...overdue, ...upcoming].slice(0, 5);
  return `<section class="card flush">
    <div class="vd-card-head"><h2>${icon('calendar')}Next 14 days</h2><a class="link" href="/calendar">Calendar</a></div>
    <div class="cal-meters">
      ${meter('Videos', planned.long, target.long)}
      ${meter('Shorts', planned.shorts, target.shorts)}
      <p class="${short || overdue.length || !upcoming.length ? 'warn-line' : 'ok-line'}">${
        !upcoming.length ? 'Nothing is scheduled yet.'
        : overdue.length ? `${overdue.length} past the publish date.`
        : short ? `${short} more to plan to hit the goal.` : 'On track for the next two weeks.'}</p>
    </div>
    ${list.length ? `<ul class="cal-soon">${list.map((v) => `<li><a href="${videoHref(v)}">
      <span class="${v.overdue ? 'late' : daysFromToday(v.publish_date) <= 1 ? 'soon' : ''}">${esc(v.overdue ? `${-daysFromToday(v.publish_date)}d late` : calWhen(v.publish_date))}</span>
      <span class="t" title="${esc(v.title)}">${shortBadge(v)}${esc(v.title)}</span></a></li>`).join('')}</ul>` : ''}
    ${sc.unscheduled ? `<p class="muted small dash-foot">${sc.unscheduled} unpublished video${sc.unscheduled === 1 ? ' has' : 's have'} no date.</p>` : ''}
  </section>`;
}

// Housekeeping in one list: Shorts to cut, numbers to log, briefs to write.
function dashAttention(d, waiting) {
  const rows = [
    ...d.needShorts.videos.map((v) => ({ v, ic: 'scissors', text: `Cut ${d.needShorts.target - v.shorts_count} more Short${d.needShorts.target - v.shorts_count === 1 ? '' : 's'}` })),
    ...waiting.map((v) => ({ v, ic: 'chart', text: 'Log its numbers' })),
  ];
  if (!rows.length && !d.needsBrief) return `<section class="card flush"><p class="cal-empty ok-line">${icon('checkCircle')} Nothing else needs attention.</p></section>`;
  return `<section class="card flush">
    <div class="vd-card-head"><h2>${icon('alert')}Needs attention <span class="count">${rows.length + (d.needsBrief ? 1 : 0)}</span></h2></div>
    <ul class="dash-attn">
      ${rows.slice(0, 6).map(({ v, ic, text }) => `<li><a href="${videoHref(v)}">${icon(ic)}
        <span class="an-rank-main"><span class="t" title="${esc(v.title)}">${shortBadge(v)}${esc(v.title)}</span><span class="muted small">${esc(text)}</span></span></a></li>`).join('')}
      ${d.needsBrief ? `<li><a href="/videos">${icon('brief')}<span class="an-rank-main"><span class="t">${d.needsBrief} video${d.needsBrief === 1 ? '' : 's'} without a full brief</span><span class="muted small">Open Videos to fill them in</span></span></a></li>` : ''}
    </ul>
    ${rows.length > 6 ? `<p class="muted small dash-foot">+${rows.length - 6} more</p>` : ''}
  </section>`;
}

// ---------- videos list ----------

// The line under a page's title: a few live facts joined by dots, as on the Videos page.
const pageSummary = (parts) => parts.filter(Boolean).map(esc).join(' · ') || '&nbsp;';

function filtersFromAddress() {
  const q = location.search.slice(1);
  return Object.fromEntries(new URLSearchParams(q));
}

// The Videos page: a toolbar (type, search, filters, sort, view), status chips that filter,
// then either rows grouped by stage or a board with a column per status. The server filters
// by search, tag, style, strategy and results; type, status and sorting happen here.
const VIDEO_GROUPS = [
  { key: 'progress', title: 'In progress', statuses: ['Scripting', 'Filming', 'Editing'] },
  { key: 'ideas', title: 'Ideas', statuses: ['Idea'] },
  { key: 'published', title: 'Published', statuses: ['Published'] },
];
const SORTS = { publish: 'Publish date', updated: 'Recently updated', title: 'Title' };
const SERVER_FILTERS = ['q', 'tag', 'style', 'strategy', 'results'];
let VIDEO_ROWS = [];
const closedGroups = () => { try { return JSON.parse(localStorage.getItem('cutlist.videos.closed') || '[]'); } catch { return []; } };

function videoState() {
  const f = filtersFromAddress();
  return {
    ...f,
    type: ['long', 'short'].includes(f.type) ? f.type : 'all',
    statuses: String(f.status || '').split(',').filter((x) => STATUSES.includes(x)),
    sort: SORTS[f.sort] ? f.sort : 'publish',
    view: f.view === 'board' ? 'board' : 'list',
  };
}

function setVideoState(changes) {
  const st = { ...videoState(), ...changes };
  const p = new URLSearchParams();
  for (const k of SERVER_FILTERS) if (st[k]) p.set(k, st[k]);
  if (st.type !== 'all') p.set('type', st.type);
  if (st.statuses.length) p.set('status', st.statuses.join(','));
  if (st.sort !== 'publish') p.set('sort', st.sort);
  if (st.view !== 'list') p.set('view', st.view);
  history.replaceState(null, '', `/videos${p.size ? '?' + p : ''}`);
}

async function renderVideos() {
  const st = videoState();
  const extra = ['tag', 'style', 'strategy', 'results'].filter((k) => st[k]).length;
  view.innerHTML = `
    <header class="page-head">
      <div><h1>Videos</h1><p class="sub" id="videos-summary">&nbsp;</p></div>
      <button class="btn primary" data-new-video>${icon('plus')}New video</button>
    </header>
    <div class="vtoolbar">
      <div class="seg" role="group" aria-label="Type" id="type-seg"></div>
      <label class="vsearch">${icon('search')}<input type="search" id="v-q" aria-label="Search videos" placeholder="Search titles or folders" value="${esc(st.q)}" /></label>
      <button type="button" class="btn ghost vfilter-btn" id="v-filters-btn" aria-expanded="${extra ? 'true' : 'false'}" aria-controls="v-filters">
        ${icon('filter')}Filters${extra ? `<span class="vcount">${extra}</span>` : ''}</button>
      <label class="vsort">Sort <select id="v-sort" aria-label="Sort by">
        ${Object.entries(SORTS).map(([k, label]) => `<option value="${k}" ${st.sort === k ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      <div class="seg" role="group" aria-label="View">
        <button type="button" data-view="list" aria-label="List" title="List" aria-pressed="${st.view === 'list'}">${icon('list')}</button>
        <button type="button" data-view="board" aria-label="Board" title="Board" aria-pressed="${st.view === 'board'}">${icon('board')}</button>
      </div>
    </div>
    <form class="vfilters" id="v-filters" ${extra ? '' : 'hidden'}>
      <label>Tag <select name="tag"><option value="">Any tag</option>
        ${TAGS.map((t) => `<option value="${t.id}" ${String(t.id) === st.tag ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>
      <label>Style <select name="style"><option value="">Any style</option>
        ${groupStyles(STYLES).filter((grp) => grp.items.length).map((grp) => `<optgroup label="${grp.label}">
          ${grp.items.map((x) => `<option value="${x.id}" ${String(x.id) === st.style ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</optgroup>`).join('')}</select></label>
      <label>Strategy <select name="strategy"><option value="">Any strategy</option>
        ${STRATEGIES.map((x) => `<option value="${x.id}" ${String(x.id) === st.strategy ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
      <label>Numbers <select name="results"><option value="">Any</option>
        ${Object.entries(RESULTS_LABELS).map(([k, label]) => `<option value="${k}" ${st.results === k ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    </form>
    <div class="vstatus" role="group" aria-label="Status" id="v-status"></div>
    <div id="video-list"></div>`;

  let t;
  $('#v-q').addEventListener('input', (e) => {
    clearTimeout(t);
    t = setTimeout(() => { setVideoState({ q: e.target.value.trim() }); loadVideoList(); }, 200);
  });
  $('#v-sort').addEventListener('change', (e) => { setVideoState({ sort: e.target.value }); drawVideos(); });
  $('#v-filters').addEventListener('change', (e) => { setVideoState({ [e.target.name]: e.target.value }); renderVideos(); });
  $('#v-filters-btn').addEventListener('click', (e) => {
    const panel = $('#v-filters');
    panel.hidden = !panel.hidden;
    e.currentTarget.setAttribute('aria-expanded', String(!panel.hidden));
  });
  view.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => { setVideoState({ view: b.dataset.view }); renderVideos(); }));
  await loadVideoList();
}

async function loadVideoList() {
  const st = videoState();
  const p = new URLSearchParams();
  for (const k of SERVER_FILTERS) if (st[k]) p.set(k, st[k]);
  const videos = await api(`/videos?${p}`);
  if (!$('#video-list')) return;
  VIDEO_ROWS = videos;
  drawVideos();
}

// Sort within a group: the next to go out first, the latest published first, ideas by date with undated last.
function sortVideos(list, sort, groupKey) {
  const by = {
    title: (a, b) => a.title.localeCompare(b.title),
    updated: (a, b) => String(b.updated_at).localeCompare(String(a.updated_at)),
    publish: (a, b) => {
      if (!a.publish_date || !b.publish_date) return a.publish_date ? -1 : b.publish_date ? 1 : a.title.localeCompare(b.title);
      return groupKey === 'published' ? b.publish_date.localeCompare(a.publish_date) : a.publish_date.localeCompare(b.publish_date);
    },
  };
  return [...list].sort(by[sort]);
}

function drawVideos() {
  const st = videoState();
  const all = VIDEO_ROWS;
  const ofType = all.filter((v) => st.type === 'all' || (st.type === 'short') === !!v.is_short);
  const shown = ofType.filter((v) => !st.statuses.length || st.statuses.includes(v.status));
  const filtered = SERVER_FILTERS.some((k) => st[k]) || st.type !== 'all' || st.statuses.length > 0;

  const inProgress = all.filter((v) => ['Scripting', 'Filming', 'Editing'].includes(v.status)).length;
  const next = all.filter((v) => v.status !== 'Published' && v.publish_date && daysFromToday(v.publish_date) >= 0)
    .sort((a, b) => a.publish_date.localeCompare(b.publish_date))[0];
  $('#videos-summary').textContent = filtered && !all.length ? 'No videos match these filters.'
    : [`${all.length} video${all.length === 1 ? '' : 's'}`, inProgress ? `${inProgress} in progress` : '',
      next ? `next goes out ${relDay(next.publish_date).toLowerCase()}` : ''].filter(Boolean).join(' · ');

  const count = (fn) => all.filter(fn).length;
  $('#type-seg').innerHTML = [['all', 'All', all.length], ['long', 'Videos', count((v) => !v.is_short)], ['short', 'Shorts', count((v) => v.is_short)]]
    .map(([k, label, n]) => `<button type="button" data-type="${k}" aria-pressed="${st.type === k}">${label} <span class="n">${n}</span></button>`).join('');
  $('#v-status').innerHTML = STATUSES.map((s) => {
    const on = st.statuses.includes(s);
    return `<button type="button" class="vchip ${STATUS_CLASS[s]}" data-status="${esc(s)}" aria-pressed="${on}"><span class="dot"></span>${esc(s)}<span class="n">${ofType.filter((v) => v.status === s).length}</span></button>`;
  }).join('') + (st.statuses.length ? '<button type="button" class="link vclear" data-status-clear>Clear</button>' : '');

  const list = $('#video-list');
  if (!shown.length) {
    list.innerHTML = `<div class="empty card">${icon(filtered ? 'search' : 'sparkles', 'empty-ic')}<p>${filtered ? 'No videos match these filters.' : 'No videos yet.'}</p>
      ${filtered ? '<button type="button" class="btn ghost" data-clear-video-filters>Clear filters</button>' : `<button class="btn primary" data-new-video>${icon('plus')}Create your first video</button>`}</div>`;
    return;
  }
  list.innerHTML = st.view === 'board' ? videoBoard(shown, st) : videoGroups(shown, st);
  if (st.view === 'board') bindBoardDrag();
}

// Drag a card to another column to change its status. The card moves at once; if the server
// refuses (a video can't leave Idea without its scope and brief), it goes back with the reason.
function bindBoardDrag() {
  let dragging = null;
  view.querySelectorAll('[data-drag-card]').forEach((card) => {
    card.addEventListener('dragstart', (e) => {
      dragging = VIDEO_ROWS.find((v) => v.id === Number(card.dataset.dragCard));
      e.dataTransfer.setData('text/plain', card.dataset.dragCard);
      e.dataTransfer.effectAllowed = 'move';
      requestAnimationFrame(() => card.classList.add('dragging'));
    });
    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
      view.querySelectorAll('.vcol.drop').forEach((c) => c.classList.remove('drop'));
      dragging = null;
    });
  });
  view.querySelectorAll('[data-drop-status]').forEach((col) => {
    col.addEventListener('dragover', (e) => {
      if (!dragging || dragging.status === col.dataset.dropStatus) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      col.classList.add('drop');
    });
    col.addEventListener('dragleave', (e) => { if (!col.contains(e.relatedTarget)) col.classList.remove('drop'); });
    col.addEventListener('drop', async (e) => {
      e.preventDefault();
      col.classList.remove('drop');
      const v = dragging;
      const status = col.dataset.dropStatus;
      if (!v || v.status === status) return;
      const i = VIDEO_ROWS.indexOf(v);
      VIDEO_ROWS[i] = { ...v, status };
      drawVideos();
      try {
        const saved = await updateVideo(v, { status });
        VIDEO_ROWS[VIDEO_ROWS.findIndex((x) => x.id === v.id)] = saved;
        toast(`Moved to ${status}`);
      } catch (err) {
        VIDEO_ROWS[VIDEO_ROWS.findIndex((x) => x.id === v.id)] = v;
        toast(err.message, 'err');
      }
      if ($('#video-list')) drawVideos();
    });
  });
}

function videoGroups(videos, st) {
  const closed = closedGroups();
  return VIDEO_GROUPS.map((g) => {
    const rows = sortVideos(videos.filter((v) => g.statuses.includes(v.status)), st.sort, g.key);
    if (!rows.length) return '';
    const open = !closed.includes(g.key);
    return `<section class="card flush vgroup">
      <h2><button type="button" class="vgroup-head" data-group="${g.key}" aria-expanded="${open}">
        ${icon('chevron')}<span>${g.title}</span><span class="n">${rows.length}</span></button></h2>
      ${open ? `<ul class="vrows">${rows.map(videoRow).join('')}</ul>` : ''}
    </section>`;
  }).join('');
}

// A long title up to its colon or dash, for the line under a Short's title.
const shortTitle = (t) => (t.length > 32 ? t.split(/\s*[:—–]\s*/)[0] : t);

// Tags other than the one that marks a Short (the row's icon already says that).
const rowTags = (v) => v.tags.filter((t) => t.id !== SETTINGS.shorts_tag_id);

function videoRow(v) {
  const tags = rowTags(v);
  const sub = [
    v.is_short ? (v.parent ? `Short for <a href="${videoHref(v.parent)}" title="${esc(v.parent.title)}">${esc(shortTitle(v.parent.title))}</a>` : '<span class="warn">Short, not linked to a video</span>') : '',
    [v.strategy, v.strategy2].filter(Boolean).map((x) => esc(x.name)).join(' · '),
    !v.is_short && v.shorts_count ? `${v.shorts_count} Short${v.shorts_count === 1 ? '' : 's'}` : '',
  ].filter(Boolean).join(' · ');
  return `<li class="vrow${v.status === 'Published' ? ' is-published' : ''}">
    ${v.thumbnail_url ? `<img class="vthumb" src="${esc(v.thumbnail_url)}" alt="" loading="lazy" draggable="false" />`
      : `<span class="vtile ${v.is_short ? 'short' : 'long'}" title="${v.is_short ? 'Short' : 'Video'}">${icon(v.is_short ? 'phone' : 'video')}</span>`}
    <div class="vrow-body">
      <a class="vrow-title" href="${videoHref(v)}">${esc(v.title)}</a>
      <div class="vrow-meta">${statusPill(v.status)}
        ${tags.slice(0, 2).map((x) => `<span class="vtag" style="--c:${esc(x.color)}">${esc(x.name)}</span>`).join('')}${tags.length > 2 ? `<span class="muted">+${tags.length - 2}</span>` : ''}
        ${sub ? `<span class="vrow-sub">${sub}</span>` : ''}</div>
    </div>
    ${dateCell(v)}
    ${readyCell(v)}
    ${rowMenu(v)}
  </li>`;
}

function dateCell(v) {
  if (!v.publish_date) return '<div class="vdate"><span class="muted">No date</span></div>';
  const d = daysFromToday(v.publish_date);
  const pub = v.status === 'Published';
  const main = d === 0 ? 'Today' : d === 1 ? 'Tomorrow' : fmtDate(v.publish_date, pub ? { day: 'numeric', month: 'short' } : undefined);
  const sub = pub ? (d === 0 ? 'Published today' : d === -1 ? 'Published yesterday' : d < 0 ? `Published ${-d} days ago` : 'Scheduled')
    : v.overdue ? `${-d} day${d === -1 ? '' : 's'} late` : d <= 1 ? fmtDate(v.publish_date, { weekday: 'long' }) : `In ${d} days`;
  const cls = v.overdue ? 'late' : !pub && d <= 1 ? 'soon' : '';
  return `<div class="vdate ${cls}"><strong>${main}</strong><span>${sub}</span></div>`;
}

function readyCell(v) {
  const flag = (text, cls = 'warn', ic = 'alert') => `<div class="vready"><span class="vflag ${cls}">${icon(ic)}${esc(text)}</span></div>`;
  if (v.status === 'Published') return v.has_numbers ? flag('Numbers logged', 'ok', 'check') : flag('Waiting for numbers', 'muted', 'chart');
  if (v.scope_missing.length) return flag(v.scope_missing[0]);
  if (!v.brief_complete) return flag('Finish the brief');
  const p = v.checklist_progress;
  if (!p.stage_total) return '<div class="vready"><span class="muted small">No checklist</span></div>';
  return `<div class="vready" title="Checklist for the ${esc(v.status)} stage">
    <div class="vbar-label"><span>${esc(v.status)}</span><strong>${p.stage_done}/${p.stage_total}</strong></div>
    <div class="vbar"><span style="width:${Math.round((p.stage_done / p.stage_total) * 100)}%"></span></div></div>`;
}

function rowMenu(v) {
  const folder = v.resources_path && !HOSTED_UI;
  return `<div class="vmenu-wrap">
    <button type="button" class="vmore" data-row-menu aria-haspopup="menu" aria-expanded="false" aria-label="More for ${esc(v.title)}">${icon('more')}</button>
    <div class="vmenu" role="menu" hidden>
      <button type="button" role="menuitem" data-edit-video="${v.id}">${icon('edit')}Edit details</button>
      ${folder ? `<button type="button" role="menuitem" data-open-folder="${v.id}" ${v.folder_exists ? '' : 'disabled title="Folder not found on this computer"'}>${icon('folder')}Open folder</button>` : ''}
      ${v.is_short ? '' : `<button type="button" role="menuitem" data-new-short-for="${v.id}" data-short-title="${esc(v.title)}">${icon('scissors')}Add a Short</button>`}
      <hr />
      <button type="button" role="menuitem" class="danger" data-delete-video="${v.id}">${icon('trash')}Delete</button>
    </div>
  </div>`;
}

function videoBoard(videos, st) {
  return `<div class="vboard-scroll"><div class="vboard">${STATUSES.map((s) => {
    const cards = sortVideos(videos.filter((v) => v.status === s), st.sort, s === 'Published' ? 'published' : '');
    return `<section class="vcol" aria-label="${esc(s)}" data-drop-status="${esc(s)}">
      <h2 class="vcol-head"><span class="vchip-dot ${STATUS_CLASS[s]}"></span>${esc(s)}<span class="n">${cards.length}</span></h2>
      ${cards.map((v) => {
        const p = v.checklist_progress;
        const warn = v.status !== 'Published' && (v.scope_missing.length || !v.brief_complete);
        return `<a class="vcard" href="${videoHref(v)}" draggable="true" data-drag-card="${v.id}">
          ${v.thumbnail_url ? `<img class="vcard-thumb" src="${esc(v.thumbnail_url)}" alt="" loading="lazy" draggable="false" />` : ''}
          <span class="vcard-kind">${icon(v.is_short ? 'phone' : 'video')}${v.is_short ? 'Short' : 'Video'}</span>
          <span class="vcard-title">${esc(v.title)}</span>
          <span class="vcard-foot">
            <span class="${v.overdue ? 'late' : ''}">${v.publish_date ? relDay(v.publish_date).replace(/^./, (c) => c.toUpperCase()) : 'No date'}</span>
            ${warn ? `<span class="vflag warn">${icon('alert')}</span>` : v.status !== 'Published' && p.stage_total ? `<span>${p.stage_done}/${p.stage_total}</span>` : ''}
          </span></a>`;
      }).join('') || '<p class="vcol-empty">Nothing here</p>'}
    </section>`;
  }).join('')}</div></div>`;
}

// Clicks on the Videos page: type, status chips, groups, row menus.
document.addEventListener('click', (e) => {
  const menuBtn = e.target.closest('[data-row-menu]');
  for (const m of document.querySelectorAll('.vmenu:not([hidden])')) {
    if (menuBtn && m.previousElementSibling === menuBtn) continue;
    m.hidden = true;
    m.previousElementSibling.setAttribute('aria-expanded', 'false');
  }
  if (menuBtn) {
    const m = menuBtn.nextElementSibling;
    m.hidden = !m.hidden;
    menuBtn.setAttribute('aria-expanded', String(!m.hidden));
    if (!m.hidden) m.querySelector('[role=menuitem]:not([disabled])')?.focus();
    return;
  }
  const el = e.target.closest('[data-type],[data-status],[data-status-clear],[data-group],[data-clear-video-filters]');
  if (!el || !$('#video-list')) return;
  const st = videoState();
  const d = el.dataset;
  if (d.type) setVideoState({ type: d.type });
  else if (d.status) setVideoState({ statuses: st.statuses.includes(d.status) ? st.statuses.filter((x) => x !== d.status) : [...st.statuses, d.status] });
  else if ('statusClear' in d) setVideoState({ statuses: [] });
  else if (d.group) {
    const closed = closedGroups();
    localStorage.setItem('cutlist.videos.closed', JSON.stringify(closed.includes(d.group) ? closed.filter((x) => x !== d.group) : [...closed, d.group]));
  } else if ('clearVideoFilters' in d) {
    history.replaceState(null, '', '/videos');
    return renderVideos();
  }
  drawVideos();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const open = document.querySelector('.vmenu:not([hidden])');
  if (!open) return;
  open.hidden = true;
  open.previousElementSibling.setAttribute('aria-expanded', 'false');
  open.previousElementSibling.focus();
});

// ---------- video detail ----------

// A video's page: a header, a band that shows each stage's progress and the one next
// step, then the work in tabs (Brief, Strategy, Promotion, Shorts, Results) beside the
// checklist and the details. The tab is kept in the address (?tab=) so a reload, or a
// re-render after ticking an item, stays where you were.
async function renderVideoDetail(id) {
  const v = await api(`/videos/${encodeURIComponent(decodeURIComponent(id))}`);
  const advice = await adviceCard(v);
  // Show the current slug in the address bar, e.g. after a rename or when opened by id
  if (v.slug && id !== v.slug) {
    history.replaceState(null, '', videoHref(v) + location.search);
    lastPath = videoHref(v);
  }
  const tabs = videoTabs(v, advice);
  const want = new URLSearchParams(location.search).get('tab');
  const tab = tabs.some((t) => t.key === want) ? want : defaultTab(v);
  view.innerHTML = `
    <a class="back" href="/videos">${icon('chevronLeft')}Videos</a>
    ${videoHead(v)}
    <section class="card vd-progress" id="vd-progress" aria-label="Progress">${progressBand(v)}</section>
    <div class="vd-layout">
      <div class="vd-main">
        <div class="seg vd-tabs" role="tablist" aria-label="Video sections" id="vd-tabs">${tabButtons(tabs, tab)}</div>
        ${tabs.map((t) => `<div class="vd-panel" role="tabpanel" id="vd-panel-${t.key}" aria-labelledby="vd-tab-${t.key}" ${t.key === tab ? '' : 'hidden'}>${t.html()}</div>`).join('')}
      </div>
      <aside class="vd-side">
        ${checklistCard(v)}
        ${detailsCard(v)}
      </aside>
    </div>`;
  bindVideoDetail(v);
  growTextareas($(`#vd-panel-${tab}`));
}

function openQuestions(v) {
  return v.scope.flatMap((s) => s.questions).filter((q) => !q.answer.trim()).length;
}

function videoTabs(v, advice = '') {
  const p = v.promo_progress || { total: 0, done: 0 };
  const target = v.skip_shorts ? 0 : SETTINGS.shorts_per_video || 0;
  const open = openQuestions(v);
  return [
    { key: 'brief', label: 'Brief', flag: !v.brief_complete, html: () => briefCard(v) },
    { key: 'strategy', label: 'Strategy', flag: !v.strategy || open > 0, html: () => strategyCard(v) },
    { key: 'promotion', label: 'Promotion', n: p.total ? `${p.done}/${p.total}` : '', html: () => promoCard(v) },
    ...(v.is_short ? [] : [{ key: 'shorts', label: 'Shorts', n: target ? `${v.shorts.length}/${target}` : v.shorts.length ? String(v.shorts.length) : '', html: () => shortsCard(v) }]),
    { key: 'results', label: 'Results', html: () => advice + resultsCard(v) },
  ];
}

const tabButtons = (tabs, current) => tabs.map((t) => `<button type="button" role="tab" id="vd-tab-${t.key}" aria-controls="vd-panel-${t.key}"
  aria-selected="${t.key === current}" tabindex="${t.key === current ? 0 : -1}" data-vd-tab="${t.key}">${t.label}${t.n ? `<span class="n">${t.n}</span>` : ''}${t.flag ? '<span class="tab-dot" role="img" aria-label="needs attention"></span>' : ''}</button>`).join('');

// Open where the work is: the strategy until it is scoped, then the brief, then the numbers.
function defaultTab(v) {
  if (!v.strategy || v.scope_missing.length) return 'strategy';
  if (!v.brief_complete) return 'brief';
  return v.status === 'Published' ? 'results' : 'brief';
}

function showVideoTab(key, { focus = false } = {}) {
  const panel = $(`#vd-panel-${key}`);
  if (!panel) return;
  view.querySelectorAll('.vd-panel').forEach((p) => { p.hidden = p !== panel; });
  view.querySelectorAll('[data-vd-tab]').forEach((b) => {
    const on = b.dataset.vdTab === key;
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
    if (on && focus) b.focus();
  });
  history.replaceState(null, '', `${location.pathname}?tab=${key}`);
  growTextareas(panel);
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-vd-tab],[data-vd-goto]');
  if (!el) return;
  showVideoTab(el.dataset.vdTab || el.dataset.vdGoto);
  if (el.dataset.vdGoto) $('#vd-tabs')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});
// Arrow keys move between tabs, as a tab list should.
document.addEventListener('keydown', (e) => {
  const tab = e.target.closest?.('[data-vd-tab]');
  if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const all = [...view.querySelectorAll('[data-vd-tab]')];
  const i = all.indexOf(tab);
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + all.length) % all.length;
  e.preventDefault();
  showVideoTab(all[next].dataset.vdTab, { focus: true });
});

// Textareas fit what they hold, so a brief reads as text, not as a stack of scroll boxes.
function growTextareas(root) {
  root?.querySelectorAll('textarea.grow').forEach(growOne);
}
function growOne(t) {
  if (!t.offsetParent) return; // hidden: sized when its tab opens
  t.style.height = 'auto';
  t.style.height = `${t.scrollHeight + 2}px`;
}

function videoHead(v) {
  const pub = v.status === 'Published';
  const d = v.publish_date ? daysFromToday(v.publish_date) : null;
  const long = v.publish_date ? esc(fmtDate(v.publish_date, { weekday: 'long', day: 'numeric', month: 'long' })) : '';
  const when = !v.publish_date ? `<button class="link" data-edit-video="${v.id}">Set a publish date</button>`
    : pub ? `Published ${long}`
    : v.overdue ? `<strong class="late">${-d} day${d === -1 ? '' : 's'} late</strong>, was due ${long}`
    : `<strong class="${d <= 1 ? 'soon' : ''}">Publishing ${relDay(v.publish_date)}</strong>${d > 1 ? '' : `, ${long}`}`;
  const link = !v.is_short ? ''
    : v.parent ? `Promotes <a href="${videoHref(v.parent)}">${esc(v.parent.title)}</a>${v.link_warning ? ` <span class="warn-text" title="${esc(v.link_warning)}">${icon('alert')}goes out first</span>` : ''}`
    : `<span class="warn-text">${icon('alert')}Not linked to a video</span> <button class="link" data-edit-video="${v.id}">Link it</button>`;
  const folder = v.resources_path && !HOSTED_UI && v.folder_exists;
  return `<header class="vd-head">
    <span class="vtile ${v.is_short ? 'short' : 'long'}" title="${v.is_short ? 'Short' : 'Video'}">${icon(v.is_short ? 'phone' : 'video')}</span>
    <div class="vd-title">
      <h1>${esc(v.title)}</h1>
      <p class="vd-sub">${[v.is_short ? 'Short' : 'Video', when, link, `Updated ${timeAgo(v.updated_at)}`].filter(Boolean).join('<span class="sep" aria-hidden="true">·</span>')}</p>
    </div>
    <div class="head-actions">
      ${folder ? `<button class="btn ghost" data-open-folder="${v.id}">${icon('folder')}Open folder</button>` : ''}
      <button class="btn ghost" data-copy-ai="${v.id}" title="Copy the brief, style and editing checklist as instructions for another AI">${icon('sparkles')}Copy for AI</button>
      <button class="btn ghost" data-edit-video="${v.id}">${icon('edit')}Edit</button>
      <div class="vmenu-wrap">
        <button type="button" class="btn ghost vd-more" data-row-menu aria-haspopup="menu" aria-expanded="false" aria-label="More actions">${icon('more')}</button>
        <div class="vmenu" role="menu" hidden>
          ${v.youtube_url ? `<a role="menuitem" href="${esc(v.youtube_url)}" target="_blank" rel="noopener">${icon('youtube')}Watch on YouTube</a>` : ''}
          ${v.is_short ? '' : `<button type="button" role="menuitem" data-new-short-for="${v.id}" data-short-title="${esc(v.title)}">${icon('scissors')}Add a Short</button>`}
          ${v.youtube_url || !v.is_short ? '<hr />' : ''}
          <button type="button" role="menuitem" class="danger" data-delete-video="${v.id}">${icon('trash')}Delete video</button>
        </div>
      </div>
    </div>
  </header>`;
}

// Copy for AI: the video as Markdown instructions for an AI outside Cutlist. The clipboard is
// written from the click itself (Safari refuses a write that only starts after a fetch); if it
// still fails, the text opens in a box to copy by hand.
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-copy-ai]');
  if (!btn) return;
  const text = api(`/videos/${btn.dataset.copyAi}/ai-brief`).then((r) => r.text);
  try {
    if (window.ClipboardItem && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((t) => new Blob([t], { type: 'text/plain' })) })]);
    } else {
      await navigator.clipboard.writeText(await text);
    }
    toast('Copied. Paste it into the AI you edit with.');
  } catch {
    try { showCopyBox(await text); } catch (err) { toast(err.message, 'err'); }
  }
});

function showCopyBox(text) {
  let dlg = $('#copy-ai-dialog');
  if (!dlg) {
    document.body.insertAdjacentHTML('beforeend', `<dialog id="copy-ai-dialog" class="copy-ai-dialog">
      <form method="dialog"><h2>Instructions for your AI</h2>
        <p class="muted small">This browser blocked copying straight away. Press Copy, or select the text and press ⌘C.</p>
        <textarea readonly rows="18" aria-label="Instructions for your AI"></textarea>
        <div class="dialog-actions"><button type="button" class="btn ghost" data-copy-box>${icon('check')}Copy</button><button class="btn primary">Done</button></div></form></dialog>`);
    dlg = $('#copy-ai-dialog');
    // The older copy command still works from a click where the clipboard API is blocked.
    dlg.querySelector('[data-copy-box]').addEventListener('click', () => {
      const a = dlg.querySelector('textarea');
      a.focus(); a.select();
      toast(document.execCommand('copy') ? 'Copied. Paste it into the AI you edit with.' : 'Select the text and press ⌘C', 'ok');
    });
  }
  const area = dlg.querySelector('textarea');
  area.value = text;
  dlg.showModal();
  area.focus();
  area.setSelectionRange(0, 0);
  area.scrollTop = 0;
}

// Each stage as a bar filled by its checklist, then the one thing to do next.
function progressBand(v) {
  const cur = STATUSES.indexOf(v.status);
  const locked = v.scope_missing.length > 0 || !v.brief_complete;
  const why = v.scope_missing[0] ?? 'Write the brief first: who it is for and the hook';
  const stages = STATUSES.map((st, i) => {
    const items = v.checklist.filter((c) => c.stage === st);
    const done = items.filter((c) => c.done).length;
    const pct = items.length ? (done / items.length) * 100 : i <= cur ? 100 : 0;
    const count = items.length ? `${done}/${items.length}` : i < cur ? 'Done' : '';
    const state = i < cur ? 'past' : i === cur ? 'current' : 'next';
    const shut = locked && st !== 'Idea' && i !== cur;
    return `<button type="button" class="vd-stage ${state} ${STATUS_CLASS[st]}" ${i === cur ? 'aria-current="step" disabled' : `data-set-status="${esc(st)}"`}
      title="${i === cur ? `Now in ${esc(st)}` : shut ? esc(why) : `Move to ${esc(st)}`}">
      <span class="vd-bar"><i style="width:${pct}%"></i></span>
      <span class="vd-stage-label"><span>${shut && i > cur ? icon('lock') : ''}${esc(st)}</span><span class="n">${count}</span></span>
    </button>`;
  }).join('');
  return `<div class="vd-stages" role="group" aria-label="Stages">${stages}</div>${nextStep(v)}`;
}

function nextStep(v) {
  const cur = STATUSES.indexOf(v.status);
  const next = STATUSES[cur + 1];
  const d = v.publish_date ? daysFromToday(v.publish_date) : null;
  const when = v.status === 'Published' || d == null ? ''
    : v.overdue ? ` <span class="muted">It was due ${relDay(v.publish_date)}.</span>`
    : d <= 7 ? ` <span class="muted">It goes out ${relDay(v.publish_date)}.</span>` : '';
  const line = (ic, tone, text, action = '') => `<div class="vd-next tone-${tone}"><span class="vd-next-ic">${icon(ic)}</span><p>${text}</p>${action}</div>`;
  const goto = (tab, label) => `<button type="button" class="btn ghost" data-vd-goto="${tab}">${label}</button>`;
  const move = (primary) => (next ? `<button type="button" class="btn ${primary ? 'primary' : 'ghost'}" data-set-status="${esc(next)}">Move to ${esc(next)}${icon('arrowRight')}</button>` : '');

  if (!v.strategy) return line('target', 'warn', '<strong>Pick a strategy first.</strong> It sets the questions that scope this video and adds its steps to the checklist.', goto('strategy', 'Open Strategy'));
  if (v.scope_missing.length) return line('target', 'warn', `<strong>Before it leaves Idea:</strong> ${esc(v.scope_missing[0])}.`, goto('strategy', 'Open Strategy'));
  if (!v.brief_complete) return line('brief', 'warn', '<strong>Finish the brief:</strong> who it’s for, and the hook.', goto('brief', 'Open Brief'));
  if (v.status === 'Published') {
    return v.has_numbers
      ? line('checkCircle', 'ok', '<strong>Published, and its numbers are logged.</strong> Log the next checkpoint when it comes round.', goto('results', 'Open Results'))
      : line('chart', 'info', '<strong>Published.</strong> Log its numbers 48 hours and 30 days after it went out; they feed Analytics.', goto('results', 'Log numbers'));
  }
  const open = v.checklist.filter((c) => c.stage === v.status && !c.done);
  if (open.length) {
    const n = open.length;
    return line('clock', 'warn', `<strong>${n === 1 ? 'One thing' : `${n} things`} left in ${esc(v.status)}:</strong> ${esc(open[0].text.replace(/^./, (c) => c.toLowerCase()))}${n > 1 ? `, and ${n - 1} more` : ''}.${when}`, move(false));
  }
  return line('checkCircle', 'ok', `<strong>${v.status === 'Idea' ? 'Scoped and briefed.' : `Everything for ${esc(v.status)} is ticked.`}</strong>${when}`, move(true));
}

// After an autosave that may change what is locked or what comes next.
async function refreshVideoProgress(v) {
  try {
    const fresh = await api(`/videos/${v.id}`);
    if (currentVideo?.id !== fresh.id || !$('#vd-progress')) return;
    currentVideo = fresh;
    $('#vd-progress').innerHTML = progressBand(fresh);
    const selected = view.querySelector('[data-vd-tab][aria-selected=true]')?.dataset.vdTab;
    $('#vd-tabs').innerHTML = tabButtons(videoTabs(fresh), selected);
  } catch { /* the band is a nicety; the save itself already succeeded */ }
}

// ---------- side column ----------

// Which stage groups are open in the side checklist, so a re-render keeps them.
const OPEN_STAGES = new Map();

function checklistCard(v) {
  const p = v.checklist_progress;
  const cur = STATUSES.indexOf(v.status);
  const opened = OPEN_STAGES.get(v.id) ?? new Set([v.status]);
  const stages = STATUSES.filter((st) => st === v.status || v.checklist.some((i) => i.stage === st));
  return `<section class="card flush vd-check">
    <div class="vd-card-head"><h2>Checklist <span class="count">${p.done}/${p.total}</span></h2></div>
    ${stages.map((st) => {
      const items = v.checklist.filter((i) => i.stage === st);
      const open = items.filter((i) => !i.done);
      const idx = STATUSES.indexOf(st);
      const [note, tone] = idx === cur ? [items.length ? `${items.length - open.length}/${items.length}` : '', '']
        : !items.length ? ['', '']
        : !open.length ? ['All done', 'ok']
        : idx > cur ? [`${open.length} to do`, '']
        : [`${open.length} open: ${open[0].text}`, 'warn'];
      return `<details class="vd-group" data-stage="${esc(st)}" ${opened.has(st) ? 'open' : ''}>
        <summary>${icon('chevron')}<span class="vchip-dot ${STATUS_CLASS[st]}"></span><strong>${esc(st)}</strong>${idx === cur ? '<span class="vd-now">now</span>' : ''}<span class="vd-note ${tone}" title="${esc(note)}">${esc(note)}</span></summary>
        <ul class="cl-items">
          ${items.map((i) => `
            <li class="${i.done ? 'done' : ''}">
              <label><input type="checkbox" data-check-item="${i.id}" ${i.done ? 'checked' : ''} /><span>${esc(i.text)}${i.strategy_name ? ` <em class="cl-src" title="Added by the ${esc(i.strategy_name)} strategy">${esc(i.strategy_name)}</em>` : ''}</span></label>
              <button class="icon-btn" data-delete-item="${i.id}" title="Remove from this video" aria-label="Remove ${esc(i.text)}">${icon('x')}</button>
            </li>`).join('')}
        </ul>
        <form class="cl-add" data-add-item="${v.id}" data-stage="${esc(st)}">
          <input name="text" placeholder="Add an item…" aria-label="Add an item to ${esc(st)}" autocomplete="off" maxlength="300" />
        </form>
      </details>`;
    }).join('')}
  </section>`;
}

const shortPath = (p) => {
  const parts = String(p).split('/').filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : p;
};

function detailsCard(v) {
  const styles = v.styles.map((s) => STYLES.find((x) => x.id === s.id)).filter(Boolean);
  const edit = (text) => `<button class="link" data-edit-video="${v.id}">${text}</button>`;
  const row = (label, html) => `<div><dt>${label}</dt><dd>${html}</dd></div>`;
  const folder = !v.resources_path ? edit('Set a folder')
    : `<span class="vd-path" title="${esc(v.resources_path)}">${esc(shortPath(v.resources_path))}</span>${!HOSTED_UI && !v.folder_exists ? '<span class="warn-text dd-sub">Not found on this computer</span>' : ''}`;
  const yt = v.youtube_url
    ? `<a href="${esc(v.youtube_url)}" target="_blank" rel="noopener">Watch on YouTube</a>${v.youtube_stats ? `<span class="muted dd-sub">${num(v.youtube_stats.views)} views · ${num(v.youtube_stats.likes)} likes · ${num(v.youtube_stats.comments)} comments, ${timeAgo(v.youtube_stats.fetched_at)}</span>` : ''}`
    : v.status === 'Published' ? `${edit('Add its link')}<span class="muted dd-sub">so its numbers come in on their own</span>`
    : '<span class="muted">Add the link once it’s uploaded</span>';
  return `<section class="card flush vd-details">
    <div class="vd-card-head"><h2>Details</h2>${edit('Edit')}</div>
    ${v.thumbnail_url ? `<a class="vd-cover" href="${esc(v.youtube_url)}" target="_blank" rel="noopener" title="Watch on YouTube">
      <img src="${esc(v.thumbnail_url)}" alt="YouTube thumbnail for ${esc(v.title)}" /></a>` : ''}
    <dl>
      ${row('Publish', v.publish_date ? esc(fmtDate(v.publish_date, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })) : edit('Set a date'))}
      ${row('Strategy', v.strategy ? `${esc(v.strategy.name)}${v.strategy2 ? ` <span class="muted">+ ${esc(v.strategy2.name)}</span>` : ''}` : edit('Choose one'))}
      ${row('Tags', v.tags.length ? `<span class="vd-tags">${v.tags.map((t) => `<span class="vtag" style="--c:${esc(t.color)}">${esc(t.name)}</span>`).join('')}</span>` : edit('Add tags'))}
      ${row(styles.length > 1 ? 'Styles' : 'Style', styles.length
        ? `<span class="vd-tags">${styles.map((s) => `<button type="button" class="link" data-preview-style="${s.id}" title="Preview this style">${icon('play')}${esc(s.name)}</button>`).join('')}</span>`
        : `<span class="muted">None</span> · ${edit('Add')}`)}
      ${row('Folder', folder)}
      ${row('YouTube', yt)}
    </dl>
  </section>`;
}

// ---------- Shorts from a video ----------

function shortsCard(v) {
  const target = v.skip_shorts ? 0 : SETTINGS.shorts_per_video || 0;
  return `<section class="card${v.skip_shorts ? ' shorts-skipped' : ''}">
    <div class="card-head">
      <h2>${icon('scissors')}Shorts from this video <span class="count">${v.shorts.length}${target ? `/${target}` : ''}</span></h2>
      <div class="shorts-actions">
        <label class="skip-shorts" title="No reminders to cut Shorts for this video">
          <input type="checkbox" id="skip-shorts" aria-label="Skip Shorts for this video" ${v.skip_shorts ? 'checked' : ''} /> Skip Shorts
        </label>
        ${SETTINGS.shorts_tag_id && !v.skip_shorts ? `<button class="btn primary sm" data-new-short-for="${v.id}">${icon('plus')}New Short from this video</button>` : ''}
      </div>
    </div>
    ${v.skip_shorts ? `<p class="muted">Shorts are skipped for this video, so nothing reminds you to cut them${v.shorts.length ? '. The ones already linked stay below' : ''}.</p>` : ''}
    ${v.shorts.length ? `<ul class="shorts-list">${v.shorts.map((s) => `
      <li><a href="${videoHref(s)}">
        <span class="short-badge">S</span>
        <span class="un-title">${esc(s.title)}</span>
        ${statusPill(s.status)}
        <span class="nowrap">${publishBadge(s)}</span>
        ${s.link_warning ? `<span class="warn" title="${esc(s.link_warning)}">⚠ goes out first</span>` : ''}
      </a></li>`).join('')}</ul>`
      : v.skip_shorts ? '' : `<p class="muted">${SETTINGS.shorts_tag_id
          ? 'No Shorts linked yet. Cut a few from this video to send viewers here.'
          : 'Pick which tag marks a Short in <a href="/settings">Settings → Posting goal</a> to link Shorts.'}</p>`}
  </section>`;
}

// ---------- results ----------

// Mirrors metrics.js: the browser cannot import that module (it opens the SQLite file).
const METRIC_FIELDS = ['views', 'impressions', 'ctr', 'avd', 'apv', 'subs', 'comments', 'likes', 'engaged', 'swipe', 'long_views'];
// Shorts have no impressions or CTR in Studio; they get their own numbers instead.
const KIND_FIELDS = {
  long: ['views', 'impressions', 'ctr', 'avd', 'apv', 'subs', 'comments', 'likes'],
  short: ['views', 'engaged', 'swipe', 'avd', 'apv', 'long_views', 'subs', 'comments', 'likes'],
};
const METRIC_LABELS = { views: 'Views', impressions: 'Impressions', ctr: 'CTR %', avd: 'Avg. view (min)', apv: 'Avg. % viewed', subs: 'Subs', comments: 'Comments', likes: 'Likes',
  engaged: 'Engaged views', swipe: 'Viewed vs. swiped %', long_views: 'Views to long video' };
const METRIC_HINTS = {
  engaged: 'Views without the replays (Studio → Analytics → Engaged views)',
  swipe: 'Of the people shown this Short in the feed, the percent who watched instead of swiping away (Studio → Analytics → Engagement)',
  long_views: 'Views this Short sent to the long video through its Related video link',
};
// A Short's watch time is seconds long, so it is typed in seconds; it is stored in minutes like the rest.
const metricLabel = (f, short) => (short && f === 'avd' ? 'Avg. view (sec)' : METRIC_LABELS[f]);
const shownValue = (f, v, short) => (v == null ? '' : short && f === 'avd' ? String(Math.round(v * 600) / 10) : String(v));
const STD_PERIODS = ['48h', '30d'];
const PERIOD_LABELS = { '48h': '48 hours after publishing', '30d': '30 days after publishing' };
const PERIOD_RE = /^[a-z0-9][a-z0-9 ._+-]{0,19}$/;
const RESULTS_LABELS = { open: 'Waiting for numbers', done: 'Numbers logged' };
// Below this a median is one video's good day, not a trend, so the page says so out loud.
const MIN_SAMPLE = 3;
// The API never lists custom checkpoints, so the ones seen this session are the ones offered.
const SEEN_PERIODS = new Set();

const hasNumbers = (m) => !!m && METRIC_FIELDS.some((f) => m[f] != null);
const resultsBadge = (logged) => !logged ? '<span class="badge warn">Nothing logged</span>'
  : logged === STD_PERIODS.length ? '<span class="badge ok">Both checkpoints logged</span>'
  : `<span class="badge warn">${logged} of ${STD_PERIODS.length} logged</span>`;

function resultsCard(v) {
  const found = new Map((v.metrics || []).map((m) => [m.period, m]));
  const periods = [...STD_PERIODS, ...[...found.keys()].filter((p) => !STD_PERIODS.includes(p))];
  for (const p of periods) if (!STD_PERIODS.includes(p)) SEEN_PERIODS.add(p);
  const logged = STD_PERIODS.filter((p) => hasNumbers(found.get(p))).length;
  return `<section class="card results-card">
    <div class="card-head">
      <h2>${icon('chart')}Results</h2>
      <div class="results-actions">
        ${v.status === 'Published' && v.youtube_id ? (v.youtube_connected
          ? `<button class="btn ghost sm" data-yt-pull="${v.id}">${icon('refresh')}Pull from YouTube</button>`
          : `<a class="btn ghost sm" href="/settings#youtube" title="Sign in to YouTube once, then numbers can be pulled here">${icon('youtube')}Connect YouTube to pull</a>`) : ''}
        <span class="results-badge">${resultsBadge(logged)}</span>
      </div>
    </div>
    <p class="muted small-note yt-pull-state" aria-live="polite"></p>
    <p class="muted small-note">The numbers you read off YouTube at each checkpoint; they feed <a href="/analytics">Analytics</a>. Three videos logged is a trend, one is an anecdote.</p>
    <div class="snap-list">${periods.map((p) => snapBlock(p, found.get(p), v.strategy?.measure || '', !!v.is_short)).join('')}</div>
    <form class="snap-add">
      <input name="period" placeholder="Add another checkpoint, e.g. 7d or 1 year…" autocomplete="off" maxlength="20" aria-label="Label for a new checkpoint" />
      <button class="btn ghost sm">${icon('plus')}Add checkpoint</button>
    </form>
  </section>`;
}

function snapBlock(period, m, measure, short = false) {
  const standard = STD_PERIODS.includes(period);
  const data = hasNumbers(m);
  const ph = measure ? `Measure: ${measure}` : 'What this checkpoint was for, in words';
  // This kind's fields, plus any other field that already holds a number, so nothing logged is hidden.
  const own = KIND_FIELDS[short ? 'short' : 'long'];
  const fields = [...own, ...METRIC_FIELDS.filter((f) => !own.includes(f) && m?.[f] != null)];
  return `<form class="snap-block${data ? ' has-data' : ''}" data-period="${esc(period)}" data-kind="${short ? 'short' : 'long'}">
    <div class="snap-head">
      <strong>${esc(period)}</strong>
      <span class="muted small">${esc(standard ? PERIOD_LABELS[period] : 'custom checkpoint')}</span>
      <span class="snap-state muted small"${data ? '' : ' hidden'}>${data ? (m.source === 'youtube' ? `${icon('youtube')}From YouTube · ${short ? 'engaged views, viewed vs. swiped and views to the long video' : 'impressions and CTR'} are typed from Studio` : `Last logged ${esc(timeAgo(m.noted_at))}`) : ''}</span>
      <span class="snap-saved muted small" aria-live="polite"></span>
      ${standard ? '' : `<button type="button" class="icon-action danger" data-del-snapshot="${esc(period)}" title="Remove this checkpoint" aria-label="Remove the ${esc(period)} checkpoint">${icon('trash')}</button>`}
    </div>
    <div class="snap-grid">
      ${fields.map((f) => `<label${METRIC_HINTS[f] ? ` title="${esc(METRIC_HINTS[f])}"` : ''}><span>${esc(metricLabel(f, short))}</span>
        <input name="${f}" type="number" step="any" min="0" inputmode="decimal" autocomplete="off"
          value="${esc(shownValue(f, m?.[f], short))}" placeholder="—" /></label>`).join('')}
    </div>
    <label class="snap-note"><span>Note</span>
      <textarea name="note" rows="2" placeholder="${esc(ph)}">${esc(m?.note ?? '')}</textarea></label>
  </form>`;
}

// Autosave, keyed per video + checkpoint. A pending edit is flushed before the page
// changes: the last keystrokes before a click elsewhere must not vanish quietly.
const pendingSaves = new Map();

function queueSave(key, body, run, delay = 900) {
  clearTimeout(pendingSaves.get(key)?.timer);
  const timer = setTimeout(() => { pendingSaves.delete(key); run(body); }, delay);
  pendingSaves.set(key, { body, run, timer });
}

function cancelSave(key) {
  clearTimeout(pendingSaves.get(key)?.timer);
  pendingSaves.delete(key);
}

function flushSaves() {
  const waiting = [...pendingSaves.values()];
  pendingSaves.clear();
  for (const e of waiting) clearTimeout(e.timer);
  return Promise.all(waiting.map((e) => e.run(e.body)));
}
window.addEventListener('routechange', flushSaves);

async function saveSnapshot(videoId, form, body) {
  const state = form.querySelector('.snap-saved');
  if (state) state.textContent = 'Saving…';
  try {
    const period = form.dataset.period;
    const { metrics } = await api(`/videos/${videoId}/metrics/${encodeURIComponent(period)}`, { method: 'PUT', body });
    patchSnapshot(form, metrics.find((row) => row.period === period));
  } catch (err) {
    // What they typed stays on screen; say what the server objected to instead of reloading over it.
    if (state) state.textContent = 'Not saved';
    toast(err.message, 'err');
  }
}

// Patch what changed rather than calling router(), which would blow away focus mid-typing.
function patchSnapshot(form, row) {
  const data = hasNumbers(row);
  form.classList.toggle('has-data', data);
  const state = form.querySelector('.snap-state');
  if (state) {
    state.hidden = !data;
    if (data) state.textContent = `Last logged ${timeAgo(row.noted_at)}`;
  }
  const saved = form.querySelector('.snap-saved');
  if (saved) saved.textContent = data || String(row?.note ?? '').trim() ? 'Saved just now' : 'Cleared';
  refreshResultsBadge(form.closest('.results-card'));
}

function refreshResultsBadge(card) {
  if (!card) return;
  const logged = [...card.querySelectorAll('.snap-block')]
    .filter((f) => STD_PERIODS.includes(f.dataset.period) && f.classList.contains('has-data')).length;
  const badge = card.querySelector('.results-badge');
  if (badge) badge.innerHTML = resultsBadge(logged);
}

function bindSnapshotBlock(v, form) {
  const key = `${v.id}:${form.dataset.period}`;
  const fields = () => {
    const body = { note: form.elements.note.value };
    const short = form.dataset.kind === 'short';
    for (const f of METRIC_FIELDS) {
      const raw = form.elements[f]?.value.trim() ?? '';
      // Seconds on screen, minutes on the server. A word stays a word, so the server can refuse it.
      body[f] = short && f === 'avd' && raw !== '' && Number.isFinite(Number(raw)) ? String(Number(raw) / 60) : raw;
    }
    return body;
  };
  const run = (body) => saveSnapshot(v.id, form, body);
  form.addEventListener('input', () => queueSave(key, fields(), run));
  form.addEventListener('submit', (e) => { e.preventDefault(); cancelSave(key); run(fields()); });
  // Enter in a number field saves this checkpoint; it must not submit and re-render the page.
  form.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
    e.preventDefault();
    cancelSave(key);
    run(fields());
  });
  form.querySelector('[data-del-snapshot]')?.addEventListener('click', async () => {
    const period = form.dataset.period;
    if (!confirm(`Remove the ${period} numbers for this video?`)) return;
    cancelSave(key);
    try {
      const card = form.closest('.results-card');
      await api(`/videos/${v.id}/metrics/${encodeURIComponent(period)}`, { method: 'DELETE' });
      form.remove();
      refreshResultsBadge(card);
      toast('Checkpoint removed');
    } catch (err) { toast(err.message, 'err'); }
  });
}

const PULL_STATE = {
  pulled: (r) => `${r.period}: pulled`,
  kept: (r) => `${r.period}: kept the numbers you typed`,
  not_ready: (r) => `${r.period}: YouTube has the full numbers from ${fmtDate(r.ready_on, { day: 'numeric', month: 'short' })}`,
  no_data: (r) => `${r.period}: YouTube has no numbers for it yet`,
};

async function pullFromYouTube(v, btn, overwrite = false) {
  const note = $('.yt-pull-state');
  btn.disabled = true;
  btn.classList.add('busy');
  note.textContent = 'Asking YouTube…';
  try {
    const r = await api(`/videos/${v.id}/youtube`, { method: 'POST', body: { overwrite } });
    const kept = r.results.some((x) => x.state === 'kept');
    const pulled = r.results.some((x) => x.state === 'pulled');
    if (kept && !overwrite && confirm(`Some checkpoints have numbers you typed in. Replace their views, likes, comments, watch time and subs with YouTube's? (The numbers YouTube doesn't send, and notes, stay.)`)) {
      return pullFromYouTube(v, btn, true);
    }
    toast(pulled ? 'Numbers pulled from YouTube' : 'Checked YouTube');
    await router();
    const n = $('.yt-pull-state');
    if (n) n.textContent = r.results.map((x) => PULL_STATE[x.state](x)).join(' · ');
  } catch (err) {
    note.textContent = '';
    toast(err.message, 'err');
    btn.disabled = false;
    btn.classList.remove('busy');
  }
}

function bindResults(v) {
  const card = $('.results-card');
  if (!card) return;
  card.querySelector('[data-yt-pull]')?.addEventListener('click', (e) => pullFromYouTube(v, e.currentTarget));
  card.querySelectorAll('.snap-block').forEach((form) => bindSnapshotBlock(v, form));
  const add = card.querySelector('.snap-add');
  add.addEventListener('submit', (e) => {
    e.preventDefault();
    const period = String(add.period.value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!PERIOD_RE.test(period)) { toast('Checkpoints are labelled like "48h" or "30 days"', 'err'); return; }
    const sel = `.snap-block[data-period="${CSS.escape(period)}"]`;
    if (card.querySelector(sel)) { toast(`The ${period} checkpoint is already on this page`, 'err'); return; }
    SEEN_PERIODS.add(period);
    card.querySelector('.snap-list').insertAdjacentHTML('beforeend', snapBlock(period, null, v.strategy?.measure || '', !!v.is_short));
    const form = card.querySelector(sel);
    bindSnapshotBlock(v, form);
    add.period.value = '';
    form.querySelector('input')?.focus();
  });
}

// ---------- strategy ----------

const strategyOptions = (selected, none) => `<option value="">${none}</option>` +
  STRATEGIES.map((s) => `<option value="${s.id}" ${s.id === selected ? 'selected' : ''}>${esc(s.name)}${s.goal ? ` — ${esc(s.goal)}` : ''}</option>`).join('');

const saveLine = (text) => `<span class="muted">${esc(text)}</span>`;

// The first step for every video: why it's made and who it's for. With no strategy yet the
// tab asks for one; after that it holds the answers, which save as you type.
function strategyCard(v) {
  if (!v.strategy) {
    return `<section class="card">
      <div class="card-head"><h2>Strategy</h2></div>
      <p class="muted small-note">Pick the strategy first: it sets the questions that scope this video, and adds its steps to the checklist.</p>
      <form id="scope-form" class="vd-form vd-scope-pick">
        <label>Main strategy
          <select name="strategy_id">${strategyOptions(null, 'Choose a strategy…')}</select></label>
        <label>Second strategy
          <select name="strategy2_id">${strategyOptions(v.strategy2?.id, 'None')}</select></label>
      </form>
    </section>`;
  }
  const open = openQuestions(v);
  return `<section class="card flush vd-strategy">
    <form id="scope-form" class="vd-form">
      ${v.scope.map((sc) => {
        const s = STRATEGIES.find((x) => x.id === sc.id) ?? sc;
        return `<div class="vd-scope">
          <div class="scope-head">
            <h2>${esc(sc.name)}</h2>
            ${sc.goal ? `<span class="goal-chip">${esc(sc.goal)}</span>` : ''}
            <span class="muted small">${sc.main ? 'Main strategy' : 'Second strategy'}</span>
          </div>
          ${s.summary ? `<p class="muted scope-summary">${esc(s.summary)}</p>` : ''}
          ${sc.questions.map((q) => `
            <label>${esc(q.text)}
              <textarea class="grow" name="q_${q.id}" rows="2">${esc(q.answer)}</textarea></label>`).join('')}
          ${s.measure ? `<p class="scope-measure">${icon('activity')}<span>Measure: ${esc(s.measure)}</span></p>` : ''}
        </div>`;
      }).join('')}
    </form>
    <div class="vd-foot">
      <span class="vd-save" id="scope-state" aria-live="polite">${saveLine(open ? `${open} to answer before it leaves Idea · saves as you type` : 'All answered · saves as you type')}</span>
      <button type="button" class="btn ghost sm" data-edit-video="${v.id}">Change strategies</button>
    </div>
  </section>`;
}

// ---------- brief ----------

const briefState = (complete, text) => `${complete
  ? `<span class="ok">${icon('check')}Complete</span>`
  : '<span class="warn">Needs who it’s for and the hook</span>'}<span class="muted"> · ${esc(text)}</span>`;

const titleList = (raw, current) => {
  const titles = raw.split('\n').map((t) => t.trim()).filter(Boolean);
  return titles.map((t) => `<li class="${t === current ? 'current' : ''}">
    ${t === current ? icon('check') : '<span class="i"></span>'}
    <span class="t">${esc(t)}</span><span class="len ${t.length > 70 ? 'over' : ''}">${t.length}/70</span>
    ${t === current ? '<span class="muted small">current title</span>' : `<button type="button" class="link" data-use-title="${esc(t)}">Use</button>`}</li>`).join('');
};
const keywordChips = (raw) => raw.split(',').map((k) => k.trim()).filter(Boolean).map((k) => `<span class="vd-kw">${esc(k)}</span>`).join('');

function briefCard(v) {
  const b = v.brief;
  const area = (key, label, ph, { req = false, rows = 2, wide = false } = {}) => `
    <label class="${wide ? 'vd-wide' : ''}"><span>${label}${req ? ' <em>required</em>' : ''}</span>
      <textarea class="grow" name="${key}" rows="${rows}" placeholder="${esc(ph)}">${esc(b[key])}</textarea></label>`;
  return `<section class="card brief-card">
    <div class="card-head"><h2>Brief</h2>
      <span class="vd-save" id="brief-state" aria-live="polite">${briefState(v.brief_complete, b.updated_at ? `saved ${timeAgo(b.updated_at)}` : 'saves as you type')}</span></div>
    <form id="brief-form" class="vd-form vd-brief">
      ${area('audience', 'Who it’s for', 'e.g. Mac developers who want to run models offline', { req: true, rows: 3 })}
      ${area('hook', 'Hook', 'The one line that makes them stay: the claim, question or result you open with', { req: true, rows: 3 })}
      <div class="vd-wide">
        <span class="vd-label">Title options</span>
        <ul class="vd-titles" id="title-list">${titleList(b.title_options, v.title)}</ul>
        <details class="vd-edit-titles" ${b.title_options.trim() ? '' : 'open'}>
          <summary>Edit the options</summary>
          <textarea class="grow" name="title_options" rows="3" aria-label="Title options, one per line" placeholder="One per line. Pick the final one before publishing.">${esc(b.title_options)}</textarea>
        </details>
      </div>
      ${area('thumbnail', 'Thumbnail or cover frame', 'What is on it: face, object, 2–4 words of text')}
      ${area('cta', 'Call to action', 'e.g. Watch the setup guide next')}
      <label class="vd-wide">Search keywords
        <input name="keywords" value="${esc(b.keywords)}" placeholder="Comma separated, e.g. local llm, ollama mac, qwen coding" autocomplete="off" />
        <span class="vd-kws" id="kw-list">${keywordChips(b.keywords)}</span></label>
      <label class="vd-wide vd-notes">Notes
        <textarea class="grow clamp" name="notes" rows="4" placeholder="Anything else: sources, sponsors, links">${esc(b.notes)}</textarea>
        <button type="button" class="link vd-notes-toggle" data-notes-toggle hidden>Show all</button></label>
    </form>
  </section>`;
}

// ---------- checklist & autosave ----------

let currentVideo = null;

function bindVideoDetail(v) {
  currentVideo = v;
  $('#skip-shorts')?.addEventListener('change', async (e) => {
    const skip = e.target.checked;
    try {
      await api(`/videos/${v.id}/shorts`, { method: 'PATCH', body: { skip } });
      toast(skip ? 'Shorts skipped for this video' : 'Shorts back on for this video');
      refreshDueBadge();
      router();
    } catch (err) { e.target.checked = !skip; toast(err.message, 'err'); }
  });

  // Strategy: picking one saves at once; answers save as you type.
  const scope = $('#scope-form');
  if (scope?.querySelector('select')) {
    scope.addEventListener('change', async () => {
      const fd = new FormData(scope);
      try {
        await api(`/videos/${v.id}/scope`, { method: 'PUT', body: { strategy_id: Number(fd.get('strategy_id')) || null, strategy2_id: Number(fd.get('strategy2_id')) || null } });
        toast('Strategy updated');
        router();
      } catch (err) { toast(err.message, 'err'); }
    });
  } else if (scope) {
    const state = $('#scope-state');
    scope.addEventListener('input', (e) => {
      if (e.target.tagName !== 'TEXTAREA') return;
      growOne(e.target);
      state.innerHTML = saveLine('Saving…');
      const answers = Object.fromEntries([...new FormData(scope)].map(([k, val]) => [k.slice(2), val]));
      queueSave(`scope:${v.id}`, { answers }, async (body) => {
        try {
          await api(`/videos/${v.id}/scope`, { method: 'PUT', body });
          const left = Object.values(body.answers).filter((a) => !String(a).trim()).length;
          if ($('#scope-state')) $('#scope-state').innerHTML = saveLine(left ? `Saved · ${left} to answer before it leaves Idea` : 'Saved · all answered');
          await refreshVideoProgress(v);
        } catch (err) {
          if ($('#scope-state')) $('#scope-state').innerHTML = saveLine('Not saved');
          toast(err.message, 'err');
        }
      });
    });
    scope.addEventListener('submit', (e) => e.preventDefault());
  }

  // Brief: saves as you type; the title list and keyword chips follow the fields.
  const form = $('#brief-form');
  let complete = v.brief_complete;
  form.addEventListener('submit', (e) => e.preventDefault());
  form.addEventListener('input', (e) => {
    if (e.target.tagName === 'TEXTAREA') growOne(e.target);
    if (e.target.name === 'title_options') $('#title-list').innerHTML = titleList(e.target.value, v.title);
    if (e.target.name === 'keywords') $('#kw-list').innerHTML = keywordChips(e.target.value);
    $('#brief-state').innerHTML = briefState(complete, 'saving…');
    queueSave(`brief:${v.id}`, Object.fromEntries(new FormData(form)), async (body) => {
      try {
        const saved = await api(`/videos/${v.id}/brief`, { method: 'PUT', body });
        const changed = saved.complete !== complete;
        complete = saved.complete;
        if ($('#brief-state')) $('#brief-state').innerHTML = briefState(complete, 'saved just now');
        if (changed) await refreshVideoProgress(v);
      } catch (err) {
        if ($('#brief-state')) $('#brief-state').innerHTML = briefState(complete, 'not saved');
        toast(err.message, 'err');
      }
    });
  });
  // Long notes start folded to a few lines.
  const notes = form.elements.notes;
  const toggle = form.querySelector('[data-notes-toggle]');
  const syncNotes = () => { toggle.hidden = notes.scrollHeight <= notes.clientHeight + 4 && notes.classList.contains('clamp'); };
  toggle.addEventListener('click', () => {
    notes.classList.toggle('clamp');
    toggle.textContent = notes.classList.contains('clamp') ? 'Show all' : 'Show less';
    growOne(notes);
  });
  new ResizeObserver(() => { if (notes.classList.contains('clamp')) syncNotes(); }).observe(notes);

  view.querySelectorAll('.vd-group').forEach((d) => d.addEventListener('toggle', () => {
    const open = new Set([...view.querySelectorAll('.vd-group[open]')].map((g) => g.dataset.stage));
    OPEN_STAGES.set(v.id, open);
  }));
  view.querySelectorAll('.cl-add').forEach((f) => f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = f.text.value.trim();
    if (!text) return;
    try {
      await api(`/videos/${f.dataset.addItem}/checklist`, { method: 'POST', body: { text, stage: f.dataset.stage } });
      await router();
      view.querySelector(`.cl-add[data-stage="${CSS.escape(f.dataset.stage)}"] input`)?.focus();
    } catch (err) { toast(err.message, 'err'); }
  }));
  view.querySelectorAll('[data-check-item]').forEach((cb) => cb.addEventListener('change', async () => {
    try {
      await api(`/checklist-items/${cb.dataset.checkItem}`, { method: 'PATCH', body: { done: cb.checked } });
      router();
    } catch (err) { toast(err.message, 'err'); cb.checked = !cb.checked; }
  }));
  bindResults(v);
  bindPromo(v);
}

async function updateVideo(v, changes) {
  return api(`/videos/${v.id}`, { method: 'PUT', body: {
    title: v.title, resources_path: v.resources_path, status: v.status,
    tag_ids: v.tags.map((t) => t.id), style_ids: v.styles.map((s) => s.id), ...changes,
  } });
}

// ---------- calendar ----------

const pad = (n) => String(n).padStart(2, '0');
const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseIso = (s) => new Date(s + 'T12:00:00');
const fmtDate = (s, opts = { weekday: 'short', day: 'numeric', month: 'short' }) => parseIso(s).toLocaleDateString(undefined, opts);
const shortBadge = (v) => (v.is_short ? '<span class="short-badge" title="Short">S</span>' : '');

function daysFromToday(iso) {
  const t = new Date(); t.setHours(12, 0, 0, 0);
  return Math.round((parseIso(iso) - t) / 86400000);
}
function relDay(iso) {
  const n = daysFromToday(iso);
  return n === 0 ? 'today' : n === 1 ? 'tomorrow' : n === -1 ? 'yesterday' : n > 0 ? `in ${n} days` : `${-n} days ago`;
}

function publishBadge(v) {
  if (!v.publish_date) return '<span class="muted">—</span>';
  const cls = v.status === 'Published' ? 'ok' : v.overdue ? 'late' : '';
  return `<span class="pub-date ${cls}" title="${v.overdue ? 'Past its publish date' : relDay(v.publish_date)}">${fmtDate(v.publish_date, { day: 'numeric', month: 'short' })}</span>`;
}

// The Calendar: a month grid or an agenda list (?view=agenda), filtered by type (?type=),
// with this week's goal, what's coming up and the unscheduled videos beside it.
// Drag a video onto a day to schedule it, or onto Not scheduled to clear its date.
const addDays = (iso, n) => { const d = parseIso(iso); d.setDate(d.getDate() + n); return isoDate(d); };
const mondayOf = (iso) => { const d = parseIso(iso); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return isoDate(d); };

async function renderCalendar() {
  const f = filtersFromAddress();
  const now = new Date();
  const [y, m] = (f.m || `${now.getFullYear()}-${now.getMonth() + 1}`).split('-').map(Number);
  const type = ['long', 'short'].includes(f.type) ? f.type : 'all';
  const mode = f.view === 'agenda' ? 'agenda' : 'month';
  const first = new Date(y, m - 1, 1, 12);
  const last = new Date(y, m, 0, 12);
  const start = mondayOf(isoDate(first));
  const end = addDays(mondayOf(isoDate(last)), 6);

  const data = await api(`/calendar?from=${start}&to=${end}`);
  const today = data.today;
  const soon = await api(`/calendar?from=${mondayOf(today)}&to=${addDays(today, 60)}`);
  const goal = data.settings;
  const ofType = (v) => type === 'all' || (type === 'short') === !!v.is_short;
  const overdue = data.overdue.filter(ofType), unscheduled = data.unscheduled.filter(ofType);
  const byDay = {};
  for (const v of data.videos) if (ofType(v)) (byDay[v.publish_date] ||= []).push(v);
  const weekCount = (videos, mon) => {
    const inWeek = videos.filter((v) => v.publish_date >= mon && v.publish_date <= addDays(mon, 6));
    const shorts = inWeek.filter((v) => v.is_short).length;
    return { long: inWeek.length - shorts, shorts };
  };
  const goalTone = (have, want) => (!want ? '' : have >= want ? 'met' : 'short');

  const monthParam = (d) => `${d.getFullYear()}-${d.getMonth() + 1}`;
  const link = (changes) => {
    const p = new URLSearchParams({ m: f.m || '', type, view: mode, ...changes });
    for (const [k, v] of [...p]) if (!v || (k === 'type' && v === 'all') || (k === 'view' && v === 'month')) p.delete(k);
    return `/calendar${p.size ? `?${p}` : ''}`;
  };
  const prev = monthParam(new Date(y, m - 2, 1)), next = monthParam(new Date(y, m, 1));
  const isThisMonth = y === now.getFullYear() && m === now.getMonth() + 1;

  // The line under the title.
  const inMonth = data.videos.filter((v) => ofType(v) && v.publish_date.slice(0, 7) === isoDate(first).slice(0, 7));
  const published = inMonth.filter((v) => v.status === 'Published').length;
  const upcoming = soon.videos.filter((v) => ofType(v) && v.status !== 'Published' && v.publish_date >= today);
  const nextUp = upcoming[0];
  const monthName = first.toLocaleDateString(undefined, { month: 'long' });
  const summary = [
    `${inMonth.length} planned in ${monthName}`,
    published ? `${published} published` : '',
    nextUp ? `next goes out <strong class="${daysFromToday(nextUp.publish_date) <= 1 ? 'soon' : ''}">${relDay(nextUp.publish_date)}</strong>` : '',
  ].filter(Boolean).join(' · ');

  const seg = (label, key, opts, cur) => `<div class="seg" role="group" aria-label="${label}">${opts.map(([k, text]) =>
    `<a href="${link({ [key]: k })}" ${k === cur ? ' aria-current="page"' : ''}>${text}</a>`).join('')}</div>`;

  view.innerHTML = `
    <header class="page-head">
      <div><h1>Calendar</h1><p class="sub"><span>${summary}</span></p></div>
      <button class="btn primary" data-new-video>${icon('plus')}New video</button>
    </header>
    <div class="cal-toolbar">
      <div class="cal-month-nav">
        <a class="btn ghost cal-arrow" href="${link({ m: prev })}" aria-label="Previous month" title="Previous month">${icon('chevronLeft')}</a>
        <a class="btn ghost cal-arrow" href="${link({ m: next })}" aria-label="Next month" title="Next month">${icon('chevronRight')}</a>
        <h2>${first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</h2>
        ${isThisMonth ? '' : `<a class="btn ghost sm" href="${link({ m: '' })}">Today</a>`}
      </div>
      <span class="grow"></span>
      ${seg('Type', 'type', [['all', 'All'], ['long', 'Videos'], ['short', 'Shorts']], type)}
      ${seg('View', 'view', [['month', 'Month'], ['agenda', 'Agenda']], mode)}
    </div>
    <div class="cal-layout">
      <div class="cal-main">${mode === 'agenda'
        ? calAgenda({ start, end, today, byDay, goal, data, weekCount, goalTone })
        : calMonth({ start, end, today, m, byDay, goal, data, weekCount, goalTone })}</div>
      <aside class="cal-side">
        ${calThisWeek(weekCount(soon.videos, mondayOf(today)), goal, today)}
        ${upcoming.length ? `<section class="card flush">
          <div class="vd-card-head"><h2>Coming up</h2></div>
          <ul class="cal-soon">${upcoming.slice(0, 5).map((v) => `<li><a href="${videoHref(v)}">
            <span class="${daysFromToday(v.publish_date) <= 1 ? 'soon' : ''}">${esc(calWhen(v.publish_date))}</span>
            <span class="t" title="${esc(v.title)}">${esc(v.title)}</span></a></li>`).join('')}</ul>
        </section>` : ''}
        ${overdue.length ? `<section class="card flush cal-overdue">
          <div class="vd-card-head"><h2 class="late-head">${icon('alert')}Overdue <span class="count">${overdue.length}</span></h2></div>
          <p class="muted small-note">Past their date and not published. Drag one to a new day.</p>
          <div class="cal-pile">${overdue.map((v) => calItem(v, { late: true })).join('')}</div>
        </section>` : ''}
        <section class="cal-unsched" data-drop-date="">
          ${unscheduled.length ? `<h2>${icon('calendar')}Not scheduled <span class="count">${unscheduled.length}</span></h2>
            <p class="muted small">Drag one onto a day.</p>
            <div class="cal-pile">${unscheduled.map((v) => calItem(v)).join('')}</div>`
          : `${icon('calendar', 'empty-ic')}<h2>Not scheduled</h2><p class="muted small">Every unpublished video has a date. Drop one here to clear its date.</p>`}
        </section>
      </aside>
    </div>`;
  bindCalendarDrag();
}

// "Today", "Tomorrow", else "Fri 11".
function calWhen(iso) {
  const n = daysFromToday(iso);
  return n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : fmtDate(iso, { weekday: 'short', day: 'numeric' });
}

function calItem(v, { late = v.overdue } = {}) {
  const tip = [v.title, v.status, late ? 'overdue' : '', v.parent ? `promotes “${v.parent.title}”` : '', v.link_warning ? `⚠ ${v.link_warning}` : ''].filter(Boolean).join(' · ');
  return `<a class="cal-item ${STATUS_CLASS[v.status]}${late ? ' late' : ''}${v.status === 'Published' ? ' pub' : ''}${v.link_warning ? ' link-warn' : ''}"
    href="${videoHref(v)}" draggable="true" data-drag-video="${v.id}" title="${esc(tip)}">
    <span class="cal-kind ${v.is_short ? 'short' : 'long'}">${late ? 'Late · ' : ''}${v.is_short ? 'Short' : 'Video'}</span>
    <span class="cal-title">${esc(v.title)}</span></a>`;
}

function calGoalCell(c, goal, goalTone) {
  return `<div class="cal-goal" title="Planned this week against your goal">
    <span class="${goalTone(c.long, goal.goal_long_per_week)}"><i class="dot"></i>${c.long}/${goal.goal_long_per_week}</span>
    <span class="${goalTone(c.shorts, goal.goal_shorts_per_week)}"><i class="sq"></i>${c.shorts}/${goal.goal_shorts_per_week}</span>
  </div>`;
}

function calMonth({ start, end, today, m, byDay, goal, data, weekCount, goalTone }) {
  let rows = '';
  for (let mon = start; mon <= end; mon = addDays(mon, 7)) {
    let cells = '';
    for (let i = 0; i < 7; i++) {
      const iso = addDays(mon, i);
      const d = parseIso(iso);
      const cls = [d.getMonth() !== m - 1 ? 'other' : '', iso === today ? 'today' : '', iso < today ? 'past' : ''].filter(Boolean).join(' ');
      cells += `<div class="cal-day ${cls}" data-drop-date="${iso}">
        <div class="cal-date"><span>${d.getDate()}</span>
          <button class="cal-add" data-new-video-on="${iso}" title="New video on ${fmtDate(iso)}" aria-label="New video on ${fmtDate(iso)}">${icon('plus')}</button></div>
        ${(byDay[iso] || []).map((v) => calItem(v)).join('')}
      </div>`;
    }
    rows += `<div class="cal-row">${calGoalCell(weekCount(data.videos, mon), goal, goalTone)}${cells}</div>`;
  }
  const g = `${goal.goal_long_per_week} video${goal.goal_long_per_week === 1 ? '' : 's'} + ${goal.goal_shorts_per_week} Short${goal.goal_shorts_per_week === 1 ? '' : 's'} a week`;
  return `<section class="card flush cal-card">
    <div class="cal-scroll"><div class="cal-grid">
      <div class="cal-row cal-head"><div>Goal</div>${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((n) => `<div>${n}</div>`).join('')}</div>
      ${rows}
    </div></div>
    <div class="cal-legend">
      <span><i class="dot"></i>Videos a week</span><span><i class="sq"></i>Shorts a week</span>
      <span>Goal: ${g} · <a href="/settings">Change</a></span>
      <span class="grow"></span><span>Drag a video to another day to move it.</span>
    </div>
  </section>`;
}

function calAgenda({ start, end, today, byDay, goal, data, weekCount, goalTone }) {
  const thisMon = mondayOf(today);
  const weeks = [];
  for (let mon = start; mon <= end; mon = addDays(mon, 7)) {
    const sun = addDays(mon, 6);
    const rows = Object.keys(byDay).filter((d) => d >= mon && d <= sun).sort().flatMap((d) => byDay[d]);
    const c = weekCount(data.videos, mon);
    const title = mon === thisMon ? 'This week' : mon === addDays(thisMon, 7) ? 'Next week' : mon === addDays(thisMon, -7) ? 'Last week' : `Week of ${fmtDate(mon, { day: 'numeric', month: 'short' })}`;
    const range = `${fmtDate(mon, { day: 'numeric', month: 'short' })} – ${fmtDate(sun, { day: 'numeric', month: 'short' })}`;
    weeks.push(`<section class="card flush cal-week-card${sun < today ? ' past' : ''}">
      <div class="cal-week-head" data-drop-date="${mon < today && today <= sun ? today : mon < today ? '' : mon}">
        <h2>${title}</h2><span class="muted">${range}</span><span class="grow"></span>
        <span class="cal-goal-text ${goalTone(c.long, goal.goal_long_per_week)}">Videos ${c.long}/${goal.goal_long_per_week}</span>
        <span class="cal-goal-text ${goalTone(c.shorts, goal.goal_shorts_per_week)}">Shorts ${c.shorts}/${goal.goal_shorts_per_week}</span>
      </div>
      ${rows.length ? `<ul class="vrows">${rows.map(videoRow).join('')}</ul>`
        : `<p class="cal-empty">Nothing planned. <button class="link" data-new-video-on="${mon < today ? today : mon}">Add a video</button></p>`}
    </section>`);
  }
  return weeks.join('');
}

function calThisWeek(c, goal, today) {
  const bar = (label, have, want) => `<div class="meter">
    <div class="meter-top"><span>${label}</span><strong>${have}<span class="muted">/${want}</span></strong></div>
    <div class="bar"><i style="width:${want ? Math.min(100, (have / want) * 100) : 0}%;background:${have >= want ? '#10b981' : '#f59e0b'}"></i></div></div>`;
  const left = Math.max(0, goal.goal_long_per_week - c.long) + Math.max(0, goal.goal_shorts_per_week - c.shorts);
  const mon = mondayOf(today);
  return `<section class="card flush">
    <div class="vd-card-head"><h2>This week <span class="count">${fmtDate(mon, { day: 'numeric', month: 'short' })} – ${fmtDate(addDays(mon, 6), { day: 'numeric', month: 'short' })}</span></h2></div>
    <div class="cal-meters">
      ${bar('Videos', c.long, goal.goal_long_per_week)}
      ${bar('Shorts', c.shorts, goal.goal_shorts_per_week)}
      <p class="${left ? 'warn-line' : 'ok-line'}">${left ? `${left} more to plan to hit the goal.` : 'On track this week.'}</p>
    </div>
  </section>`;
}

function bindCalendarDrag() {
  let dragging = null;
  view.querySelectorAll('[data-drag-video]').forEach((el) => {
    el.addEventListener('dragstart', (e) => {
      dragging = el.dataset.dragVideo;
      e.dataTransfer.setData('text/plain', dragging);
      e.dataTransfer.effectAllowed = 'move';
      el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => { el.classList.remove('dragging'); dragging = null; });
  });
  view.querySelectorAll('[data-drop-date]').forEach((zone) => {
    zone.addEventListener('dragover', (e) => { if (dragging) { e.preventDefault(); zone.classList.add('drop'); } });
    zone.addEventListener('dragleave', (e) => { if (!zone.contains(e.relatedTarget)) zone.classList.remove('drop'); });
    zone.addEventListener('drop', async (e) => {
      e.preventDefault();
      zone.classList.remove('drop');
      const id = e.dataTransfer.getData('text/plain') || dragging;
      if (!id) return;
      const date = zone.dataset.dropDate || null;
      try {
        await api(`/videos/${id}/schedule`, { method: 'PATCH', body: { publish_date: date } });
        toast(date ? `Scheduled for ${fmtDate(date)}` : 'Date cleared');
        router();
      } catch (err) { toast(err.message, 'err'); }
    });
  });
}

// ---------- analytics ----------

const AN_KINDS = ['long', 'short', 'all'];
const AN_DAYS = ['0', '30', '90', '180', '365'];
const KIND_LABEL = { long: 'long videos', short: 'Shorts', all: 'videos of any kind' };
const DAYS_LABEL = { 30: 'in the last 30 days', 90: 'in the last 90 days', 180: 'in the last 180 days', 365: 'in the last year' };

const num = (v, dp = 0) => (typeof v === 'number' && Number.isFinite(v)
  ? v.toLocaleString(undefined, { minimumFractionDigits: dp, maximumFractionDigits: dp })
  : '—');

// No baseline, no chip: never imply a comparison the numbers cannot support.
function deltaChip(value, base, dp = 0) {
  if (typeof value !== 'number' || typeof base !== 'number' || !base) return '';
  const pct = Math.round(((value - base) / base) * 100);
  const cls = Math.abs(pct) < 5 ? 'flat' : pct > 0 ? 'up' : 'down';
  return `<span class="delta ${cls}" title="Channel median is ${num(base, dp)}">${pct > 0 ? '+' : ''}${pct}%</span>`;
}

// A median over one or two videos is printed as a whisper, with the reason in its tooltip.
const thinWrap = (n, html) => n < MIN_SAMPLE
  ? `<span class="muted" title="Only ${n} video${n === 1 ? '' : 's'} — too few to read as a trend">${html}</span>`
  : html;

const thinNote = (n) => n >= MIN_SAMPLE ? ''
  : `<p class="muted small-note an-note">${icon('alert')}Only ${n} video${n === 1 ? ' has' : ' have'} numbers in this view — too few to read as a trend.</p>`;

async function renderAnalytics() {
  const f = filtersFromAddress();
  const period = f.period || 'best';
  const days = AN_DAYS.includes(f.days) ? f.days : '0';
  const kind = AN_KINDS.includes(f.kind) ? f.kind : 'long';
  const [a, lib] = await Promise.all([api(`/analytics?period=${encodeURIComponent(period)}&days=${days}&kind=${kind}`), api('/dashboard')]);
  const periods = [...new Set(['best', ...STD_PERIODS, ...SEEN_PERIODS, period])];
  view.innerHTML = `
    <header class="page-head">
      <div><h1>Analytics</h1><p class="sub">What the numbers you logged say about the channel. Shorts and videos are never ranked together.</p></div>
      <a class="btn ghost" href="/videos?results=open">${icon('chart')}Videos waiting for numbers</a>
    </header>
    <form class="vtoolbar" id="an-filters">
      <input type="hidden" name="kind" value="${kind}" />
      <input type="hidden" name="by" value="${AN_BY[f.by] ? f.by : ''}" />
      <div class="seg" role="group" aria-label="Kind of video">
        ${[['long', 'Videos'], ['short', 'Shorts'], ['all', 'Everything']]
          .map(([k, label]) => `<button type="button" data-an-kind="${k}" aria-pressed="${k === kind}">${label}</button>`).join('')}
      </div>
      <label class="vsort">Numbers from <select name="period" aria-label="Checkpoint">
        ${periods.map((p) => `<option value="${esc(p)}" ${p === period ? 'selected' : ''}>${esc(p === 'best' ? 'Best snapshot' : PERIOD_LABELS[p] || `Custom: ${p}`)}</option>`).join('')}
      </select></label>
      <label class="vsort">Published <select name="days" aria-label="Time range">
        ${AN_DAYS.map((d) => `<option value="${d}" ${d === days ? 'selected' : ''}>${d === '0' ? 'All time' : `Last ${d} days`}</option>`).join('')}
      </select></label>
    </form>
    ${a.count ? analyticsBody(a, AN_BY[f.by] ? f.by : 'strategy', lib) : analyticsEmpty(a, kind, days, period)}`;

  const form = $('#an-filters');
  const go = () => navigate(`/analytics?${new URLSearchParams([...new FormData(form)].filter(([, v]) => v))}`);
  form.addEventListener('change', go);
  form.querySelectorAll('[data-an-kind]').forEach((b) => b.addEventListener('click', () => { form.elements.kind.value = b.dataset.anKind; go(); }));
  // Compare by: switch the table in place and keep the choice in the address.
  view.querySelectorAll('[data-an-by]').forEach((b) => b.addEventListener('click', () => {
    const by = b.dataset.anBy;
    view.querySelectorAll('[data-an-by]').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
    view.querySelectorAll('[data-an-panel]').forEach((p) => { p.hidden = p.dataset.anPanel !== by; });
    form.elements.by.value = by === 'strategy' ? '' : by;
    const q = new URLSearchParams([...new FormData(form)].filter(([, v]) => v));
    history.replaceState(null, '', `/analytics${q.size ? `?${q}` : ''}`);
  }));
}

const AN_BY = { strategy: ['By strategy', 'target', 'by_strategy'], style: ['By style', 'palette', 'by_style'], tag: ['By tag', 'tag', 'by_tag'] };

// Shorts have no CTR; the share who watched instead of swiping away stands in its place.
const rateOf = (kind) => (kind === 'short' ? { key: 'swipe', tile: 'Median viewed vs. swiped', col: 'Viewed', title: 'Viewed vs. swiped away' } : { key: 'ctr', tile: 'Median CTR', col: 'CTR', title: 'Click-through rate' });

function analyticsBody(a, by, lib) {
  const ch = a.channel;
  const rate = rateOf(a.kind);
  const tiles = [
    ['chart', 'Videos counted', num(a.count)],
    ['eye', 'Median views', num(ch.views?.median)],
    ['target', rate.tile, `${num(ch[rate.key]?.median, 1)}%`],
    ['clock', 'Median watch time', `${num(ch.avd?.median, 2)} min`],
  ];
  return `
    <section class="stats">
      ${tiles.map(([ic, label, value]) => `<div class="stat"><span class="stat-ic">${icon(ic)}</span><span>${label}</span><strong>${value}</strong></div>`).join('')}
    </section>
    ${thinNote(a.count)}
    <div class="cal-layout an-layout">
      <div class="cal-main">
        <section class="card flush an-compare">
          <div class="vd-card-head">
            <h2>Compare by</h2>
            <div class="seg" role="tablist" aria-label="Compare by">${Object.entries(AN_BY).map(([k, [label, ic, key]]) =>
              `<button type="button" role="tab" data-an-by="${k}" aria-selected="${k === by}" aria-controls="an-panel-${k}">${icon(ic)}${label.replace('By ', '').replace(/^./, (c) => c.toUpperCase())} <span class="n">${a[key].length}</span></button>`).join('')}</div>
            <span class="grow"></span>
            <span class="muted small">median per video</span>
          </div>
          ${Object.entries(AN_BY).map(([k, [, , key]]) => `<div class="an-panel" role="tabpanel" id="an-panel-${k}" data-an-panel="${k}" ${k === by ? '' : 'hidden'}>
            ${rankTable(a[key], ch, k, a.kind)}</div>`).join('')}
        </section>
      </div>
      <aside class="cal-side an-side">
        ${titleCard('Best titles', 'zap', a.top)}
        ${titleCard('Lowest views', 'activity', a.bottom)}
        ${missingCard(a.missing)}
        ${libraryCard(lib)}
      </aside>
    </div>`;
}

// Rows arrive ranked by median views; the top one is the leader and is marked as such.
function rankTable(groups, channel, filter, kind) {
  const max = Math.max(0, ...groups.map((g) => g.stats.views?.median ?? 0));
  const rate = rateOf(kind);
  return groups.length ? `<div class="an-scroll"><table class="videos analytics-table">
      <thead><tr><th>Name</th><th class="num">n</th><th class="num">Views</th><th class="num" title="${rate.title}">${rate.col}</th><th class="num">AVD</th><th class="num">Subs/1k</th><th class="num">Comments/1k</th></tr></thead>
      <tbody>${groups.map((g, i) => rankRow(g, max, channel, filter, i === 0 && groups.length > 1, rate.key)).join('')}</tbody>
    </table></div>` : '<p class="cal-empty">Nothing logged for these yet.</p>';
}

function rankRow(g, max, channel, filter, lead, rateKey = 'ctr') {
  const s = g.stats;
  const views = s.views?.median;
  const cell = (v, dp, base = null, suffix = '') => `<td class="num">${thinWrap(g.n, num(v, dp) + suffix)}${deltaChip(v, base, dp)}</td>`;
  const width = max && views ? Math.max(4, Math.round((views / max) * 100)) : 0;
  return `<tr${lead ? ' class="lead"' : ''}>
    <td class="an-name">${g.color ? `<i class="an-dot" style="background:${esc(g.color)}"></i>` : ''}<a class="title-link" href="/videos?${filter}=${esc(String(g.id))}">${esc(g.name)}</a>
      ${g.format ? `<span class="n-chip">${g.format === 'short' ? 'Short' : 'Video'}</span> ` : ''}
      ${g.goal ? `<div class="muted small">${esc(g.goal)}</div>` : ''}</td>
    <td class="num"><span class="n-chip${g.n < MIN_SAMPLE ? ' thin' : ''}">${g.n}</span></td>
    <td class="num an-views">${thinWrap(g.n, `${num(views)}<span class="bar"><i style="width:${width}%"></i></span>`)}${deltaChip(views, channel.views?.median)}</td>
    ${cell(s[rateKey]?.median, 1, channel[rateKey]?.median, '%')}
    ${cell(s.avd?.median, 2)}
    ${cell(s.subs_per_1k?.median, 1)}
    ${cell(s.comments_per_1k?.median, 1)}
  </tr>`;
}

function titleCard(title, ic, list) {
  if (!list.length) return '';
  return `<section class="card flush">
    <div class="vd-card-head"><h2>${icon(ic)}${title}</h2></div>
    <ol class="an-rank">
      ${list.map((t, i) => `<li><a href="${videoHref(t)}">
        <span class="an-pos">${i + 1}</span>
        ${t.thumbnail_url ? `<img class="gr-thumb sm" src="${esc(t.thumbnail_url)}" alt="" loading="lazy" />` : `<span class="gr-thumb sm none">${icon('play')}</span>`}
        <span class="an-rank-main"><span class="t" title="${esc(t.title)}">${esc(t.title)}</span>
          <span class="muted small an-nums">${num(t.views)} views${t.ctr != null ? ` · ${num(t.ctr, 1)}%` : t.swipe != null ? ` · ${num(t.swipe, 1)}% viewed` : ''}${t.avd != null ? ` · ${num(t.avd, 2)} min` : ''}${t.strategy ? ` · ${esc(t.strategy)}` : ''}</span></span>
      </a></li>`).join('')}
    </ol>
  </section>`;
}

// How the whole library splits by tag and by style: counts of videos, not their numbers.
function libraryCard(d) {
  const tags = d.byTag.filter((t) => t.count).slice(0, 6);
  const styles = d.byStyle.filter((x) => x.count).sort((x, y) => y.count - x.count).slice(0, 6);
  if (!tags.length && !styles.length) return '';
  const max = Math.max(1, ...tags.map((t) => t.count), ...styles.map((x) => x.count));
  const bar = (href, label, n, color) => `<li><a href="${href}"><span class="bar-label">${label}</span>
    <span class="bar"><i style="width:${(n / max) * 100}%${color ? `;background:${esc(color)}` : ''}"></i></span><span class="bar-n">${n}</span></a></li>`;
  return `<section class="card flush">
    <div class="vd-card-head"><h2>${icon('layers')}Your library</h2><span class="count">${d.total} videos</span></div>
    ${tags.length ? `<p class="lib-label">Tags</p><ul class="bars lib-bars">${tags.map((t) => bar(`/videos?tag=${t.id}`, `<span class="vtag" style="--c:${esc(t.color)}">${esc(t.name)}</span>`, t.count, t.color)).join('')}</ul>` : ''}
    ${styles.length ? `<p class="lib-label">Styles</p><ul class="bars lib-bars">${styles.map((x) => bar(`/videos?style=${x.id}`, esc(x.name), x.count)).join('')}</ul>` : ''}
  </section>`;
}

function missingCard(missing) {
  if (!missing.length) return '';
  return `<section class="card flush an-missing">
    <div class="vd-card-head"><h2 class="late-head">${icon('alert')}Waiting for numbers <span class="count">${missing.length}</span></h2><a class="link" href="/videos?results=open">All</a></div>
    <p class="muted small-note">Published with nothing logged yet. Fill its Results card so Analytics can rank it.</p>
    <ul class="an-wait">
      ${missing.slice(0, 6).map((m) => `<li><a href="${videoHref(m)}">
        <span class="an-rank-main"><span class="t" title="${esc(m.title)}">${esc(m.title)}</span>
          <span class="muted small">${m.publish_date ? esc(fmtDate(m.publish_date, { day: 'numeric', month: 'short' })) : 'no date'}</span></span>
        <span class="log-hint">${icon('chart')}Log</span></a></li>`).join('')}
    </ul>
    ${missing.length > 6 ? `<p class="muted small an-more">+${missing.length - 6} more</p>` : ''}
  </section>`;
}

function analyticsEmpty(a, kind, days, period) {
  const scope = [KIND_LABEL[kind], period !== 'best' && `at the ${period} checkpoint`, DAYS_LABEL[days]].filter(Boolean).join(' ');
  return `<section class="card">
    <div class="empty">
      ${icon('chart', 'empty-ic')}
      <p>Nothing logged for ${esc(scope)}, so there is nothing to rank.</p>
      <p class="muted small">Numbers go on a video's own page: open it and fill the <strong>Results</strong> card — once at 48 hours, once at 30 days.</p>
      <a class="btn primary" href="/videos?results=open">${icon('chart')}Log numbers</a>
    </div>
  </section>${missingCard(a.missing)}`;
}

// ---------- settings ----------

async function renderSettings() {
  let goal, promo, yt;
  [TEMPLATES, goal, promo, AI_PROVIDERS, yt] = await Promise.all([api('/checklist-templates'), api('/settings'), api('/promo-settings'), api('/ai/providers'), api('/youtube')]);
  const appliesText = (t) => t.applies_to === 'all' ? 'All videos'
    : `${t.applies_to === 'with_tag' ? 'Only videos tagged' : 'Videos not tagged'} ${t.tag_name ? tagChip({ name: t.tag_name, color: t.tag_color }) : '<span class="warn">(tag deleted)</span>'}`;
  view.innerHTML = `
    <header class="page-head">
      <div><h1>Settings</h1><p class="sub">Your posting goal, promotion, YouTube and checklists.</p></div>
    </header>

    ${HOSTED_UI ? accountCard() : ''}

    <section class="card">
      <h2>${icon('target')}Posting goal</h2>
      <form class="goal-form" id="goal-form">
        <label>Videos per week <input type="number" name="goal_long_per_week" min="0" max="50" value="${goal.goal_long_per_week}" /></label>
        <label>Shorts per week <input type="number" name="goal_shorts_per_week" min="0" max="50" value="${goal.goal_shorts_per_week}" /></label>
        <label>Shorts per video <input type="number" name="shorts_per_video" min="0" max="50" value="${goal.shorts_per_video}" /></label>
        <label>Shorts are videos tagged
          <select name="shorts_tag_id"><option value="">(none)</option>
            ${TAGS.map((t) => `<option value="${t.id}" ${t.id === goal.shorts_tag_id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
          </select></label>
        <button class="btn primary">Save goal</button>
      </form>
      <p class="muted small-note goal-note">The Calendar checks each week against this, and the Dashboard warns when the next two weeks fall short. "Shorts per video" is how many Shorts you aim to cut from each full-length video.</p>
    </section>

    ${promoSettingsCard(promo)}

    ${youtubeCard(yt)}

    ${HOSTED_UI ? hostedAiCard(AI_PROVIDERS) : ''}

    <section class="card">
      <div class="card-head">
        <h2>${icon('checklist')}Checklists</h2>
        <button class="btn primary sm" data-new-template>${icon('plus')}New checklist</button>
      </div>
      <p class="muted small-note">Each checklist is copied onto every matching video, grouped under the stage it belongs to. Tag rules let Shorts and regular videos get different lists.</p>
      ${TEMPLATES.length ? `<ul class="template-list">
        ${TEMPLATES.map((t) => `
          <li>
            <div class="tpl-main">
              <div class="tpl-title"><strong>${esc(t.name)}</strong> <span class="status ${STATUS_CLASS[t.stage]}">${esc(t.stage)}</span></div>
              <div class="muted small tpl-meta">${appliesText(t)} · ${t.items.length} item${t.items.length === 1 ? '' : 's'} · on ${t.video_count} video${t.video_count === 1 ? '' : 's'}</div>
              <div class="tpl-items muted small">${t.items.map(esc).join(' · ')}</div>
            </div>
            <div class="row-actions">
              <button class="icon-action" data-edit-template="${t.id}" title="Edit" aria-label="Edit">${icon('edit')}</button>
              <button class="icon-action danger" data-delete-template="${t.id}" title="Delete" aria-label="Delete">${icon('trash')}</button>
            </div>
          </li>`).join('')}
      </ul>` : '<p class="muted">No checklists yet.</p>'}
    </section>

    ${IS_ADMIN ? `<section class="card admin-pointer"><p>${icon('shield')}Styles, tags, strategies${HOSTED_UI ? ', the assistant\'s model and people' : ' and AI providers'} are in <a href="/admin">Admin</a>.</p></section>` : ''}`;

  $('#goal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/settings', { method: 'PUT', body: Object.fromEntries(new FormData(e.target)) });
      toast('Goal saved');
      router();
    } catch (err) { toast(err.message, 'err'); }
  });

  bindPromoSettings();
  bindAiSettings();
}

// ---------- shared lists (shown in Admin) ----------

function tagsCard() {
  return `
    <section class="card">
      <h2>${icon('tag')}Tags</h2>
      <form class="tag-form" id="tag-form">
        <input type="color" name="color" value="${randomColor()}" aria-label="Tag colour" />
        <input name="name" placeholder="New tag name, e.g. Livestream" maxlength="50" required autocomplete="off" />
        <button class="btn primary">Add tag</button>
      </form>
      <ul class="tag-list" id="tag-list">
        ${TAGS.map((t) => `
          <li data-tag-row="${t.id}">
            <input type="color" value="${esc(t.color)}" data-field="color" aria-label="Colour for ${esc(t.name)}" />
            <input value="${esc(t.name)}" data-field="name" maxlength="50" aria-label="Tag name" />
            <span class="muted nowrap">${t.video_count} video${t.video_count === 1 ? '' : 's'}</span>
            <button class="btn primary sm" data-save-tag="${t.id}" hidden>${icon('check')}Save</button>
            <button class="icon-action danger" data-delete-tag="${t.id}" title="Delete tag" aria-label="Delete tag">${icon('trash')}</button>
          </li>`).join('') || '<li class="muted">No tags yet.</li>'}
      </ul>
    </section>`;
}

function bindTagsCard() {
  $('#tag-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/tags', { method: 'POST', body: { name: fd.get('name'), color: fd.get('color') } });
      toast('Tag added');
      router();
    } catch (err) { toast(err.message, 'err'); }
  });

  $('#tag-list').addEventListener('input', (e) => {
    const row = e.target.closest('[data-tag-row]');
    if (row) row.querySelector('[data-save-tag]').hidden = false;
  });
  $('#tag-list').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); e.target.closest('[data-tag-row]')?.querySelector('[data-save-tag]').click(); }
  });
}

function strategiesCard() {
  return `
    <section class="card">
      <div class="card-head">
        <h2>${icon('target')}Strategies</h2>
        <button class="btn primary sm" data-new-strategy>${icon('plus')}New strategy</button>
      </div>
      <p class="muted small-note">Why a video is made and who it's for. Each video picks a main strategy and an optional second one; their questions scope the video before it leaves Idea, and their steps are added to its checklist.</p>
      ${STRATEGIES.length ? `<ul class="template-list strategy-list">
        ${STRATEGIES.map((s) => `
          <li>
            <div class="tpl-main">
              <div class="tpl-title"><strong>${esc(s.name)}</strong>${s.goal ? ` <span class="goal-chip">${esc(s.goal)}</span>` : ''}</div>
              ${s.summary ? `<div class="muted small">${esc(s.summary)}</div>` : ''}
              <div class="muted small tpl-meta">${s.questions.length} question${s.questions.length === 1 ? '' : 's'} · ${s.items.length} step${s.items.length === 1 ? '' : 's'} · on ${s.video_count} video${s.video_count === 1 ? '' : 's'}${s.measure ? ` · Measure: ${esc(s.measure)}` : ''}</div>
            </div>
            <div class="tpl-actions">
              <button class="icon-action" data-edit-strategy="${s.id}" title="Edit" aria-label="Edit">${icon('edit')}</button>
              <button class="icon-action danger" data-delete-strategy="${s.id}" title="Delete" aria-label="Delete">${icon('trash')}</button>
            </div>
          </li>`).join('')}
      </ul>` : '<p class="muted">No strategies yet.</p>'}
    </section>`;
}

function stylesCard() {
  return `
    <section class="card">
      <h2>${icon('palette')}Styles</h2>
      <p class="muted small-note">A style is a theme saved as a JSON file, with a preview video showing what it looks like.</p>
      ${groupStyles(STYLES).map((grp) => `
        <div class="style-group">
          <div class="card-head">
            <h3>${grp.label} <span class="count">${grp.items.length}</span></h3>
            <button class="btn ghost sm" data-new-style="${grp.key}">${icon('plus')}New ${grp.key === 'short' ? 'Shorts' : 'video'} style</button>
          </div>
          ${grp.items.length
            ? `<div class="style-grid">${grp.items.map((s) => styleCard(s, { manage: true })).join('')}</div>`
            : `<p class="muted empty-group">No ${grp.label.toLowerCase()} styles yet.</p>`}
        </div>`).join('')}
    </section>`;
}

function styleCard(s, { manage }) {
  return `<article class="style-card">
    <div class="style-media" data-preview-style="${s.id}">${videoPlayer(s.preview_url, { controls: false })}</div>
    <div class="style-body">
      <div class="style-title"><h3>${esc(s.name)}</h3>${swatches(s.theme)}</div>
      ${s.theme_error ? '<p class="warn">JSON file is missing or invalid</p>' : ''}
      <p class="muted small-note"><code>${esc(s.json_file)}</code> · ${s.video_count} video${s.video_count === 1 ? '' : 's'}</p>
      <div class="style-actions">
        <button class="btn ghost sm" data-preview-style="${s.id}">${icon('eye')}Preview</button>
        ${manage ? `
          <button class="btn ghost sm" data-edit-style="${s.id}">${icon('edit')}Edit</button>
          ${HOSTED_UI ? '' : `<button class="btn ghost sm" data-reveal-style="${s.id}" title="Show the JSON file in Finder">${icon('file')}Show file</button>`}
          <button class="btn ghost sm danger" data-delete-style="${s.id}" title="Delete" aria-label="Delete">${icon('trash')}</button>` : ''}
      </div>
    </div>
  </article>`;
}

const STYLE_GROUPS = [['video', 'Videos'], ['short', 'Shorts']];
const groupStyles = (list) => STYLE_GROUPS.map(([key, label]) => ({ key, label, items: list.filter((s) => (s.format || 'video') === key) }));

const randomColor = () => '#' + [0, 0, 0].map(() => (80 + Math.floor(Math.random() * 150)).toString(16).padStart(2, '0')).join('');

// ---------- video dialog ----------

const videoDialog = $('#video-dialog');
const videoForm = $('#video-form');
let editingVideoId = null;

function syncParentField() {
  const shortTag = SETTINGS.shorts_tag_id;
  const checked = [...videoForm.querySelectorAll('[name=tag_ids]:checked')].some((cb) => Number(cb.value) === shortTag);
  $('#parent-wrap').hidden = !checked;
}
videoForm.addEventListener('change', (e) => { if (e.target.name === 'tag_ids') syncParentField(); });

// When YouTube is connected, offer the channel's uploads so a link is one pick, not a copy-paste.
async function fillUploadPicker(video) {
  const wrap = $('#yt-pick-wrap');
  const pick = $('#yt-pick');
  wrap.hidden = true;
  try {
    const yt = await api('/youtube');
    if (!yt.connected) return;
    wrap.hidden = false;
    pick.innerHTML = '<option value="">Loading your uploads…</option>';
    const ups = await api('/youtube/uploads');
    const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const want = norm(video?.title ?? videoForm.title.value);
    pick.innerHTML = '<option value="">— Pick a video —</option>' + ups.map((u) => {
      const mine = video && u.linked_to === video.title;
      const taken = u.linked_to && !mine;
      const guess = !video?.youtube_id && want && norm(u.title) === want;
      return `<option value="${esc(u.id)}" ${mine || guess ? 'selected' : ''} ${taken ? 'disabled' : ''}>${esc(u.title)}${u.published_at ? ` · ${fmtDate(u.published_at.slice(0, 10), { day: 'numeric', month: 'short' })}` : ''}${taken ? ' (linked)' : ''}</option>`;
    }).join('');
    // Same title on the channel: fill the link in, but only into an empty field.
    if (!videoForm.youtube_url.value && pick.value) videoForm.youtube_url.value = `https://youtu.be/${pick.value}`;
  } catch (err) {
    pick.innerHTML = `<option value="">Could not load uploads: ${esc(err.message)}</option>`;
  }
}
$('#yt-pick').addEventListener('change', (e) => { if (e.target.value) videoForm.youtube_url.value = `https://youtu.be/${e.target.value}`; });

async function openVideoDialog(video = null, defaults = {}) {
  editingVideoId = video?.id ?? null;
  $('#video-dialog-title').textContent = video ? 'Edit video' : 'New video';
  $('#video-form-error').textContent = '';
  videoForm.title.value = video?.title ?? '';
  videoForm.resources_path.value = video?.resources_path ?? '';
  videoForm.youtube_url.value = video?.youtube_url ?? '';
  fillUploadPicker(video);
  videoForm.publish_date.value = video?.publish_date ?? defaults.publish_date ?? '';
  videoForm.status.innerHTML = STATUSES.map((s) => `<option ${s === (video?.status ?? 'Idea') ? 'selected' : ''}>${esc(s)}</option>`).join('');
  videoForm.strategy_id.innerHTML = strategyOptions(video?.strategy?.id ?? defaults.strategy_id, 'Choose a strategy…');
  videoForm.strategy2_id.innerHTML = strategyOptions(video?.strategy2?.id, 'None');

  const selTags = new Set(video?.tags.map((t) => t.id) ?? defaults.tag_ids ?? []);
  $('#tag-picker').innerHTML = TAGS.map((t) => `
    <label class="pick" style="--c:${esc(t.color)}">
      <input type="checkbox" name="tag_ids" value="${t.id}" ${selTags.has(t.id) ? 'checked' : ''} />
      <span>${esc(t.name)}</span>
    </label>`).join('');
  $('#tag-picker-empty').hidden = TAGS.length > 0;

  const selStyles = new Set(video?.styles.map((s) => s.id));
  $('#style-picker').innerHTML = groupStyles(STYLES).filter((grp) => grp.items.length).map((grp) => `
    <div class="pick-group-label">${grp.label}</div>
    ${grp.items.map((s) => `
    <label class="pick-style">
      <input type="checkbox" name="style_ids" value="${s.id}" ${selStyles.has(s.id) ? 'checked' : ''} />
      <span class="thumb">${s.preview_url ? `<video src="${esc(s.preview_url)}#t=0.5" muted preload="metadata"></video>` : ''}</span>
      <span class="pick-name">${esc(s.name)} ${swatches(s.theme)}</span>
    </label>`).join('')}`).join('');
  $('#style-picker-empty').hidden = STYLES.length > 0;

  // "Promotes" is for Shorts only: list full-length videos to link to.
  const others = (await api('/videos')).filter((x) => !x.is_short && x.id !== video?.id);
  const parentId = video?.parent_id ?? defaults.parent_id ?? '';
  videoForm.parent_id.innerHTML = '<option value="">— Not linked —</option>' + others.map((x) =>
    `<option value="${x.id}" ${x.id === parentId ? 'selected' : ''}>${esc(x.title)}${x.publish_date ? ` · ${fmtDate(x.publish_date, { day: 'numeric', month: 'short' })}` : ''}</option>`).join('');
  syncParentField();
  if (defaults.title && !video) videoForm.title.value = defaults.title;

  videoDialog.showModal();
  videoForm.title.focus();
}

videoForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(videoForm);
  const body = {
    title: fd.get('title'),
    resources_path: fd.get('resources_path'),
    youtube_url: fd.get('youtube_url'),
    status: fd.get('status'),
    publish_date: fd.get('publish_date') || null,
    parent_id: $('#parent-wrap').hidden ? null : (Number(fd.get('parent_id')) || null),
    strategy_id: Number(fd.get('strategy_id')) || null,
    strategy2_id: Number(fd.get('strategy2_id')) || null,
    tag_ids: fd.getAll('tag_ids').map(Number),
    style_ids: fd.getAll('style_ids').map(Number),
  };
  try {
    const saved = editingVideoId
      ? await api(`/videos/${editingVideoId}`, { method: 'PUT', body })
      : await api('/videos', { method: 'POST', body });
    videoDialog.close();
    toast(editingVideoId ? 'Video saved' : 'Video created');
    if (!editingVideoId) navigate(videoHref(saved));
    else router();
  } catch (err) {
    $('#video-form-error').textContent = err.message;
  }
});

// ---------- checklist template dialog ----------

const templateDialog = $('#template-dialog');
const templateForm = $('#template-form');
let editingTemplate = null;

function syncTemplateTagField() {
  const needsTag = templateForm.applies_to.value !== 'all';
  $('#template-tag-wrap').hidden = !needsTag;
  templateForm.tag_id.required = needsTag;
}
templateForm.applies_to.addEventListener('change', syncTemplateTagField);

function openTemplateDialog(t = null) {
  editingTemplate = t;
  templateForm.reset();
  $('#template-dialog-title').textContent = t ? 'Edit checklist' : 'New checklist';
  $('#template-form-error').textContent = '';
  templateForm.stage.innerHTML = STATUSES.map((s) => `<option ${s === (t?.stage ?? 'Editing') ? 'selected' : ''}>${esc(s)}</option>`).join('');
  templateForm.tag_id.innerHTML = '<option value="">Choose a tag…</option>' +
    TAGS.map((tg) => `<option value="${tg.id}" ${tg.id === t?.tag_id ? 'selected' : ''}>${esc(tg.name)}</option>`).join('');
  templateForm.name.value = t?.name ?? '';
  templateForm.applies_to.value = t?.applies_to ?? 'all';
  templateForm.items.value = t ? t.items.join('\n') : '';
  syncTemplateTagField();
  templateDialog.showModal();
  templateForm.name.focus();
}

templateForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(templateForm));
  try {
    if (editingTemplate) await api(`/checklist-templates/${editingTemplate.id}`, { method: 'PUT', body });
    else await api('/checklist-templates', { method: 'POST', body });
    templateDialog.close();
    toast('Checklist saved');
    router();
  } catch (err) { $('#template-form-error').textContent = err.message; }
});

// ---------- strategy dialog ----------

const strategyDialog = $('#strategy-dialog');
const strategyForm = $('#strategy-form');
let editingStrategy = null;

function openStrategyDialog(s = null) {
  editingStrategy = s;
  strategyForm.reset();
  $('#strategy-dialog-title').textContent = s ? 'Edit strategy' : 'New strategy';
  $('#strategy-form-error').textContent = '';
  for (const f of ['name', 'goal', 'summary', 'measure']) strategyForm[f].value = s?.[f] ?? '';
  strategyForm.questions.value = s ? s.questions.map((q) => q.text).join('\n') : '';
  $('#strategy-steps').innerHTML = STATUSES.map((st) => `
    <label><span class="status ${STATUS_CLASS[st]}">${esc(st)}</span>
      <textarea name="steps_${esc(st)}" rows="2" placeholder="One step per line">${esc((s?.items ?? []).filter((i) => i.stage === st).map((i) => i.text).join('\n'))}</textarea>
    </label>`).join('');
  strategyDialog.showModal();
  strategyForm.name.focus();
}

strategyForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(strategyForm);
  const lines = (v) => String(v ?? '').split('\n').map((x) => x.trim()).filter(Boolean);
  const body = {
    name: fd.get('name'), goal: fd.get('goal'), summary: fd.get('summary'), measure: fd.get('measure'),
    questions: lines(fd.get('questions')),
    items: STATUSES.flatMap((st) => lines(fd.get(`steps_${st}`)).map((text) => ({ stage: st, text }))),
  };
  try {
    if (editingStrategy) await api(`/strategies/${editingStrategy.id}`, { method: 'PUT', body });
    else await api('/strategies', { method: 'POST', body });
    strategyDialog.close();
    toast('Strategy saved');
    router();
  } catch (err) { $('#strategy-form-error').textContent = err.message; }
});

// ---------- style dialog ----------

const styleDialog = $('#style-dialog');
const styleForm = $('#style-form');
let editingStyle = null;

const THEME_TEMPLATE = {
  colors: { primary: '#ff0050', secondary: '#00f2ea', background: '#0b0b0f', text: '#ffffff' },
  fonts: { heading: 'Montserrat ExtraBold', body: 'Inter' },
  captions: { position: 'bottom', animation: 'pop', highlight: '#ffe600' },
  transitions: ['whip-pan', 'glitch'],
  music: '',
};

function openStyleDialog(style = null, format = 'video') {
  editingStyle = style;
  styleForm.reset();
  $('#style-dialog-title').textContent = style ? 'Edit style' : 'New style';
  $('#style-form-error').textContent = '';
  $('#style-upload-progress').hidden = true;
  styleForm.name.value = style?.name ?? '';
  styleForm.format.value = style?.format ?? format;
  styleForm.theme.value = JSON.stringify(style ? (style.theme ?? {}) : THEME_TEMPLATE, null, 2);
  $('#style-preview-current').innerHTML = style?.preview_url ? videoPlayer(style.preview_url) : '';
  $('#style-preview-remove-wrap').hidden = !style?.preview_url;
  $('#style-preview-label').textContent = style?.preview_url
    ? 'Replace with another video file…'
    : 'Choose a video file (mp4, webm, mov — up to 500 MB)';
  styleDialog.showModal();
  styleForm.name.focus();
}

styleForm.preview.addEventListener('change', () => {
  const file = styleForm.preview.files[0];
  if (!file) return;
  $('#style-preview-label').textContent = `${file.name} (${(file.size / 1048576).toFixed(1)} MB)`;
  $('#style-preview-current').innerHTML = videoPlayer(URL.createObjectURL(file));
});

$('#style-import').addEventListener('click', () => $('#style-import-file').click());
$('#style-import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    let parsed = JSON.parse(await file.text());
    // Accept either a bare theme or a full style file ({ name, theme }).
    if (parsed && typeof parsed.theme === 'object' && !Array.isArray(parsed.theme)) {
      if (!styleForm.name.value && parsed.name) styleForm.name.value = parsed.name;
      parsed = parsed.theme;
    }
    styleForm.theme.value = JSON.stringify(parsed, null, 2);
    if (!styleForm.name.value) styleForm.name.value = file.name.replace(/\.json$/i, '').replace(/[-_]+/g, ' ');
    $('#style-form-error').textContent = '';
  } catch (err) {
    $('#style-form-error').textContent = `That file isn't valid JSON: ${err.message}`;
  }
  e.target.value = '';
});

$('#style-format').addEventListener('click', () => {
  try {
    styleForm.theme.value = JSON.stringify(JSON.parse(styleForm.theme.value || '{}'), null, 2);
    $('#style-form-error').textContent = '';
  } catch (err) { $('#style-form-error').textContent = `Invalid JSON: ${err.message}`; }
});

function uploadPreview(styleId, file) {
  return new Promise((resolve, reject) => {
    const bar = $('#style-upload-progress');
    bar.hidden = false;
    bar.value = 0;
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/styles/${styleId}/preview`);
    xhr.setRequestHeader('Content-Type', file.type || 'video/mp4');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) bar.value = (e.loaded / e.total) * 100; };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch {}
      xhr.status < 300 ? resolve(data) : reject(new Error(data.error || `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error('Upload failed'));
    xhr.send(file);
  });
}

styleForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#style-form-error');
  err.textContent = '';
  let theme;
  try { theme = JSON.parse(styleForm.theme.value || '{}'); }
  catch (x) { err.textContent = `Theme is not valid JSON: ${x.message}`; return; }
  if (!theme || typeof theme !== 'object' || Array.isArray(theme)) { err.textContent = 'Theme must be a JSON object ({ … })'; return; }

  const submit = styleForm.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    const body = { name: styleForm.name.value, format: styleForm.format.value, theme };
    const saved = editingStyle
      ? await api(`/styles/${editingStyle.id}`, { method: 'PUT', body })
      : await api('/styles', { method: 'POST', body });
    editingStyle = saved; // so a failed upload retry updates instead of duplicating
    const file = styleForm.preview.files[0];
    if (file) await uploadPreview(saved.id, file);
    else if (styleForm.remove_preview.checked) await api(`/styles/${saved.id}/preview`, { method: 'DELETE' });
    styleDialog.close();
    toast('Style saved');
    router();
  } catch (x) {
    err.textContent = x.message;
  } finally {
    submit.disabled = false;
  }
});

// ---------- preview dialog ----------

const previewDialog = $('#preview-dialog');
async function openPreview(styleId) {
  const s = STYLES.find((x) => x.id === Number(styleId)) || (await api(`/styles/${styleId}`));
  $('#preview-dialog-title').innerHTML = `${esc(s.name)} ${swatches(s.theme)}`;
  $('#preview-dialog-video').innerHTML = videoPlayer(s.preview_url, { autoplay: true });
  $('#preview-dialog-json').textContent = s.theme_error ? 'JSON file is missing or invalid.' : JSON.stringify(s.theme, null, 2);
  previewDialog.showModal();
}
previewDialog.addEventListener('close', () => ($('#preview-dialog-video').innerHTML = ''));

// ---------- global click handling ----------

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-new-video],[data-edit-video],[data-delete-video],[data-open-folder],[data-new-style],[data-edit-style],[data-delete-style],[data-reveal-style],[data-preview-style],[data-save-tag],[data-delete-tag],[data-close],[data-set-status],[data-use-title],[data-delete-item],[data-new-template],[data-edit-template],[data-delete-template],[data-new-strategy],[data-edit-strategy],[data-delete-strategy],[data-new-video-on],[data-new-short-for]');
  if (!el) return;
  const d = el.dataset;
  try {
    if ('close' in d) el.closest('dialog').close();
    else if (d.setStatus) {
      await updateVideo(currentVideo, { status: d.setStatus });
      toast(`Moved to ${d.setStatus}`);
      router();
    }
    else if ('useTitle' in d) {
      await updateVideo(currentVideo, { title: d.useTitle });
      toast('Title updated');
      router();
    }
    else if (d.deleteItem) {
      await api(`/checklist-items/${d.deleteItem}`, { method: 'DELETE' });
      router();
    }
    else if ('newStrategy' in d) { await loadLookups(); openStrategyDialog(); }
    else if (d.editStrategy) { await loadLookups(); openStrategyDialog(STRATEGIES.find((s) => s.id === Number(d.editStrategy))); }
    else if (d.deleteStrategy) {
      const s = STRATEGIES.find((x) => x.id === Number(d.deleteStrategy));
      const used = s?.video_count ? ` ${s.video_count} video${s.video_count === 1 ? ' uses' : 's use'} it; their answers to its questions and its unticked steps are removed.` : '';
      if (!confirm(`Delete the strategy "${s?.name}"?${used}`)) return;
      await api(`/strategies/${d.deleteStrategy}`, { method: 'DELETE' });
      toast('Strategy deleted');
      router();
    }
    else if ('newTemplate' in d) openTemplateDialog();
    else if (d.editTemplate) openTemplateDialog(TEMPLATES.find((t) => t.id === Number(d.editTemplate)));
    else if (d.deleteTemplate) {
      const t = TEMPLATES.find((x) => x.id === Number(d.deleteTemplate));
      if (!confirm(`Delete the checklist "${t?.name}"? Videos keep the items they already have.`)) return;
      await api(`/checklist-templates/${d.deleteTemplate}`, { method: 'DELETE' });
      toast('Checklist deleted');
      router();
    }
    else if ('newVideo' in d) { await loadLookups(); openVideoDialog(); }
    else if (d.newShortFor) {
      await loadLookups();
      openVideoDialog(null, { title: `${d.shortTitle || currentVideo.title} (Short)`, tag_ids: [SETTINGS.shorts_tag_id], parent_id: Number(d.newShortFor) });
    }
    else if (d.newVideoOn) { e.preventDefault(); await loadLookups(); openVideoDialog(null, { publish_date: d.newVideoOn }); }
    else if (d.editVideo) { await loadLookups(); openVideoDialog(await api(`/videos/${d.editVideo}`)); }
    else if (d.deleteVideo) {
      if (!confirm('Delete this video project? Its resources folder on disk is not touched.')) return;
      await api(`/videos/${d.deleteVideo}`, { method: 'DELETE' });
      toast('Video deleted');
      if (location.pathname.startsWith('/videos/')) navigate('/videos'); else router();
    }
    else if (d.openFolder) { await api(`/videos/${d.openFolder}/open`, { method: 'POST' }); toast('Opened in Finder'); }
    else if ('newStyle' in d) openStyleDialog(null, d.newStyle || 'video');
    else if (d.editStyle) openStyleDialog(await api(`/styles/${d.editStyle}`));
    else if (d.revealStyle) { await api(`/styles/${d.revealStyle}/reveal`, { method: 'POST' }); }
    else if (d.deleteStyle) {
      const s = STYLES.find((x) => x.id === Number(d.deleteStyle));
      const used = s?.video_count ? ` It is used by ${s.video_count} video${s.video_count === 1 ? '' : 's'}.` : '';
      if (!confirm(`Delete the style "${s?.name}"? Its JSON file and preview video will be removed.${used}`)) return;
      await api(`/styles/${d.deleteStyle}`, { method: 'DELETE' });
      toast('Style deleted');
      router();
    }
    else if (d.previewStyle) { e.preventDefault(); await openPreview(d.previewStyle); }
    else if (d.saveTag) {
      const row = el.closest('[data-tag-row]');
      await api(`/tags/${d.saveTag}`, { method: 'PUT', body: {
        name: row.querySelector('[data-field=name]').value,
        color: row.querySelector('[data-field=color]').value,
      } });
      toast('Tag saved');
      router();
    }
    else if (d.deleteTag) {
      const t = TAGS.find((x) => x.id === Number(d.deleteTag));
      const used = t?.video_count ? ` It will be removed from ${t.video_count} video${t.video_count === 1 ? '' : 's'}.` : '';
      if (!confirm(`Delete the tag "${t?.name}"?${used}`)) return;
      await api(`/tags/${d.deleteTag}`, { method: 'DELETE' });
      toast('Tag deleted');
      router();
    }
  } catch (err) {
    toast(err.message, 'err');
  }
});

// Play style previews on hover in the grids.
document.addEventListener('mouseover', (e) => {
  const v = e.target.closest('.style-media')?.querySelector('video');
  if (v && v.paused) v.play().catch(() => {});
});
document.addEventListener('mouseout', (e) => {
  const media = e.target.closest('.style-media');
  if (media && !media.contains(e.relatedTarget)) media.querySelector('video')?.pause();
});

// Close dialogs on backdrop click.
document.querySelectorAll('dialog').forEach((dlg) =>
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); }));

// ---------- growth: promotion, reminders and reach ----------

const KIND_ICON = { promo: 'megaphone', shorts: 'scissors', publish: 'upload', results: 'chart' };
const LEVEL_LABEL = { fix: 'Fix', tip: 'Tip', good: 'Working' };
let PROMO = { platforms: [], all_platforms: {} };

const platformChip = (key, name) => key ? `<span class="plat plat-${esc(key)}">${esc(name || key)}</span>` : '';
const dueLabel = (iso) => {
  const n = daysFromToday(iso);
  return `<span class="pub-date ${n < 0 ? 'late' : n === 0 ? 'today' : ''}" title="${esc(fmtDate(iso))}">${n < 0 ? `${-n}d late` : esc(relDay(iso))}</span>`;
};

// One thing to do: what, for which video, when; promotion posts can be ticked off right here.
function dueRow(i, { showVideo = true } = {}) {
  return `<li class="due-row ${i.overdue ? 'is-late' : ''}">
    ${dueLabel(i.due)}
    <span class="due-ic">${icon(KIND_ICON[i.kind] || 'zap')}</span>
    <span class="due-main">
      <span class="due-text">${platformChip(i.platform, i.platform_name)}${esc(i.text)}</span>
      ${showVideo ? `<a class="due-video" href="${videoHref({ slug: i.slug, id: i.video_id })}">${i.is_short ? '<span class="short-badge">S</span>' : ''}${esc(i.video_title)}</a>` : ''}
    </span>
    ${i.task_id
      ? `<span class="due-actions">
          <button class="btn ghost sm done-btn" data-promo-state="${i.task_id}" data-state="done">${icon('check')}Done</button>
          <button class="btn ghost sm" data-promo-state="${i.task_id}" data-state="skipped" title="Not doing this one">Skip</button></span>`
      : `<a class="btn ghost sm" href="${videoHref({ slug: i.slug, id: i.video_id })}">Open</a>`}
  </li>`;
}

// The sidebar badge: how many things are due today or late.
async function refreshDueBadge() {
  try {
    const { items } = await api('/due');
    const el = $('#due-badge');
    if (el) { el.textContent = items.length; el.hidden = !items.length; }
    // The same count on the mobile top bar, where the sidebar is tucked away.
    const m = $('#mobile-due');
    if (m) { $('#mobile-due-badge').textContent = items.length; m.hidden = !items.length; m.setAttribute('aria-label', `Growth: ${items.length} due`); }
  } catch { /* the badge is a nicety */ }
}

function adviceList(advice) {
  if (!advice.length) return '<p class="muted">Nothing to fix right now.</p>';
  return `<ul class="advice">${advice.map((a) => `<li class="adv-${a.level}">
    <span class="adv-tag">${esc(LEVEL_LABEL[a.level])} · ${esc(a.area)}</span><span>${esc(a.text)}</span></li>`).join('')}</ul>`;
}

const levelClass = (v, low, good, higherIsBetter = true) => v == null || low == null ? ''
  : higherIsBetter ? (v < low ? 'bad' : good != null && v >= good ? 'good' : '') : '';

const VERDICT_CLASS = { 'On track': 'ok', 'Needs work': 'warn', 'No numbers': 'warn', 'Too early': '' };
const growThumb = (v, cls = 'gr-thumb') => v.thumbnail_url
  ? `<img class="${cls}" src="${esc(v.thumbnail_url)}" alt="" loading="lazy" />`
  : `<span class="${cls} none">${icon(v.is_short ? 'scissors' : 'play')}</span>`;

// Due items, one group per video in the order the first of each is due.
function dueGroups(items) {
  const groups = new Map();
  for (const i of items) {
    if (!groups.has(i.video_id)) groups.set(i.video_id, { id: i.video_id, slug: i.slug, title: i.video_title, is_short: i.is_short, thumbnail_url: i.thumbnail_url, items: [] });
    groups.get(i.video_id).items.push(i);
  }
  return [...groups.values()];
}

function dueGroup(gr) {
  const late = gr.items.filter((i) => i.overdue).length;
  const href = videoHref({ slug: gr.slug, id: gr.id });
  return `<section class="gr-group">
    <header class="gr-group-head">
      <a href="${href}" tabindex="-1" aria-hidden="true">${growThumb(gr, 'gr-thumb sm')}</a>
      <a class="gr-group-title" href="${href}">${gr.is_short ? '<span class="short-badge">S</span>' : ''}<span>${esc(gr.title)}</span></a>
      ${late ? `<span class="badge late">${late} late</span>` : ''}
      <span class="count">${gr.items.length} to do</span>
    </header>
    <ul class="due-list">${gr.items.map((i) => dueRow(i, { showVideo: false })).join('')}</ul>
  </section>`;
}

// One row per published video in the table; a click opens its advice underneath.
function growthRow(p, bench) {
  const b = bench[p.is_short ? 'short' : 'long'];
  const m = p.metrics || {};
  const cell = (v, cls = '') => `<td class="n ${cls}">${v == null ? '<span class="muted">—</span>' : esc(v)}</td>`;
  const pct = (v, dp = 0) => (v == null ? null : `${num(v, dp)}%`);
  const shorts = p.is_short ? '<span class="muted">—</span>'
    : p.shorts.skipped ? '<span class="muted">skipped</span>'
    : `<span class="prep ${p.shorts.have >= p.shorts.want ? 'ok' : 'warn'}">${p.shorts.have}/${p.shorts.want}</span>`;
  const posts = !p.promo.total ? '<span class="muted">—</span>'
    : `<span class="prep ${p.promo.overdue ? 'warn' : p.promo.done === p.promo.total ? 'ok' : ''}" title="${p.promo.overdue ? `${p.promo.overdue} late` : ''}">${p.promo.done}/${p.promo.total}${p.promo.overdue ? ` · ${p.promo.overdue} late` : ''}</span>`;
  // Late posts already show in the Posts column and the to-do list above.
  const advice = p.advice.filter((a) => a.area !== 'Promotion');
  const fixes = advice.filter((a) => a.level === 'fix').length;
  return `<tr class="gr-row" data-gr-row="${p.id}">
      <td class="gr-video">
        <a href="${videoHref(p)}" tabindex="-1" aria-hidden="true">${growThumb(p)}</a>
        <div><a class="title-link" href="${videoHref(p)}">${p.is_short ? '<span class="short-badge">S</span>' : ''}${esc(p.title)}</a>
          <div class="muted small">${p.publish_date ? esc(fmtDate(p.publish_date, { day: 'numeric', month: 'short' })) : '—'} · ${p.days_live}d live${p.metrics ? ` · ${esc(p.metrics.period)}` : ''}</div></div>
      </td>
      ${cell(m.views != null ? num(m.views) : null)}
      ${cell(p.vs_median != null ? `${num(p.vs_median, 1)}×` : null, p.vs_median == null ? '' : p.vs_median >= 1.2 ? 'good' : p.vs_median <= 0.6 ? 'bad' : '')}
      ${cell(m.impressions != null ? num(m.impressions) : null)}
      ${p.is_short ? cell(pct(m.swipe, 1), levelClass(m.swipe, b.swipeLow, b.swipeGood)) : cell(pct(m.ctr, 1), levelClass(m.ctr, b.ctrLow, b.ctrGood))}
      ${cell(pct(m.apv), levelClass(m.apv, b.apvLow, b.apvGood))}
      ${cell(m.subs != null ? num(m.subs) : null)}
      <td class="n">${shorts}</td>
      <td class="n">${posts}</td>
      <td><span class="badge ${VERDICT_CLASS[p.verdict] || ''}">${esc(p.verdict)}</span></td>
      <td class="gr-toggle-cell"><button class="icon-action gr-toggle" data-gr-toggle aria-expanded="false" aria-label="Show advice for ${esc(p.title)}" title="${fixes ? `${fixes} to fix` : 'Advice'}">
        ${fixes ? `<span class="gr-fixes">${fixes}</span>` : ''}${icon('chevron')}</button></td>
    </tr>
    <tr class="gr-advice" hidden><td colspan="11">${adviceList(advice)}</td></tr>`;
}

function growthTable(videos, g, type) {
  const head = `<thead><tr><th>Video</th><th class="n">Views</th><th class="n" title="Views compared with your usual for this kind">vs usual</th>
    <th class="n">Impr.</th><th class="n" title="Click-through rate. For Shorts: viewed vs. swiped away">CTR</th><th class="n">% viewed</th><th class="n">Subs</th><th class="n">Shorts</th><th class="n">Posts</th><th>Verdict</th><th></th></tr></thead>`;
  const kind = (short) => videos.filter((v) => v.is_short === short);
  const body = (label, rows) => !rows.length ? '' : `<tbody>
    ${type === 'all' ? `<tr class="gr-kind"><th colspan="11">${label} <span class="count">${rows.length}</span></th></tr>` : ''}
    ${rows.map((p) => growthRow(p, g.bench)).join('')}</tbody>`;
  return `<section class="card flush gr-table-card">
    <div class="vd-card-head"><h2>${icon('trending')}How each video is doing <span class="count">${videos.length}</span></h2><a class="link" href="/analytics">Analytics ${icon('arrowRight')}</a></div>
    ${videos.length ? `<div class="gr-scroll"><table class="gr-table">${head}${body('Videos', kind(false))}${body('Shorts', kind(true))}</table></div>
      <p class="muted small-note gr-foot">Numbers from each video's Results. Impressions, CTR and % viewed come from YouTube Studio (for Shorts, the CTR column shows viewed vs. swiped away); with them the advice can tell a thumbnail problem from a hook or reach problem. "vs usual" starts once three videos of a kind are logged.</p>`
      : '<p class="cal-empty">Nothing published yet.</p>'}
  </section>`;
}

function growthSide({ nowItems, later, videos, g }) {
  const late = nowItems.filter((i) => i.overdue).length;
  const today = nowItems.length - late;
  const posts = videos.reduce((a, v) => ({ done: a.done + v.promo.done, total: a.total + v.promo.total }), { done: 0, total: 0 });
  const stat = (n, label, cls = '') => `<div class="gr-stat ${cls}"><strong>${n}</strong><span>${label}</span></div>`;

  // Open posts in the next 14 days, by platform.
  const byPlat = {};
  for (const i of [...nowItems, ...later]) if (i.kind === 'promo' && i.platform) (byPlat[i.platform] ||= { name: i.platform_name, n: 0 }).n++;
  const plats = Object.entries(byPlat).sort((a, b) => b[1].n - a[1].n);

  // Videos with the most to fix first.
  const needy = videos
    .map((v) => ({ v, fixes: v.advice.filter((a) => a.level === 'fix' && a.area !== 'Promotion') }))
    .filter((x) => x.fixes.length)
    .sort((a, b) => b.fixes.length - a.fixes.length)
    .slice(0, 5);

  return `<aside class="cal-side gr-side">
    <section class="card flush">
      <div class="vd-card-head"><h2>At a glance</h2></div>
      <div class="gr-stats">
        ${stat(late, 'late', late ? 'bad' : '')}
        ${stat(today, 'due today', today ? 'soon' : '')}
        ${stat(later.length, 'next 14 days')}
        ${stat(g.done_this_week, 'posts done this week', g.done_this_week ? 'good' : '')}
      </div>
      ${posts.total ? `<div class="cal-meters"><div class="meter">
        <div class="meter-top"><span>Promotion posts</span><strong>${posts.done}<span class="muted">/${posts.total}</span></strong></div>
        <div class="bar"><i style="width:${(posts.done / posts.total) * 100}%;background:${posts.done >= posts.total ? '#10b981' : 'var(--accent)'}"></i></div></div></div>` : ''}
    </section>
    ${plats.length ? `<section class="card flush">
      <div class="vd-card-head"><h2>${icon('megaphone')}Where to post</h2><span class="count">14 days</span></div>
      <ul class="gr-plats">${plats.map(([k, p]) => `<li>${platformChip(k, p.name)}<span class="n">${p.n}</span></li>`).join('')}</ul>
    </section>` : ''}
    ${needy.length ? `<section class="card flush">
      <div class="vd-card-head"><h2>${icon('alert')}Needs a fix</h2></div>
      <ul class="gr-needy">${needy.map(({ v, fixes }) => `<li><a href="${videoHref(v)}">
        <span class="t">${v.is_short ? '<span class="short-badge">S</span>' : ''}${esc(v.title)}</span>
        <span class="muted small">${fixes.map((a) => esc(a.area)).join(' · ')}</span></a></li>`).join('')}</ul>
    </section>` : `<section class="card flush"><p class="cal-empty ok-line">${icon('checkCircle')} Nothing to fix on your published videos.</p></section>`}
  </aside>`;
}

async function renderGrowth() {
  const f = filtersFromAddress();
  const type = ['long', 'short'].includes(f.type) ? f.type : 'all';
  const [due, soon, g] = await Promise.all([api('/due'), api('/due?days=14'), api('/growth')]);
  const ofType = (x) => type === 'all' || (type === 'short') === !!x.is_short;
  const nowItems = due.items.filter(ofType);
  const later = soon.items.filter((i) => i.due > due.today && ofType(i));
  const videos = g.videos.filter(ofType);
  // With nothing due now, open on what is coming instead of an empty list.
  const when = f.when === 'soon' || f.when === 'now' ? f.when : nowItems.length || !later.length ? 'now' : 'soon';
  const items = when === 'now' ? nowItems : later;

  const link = (changes) => {
    const p = new URLSearchParams({ when: f.when || '', type, ...changes });
    for (const [k, v] of [...p]) if (!v || (k === 'type' && v === 'all')) p.delete(k);
    return `/growth${p.size ? `?${p}` : ''}`;
  };
  const seg = (label, key, opts, cur) => `<div class="seg" role="group" aria-label="${label}">${opts.map(([k, text]) =>
    `<a href="${link({ [key]: k })}" ${k === cur ? ' aria-current="page"' : ''}>${text}</a>`).join('')}</div>`;
  const late = nowItems.filter((i) => i.overdue).length;

  view.innerHTML = `
    <header class="page-head">
      <div><h1>Growth</h1><p class="sub"><span>${[
        late ? `<strong class="late">${late} late</strong>` : '',
        nowItems.length - late ? `${nowItems.length - late} due today` : late ? '' : 'Nothing due today',
        later.length ? `${later.length} in the next 14 days` : '',
        videos.length ? `${videos.length} published to review` : '',
      ].filter(Boolean).join(' · ')}</span></p></div>
      <button class="btn ghost" data-check-reminders>${icon('bell')}Remind me now</button>
    </header>
    <div class="cal-toolbar">
      ${seg('When', 'when', [['now', `Due now <span class="n">${nowItems.length}</span>`], ['soon', `Next 14 days <span class="n">${later.length}</span>`]], when)}
      <span class="grow"></span>
      ${seg('Type', 'type', [['all', 'All'], ['long', 'Videos'], ['short', 'Shorts']], type)}
    </div>
    <div class="cal-layout gr-layout">
      <div class="cal-main">
        <section class="card flush gr-todo">
          ${items.length ? dueGroups(items).map(dueGroup).join('')
            : when === 'now'
              ? `<p class="cal-empty ok-line">${icon('checkCircle')} Nothing due today or late.${later.length ? ` <a href="${link({ when: 'soon' })}">See the next 14 days</a>` : ''}</p>`
              : '<p class="cal-empty">Nothing due in the next 14 days.</p>'}
        </section>
      </div>
      ${growthSide({ nowItems, later, videos, g })}
    </div>
    ${growthTable(videos, g, type)}`;

  view.querySelectorAll('[data-gr-row]').forEach((tr) => {
    const btn = tr.querySelector('[data-gr-toggle]');
    const open = () => {
      const adv = tr.nextElementSibling;
      adv.hidden = !adv.hidden;
      btn.setAttribute('aria-expanded', String(!adv.hidden));
      tr.classList.toggle('open', !adv.hidden);
    };
    btn.addEventListener('click', open);
    tr.addEventListener('click', (e) => { if (!e.target.closest('a, button')) open(); });
  });
}

// ---------- promotion on a video's page ----------

function promoCard(v) {
  const tasks = v.promo || [];
  const p = v.promo_progress || { total: 0, done: 0 };
  const waiting = v.status === 'Idea' || !v.publish_date;
  const opts = Object.entries(PROMO.all_platforms).map(([k, n]) => `<option value="${esc(k)}">${esc(n)}</option>`).join('');
  return `<section class="card promo-card">
    <div class="card-head">
      <h2>${icon('megaphone')}Promotion ${p.total ? `<span class="count">${p.done}/${p.total}</span>` : ''}</h2>
      <a class="muted small" href="/settings">Platforms</a>
    </div>
    ${waiting && !tasks.length ? `<p class="muted">The posting plan appears once this video is past Idea and has a publish date. Each post is dated from the publish day, and you get a reminder when it is due.</p>` : ''}
    ${tasks.length ? `<ul class="promo-list">${tasks.map((t) => `
      <li class="promo-item state-${esc(t.state)}">
        <input type="checkbox" data-promo-toggle="${t.id}" ${t.state === 'done' ? 'checked' : ''} ${t.state === 'skipped' ? 'disabled' : ''} aria-label="Done" />
        <span class="promo-when">${t.due ? (t.state === 'open' ? dueLabel(t.due) : `<span class="pub-date">${esc(fmtDate(t.due, { day: 'numeric', month: 'short' }))}</span>`) : '<span class="muted">no date</span>'}</span>
        <span class="promo-text">${platformChip(t.platform, t.platform_name)}${esc(t.text)}
          ${t.state === 'skipped' ? '<span class="muted small">(skipped)</span>' : ''}
          ${t.post_url ? `<a class="small" href="${esc(t.post_url)}" target="_blank" rel="noopener">${icon('link')}post</a>` : ''}</span>
        <span class="promo-actions">
          ${t.state === 'done' ? `<button class="icon-action" data-promo-link="${t.id}" title="Save the link to the post" aria-label="Save link">${icon('link')}</button>` : ''}
          ${t.state === 'skipped'
            ? `<button class="btn ghost sm" data-promo-state="${t.id}" data-state="open">Undo</button>`
            : `<button class="icon-action danger" data-promo-delete="${t.id}" title="${t.plan_key ? 'Skip' : 'Remove'}" aria-label="Remove">${icon('x')}</button>`}
        </span>
      </li>`).join('')}</ul>` : ''}
    <form class="promo-add" data-promo-add="${v.id}">
      <select name="platform" aria-label="Platform"><option value="">Any platform</option>${opts}</select>
      <input name="text" placeholder="Add a post, e.g. Share in r/LocalLLaMA" maxlength="300" required autocomplete="off" />
      <input type="date" name="due_date" aria-label="Due date" />
      <button class="btn ghost sm">${icon('plus')}Add</button>
    </form>
  </section>`;
}

async function adviceCard(v) {
  if (v.status !== 'Published') return '';
  const a = await api(`/videos/${v.id}/advice`);
  if (!a) return '';
  return `<section class="card">
    <div class="card-head"><h2>${icon('trending')}How to widen its reach</h2><span class="badge ${a.verdict === 'On track' ? 'ok' : a.verdict === 'Too early' ? '' : 'warn'}">${esc(a.verdict)}</span></div>
    ${adviceList(a.advice)}
  </section>`;
}

function bindPromo(v) {
  view.querySelectorAll('[data-promo-toggle]').forEach((cb) => cb.addEventListener('change', async () => {
    try { await api(`/promo/${cb.dataset.promoToggle}`, { method: 'PATCH', body: { state: cb.checked ? 'done' : 'open' } }); router(); }
    catch (err) { toast(err.message, 'err'); cb.checked = !cb.checked; }
  }));
  view.querySelector('[data-promo-add]')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    try { await api(`/videos/${v.id}/promo`, { method: 'POST', body }); toast('Post added'); router(); }
    catch (err) { toast(err.message, 'err'); }
  });
}

// ---------- promotion settings ----------

function promoSettingsCard(s) {
  return `<section class="card">
    <h2>${icon('bell')}Promotion & reminders</h2>
    <form id="promo-settings-form" class="promo-settings">
      <fieldset><legend>Platforms you post on</legend>
        <div class="plat-picks">${Object.entries(s.all_platforms).map(([k, n]) => `
          <label class="inline-check"><input type="checkbox" name="platforms" value="${esc(k)}" ${s.platforms.includes(k) ? 'checked' : ''} /> ${esc(n)}</label>`).join('')}</div>
      </fieldset>
      <div class="goal-form">
        ${HOSTED_UI ? '' : `<label class="inline-check"><input type="checkbox" name="notify_enabled" ${s.notify_enabled ? 'checked' : ''} /> Show Mac notifications</label>
        <label>From <select name="notify_hour">${Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${h === s.notify_hour ? 'selected' : ''}>${pad(h)}:00</option>`).join('')}</select></label>`}
        <button class="btn primary">Save</button>
        ${HOSTED_UI ? '' : '<button type="button" class="btn ghost" data-test-notify>Send a test</button>'}
      </div>
    </form>
    <p class="muted small-note goal-note">${HOSTED_UI ? 'Each video past Idea with a publish date gets a posting plan dated from its publish day. Everything due shows on the Growth page. Switching a platform off removes its posts that are not done yet.' : ''}</p>
    <p class="muted small-note goal-note" ${HOSTED_UI ? 'hidden' : ''}>Each video past Idea with a publish date gets a posting plan dated from its publish day. While Cutlist is running it checks every five minutes and, from the hour above, shows one notification a day for anything due: posts, Shorts to cut, videos to publish and numbers to log. Switching a platform off removes its posts that are not done yet.</p>
  </section>`;
}

function bindPromoSettings() {
  $('#promo-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/promo-settings', { method: 'PUT', body: { platforms: fd.getAll('platforms'), notify_enabled: fd.has('notify_enabled'), notify_hour: Number(fd.get('notify_hour')) } });
      toast('Promotion settings saved');
      router();
    } catch (err) { toast(err.message, 'err'); }
  });
}

// Promotion actions that can appear on any page.
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-promo-state],[data-promo-delete],[data-promo-link],[data-test-notify],[data-check-reminders]');
  if (!el) return;
  const d = el.dataset;
  try {
    if (d.promoState) {
      await api(`/promo/${d.promoState}`, { method: 'PATCH', body: { state: d.state } });
      toast(d.state === 'done' ? 'Nice, ticked off' : d.state === 'skipped' ? 'Skipped' : 'Back on the list');
      router();
    } else if (d.promoDelete) {
      await api(`/promo/${d.promoDelete}`, { method: 'DELETE' });
      router();
    } else if (d.promoLink) {
      const url = prompt('Link to the post (so you can find it later):');
      if (url === null) return;
      await api(`/promo/${d.promoLink}`, { method: 'PATCH', body: { post_url: url } });
      toast('Link saved');
      router();
    } else if ('testNotify' in d) {
      const r = await api('/notify/test', { method: 'POST' });
      toast(r.ok ? 'Sent. If nothing showed, allow notifications for Script Editor in System Settings.' : 'Notifications only work on a Mac', r.ok ? 'ok' : 'err');
    } else if ('checkReminders' in d) {
      const r = await api('/notify/check', { method: 'POST' });
      toast(r.sent ? `Sent a reminder for ${r.sent} item${r.sent === 1 ? '' : 's'}` : 'Nothing new to remind you about today');
    }
  } catch (err) { toast(err.message, 'err'); }
});

// ---------- AI providers (Settings) ----------

let AI_PROVIDERS = [];

// ---------- account (hosted) ----------

function accountCard() {
  const u = ME.user;
  return `<section class="card account-card">
    <h2>${icon('settings')}Account</h2>
    <div class="account-rows">
      <div><span class="muted small">Signed in as</span><strong>${esc(u.name || u.email)}</strong> <span class="muted">${esc(u.email)}</span>
        ${u.verified ? '<span class="goal-chip ok-chip">' + icon('check') + 'Confirmed</span>' : '<span class="goal-chip warn-chip">Not confirmed</span> <button class="link" data-resend-verify>Send the link again</button>'}</div>
      <div><span class="muted small">Workspace</span>
        <form id="ws-rename" class="inline-form"><input name="name" value="${esc(ME.workspace?.name || '')}" maxlength="80" aria-label="Workspace name" ${ME.workspace?.role === 'owner' ? '' : 'disabled'} />
        ${ME.workspace?.role === 'owner' ? '<button class="btn ghost sm">Rename</button>' : ''}</form></div>
    </div>
    <details class="account-more"><summary>${u.has_password ? 'Change password' : 'Add a password'}</summary>
      <form id="pw-form" class="goal-form">
        ${u.has_password ? '<label>Current password <input name="current" type="password" autocomplete="current-password" required /></label>' : ''}
        <label>New password <input name="password" type="password" autocomplete="new-password" minlength="10" required /></label>
        <button class="btn primary sm">Save password</button>
      </form>
      <p class="muted small">At least 10 characters. Other devices are signed out.</p>
    </details>
    <details class="account-more danger-zone"><summary>Delete account</summary>
      <p class="small">This deletes your account and every workspace only you own: videos, styles, uploads, numbers and chats. It can't be undone.</p>
      <form id="delete-account-form" class="goal-form">
        ${u.has_password ? '<label>Password <input name="password" type="password" autocomplete="current-password" required /></label>' : ''}
        <label>Type DELETE <input name="confirm" autocomplete="off" required pattern="DELETE" /></label>
        <button class="btn danger sm">Delete my account</button>
      </form>
    </details>
  </section>`;
}

function bindAccountCard() {
  $('[data-resend-verify]')?.addEventListener('click', async () => {
    try { await api('/auth/resend-verification', { method: 'POST', body: {} }); toast(`Sent to ${ME.user.email}`); }
    catch (err) { toast(err.message, 'err'); }
  });
  $('#ws-rename')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { ME = await api('/auth/workspace', { method: 'PUT', body: { name: e.target.name.value } }); renderAccountFoot(); toast('Workspace renamed'); }
    catch (err) { toast(err.message, 'err'); }
  });
  $('#pw-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try { await api('/auth/password', { method: 'POST', body: Object.fromEntries(fd) }); e.target.reset(); toast('Password saved'); ME = await api('/auth/me'); router(); }
    catch (err) { toast(err.message, 'err'); }
  });
  $('#delete-account-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!confirm('Delete your account and all its data? This cannot be undone.')) return;
    try { await api('/auth/delete-account', { method: 'POST', body: { password: e.target.password?.value } }); location.href = '/login.html#deleted'; }
    catch (err) { toast(err.message, 'err'); }
  });
}

function hostedAiCard(list) {
  const p = list[0];
  return `<section class="card">
    <h2>${icon('sparkles')}Assistant</h2>
    ${p ? `<p>Runs on <strong>${esc(p.name)}</strong>${p.vision ? ', which can look at images and video frames' : ''}.</p>
      <p class="muted small-note">You've used ${ME.ai.used} of ${ME.ai.daily} messages today. The count resets at midnight UTC. The assistant can read files you attach in a chat; it can add and edit videos, briefs, styles, posts and numbers, but it can't delete anything.</p>`
    : '<p class="muted">The assistant is not set up on this server yet.</p>'}
  </section>`;
}

// The profile at the foot of the sidebar: who is signed in and the workspace, with a menu for
// Settings, Admin, switching workspace and signing out. Locally it stands for this Mac.
function renderAccountFoot() {
  const box = $('#profile');
  const name = HOSTED_UI ? (ME.workspace?.name || 'No workspace') : 'This Mac';
  const sub = HOSTED_UI ? ME.user.email : 'Local & private';
  const initial = (HOSTED_UI ? ME.user.email : 'C').trim().charAt(0).toUpperCase();
  const others = HOSTED_UI ? ME.workspaces.filter((w) => w.id !== ME.workspace?.id) : [];
  box.innerHTML = `
    <button class="profile-btn" type="button" aria-label="Account: ${esc(name)}" aria-haspopup="menu" aria-expanded="false" aria-controls="profile-menu">
      <span class="avatar" aria-hidden="true">${esc(initial)}</span>
      <span class="profile-text"><strong title="${esc(name)}">${esc(name)}</strong><small title="${esc(sub)}">${esc(sub)}</small></span>
      ${icon('chevron', 'profile-chev')}
    </button>
    <div class="profile-menu" id="profile-menu" role="menu" hidden>
      ${HOSTED_UI ? `<div class="profile-who"><strong>${esc(name)}</strong><small>${esc(ME.user.email)}</small></div>` : ''}
      <a href="/settings" data-nav="settings" role="menuitem">${icon('settings')}Settings</a>
      ${IS_ADMIN ? `<a href="/admin" data-nav="admin" role="menuitem">${icon('shield')}Admin</a>` : ''}
      ${others.length ? `<div class="profile-sep"></div><p class="profile-label">Switch workspace</p>
        ${others.map((w) => `<button type="button" role="menuitem" data-switch-ws="${w.id}">${icon('folder')}<span>${esc(w.name)}</span></button>`).join('')}` : ''}
      ${HOSTED_UI ? `<div class="profile-sep"></div><button type="button" role="menuitem" data-sign-out>${icon('signOut')}Sign out</button>` : ''}
    </div>`;
  // Keep the current page marked when the menu is redrawn (e.g. after renaming the workspace).
  const [, first] = location.pathname.split('/');
  box.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === first));

  const btn = box.querySelector('.profile-btn');
  const menu = box.querySelector('.profile-menu');
  const setOpen = (open) => { menu.hidden = !open; btn.setAttribute('aria-expanded', String(open)); };
  btn.addEventListener('click', () => {
    setOpen(menu.hidden);
    if (!menu.hidden) menu.querySelector('[role=menuitem]')?.focus();
  });
  // Any choice closes the menu; links still go through the router.
  menu.addEventListener('click', (e) => { if (e.target.closest('[role=menuitem]')) setOpen(false); });
  menu.addEventListener('keydown', (e) => {
    const items = [...menu.querySelectorAll('[role=menuitem]')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }
  });
  menu.querySelector('[data-sign-out]')?.addEventListener('click', async () => {
    await api('/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    location.href = '/login.html';
  });
  menu.querySelectorAll('[data-switch-ws]').forEach((b) => b.addEventListener('click', async () => {
    await api('/auth/workspace', { method: 'POST', body: { id: Number(b.dataset.switchWs) } });
    location.href = '/dashboard';
  }));
}

// The sidebar: on wide screens it collapses to an icon rail (remembered); on narrow ones it is
// a drawer opened from the top bar, closed by the backdrop, Escape or going to a page.
const SIDE_KEY = 'cutlist.sidebar.collapsed';
function setSideCollapsed(on) {
  document.body.classList.toggle('side-collapsed', on);
  const b = $('[data-side-toggle]');
  const label = on ? 'Expand sidebar' : 'Collapse sidebar';
  b.setAttribute('aria-label', label); b.title = label;
  b.setAttribute('aria-expanded', String(!on));
  try { localStorage.setItem(SIDE_KEY, on ? '1' : ''); } catch { /* private mode */ }
}
function setSideOpen(open) {
  document.body.classList.toggle('side-open', open);
  $('.side-backdrop').hidden = !open;
  $('[data-side-open]').setAttribute('aria-expanded', String(open));
  // In the drawer the rail toggle closes it.
  if (open) { $('[data-side-toggle]').setAttribute('aria-label', 'Close menu'); $('[data-side-toggle]').title = 'Close menu'; }
  else setSideCollapsed(document.body.classList.contains('side-collapsed'));
  if (open) $('#sidebar nav a')?.focus();
}
const narrow = () => matchMedia('(max-width: 860px)').matches;
try { setSideCollapsed(localStorage.getItem(SIDE_KEY) === '1'); } catch { setSideCollapsed(false); }
$('[data-side-toggle]').addEventListener('click', () => (narrow() ? setSideOpen(false) : setSideCollapsed(!document.body.classList.contains('side-collapsed'))));
$('[data-side-open]').addEventListener('click', () => setSideOpen(true));
$('[data-side-close]').addEventListener('click', () => setSideOpen(false));
$('#sidebar').addEventListener('click', (e) => { if (narrow() && e.target.closest('a[href]')) setSideOpen(false); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('side-open') && $('#profile-menu')?.hidden !== false) {
    setSideOpen(false); $('[data-side-open]').focus();
  }
});
matchMedia('(max-width: 860px)').addEventListener('change', () => setSideOpen(false));

// Close the profile menu on a click elsewhere or Escape.
document.addEventListener('click', (e) => {
  const box = $('#profile');
  if (box && !box.contains(e.target)) box.querySelector('.profile-menu')?.setAttribute('hidden', '');
  box?.querySelector('.profile-btn')?.setAttribute('aria-expanded', String(!box.querySelector('.profile-menu')?.hidden));
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const menu = $('#profile-menu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  $('#profile .profile-btn').setAttribute('aria-expanded', 'false');
  $('#profile .profile-btn').focus();
});

// A reminder to confirm the email address, until it is confirmed.
function renderVerifyBanner() {
  if (!HOSTED_UI || ME.user.verified || $('#verify-banner')) return;
  document.body.insertAdjacentHTML('afterbegin', `<div id="verify-banner" role="status">
    Confirm your email: we sent a link to <strong>${esc(ME.user.email)}</strong>.
    <button class="link" data-resend-verify-top>Send it again</button></div>`);
  $('[data-resend-verify-top]').addEventListener('click', async (e) => {
    try { await api('/auth/resend-verification', { method: 'POST', body: {} }); e.target.textContent = 'Sent'; e.target.disabled = true; }
    catch (err) { toast(err.message, 'err'); }
  });
}

// ---------- YouTube ----------

function youtubeCard(yt) {
  const steps = `<ol class="yt-steps">
      <li>In <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener">Google Cloud Console</a>, make a project (any name, e.g. “Cutlist”).</li>
      <li>Turn on the <a href="https://console.cloud.google.com/apis/library/youtubeanalytics.googleapis.com" target="_blank" rel="noopener">YouTube Analytics API</a> and the <a href="https://console.cloud.google.com/apis/library/youtube.googleapis.com" target="_blank" rel="noopener">YouTube Data API v3</a>.</li>
      <li>Under <a href="https://console.cloud.google.com/auth/overview" target="_blank" rel="noopener">Google Auth Platform</a>, set it up as <b>External</b> and add your own Google account as a test user. Then, under Audience, click <b>Publish app</b>: in Testing, Google signs you out every 7 days.</li>
      <li>Under <a href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noopener">Clients</a>, create one of type <b>Desktop app</b> and paste its ID and secret below.</li>
    </ol>`;
  return `<section class="card yt-card" id="youtube">
    <div class="card-head">
      <h2>${icon('youtube')}YouTube</h2>
      ${yt.connected ? `<span class="goal-chip ok-chip">${icon('check')}Connected${yt.channel_title ? ` to ${esc(yt.channel_title)}` : ''}</span>` : ''}
    </div>
    <p class="muted small-note">Pulls each published video's 48-hour and 30-day numbers from YouTube Analytics: views, likes, comments, average view duration, % viewed and subscribers gained. It checks once a day, and fills a checkpoint about two days after it ends, when YouTube's numbers are complete. Impressions and CTR aren't in that API, so type those from Studio. Read-only: Cutlist never changes anything on YouTube.</p>
    ${yt.connected ? `
      <div class="yt-status">
        <span>${yt.linked} video${yt.linked === 1 ? '' : 's'} linked${yt.unlinked_published ? ` · <span class="warn">${yt.unlinked_published} published without a link</span> <a href="/videos?status=Published">add them</a>` : ''}</span>
        <span class="muted">${yt.last_sync_at ? `Last checked ${timeAgo(yt.last_sync_at)}` : 'Not checked yet'}</span>
      </div>
      ${yt.last_error ? `<p class="warn small">${esc(yt.last_error)}</p>` : ''}
      <div class="row-actions">
        <button class="btn primary sm" data-yt-sync>${icon('refresh')}Check now</button>
        <button class="btn ghost sm" data-yt-connect>Sign in again</button>
        <button class="btn ghost sm danger" data-yt-disconnect>Disconnect</button>
      </div>`
    : yt.hosted ? (yt.has_client
      ? `<div class="row-actions"><button class="btn primary sm" data-yt-connect>${icon('youtube')}Connect YouTube</button>
          <span class="muted small">Sign in with the Google account that owns your channel. Read-only.</span></div>
          ${yt.last_error ? `<p class="warn small">${esc(yt.last_error)}</p>` : ''}`
      : `<p class="muted">YouTube is not set up on this server yet.${IS_ADMIN ? ' <a href="/admin/youtube">Set it up in Admin</a>' : ' Ask an admin to set it up.'}</p>`)
    : `
      ${yt.has_client ? '' : steps}
      <form class="yt-client-form" id="yt-client-form">
        <label class="grow">OAuth client ID <input name="client_id" value="${esc(yt.client_id)}" placeholder="…apps.googleusercontent.com" autocomplete="off" spellcheck="false" /></label>
        <label class="grow">Client secret <input name="client_secret" type="password" placeholder="${yt.secret_hint ? `saved (${esc(yt.secret_hint)}); leave blank to keep` : 'GOCSPX-…'}" autocomplete="off" /></label>
        <button class="btn ghost">Save</button>
      </form>
      ${yt.has_client ? `<div class="row-actions"><button class="btn primary sm" data-yt-connect>${icon('youtube')}Connect YouTube</button>
        <details class="yt-help"><summary>Setup steps</summary>${steps}</details></div>` : ''}
      ${yt.last_error ? `<p class="warn small">${esc(yt.last_error)}</p>` : ''}`}
  </section>`;
}

function bindYouTubeCard() {
  $('#yt-client-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/youtube/client', { method: 'PUT', body: { client_id: fd.get('client_id'), client_secret: fd.get('client_secret') } });
      toast('Saved. Now click Connect YouTube');
      router();
    } catch (err) { toast(err.message, 'err'); }
  });
  view.querySelectorAll('[data-yt-connect]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const { url } = await api('/youtube/connect', { method: 'POST', body: { back: location.pathname + location.search } });
      location.href = url;
    } catch (err) { toast(err.message, 'err'); }
  }));
  $('[data-yt-sync]')?.addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true; b.classList.add('busy');
    try {
      const r = await api('/youtube/sync', { method: 'POST' });
      const n = (r.pulled || []).reduce((a, p) => a + p.periods.length, 0);
      toast(r.errors?.length ? `${n} checkpoint${n === 1 ? '' : 's'} filled, ${r.errors.length} problem${r.errors.length === 1 ? '' : 's'}` : n ? `Filled ${n} checkpoint${n === 1 ? '' : 's'}` : 'Nothing new to fill', r.errors?.length ? 'err' : 'ok');
      refreshDueBadge();
      router();
    } catch (err) { toast(err.message, 'err'); b.disabled = false; b.classList.remove('busy'); }
  });
  $('[data-yt-disconnect]')?.addEventListener('click', async () => {
    if (!confirm('Disconnect YouTube? Numbers already pulled stay. Cutlist stops checking until you connect again.')) return;
    try { await api('/youtube/disconnect', { method: 'POST' }); toast('YouTube disconnected'); router(); }
    catch (err) { toast(err.message, 'err'); }
  });
}

function aiProvidersCard(list, aiSettings = null) {
  return `<section class="card">
    <div class="card-head">
      <h2>${icon('sparkles')}AI providers</h2>
      <button class="btn primary sm" data-new-provider>${icon('plus')}Add provider</button>
    </div>
    <p class="muted small-note">Any server that speaks the OpenAI chat API: a model on your DGX Spark through Ollama (<code>http://spark:11434/v1</code>), vLLM or Open WebUI (<code>https://…/api</code>), LM Studio, or a hosted service like OpenRouter. The model needs tool calling for the <a href="/assistant">Assistant</a> to change things, and image input to read a reference video. ${HOSTED_UI ? 'Everyone on this server uses the default provider. Keys stay on the server and are never shown again.' : "Keys stay in Cutlist's database on this Mac."}</p>
    ${list.length ? `<ul class="template-list">${list.map((p) => `
      <li>
        <div class="tpl-main">
          <div class="tpl-title"><strong>${esc(p.name)}</strong>${p.is_default ? ' <span class="goal-chip">Default</span>' : ''}${p.vision ? ' <span class="goal-chip">Sees images</span>' : ''}</div>
          <div class="muted small tpl-meta"><code>${esc(p.model)}</code> · ${esc(p.base_url)} · ${p.has_key ? `key ${esc(p.key_hint)}` : 'no key'}</div>
        </div>
        <div class="row-actions">
          ${p.is_default ? '' : `<button class="btn ghost sm" data-default-provider="${p.id}">Make default</button>`}
          <button class="btn ghost sm" data-test-provider="${p.id}">Test</button>
          <button class="icon-action" data-edit-provider="${p.id}" title="Edit" aria-label="Edit">${icon('edit')}</button>
          <button class="icon-action danger" data-delete-provider="${p.id}" title="Delete" aria-label="Delete">${icon('trash')}</button>
        </div>
      </li>`).join('')}</ul>` : '<p class="muted">No providers yet.</p>'}
    ${aiSettings ? `<form class="goal-form ai-root-form" id="ai-root-form">
      <label class="grow">Folder the assistant may read
        <input name="files_root" value="${esc(aiSettings.files_root)}" spellcheck="false" autocomplete="off" /></label>
      <button class="btn ghost">Save folder</button>
    </form>
    <p class="muted small-note goal-note">The assistant can list and read text files, look at videos and images inside this folder and in files you attach. It can add and edit videos, briefs, styles, posts and numbers, but it can't delete anything.</p>` : ''}
  </section>`;
}

function providerDialogHtml() {
  return `<dialog id="provider-dialog">
    <form id="provider-form" method="dialog">
      <h2 id="provider-dialog-title">Add AI provider</h2>
      <label>Name <input name="name" required maxlength="60" placeholder="e.g. Spark Qwen" autocomplete="off" /></label>
      <label>Base URL
        <input name="base_url" required placeholder="http://spark.local:11434/v1" autocomplete="off" spellcheck="false" />
        <small>The address before <code>/chat/completions</code>.</small></label>
      <label>Model <input name="model" required placeholder="e.g. qwen3-vl:32b" autocomplete="off" spellcheck="false" /></label>
      <label>API key
        <input name="api_key" type="password" autocomplete="new-password" placeholder="Leave empty if the server needs none" />
        <small id="provider-key-note"></small></label>
      <label class="inline-check" id="provider-clear-wrap" hidden><input type="checkbox" name="clear_key" /> Remove the saved key</label>
      <label class="inline-check"><input type="checkbox" name="vision" /> Can see images (needed to read a reference video)</label>
      <p class="muted small" id="provider-test-result" role="status"></p>
      <p class="form-error" id="provider-form-error" role="alert"></p>
      <div class="dialog-actions">
        <button type="button" class="btn ghost" id="provider-test-btn">Test</button>
        <button type="button" class="btn ghost" data-close>Cancel</button>
        <button type="submit" class="btn primary">Save provider</button>
      </div>
    </form>
  </dialog>`;
}
document.body.insertAdjacentHTML('beforeend', providerDialogHtml());
const providerDialog = $('#provider-dialog');
const providerForm = $('#provider-form');
providerDialog.addEventListener('click', (e) => { if (e.target === providerDialog) providerDialog.close(); });
let editingProvider = null;

function openProviderDialog(p = null) {
  editingProvider = p;
  providerForm.reset();
  $('#provider-dialog-title').textContent = p ? `Edit ${p.name}` : 'Add AI provider';
  $('#provider-form-error').textContent = '';
  $('#provider-test-result').textContent = '';
  if (p) {
    providerForm.name.value = p.name;
    providerForm.base_url.value = p.base_url;
    providerForm.model.value = p.model;
    providerForm.vision.checked = p.vision;
  }
  $('#provider-key-note').textContent = p?.has_key ? `A key ending ${p.key_hint} is saved. Leave this empty to keep it.` : 'Ollama and most local servers need no key.';
  $('#provider-clear-wrap').hidden = !p?.has_key;
  providerDialog.showModal();
}

const providerBody = () => {
  const fd = new FormData(providerForm);
  return { name: fd.get('name'), base_url: fd.get('base_url'), model: fd.get('model'), api_key: fd.get('api_key'), vision: fd.has('vision'), clear_key: fd.has('clear_key') };
};

providerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    if (editingProvider) await api(`/ai/providers/${editingProvider.id}`, { method: 'PUT', body: providerBody() });
    else await api('/ai/providers', { method: 'POST', body: providerBody() });
    providerDialog.close();
    toast('Provider saved');
    router();
  } catch (err) { $('#provider-form-error').textContent = err.message; }
});

$('#provider-test-btn').addEventListener('click', async () => {
  const out = $('#provider-test-result');
  out.textContent = 'Testing…';
  $('#provider-form-error').textContent = '';
  try {
    const r = await api('/ai/providers/test', { method: 'POST', body: { ...providerBody(), id: editingProvider?.id } });
    out.textContent = `Works. ${(r.ms / 1000).toFixed(1)} s, replied “${r.reply}”.`;
  } catch (err) { out.textContent = ''; $('#provider-form-error').textContent = err.message; }
});

function bindAiSettings() {
  bindYouTubeCard();
  if (HOSTED_UI) bindAccountCard();
  $('#ai-root-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('/ai/settings', { method: 'PUT', body: { files_root: e.target.files_root.value } }); toast('Folder saved'); }
    catch (err) { toast(err.message, 'err'); }
  });
}

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-new-provider],[data-edit-provider],[data-delete-provider],[data-test-provider],[data-default-provider]');
  if (!el) return;
  const d = el.dataset;
  const find = (id) => AI_PROVIDERS.find((p) => p.id === Number(id));
  try {
    if ('newProvider' in d) openProviderDialog();
    else if (d.editProvider) openProviderDialog(find(d.editProvider));
    else if (d.deleteProvider) {
      if (!confirm(`Delete the provider "${find(d.deleteProvider)?.name}" and its saved key?`)) return;
      await api(`/ai/providers/${d.deleteProvider}`, { method: 'DELETE' });
      toast('Provider deleted');
      router();
    } else if (d.defaultProvider) {
      await api(`/ai/providers/${d.defaultProvider}`, { method: 'PUT', body: { is_default: true } });
      router();
    } else if (d.testProvider) {
      el.disabled = true;
      el.textContent = 'Testing…';
      try {
        const r = await api('/ai/providers/test', { method: 'POST', body: { id: Number(d.testProvider) } });
        toast(`${find(d.testProvider)?.name} works (${(r.ms / 1000).toFixed(1)} s)`);
      } finally { el.disabled = false; el.textContent = 'Test'; }
    }
  } catch (err) { toast(err.message, 'err'); }
});

// ---------- admin ----------
// What everyone shares: styles, tags, strategies and the AI model; hosted, also people and
// who may sign up. Only admins open it (the server refuses everyone else's changes too).

const ADMIN_TABS = [
  ['users', 'Users', 'users', true],
  ['styles', 'Styles', 'palette'],
  ['tags', 'Tags', 'tag'],
  ['strategies', 'Strategies', 'target'],
  ['ai', 'AI', 'sparkles'],
  ['youtube', 'YouTube', 'youtube', true],
  ['signup', 'Sign-up', 'shield', true],
].filter(([, , , hostedOnly]) => HOSTED_UI || !hostedOnly);

async function renderAdmin(tab) {
  if (!IS_ADMIN) {
    view.innerHTML = `<div class="empty"><h2>Admins only</h2><p>Ask an admin if a style, tag or strategy needs changing.</p></div>`;
    return;
  }
  const current = ADMIN_TABS.find(([key]) => key === tab)?.[0] || ADMIN_TABS[0][0];
  if (tab !== current) history.replaceState(null, '', `/admin/${current}`);
  let body = '';
  let bind = () => {};
  if (current === 'users') {
    ADMIN_USERS = await api('/admin/users');
    body = usersCard(ADMIN_USERS);
  } else if (current === 'styles') body = stylesCard();
  else if (current === 'tags') { body = tagsCard(); bind = bindTagsCard; }
  else if (current === 'strategies') body = strategiesCard();
  else if (current === 'ai') {
    const [providers, aiSettings, server] = await Promise.all([api('/ai/providers'), HOSTED_UI ? null : api('/ai/settings'), HOSTED_UI ? api('/admin/settings') : null]);
    AI_PROVIDERS = providers;
    body = aiProvidersCard(providers, aiSettings) + (server ? aiLimitCard(server) : '');
    bind = () => { bindAiSettings(); bindAiLimit(); };
  } else if (current === 'youtube') {
    body = ytClientCard((await api('/admin/settings')).youtube);
    bind = bindYtClient;
  } else if (current === 'signup') {
    body = signupCard(await api('/admin/settings'));
    bind = bindSignup;
  }
  view.innerHTML = `
    <header class="page-head">
      <div><h1>Admin</h1><p class="sub">${HOSTED_UI ? 'Shared by everyone on this server: changes here reach every workspace.' : 'Styles, tags, strategies and AI providers.'}</p></div>
    </header>
    <div class="page-toolbar"><nav class="seg" aria-label="Admin sections">
      ${ADMIN_TABS.map(([key, label, ic]) => `<a href="/admin/${key}"${key === current ? ' aria-current="page"' : ''}>${icon(ic)}${label}</a>`).join('')}
    </nav></div>
    ${HOSTED_UI && ['tags', 'strategies'].includes(current) ? '<p class="muted small-note">Video counts are for your own workspace.</p>' : ''}
    ${body}`;
  bind();
}

let ADMIN_USERS = [];
const dateOnly = (iso) => (iso ? new Date(iso.replace(' ', 'T') + 'Z').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—');

function usersCard(users) {
  return `<section class="card">
    <div class="card-head">
      <h2>${icon('users')}Users <span class="count">${users.length}</span></h2>
      <button class="btn primary sm" data-new-user>${icon('plus')}Add user</button>
    </div>
    <table class="videos users-table">
      <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Workspace</th><th>Joined</th><th>Last sign-in</th><th></th></tr></thead>
      <tbody>${users.map((u) => `
        <tr>
          <td>${esc(u.name || '—')}${u.id === ME.user.id ? ' <span class="muted small">(you)</span>' : ''}</td>
          <td>${esc(u.email)}${u.verified ? '' : ' <span class="badge warn">Not confirmed</span>'}</td>
          <td>${u.is_admin ? `<span class="badge ok" title="${u.admin_from_env ? 'Set by CUTLIST_ADMIN_EMAILS' : ''}">Admin${u.admin_from_env ? ' (.env)' : ''}</span>` : '<span class="muted">Member</span>'}</td>
          <td class="muted">${u.workspaces.map(esc).join(', ') || '—'}</td>
          <td class="muted nowrap">${dateOnly(u.created_at)}</td>
          <td class="muted nowrap">${u.last_login_at ? timeAgo(u.last_login_at) : 'Never'}</td>
          <td class="row-actions">
            <button class="icon-action" data-edit-user="${u.id}" title="Edit" aria-label="Edit ${esc(u.email)}">${icon('edit')}</button>
            ${u.id === ME.user.id ? '' : `<button class="icon-action danger" data-delete-user="${u.id}" title="Delete" aria-label="Delete ${esc(u.email)}">${icon('trash')}</button>`}
          </td>
        </tr>`).join('')}
      </tbody>
    </table>
  </section>`;
}

document.body.insertAdjacentHTML('beforeend', `<dialog id="user-dialog">
  <form id="user-form" method="dialog">
    <h2 id="user-dialog-title">Add user</h2>
    <label>Name <input name="name" maxlength="80" autocomplete="off" /></label>
    <label>Email <input name="email" type="email" required autocomplete="off" /></label>
    <label><span id="user-pw-label">Password</span> <input name="password" type="password" minlength="10" autocomplete="new-password" /></label>
    <small class="muted" id="user-pw-note"></small>
    <label class="inline-check"><input type="checkbox" name="is_admin" /> Admin: can manage people, styles, tags, strategies and AI</label>
    <small class="muted" id="user-admin-note"></small>
    <p class="form-error" id="user-form-error"></p>
    <div class="dialog-actions">
      <button type="button" class="btn ghost" data-close>Cancel</button>
      <button class="btn primary">Save</button>
    </div>
  </form>
</dialog>`);
const userDialog = $('#user-dialog');
const userForm = $('#user-form');
let editingUser = null;

function openUserDialog(u = null) {
  editingUser = u;
  userForm.reset();
  $('#user-dialog-title').textContent = u ? `Edit ${u.name || u.email}` : 'Add user';
  $('#user-form-error').textContent = '';
  userForm.password.required = !u;
  $('#user-pw-label').textContent = u ? 'New password' : 'Password';
  $('#user-pw-note').textContent = u ? 'Leave empty to keep their password. A new one signs them out everywhere.' : 'At least 10 characters. Give it to them yourself; their email counts as confirmed.';
  if (u) { userForm.name.value = u.name; userForm.email.value = u.email; userForm.is_admin.checked = u.is_admin; }
  const locked = u && (u.admin_from_env || (u.id === ME.user.id && u.is_admin));
  userForm.is_admin.disabled = !!locked;
  $('#user-admin-note').textContent = u?.admin_from_env ? 'An admin because CUTLIST_ADMIN_EMAILS lists this email.' : locked ? "You can't remove your own admin rights." : '';
  userDialog.showModal();
}

userForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(userForm);
  const body = { name: fd.get('name'), email: fd.get('email') };
  if (!userForm.is_admin.disabled) body.is_admin = userForm.is_admin.checked;
  if (fd.get('password')) body.password = fd.get('password');
  try {
    if (editingUser) await api(`/admin/users/${editingUser.id}`, { method: 'PUT', body });
    else await api('/admin/users', { method: 'POST', body });
    userDialog.close();
    toast(editingUser ? 'User saved' : 'User added');
    router();
  } catch (err) { $('#user-form-error').textContent = err.message; }
});

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-new-user],[data-edit-user],[data-delete-user]');
  if (!el) return;
  const d = el.dataset;
  const find = (id) => ADMIN_USERS.find((u) => u.id === Number(id));
  try {
    if ('newUser' in d) openUserDialog();
    else if (d.editUser) openUserDialog(find(d.editUser));
    else if (d.deleteUser) {
      const u = find(d.deleteUser);
      if (!confirm(`Delete ${u.email}? Their workspace and all its videos are deleted too, unless someone else owns it. This can't be undone.`)) return;
      await api(`/admin/users/${u.id}`, { method: 'DELETE' });
      toast('User deleted');
      router();
    }
  } catch (err) { toast(err.message, 'err'); }
});

function aiLimitCard(server) {
  return `<section class="card">
    <h2>${icon('activity')}Daily limit</h2>
    <form class="goal-form" id="ai-limit-form">
      <label>Assistant messages per person per day <input type="number" name="ai_daily" min="1" max="10000" value="${server.ai_daily}" /></label>
      <button class="btn primary">Save limit</button>
    </form>
    <p class="muted small-note goal-note">Counts reset at midnight UTC.</p>
  </section>`;
}

function bindAiLimit() {
  $('#ai-limit-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('/admin/settings', { method: 'PUT', body: { ai_daily: Number(e.target.ai_daily.value) } }); toast('Limit saved'); }
    catch (err) { toast(err.message, 'err'); }
  });
}

function signupCard(server) {
  return `<section class="card">
    <h2>${icon('shield')}Who can sign up</h2>
    <form id="signup-form" class="signup-form">
      <label>Allowed emails, one per line
        <textarea name="allowed_emails" rows="6" spellcheck="false" placeholder="you@example.com">${esc(server.allowed_emails.join('\n'))}</textarea></label>
      <p class="muted small-note">${server.allowed_emails.length
        ? 'Only these addresses can make an account. People who already have one can still sign in.'
        : '<strong>Anyone who can reach this server can sign up.</strong> Add emails to close it.'} You can also add people yourself under <a href="/admin/users">Users</a>.</p>
      <button class="btn primary">Save</button>
    </form>
  </section>`;
}

function bindSignup() {
  $('#signup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('/admin/settings', { method: 'PUT', body: { allowed_emails: e.target.allowed_emails.value } }); toast('Sign-up list saved'); router(); }
    catch (err) { toast(err.message, 'err'); }
  });
}

// The Google Cloud client every workspace uses to connect its YouTube channel.
function ytClientCard(c) {
  const copy = (v) => `<code class="copyable" data-copy="${esc(v)}" title="Click to copy">${esc(v)}</code>`;
  return `<section class="card yt-admin">
    <div class="card-head">
      <h2>${icon('youtube')}YouTube connection</h2>
      ${c.from === 'admin' ? `<span class="goal-chip ok-chip">${icon('check')}Set here</span>`
        : c.from === 'env' ? '<span class="goal-chip">From .env (Google sign-in client)</span>'
        : '<span class="badge warn">Not set up</span>'}
    </div>
    <p class="muted small-note">Each workspace connects its own channel under Settings, through this one Google Cloud app. Cutlist only reads: views, likes, comments, watch time and subscribers.</p>
    <ol class="yt-steps">
      <li>In <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener">Google Cloud Console</a>, pick or make a project.</li>
      <li>Turn on the <a href="https://console.cloud.google.com/apis/library/youtubeanalytics.googleapis.com" target="_blank" rel="noopener">YouTube Analytics API</a> and the <a href="https://console.cloud.google.com/apis/library/youtube.googleapis.com" target="_blank" rel="noopener">YouTube Data API v3</a>.</li>
      <li>Under <a href="https://console.cloud.google.com/auth/audience" target="_blank" rel="noopener">Audience</a>, add everyone who will connect a channel as a test user (or publish the app; in Testing, Google signs people out every 7 days).</li>
      <li>Under <a href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noopener">Clients</a>, create one of type <b>Web application</b> with
        <ul>
          <li>Authorized JavaScript origin: ${copy(c.origin)}</li>
          <li>Authorized redirect URI: ${copy(c.redirect_uri)}</li>
        </ul>
        then paste its ID and secret below.</li>
    </ol>
    <form class="yt-client-form" id="yt-admin-form">
      <label class="grow">OAuth client ID <input name="youtube_client_id" value="${c.from === 'admin' ? esc(c.client_id) : ''}" placeholder="${c.from === 'env' ? esc(c.client_id) : '…apps.googleusercontent.com'}" autocomplete="off" spellcheck="false" required /></label>
      <label class="grow">Client secret <input name="youtube_client_secret" type="password" placeholder="${c.from === 'admin' ? `saved (${esc(c.secret_hint)}); leave blank to keep` : 'GOCSPX-…'}" autocomplete="off" /></label>
      <button class="btn primary">Save</button>
    </form>
    <p class="muted small-note">Changing the client signs every workspace out of YouTube; each connects again under Settings.${c.from === 'admin' ? ' <button type="button" class="link" data-yt-admin-reset>Go back to the .env client</button>' : ''}</p>
  </section>`;
}

function bindYtClient() {
  $('#yt-admin-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/admin/settings', { method: 'PUT', body: { youtube_client_id: fd.get('youtube_client_id'), youtube_client_secret: fd.get('youtube_client_secret') } });
      toast('Saved. Connect YouTube under Settings');
      router();
    } catch (err) { toast(err.message, 'err'); }
  });
  $('[data-yt-admin-reset]')?.addEventListener('click', async () => {
    if (!confirm('Go back to the Google client in .env? Every workspace will need to connect YouTube again.')) return;
    try { await api('/admin/settings', { method: 'PUT', body: { youtube_reset: true } }); toast('Using the .env client'); router(); }
    catch (err) { toast(err.message, 'err'); }
  });
  view.querySelectorAll('[data-copy]').forEach((el) => el.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(el.dataset.copy); toast('Copied'); } catch { /* selecting it by hand still works */ }
  }));
}

// ---------- Assistant ----------

const ASSIST_EXAMPLES = [
  'Add a new video "Top 5 local AI models for coding" for next Saturday, tagged Explainer, and write its brief.',
  'Create a new Shorts style from the reference video I attach.',
  'What is due this week, and which video needs the most help with reach?',
  'Read video_3/video_3_plan.md and fill in the brief for the Press Enter video.',
];
// A short heading and icon for each example, in the same order.
const ASSIST_EXAMPLE_HEADS = [['plus', 'Plan a video'], ['palette', 'Style from a reference'], ['bell', 'What needs attention'], ['file', 'Read a plan file']];
let chatPoll = null;
let pendingAttachments = [];

const mdLite = (s) => esc(s)
  .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  .replace(/`([^`]+)`/g, '<code>$1</code>')
  .replace(/\n/g, '<br>');

function chatMessagesHtml(chat) {
  const out = [];
  for (const m of chat.messages) {
    if (m.role === 'user') {
      out.push(`<div class="msg user"><div class="bubble">${m.page ? `<div class="msg-page">${icon('eye')}${esc(m.page.title)}</div>` : ''}${mdLite(m.content.replace(/\n\n\[Attached: .*\]$/s, ''))}${m.meta?.attachments ? `<div class="msg-att">${icon('link')}${m.meta.attachments.map(esc).join(', ')}</div>` : ''}</div></div>`);
    } else if (m.role === 'assistant') {
      if (m.content?.trim()) out.push(`<div class="msg ai"><div class="bubble">${mdLite(m.content.trim())}</div></div>`);
    } else if (m.role === 'tool' && m.meta) {
      out.push(`<div class="msg step ${m.meta.error ? 'err' : ''}">${icon(m.meta.error ? 'alert' : 'check')}
        ${m.meta.href ? `<a href="${esc(m.meta.href)}">${esc(m.meta.text)}</a>` : `<span>${esc(m.meta.text)}</span>`}
        ${m.images ? `<span class="muted small">· ${m.images} image${m.images === 1 ? '' : 's'}</span>` : ''}</div>`);
    }
  }
  if (chat.running) {
    if (chat.partial) out.push(`<div class="msg ai"><div class="bubble">${mdLite(chat.partial)}</div></div>`);
    out.push(`<div class="msg step working">${icon('loader', 'spin')}<span>${esc(chat.step || 'Working…')}</span></div>`);
  }
  if (chat.error) out.push(`<div class="msg step err">${icon('alert')}<span>${esc(chat.error)}</span></div>`);
  return out.join('');
}

async function renderAssistant(chatId) {
  clearTimeout(chatPoll);
  const showArchived = new URLSearchParams(location.search).get('archived') === '1';
  const [providers, open, archived] = await Promise.all([api('/ai/providers'), api('/ai/chats'), api('/ai/chats?archived=1')]);
  const chats = showArchived ? archived : open;
  AI_PROVIDERS = providers;
  if (!providers.length) {
    view.innerHTML = `<header class="page-head"><div><h1>Assistant</h1><p class="sub">Ask in plain words; it works in Cutlist for you.</p></div></header>
      <section class="card"><div class="empty">${icon('sparkles', 'empty-ic')}<p>Add an AI provider first: a model on your DGX Spark or any OpenAI-compatible service.</p>
      <a class="btn primary" href="/settings">${icon('settings')}Open Settings</a></div></section>`;
    return;
  }
  const chat = chatId ? await api(`/ai/chats/${chatId}`).catch(() => null) : null;
  view.innerHTML = `
    <div class="assist-page">
      <aside class="assist-list">
        <div class="assist-list-head">
          <h1>Assistant</h1>
          <a class="btn primary sm" href="/assistant">${icon('plus')}New chat</a>
        </div>
        ${showArchived ? `<a class="assist-back" href="${chat ? `/assistant/${chat.id}` : '/assistant'}">${icon('chevronLeft')}Archived chats <span class="count">${archived.length}</span></a>` : ''}
        ${chats.length > 5 ? `<label class="assist-search">${icon('search')}<input type="search" id="chat-search" placeholder="Search chats" aria-label="Search chats" autocomplete="off" /></label>` : ''}
        ${chats.length ? `<ul id="chat-list">${chats.map((c) => `<li><a class="${chat?.id === c.id ? 'active' : ''}" href="/assistant/${c.id}${showArchived ? '?archived=1' : ''}" ${chat?.id === c.id ? 'aria-current="page"' : ''}>
          <span class="un-title">${esc(c.title)}</span><span class="muted small">${esc(timeAgo(c.updated_at))}${c.provider ? ` · ${esc(c.provider)}` : ''}</span></a>
          <span class="chat-acts">
            <button type="button" class="icon-action" data-chat-archive="${c.id}" data-archived="${c.archived_at ? '1' : ''}" title="${c.archived_at ? 'Unarchive' : 'Archive'}" aria-label="${c.archived_at ? 'Unarchive' : 'Archive'} “${esc(c.title)}”">${icon('archive')}</button>
            <button type="button" class="icon-action danger" data-chat-delete="${c.id}" title="Delete" aria-label="Delete “${esc(c.title)}”">${icon('trash')}</button>
          </span></li>`).join('')}</ul>`
          : `<p class="muted small assist-none">${showArchived ? 'No archived chats.' : 'No chats yet. Start one on the right.'}</p>`}
        ${!showArchived && archived.length ? `<a class="assist-archived-link" href="${chat ? `/assistant/${chat.id}` : '/assistant'}?archived=1">${icon('archive')}Archived <span class="count">${archived.length}</span></a>` : ''}
        <p class="muted small assist-note">It helps only with your videos, your channel and Cutlist: it adds videos, writes briefs, builds styles from a reference video and more. It never deletes.</p>
      </aside>
      <section class="assist-chat">
        <header class="assist-chat-head">
          <h2 title="${esc(chat?.title || 'New chat')}">${esc(chat?.title || 'New chat')}</h2>
          ${chat?.running ? `<span class="badge">${icon('loader', 'spin')}Working</span>` : ''}
          ${chat?.archived_at ? '<span class="badge">Archived</span>' : ''}
          ${chat ? `<span class="grow"></span>
            <button type="button" class="btn ghost sm" data-chat-archive="${chat.id}" data-archived="${chat.archived_at ? '1' : ''}">${icon('archive')}${chat.archived_at ? 'Unarchive' : 'Archive'}</button>
            <button type="button" class="btn ghost sm danger-btn" data-chat-delete="${chat.id}">${icon('trash')}Delete</button>` : ''}
        </header>
        <div class="chat-log" id="chat-log">${chat ? `<div class="assist-col">${chatMessagesHtml(chat)}</div>` : `
          <div class="assist-col assist-hello">
            <span class="assist-hello-ic">${icon('sparkles')}</span>
            <h2>What should we work on?</h2>
            <p class="muted">Ask in plain words. It works in Cutlist for you and shows each step it takes.</p>
            <div class="assist-examples">${ASSIST_EXAMPLES.map((x, i) => `<button type="button" class="example" data-example="${esc(x)}">
              <span class="ex-head">${icon(ASSIST_EXAMPLE_HEADS[i]?.[0] || 'zap')}${esc(ASSIST_EXAMPLE_HEADS[i]?.[1] || 'Try')}</span><span class="ex-text">${esc(x)}</span></button>`).join('')}</div>
          </div>`}</div>
        <form class="assist-col chat-form assist-composer" id="chat-form">
          <div class="chat-atts" id="chat-atts"></div>
          <textarea name="text" rows="2" placeholder="Ask the assistant…" aria-label="Message" required></textarea>
          <div class="chat-bar">
            <label class="icon-action attach" title="Attach a file" aria-label="Attach a file">${icon('upload')}<input type="file" id="chat-file" multiple hidden accept="video/*,image/*,.md,.txt,.srt,.vtt,.json" /></label>
            <select name="provider_id" aria-label="AI provider">${providers.map((p) => `<option value="${p.id}" ${(chat ? chat.provider_id === p.id : p.is_default) ? 'selected' : ''}>${esc(p.name)} · ${esc(p.model)}</option>`).join('')}</select>
            <span class="grow"></span>
            <span class="muted small assist-hint">⌘↩ to send</span>
            ${chat?.running ? `<button type="button" class="btn ghost sm" data-stop-chat="${chat.id}">Stop</button>` : ''}
            <button class="btn primary sm" ${chat?.running ? 'disabled' : ''}>${icon('arrowRight')}Send</button>
          </div>
        </form>
      </section>
    </div>`;
  $('#chat-search')?.addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    $('#chat-list').querySelectorAll('li').forEach((li) => { li.hidden = !!q && !li.textContent.toLowerCase().includes(q); });
  });
  const log = $('#chat-log');
  if (chat) log.scrollTop = log.scrollHeight;
  renderAttachments();
  bindAssistant(chat);
  if (chat?.running) pollChat(chat.id);
}

function renderAttachments() {
  const box = $('#chat-atts');
  if (!box) return;
  box.innerHTML = pendingAttachments.map((a, i) => `<span class="chip att-chip">${a.uploading ? icon('loader', 'spin') : icon('file')}${esc(a.name)}${a.info ? ` <small>${a.info.duration_s}s · ${a.info.width}×${a.info.height}</small>` : ''}
    <button type="button" data-remove-att="${i}" aria-label="Remove">${icon('x')}</button></span>`).join('');
}

async function uploadAttachment(file) {
  const entry = { name: file.name, uploading: true };
  pendingAttachments.push(entry);
  renderAttachments();
  try {
    const res = await fetch(`/api/ai/uploads?name=${encodeURIComponent(file.name)}`, { method: 'PUT', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Upload failed');
    Object.assign(entry, { uploading: false, path: data.path, info: data.info });
  } catch (err) {
    pendingAttachments = pendingAttachments.filter((a) => a !== entry);
    toast(err.message, 'err');
  }
  renderAttachments();
}

function pollChat(id) {
  clearTimeout(chatPoll);
  chatPoll = setTimeout(async () => {
    if (location.pathname !== `/assistant/${id}`) return;
    try {
      const chat = await api(`/ai/chats/${id}`);
      const log = $('#chat-log');
      const atBottom = log && log.scrollHeight - log.scrollTop - log.clientHeight < 80;
      if (log) { log.innerHTML = `<div class="assist-col">${chatMessagesHtml(chat)}</div>`; if (atBottom) log.scrollTop = log.scrollHeight; }
      if (chat.running) pollChat(id); else { refreshDueBadge(); renderAssistant(id); }
    } catch { pollChat(id); }
  }, 1200);
}

function bindAssistant(chat) {
  const form = $('#chat-form');
  form.text.focus();
  form.text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); form.requestSubmit(); } });
  $('#chat-file').addEventListener('change', (e) => { [...e.target.files].forEach(uploadAttachment); e.target.value = ''; });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (pendingAttachments.some((a) => a.uploading)) { toast('Wait for the upload to finish', 'err'); return; }
    const text = form.text.value.trim();
    if (!text) return;
    const provider_id = Number(form.provider_id.value);
    try {
      const c = chat || await api('/ai/chats', { method: 'POST', body: { provider_id } });
      await api(`/ai/chats/${c.id}/messages`, { method: 'POST', body: { text, provider_id, attachments: pendingAttachments.map((a) => a.path) } });
      pendingAttachments = [];
      if (location.pathname === `/assistant/${c.id}`) renderAssistant(c.id); else navigate(`/assistant/${c.id}`);
    } catch (err) { toast(err.message, 'err'); }
  });
}

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-example],[data-remove-att],[data-stop-chat]');
  if (!el) return;
  if (el.dataset.example) { const t = $('#chat-form')?.text; if (t) { t.value = el.dataset.example; t.focus(); } }
  else if (el.dataset.removeAtt) { pendingAttachments.splice(Number(el.dataset.removeAtt), 1); renderAttachments(); }
  else if (el.dataset.stopChat) { await api(`/ai/chats/${el.dataset.stopChat}/stop`, { method: 'POST' }).catch(() => {}); }
});

// Archive or delete a chat, from its row in the list or from its header.
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-chat-archive],[data-chat-delete]');
  if (!el) return;
  e.preventDefault();
  const id = Number(el.dataset.chatArchive || el.dataset.chatDelete);
  const [, , openId] = location.pathname.split('/');
  const isOpen = Number(openId) === id;
  const back = location.search.includes('archived=1') ? '/assistant?archived=1' : '/assistant';
  try {
    if (el.dataset.chatArchive) {
      const unarchive = el.dataset.archived === '1';
      await api(`/ai/chats/${id}`, { method: 'PATCH', body: { archived: !unarchive } });
      toast(unarchive ? 'Chat moved back to your list' : 'Chat archived');
      // An archived chat stays open where it is; a chat brought back opens in the main list.
      if (unarchive && isOpen) navigate(`/assistant/${id}`); else router();
    } else {
      const title = el.closest('li')?.querySelector('.un-title')?.textContent || $('.assist-chat-head h2')?.textContent || 'this chat';
      if (!confirm(`Delete “${title}”? Its messages are removed for good.`)) return;
      await api(`/ai/chats/${id}`, { method: 'DELETE' });
      if (String(localStorage.getItem(BUBBLE_KEY)) === String(id)) { localStorage.removeItem(BUBBLE_KEY); bubbleChat = null; }
      toast('Chat deleted');
      if (isOpen) navigate(back); else router();
    }
  } catch (err) { toast(err.message, 'err'); }
});

// ---------- floating assistant (every page) ----------
// A bubble in the bottom-right corner opens a small chat. Each message carries a snapshot of
// the page you are on, so "this video" or "these numbers" mean what you are looking at.

const WRITE_TOOLS = new Set(['create_video', 'update_video', 'save_brief', 'answer_strategy_questions', 'add_checklist_item',
  'create_style', 'update_style', 'set_style_preview', 'add_promo_task', 'set_promo_task', 'log_numbers', 'pull_youtube_numbers']);
const BUBBLE_KEY = 'cutlist.bubbleChat';
let bubbleChat = null;
let bubblePoll = null;
let bubbleAtts = [];
let bubbleSeen = 0; // messages already on screen when the last send went out

// What the current page shows: its text, plus the values typed into its fields (innerText leaves those out).
function pageSnapshot() {
  const title = (view.querySelector('h1')?.textContent || document.title).replace(/\s+/g, ' ').trim();
  const fields = [];
  view.querySelectorAll('input, textarea, select').forEach((el) => {
    if (['hidden', 'file', 'password', 'color'].includes(el.type) || el.closest('.filters')) return;
    const value = el.type === 'checkbox' ? (el.checked ? 'yes' : '') : el.tagName === 'SELECT' ? el.selectedOptions[0]?.textContent : el.value;
    if (!value || !String(value).trim()) return;
    const label = el.getAttribute('aria-label') || el.closest('label')?.querySelector('span')?.textContent
      || el.closest('label')?.firstChild?.textContent || el.placeholder || el.name || '';
    const where = el.closest('[data-period]')?.dataset.period;
    fields.push(`${where ? `[${where}] ` : ''}${label.replace(/\s+/g, ' ').trim()}: ${String(value).trim()}`);
  });
  const text = view.innerText.replace(/\n{3,}/g, '\n\n').trim();
  return { url: location.pathname === '/' ? '/dashboard' : location.pathname, title, text: (fields.length ? `${text}\n\nField values:\n${fields.join('\n')}` : text).slice(0, 20000) };
}

document.body.insertAdjacentHTML('beforeend', `
  <button id="ai-fab" type="button" aria-label="Open the assistant" title="Assistant">${icon('sparkles')}</button>
  <aside id="ai-panel" hidden aria-label="Assistant">
    <header class="ai-panel-head">
      <strong>${icon('sparkles')}Assistant</strong>
      <span class="ai-seeing muted small" id="ai-seeing"></span>
      <span class="grow"></span>
      <button type="button" class="icon-action" data-bubble-new title="New chat" aria-label="New chat">${icon('plus')}</button>
      <a class="icon-action" id="ai-open-full" href="/assistant" title="Open on the Assistant page" aria-label="Open full page">${icon('arrowRight')}</a>
      <button type="button" class="icon-action" data-bubble-close title="Close" aria-label="Close">${icon('x')}</button>
    </header>
    <div class="chat-log" id="ai-panel-log"></div>
    <form class="chat-form" id="ai-panel-form">
      <div class="chat-atts" id="ai-panel-atts"></div>
      <textarea name="text" rows="2" placeholder="Ask about this page…  (⌘↩ to send)" required></textarea>
      <div class="chat-bar">
        <label class="btn ghost sm attach">${icon('upload')}<input type="file" id="ai-panel-file" multiple hidden accept="video/*,image/*,.md,.txt,.srt,.vtt,.json" /></label>
        <span class="muted small" id="ai-panel-provider"></span>
        <span class="grow"></span>
        <button type="button" class="btn ghost sm" data-bubble-stop hidden>Stop</button>
        <button class="btn primary sm">${icon('arrowRight')}Send</button>
      </div>
    </form>
  </aside>`);
const fab = $('#ai-fab');
const panel = $('#ai-panel');
const panelForm = $('#ai-panel-form');

function syncFab() {
  const onAssistant = location.pathname.startsWith('/assistant');
  fab.hidden = onAssistant;
  if (onAssistant) panel.hidden = true;
  $('#ai-seeing').textContent = panel.hidden ? '' : `· sees “${pageSnapshot().title}”`;
}
window.addEventListener('routechange', () => setTimeout(syncFab, 300));

function renderBubbleAtts() {
  $('#ai-panel-atts').innerHTML = bubbleAtts.map((a, i) => `<span class="chip att-chip">${a.uploading ? icon('loader', 'spin') : icon('file')}${esc(a.name)}
    <button type="button" data-bubble-remove-att="${i}" aria-label="Remove">${icon('x')}</button></span>`).join('');
}

function renderBubble() {
  const log = $('#ai-panel-log');
  const running = !!bubbleChat?.running;
  log.innerHTML = bubbleChat?.messages.length || running
    ? chatMessagesHtml(bubbleChat)
    : `<div class="assist-intro"><p class="muted small">It can see this page. Try:</p>
        ${['What should I do next here?', 'Summarise this page in three lines.', 'Fill in what is missing on this page.'].map((x) => `<button class="example" data-bubble-example="${esc(x)}">${esc(x)}</button>`).join('')}</div>`;
  log.scrollTop = log.scrollHeight;
  panelForm.querySelector('[data-bubble-stop]').hidden = !running;
  panelForm.querySelector('button.primary').disabled = running;
  fab.classList.toggle('busy', running);
  const p = AI_PROVIDERS.find((x) => x.id === bubbleChat?.provider_id) || AI_PROVIDERS.find((x) => x.is_default) || AI_PROVIDERS[0];
  $('#ai-panel-provider').textContent = p ? `${p.name} · ${p.model}` : '';
  $('#ai-open-full').href = bubbleChat ? `/assistant/${bubbleChat.id}` : '/assistant';
}

async function openBubble() {
  panel.hidden = false;
  syncFab();
  const providers = await api('/ai/providers').catch(() => []);
  AI_PROVIDERS = providers;
  if (!providers.length) {
    $('#ai-panel-log').innerHTML = `<div class="empty small">${icon('sparkles', 'empty-ic')}<p>Add an AI provider in Settings first.</p><a class="btn primary sm" href="/settings">Open Settings</a></div>`;
    $('#ai-panel-provider').textContent = '';
    return;
  }
  const id = localStorage.getItem(BUBBLE_KEY);
  bubbleChat = id ? await api(`/ai/chats/${id}`).catch(() => null) : null;
  if (!bubbleChat) localStorage.removeItem(BUBBLE_KEY);
  renderBubble();
  if (bubbleChat?.running) pollBubble();
  panelForm.text.focus();
}

function pollBubble() {
  clearTimeout(bubblePoll);
  bubblePoll = setTimeout(async () => {
    if (!bubbleChat) return;
    try {
      bubbleChat = await api(`/ai/chats/${bubbleChat.id}`);
      if (!panel.hidden) renderBubble();
      if (bubbleChat.running) return pollBubble();
      fab.classList.remove('busy');
      // Show what the assistant changed: redraw the page under the panel.
      const changed = bubbleChat.messages.slice(bubbleSeen).some((m) => m.role === 'tool' && m.meta && !m.meta.error && WRITE_TOOLS.has(m.meta.tool));
      if (changed) { flushSaves(); await router(); }
      refreshDueBadge();
      if (panel.hidden) fab.classList.add('unread');
    } catch { pollBubble(); }
  }, 1200);
}

panelForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (bubbleAtts.some((a) => a.uploading)) { toast('Wait for the upload to finish', 'err'); return; }
  const text = panelForm.text.value.trim();
  if (!text) return;
  try {
    if (!bubbleChat) {
      bubbleChat = await api('/ai/chats', { method: 'POST', body: {} });
      localStorage.setItem(BUBBLE_KEY, bubbleChat.id);
    }
    bubbleSeen = bubbleChat.messages.length;
    bubbleChat = await api(`/ai/chats/${bubbleChat.id}/messages`, { method: 'POST', body: { text, context: pageSnapshot(), attachments: bubbleAtts.map((a) => a.path) } });
    panelForm.text.value = '';
    bubbleAtts = [];
    renderBubbleAtts();
    renderBubble();
    pollBubble();
  } catch (err) { toast(err.message, 'err'); }
});
panelForm.text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); panelForm.requestSubmit(); } });

$('#ai-panel-file').addEventListener('change', async (e) => {
  for (const file of [...e.target.files]) {
    const entry = { name: file.name, uploading: true };
    bubbleAtts.push(entry);
    renderBubbleAtts();
    try {
      const res = await fetch(`/api/ai/uploads?name=${encodeURIComponent(file.name)}`, { method: 'PUT', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      Object.assign(entry, { uploading: false, path: data.path });
    } catch (err) { bubbleAtts = bubbleAtts.filter((a) => a !== entry); toast(err.message, 'err'); }
    renderBubbleAtts();
  }
  e.target.value = '';
});

fab.addEventListener('click', () => { fab.classList.remove('unread'); panel.hidden ? openBubble() : (panel.hidden = true); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden && !document.querySelector('dialog[open]')) panel.hidden = true; });
panel.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-bubble-new],[data-bubble-close],[data-bubble-stop],[data-bubble-example],[data-bubble-remove-att]');
  if (!el) return;
  const d = el.dataset;
  if ('bubbleClose' in d) panel.hidden = true;
  else if ('bubbleNew' in d) { localStorage.removeItem(BUBBLE_KEY); bubbleChat = null; renderBubble(); panelForm.text.focus(); }
  else if ('bubbleStop' in d && bubbleChat) await api(`/ai/chats/${bubbleChat.id}/stop`, { method: 'POST' }).catch(() => {});
  else if (d.bubbleExample) { panelForm.text.value = d.bubbleExample; panelForm.text.focus(); }
  else if (d.bubbleRemoveAtt) { bubbleAtts.splice(Number(d.bubbleRemoveAtt), 1); renderBubbleAtts(); }
});
syncFab();

// Links inside the app change the page without reloading it.
document.addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest('a[href]');
  if (!a || a.target || a.hasAttribute('download')) return;
  const url = new URL(a.getAttribute('href'), location.href);
  if (url.origin !== location.origin || /^\/(api|media)\//.test(url.pathname) || /\.\w+$/.test(url.pathname)) return;
  e.preventDefault();
  navigate(url.pathname + url.search + url.hash);
});

renderAccountFoot();
renderVerifyBanner();
router();
setInterval(refreshDueBadge, 5 * 60 * 1000);
