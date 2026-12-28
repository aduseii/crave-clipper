// Crave Clipper timeline editor (loaded before app.js, whose helpers it uses: $, redis, waitFor...).
// The YouTube player won't let a page read its frames, so the PC supplies the pictures (Start-Prep in
// CraveClipper.ps1): a "board" of small frames for the whole video, and a small 360p copy of one "part"
// (up to 10 minutes), which this page plays, scrubs, and draws its thumbnails and sound wave from.
// A video picked with "Choose a video" (openFile) needs none of that: this page plays the file itself, and the
// PC only looks up where it is, and sends its shot changes and sound (Start-Prep: 'find' and 'marks').
// What you make is a list of scenes [{start, end, mode, x}] in playing order, in seconds of the full
// video. The PC cuts the final clip from the full-quality video with the same times.
const TL = (() => {
  const PC_VERSION = '1.6.0', FILE_VERSION = '1.8.0', MAX_PART = 600, MAX_SCENES = 12, MIN_LEN = 0.2;
  const TILE_H = 58, RULER_H = 20, WAVE_H = 40, STRIP_H = RULER_H + TILE_H + WAVE_H;
  const q = s => document.querySelector(s);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  let gen = 0, isOpen = false, src = null, board = null, boardImgs = [];
  let parts = [], part = null, loading = null;       // part: {start, end, off, fps, cuts, video, tiles, wave}; off = where the part starts inside its video file
  let picked = null, lost = false;                   // the file from this PC that's open, and whether the PC failed to find it
  let win = { a: 0, b: 180 };                        // the part marked on the overview
  let scenes = [], sel = null, undo = [], nextId = 1;
  let waiting = false;                               // the PC isn't there yet; app.js checks on it more often
  let t = 0, playing = false, raf = 0, volume = 1, muted = false, result = null, check = null, view = '16x9', pps = 10;   // pps = timeline pixels per second

  // ---------------------------------------------------------------- times
  function exact(s) {
    const ms = Math.round(s * 1000), f = ms % 1000;
    return fmt(Math.floor(ms / 1000)) + (f ? '.' + String(f).padStart(3, '0').replace(/0+$/, '') : '');
  }
  const frame = () => 1 / (part ? part.fps : 30);
  // Times are rounded DOWN to the millisecond: a hair past a frame's time would make ffmpeg skip that frame.
  const frameTime = n => Math.floor((part.start + n / part.fps) * 1000 + 1e-3) / 1000;
  const frameNo = s => Math.max(0, Math.floor((s - part.start) * part.fps + .1));   // the frame on screen at s
  const snapFrame = s => part ? frameTime(Math.max(0, Math.round((s - part.start) * part.fps))) : s;
  const partAt = s => part && s >= part.start - .001 && s <= part.end + .001 ? part : parts.find(p => s >= p.start - .001 && s < p.end);
  const sceneAt = s => scenes.find(c => s >= c.start - frame() / 2 && s < c.end - frame() / 2);
  const selected = () => scenes.find(c => c.id === sel);
  const tallView = () => fmts.has('4x5') ? '4x5' : '9x16';
  const total = () => scenes.reduce((a, c) => a + c.end - c.start, 0);
  const say = (m, bad) => { const e = q('#tlMsg'); e.textContent = m || ''; e.classList.toggle('bad', !!bad); q('#tlStat').classList.toggle('busy', !!m && !bad && (!part || !!loading) && !/^Drag/.test(m)); };

  // ---------------------------------------------------------------- asking the PC
  // Not running yet is normal (it doesn't start with Windows), so wait for it instead of failing.
  async function pcReady(my, need = PC_VERSION, then = 'The timeline loads by itself') {
    const why = () => !state ? 'Connecting...'
      : !pcOnline() ? 'Open Crave Clipper on your PC, from the Start menu. ' + then + ' once it\'s running.'
      : older(state.worker.version, need) ? 'Your PC has an older Crave Clipper (' + state.worker.version + '). Right-click its tray icon and choose Check for updates. ' + then + ' after that.' : '';
    if (why()) { waiting = true; refresh(); }
    while (my === gen && why()) { say(why()); await sleep(1000); }
    if (my === gen) waiting = false;
    return my === gen;
  }
  async function askPc(action, extra, onProgress) {
    const req = newReq();
    await redis('RPUSH', 'cc:actions', JSON.stringify({ req, id: req, action, ...src, ...extra }));
    return { req, v: await waitFor(req, onProgress) };
  }

  async function open(withScenes) {
    const raw = q('#url').value.trim().replace(/^"|"$/g, '');
    const file = /^([A-Za-z]:\\|\\\\)/.test(raw);
    if (!file && !/^https?:\/\//.test(raw)) return;
    const key = file ? raw : (vid(raw) || raw);
    if (isOpen && src.key === key) { if (withScenes) setScenes(withScenes); return; }
    close();
    const my = ++gen;
    isOpen = true; src = file ? { key, url: '', file: raw } : { key, url: raw, file: '' };
    q('#tlRetry').hidden = true;
    const s = secs($('#start').value), e = secs($('#end').value);
    if (withScenes) setScenes(withScenes);
    else if (s != null && e != null && e > s && !$('#thumbOnly').checked) setScenes([{ start: s, end: e, mode, x: .5 }]);
    await fromPc(my);
  }
  async function fromPc(my) {
    try {
      if (!await pcReady(my)) return;
      say('Asking your PC for the video...');
      const { req, v } = await askPc('board', {}, p => { if (my === gen) say((p.stage || 'Reading the video') + '...'); });
      redis('DEL', 'cc:send:' + req).catch(() => { });
      if (my !== gen) return;
      board = v.board; board.sheets = arr(board.sheets);
      if (board.title && !$('#name').value) $('#name').placeholder = cleanName(board.title);
      boardImgs = board.sheets.map(u => { const i = new Image(); i.referrerPolicy = 'no-referrer'; i.onload = () => drawOver(); i.src = u; return i; });
      q('#tlOver').hidden = board.duration <= MAX_PART;      // a short video is loaded whole, so there's no part to pick
      const first = scenes[0], near = first ? first.start : currentPreview();
      if (board.duration <= MAX_PART) win = { a: 0, b: board.duration };
      else if (first) win = windowFor(first);
      else { const a = clamp(near - 30, 0, board.duration - 180); win = { a, b: a + 180 }; }
      drawOver(); say('');
      if (first || board.duration <= MAX_PART || near > 0) loadPart();
      else say('Drag the white box to the part you want, then press Show this part.');
    } catch (x) { if (my === gen) { say(explain(x.message), true); q('#tlRetry').hidden = false; } }
  }

  // ---------------------------------------------------------------- a video file on this PC
  // f = {key, file, url, path, problem, onFound}. The page plays f.url (the file itself), so nothing is rendered or
  // sent. Browsers don't tell a page where a file is, so the PC looks it up by name and size to cut from it.
  async function openFile(f, withScenes) {
    if (isOpen && src.key === f.key) { if (withScenes) setScenes(withScenes); return; }
    close();
    const my = ++gen, s = secs($('#start').value), e = secs($('#end').value);
    isOpen = true; picked = f; src = { key: f.key, url: '', file: f.path || '' };
    if (withScenes) setScenes(withScenes);
    else if (s != null && e != null && e > s && !$('#thumbOnly').checked) setScenes([{ start: s, end: e, mode, x: .5 }]);
    say('Opening the video...');
    const v = mkVideo(f.url, true);
    const plays = await new Promise(ok => { v.onloadeddata = () => ok(v.videoWidth > 0 && isFinite(v.duration)); v.onerror = () => ok(false); setTimeout(() => ok(false), 15000); });
    if (my !== gen) { v.remove(); return; }
    if (!plays) {
      // some files (HEVC, MKV, AVI) don't play in browsers: the PC makes the small copy, as for YouTube
      v.remove();
      if (await locate(my, true) && my === gen) { picked = null; await fromPc(my); }
      return;
    }
    f.fps = f.fps || await guessFps(v);
    if (my !== gen) { v.remove(); return; }
    board = { duration: v.duration, title: f.file.name.replace(/\.[^.]+$/, ''), cols: 8, rows: 5, step: v.duration / 40, w: 160, h: 90, sheets: [1] };
    if (!$('#name').value) $('#name').placeholder = cleanName(board.title);
    q('#tlOver').hidden = board.duration <= MAX_PART;
    win = scenes[0] && scenes[0].start < board.duration ? windowFor(scenes[0]) : { a: 0, b: Math.min(board.duration, MAX_PART) };
    say(''); drawOver(); loadPart();
    overview(v, my);
    if (f.path) parts.forEach(p => marks(p, my)); else locate(my);
  }
  async function locate(my, needed) {
    const f = picked; lost = false; f.problem = ''; q('#tlRetry').hidden = true;
    try {
      if (!await pcReady(my, FILE_VERSION, needed ? 'The timeline loads by itself' : 'You can already pick your clip; it can be cut')) return false;
      say('Finding this video on your PC...');
      const { req, v } = await askPc('find', { name: f.file.name, size: f.file.size });
      redis('DEL', 'cc:send:' + req).catch(() => { });
      if (my !== gen) return false;
      f.path = v.path; src.file = v.path; f.onFound(); say('');
      // the PC's frame rate is exact; the one worked out here is close
      if (+v.fps && f.fps && Math.abs(v.fps - f.fps) > .0005) {
        f.fps = +v.fps;
        parts.forEach(p => { p.fps = f.fps; p.start = p.off = Math.round(p.start * f.fps) / f.fps; p.tiles.clear(); p.edges.clear(); });
        if (part && !playing) seek(t); paint();
      }
      parts.forEach(p => marks(p, my));
      return true;
    } catch (x) {
      if (my === gen) { lost = true; f.problem = explain(x.message); say(f.problem, true); q('#tlRetry').hidden = false; }
      return false;
    }
  }
  // shot changes and sound for a part that's already on screen. It works without them, so a failure is quiet.
  async function marks(p, my) {
    if (p.marked) return; p.marked = true;
    try {
      const { req, v } = await askPc('marks', { start: p.start, end: p.end });
      if (my !== gen) return;
      p.cuts = arr(v.cuts).map(Number); queueDraw();
      if (v.status === 'ready') wave(p, await fetchFile(req, v)); else redis('DEL', 'cc:send:' + req).catch(() => { });
    } catch (e) { p.marked = false; }
  }
  // counts the frames shown in about a second of (silent) playing
  async function guessFps(v) {
    if (!v.requestVideoFrameCallback) return 30;
    const at = [];
    await new Promise(ok => {
      const done = () => { clearTimeout(k); ok(); }, k = setTimeout(done, 2500);
      const each = (n, m) => { at.push(m.mediaTime); if (at.length > 1 && m.mediaTime - at[0] >= 1) done(); else v.requestVideoFrameCallback(each); };
      v.requestVideoFrameCallback(each); v.onended = done; v.play().catch(done);
    });
    v.pause();
    const gaps = at.slice(1).map((x, i) => x - at[i]).filter(g => g > .004), one = gaps.length ? [...gaps].sort((a, b) => a - b)[gaps.length >> 2] : 0;
    if (!one) return 30;
    const fps = gaps.reduce((a, g) => a + Math.round(g / one), 0) / gaps.reduce((a, g) => a + g, 0);
    const near = [24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60].sort((a, b) => Math.abs(a - fps) - Math.abs(b - fps))[0];
    return Math.abs(near - fps) < fps * .01 ? near : fps;
  }
  function seekTo(v, s) {
    return new Promise(ok => { const done = () => { clearTimeout(k); v.removeEventListener('seeked', done); ok(); }, k = setTimeout(done, 1500); v.addEventListener('seeked', done); v.currentTime = s; });
  }
  // the strip of small frames for the whole video
  async function overview(v, my) {
    const cv = document.createElement('canvas'), g = cv.getContext('2d'); cv.width = 1280; cv.height = 450; boardImgs = [cv];
    if (board.duration > MAX_PART) for (let i = 0; i < 40 && my === gen; i++) {
      await seekTo(v, i * board.step);
      if (my !== gen) break;
      const k = Math.min(160 / v.videoWidth, 90 / v.videoHeight), w = v.videoWidth * k, h = v.videoHeight * k;
      g.drawImage(v, i % 8 * 160 + (160 - w) / 2, Math.floor(i / 8) * 90 + (90 - h) / 2, w, h);
      if (i % 4 === 3) drawOver();
    }
    v.remove();
  }
  const currentPreview = () => { try { return playerVid === src.key ? player.getCurrentTime() || 0 : 0; } catch (e) { return 0; } };
  function windowFor(c) {
    const room = clamp((MAX_PART - (c.end - c.start)) / 2, 0, 20);
    const a = Math.max(0, c.start - room);
    return { a, b: Math.min(board ? board.duration : Infinity, a + MAX_PART, c.end + room) };
  }
  function close() {
    gen++; stop();
    parts.forEach(p => { p.video.remove(); p.grab.remove(); if (!picked) URL.revokeObjectURL(p.src); });
    q('#tlVideos').innerHTML = ''; picked = null; lost = false;
    parts = []; part = null; loading = null; board = null; boardImgs = []; scenes = []; sel = null; undo = []; isOpen = false; src = null; t = 0; waiting = false;
    q('#tlOver').hidden = true; q('#tlRetry').hidden = true; q('#name').placeholder = 'Denise Richards plane search'; q('#tlList').innerHTML = '';
    say(''); showStage(); syncForm();
  }

  // The timeline's own picture takes the YouTube player's place once it's loaded.
  function showStage() {
    // focus left in the hidden YouTube player would swallow every key
    if (part && document.activeElement && document.activeElement.tagName === 'IFRAME') document.activeElement.blur();
    q('#tlEdit').hidden = !part; q('#tlStageBox').hidden = !part; q('#preview').hidden = !!part; q('#tlStat').classList.toggle('big', !part);
    document.querySelectorAll('[data-tl]').forEach(e => { e.hidden = !part; });
    if (part) { try { if (player && player.pauseVideo) player.pauseVideo(); } catch (e) { } }
  }
  // typed times can point outside the part that's loaded
  function follow() {
    const c = scenes.length === 1 && scenes[0];
    if (!c || !board || loading || partAt(c.start) || c.start >= board.duration) return;
    win = windowFor(c); loadPart();
  }

  async function loadPart() {
    if (loading || !board) return;
    const my = gen, a = Math.floor(win.a), b = Math.min(Math.ceil(win.b), board.duration, a + MAX_PART);
    loading = { a, b }; buttons(); q('#tlRetry').hidden = true;
    if (picked) {
      const f = picked, p = newPart({ start: Math.round(a * f.fps) / f.fps, end: b, fps: f.fps, src: f.url });
      p.off = p.start;
      if (p.video.readyState < 2) await new Promise(ok => { p.video.onloadeddata = ok; setTimeout(ok, 8000); });
      await seekTo(p.video, p.off);
      if (my !== gen) return;
      showPart(p);
      if (f.path) marks(p, my);
      return;
    }
    const what = 'Part ' + fmt(a) + ' to ' + fmt(b) + ': ';
    try {
      if (!await pcReady(my)) return;
      say(what + 'asking your PC...');
      const { req, v } = await askPc('part', { start: a, end: b }, p => {
        if (my !== gen) return;
        say(what + (p.chunks ? 'sending ' + Math.round(100 * (p.done || 0) / p.chunks) + '%' : (p.stage || 'working').toLowerCase() + (p.pct ? ' ' + p.pct + '%' : '...')));
      });
      const blob = await fetchFile(req, v, (x, y) => { if (my === gen) say(what + 'loading ' + Math.round(100 * x / y) + '%'); });
      if (my !== gen) return;
      const p = newPart({ start: +v.start, end: +v.end, fps: +v.fps || 30, cuts: arr(v.cuts).map(Number), src: URL.createObjectURL(blob) });
      await new Promise((ok, no) => { p.video.onloadeddata = ok; p.video.onerror = () => no(new Error('This browser couldn\'t open the preview. Try Chrome, Edge or Safari.')); setTimeout(ok, 8000); });
      if (my !== gen) { p.video.remove(); p.grab.remove(); URL.revokeObjectURL(p.src); return; }
      p.end = Math.min(p.end, p.start + (p.video.duration || p.end - p.start));
      say(''); showPart(p); wave(p, blob);
    } catch (x) { if (my === gen) { loading = null; say(explain(x.message), true); buttons(); q('#tlRetry').hidden = false; } }
  }
  function newPart(o) {
    const p = { off: 0, cuts: [], tiles: new Map(), edges: new Map(), wave: null, ...o };
    p.video = mkVideo(p.src, muted); p.video.volume = volume; p.grab = mkVideo(p.src, true);
    return p;
  }
  function showPart(p) {
    for (const m of [p.video, p.grab]) m.addEventListener('seeked', drawStage);
    parts.push(p); loading = null;
    const c = selected() || scenes[0];
    usePart(p, c && c.start >= p.start && c.start < p.end ? c.start : p.start);
    follow();
  }
  function mkVideo(url, muted) {
    const v = document.createElement('video');
    v.playsInline = true; v.preload = 'auto'; v.muted = muted; v.src = url;
    q('#tlVideos').appendChild(v); v.load();
    return v;
  }
  async function wave(p, blob) {
    try {
      const C = window.OfflineAudioContext || window.webkitOfflineAudioContext, rate = 8000;
      const buf = await new C(1, 1, rate).decodeAudioData(await blob.arrayBuffer());
      const d = buf.getChannelData(0), per = Math.round(buf.sampleRate / 100), out = new Float32Array(Math.ceil(d.length / per));
      let top = .05;
      for (let i = 0; i < out.length; i++) { let m = 0; for (let k = i * per; k < Math.min(d.length, (i + 1) * per); k++) m = Math.max(m, Math.abs(d[k])); out[i] = m; top = Math.max(top, m); }
      p.wave = out.map(x => x / top); drawStrip();   // 100 values a second
    } catch (e) { /* no sound in this video */ }
  }
  function usePart(p, at) {
    stop(); part = p; win = { a: p.start, b: p.end };
    showStage();
    pps = fitPps(); q('#tlZoom').value = 0;
    const c = sceneAt(at);
    if (c) { sel = c.id; if (c.end - c.start < (p.end - p.start) / 3) pps = clamp(q('#tlScroll').clientWidth / ((c.end - c.start) * 1.8), fitPps(), maxPps()); setZoomSlider(); }
    layout(); seek(at); center(c ? (Math.max(c.start, p.start) + Math.min(c.end, p.end)) / 2 : at); drawOver(); paint();
  }

  // ---------------------------------------------------------------- scenes
  const pub = c => ({ start: Math.round(c.start * 1000) / 1000, end: Math.round(c.end * 1000) / 1000, mode: c.mode, x: Math.round(c.x * 1000) / 1000 });
  function setScenes(list) { scenes = list.map(c => ({ x: .5, mode, ...c, id: nextId++ })); sel = scenes.length ? scenes[0].id : null; undo = []; paint(); }
  function change(fn) {
    const before = JSON.stringify({ scenes, sel });
    fn();
    if (JSON.stringify({ scenes, sel }) !== before) { undo.push(before); if (undo.length > 100) undo.shift(); }
    paint();
  }
  function doUndo() { const u = undo.pop(); if (!u) return; ({ scenes, sel } = JSON.parse(u)); stop(); paint(); drawStage(); }
  // free room around a time, so scenes never overlap on the timeline
  function room(at, skip) {
    let a = part.start, b = part.end;
    for (const c of scenes) { if (c.id === skip) continue; if (c.end <= at + .002) a = Math.max(a, c.end); else if (c.start >= at - .002) b = Math.min(b, c.start); }
    return [a, b];
  }
  function shotAt(at) {
    const cuts = [part.start, ...part.cuts.filter(c => c > part.start && c < part.end), part.end];
    let i = 0; while (i < cuts.length - 2 && cuts[i + 1] <= at + .002) i++;
    return [cuts[i], cuts[i + 1]];
  }
  function addShot() {
    if (scenes.length >= MAX_SCENES) { say('A clip can have up to ' + MAX_SCENES + ' scenes.', true); return; }
    if (sceneAt(t)) { say('The playhead is already inside a scene. Move it somewhere else, or press Split.', true); return; }
    const [ra, rb] = room(t), at = shotAt(t);
    let a = Math.max(ra, at[0]), b = Math.min(rb, at[1]);
    if (b - a > 60) { a = Math.max(a, t); b = Math.min(b, a + 10); }     // no shot change nearby: start with 10 seconds
    if (b - a < MIN_LEN) { say('There\'s no room for a scene here.', true); return; }
    change(() => { const c = { id: nextId++, start: snapFrame(a), end: snapFrame(b), mode, x: .5 }; insert(c); sel = c.id; });
    say('');
  }
  // a new scene goes after the last scene that comes before it in the video; reorder with the arrows
  function insert(c) { let i = scenes.length; while (i > 0 && scenes[i - 1].start > c.start) i--; scenes.splice(i, 0, c); }
  function setEdge(which) {
    let c = selected();
    if (!c || !partAt(c.start) || partAt(c.start) !== part) c = sceneAt(t);
    if (!c) { addShot(); c = selected(); if (!c || !(t >= c.start && t <= c.end)) return; }
    change(() => { sel = c.id; moveEdge(c, which, frameTime(frameNo(t) + (which === 'end' ? 1 : 0))); });
  }
  function moveEdge(c, which, at) {
    if (which === 'start') { const lo = room(c.start, c.id)[0]; c.start = snapFrame(clamp(at, lo, c.end - MIN_LEN)); if (at >= c.end) say('That\'s after the scene ends. Move the end first.', true); else say(''); }
    else { const hi = room(c.end - .003, c.id)[1]; c.end = snapFrame(clamp(at, c.start + MIN_LEN, hi)); if (at <= c.start) say('That\'s before the scene starts. Move the start first.', true); else say(''); }
  }
  function split() {
    const c = sceneAt(t);
    if (!c || t - c.start < MIN_LEN || c.end - t < MIN_LEN) { say('Put the playhead inside a scene to split it there.', true); return; }
    if (scenes.length >= MAX_SCENES) { say('A clip can have up to ' + MAX_SCENES + ' scenes.', true); return; }
    change(() => { const n = { ...c, id: nextId++, start: frameTime(frameNo(t)) }; c.end = n.start; scenes.splice(scenes.indexOf(c) + 1, 0, n); sel = n.id; });
    say('');
  }
  function remove(id) { change(() => { const i = scenes.findIndex(c => c.id === id); if (i < 0) return; scenes.splice(i, 1); if (sel === id) sel = null; }); }
  function pick(id) {
    const c = scenes.find(x => x.id === id); if (!c) return;
    sel = id;
    const p = partAt(c.start);
    if (!p) { win = windowFor(c); paint(); drawOver(); loadPart(); return; }
    if (p !== part) usePart(p, c.start); else { stop(); seek(c.start); reveal(c.start); paint(); }
  }

  // ---------------------------------------------------------------- playing
  function seek(s, v = part && part.video) {
    if (!part) return;
    t = snapFrame(clamp(s, part.start, part.end - frame()));
    v.currentTime = t - part.start + part.off + frame() * .5;        // the middle of a frame, so it never lands on its neighbour
    playhead(); drawStage();
  }
  function stop() { if (check) queueDraw(); playing = false; result = null; check = null; cancelAnimationFrame(raf); parts.forEach(p => p.video.pause()); playIcon(); }
  function start(i) {
    if (!part) return;
    playing = true; result = i == null ? null : i;
    if (result != null) {
      const missing = scenes.find(c => { const p = partAt(c.start); return !p || c.end > p.end + .05; });
      if (missing) { stop(); say('Scene ' + (scenes.indexOf(missing) + 1) + ' isn\'t loaded. Press its number to load it, then play again.', true); return; }
      // phones only let a video play from a tap: wake every part now
      parts.forEach(p => { if (p !== partAt(scenes[i].start)) p.video.play().then(() => { if (p !== part || !playing) p.video.pause(); }).catch(() => { }); });
      goScene(i);
    } else { if (t >= part.end - 2 * frame()) seek(part.start); part.video.play().catch(() => stop()); }
    playIcon(); run();
  }
  const run = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(tick); };   // only ever one loop
  function goScene(i) {
    const c = scenes[i], p = partAt(c.start); result = i; sel = c.id;
    if (p !== part) { part.video.pause(); part = p; layout(); }
    seek(c.start); reveal(c.start); paint(); p.video.play().catch(() => stop());
  }
  function tick() {
    if (!playing || !part) return;
    const v = part.video;
    if (!v.seeking) {
      t = part.start + v.currentTime - part.off;
      if (check && (v.ended || t >= check.until - frame() * .5)) { const at = check.rest; stop(); seek(at); reveal(at); return; }
      if (result != null && t >= scenes[result].end - frame() * .5) {
        if (result + 1 < scenes.length) goScene(result + 1); else { const c = scenes[result]; stop(); seek(c.end - frame()); }
      } else if (v.ended || t >= part.end) stop();
      playhead(); reveal(t); drawStage(); if (check) edgeLive();
    }
    if (playing) run();
  }
  // anything that's playing stops; otherwise play on from the white line
  function toggle() {
    if (part) { if (playing) stop(); else start(); return; }
    try { player.getPlayerState() === 1 ? player.pauseVideo() : player.playVideo(); } catch (e) { }   // the YouTube player, until the timeline is ready
  }
  // moving around keeps an ordinary play going
  function jumpTo(s) { if (!part) return; if (check || result != null) stop(); seek(s); reveal(t); }
  function sound() {
    parts.forEach(p => { p.video.volume = volume; p.video.muted = muted; });
    const off = muted || !volume;
    q('#pcMute').classList.toggle('off', off); q('#pcMute').setAttribute('aria-label', off ? 'Turn sound on' : 'Mute'); q('#pcVol').value = off ? 0 : volume * 100;
  }
  function playIcon() {
    q('#pcPlay').classList.toggle('on', playing); q('#pcPlay').setAttribute('aria-label', playing ? 'Pause' : 'Play');
    q('#tlPlay').textContent = playing ? 'Pause' : 'Play';
    q('#tlResult').textContent = playing && result != null ? 'Stop' : 'Play the clip';
    paintEdges();
  }
  function step(n) { stop(); seek(frameTime(Math.max(0, frameNo(t) + n))); reveal(t); }
  function jump(dir) {
    const marks = [part.start, ...part.cuts, ...scenes.flatMap(c => [c.start, c.end]), part.end].filter(m => m >= part.start && m <= part.end).sort((a, b) => a - b);
    const m = dir > 0 ? marks.find(x => x > t + frame() * .6) : marks.reverse().find(x => x < t - frame() * .6);
    if (m != null) { stop(); seek(m); reveal(t); }
  }

  // ---------------------------------------------------------------- checking where a scene starts and ends
  // Under the timeline: the first and last frame that will be in the clip, each with a button that plays
  // only that end of it, and buttons that move it a frame at a time.
  const CHECK_LEN = 3;
  let wantedEdges = [];
  const checked = () => selected() || scenes[0];
  // The PC's cut keeps frames from start up to, but not including, end. Typed times can fall between frames.
  const firstNo = (c, p) => Math.max(0, Math.ceil((c.start - p.start) * p.fps - .1));
  const lastNo = (c, p) => Math.max(firstNo(c, p), Math.ceil((c.end - p.start) * p.fps - .1) - 1);
  const edgeNo = (c, which, p) => which === 'start' ? firstNo(c, p) : lastNo(c, p);
  const edgePart = (c, which) => which === 'start' ? partAt(c.start) : part && c.end > part.start && c.end <= part.end + .05 ? part : parts.find(p => c.end > p.start && c.end <= p.end + .05);
  // shows the loaded part that holds this edge, or asks the PC for it
  function openEdge(c, which) {
    const p = edgePart(c, which);
    if (p) { if (p !== part) { usePart(p, c[which]); sel = c.id; paint(); } return true; }
    if (loading) return false;
    sel = c.id; win = which === 'start' ? windowFor(c) : { a: Math.max(0, c.end - 60), b: Math.min(board.duration, c.end + 20) };
    paint(); loadPart(); return false;
  }
  function checkEdge(which) {
    const c = checked(); if (!c) { say('Press Start here and End here first.', true); return; }
    const again = check && check.which === which, rest = check && check.rest;
    stop(); say('');
    if (again) { seek(rest); reveal(rest); return; }
    if (!openEdge(c, which)) return;
    const first = frameTime(firstNo(c, part)), last = frameTime(lastNo(c, part)), end = Math.min(c.end, part.end);
    const from = which === 'start' ? Math.max(first, part.start) : Math.max(first, part.start, end - CHECK_LEN);
    sel = c.id; paint(); seek(from); reveal(from);
    check = { which, until: which === 'start' ? Math.min(end, from + CHECK_LEN) : end, rest: which === 'start' ? first : last };
    playing = true; part.video.play().catch(() => stop()); playIcon(); run();
  }
  function nudge(which, by) {
    const c = checked(); if (!c || !openEdge(c, which)) return;
    const replay = check && check.which === which;
    stop();
    change(() => { sel = c.id; moveEdge(c, which, frameTime(Math.max(0, edgeNo(c, which, part) + by + (which === 'end' ? 1 : 0)))); });
    const at = frameTime(edgeNo(c, which, part)); seek(at); reveal(at);
    if (replay) checkEdge(which);
  }
  function paintEdges() {
    const c = part && checked(), n = scenes.length > 1 && c ? 'Scene ' + (scenes.indexOf(c) + 1) + ' ' : '';
    q('#tlEdges').hidden = !c; if (!c) return;
    document.querySelectorAll('.tledge').forEach(el => {
      const w = el.dataset.which, here = edgePart(c, w), on = check && check.which === w, word = w === 'start' ? 'start' : 'end';
      el.querySelector('.edgename').textContent = n ? n + word + 's at' : w === 'start' ? 'Starts at' : 'Ends at';
      el.querySelector('.edgetime').textContent = exact(c[w]);
      el.querySelector('.edgeplay').textContent = on ? 'Stop' : here ? 'Play the ' + word : 'Load the ' + word;
      el.querySelector('.edgeplay').disabled = !here && !!loading;
      el.classList.toggle('on', !!on);
    });
  }
  function drawEdges() {
    wantedEdges = [];
    const c = part && checked(); if (!c) return;
    document.querySelectorAll('.tledge').forEach(el => {
      const w = el.dataset.which, p = edgePart(c, w), cv = el.querySelector('canvas');
      if (check && check.which === w) return;                       // it's showing the playing picture
      const key = p && edgeNo(c, w, p), im = p && p.edges.get(key);
      if (im) edgePic(cv, im, im.width, im.height);
      else { if (!p) cv.getContext('2d').clearRect(0, 0, cv.width, cv.height); if (p === part) wantedEdges.push(key); }
    });
  }
  function edgePic(cv, im, w, h) {
    const W = Math.round(cv.height * w / h); if (cv.width !== W) cv.width = W;
    cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
  }
  function edgeLive() { const v = part.video; if (v.videoWidth && v.readyState >= 2) edgePic(q('.tledge[data-which=' + check.which + '] canvas'), v, v.videoWidth, v.videoHeight); }

  // ---------------------------------------------------------------- the picture: exactly how the clip will be framed
  const tiny = document.createElement('canvas');
  function drawStage() {
    if (!part) return;
    const cv = q('#tlStage'), v = part.video, vw = v.videoWidth, vh = v.videoHeight;
    if (!vw || v.readyState < 2) return;
    const [W, H] = view === '4x5' ? [576, 720] : view === '9x16' ? [405, 720] : [vw, vh];
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const g = cv.getContext('2d'), c = sceneAt(t) || selected(), m = c ? c.mode : mode, x = c ? c.x : .5;
    q('#tlStageBox').classList.toggle('drag', view !== '16x9' && m === 'crop' && !!c);
    if (view === '16x9') { g.drawImage(v, 0, 0, W, H); return; }
    const r = W / H;
    if (m === 'crop') { const cw = Math.min(vw, vh * r), ch = Math.min(vh, vw / r); g.drawImage(v, clamp(x * vw - cw / 2, 0, vw - cw), (vh - ch) / 2, cw, ch, 0, 0, W, H); return; }
    // fit: a tiny copy scaled back up is the blur (canvas blur filters don't work in every Safari)
    const cw = Math.min(vw, vh * r), ch = Math.min(vh, vw / r);
    tiny.width = 20; tiny.height = Math.round(20 / r);
    tiny.getContext('2d').drawImage(v, (vw - cw) / 2, (vh - ch) / 2, cw, ch, 0, 0, tiny.width, tiny.height);
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(tiny, 0, 0, W, H); g.fillStyle = 'rgba(0,0,0,.12)'; g.fillRect(0, 0, W, H);
    const s = Math.min(W / vw, H / vh); g.drawImage(v, (W - vw * s) / 2, (H - vh * s) / 2, vw * s, vh * s);
  }

  // ---------------------------------------------------------------- timeline strip
  const fitPps = () => part ? q('#tlScroll').clientWidth / (part.end - part.start) : 1;
  const maxPps = () => Math.max(fitPps(), part.fps * 24);                 // 24 px for each frame
  const X = s => (s - part.start) * pps, T = x => part.start + x / pps;
  function setZoomSlider() { const a = fitPps(), b = maxPps(); q('#tlZoom').value = b > a ? 100 * Math.log(pps / a) / Math.log(b / a) : 0; }
  function zoom(to, anchor = t) {
    const box = q('#tlScroll'), off = X(anchor) - box.scrollLeft;
    pps = clamp(to, fitPps(), maxPps()); layout();
    box.scrollLeft = X(anchor) - (off >= 0 && off <= box.clientWidth ? off : box.clientWidth / 2);
    setZoomSlider(); paintStrip();
  }
  function layout() { q('#tlInner').style.width = Math.max(1, (part.end - part.start) * pps) + 'px'; }
  function center(s) { const b = q('#tlScroll'); b.scrollLeft = X(s) - b.clientWidth / 2; }
  function reveal(s) { const b = q('#tlScroll'), x = X(s); if (x < b.scrollLeft || x > b.scrollLeft + b.clientWidth - 10) b.scrollLeft = x - b.clientWidth * .15; }
  function playhead() {
    if (!part) return;
    q('#tlHead').style.transform = 'translateX(' + X(t) + 'px)';
    q('#tlTime').textContent = exact(Math.floor(t * 100 + .001) / 100);
    const bar = q('#pcSeek'), len = part.end - part.start; bar.max = len; bar.value = t - part.start;
    q('#pcTime').textContent = fmt(t) + ' / ' + fmt(part.end); bar.setAttribute('aria-valuetext', fmt(t));
    q('#tlFrame').textContent = 'frame ' + (frameNo(t) % Math.round(part.fps) + 1) + ' of ' + Math.round(part.fps);
  }

  const isText = e => /^(SELECT|TEXTAREA)$/.test(e.tagName) || e.tagName === 'INPUT' && /^(text|password)$/.test(e.type);
  let wanted = [], grabbing = false;
  function drawStrip() {
    if (!part) return;
    const box = q('#tlScroll'), cv = q('#tlCanvas'), dpr = Math.min(2, devicePixelRatio || 1), W = box.clientWidth;
    if (!W) return;
    if (cv.width !== Math.round(W * dpr) || cv.height !== STRIP_H * dpr) { cv.width = Math.round(W * dpr); cv.height = STRIP_H * dpr; cv.style.width = W + 'px'; cv.style.height = STRIP_H + 'px'; }
    const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, STRIP_H);
    const left = box.scrollLeft, vw = part.video.videoWidth || 16, vh = part.video.videoHeight || 9, tw = Math.max(20, TILE_H * vw / vh);
    // frames: tile times sit on a doubling grid, so zooming reuses pictures already grabbed
    const every = frame() * Math.pow(2, Math.max(0, Math.ceil(Math.log2(tw / pps / frame()))));
    const w = every * pps, n0 = Math.floor(left / w), n1 = Math.min(Math.ceil((left + W) / w), Math.ceil((part.end - part.start) / every));
    wanted = [];
    for (let n = n0; n < n1; n++) {
      const key = Math.round(n * every * part.fps), im = part.tiles.get(key), x = n * w - left;
      if (!im) wanted.push(key);
      const pic = im || nearest(key, every);
      g.save(); g.beginPath(); g.rect(x, RULER_H, w - 1, TILE_H); g.clip();
      if (pic) { const s = Math.max(w / pic.width, TILE_H / pic.height), dw = pic.width * s, dh = pic.height * s; g.globalAlpha = im ? 1 : .45; g.drawImage(pic, x, RULER_H + (TILE_H - dh) / 2, dw, dh); }
      else { g.fillStyle = '#1f1b2a'; g.fillRect(x, RULER_H, w, TILE_H); }
      g.restore();
    }
    // ruler
    const step = [1 / 10, .5, 1, 2, 5, 10, 15, 30, 60, 120].find(s => s * pps >= 74) || 300;
    g.font = '600 10.5px "Plus Jakarta Sans",system-ui,sans-serif'; g.textBaseline = 'middle';
    for (let s = Math.ceil(T(left) / step - 1e-6) * step; s <= Math.min(part.end, T(left + W)); s += step) {
      const x = X(s) - left; g.fillStyle = '#4a4260'; g.fillRect(x, 0, 1, RULER_H); g.fillStyle = '#a39cb3'; g.fillText(exact(Math.round(s * 10) / 10), x + 4, RULER_H / 2);
    }
    // sound
    const y0 = RULER_H + TILE_H; g.fillStyle = '#130f1b'; g.fillRect(0, y0, Math.min(W, X(part.end) - left), WAVE_H);
    if (part.wave) {
      g.fillStyle = '#8b7bb8';
      for (let x = 0; x < W; x += 2) {
        const a = Math.floor((left + x) / pps * 100), b = Math.max(a + 1, Math.floor((left + x + 2) / pps * 100)); if (a >= part.wave.length) break;
        let m = 0; for (let i = a; i < b && i < part.wave.length; i++) m = Math.max(m, part.wave[i]);
        const h = Math.max(1, m * (WAVE_H - 6)); g.fillRect(x, y0 + (WAVE_H - h) / 2, 1.4, h);
      }
    }
    // shot changes
    g.fillStyle = '#fbbf24';
    for (const c of part.cuts) { const x = X(c) - left; if (x < -4 || x > W + 4) continue; g.fillRect(x - .5, RULER_H - 5, 1.5, 5); g.globalAlpha = .55; g.fillRect(x - .5, RULER_H, 1, TILE_H); g.globalAlpha = 1; }
    drawEdges(); grab();
  }
  function nearest(key, every) { const f = Math.round(every * part.fps); for (let k = 2; k <= 64; k *= 2) { const im = part.tiles.get(Math.floor(key / (f * k)) * f * k); if (im) return im; } return null; }
  async function grab() {
    if (grabbing || !part) return;
    grabbing = true;
    try {
      while ((wantedEdges.length || wanted.length) && part) {
        const p = part, big = wantedEdges.length > 0, key = big ? wantedEdges.shift() : wanted.shift(), kept = big ? p.edges : p.tiles; if (kept.has(key)) continue;
        await new Promise(ok => { const done = () => { clearTimeout(k); p.grab.removeEventListener('seeked', done); ok(); }; const k = setTimeout(done, 1500); p.grab.addEventListener('seeked', done); p.grab.currentTime = p.off + Math.min((key + .5) / p.fps, (p.end - p.start) - .01); });
        if (p !== part) break;
        if (!p.grab.videoWidth || p.grab.readyState < 2) continue;
        const c = document.createElement('canvas'); c.height = big ? 200 : TILE_H * 1.5; c.width = Math.round(c.height * p.grab.videoWidth / p.grab.videoHeight);
        c.getContext('2d').drawImage(p.grab, 0, 0, c.width, c.height);
        if (kept.size > (big ? 40 : 900)) kept.delete(kept.keys().next().value);
        kept.set(key, c); queueDraw();
      }
    } finally { grabbing = false; }
  }
  let drawQueued = false;
  function queueDraw() { if (drawQueued) return; drawQueued = true; requestAnimationFrame(() => { drawQueued = false; drawStrip(); }); }

  function paintStrip() {
    if (!part) return;
    q('#tlScenes').innerHTML = scenes.map((c, i) => {
      if (c.end <= part.start || c.start >= part.end) return '';
      const a = X(Math.max(c.start, part.start)), b = X(Math.min(c.end, part.end));
      return '<div class="tlscene' + (c.id === sel ? ' on' : '') + '" data-id="' + c.id + '" style="left:' + a + 'px;width:' + (b - a) + 'px"><b>' + (i + 1) + '</b><i data-edge="start"></i><i data-edge="end"></i></div>';
    }).join('');
    playhead(); paintEdges(); drawStrip();
  }

  // ---------------------------------------------------------------- overview: the whole video
  function drawOver() {
    if (!board) return;
    const cv = q('#tlOverCanvas'), W = cv.parentNode.clientWidth, H = 46, dpr = Math.min(2, devicePixelRatio || 1); if (!W) return;
    cv.width = W * dpr; cv.height = H * dpr;
    const g = cv.getContext('2d'); g.scale(dpr, dpr); g.fillStyle = '#1f1b2a'; g.fillRect(0, 0, W, H);
    if (board.sheets.length && board.step) {
      const n = Math.max(1, Math.round(W / (H * board.w / board.h))), w = W / n;
      for (let i = 0; i < n; i++) boardFrame(g, (i + .5) / n * board.duration, i * w, 0, w, H);
    }
    const pc = s => 100 * s / board.duration + '%';
    q('#tlMarks').innerHTML = parts.map(p => '<u style="left:' + pc(p.start) + ';width:' + pc(p.end - p.start) + '"></u>').join('') +
      scenes.map(c => '<s style="left:' + pc(c.start) + ';width:' + pc(c.end - c.start) + '"></s>').join('');
    const el = q('#tlWin'); el.style.left = pc(win.a); el.style.width = pc(win.b - win.a);
    q('#tlWinText').textContent = fmt(win.a) + ' to ' + fmt(win.b) + ' of ' + fmt(board.duration);
    buttons();
  }
  function boardFrame(g, s, x, y, w, h) {
    const per = board.cols * board.rows, i = Math.floor(clamp(s, 0, board.duration - .01) / board.step), im = boardImgs[Math.floor(i / per)];
    if (!im || !im.getContext && (!im.complete || !im.naturalWidth)) return false;
    const k = i % per, sx = k % board.cols * board.w, sy = Math.floor(k / board.cols) * board.h, r = Math.max(w / board.w, h / board.h), cw = w / r, ch = h / r;
    g.drawImage(im, sx + (board.w - cw) / 2, sy + (board.h - ch) / 2, cw, ch, x, y, w, h);
    return true;
  }
  function peek(e) {
    const box = q('#tlOverBox').getBoundingClientRect(), s = clamp((e.clientX - box.left) / box.width, 0, 1) * board.duration, el = q('#tlPeek'), cv = el.firstElementChild;
    const g = cv.getContext('2d'); g.clearRect(0, 0, 160, 90);
    cv.hidden = !(board.step && boardFrame(g, s, 0, 0, 160, 90));
    el.lastElementChild.textContent = fmt(s); el.hidden = false;
    el.style.left = clamp(e.clientX - box.left, 84, Math.max(84, box.width - 84)) + 'px';
  }

  // ---------------------------------------------------------------- everything else on screen
  function buttons() {
    const same = part && Math.abs(win.a - part.start) < .5 && Math.abs(win.b - part.end) < .5;
    q('#tlLoad').disabled = !!loading; q('#tlLoad').hidden = !!same && !loading;
    q('#tlLoad').textContent = loading ? 'Loading...' : 'Show this part';
    q('#tlUndo').disabled = !undo.length;
    q('#tlDel').disabled = !selected();
  }
  function paint() {
    syncForm();
    if (!isOpen) return;
    const c = selected();
    q('#tlScenesBox').hidden = scenes.length < 2;
    q('#tlList').innerHTML = scenes.map((s, i) =>
      '<div class="tlitem' + (s.id === sel ? ' on' : '') + '"><button class="tlpick" data-pick="' + s.id + '"><b>' + (i + 1) + '</b> ' + exact(s.start) + ' to ' + exact(s.end) + ' <em>' + (s.end - s.start).toFixed(1) + 's' + (partAt(s.start) ? '' : ' &middot; not loaded') + '</em></button>' +
      (scenes.length > 1 ? '<button data-left="' + s.id + '" aria-label="Play scene ' + (i + 1) + ' earlier"' + (i ? '' : ' disabled') + '>&larr;</button><button data-right="' + s.id + '" aria-label="Play scene ' + (i + 1) + ' later"' + (i < scenes.length - 1 ? '' : ' disabled') + '>&rarr;</button>' : '') +
      '<button data-del="' + s.id + '" aria-label="Remove scene ' + (i + 1) + '">&times;</button></div>').join('');
    q('#tlTotal').textContent = total().toFixed(1) + ' seconds in all';
    const tall = fmts.has('4x5') || fmts.has('9x16');     // framing only matters for the tall shapes
    if (view !== '16x9' && !fmts.has(view)) view = '16x9';
    q('#tlView').hidden = !tall || !part; q('#tlFrameBox').hidden = !c || !tall; q('#modeBox').hidden = !tall || !!c;
    if (c) {
      q('#tlFrameTitle').textContent = (scenes.length > 1 ? 'Scene ' + (scenes.indexOf(c) + 1) + ' framing' : 'Framing') + ' in 4:5 and 9:16';
      document.querySelectorAll('#tlMode .chip').forEach(b => b.classList.toggle('on', b.dataset.m === c.mode));
      q('#tlPos').hidden = c.mode !== 'crop'; q('#tlX').value = c.x * 100; q('#tlAll').hidden = scenes.length < 2;
    }
    document.querySelectorAll('#tlView .chip').forEach(b => { b.classList.toggle('on', b.dataset.v === view); b.hidden = b.dataset.v !== '16x9' && !fmts.has(b.dataset.v); });
    paintStrip(); drawOver(); drawStage(); buttons();
  }
  // one scene: its times show in Start and End, and typing there moves it. More: the timeline is in charge.
  function syncForm() {
    const many = scenes.length > 1;
    q('#clipTimes').classList.toggle('dim', many || q('#thumbOnly').checked);
    q('#tlUsing').hidden = !many; q('#tlUsing').textContent = 'Joining ' + scenes.length + ' scenes from the timeline.';
    if (scenes.length) { q('#start').value = exact(many ? Math.min(...scenes.map(c => c.start)) : scenes[0].start); q('#end').value = exact(many ? Math.max(...scenes.map(c => c.end)) : scenes[0].end); }
    if (typeof lenText === 'function' && isOpen) lenText();
  }
  function typed() {
    if (!isOpen || scenes.length > 1) return;
    const a = secs(q('#start').value), b = secs(q('#end').value); if (a == null || b == null || b <= a) return;
    if (scenes.length) Object.assign(scenes[0], { start: a, end: b }); else { scenes = [{ id: nextId++, start: a, end: b, mode, x: .5 }]; sel = scenes[0].id; }
    paintStrip(); drawOver(); buttons();
  }

  // for makeJob: null = nothing special, use Start and End as always
  function forJob() {
    if (!isOpen || !scenes.length || q('#thumbOnly').checked) return null;
    if (scenes.length === 1 && scenes[0].x === .5) return { mode: scenes[0].mode };
    if (state && state.worker && older(state.worker.version, PC_VERSION)) throw new Error('Your PC needs Crave Clipper ' + PC_VERSION + ' to join scenes. On the PC, right-click its tray icon and choose Check for updates.');
    if (total() > 1800) throw new Error('Clips can be up to 30 minutes long.');
    return { scenes: scenes.map(pub) };
  }

  // ---------------------------------------------------------------- mouse, touch and keys
  function drag(el, down) {
    el.addEventListener('pointerdown', e => {
      if (e.button) return;
      const move = down(e); if (!move) return;
      e.preventDefault(); el.setPointerCapture(e.pointerId);
      const m = ev => move(ev, false), u = ev => { el.removeEventListener('pointermove', m); el.removeEventListener('pointerup', u); el.removeEventListener('pointercancel', u); move(ev, true); };
      el.addEventListener('pointermove', m); el.addEventListener('pointerup', u); el.addEventListener('pointercancel', u);
    });
  }
  const timeAt = e => T(e.clientX - q('#tlInner').getBoundingClientRect().left);
  function snapCut(s) { let best = s, d = 8 / pps; for (const c of part.cuts) if (Math.abs(c - s) < d) { d = Math.abs(c - s); best = c; } return best; }

  drag(q('#tlInner'), e => {
    if (!part) return null;
    stop();
    const edge = e.target.dataset.edge, box = e.target.closest('.tlscene');
    if (edge) {
      const c = scenes.find(x => x.id === +box.dataset.id), before = JSON.stringify({ scenes, sel }), off = timeAt(e) - c[edge];
      sel = c.id; paint();
      return (ev, end) => {
        if (ev.type !== 'pointercancel') moveEdge(c, edge, snapCut(timeAt(ev) - off));
        seek(edge === 'start' ? c.start : c.end - frame());
        if (end) { if (JSON.stringify({ scenes, sel }) !== before) undo.push(before); paint(); } else { paintStrip(); syncForm(); }
      };
    }
    const ruler = e.clientY - q('#tlInner').getBoundingClientRect().top < RULER_H;
    if (e.pointerType !== 'mouse' && !ruler) return null;                 // fingers scroll the strip; a tap is handled below
    if (box) { sel = +box.dataset.id; paint(); }
    seek(timeAt(e));
    return ev => { if (ev.type !== 'pointercancel') seek(timeAt(ev)); };
  });
  q('#tlInner').addEventListener('click', e => {
    if (!part || e.pointerType === 'mouse' || e.target.dataset.edge) return;
    const box = e.target.closest('.tlscene'); if (box) { sel = +box.dataset.id; paint(); }
    stop(); seek(timeAt(e));
  });
  q('#tlScroll').addEventListener('scroll', queueDraw);
  q('#tlScroll').addEventListener('wheel', e => {
    if (!part || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault(); zoom(pps * Math.exp(-e.deltaY * .004), timeAt(e));
  }, { passive: false });
  q('#tlZoom').addEventListener('input', e => { if (part) zoom(fitPps() * Math.pow(maxPps() / fitPps(), e.target.value / 100)); });
  q('#tlZoomIn').onclick = () => part && zoom(pps * 1.8);
  q('#tlZoomOut').onclick = () => part && zoom(pps / 1.8);

  drag(q('#tlOverBox'), e => {
    if (!board || loading) return null;
    const box = q('#tlOverBox').getBoundingClientRect(), at = ev => clamp((ev.clientX - box.left) / box.width, 0, 1) * board.duration;
    const edge = e.target.dataset.w, len = win.b - win.a, first = at(e), min = Math.min(10, board.duration);
    if (!edge && (first < win.a || first > win.b)) { win.a = clamp(first - len / 2, 0, board.duration - len); win.b = win.a + len; }
    const from = { ...win }; drawOver();
    return ev => {
      const d = at(ev) - first;
      if (edge === 'a') win.a = clamp(from.a + d, Math.max(0, win.b - MAX_PART), win.b - min);
      else if (edge === 'b') win.b = clamp(from.b + d, win.a + min, Math.min(board.duration, win.a + MAX_PART));
      else { win.a = clamp(from.a + d, 0, board.duration - len); win.b = win.a + len; }
      drawOver(); peek(ev); if (ev.type !== 'pointermove' && ev.pointerType !== 'mouse') q('#tlPeek').hidden = true;
    };
  });
  q('#tlOverBox').addEventListener('pointermove', e => { if (board && e.pointerType === 'mouse') peek(e); });
  q('#tlOverBox').addEventListener('pointerleave', () => { q('#tlPeek').hidden = true; });

  drag(q('#tlStage'), e => {
    const c = part && (sceneAt(t) || selected()); if (!c || view === '16x9' || c.mode !== 'crop') return null;
    const v = part.video, cv = q('#tlStage'), before = JSON.stringify({ scenes, sel }), x0 = e.clientX, half = Math.min(.5, v.videoHeight * cv.width / cv.height / v.videoWidth / 2), from = clamp(c.x, half, 1 - half);
    sel = c.id;
    return (ev, end) => {
      if (ev.type !== 'pointercancel') c.x = clamp(from - (ev.clientX - x0) / cv.clientWidth * half * 2, half, 1 - half);
      q('#tlX').value = c.x * 100; drawStage(); if (end) { if (JSON.stringify({ scenes, sel }) !== before) undo.push(before); paint(); }
    };
  });
  let xBefore = null;
  q('#tlX').addEventListener('input', e => { const c = selected(); if (!c) return; xBefore = xBefore || JSON.stringify({ scenes, sel }); c.x = e.target.value / 100; if (view === '16x9') { view = tallView(); paint(); } if (sceneAt(t) !== c) pick(c.id); drawStage(); });
  q('#tlX').addEventListener('change', () => { if (xBefore) undo.push(xBefore); xBefore = null; paint(); });

  document.querySelectorAll('#tlView .chip').forEach(b => b.onclick = () => { view = b.dataset.v; paint(); });
  document.querySelectorAll('#tlMode .chip').forEach(b => b.onclick = () => { change(() => { selected().mode = b.dataset.m; }); if (view === '16x9') { view = tallView(); paint(); } });
  q('#tlAll').onclick = () => change(() => { const c = selected(); scenes.forEach(s => { s.mode = c.mode; s.x = c.x; }); });
  q('#tlList').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return; const d = b.dataset;
    if (d.pick) pick(+d.pick);
    if (d.del) remove(+d.del);
    if (d.left || d.right) change(() => { const i = scenes.findIndex(c => c.id === +(d.left || d.right)), k = i + (d.left ? -1 : 1); if (scenes[k]) [scenes[i], scenes[k]] = [scenes[k], scenes[i]]; });
  });
  q('#tlRetry').onclick = async () => { if (lost) { const my = gen; if (await locate(my, !board) && !board && my === gen) { picked = null; fromPc(my); } return; } if (board) { loadPart(); return; } const keep = scenes.map(pub); close(); open(keep.length ? keep : null); };
  q('#tlLoad').onclick = loadPart;
  q('#tlPlay').onclick = q('#pcPlay').onclick = toggle;
  q('#tlStageBox').addEventListener('click', e => { if (!q('#tlStageBox').classList.contains('drag')) toggle(); });
  q('#pcBack').onclick = () => jumpTo(t - 5); q('#pcFwd').onclick = () => jumpTo(t + 5);
  q('#pcSeek').addEventListener('input', e => { if (part) jumpTo(part.start + +e.target.value); });
  q('#pcMute').onclick = () => { if (muted || !volume) { muted = false; volume = volume || 1; } else muted = true; sound(); };
  q('#pcVol').addEventListener('input', e => { volume = e.target.value / 100; muted = false; sound(); });
  q('#pcFull').hidden = !document.fullscreenEnabled;
  q('#pcFull').onclick = () => { document.fullscreenElement ? document.exitFullscreen() : q('#tlPicture').requestFullscreen().catch(() => { }); };
  // A clicked button keeps the focus, and Space would then press it again instead of playing. Let go of it.
  // (Buttons reached with Tab keep theirs, so Space still presses those.)
  q('#work').addEventListener('click', e => { const b = e.detail && e.target.closest('button,summary,label,input[type=checkbox]'); if (b && document.activeElement && !isText(document.activeElement)) document.activeElement.blur(); });
  q('#work').addEventListener('pointerup', e => { if (e.target.type === 'range') setTimeout(() => e.target.blur()); });
  document.querySelectorAll('.tledge').forEach(el => {
    const w = el.dataset.which;
    el.querySelector('.edgeplay').onclick = () => checkEdge(w);
    el.querySelector('.edgepic').onclick = () => checkEdge(w);
    el.querySelectorAll('[data-by]').forEach(b => { b.onclick = () => nudge(w, +b.dataset.by); });
  });
  q('#tlResult').onclick = () => {
    if (!part) { preview(true); return; }
    if (playing && result != null) { stop(); return; }
    if (!scenes.length) { say('Press Start here and End here first.', true); return; }
    stop(); say(''); start(0);
  };
  q('#tlBack').onclick = () => step(-1); q('#tlFwd').onclick = () => step(1);
  q('#tlPrev').onclick = () => jump(-1); q('#tlNext').onclick = () => jump(1);
  q('#tlAdd').onclick = addShot; q('#tlSplit').onclick = split; q('#tlDel').onclick = () => remove(sel); q('#tlUndo').onclick = doUndo;
  for (const [b, edge] of [['#tlIn', 'start'], ['#tlOut', 'end']]) q(b).onclick = () => {
    if (part) { setEdge(edge); return; }
    const s = playerTime(); if (s == null) return;          // before the timeline is ready: the YouTube player's time
    q('#' + edge).value = exact(Math.floor(s * 10) / 10); typed(); follow(); lenText(); q('#err').textContent = '';
  };
  q('#tlThumb').onclick = () => { q('#thumb').value = exact(frameTime(frameNo(t))); lenText(); moreText(); say('Thumbnail set to ' + q('#thumb').value + '.'); };
  for (const i of ['#start', '#end']) { q(i).addEventListener('input', typed); q(i).addEventListener('change', follow); }
  q('#url').addEventListener('input', () => { if (!isOpen) return; const raw = q('#url').value.trim().replace(/^"|"$/g, ''); if ((vid(raw) || raw) !== src.key) { close(); for (const i of ['#start', '#end', '#thumb']) q(i).value = ''; } });
  q('#thumbOnly').addEventListener('change', syncForm);
  document.addEventListener('keydown', e => {
    if (!isOpen || q('dialog[open]')) return;
    const k = e.key.toLowerCase(), box = q('#work').getBoundingClientRect(), inView = box.top < innerHeight && box.bottom > 0;
    // Space plays and pauses, also from the time boxes, where a space is never typed
    if (k === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey && inView && (/^(start|end|thumb)$/.test(e.target.id) || e.target.type === 'range' || !/^(INPUT|SELECT|TEXTAREA|BUTTON|SUMMARY|A)$/.test(e.target.tagName))) { e.preventDefault(); if (!e.repeat) toggle(); return; }
    if (!part || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) && e.target.type !== 'range') return;
    if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); doUndo(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.type === 'range' && k.startsWith('arrow')) return;
    const f = { j: () => jumpTo(t - 5), l: () => jumpTo(t + 5), arrowleft: () => step(e.shiftKey ? -Math.round(part.fps) : -1), arrowright: () => step(e.shiftKey ? Math.round(part.fps) : 1), arrowup: () => jump(-1), arrowdown: () => jump(1), i: () => setEdge('start'), o: () => setEdge('end'), '[': () => checkEdge('start'), ']': () => checkEdge('end'), a: addShot, s: split, delete: () => sel && remove(sel), backspace: () => sel && remove(sel) }[k];
    if (f && inView) { e.preventDefault(); f(); }
  });
  new ResizeObserver(() => { if (isOpen) { if (part) { pps = clamp(pps, fitPps(), maxPps()); layout(); paintStrip(); } drawOver(); } }).observe(q('#tl'));

  return { open, openFile, close, forJob, exact, paint: () => { if (isOpen) paint(); }, get key() { return src && src.key; }, get waiting() { return waiting; }, get ready() { return !!part; }, get joined() { return scenes.length > 1 ? total() : 0; }, setMode: m => { if (scenes.length) change(() => scenes.forEach(c => { c.mode = m; })); }, get isOpen() { return isOpen; } };
})();
