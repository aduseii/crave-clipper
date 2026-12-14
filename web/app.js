// Crave Clipper web app front end.
const $ = s => document.querySelector(s);
const H = { 'Content-Type': 'application/json' };
let state = null, fmts = new Set(['16x9', '4x5']), mode = 'fit', pendingParams = null, timer = null;

const vid = u => ((u || '').match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([A-Za-z0-9_-]{11})/) || [])[1] || '';
function secs(t) { t = (t || '').trim(); if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t)) return null; return t.split(':').reduce((a, p) => a * 60 + parseFloat(p), 0); }
function fmt(s) { s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); }
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function api(path, body) {
  const r = await fetch('/api/' + path, { method: 'POST', headers: H, body: JSON.stringify(body || {}), credentials: 'same-origin' });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== 'login') { showLogin(); throw new Error(j.error || 'Log in first.'); }
  if (!r.ok) throw new Error(j.error || 'Something went wrong.');
  return j;
}

// ---------------------------------------------------------------- login / first-time setup
let isSetup = false;
function showLogin() {
  $('#app').hidden = true; $('#login').hidden = false;
  $('#loginTitle').textContent = isSetup ? 'Set a password' : 'Log in';
  $('#loginHint').textContent = isSetup ? 'First time here. Pick a password for Crave Clipper (6+ characters). You will use it on every device.' : 'Enter your Crave Clipper password.';
  $('#loginBtn').textContent = isSetup ? 'Set password' : 'Log in';
  setTimeout(() => $('#pw').focus(), 50);
}
$('#loginForm').onsubmit = async e => {
  e.preventDefault(); $('#loginErr').textContent = '';
  try { await api(isSetup ? 'setup' : 'login', { password: $('#pw').value }); $('#pw').value = ''; start(); }
  catch (x) { $('#loginErr').textContent = x.message; }
};
$('#logout').onclick = async () => { await fetch('/api/logout'); isSetup = false; showLogin(); };

// ---------------------------------------------------------------- form
function setChips() {
  document.querySelectorAll('#formats .chip').forEach(c => c.classList.toggle('on', fmts.has(c.dataset.f)));
  document.querySelectorAll('#mode .chip').forEach(c => c.classList.toggle('on', c.dataset.m === mode));
}
document.querySelectorAll('#formats .chip').forEach(c => c.onclick = () => { fmts.has(c.dataset.f) ? fmts.delete(c.dataset.f) : fmts.add(c.dataset.f); if (!fmts.size) fmts.add(c.dataset.f); setChips(); });
document.querySelectorAll('#mode .chip').forEach(c => c.onclick = () => { mode = c.dataset.m; setChips(); });

// YouTube preview with the IFrame API so the "Now" buttons can read the current time
let pvTimer, player = null, playerVid = '', apiReady = false, pendingLoad = null;
window.onYouTubeIframeAPIReady = () => { apiReady = true; if (pendingLoad) { pendingLoad(); pendingLoad = null; } };
(() => { const t = document.createElement('script'); t.src = 'https://www.youtube.com/iframe_api'; document.head.appendChild(t); })();
function loadVideo(id, s, e, play) {
  const run = () => {
    $('#pvMsg').hidden = true; $('#player').hidden = false;
    const opts = { videoId: id, startSeconds: s || 0 }; if (e) opts.endSeconds = e;
    if (!player) player = new YT.Player('player', { host: 'https://www.youtube-nocookie.com', videoId: id, playerVars: { rel: 0, modestbranding: 1, start: Math.floor(s || 0), end: e ? Math.ceil(e) : undefined, playsinline: 1 }, events: { onReady: () => { if (play) player.playVideo(); } } });
    else if (play) player.loadVideoById(opts); else player.cueVideoById(opts);
    playerVid = id;
  };
  if (apiReady) run(); else pendingLoad = run;
}
function lenText() {
  const s = secs($('#start').value), e = secs($('#end').value), t = secs($('#thumb').value), only = $('#thumbOnly').checked;
  let txt = '';
  if (!only && s != null && e != null && e > s) txt = 'Clip length: ' + fmt(e - s) + '  (' + fmt(s) + ' to ' + fmt(e) + ')';
  if (t != null) txt += (txt ? '  ·  ' : '') + 'Thumbnail at ' + fmt(t);
  $('#len').textContent = txt;
}
function preview(force) {
  clearTimeout(pvTimer);
  pvTimer = setTimeout(() => {
    lenText();
    const id = vid($('#url').value), s = secs($('#start').value), e = secs($('#end').value);
    if (!id) { $('#pvMsg').hidden = false; $('#player').hidden = true; return; }
    if (id !== playerVid || force) loadVideo(id, s, (e != null && (s == null || e > s)) ? e : null, force);
  }, force ? 0 : 450);
}
['#url', '#start', '#end', '#thumb'].forEach(s => $(s).addEventListener('input', () => preview(false)));
$('#replay').onclick = () => preview(true);
document.querySelectorAll('[data-set]').forEach(b => b.onclick = () => {
  if (!player || !player.getCurrentTime) { $('#err').textContent = 'Load the preview first, then pause it on the moment you want.'; return; }
  const t = player.getCurrentTime(); $('#' + b.dataset.set).value = fmt(t) + (t % 1 >= .05 ? '.' + String(Math.floor(t % 1 * 10)) : '');
  if (b.dataset.set === 'thumb') player.pauseVideo();
  $('#err').textContent = ''; lenText();
});
$('#thumbShow').onclick = () => { const id = vid($('#url').value), t = secs($('#thumb').value); if (!id || t == null) { $('#err').textContent = 'Add a link and a thumbnail time first.'; return; } loadVideo(id, t, null, false); setTimeout(() => { try { player.seekTo(t, true); player.pauseVideo(); } catch (e) { } }, 600); };
$('#thumbOnly').onchange = () => { $('#clipTimes').classList.toggle('dim', $('#thumbOnly').checked); lenText(); };

