// Crave Clipper web app (static, on GitHub Pages).
// There is no server: this page talks straight to the Upstash Redis database with the token you
// unlock it with (kept only in this browser). Your PC (Crave Clipper 1.2.0+) is the worker: it takes
// jobs from the same database, cuts them at home (YouTube blocks cloud servers) and writes the result
// back here. Then you choose per clip: Download (the PC sends the file through the database in 1 MB
// base64 pieces that expire after 30 min; this page deletes them once saved) or Save to Drive.
//
// Redis keys (shared with CraveClipper.ps1, keep them in step):
//   cc:job:<id>  JSON job, expires after 8 days      cc:jobs   list of job ids, newest first
//   cc:queue     ids waiting for the PC (RPUSH/LPOP)  cc:worker PC heartbeat JSON
//   cc:actions   requests for the PC (RPUSH/LPOP): {req, id, action: 'send'|'drive', file, names}
//               and for the timeline (timeline.js): {req, id, action: 'board'|'part', url|file, start, end}
//               and for a video picked on this PC: {action: 'find', name, size} and {action: 'marks', file, start, end}
//   cc:send:<req> {status: sending|ready|done|error, done, chunks, size, name, error}
//   cc:file:<req>:<n> base64 piece n of the file
const DB_URL = 'https://careful-flounder-197339.upstash.io';
const VERSION = '1.9.0';
const PC_NEEDS = '1.4.0';   // Download, Save to Drive and quality need this on the PC
const older = (a, b) => { a = String(a || '0').split('.').map(Number); b = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0); } return false; };
const OLD_PC = 'Your PC is running an older Crave Clipper, so it can\'t do this yet. On the PC, right-click the Crave Clipper tray icon and choose Check for updates (or close and reopen it).';
const JOB_TTL = 8 * 24 * 3600;
const $ = s => document.querySelector(s);
let state = null, fmts = new Set(['16x9']), mode = 'fit', quality = '1080', pendingParams = null, timer = null;

