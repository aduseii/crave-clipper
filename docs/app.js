// Crave Clipper web app (static, on GitHub Pages).
// There is no server: this page talks straight to the Upstash Redis database with the token you
// unlock it with (kept only in this browser). Your PC (Crave Clipper 1.2.0+) is the worker: it takes
// jobs from the same database, cuts them at home (YouTube blocks cloud servers), saves them to
// Google Drive (My Drive\Crave Clipper\Clips) and writes the result back here.
//
// Redis keys (shared with CraveClipper.ps1, keep them in step):
//   cc:job:<id>  JSON job, expires after 8 days      cc:jobs   list of job ids, newest first
//   cc:queue     ids waiting for the PC (RPUSH/LPOP)  cc:worker PC heartbeat JSON
const DB_URL = 'https://careful-flounder-197339.upstash.io';
const VERSION = '1.2.0';
const JOB_TTL = 8 * 24 * 3600;
const $ = s => document.querySelector(s);
let state = null, fmts = new Set(['16x9', '4x5']), mode = 'fit', pendingParams = null, timer = null;

const vid = u => ((u || '').match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([A-Za-z0-9_-]{11})/) || [])[1] || '';
function secs(t) { t = String(t ?? '').trim(); if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t)) return null; return t.split(':').reduce((a, p) => a * 60 + parseFloat(p), 0); }
function fmt(s) { s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); }
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cleanName = n => String(n || '').replace(/[\\/:*?"<>|%^&!\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/\.+$/, '').slice(0, 90).trim();
const arr = v => Array.isArray(v) ? v : [];   // Redis Lua turns empty lists into {}

// ---------------------------------------------------------------- database
const store = {
  get() { try { return localStorage.getItem('cc_token') || ''; } catch (e) { return memToken; } },
  set(v) { memToken = v; try { v ? localStorage.setItem('cc_token', v) : localStorage.removeItem('cc_token'); } catch (e) { } },
};
let memToken = '';
async function call(body, path = '') {
  const tok = store.get();
  if (!tok) { showLogin(); throw new Error('Unlock first.'); }
  let r;
  try { r = await fetch(DB_URL + path, { method: 'POST', headers: { Authorization: 'Bearer ' + tok }, body: JSON.stringify(body), cache: 'no-store' }); }
  catch (e) { throw new Error('No connection. Check your internet and try again.'); }
  if (r.status === 401) { store.set(''); showLogin('That token was refused. Paste it again.'); throw new Error('Token refused.'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j && j.error) || 'Database error ' + r.status);
  return j;
}
async function redis(...cmd) { const j = await call(cmd); if (j.error) throw new Error(j.error); return j.result; }
async function pipe(cmds) {
  const a = await call(cmds, '/pipeline');
  return arr(a).map(x => { if (x.error) throw new Error(x.error); return x.result; });
}
const getJob = async id => { const s = await redis('GET', 'cc:job:' + id); return s ? JSON.parse(s) : null; };
const saveJob = j => { j.updated = Date.now(); return redis('SET', 'cc:job:' + j.id, JSON.stringify(j), 'EX', JOB_TTL); };

// ---------------------------------------------------------------- unlock
function showLogin(msg) {
  $('#app').hidden = true; $('#login').hidden = false;
  $('#loginTitle').textContent = 'Unlock Crave Clipper';
  $('#loginHint').innerHTML = 'Paste your <b>UPSTASH_REDIS_REST_TOKEN</b> (Upstash console &rsaquo; your crave-clipper database &rsaquo; REST API). It stays on this device only.';
  $('#loginErr').textContent = msg || '';
  setTimeout(() => $('#pw').focus(), 50);
}
$('#loginForm').onsubmit = async e => {
  e.preventDefault(); $('#loginErr').textContent = '';
  const t = $('#pw').value.trim().replace(/^["']|["']$/g, '').replace(/^UPSTASH_REDIS_REST_TOKEN=/, '').replace(/^["']|["']$/g, '');
  if (t.length < 20) { $('#loginErr').textContent = 'That doesn\'t look like the token. It\'s a long string of letters and numbers.'; return; }
  store.set(t);
  try { const p = await redis('PING'); if (p !== 'PONG') throw new Error(); $('#pw').value = ''; start(); }
  catch (x) { store.set(''); $('#loginErr').textContent = 'That token didn\'t work. Copy it again from Upstash.'; }
};
$('#logout').onclick = () => { if (!confirm('Lock Crave Clipper on this device? You\'ll need the token to open it again.')) return; store.set(''); $('#settings').close(); showLogin(); };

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

function makeJob(d) {
  const url = String(d.url || '').trim();
  if (!/^https?:\/\//.test(url)) throw new Error('Paste a full video link (https://...).');
  let thumb = null;
  if (d.thumb) { thumb = secs(d.thumb); if (thumb == null) throw new Error('The thumbnail time must look like 17:45 or 1:02:05.'); }
  let start, end;
  if (d.thumbOnly) { if (thumb == null) throw new Error('Pick a time for the thumbnail.'); start = thumb; end = thumb + 2; }
  else { start = secs(d.start); end = secs(d.end); }
  if (start == null || end == null) throw new Error('Times must look like 17:20 or 1:02:05.');
  if (end <= start) throw new Error('The end time has to be after the start time.');
  if (end - start > 1800) throw new Error('Clips can be up to 30 minutes long.');
  const formats = d.formats.length ? d.formats : ['16x9', '4x5'];
  const videoId = vid(url);
  const name = cleanName(d.name) || cleanName(`${d.thumbOnly ? 'Thumbnail' : 'Clip'} ${videoId} ${fmt(start).replace(/:/g, '.')}`);
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  return { id, url, videoId, name, start, end, thumb, thumbOnly: !!d.thumbOnly, formats, mode: d.mode === 'crop' ? 'crop' : 'fit', status: 'queued', stage: 'Waiting for your PC', progress: 0, error: '', outputs: [], created: Date.now(), updated: Date.now() };
}

async function submit() {
  $('#err').textContent = '';
  let j;
  try { j = makeJob({ url: $('#url').value, start: $('#start').value, end: $('#end').value, thumb: $('#thumb').value.trim(), thumbOnly: $('#thumbOnly').checked, name: $('#name').value, formats: [...fmts], mode }); }
  catch (x) { $('#err').textContent = x.message; return; }
  $('#go').disabled = true;
  try {
    await pipe([
      ['SET', 'cc:job:' + j.id, JSON.stringify(j), 'EX', JOB_TTL],
      ['LPUSH', 'cc:jobs', j.id], ['LTRIM', 'cc:jobs', 0, 99],
      ['RPUSH', 'cc:queue', j.id],
    ]);
    await refresh(); $('#jobsTitle').scrollIntoView({ behavior: 'smooth' });
  } catch (x) { $('#err').textContent = x.message; }
  $('#go').disabled = false;
}
$('#go').onclick = submit;

// ---------------------------------------------------------------- jobs
function outLabel(o) {
  const r = ((o.name || '').match(/(4x5|9x16)/) || [, '16x9'])[1].replace('x', ':');
  return (/\.jpe?g$/i.test(o.name || '') ? 'Thumbnail ' : 'Video ') + r;
}
const driveSearch = n => 'https://drive.google.com/drive/search?q=' + encodeURIComponent('"' + n + '"');
const mb = b => b ? (b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB') : '';
function renderJobs() {
  const box = $('#jobs'), jobs = state.jobs || [];
  if (!jobs.length) { box.innerHTML = '<div class="empty">No clips yet. Paste a link above, or open a Crave Clipper link from Claude.</div>'; return; }
  box.innerHTML = jobs.map(j => {
    const st = j.status, label = { queued: 'Waiting', running: 'Clipping', done: 'Done', error: 'Failed', cancelled: 'Cancelled' }[st] || st;
    const outs = arr(j.outputs);
    const img = st === 'done' && j.preview ? '<div class="thumbs"><img src="' + esc(j.preview) + '" alt=""></div>' : '';
    const files = st === 'done' && outs.length ? '<div class="files">' + outs.map(o => '<div><b>' + esc(o.name) + '</b> ' + esc(mb(o.size)) + '</div>').join('') +
      '<div style="margin-top:4px">' + (j.drive ? 'Saved in Google Drive &rsaquo; Crave Clipper &rsaquo; Clips, and on your PC.' : 'Saved on your PC in ' + esc(j.folder || 'Videos\\Sitcom Crave Clips') + '. Install Google Drive for desktop on the PC to get clips on your phone too.') + '</div></div>' : '';
    const links = st === 'done' && j.drive ? '<a class="btn small dl" href="' + esc(driveSearch(j.name)) + '" target="_blank" rel="noopener">Open in Drive</a>' : '';
    const times = j.thumbOnly ? 'Thumbnail only at ' + fmt(j.thumb) : fmt(j.start) + ' to ' + fmt(j.end) + (j.thumb != null ? ' &middot; thumbnail at ' + fmt(j.thumb) : '');
    return '<div class="job"><div class="jtop"><span class="jname">' + esc(j.name) + '</span><span class="pill ' + esc(st) + '">' + esc(label) + '</span></div>' +
      '<div class="jmeta">' + times + ' &middot; ' + arr(j.formats).map(f => esc(f.replace('x', ':'))).join(', ') + (st === 'running' || st === 'queued' ? ' &middot; ' + esc(j.stage) : '') + '</div>' +
      (st === 'running' ? '<div class="bar"><i style="width:' + (+j.progress || 2) + '%"></i></div>' : '') +
      (st === 'error' ? '<div class="jerr">' + esc(j.error) + '</div>' : '') + img + files +
      '<div class="outs">' + links +
      (st === 'error' || st === 'queued' || st === 'cancelled' ? '<button class="btn small" data-retry="' + esc(j.id) + '">' + (st === 'queued' ? 'Resend' : 'Retry') + '</button>' : '') +
      '<button class="btn small" data-load="' + esc(j.id) + '">Edit times</button>' +
      '<button class="btn small" data-remove="' + esc(j.id) + '">' + (st === 'running' ? 'Cancel' : 'Remove') + '</button></div></div>';
  }).join('');
}
$('#jobs').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  try {
    if (b.dataset.retry) {
      const j = await getJob(b.dataset.retry);
      if (j) { Object.assign(j, { status: 'queued', stage: 'Waiting for your PC', progress: 0, error: '' }); await saveJob(j); await pipe([['LREM', 'cc:queue', 0, j.id], ['RPUSH', 'cc:queue', j.id]]); }
    }
    if (b.dataset.remove) {
      const j = await getJob(b.dataset.remove);
      if (j && j.status === 'running') {
        // the PC stops it on its next progress report
        j.status = 'cancelled'; j.stage = 'Cancelling'; await saveJob(j); await redis('LREM', 'cc:queue', 0, j.id);
      } else {
        if (!confirm('Remove this clip from the list? The files stay in your Drive and on your PC.')) return;
        await pipe([['LREM', 'cc:queue', 0, b.dataset.remove], ['LREM', 'cc:jobs', 0, b.dataset.remove], ['DEL', 'cc:job:' + b.dataset.remove]]);
      }
    }
    if (b.dataset.load) {
      const j = state.jobs.find(x => x.id === b.dataset.load);
      if (j) { $('#url').value = j.url; $('#start').value = fmt(j.start); $('#end').value = fmt(j.end); $('#name').value = j.name; $('#thumb').value = j.thumb != null ? fmt(j.thumb) : ''; $('#thumbOnly').checked = !!j.thumbOnly; $('#thumbOnly').onchange(); fmts = new Set(arr(j.formats)); mode = j.mode; setChips(); preview(false); window.scrollTo({ top: 0, behavior: 'smooth' }); }
    }
    await refresh();
  } catch (x) { alert(x.message); }
});

function renderPc() {
  const w = state.worker, online = w && (Date.now() - w.lastSeen) < 60000;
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
  clearTimeout(timer);
  try {
    const [ids, worker] = await pipe([['LRANGE', 'cc:jobs', 0, 49], ['GET', 'cc:worker']]);
    let jobs = [];
    if (ids && ids.length) {
      const vals = await redis('MGET', ...ids.map(i => 'cc:job:' + i));
      const gone = [];
      vals.forEach((v, i) => { if (v) jobs.push(JSON.parse(v)); else gone.push(ids[i]); });
      if (gone.length) pipe(gone.map(g => ['LREM', 'cc:jobs', 0, g])).catch(() => { });
    }
    state = { jobs, worker: worker ? JSON.parse(worker) : null };
    $('#err').textContent = '';
    renderPc(); renderJobs();
  } catch (x) { if (store.get()) $('#err').textContent = x.message; }
  const busy = state && (state.jobs || []).some(j => j.status === 'running' || j.status === 'queued');
  timer = setTimeout(() => { if (!document.hidden) refresh(); else timer = setTimeout(refresh, 15000); }, busy ? 3000 : 20000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && state) refresh(); });

// ---------------------------------------------------------------- settings
$('#openSettings').onclick = () => {
  $('#connectLink').href = 'http://localhost:8765/?connect=1&server=' + encodeURIComponent(DB_URL) + '&key=' + encodeURIComponent(store.get());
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
  history.replaceState(null, '', location.pathname);
  if (p.get('go') === '1') submit();
}

async function start() {
  if (!store.get()) { showLogin(); return; }
  $('#login').hidden = true; $('#app').hidden = false;
  setChips();
  await refresh();
  if (pendingParams) { applyParams(pendingParams); pendingParams = null; }
}
// One-tap unlock: https://aduseii.github.io/crave-clipper/#k=<token> saves the token on this device
// (the part after # never leaves the browser), then clears it from the address bar.
(() => { const m = location.hash.match(/[#&]k=([^&]+)/); if (m) { store.set(decodeURIComponent(m[1])); history.replaceState(null, '', location.pathname + location.search); } })();
if (location.search) pendingParams = new URLSearchParams(location.search);
start();