async function submit() {
  $('#err').textContent = '';
  const body = { url: $('#url').value.trim(), start: $('#start').value.trim(), end: $('#end').value.trim(), thumb: $('#thumb').value.trim(), thumbOnly: $('#thumbOnly').checked, name: $('#name').value.trim(), formats: [...fmts], mode };
  if (!body.url) { $('#err').textContent = 'Paste a YouTube link first.'; return; }
  if (body.thumb && secs(body.thumb) == null) { $('#err').textContent = 'The thumbnail time must look like 17:45 or 1:02:05.'; return; }
  if (body.thumbOnly) { if (!body.thumb) { $('#err').textContent = 'Pick a time for the thumbnail.'; return; } }
  else {
    const s = secs(body.start), e = secs(body.end);
    if (s == null || e == null) { $('#err').textContent = 'Times must look like 17:20 or 1:02:05.'; return; }
    if (e <= s) { $('#err').textContent = 'The end time has to be after the start time.'; return; }
  }
  $('#go').disabled = true;
  try { await api('clip', body); await refresh(); $('#jobsTitle').scrollIntoView({ behavior: 'smooth' }); } catch (x) { $('#err').textContent = x.message; }
  $('#go').disabled = false;
}
$('#go').onclick = submit;

// ---------------------------------------------------------------- jobs
function outLabel(o) {
  const r = ((o.name || '').match(/(4x5|9x16)/) || [, '16x9'])[1].replace('x', ':');
  return (/\.jpe?g/i.test(o.name) || /\.jpe?g($|\?)/i.test(o.url) ? 'Thumbnail ' : 'Video ') + r;
}
function renderJobs() {
  const box = $('#jobs'), jobs = state.jobs || [];
  if (!jobs.length) { box.innerHTML = '<div class="empty">No clips yet. Paste a link above, or open a Crave Clipper link from Claude.</div>'; return; }
  box.innerHTML = jobs.map(j => {
    const st = j.status, label = { queued: 'Waiting', running: 'Clipping', done: 'Done', error: 'Failed', cancelled: 'Cancelled' }[st] || st;
    const thumbs = (j.outputs || []).filter(o => /\.jpe?g/i.test(o.name || o.url));
    const imgs = st === 'done' && thumbs.length ? '<div class="thumbs">' + thumbs.map(o => '<a href="' + esc(o.url) + '" target="_blank" rel="noopener"><img src="' + esc(o.url) + '" alt=""></a>').join('') + '</div>' : '';
    const outs = st === 'done' ? (j.outputs || []).map(o => '<a class="btn small dl" href="' + esc(o.downloadUrl || o.url) + '">↓ ' + esc(outLabel(o)) + '</a>').join('') : '';
    const times = j.thumbOnly ? 'Thumbnail only at ' + fmt(j.thumb) : fmt(j.start) + ' to ' + fmt(j.end) + (j.thumb != null ? ' &middot; thumbnail at ' + fmt(j.thumb) : '');
    return '<div class="job"><div class="jtop"><span class="jname">' + esc(j.name) + '</span><span class="pill ' + st + '">' + label + '</span></div>' +
      '<div class="jmeta">' + times + ' &middot; ' + (j.formats || []).map(f => f.replace('x', ':')).join(', ') + (st === 'running' || st === 'queued' ? ' &middot; ' + esc(j.stage) : '') + '</div>' +
      (st === 'running' ? '<div class="bar"><i style="width:' + (j.progress || 2) + '%"></i></div>' : '') +
      (st === 'error' ? '<div class="jerr">' + esc(j.error) + '</div>' : '') + imgs +
      '<div class="outs">' + outs +
      (st === 'error' || st === 'queued' ? '<button class="btn small" data-retry="' + esc(j.id) + '">' + (st === 'queued' ? 'Resend' : 'Retry') + '</button>' : '') +
      '<button class="btn small" data-load="' + esc(j.id) + '">Edit times</button>' +
      '<button class="btn small" data-remove="' + esc(j.id) + '">' + (st === 'running' ? 'Cancel' : 'Remove') + '</button></div></div>';
  }).join('');
}
$('#jobs').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  try {
    if (b.dataset.retry) await api('retry', { id: b.dataset.retry });
    if (b.dataset.remove) { if (!confirm('Remove this clip? Its files are deleted from the web app.')) return; await api('remove', { id: b.dataset.remove }); }
    if (b.dataset.load) {
      const j = state.jobs.find(x => x.id === b.dataset.load);
      if (j) { $('#url').value = j.url; $('#start').value = fmt(j.start); $('#end').value = fmt(j.end); $('#name').value = j.name; $('#thumb').value = j.thumb != null ? fmt(j.thumb) : ''; $('#thumbOnly').checked = !!j.thumbOnly; $('#thumbOnly').onchange(); fmts = new Set(j.formats); mode = j.mode; setChips(); preview(false); window.scrollTo({ top: 0, behavior: 'smooth' }); }
    }
    await refresh();
  } catch (x) { alert(x.message); }
});

