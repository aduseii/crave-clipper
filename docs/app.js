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
//   cc:send:<req> {status: sending|ready|done|error, done, chunks, size, name, error}
//   cc:file:<req>:<n> base64 piece n of the file
const DB_URL = 'https://careful-flounder-197339.upstash.io';
const VERSION = '1.6.0';
const PC_NEEDS = '1.4.0';   // Download, Save to Drive and quality need this on the PC
const older = (a, b) => { a = String(a || '0').split('.').map(Number); b = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0); } return false; };
const OLD_PC = 'Your PC is running an older Crave Clipper, so it can\'t do this yet. On the PC, right-click the Crave Clipper tray icon and choose Check for updates (or close and reopen it).';
const JOB_TTL = 8 * 24 * 3600;
const $ = s => document.querySelector(s);
let state = null, fmts = new Set(['16x9', '4x5']), mode = 'fit', quality = '1080', pendingParams = null, timer = null;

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
  document.querySelectorAll('#quality .chip').forEach(c => c.classList.toggle('on', c.dataset.q === quality));
}
document.querySelectorAll('#formats .chip').forEach(c => c.onclick = () => { fmts.has(c.dataset.f) ? fmts.delete(c.dataset.f) : fmts.add(c.dataset.f); if (!fmts.size) fmts.add(c.dataset.f); setChips(); });
document.querySelectorAll('#mode .chip').forEach(c => c.onclick = () => { mode = c.dataset.m; setChips(); TL.setMode(mode); });
const QUALITIES = { best: 'Best', 2160: '4K', 1440: '1440p', 1080: '1080p', 720: '720p', 480: '480p' };
document.querySelectorAll('#quality .chip').forEach(c => c.onclick = () => { quality = c.dataset.q; setChips(); });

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
  const formats = d.formats.length ? d.formats : ['16x9', '4x5'];
  const videoId = vid(url);
  const what = videoId || (file ? file.split('\\').pop().replace(/\.[^.]+$/, '').slice(0, 60) : '');
  const name = cleanName(d.name) || cleanName(`${d.thumbOnly ? 'Thumbnail' : 'Clip'} ${what} ${fmt(start).replace(/:/g, '.')}`);
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  return { id, url, file, videoId, name, start, end, thumb, thumbOnly: !!d.thumbOnly, ...(scenes ? { scenes } : {}), formats, mode: d.mode === 'crop' ? 'crop' : 'fit', quality: QUALITIES[d.quality] ? String(d.quality) : '1080', status: 'queued', stage: 'Waiting for your PC', progress: 0, error: '', outputs: [], created: Date.now(), updated: Date.now() };
}