const vid = u => ((u || '').match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([A-Za-z0-9_-]{11})/) || [])[1] || '';
function secs(t) { t = String(t ?? '').trim(); if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t)) return null; return t.split(':').reduce((a, p) => a * 60 + parseFloat(p), 0); }
function fmt(s) { s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); }
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cleanName = n => String(n || '').replace(/[\\/:*?"<>|%^&!\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/\.+$/, '').slice(0, 90).trim();
// Redis Lua turns empty lists into {}, and Windows PowerShell can write a one-item list as the item itself
const arr = v => Array.isArray(v) ? v : v && typeof v === 'object' ? (Array.isArray(v.value) ? v.value : Object.keys(v).length ? [v] : []) : v ? [v] : [];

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
  document.querySelectorAll('#formats .chip').forEach(c => { const on = fmts.has(c.dataset.f); c.classList.toggle('on', on); c.setAttribute('aria-pressed', on); });
  document.querySelectorAll('#mode .chip').forEach(c => c.classList.toggle('on', c.dataset.m === mode));
  $('#quality').value = quality; $('#modeBox').hidden = !(fmts.has('4x5') || fmts.has('9x16')); moreText(); TL.paint();
}
document.querySelectorAll('#formats .chip').forEach(c => c.onclick = () => { fmts.has(c.dataset.f) ? fmts.delete(c.dataset.f) : fmts.add(c.dataset.f); if (!fmts.size) fmts.add(c.dataset.f); if (fmts.has(c.dataset.f)) TL.view(c.dataset.f); setChips(); });
document.querySelectorAll('#mode .chip').forEach(c => c.onclick = () => { mode = c.dataset.m; TL.setMode(mode); setChips(); });
const QUALITIES = { best: 'Best', 2160: '4K', 1440: '1440p', 1080: '1080p', 720: '720p', 480: '480p' };
$('#quality').onchange = () => { quality = $('#quality').value; moreText(); };
function moreText() { $('#moreText').textContent = ($('#thumb').value.trim() ? 'frame at ' + $('#thumb').value.trim() : 'no thumbnail') + ', ' + (QUALITIES[quality] || quality); }

// YouTube preview with the IFrame API so the "Now" buttons can read the current time
let pvTimer, player = null, playerVid = '', apiReady = false, pendingLoad = null;
window.onYouTubeIframeAPIReady = () => { apiReady = true; if (pendingLoad) { pendingLoad(); pendingLoad = null; } };
(() => { const t = document.createElement('script'); t.src = 'https://www.youtube.com/iframe_api'; document.head.appendChild(t); })();
function loadVideo(id, s, e, play) {
  const run = () => {
    $('#pvMsg').hidden = true; $('#player').hidden = false;
    const opts = { videoId: id, startSeconds: s || 0 }; if (e) opts.endSeconds = e;
    if (!player) player = new YT.Player('player', { host: 'https://www.youtube.com', videoId: id, playerVars: { rel: 0, modestbranding: 1, start: Math.floor(s || 0), end: e ? Math.ceil(e) : undefined, playsinline: 1 }, events: { onReady: () => { if (play) player.playVideo(); } } });
    else if (play) player.loadVideoById(opts); else player.cueVideoById(opts);
    playerVid = id;
  };
  if (apiReady) run(); else pendingLoad = run;
}
function lenText() {
  const s = secs($('#start').value), e = secs($('#end').value), only = $('#thumbOnly').checked;
  const joined = TL.joined;     // several scenes: their own total, without the gaps
  $('#len').textContent = only ? 'Thumbnail only' : joined ? TL.count + ' scenes, ' + fmt(Math.round(joined)) + ' long' : s != null && e != null && e > s ? fmt(Math.round(e - s)) + ' long' : '';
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
['#url', '#start', '#end', '#thumb'].forEach(s => $(s).addEventListener('input', () => { $('#err').textContent = ''; preview(false); moreText(); }));
const playerTime = () => { try { if (playerVid && player.getCurrentTime) return player.getCurrentTime(); } catch (e) { } $('#err').textContent = 'The video is still loading. Try again in a moment.'; return null; };
// A link is all it takes: the preview and the timeline open by themselves.
let openTimer;
const videoKey = () => { if (pickedNow()) return picked.key; const u = $('#url').value.trim().replace(/^"|"$/g, ''); return vid(u) || (/^([A-Za-z]:\\|\\\\).+\.\w{2,4}$/.test(u) || /^https?:\/\/[^\s/]+\/\S+/.test(u) ? u : ''); };
function openVideo(scenes) {
  clearTimeout(openTimer);
  const key = videoKey();
  $('#work').hidden = !key; if (!key) { TL.close(); return; }
  preview(false);
  if (scenes || key !== TL.key) { if (pickedNow()) TL.openFile(picked, scenes); else TL.open(scenes); }
}
// A video saved on this PC: the page plays the file itself, so there's no download and no preview to wait for.
// The link box shows its name, then its full path once the PC has found it.
let picked = null;
const pickedNow = () => !!picked && $('#url').value === picked.text;
function pickFile(file) {
  if (!file) return;
  $('#err').textContent = '';
  if (!/^video\//.test(file.type) && !/\.(mp4|mkv|webm|mov|m4v|avi)$/i.test(file.name)) { $('#pickErr').textContent = 'That isn\'t a video file.'; return; }
  $('#pickErr').textContent = '';
  TL.close();
  if (picked) URL.revokeObjectURL(picked.url);
  const f = picked = { key: 'pc:' + file.name + ':' + file.size + ':' + file.lastModified, file, url: URL.createObjectURL(file), path: '', problem: '', text: file.name, onFound: () => { const now = picked === f && pickedNow(); f.text = f.path; if (now) { $('#url').value = f.path; $('#err').textContent = ''; } } };
  $('#url').value = f.text;
  for (const i of ['#start', '#end', '#thumb', '#name']) $(i).value = '';
  openVideo();
}
$('#pick').hidden = matchMedia('(pointer: coarse)').matches;     // a phone would offer its own videos, which the PC doesn't have
$('#pick').onclick = () => $('#pickInput').click();
$('#pickInput').onchange = e => { pickFile(e.target.files[0]); e.target.value = ''; };
const dragsFile = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
addEventListener('dragover', e => { if (dragsFile(e)) { e.preventDefault(); document.body.classList.add('drop'); } });
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drop'); });
addEventListener('drop', e => { document.body.classList.remove('drop'); if (dragsFile(e)) { e.preventDefault(); if (!$('#app').hidden) pickFile(e.dataTransfer.files[0]); } });
$('#url').addEventListener('input', () => { clearTimeout(openTimer); openTimer = setTimeout(openVideo, 600); });
$('#url').addEventListener('keydown', e => { if (e.key === 'Enter') openVideo(); });
$('#thumbNow').onclick = () => {
  if (TL.ready) { $('#thumb').value = TL.now; moreText(); lenText(); return; }
  const t = playerTime(); if (t == null) return;
  $('#thumb').value = TL.exact(Math.floor(t * 10) / 10); moreText();
};
$('#thumbOnly').onchange = () => { $('#clipTimes').classList.toggle('dim', $('#thumbOnly').checked); lenText(); };

function makeJob(d) {
  let url = String(d.url || '').trim().replace(/^"|"$/g, ''), file = '';
  if (/^([A-Za-z]:\\|\\\\)/.test(url)) { file = url; url = ''; }   // a video on the PC, by its path
  else if (!/^https?:\/\//.test(url)) throw new Error('Paste a full video link (https://...), or the path of a video on your PC.');
  let thumb = null;
  if (d.thumb) { thumb = secs(d.thumb); if (thumb == null) throw new Error('The thumbnail time must look like 17:45 or 1:02:05.'); }
  let start, end;
  const scenes = d.thumbOnly ? null : d.scenes;
  if (scenes) { start = Math.min(...scenes.map(c => c.start)); end = Math.max(...scenes.map(c => c.end)); }
  else if (d.thumbOnly) { if (thumb == null) throw new Error('Pick a time for the thumbnail.'); start = thumb; end = thumb + 2; }
  else { start = secs(d.start); end = secs(d.end); }
  if (start == null || end == null) throw new Error('Times must look like 17:20 or 1:02:05.');
  if (end <= start) throw new Error('The end time has to be after the start time.');
  if (!scenes && end - start > 1800) throw new Error('Clips can be up to 30 minutes long.');
  const formats = d.formats.length ? d.formats : ['16x9'];
  const videoId = vid(url);
  const what = videoId || (file ? file.split('\\').pop().replace(/\.[^.]+$/, '').slice(0, 60) : '');
  const name = cleanName(d.name) || cleanName(`${d.thumbOnly ? 'Thumbnail' : 'Clip'} ${what} ${fmt(start).replace(/:/g, '.')}`);
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  return { id, url, file, videoId, name, start, end, thumb, thumbOnly: !!d.thumbOnly, ...(scenes ? { scenes } : {}), formats, mode: d.mode === 'crop' ? 'crop' : 'fit', quality: QUALITIES[d.quality] ? String(d.quality) : '1080', status: 'queued', stage: 'Waiting for your PC', progress: 0, error: '', outputs: [], created: Date.now(), updated: Date.now() };
}

async function submit() {
  $('#err').textContent = '';
  let j;
  try {
    if (pickedNow() && !picked.path) throw new Error(picked.problem || (pcOnline() ? 'Your PC is still finding this video. Try again in a few seconds.' : 'Open Crave Clipper on your PC, from the Start menu, so it can cut this video.'));
    j = makeJob({ url: $('#url').value, start: $('#start').value, end: $('#end').value, thumb: $('#thumb').value.trim(), thumbOnly: $('#thumbOnly').checked, name: $('#name').value, formats: [...fmts], mode, quality, ...TL.forJob() });
  }
  catch (x) { $('#err').textContent = x.message; return; }
  $('#go').disabled = true;
  try {
    await pipe([
      ['SET', 'cc:job:' + j.id, JSON.stringify(j), 'EX', JOB_TTL],
      ['LPUSH', 'cc:jobs', j.id], ['LTRIM', 'cc:jobs', 0, 99],
      ['RPUSH', 'cc:queue', j.id],
    ]);
    await refresh(); $('#jobsTitle').scrollIntoView({ behavior: 'smooth', block: 'center' });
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
// What went wrong, in plain words. The PC passes on yt-dlp's and FFmpeg's own messages; those stay under Details.
function explain(raw) {
  const e = String(raw || '');
  if (/isn.t on the PC|is gone/i.test(e)) return 'That video file isn\'t on your PC any more.';
  if (/not a bot|Sign in to confirm you/i.test(e)) return 'YouTube is refusing downloads right now. Wait ten minutes, then try again.';
  if (/private video|members-only|join this channel|been removed|been terminated|video (is )?unavailable|not available in your country|confirm your age|age-restricted|copyright/i.test(e)) return 'YouTube doesn\'t allow this video to be downloaded (private, removed or restricted).';
  if (/live event will begin|premieres in|is live/i.test(e)) return 'This video hasn\'t finished airing yet.';
  if (/no space left|not enough space/i.test(e)) return 'Your PC is out of disk space.';
  if (/HTTP Error|403|fragment|timed? ?out|getaddrinfo|connection|unable to download|requested format/i.test(e)) return 'The download from YouTube was interrupted. Try again.';
  if (/ERROR|\[|0x|\\/.test(e) || !e) return 'This clip didn\'t finish. Try again.';
  return e;     // the app's own messages are already readable
}
const notes = {};   // job id -> a problem with Download or Save to Drive, shown on that clip
const RECENT = 60 * 60000;
let showAll = false;
function jobRow(j) {
  const st = j.status, outs = arr(j.outputs), scenes = arr(j.scenes), id = esc(j.id), off = !pcOnline();
  const times = j.thumbOnly ? 'Thumbnail at ' + fmt(j.thumb) : scenes.length > 1 ? scenes.length + ' scenes, ' + fmt(scenes.reduce((a, c) => a + c.end - c.start, 0)) + ' long' : fmt(j.start) + ' to ' + fmt(j.end);
  const shown = arr(j.formats).map(f => esc(f.replace('x', ':'))).join(', ');
  const stage = off ? 'Waiting for Crave Clipper to open on your PC' : st === 'queued' ? 'Waiting for its turn' : esc(j.stage || 'Working');
  const files = st !== 'done' ? '' : outs.map(o => {
    const k = j.id + '|' + o.name, d = dl[k], what = outs.length > 1 ? ' ' + esc(outLabel(o).replace(/^Video /, '')) : '', tip = ' title="' + esc(o.name + (o.size ? ', ' + mb(o.size) : '')) + '"';
    return d && d.ready ? '<button class="btn small primary" data-save="' + esc(k) + '">Save' + what + '</button>'
      : '<button class="btn small" data-get="' + esc(k) + '"' + tip + (d ? ' disabled' : '') + '>' + (d ? esc(d.msg) : 'Download' + what) + '</button>';
  }).join('') ; const drive = st !== 'done' || !outs.length ? '' : j.drive ? '<a href="' + esc(driveSearch(j.name)) + '" target="_blank" rel="noopener">Open in Drive</a>'
    : j.canDrive === false ? '' : '<button data-drive="' + id + '"' + (dl[j.id] ? ' disabled' : '') + '>Save to Drive</button>';
  const plain = st === 'error' ? explain(j.error) : '';
  return '<div class="job">' + (st === 'done' && j.preview ? '<img class="pic" src="' + esc(j.preview) + '" alt="">' : '') +
    '<div class="jbody"><div class="jname">' + esc(j.name) + '</div><div class="jmeta">' + times + ' &middot; ' + shown + (j.drive ? ' &middot; in Google Drive' : '') + '</div>' +
    (st === 'running' || st === 'queued' ? '<div class="jstage">' + stage + (st === 'running' && !off && j.progress ? ' ' + (+j.progress) + '%' : '') + '</div>' : '') +
    (st === 'running' && !off ? '<div class="bar"><i style="width:' + (+j.progress || 2) + '%"></i></div>' : '') +
    (dl[j.id] ? '<div class="jstage">' + esc(dl[j.id].msg) + '</div>' : '') +
    (st === 'cancelled' ? '<div class="jmeta">Cancelled</div>' : '') +
    (plain ? '<div class="jnote">' + esc(plain) + '</div>' + (plain !== j.error && j.error ? '<details class="why" data-why="' + id + '"><summary>Details</summary><div>' + esc(j.error) + '</div></details>' : '') : '') +
    (notes[j.id] ? '<div class="jnote" role="alert">' + esc(notes[j.id]) + '</div>' : '') + '</div>' +
    '<div class="outs">' + files +
    (st === 'error' || st === 'cancelled' ? '<button class="btn small" data-retry="' + id + '">Try again</button>' : '') +
    (st === 'running' ? '<button class="btn small quiet" data-remove="' + id + '">Cancel</button>' : '') +
    '<details class="menu" data-menu="' + id + '"><summary class="icon" aria-label="More for ' + esc(j.name) + '" title="More"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg></summary><div class="pop">' + drive +
    '<button data-load="' + id + '">Edit</button>' + (st === 'running' ? '' : '<button data-remove="' + id + '">Remove</button>') + '</div></details></div></div>';
}
// Clips that failed or were cancelled more than an hour ago fold away under the list.
const isOld = j => (j.status === 'error' || j.status === 'cancelled') && Date.now() - (j.updated || j.created || 0) > RECENT;
function renderJobs() {
  if (!state) return;
  const opened = new Set([...document.querySelectorAll('.why[open]')].map(d => d.dataset.why)), menu = document.querySelector('.menu[open][data-menu]');   // keep Details and a clip's menu open across redraws
  const old = state.jobs.filter(isOld), jobs = state.jobs.filter(j => !isOld(j)), some = showAll ? jobs : jobs.slice(0, 6);
  put('#jobs', jobs.length ? some.map(jobRow).join('') + (jobs.length > some.length ? '<button class="btn small" data-all="1">Show ' + (jobs.length - some.length) + ' more</button>' : '')
    : '<div class="empty">No clips yet. Paste a link above to start one.</div>');
  $('#failed').hidden = !old.length; $('#failedTitle').textContent = old.length + (old.length > 1 ? ' older clips that didn\'t finish' : ' older clip that didn\'t finish');
  put('#failedJobs', old.map(jobRow).join(''));
  document.querySelectorAll('.why').forEach(d => { d.open = opened.has(d.dataset.why); });
  if (menu) document.querySelectorAll('.menu[data-menu]').forEach(d => { if (d.dataset.menu === menu.dataset.menu) d.open = true; });
}
// Only redraws when something changed, so the list doesn't flicker or lose the keyboard's place every few seconds.
const drawn = {};
function put(where, html) { if (drawn[where] !== html) $(where).innerHTML = drawn[where] = html; }
// The ... menus: one open at a time, closed by a choice, a click elsewhere or Escape.
document.addEventListener('click', e => document.querySelectorAll('.menu[open]').forEach(m => { if (!m.contains(e.target) || e.target.closest('.pop button:not([data-stay]),.pop a')) m.open = false; }));
document.addEventListener('keydown', e => { const m = e.key === 'Escape' && document.querySelector('.menu[open]'); if (m) { m.open = false; m.querySelector('summary').focus(); } });
const forget = ids => pipe(ids.flatMap(id => [['LREM', 'cc:queue', 0, id], ['LREM', 'cc:jobs', 0, id], ['DEL', 'cc:job:' + id]]));
// Removing is instant and never asks; Undo puts the clips back for a few seconds after.
let removed = [], undoTimer;
async function removeClips(jobs) {
  if (!jobs.length) return;
  const ids = jobs.map(j => j.id);
  state.jobs = state.jobs.filter(j => !ids.includes(j.id)); renderJobs();
  await forget(ids);
  removed = jobs; $('#undoText').textContent = jobs.length > 1 ? jobs.length + ' clips removed' : 'Clip removed'; $('#undoBar').hidden = false;
  clearTimeout(undoTimer); undoTimer = setTimeout(() => { $('#undoBar').hidden = true; removed = []; }, 8000);
}
$('#undo').onclick = async () => {
  const back = removed; removed = []; clearTimeout(undoTimer); $('#undoBar').hidden = true;
  try {
    await pipe(back.flatMap(j => [['SET', 'cc:job:' + j.id, JSON.stringify(j), 'EX', JOB_TTL], ['LPUSH', 'cc:jobs', j.id], ...(j.status === 'queued' ? [['RPUSH', 'cc:queue', j.id]] : [])]));
    await refresh();
  } catch (x) { offline(x); }
};
$('#clearFailed').onclick = async () => { try { await removeClips(state.jobs.filter(isOld)); await refresh(); } catch (x) { offline(x); } };
// ---------------------------------------------------------------- Download / Save to Drive
const dl = {};   // per file (jobId|name) or per job (Save to Drive): {msg, ready, blob, name}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pcOnline = () => state && state.worker && (Date.now() - state.worker.lastSeen) < 60000;
const newReq = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
async function ask(action, j, file) {
  const req = newReq();
  await redis('RPUSH', 'cc:actions', JSON.stringify({ req, id: j.id, action, file: file || '', names: arr(j.outputs).map(o => o.name) }));
  return req;
}
async function waitFor(req, onProgress) {
  const t0 = Date.now();
  while (Date.now() - t0 < 15 * 60000) {
    await sleep(1500);
    const s = await redis('GET', 'cc:send:' + req);
    if (!s) { if (Date.now() - t0 > 45000) throw new Error(pcOnline() ? 'Your PC didn\'t answer. Try again.' : 'Crave Clipper isn\'t running on your PC. Open it there from the Start menu and try again.'); continue; }
    const v = JSON.parse(s);
    if (v.status === 'error') throw new Error(v.error || 'The PC couldn\'t do that.');
    if (v.status === 'ready' || v.status === 'done') return v;
    onProgress && onProgress(v);
  }
  throw new Error('That took too long. Try again.');
}
const mime = n => /\.mp4$/i.test(n) ? 'video/mp4' : /\.jpe?g$/i.test(n) ? 'image/jpeg' : 'application/octet-stream';
async function fetchFile(req, v, onProgress) {
  const parts = [];
  for (let i = 0; i < v.chunks; i += 4) {
    const keys = []; for (let k = i; k < Math.min(v.chunks, i + 4); k++) keys.push(['GET', 'cc:file:' + req + ':' + k]);
    const got = await pipe(keys);
    got.forEach(b64 => { if (!b64) throw new Error('The file expired. Try again.'); const bin = atob(b64), u = new Uint8Array(bin.length); for (let x = 0; x < bin.length; x++) u[x] = bin.charCodeAt(x); parts.push(u); });
    onProgress && onProgress(Math.min(v.chunks, i + 4), v.chunks);
  }
  const del = [['DEL', 'cc:send:' + req]]; for (let k = 0; k < v.chunks; k++) del.push(['DEL', 'cc:file:' + req + ':' + k]);
  pipe(del).catch(() => { });
  return new Blob(parts, { type: mime(v.name) });
}
const touch = matchMedia('(pointer: coarse)').matches;
async function saveBlob(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (touch && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
async function download(key) {
  const [id, name] = [key.slice(0, key.indexOf('|')), key.slice(key.indexOf('|') + 1)];
  const j = state.jobs.find(x => x.id === id); if (!j) return;
  const fail = m => { notes[id] = m; renderJobs(); };
  delete notes[id];
  if (state.worker && older(state.worker.version, PC_NEEDS)) { fail(OLD_PC); return; }
  if (!pcOnline()) { fail('Crave Clipper isn\'t running on your PC, so it can\'t send the file. Open it there from the Start menu and try again.'); return; }
  const set = msg => { dl[key] = { msg }; renderJobs(); };
  try {
    set('Asking your PC...');
    const req = await ask('send', j, name);
    const v = await waitFor(req, p => set('PC sending ' + Math.round(100 * (p.done || 0) / (p.chunks || 1)) + '%'));
    const blob = await fetchFile(req, v, (a, b) => set('Downloading ' + Math.round(100 * a / b) + '%'));
    if (touch) { dl[key] = { ready: true, blob, name: v.name || name }; renderJobs(); }   // a tap is needed to open Save/Share
    else { await saveBlob(blob, v.name || name); delete dl[key]; renderJobs(); }
  } catch (x) { delete dl[key]; fail(x.message); }
}
async function toDrive(id) {
  const j = state.jobs.find(x => x.id === id); if (!j) return;
  const fail = m => { notes[id] = m; renderJobs(); };
  delete notes[id];
  if (state.worker && older(state.worker.version, PC_NEEDS)) { fail(OLD_PC); return; }
  if (!pcOnline()) { fail('Crave Clipper isn\'t running on your PC. Open it there from the Start menu and try again.'); return; }
  dl[id] = { msg: 'Saving to Drive...' }; renderJobs();
  try { const req = await ask('drive', j); await waitFor(req); redis('DEL', 'cc:send:' + req).catch(() => { }); }
  catch (x) { fail(x.message); }
  delete dl[id]; await refresh();
}

async function jobClick(e) {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.all) { showAll = true; renderJobs(); return; }
  if (b.dataset.get) { download(b.dataset.get); return; }
  if (b.dataset.drive) { toDrive(b.dataset.drive); return; }
  if (b.dataset.save) { const d = dl[b.dataset.save]; if (d && d.blob) { await saveBlob(d.blob, d.name); delete dl[b.dataset.save]; renderJobs(); } return; }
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
        await removeClips([j || state.jobs.find(x => x.id === b.dataset.remove)].filter(Boolean));
      }
    }
    if (b.dataset.load) {
      const j = state.jobs.find(x => x.id === b.dataset.load);
      if (j) { TL.close(); $('#url').value = j.url || j.file || ''; $('#start').value = TL.exact(j.start); $('#end').value = TL.exact(j.end); $('#name').value = j.name; $('#thumb').value = j.thumb != null ? TL.exact(j.thumb) : ''; $('#thumbOnly').checked = !!j.thumbOnly; $('#thumbOnly').onchange(); fmts = new Set(arr(j.formats)); mode = j.mode; quality = j.quality || '1080'; setChips(); openVideo(arr(j.scenes).length ? arr(j.scenes) : null); window.scrollTo({ top: 0, behavior: 'smooth' }); }
    }
    await refresh();
  } catch (x) { offline(x); }
}
$('#jobs').addEventListener('click', jobClick); $('#failedJobs').addEventListener('click', jobClick);

// The PC's key expires an hour after Crave Clipper closes, so a missing key usually means "closed", not "never connected".
function pcKnown() {
  try { if (state.worker) localStorage.setItem('cc_pc', '1'); if (localStorage.getItem('cc_pc')) return true; } catch (e) { }
  return !!state.worker || state.jobs.some(j => j.status === 'done');
}
function renderPc() {
  const w = state.worker, online = pcOnline(), known = pcKnown(), old = online && older(w.version, PC_NEEDS);
  $('#pc').className = 'pcstat ' + (online ? 'on' : 'off');
  $('#pc').innerHTML = '<i></i>' + (online ? (w.ready ? 'PC ready' : 'PC setting up its tools') : known ? 'Crave Clipper is closed on your PC' : 'PC not connected');
  $('#pcBanner').hidden = known && !old;
  $('#pcBanner').innerHTML = old ? 'Your PC has Crave Clipper ' + esc(w.version) + ', which is too old for this page. On the PC, right-click its tray icon and choose <b>Check for updates</b>.'
    : 'Connect your PC once: install Crave Clipper on it, then open <b>Settings</b> here, on that PC, and click <b>Connect this PC</b>.';
}

// Losing the connection for a moment is normal; say so up top, and only if it lasts.
let misses = 0;
function offline(x) { $('#pc').className = 'pcstat off'; $('#pc').innerHTML = '<i></i>' + esc(x.message); }
async function refresh() {
  clearTimeout(timer);
  try {
    const [ids, worker, ttl] = await pipe([['LRANGE', 'cc:jobs', 0, 49], ['GET', 'cc:worker'], ['TTL', 'cc:worker']]);
    let jobs = [];
    if (ids && ids.length) {
      const vals = await redis('MGET', ...ids.map(i => 'cc:job:' + i));
      const gone = [];
      vals.forEach((v, i) => { if (v) jobs.push(JSON.parse(v)); else gone.push(ids[i]); });
      if (gone.length) pipe(gone.map(g => ['LREM', 'cc:jobs', 0, g])).catch(() => { });
    }
    jobs.sort((a, b) => (b.created || 0) - (a.created || 0));    // an undone removal goes back to its place
    const w = worker ? JSON.parse(worker) : null;
    // the PC renews this key for an hour each time, so its age doesn't depend on the two clocks agreeing
    if (w && ttl > 0) w.lastSeen = Date.now() - (3600 - ttl) * 1000;
    state = { jobs, worker: w }; misses = 0;
    renderPc(); renderJobs();
  } catch (x) { if (store.get() && ++misses > 1) offline(x); }
  const busy = misses || TL.waiting || state && state.jobs.some(j => j.status === 'running' || j.status === 'queued');
  timer = setTimeout(() => { if (!document.hidden) refresh(); else timer = setTimeout(refresh, 15000); }, busy ? 3000 : 20000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && state) refresh(); });

// ---------------------------------------------------------------- settings
$('#openSettings').onclick = () => {
  $('#connectLink').href = 'http://localhost:8765/?connect=1&server=' + encodeURIComponent(DB_URL) + '&key=' + encodeURIComponent(store.get());
  $('#settings').showModal();
};
$('#sClose').onclick = () => $('#settings').close();

// ---------------------------------------------------------------- links from Claude (?url=...&start=...&end=...)
function applyParams(p) {
  if (p.get('url')) $('#url').value = p.get('url');
  if (p.get('start')) $('#start').value = p.get('start');
  if (p.get('end')) $('#end').value = p.get('end');
  if (p.get('name')) $('#name').value = p.get('name');
  if (p.get('thumb')) $('#thumb').value = p.get('thumb');
  if (p.get('thumbOnly') === '1') { $('#thumbOnly').checked = true; $('#thumbOnly').onchange(); }
  if (p.get('formats')) { const f = p.get('formats').split(',').map(x => x.trim().replace(':', 'x')).filter(x => ['16x9', '4x5', '9x16'].includes(x)); if (f.length) fmts = new Set(f); }
  if (p.get('mode') === 'fit' || p.get('mode') === 'crop') mode = p.get('mode');
  if (QUALITIES[p.get('quality')]) quality = p.get('quality');
  if ($('#thumb').value) $('#more').open = true;
  setChips(); openVideo();
  history.replaceState(null, '', location.pathname);
  // Links used to cut straight away with go=1. Now every link opens the preview and the timeline first,
  // and nothing is cut until Clip it is pressed.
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
