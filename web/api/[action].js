// Crave Clipper web app API (Vercel Function).
// State lives in Upstash Redis (REST); finished clips live in Vercel Blob.
// The PC app (CraveClipper.ps1) is the worker: it polls /api/worker-next, does the
// downloading and cutting at home (YouTube blocks cloud servers), and uploads results.
import crypto from 'node:crypto';
import { list, del } from '@vercel/blob';
import { generateClientTokenFromReadWriteToken } from '@vercel/blob/client';

const R_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const R_TOK = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const JOB_TTL = 8 * 24 * 3600;           // jobs disappear after 8 days
const CLIP_DAYS = 7;                      // clips are deleted after 7 days
const FORMATS = ['16x9', '4x5', '9x16'];

// ---------------------------------------------------------------- redis (REST)
async function redis(...cmd) {
  const r = await fetch(R_URL, { method: 'POST', headers: { Authorization: `Bearer ${R_TOK}` }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error('Redis: ' + j.error);
  return j.result;
}
async function pipe(cmds) {
  const r = await fetch(R_URL.replace(/\/$/, '') + '/pipeline', { method: 'POST', headers: { Authorization: `Bearer ${R_TOK}` }, body: JSON.stringify(cmds) });
  const arr = await r.json();
  if (!Array.isArray(arr)) throw new Error('Redis: ' + (arr.error || 'bad reply'));
  return arr.map(x => { if (x.error) throw new Error('Redis: ' + x.error); return x.result; });
}
const getJob = async id => { const s = await redis('GET', 'cc:job:' + id); return s ? JSON.parse(s) : null; };
const saveJob = j => { j.updated = Date.now(); return redis('SET', 'cc:job:' + j.id, JSON.stringify(j), 'EX', JOB_TTL); };

// ---------------------------------------------------------------- auth
let authCache = null;
async function getAuth() {
  if (authCache) return authCache;
  const h = await redis('HGETALL', 'cc:auth');
  if (!h || !h.length) return null;
  const o = {};
  for (let i = 0; i < h.length; i += 2) o[h[i]] = h[i + 1];
  authCache = o;
  return o;
}
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const sign = (secret, exp) => crypto.createHmac('sha256', secret).update('cc|' + exp).digest('hex');
function cookies(req) {
  const o = {};
  for (const p of (req.headers.cookie || '').split(';')) { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }
  return o;
}
function setSession(res, secret) {
  const exp = Date.now() + 60 * 24 * 3600 * 1000;
  res.setHeader('Set-Cookie', `cc_s=${exp}.${sign(secret, exp)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60 * 24 * 3600}`);
}
function eq(a, b) { a = Buffer.from(String(a)); b = Buffer.from(String(b)); return a.length === b.length && crypto.timingSafeEqual(a, b); }
async function isUser(req) {
  const a = await getAuth(); if (!a) return false;
  const [exp, sig] = String(cookies(req).cc_s || '').split('.');
  return !!exp && +exp > Date.now() && !!sig && eq(sig, sign(a.secret, exp));
}
async function isWorker(req) {
  const a = await getAuth(); if (!a) return false;
  const k = req.headers['x-worker-key'];
  return !!k && eq(k, a.workerKey);
}

// ---------------------------------------------------------------- helpers
function toSec(t) {
  t = String(t ?? '').trim();
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t)) return null;
  return t.split(':').reduce((a, p) => a * 60 + parseFloat(p), 0);
}
const vidOf = u => (String(u).match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([A-Za-z0-9_-]{11})/) || [])[1] || '';
const fmtTime = s => { s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
const cleanName = n => String(n || '').replace(/[\\/:*?"<>|%^&!\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/\.+$/, '').slice(0, 90).trim();
const send = (res, code, obj) => { res.setHeader('Cache-Control', 'no-store'); res.status(code).json(obj); };
const body = req => (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}));

function makeJob(d) {
  const url = String(d.url || '').trim();
  if (!/^https?:\/\//.test(url)) throw new Error('Paste a full video link (https://...).');
  const thumbOnly = d.thumbOnly === true || d.thumbOnly === '1' || d.thumbOnly === 'true';
  let thumb = null;
  if (d.thumb && String(d.thumb).trim()) { thumb = toSec(d.thumb); if (thumb == null) throw new Error('The thumbnail time must look like 17:45 or 1:02:05.'); }
  let start, end;
  if (thumbOnly) { if (thumb == null) throw new Error('Pick a time for the thumbnail.'); start = thumb; end = thumb + 2; }
  else { start = toSec(d.start); end = toSec(d.end); }
  if (start == null || end == null) throw new Error('Times must look like 17:20 or 1:02:05.');
  if (end <= start) throw new Error('The end time has to be after the start time.');
  if (end - start > 1800) throw new Error('Clips can be up to 30 minutes long.');
  let formats = Array.isArray(d.formats) ? d.formats : String(d.formats || '').split(',');
  formats = [...new Set(formats.map(f => String(f).trim().replace(':', 'x')).filter(f => FORMATS.includes(f)))];
  if (!formats.length) formats = ['16x9', '4x5'];
  const mode = d.mode === 'crop' ? 'crop' : 'fit';
  const videoId = vidOf(url);
  const name = cleanName(d.name) || cleanName(`${thumbOnly ? 'Thumbnail' : 'Clip'} ${videoId} ${fmtTime(start).replace(/:/g, '.')}`);
  const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  return { id, url, videoId, name, start, end, thumb, thumbOnly, formats, mode, status: 'queued', stage: 'Waiting for your PC', progress: 0, error: '', outputs: [], created: Date.now() };
}

async function deleteOutputs(j) {
  const urls = (j.outputs || []).map(o => o.url).filter(Boolean);
  if (urls.length) { try { await del(urls); } catch (e) { console.error('del', e); } }
}

// ---------------------------------------------------------------- handler
export default async function handler(req, res) {
  const action = req.query.action;
  try {
    if (!R_URL || !R_TOK) return send(res, 500, { error: 'Redis is not connected yet. In Vercel, add Upstash for Redis to this project (Storage tab), then redeploy.' });

    // ---- cron: delete clips older than CLIP_DAYS
    if (action === 'cleanup') {
      if (process.env.CRON_SECRET && req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return send(res, 401, { error: 'Unauthorized' });
      let cursor, removed = 0;
      const cutoff = Date.now() - CLIP_DAYS * 24 * 3600 * 1000;
      do {
        const page = await list({ prefix: 'clips/', limit: 1000, cursor });
        const old = page.blobs.filter(b => new Date(b.uploadedAt).getTime() < cutoff).map(b => b.url);
        if (old.length) { await del(old); removed += old.length; }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      return send(res, 200, { ok: true, removed });
    }

    // ---- first-time setup and login
    if (action === 'session') {
      const a = await getAuth();
      return send(res, 200, { setup: !a, user: await isUser(req) });
    }
    if (action === 'setup' && req.method === 'POST') {
      if (await getAuth()) return send(res, 400, { error: 'Already set up. Log in instead.' });
      const pw = String(body(req).password || '');
      if (pw.length < 6) return send(res, 400, { error: 'Use at least 6 characters.' });
      const salt = crypto.randomBytes(16).toString('hex');
      const auth = { salt, hash: hashPw(pw, salt), secret: crypto.randomBytes(32).toString('hex'), workerKey: crypto.randomBytes(24).toString('hex') };
      const ok = await redis('HSETNX', 'cc:auth', 'hash', auth.hash);
      if (!ok) return send(res, 400, { error: 'Already set up. Log in instead.' });
      await redis('HSET', 'cc:auth', 'salt', auth.salt, 'secret', auth.secret, 'workerKey', auth.workerKey);
      authCache = auth;
      setSession(res, auth.secret);
      return send(res, 200, { ok: true });
    }
    if (action === 'login' && req.method === 'POST') {
      const fails = +(await redis('GET', 'cc:fails')) || 0;
      if (fails > 20) return send(res, 429, { error: 'Too many tries. Wait 15 minutes.' });
      const a = await getAuth();
      if (!a) return send(res, 400, { error: 'Set a password first.' });
      if (!eq(hashPw(String(body(req).password || ''), a.salt), a.hash)) {
        await pipe([['INCR', 'cc:fails'], ['EXPIRE', 'cc:fails', 900]]);
        return send(res, 401, { error: 'Wrong password.' });
      }
      setSession(res, a.secret);
      return send(res, 200, { ok: true });
    }
    if (action === 'logout') {
      res.setHeader('Set-Cookie', 'cc_s=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
      return send(res, 200, { ok: true });
    }

    // ---- worker (the PC app)
    if (action.startsWith('worker-')) {
      if (!(await isWorker(req))) return send(res, 401, { error: 'Wrong worker key. Reconnect the PC from Settings in the web app.' });
      const d = req.method === 'POST' ? body(req) : {};
      if (action === 'worker-next') {
        const info = JSON.stringify({ lastSeen: Date.now(), version: String(d.version || ''), ready: !!d.ready, busy: !!d.busy });
        // heartbeat + take the next job in one command
        const job = await redis('EVAL', "redis.call('SET','cc:worker',ARGV[1],'EX',3600) local id=redis.call('LPOP','cc:queue') if not id then return false end local j=redis.call('GET','cc:job:'..id) if not j then return false end return j", 0, info);
        return send(res, 200, { job: job ? JSON.parse(job) : null });
      }
      const j = await getJob(String(d.id || ''));
      if (!j) return send(res, 404, { error: 'Job not found', cancel: true });
      if (action === 'worker-status') {
        if (j.status === 'cancelled') return send(res, 200, { cancel: true });
        for (const k of ['status', 'stage', 'error']) if (typeof d[k] === 'string') j[k] = d[k].slice(0, 500);
        if (typeof d.progress === 'number') j.progress = Math.max(0, Math.min(100, d.progress));
        if (j.status === 'done') j.status = 'running';   // only worker-done marks it done (after uploads)
        await saveJob(j);
        return send(res, 200, { cancel: false });
      }
      if (action === 'worker-token') {
        if (j.status === 'cancelled') return send(res, 409, { error: 'Cancelled', cancel: true });
        const file = cleanName(String(d.name || 'clip')).replace(/\s+/g, '-') || 'clip';
        const pathname = `clips/${j.id}/${file}`;
        const token = await generateClientTokenFromReadWriteToken({
          token: process.env.BLOB_READ_WRITE_TOKEN, pathname, addRandomSuffix: true,
          maximumSizeInBytes: 3 * 1024 * 1024 * 1024, validUntil: Date.now() + 2 * 3600 * 1000,
          allowedContentTypes: ['video/mp4', 'image/jpeg'],
        });
        return send(res, 200, { token, pathname });
      }
      if (action === 'worker-done') {
        if (j.status === 'cancelled') { await deleteOutputs({ outputs: d.outputs }); return send(res, 200, { cancel: true }); }
        j.outputs = (Array.isArray(d.outputs) ? d.outputs : []).map(o => ({ name: String(o.name || ''), url: String(o.url || ''), downloadUrl: String(o.downloadUrl || o.url || ''), size: +o.size || 0 }));
        Object.assign(j, { status: 'done', stage: 'Done', progress: 100, error: '' });
        await saveJob(j);
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: 'Unknown worker action' });
    }

    // ---- everything below needs the login cookie
    if (!(await isUser(req))) return send(res, 401, { error: 'Log in first.' });

    if (action === 'state') {
      const [ids, worker] = await pipe([['LRANGE', 'cc:jobs', 0, 49], ['GET', 'cc:worker']]);
      let jobs = [];
      if (ids && ids.length) {
        const vals = await redis('MGET', ...ids.map(i => 'cc:job:' + i));
        const gone = [];
        vals.forEach((v, i) => { if (v) jobs.push(JSON.parse(v)); else gone.push(ids[i]); });
        if (gone.length) await pipe(gone.map(g => ['LREM', 'cc:jobs', 0, g]));
      }
      const a = await getAuth();
      return send(res, 200, { jobs, worker: worker ? JSON.parse(worker) : null, now: Date.now(), workerKey: a.workerKey });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'Use POST' });
    const d = body(req);

    if (action === 'clip') {
      let j;
      try { j = makeJob(d); } catch (e) { return send(res, 400, { error: e.message }); }
      await pipe([
        ['SET', 'cc:job:' + j.id, JSON.stringify({ ...j, updated: Date.now() }), 'EX', JOB_TTL],
        ['LPUSH', 'cc:jobs', j.id], ['LTRIM', 'cc:jobs', 0, 99],
        ['RPUSH', 'cc:queue', j.id],
      ]);
      return send(res, 200, { ok: true, id: j.id });
    }
    const j = await getJob(String(d.id || ''));
    if (!j) return send(res, 404, { error: 'That clip is gone.' });
    if (action === 'retry') {
      Object.assign(j, { status: 'queued', stage: 'Waiting for your PC', progress: 0, error: '' });
      await saveJob(j);
      await pipe([['LREM', 'cc:queue', 0, j.id], ['RPUSH', 'cc:queue', j.id]]);
      return send(res, 200, { ok: true });
    }
    if (action === 'remove') {
      if (j.status === 'running') {
        // the PC stops it on its next progress report, then the job is removed
        j.status = 'cancelled'; j.stage = 'Cancelling'; await saveJob(j);
        await redis('LREM', 'cc:queue', 0, j.id);
        return send(res, 200, { ok: true });
      }
      await deleteOutputs(j);
      await pipe([['LREM', 'cc:queue', 0, j.id], ['LREM', 'cc:jobs', 0, j.id], ['DEL', 'cc:job:' + j.id]]);
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'Unknown action' });
  } catch (e) {
    console.error(action, e);
    return send(res, 500, { error: String(e.message || e) });
  }
}