async function submit() {
  $('#err').textContent = '';
  let j;
  try { j = makeJob({ url: $('#url').value, start: $('#start').value, end: $('#end').value, thumb: $('#thumb').value.trim(), thumbOnly: $('#thumbOnly').checked, name: $('#name').value, formats: [...fmts], mode, quality, ...TL.forJob() }); }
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
      (j.fromPc ? '<div style="margin-top:4px">Cut from your copy on the PC: ' + esc(j.fromPc) + ' (no download).</div>' : '') + '<div style="margin-top:4px">' + (j.drive ? 'Saved in Google Drive &rsaquo; Crave Clipper &rsaquo; Clips, and on your PC.' : 'On your PC in ' + esc(j.folder || 'Videos\\Sitcom Crave Clips') + '.') + '</div></div>' : '';
    const ask = st === 'done' && outs.length ? '<div class="ask">' + (j.drive ? 'Download a file, or open it in Drive:' : 'Download it, or save it to Drive?') + '</div><div class="outs">' +
      outs.map(o => { const k = j.id + '|' + o.name, d = dl[k]; return d && d.ready ? '<button class="btn small primary" data-save="' + esc(k) + '">Save ' + esc(outLabel(o)) + '</button>' :
        '<button class="btn small dl" data-get="' + esc(k) + '"' + (d ? ' disabled' : '') + '>' + (d ? esc(d.msg) : 'Download ' + esc(outLabel(o))) + '</button>'; }).join('') +
      (j.drive ? '<a class="btn small" href="' + esc(driveSearch(j.name)) + '" target="_blank" rel="noopener">Open in Drive</a>'
        : j.canDrive === false ? '' : '<button class="btn small" data-drive="' + esc(j.id) + '"' + (dl[j.id] ? ' disabled' : '') + '>' + (dl[j.id] ? esc(dl[j.id].msg) : 'Save to Drive') + '</button>') +
      '</div>' : '';
    const links = '';
    const times = j.thumbOnly ? 'Thumbnail only at ' + fmt(j.thumb) : (arr(j.scenes).length > 1 ? arr(j.scenes).length + ' scenes, ' + fmt(arr(j.scenes).reduce((a, c) => a + c.end - c.start, 0)) + ' long, from ' : '') + fmt(j.start) + ' to ' + fmt(j.end) + (j.thumb != null ? ' &middot; thumbnail at ' + fmt(j.thumb) : '');
    return '<div class="job"><div class="jtop"><span class="jname">' + esc(j.name) + '</span><span class="pill ' + esc(st) + '">' + esc(label) + '</span></div>' +
      '<div class="jmeta">' + times + ' &middot; ' + arr(j.formats).map(f => esc(f.replace('x', ':'))).join(', ') + (j.quality ? ' &middot; ' + esc(QUALITIES[j.quality] || j.quality) : '') + (st === 'running' || st === 'queued' ? ' &middot; ' + esc(j.stage) : '') + '</div>' +
      (st === 'running' ? '<div class="bar"><i style="width:' + (+j.progress || 2) + '%"></i></div>' : '') +
      (st === 'error' ? '<div class="jerr">' + esc(j.error) + '</div>' : '') + img + files + ask +
      '<div class="outs">' + links +
      (st === 'error' || st === 'queued' || st === 'cancelled' ? '<button class="btn small" data-retry="' + esc(j.id) + '">' + (st === 'queued' ? 'Resend' : 'Retry') + '</button>' : '') +
      '<button class="btn small" data-load="' + esc(j.id) + '">Edit times</button>' +
      '<button class="btn small" data-remove="' + esc(j.id) + '">' + (st === 'running' ? 'Cancel' : 'Remove') + '</button></div></div>';
  }).join('');
}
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
  if (state.worker && older(state.worker.version, PC_NEEDS)) { alert(OLD_PC); return; }
  const [id, name] = [key.slice(0, key.indexOf('|')), key.slice(key.indexOf('|') + 1)];
  const j = state.jobs.find(x => x.id === id); if (!j) return;
  if (!pcOnline()) { alert('Crave Clipper isn\'t running on your PC, so it can\'t send the file. Open it there from the Start menu and try again.'); return; }
  const set = msg => { dl[key] = { msg }; renderJobs(); };
  try {
    set('Asking your PC...');
    const req = await ask('send', j, name);
    const v = await waitFor(req, p => set('PC sending ' + Math.round(100 * (p.done || 0) / (p.chunks || 1)) + '%'));
    const blob = await fetchFile(req, v, (a, b) => set('Downloading ' + Math.round(100 * a / b) + '%'));
    if (touch) { dl[key] = { ready: true, blob, name: v.name || name }; renderJobs(); }   // a tap is needed to open Save/Share
    else { await saveBlob(blob, v.name || name); delete dl[key]; renderJobs(); }
  } catch (x) { delete dl[key]; renderJobs(); alert(x.message); }
}
async function toDrive(id) {
  if (state.worker && older(state.worker.version, PC_NEEDS)) { alert(OLD_PC); return; }
  const j = state.jobs.find(x => x.id === id); if (!j) return;
  if (!pcOnline()) { alert('Crave Clipper isn\'t running on your PC. Open it there from the Start menu and try again.'); return; }
  dl[id] = { msg: 'Saving to Drive...' }; renderJobs();
  try { const req = await ask('drive', j); await waitFor(req); redis('DEL', 'cc:send:' + req).catch(() => { }); }
  catch (x) { alert(x.message); }
  delete dl[id]; await refresh();
}

$('#jobs').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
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
        if (!confirm('Remove this clip from the list? The files stay on your PC (and in Drive if you saved them there).')) return;
        await pipe([['LREM', 'cc:queue', 0, b.dataset.remove], ['LREM', 'cc:jobs', 0, b.dataset.remove], ['DEL', 'cc:job:' + b.dataset.remove]]);
      }
    }
    if (b.dataset.load) {
      const j = state.jobs.find(x => x.id === b.dataset.load);
      if (j) { TL.close(); $('#url').value = j.url || j.file || ''; $('#start').value = TL.exact(j.start); $('#end').value = TL.exact(j.end); $('#name').value = j.name; $('#thumb').value = j.thumb != null ? TL.exact(j.thumb) : ''; $('#thumbOnly').checked = !!j.thumbOnly; $('#thumbOnly').onchange(); fmts = new Set(arr(j.formats)); mode = j.mode; quality = j.quality || '1080'; setChips(); preview(false); if (arr(j.scenes).length) TL.open(j.scenes); else window.scrollTo({ top: 0, behavior: 'smooth' }); }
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
  const old = online && older(w.version, PC_NEEDS);
  $('#pcBanner').hidden = !(!online && waiting) && !!w && !old;
  $('#pcBanner').innerHTML = !w
    ? 'Your PC isn\'t connected yet. Install Crave Clipper on it, then open <b>Settings</b> here and click <b>Connect this PC</b> on the PC.'
    : old ? 'Your PC has Crave Clipper ' + esc(w.version) + '. Quality choices, Download and Save to Drive need ' + PC_NEEDS + ' or newer. On the PC, right-click the Crave Clipper tray icon and choose <b>Check for updates</b>.'
    : 'Crave Clipper isn\'t running on your PC. Open it there from the Start menu and your waiting clips will start.';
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
  if (QUALITIES[p.get('quality')]) quality = p.get('quality');
  setChips(); preview(false);
  history.replaceState(null, '', location.pathname);
  if (p.get('go') === '1') submit(); else if (p.get('timeline') === '1') TL.open();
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