function renderPc() {
  const w = state.worker, online = w && (state.now - w.lastSeen) < 60000;
  const el = $('#pc');
  el.className = 'pcstat ' + (online ? 'on' : 'off');
  el.innerHTML = '<i></i>' + (online ? (w.ready ? 'PC connected' : 'PC setting up its tools') : (w ? 'PC offline' : 'PC not connected'));
  const waiting = (state.jobs || []).some(j => j.status === 'queued');
  $('#pcBanner').hidden = !(!online && waiting) && !!w;
  $('#pcBanner').innerHTML = !w
    ? 'Your PC isn\'t connected yet. Install Crave Clipper on it, then open <b>Settings</b> here and click <b>Connect this PC</b> on the PC.'
    : 'Your PC is offline. Waiting clips start as soon as it\'s on with Crave Clipper running.';
}

async function refresh() {
  const r = await fetch('/api/state', { cache: 'no-store', credentials: 'same-origin' });
  if (r.status === 401) { showLogin(); return; }
  state = await r.json();
  if (state.error) { $('#err').textContent = state.error; return; }
  renderPc(); renderJobs();
  clearTimeout(timer);
  const busy = (state.jobs || []).some(j => j.status === 'running' || j.status === 'queued');
  timer = setTimeout(() => { if (!document.hidden) refresh(); else timer = setTimeout(refresh, 15000); }, busy ? 3000 : 20000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && state) refresh(); });

// ---------------------------------------------------------------- settings
$('#openSettings').onclick = () => {
  const link = 'http://localhost:8765/?connect=1&server=' + encodeURIComponent(location.origin) + '&key=' + encodeURIComponent(state.workerKey || '');
  $('#connectLink').href = link;
  $('#settings').showModal();
};
$('#sClose').onclick = () => $('#settings').close();

// ---------------------------------------------------------------- links from Claude (?url=...&start=...&go=1)
function applyParams(p) {
  if (p.get('url')) $('#url').value = p.get('url');
  if (p.get('start')) $('#start').value = p.get('start');
  if (p.get('end')) $('#end').value = p.get('end');
  if (p.get('name')) $('#name').value = p.get('name');
  if (p.get('thumb')) $('#thumb').value = p.get('thumb');
  if (p.get('thumbOnly') === '1') { $('#thumbOnly').checked = true; $('#thumbOnly').onchange(); }
  if (p.get('formats')) { const f = p.get('formats').split(',').map(x => x.trim().replace(':', 'x')).filter(x => ['16x9', '4x5', '9x16'].includes(x)); if (f.length) fmts = new Set(f); }
  if (p.get('mode') === 'fit' || p.get('mode') === 'crop') mode = p.get('mode');
  setChips(); preview(false);
  history.replaceState(null, '', '/');
  if (p.get('go') === '1') submit();
}

async function start() {
  const s = await (await fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' })).json().catch(() => ({ error: 'offline' }));
  if (s.error) { document.body.insertAdjacentHTML('afterbegin', '<div class="banner bad" style="margin:20px">' + esc(s.error) + '</div>'); return; }
  isSetup = !!s.setup;
  if (!s.user) { showLogin(); return; }
  $('#login').hidden = true; $('#app').hidden = false;
  setChips();
  await refresh();
  if (pendingParams) { applyParams(pendingParams); pendingParams = null; }
}
if (location.search) pendingParams = new URLSearchParams(location.search);
start();
