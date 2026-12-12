// Firefly - a self-hosted media hub for movies.
// Built on the foundations of Lantern/VideoShare: zero dependencies, needs only Node.js 18+.
// Run: node server.js  (or double-click start.bat)

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const { pipeline, Transform } = require('stream');
const { toVtt } = require('./subs');
const tmdb = require('./tmdb');
const { fromPath, parseName, sortKey } = require('./titleparse');

const PORT = /^\d+$/.test(String(process.env.PORT || '').trim()) ? parseInt(process.env.PORT, 10) : 9000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const MOVIES_DIR = path.join(DATA_DIR, 'movies');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const PEOPLE_DIR = path.join(DATA_DIR, 'people');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SESS_FILE = path.join(DATA_DIR, 'sessions.json');
const UPLOADS_FILE = path.join(DATA_DIR, 'uploads.json');
const SETUP_FILE = path.join(DATA_DIR, 'setup.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_UPLOAD_GB = parseFloat(process.env.MAX_UPLOAD_GB);
const MAX_UPLOAD = Number.isFinite(MAX_UPLOAD_GB) && MAX_UPLOAD_GB > 0 ? MAX_UPLOAD_GB * 1024 ** 3 : Infinity;
const SESSION_DAYS = 30;
const STALL_MS = 2 * 60 * 1000;
const UPLOAD_TTL = 48 * 3600e3;
const ATTEMPT_WINDOW_MS = 15 * 60e3;
const LOGIN_LIMIT = parseInt(process.env.LOGIN_LIMIT, 10) || 10;
const MAX_PROGRESS = 200;

const VIDEO_MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/mp4',
  '.mkv': 'video/webm', '.avi': 'video/x-msvideo', '.ogv': 'video/ogg', '.ts': 'video/mp2t', '.m2ts': 'video/mp2t', '.wmv': 'video/x-ms-wmv',
};
const NEEDS_COPY = new Set(['.mkv', '.avi', '.mov', '.ts', '.m2ts', '.wmv']); // ffmpeg makes an MP4 the browser can play
const STATIC_MIME = {
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json',
};
const SUB_EXT = ['.srt', '.vtt', '.ass', '.ssa'];
const EXIT_NEEDS_YOU = 2;

for (const d of [DATA_DIR, MOVIES_DIR, TMP_DIR, PEOPLE_DIR]) fs.mkdirSync(d, { recursive: true });

const CRASH_LOG = path.join(DATA_DIR, 'crash.log');
function logCrash(err) {
  const text = (err && err.stack) || String(err);
  console.error('\n  Firefly hit an error it could not recover from:\n\n' + text + '\n');
  try { fs.appendFileSync(CRASH_LOG, `[${new Date().toISOString()}] ${text}\n\n`); } catch (_) {}
}
process.on('uncaughtException', (err) => { logCrash(err); process.exit(1); });
process.on('unhandledRejection', (err) => { logCrash(err); process.exit(1); });

let ffmpegOk = false;
if (process.env.FFMPEG !== '0') {
  try { ffmpegOk = spawnSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }).status === 0; } catch (_) {}
}
const transcodeOn = ffmpegOk && process.env.TRANSCODE !== '0';

// ---------- storage ----------
function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { console.error(`Could not read ${file}: ${e.message}`); process.exit(EXIT_NEEDS_YOU); }
}
function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}
const db = Object.assign({ users: [], movies: [], people: {}, settings: {} }, readJson(DB_FILE, {}));
db.settings = Object.assign({ allowSignup: true, tmdbKey: '', folders: [], scanMinutes: 60, autoMatch: true, hiddenSources: [] }, db.settings);
let saveTimer = null;
const saveDbNow = () => { clearTimeout(saveTimer); saveTimer = null; writeJson(DB_FILE, db); };
const saveDb = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveDbNow, 100); };
for (const m of db.movies) delete m.copying; // a copy that was under way when the server stopped

const sessions = new Map(Object.entries(readJson(SESS_FILE, {})));
const saveSessions = () => writeJson(SESS_FILE, Object.fromEntries(sessions));
for (const [k, s] of sessions) if (!s || s.expires < Date.now()) sessions.delete(k);

let uploads = readJson(UPLOADS_FILE, []);
if (!Array.isArray(uploads)) uploads = [];
const partPath = (u) => path.join(TMP_DIR, u.id + '.part');
const saveUploads = () => writeJson(UPLOADS_FILE, uploads.map(({ busy, ...u }) => u));
uploads = uploads.filter((u) => {
  const fresh = u && typeof u.id === 'string' && Date.now() - new Date(u.createdAt).getTime() < UPLOAD_TTL;
  if (!fresh) { if (u && u.id) fs.rmSync(partPath(u), { force: true }); return false; }
  try { u.received = Math.min(fs.statSync(partPath(u)).size, u.size); } catch (_) { u.received = 0; fs.writeFileSync(partPath(u), ''); }
  return true;
});
saveUploads();

const newId = (n = 12) => crypto.randomBytes(n).toString('base64url').replace(/[-_]/g, '').slice(0, n) || crypto.randomBytes(8).toString('hex');

// ---------- passwords & users ----------
function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(pw, salt, 64, (err, key) => (err ? reject(err) : resolve({ salt, hash: key.toString('hex') })));
  });
}
async function checkPassword(pw, user) {
  if (!user || typeof user.hash !== 'string') return false;
  const { hash } = await hashPassword(pw, user.salt);
  const a = Buffer.from(hash, 'hex'), b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}
const validUsername = (u) => typeof u === 'string' && /^[a-zA-Z0-9_.-]{3,32}$/.test(u);
const validPassword = (p) => typeof p === 'string' && p.length >= 6 && p.length <= 200;
const findUser = (name) => db.users.find((u) => u.username.toLowerCase() === String(name).toLowerCase());
const publicUser = (u) => ({ id: u.id, username: u.username, isAdmin: !!u.isAdmin, createdAt: u.createdAt });
const canEdit = (user, movie) => !!user && (user.isAdmin || (movie.owner && movie.owner === user.id));

function loadSetupToken() {
  if (db.users.length) { fs.rmSync(SETUP_FILE, { force: true }); return ''; }
  const existing = readJson(SETUP_FILE, null);
  if (existing && /^[A-Z0-9]{8}$/.test(existing.token || '')) return existing.token;
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const token = [...crypto.randomBytes(8)].map((b) => alphabet[b % alphabet.length]).join('');
  writeJson(SETUP_FILE, { token });
  return token;
}
const setupToken = loadSetupToken();
function setupOk(given) {
  const got = String(given || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return !!setupToken && got.length === setupToken.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(setupToken));
}
let signupChain = Promise.resolve();
const exclusive = (fn) => { const run = signupChain.then(fn); signupChain = run.then(() => {}, () => {}); return run; };
const httpError = (status, message) => Object.assign(new Error(message), { status });

// ---------- http helpers ----------
function send(res, status, body, headers = {}) { res.writeHead(status, headers); res.end(body); }
const json = (res, status, data) => send(res, status, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
const fail = (res, status, error) => json(res, status, { error });
const redirect = (res, to) => send(res, 302, '', { Location: to });
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch (_) {}
  }
  return out;
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(httpError(413, 'Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJsonBody(req) {
  const buf = await readBody(req, 256 * 1024);
  try { return buf.length ? JSON.parse(buf.toString('utf8')) : {}; } catch (_) { throw httpError(400, 'Bad JSON'); }
}
function consumeBody(req, dest, maxBytes) {
  return new Promise((resolve) => {
    let got = 0, tooBig = false, stalled = false, timer = null;
    const bump = () => { clearTimeout(timer); timer = setTimeout(() => { stalled = true; req.destroy(); }, STALL_MS); };
    bump();
    const limiter = new Transform({
      transform(chunk, _e, cb) {
        got += chunk.length; bump();
        if (got > maxBytes) { tooBig = true; return cb(new Error('too big')); }
        cb(null, chunk);
      },
    });
    pipeline(req, limiter, dest, (err) => { clearTimeout(timer); resolve({ err, got, tooBig, stalled }); });
  });
}
// A file with HTTP Range support (needed for seeking in a film)
function serveFile(req, res, file, type, extra = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Last-Modified': st.mtime.toUTCString(), ...extra };
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    headers.ETag = etag;
    if (req.headers['if-none-match'] === etag && !req.headers.range) return send(res, 304, '', headers);
    let start = 0, end = st.size - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && st.size > 0) {
      if (m[1] === '') start = Math.max(0, st.size - parseInt(m[2], 10));
      else { start = parseInt(m[1], 10); if (m[2]) end = Math.min(parseInt(m[2], 10), st.size - 1); }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= st.size) {
        return send(res, 416, '', { 'Content-Range': `bytes */${st.size}` });
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
    headers['Content-Length'] = st.size === 0 ? 0 : end - start + 1;
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || st.size === 0) return res.end();
    const stream = fs.createReadStream(file, { start, end });
    try { pipeline(stream, res, () => {}); } catch (_) { stream.destroy(); }
  });
}
const attachment = (name) => `attachment; filename="${String(name).replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
function sniffImage(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return '.jpg';
  if (buf.length > 8 && buf.toString('hex', 0, 8) === '89504e470d0a1a0a') return '.png';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return '';
}
const IMAGE_MIME = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

// ---------- movies on disk ----------
const movieDir = (m) => path.join(MOVIES_DIR, m.id);
const originalPath = (m) => m.source || path.join(movieDir(m), m.filename);
const findMovie = (id) => db.movies.find((m) => m.id === id);
function imageFile(m, kind) { // poster / backdrop / thumb, whichever extension it was saved with
  const ext = m.images && m.images[kind];
  return ext ? path.join(movieDir(m), kind + ext) : '';
}
function saveImage(m, kind, buf) {
  const ext = sniffImage(buf);
  if (!ext) throw httpError(400, 'Use a JPEG, PNG or WebP picture');
  fs.mkdirSync(movieDir(m), { recursive: true });
  const old = imageFile(m, kind);
  if (old) fs.rmSync(old, { force: true });
  fs.writeFileSync(path.join(movieDir(m), kind + ext), buf);
  m.images = { ...(m.images || {}), [kind]: ext };
  m.imageRev = (m.imageRev || 0) + 1;
}

// ---------- subtitles ----------
const LANG_NAMES = { en: 'English', eng: 'English', ja: 'Japanese', jpn: 'Japanese', es: 'Spanish', spa: 'Spanish', fr: 'French', fre: 'French', fra: 'French',
  de: 'German', ger: 'German', deu: 'German', it: 'Italian', ita: 'Italian', pt: 'Portuguese', por: 'Portuguese', zh: 'Chinese', chi: 'Chinese', zho: 'Chinese',
  ko: 'Korean', kor: 'Korean', ru: 'Russian', rus: 'Russian', hi: 'Hindi', hin: 'Hindi', ar: 'Arabic', ara: 'Arabic', nl: 'Dutch', dut: 'Dutch', nld: 'Dutch',
  sv: 'Swedish', swe: 'Swedish', da: 'Danish', dan: 'Danish', no: 'Norwegian', nor: 'Norwegian', fi: 'Finnish', fin: 'Finnish', pl: 'Polish', pol: 'Polish',
  tr: 'Turkish', tur: 'Turkish', pa: 'Punjabi', pan: 'Punjabi' };
function guessLang(filename) {
  const m = filename.toLowerCase().match(/[._ -]([a-z]{2,3}(?:-[a-z]{2})?)(?:[._ -](?:forced|sdh|cc))?\.(srt|vtt|ass|ssa)$/);
  return m && (LANG_NAMES[m[1]] || m[1].length === 2) ? m[1] : '';
}
function addSubtitle(m, buf, originalName, label) {
  const ext = path.extname(originalName).toLowerCase();
  if (!SUB_EXT.includes(ext)) throw httpError(400, 'Subtitles must be .srt, .vtt, .ass or .ssa');
  const { vtt } = toVtt(buf, ext);
  const id = newId(6);
  fs.mkdirSync(movieDir(m), { recursive: true });
  fs.writeFileSync(path.join(movieDir(m), id + '.vtt'), vtt, 'utf8');
  const lang = guessLang(originalName);
  const forced = /[._ -]forced\./i.test(originalName);
  const sub = { id, lang, originalName: path.basename(originalName),
    label: String(label || '').trim().slice(0, 60) || ((LANG_NAMES[lang] || (lang ? lang.toUpperCase() : path.basename(originalName, ext).slice(0, 40))) + (forced ? ' (forced)' : '')) };
  m.subtitles = m.subtitles || [];
  m.subtitles.push(sub);
  return sub;
}
// .srt files sitting next to a film in a library folder ("Heat (1995).en.srt")
function sidecarSubs(m) {
  if (!m.source) return;
  const dir = path.dirname(m.source);
  const stem = path.basename(m.source, path.extname(m.source)).toLowerCase();
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return; }
  m.sidecars = m.sidecars || [];
  for (const f of names) {
    const ext = path.extname(f).toLowerCase();
    if (!SUB_EXT.includes(ext) || m.sidecars.includes(f)) continue;
    const solo = names.filter((n) => VIDEO_MIME[path.extname(n).toLowerCase()]).length === 1;
    if (!f.toLowerCase().startsWith(stem) && !solo) continue;
    try {
      const buf = fs.readFileSync(path.join(dir, f));
      if (buf.length > 10 * 1024 * 1024) continue;
      addSubtitle(m, buf, f);
      m.sidecars.push(f);
    } catch (e) { console.error(`  Subtitle ${f}: ${e.message}`); }
  }
}

// ---------- ffmpeg (optional): length, picture size, a still, embedded subtitles, a browser copy ----------
function run(cmd, args, { timeout = 0 } = {}) {
  return new Promise((resolve) => {
    let err = '';
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let timer = timeout ? setTimeout(() => p.kill('SIGKILL'), timeout) : null;
    p.stderr.on('data', (b) => { err += b.toString(); if (err.length > 200000) err = err.slice(-100000); });
    p.on('error', () => resolve({ code: -1, err }));
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, err }); });
  });
}
async function probe(file) {
  const { err } = await run('ffmpeg', ['-hide_banner', '-i', file], { timeout: 30000 });
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
  const v = /Stream #0:\d+[^:]*: Video: (\w+)[^\n]*?, (\d{2,5})x(\d{2,5})/.exec(err);
  const a = /Stream #0:\d+[^:]*: Audio: (\w+)/.exec(err);
  const subs = [];
  const re = /Stream #0:(\d+)(?:\[\w+\])?(?:\((\w+)\))?: Subtitle: (\w+)([^\n]*)/g;
  let s, n = 0;
  while ((s = re.exec(err))) subs.push({ index: n++, lang: s[2] || '', codec: s[3], forced: /forced/i.test(s[4]) });
  return {
    duration: d ? +d[1] * 3600 + +d[2] * 60 + parseFloat(d[3]) : 0,
    vcodec: v ? v[1] : '', width: v ? +v[2] : 0, height: v ? +v[3] : 0, acodec: a ? a[1] : '', subs,
  };
}
const TEXT_SUBS = { subrip: '.srt', srt: '.srt', ass: '.ass', ssa: '.ssa', webvtt: '.vtt', mov_text: '.srt', text: '.srt' };

const jobs = [];
let jobRunning = false;
function enqueue(m) { if (ffmpegOk && !jobs.includes(m.id)) { jobs.push(m.id); pumpJobs(); } }
async function pumpJobs() {
  if (jobRunning) return;
  jobRunning = true;
  while (jobs.length) {
    const m = findMovie(jobs.shift());
    if (!m) continue;
    try { await processMovie(m); } catch (e) { console.error(`  Processing ${m.title}: ${e.message}`); }
    saveDb();
  }
  jobRunning = false;
}
async function processMovie(m) {
  const src = originalPath(m);
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(movieDir(m), { recursive: true });
  if (!m.probed) {
    const info = await probe(src);
    if (info.duration) m.duration = Math.round(info.duration);
    if (info.width) { m.width = info.width; m.height = info.height; }
    m.vcodec = info.vcodec; m.acodec = info.acodec;
    // subtitles inside the file (common in MKV): text ones become tracks
    for (const s of info.subs) {
      const ext = TEXT_SUBS[s.codec];
      if (!ext || (m.subtitles || []).length >= 30) continue;
      const out = path.join(TMP_DIR, `${m.id}-${s.index}${ext}`);
      const r = await run('ffmpeg', ['-hide_banner', '-y', '-i', src, '-map', `0:s:${s.index}`, ...(s.codec === 'mov_text' ? ['-c:s', 'srt'] : []), out], { timeout: 120000 });
      if (r.code === 0 && fs.existsSync(out)) {
        try {
          const lang = s.lang && s.lang !== 'und' ? s.lang : '';
          addSubtitle(m, fs.readFileSync(out), `embedded${lang ? '.' + lang : ''}${s.forced ? '.forced' : ''}${ext}`,
            (LANG_NAMES[lang] || (lang ? lang.toUpperCase() : `Track ${s.index + 1}`)) + (s.forced ? ' (forced)' : ''));
        } catch (_) {}
      }
      fs.rmSync(out, { force: true });
    }
    m.probed = true;
    saveDb();
  }
  if (!imageFile(m, 'thumb') && m.duration !== 0) {
    const at = Math.max(1, Math.min(600, (m.duration || 60) * 0.15));
    const out = path.join(movieDir(m), 'thumb.jpg');
    const r = await run('ffmpeg', ['-hide_banner', '-y', '-ss', String(at), '-i', src, '-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '4', out], { timeout: 60000 });
    if (r.code === 0 && fs.existsSync(out)) { m.images = { ...(m.images || {}), thumb: '.jpg' }; m.imageRev = (m.imageRev || 0) + 1; }
  }
  const ext = path.extname(src).toLowerCase();
  const browserOk = ['.mp4', '.m4v', '.webm'].includes(ext) && (!m.vcodec || /h264|vp8|vp9|av1/.test(m.vcodec)) && (!m.acodec || /aac|mp3|opus|vorbis/.test(m.acodec));
  if (transcodeOn && !m.browserCopy && !browserOk && !m.copyFailed) {
    const out = path.join(movieDir(m), 'browser.mp4');
    const part = out + '.part.mp4';
    const copyVideo = m.vcodec === 'h264';
    const copyAudio = m.acodec === 'aac';
    console.log(`  Making a browser copy of ${m.title}${copyVideo ? ' (repackaging, quick)' : ' (converting, this takes a while)'}…`);
    m.copying = true;
    const r = await run('ffmpeg', ['-hide_banner', '-y', '-i', src, '-map', '0:v:0', '-map', '0:a:0?',
      ...(copyVideo ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p']),
      ...(copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k', '-ac', '2']),
      '-movflags', '+faststart', '-sn', part]);
    m.copying = false;
    if (r.code === 0 && fs.existsSync(part)) { fs.renameSync(part, out); m.browserCopy = 'browser.mp4'; }
    else { fs.rmSync(part, { force: true }); m.copyFailed = true; console.error(`  Could not make a browser copy of ${m.title}`); }
  }
}

// ---------- TMDB matching ----------
const personKey = (name) => String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
const personPhoto = (key) => path.join(PEOPLE_DIR, crypto.createHash('sha1').update(key).digest('hex') + '.jpg');
function notePerson(p) {
  const key = personKey(p.name);
  if (!key) return null;
  const rec = db.people[key] = db.people[key] || { name: p.name };
  if (p.tmdbId && !rec.tmdbId) rec.tmdbId = p.tmdbId;
  if (p.profilePath && !rec.profilePath) rec.profilePath = p.profilePath;
  return rec;
}
async function fetchPhoto(rec) {
  const key = personKey(rec.name);
  if (rec.photo || !rec.profilePath) return;
  const buf = await tmdb.image(rec.profilePath, 'w185').catch(() => null);
  if (buf && sniffImage(buf)) { fs.writeFileSync(personPhoto(key), buf); rec.photo = true; }
}
async function applyTmdb(m, tmdbId) {
  const d = await tmdb.details(db.settings.tmdbKey, tmdbId);
  Object.assign(m, {
    tmdbId: d.tmdbId, imdbId: d.imdbId, title: d.title, originalTitle: d.originalTitle, year: d.year, releaseDate: d.releaseDate,
    tagline: d.tagline, overview: d.overview, genres: d.genres, runtime: d.runtime, rating: d.rating, certification: d.certification,
    language: d.language, countries: d.countries, studios: d.studios, collection: d.collection, trailer: d.trailer,
    directors: d.directors.map((p) => p.name), writers: d.writers.map((p) => p.name),
    cast: d.cast.map((p) => ({ name: p.name, character: p.character })),
    matched: true, matchedAt: new Date().toISOString(),
  });
  delete m.unmatched;
  const people = [...d.directors, ...d.cast].map(notePerson).filter(Boolean);
  if (!m.lockPoster || !imageFile(m, 'poster')) {
    const poster = await tmdb.image(d.posterPath, 'w500').catch(() => null);
    if (poster) { saveImage(m, 'poster', poster); m.lockPoster = false; }
  }
  const backdrop = await tmdb.image(d.backdropPath, 'w1280').catch(() => null);
  if (backdrop) saveImage(m, 'backdrop', backdrop);
  for (const rec of people.slice(0, 16)) await fetchPhoto(rec);
  saveDb();
  return m;
}
const matchQueue = [];
let matching = false;
function queueMatch(m) { if (db.settings.tmdbKey && db.settings.autoMatch && !m.matched && !matchQueue.includes(m.id)) { matchQueue.push(m.id); pumpMatch(); } }
async function pumpMatch() {
  if (matching) return;
  matching = true;
  while (matchQueue.length) {
    const m = findMovie(matchQueue.shift());
    if (!m || m.matched) continue;
    try {
      const guess = m.source ? fromPath(m.source) : parseName(path.basename(m.originalName || m.title, path.extname(m.originalName || '')));
      const title = guess.title || m.title;
      const results = await tmdb.search(db.settings.tmdbKey, title, guess.year || m.year);
      const best = tmdb.pickMatch(results, title, guess.year || m.year);
      if (best) await applyTmdb(m, best.tmdbId);
      else { m.unmatched = true; saveDb(); }
    } catch (e) {
      console.error(`  TMDB lookup for ${m.title}: ${e.message}`);
      if (e.status === 400) { matchQueue.length = 0; break; } // bad key: stop
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  matching = false;
}

// ---------- library folders ----------
const SKIP_DIRS = /^(?:\..*|\$recycle\.bin|system volume information|extras?|featurettes?|behind the scenes|deleted scenes|trailers?|samples?|interviews|shorts|@eadir)$/i;
let scan = { running: false, lastAt: null, found: 0, added: 0, removed: 0, errors: [] };
async function walk(dir, out, depth = 0) {
  if (depth > 8) return;
  let entries;
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { if (depth === 0) throw e; return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.test(e.name)) await walk(full, out, depth + 1); continue; }
    if (!e.isFile() || !VIDEO_MIME[path.extname(e.name).toLowerCase()]) continue;
    if (/(?:^|[ ._-])(sample|trailer)(?:[ ._-]|$)/i.test(e.name)) continue;
    let st;
    try { st = await fs.promises.stat(full); } catch (_) { continue; }
    if (st.size < 30 * 1024 * 1024) continue; // clips, samples
    if (Date.now() - st.mtimeMs < 60e3) continue; // still being copied in
    out.push({ file: full, size: st.size });
  }
}
async function scanFolders() {
  if (scan.running) return;
  scan = { running: true, lastAt: null, found: 0, added: 0, removed: 0, errors: [] };
  const seen = new Set();
  const reachable = new Set();
  try {
    for (const folder of db.settings.folders) {
      const files = [];
      try { await walk(folder, files); reachable.add(folder); }
      catch (e) { scan.errors.push(`${folder}: ${e.code === 'ENOENT' ? 'not found' : e.message}`); continue; }
      scan.found += files.length;
      for (const f of files) {
        seen.add(f.file);
        if (db.settings.hiddenSources.includes(f.file)) continue;
        let m = db.movies.find((x) => x.source === f.file);
        if (m) { if (m.size !== f.size) { m.size = f.size; m.probed = false; delete m.browserCopy; delete m.copyFailed; enqueue(m); } continue; }
        const guess = fromPath(f.file);
        m = {
          id: newId(), source: f.file, folder, originalName: path.basename(f.file), ext: path.extname(f.file).toLowerCase(), size: f.size,
          title: guess.title || path.basename(f.file), year: guess.year || null, addedAt: new Date().toISOString(),
          subtitles: [], tags: [], genres: [], cast: [], directors: [], images: {},
        };
        db.movies.push(m);
        sidecarSubs(m);
        scan.added++;
        enqueue(m);
        queueMatch(m);
      }
    }
    // films whose file is gone from a folder that could be read
    for (const m of [...db.movies]) {
      if (!m.source || !reachable.has(m.folder) || seen.has(m.source)) continue;
      removeMovie(m);
      scan.removed++;
    }
  } finally {
    scan.running = false;
    scan.lastAt = new Date().toISOString();
    saveDb();
  }
}
let scanTimer = null;
function scheduleScan() {
  clearInterval(scanTimer);
  const mins = Number(db.settings.scanMinutes) || 0;
  if (mins > 0 && db.settings.folders.length) scanTimer = setInterval(() => scanFolders().catch(console.error), mins * 60e3);
  if (scanTimer) scanTimer.unref();
}

function removeMovie(m) {
  db.movies = db.movies.filter((x) => x.id !== m.id);
  for (const u of db.users) {
    if (u.progress) delete u.progress[m.id];
    if (u.list) u.list = u.list.filter((id) => id !== m.id);
    if (u.watched) delete u.watched[m.id];
  }
  fs.rm(movieDir(m), { recursive: true, force: true }, () => {});
}

// ---------- shaping data for pages ----------
const imgUrl = (m, kind) => (imageFile(m, kind) ? `/media/${m.id}/${kind}?v=${m.imageRev || 0}` : '');
function cardJson(m, user) {
  const p = user.progress && user.progress[m.id];
  return {
    id: m.id, title: m.title, year: m.year || null, genres: m.genres || [], rating: m.rating || 0, runtime: m.runtime || 0,
    duration: m.duration || 0, height: m.height || 0, poster: imgUrl(m, 'poster'), backdrop: imgUrl(m, 'backdrop') || imgUrl(m, 'thumb'),
    overview: m.overview || '', tagline: m.tagline || '', certification: m.certification || '', addedAt: m.addedAt, tags: m.tags || [],
    directors: m.directors || [], castNames: (m.cast || []).slice(0, 8).map((c) => c.name), collection: m.collection || null,
    sortTitle: sortKey(m.title), matched: !!m.matched, unmatched: !!m.unmatched,
    progress: p ? { t: p.t, d: p.d, at: p.at } : null, inList: !!(user.list && user.list.includes(m.id)),
    watched: !!(user.watched && user.watched[m.id]),
  };
}
function movieJson(m, user) {
  const people = (names) => names.map((n) => { const r = db.people[personKey(n)]; return { name: n, photo: r && r.photo ? `/media/person/${encodeURIComponent(personKey(n))}` : '' }; });
  return {
    ...cardJson(m, user),
    originalTitle: m.originalTitle || '', releaseDate: m.releaseDate || '', language: m.language || '', countries: m.countries || [],
    studios: m.studios || [], trailer: m.trailer || '', tmdbId: m.tmdbId || null, imdbId: m.imdbId || '', writers: m.writers || [],
    directorsFull: people(m.directors || []),
    cast: (m.cast || []).map((c) => ({ ...c, photo: (db.people[personKey(c.name)] || {}).photo ? `/media/person/${encodeURIComponent(personKey(c.name))}` : '' })),
    subtitles: (m.subtitles || []).map((s) => ({ id: s.id, label: s.label, lang: s.lang, src: `/media/${m.id}/sub/${s.id}.vtt` })),
    file: { name: m.originalName, size: m.size || 0, width: m.width || 0, height: m.height || 0, vcodec: m.vcodec || '', acodec: m.acodec || '',
      fromFolder: !!m.source, browserCopy: !!m.browserCopy, copying: !!m.copying, needsCopy: NEEDS_COPY.has(m.ext) && !m.browserCopy },
    canEdit: canEdit(user, m), poster: imgUrl(m, 'poster'), thumb: imgUrl(m, 'thumb'),
  };
}

// ---------- router ----------
const routes = [];
const route = (method, pattern, handler, opts = {}) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, ...opts });
};
const adminOnly = (fn) => (req, res, p) => (req.user.isAdmin ? fn(req, res, p) : fail(res, 403, 'Admins only'));
const page = (name) => (req, res) => serveFile(req, res, path.join(PUBLIC_DIR, name), STATIC_MIME['.html'], { 'Cache-Control': 'no-cache' });
const getMovie = (res, id) => { const m = findMovie(id); if (!m) fail(res, 404, 'Movie not found'); return m; };
function getEditable(req, res, id) {
  const m = getMovie(res, id); if (!m) return null;
  if (!canEdit(req.user, m)) { fail(res, 403, 'Only the person who added this movie or an admin can change it'); return null; }
  return m;
}

const attempts = new Map();
const throttled = (ip) => { const a = attempts.get(ip); return !!a && Date.now() - a.first < ATTEMPT_WINDOW_MS && a.count >= LOGIN_LIMIT; };
const recordFailure = (ip) => { const a = attempts.get(ip); if (!a || Date.now() - a.first > ATTEMPT_WINDOW_MS) attempts.set(ip, { first: Date.now(), count: 1 }); else a.count++; };
function startSession(res, user) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { userId: user.id, expires: Date.now() + SESSION_DAYS * 864e5 });
  saveSessions();
  res.setHeader('Set-Cookie', `ff_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`);
}

// ---- public ----
route('GET', '/login', (req, res) => (req.user ? redirect(res, '/') : page('login.html')(req, res)), { public: true });
route('GET', '/sw.js', (req, res) => serveFile(req, res, path.join(PUBLIC_DIR, 'static', 'sw.js'), STATIC_MIME['.js'], { 'Cache-Control': 'no-cache' }), { public: true });
route('GET', '/manifest.webmanifest', (req, res) => send(res, 200, JSON.stringify({
  name: 'Firefly', short_name: 'Firefly', start_url: '/', display: 'standalone', background_color: '#07090d', theme_color: '#07090d',
  icons: [{ src: '/static/icons/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/static/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/static/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }],
}), { 'Content-Type': 'application/manifest+json' }), { public: true });
route('GET', '/static/(.+)', (req, res, p) => {
  const file = path.normalize(path.join(PUBLIC_DIR, 'static', p[0]));
  if (!file.startsWith(path.join(PUBLIC_DIR, 'static') + path.sep)) return send(res, 404, 'Not found');
  serveFile(req, res, file, STATIC_MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', { 'Cache-Control': 'no-cache' });
}, { public: true });
route('GET', '/api/auth-info', (req, res) => json(res, 200, { needsSetup: db.users.length === 0, allowSignup: db.users.length === 0 || !!db.settings.allowSignup }), { public: true });
route('POST', '/api/login', async (req, res) => {
  const ip = req.socket.remoteAddress;
  if (throttled(ip)) return fail(res, 429, 'Too many attempts. Try again in a few minutes.');
  const { username, password } = await readJsonBody(req);
  const user = findUser(username || '');
  if (!(await checkPassword(String(password || ''), user))) { recordFailure(ip); return fail(res, 401, 'Wrong username or password'); }
  startSession(res, user);
  json(res, 200, { user: publicUser(user) });
}, { public: true });
route('POST', '/api/signup', async (req, res) => {
  const ip = req.socket.remoteAddress;
  if (throttled(ip)) return fail(res, 429, 'Too many attempts. Try again in a few minutes.');
  const { username, password, setupCode } = await readJsonBody(req);
  if (!validUsername(username)) return fail(res, 400, 'Username: 3–32 letters, numbers, dots, dashes or underscores');
  if (!validPassword(password)) return fail(res, 400, 'Password needs at least 6 characters');
  const user = await exclusive(async () => {
    const first = db.users.length === 0;
    if (first && !setupOk(setupCode)) { recordFailure(ip); throw httpError(403, 'Enter the setup code shown in the server window'); }
    if (!first && !db.settings.allowSignup) throw httpError(403, 'Sign-ups are closed. Ask an admin for an account.');
    if (findUser(username)) throw httpError(409, 'That username is taken');
    const u = { id: newId(), username, ...(await hashPassword(password)), isAdmin: first, createdAt: new Date().toISOString(), progress: {}, list: [], watched: {} };
    db.users.push(u);
    if (first) { db.settings.allowSignup = false; fs.rmSync(SETUP_FILE, { force: true }); }
    saveDbNow();
    return u;
  });
  startSession(res, user);
  json(res, 200, { user: publicUser(user) });
}, { public: true });
route('POST', '/api/logout', (req, res) => {
  const t = parseCookies(req).ff_session;
  if (t) { sessions.delete(t); saveSessions(); }
  res.setHeader('Set-Cookie', 'ff_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  json(res, 200, { ok: true });
}, { public: true });

// ---- pages ----
route('GET', '/', page('index.html'));
route('GET', '/movie/:id', page('movie.html'));
route('GET', '/watch/:id', page('watch.html'));
route('GET', '/people', page('people.html'));
route('GET', '/person', page('person.html'));
route('GET', '/admin', (req, res) => (req.user.isAdmin ? page('admin.html')(req, res) : redirect(res, '/')));

// ---- you ----
route('GET', '/api/me', (req, res) => json(res, 200, { user: publicUser(req.user), tmdb: !!db.settings.tmdbKey, ffmpeg: ffmpegOk }));
route('POST', '/api/me/password', async (req, res) => {
  const { current, password } = await readJsonBody(req);
  if (!(await checkPassword(String(current || ''), req.user))) return fail(res, 403, 'Current password is wrong');
  if (!validPassword(password)) return fail(res, 400, 'Password needs at least 6 characters');
  Object.assign(req.user, await hashPassword(password));
  const mine = parseCookies(req).ff_session;
  for (const [k, s] of sessions) if (s.userId === req.user.id && k !== mine) sessions.delete(k);
  saveSessions(); saveDbNow();
  json(res, 200, { ok: true });
});

// ---- movies ----
route('GET', '/api/movies', (req, res) => {
  const movies = db.movies.map((m) => cardJson(m, req.user));
  const genres = [...new Set(db.movies.flatMap((m) => m.genres || []))].sort();
  json(res, 200, { movies, genres });
});
route('GET', '/api/movies/:id', (req, res, p) => {
  const m = getMovie(res, p.id); if (!m) return;
  const others = db.movies.filter((x) => x.id !== m.id);
  const collection = m.collection ? others.filter((x) => x.collection && x.collection.id === m.collection.id)
    .sort((a, b) => (a.year || 0) - (b.year || 0)).map((x) => cardJson(x, req.user)) : [];
  const g = new Set(m.genres || []);
  const people = new Set([...(m.directors || []), ...(m.cast || []).slice(0, 6).map((c) => c.name)]);
  const similar = others.filter((x) => !collection.some((c) => c.id === x.id)).map((x) => {
    let score = (x.genres || []).filter((y) => g.has(y)).length;
    score += [...(x.directors || []), ...(x.cast || []).slice(0, 6).map((c) => c.name)].filter((n) => people.has(n)).length * 1.5;
    return { x, score };
  }).filter((s) => s.score >= 1).sort((a, b) => b.score - a.score).slice(0, 12).map((s) => cardJson(s.x, req.user));
  json(res, 200, { movie: movieJson(m, req.user), collection, similar });
});
const cleanLine = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, max);
const cleanList = (v, max, each) => (Array.isArray(v) ? v : String(v || '').split(',')).map((s) => cleanLine(s, each)).filter(Boolean)
  .filter((s, i, a) => a.findIndex((t) => t.toLowerCase() === s.toLowerCase()) === i).slice(0, max);
route('PATCH', '/api/movies/:id', async (req, res, p) => {
  const m = getEditable(req, res, p.id); if (!m) return;
  const b = await readJsonBody(req);
  if (b.title != null) { const t = cleanLine(b.title, 200); if (!t) return fail(res, 400, 'A movie needs a title'); m.title = t; }
  if (b.year !== undefined) {
    const y = b.year === '' || b.year == null ? null : Number(b.year);
    if (y !== null && !(Number.isInteger(y) && y >= 1888 && y <= 2100)) return fail(res, 400, 'Year should be like 1999');
    m.year = y;
  }
  if (b.tagline != null) m.tagline = cleanLine(b.tagline, 300);
  if (b.overview != null) m.overview = String(b.overview).trim().slice(0, 4000);
  if (b.genres != null) m.genres = cleanList(b.genres, 10, 40);
  if (b.directors != null) m.directors = cleanList(b.directors, 10, 100);
  if (b.cast != null) {
    const old = new Map((m.cast || []).map((c) => [c.name.toLowerCase(), c.character]));
    m.cast = cleanList(b.cast, 60, 100).map((name) => ({ name, character: old.get(name.toLowerCase()) || '' }));
  }
  if (b.tags != null) m.tags = cleanList(b.tags, 30, 40);
  if (b.certification != null) m.certification = cleanLine(b.certification, 12);
  saveDb();
  json(res, 200, { movie: movieJson(m, req.user) });
});
route('DELETE', '/api/movies/:id', (req, res, p) => {
  const m = getEditable(req, res, p.id); if (!m) return;
  if (m.source) db.settings.hiddenSources.push(m.source); // never delete a file in a library folder: just hide it
  removeMovie(m);
  saveDb();
  json(res, 200, { ok: true });
});
route('PUT', '/api/movies/:id/progress', async (req, res, p) => {
  const m = getMovie(res, p.id); if (!m) return;
  const { t, d } = await readJsonBody(req);
  if (!(Number.isFinite(t) && t >= 0)) return fail(res, 400, 'Bad time');
  const u = req.user;
  u.progress = u.progress || {};
  const dur = Number.isFinite(d) && d > 0 ? d : m.duration || 0;
  if (dur && t > dur - Math.min(Math.max(60, dur * 0.05), dur * 0.1)) { // the credits: count it as watched
    delete u.progress[m.id];
    u.watched = u.watched || {};
    u.watched[m.id] = Date.now();
  } else if (t > 30) u.progress[m.id] = { t: Math.round(t), d: Math.round(dur), at: Date.now() };
  const entries = Object.entries(u.progress).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_PROGRESS);
  u.progress = Object.fromEntries(entries);
  if (!m.duration && dur) m.duration = Math.round(dur);
  saveDb();
  json(res, 200, { ok: true });
});
route('DELETE', '/api/movies/:id/progress', (req, res, p) => {
  if (req.user.progress) delete req.user.progress[p.id];
  saveDb(); json(res, 200, { ok: true });
});
route('PUT', '/api/movies/:id/list', async (req, res, p) => {
  const m = getMovie(res, p.id); if (!m) return;
  const { on } = await readJsonBody(req);
  const u = req.user;
  u.list = (u.list || []).filter((id) => id !== m.id);
  if (on) u.list.unshift(m.id);
  saveDb(); json(res, 200, { inList: !!on });
});
route('PUT', '/api/movies/:id/watched', async (req, res, p) => {
  const m = getMovie(res, p.id); if (!m) return;
  const { on } = await readJsonBody(req);
  const u = req.user;
  u.watched = u.watched || {};
  if (on) { u.watched[m.id] = Date.now(); if (u.progress) delete u.progress[m.id]; } else delete u.watched[m.id];
  saveDb(); json(res, 200, { watched: !!on });
});
route('PUT', '/api/movies/:id/media-info', async (req, res, p) => { // length and size as the browser saw them, if ffmpeg didn't
  const m = getMovie(res, p.id); if (!m) return;
  const { duration, width, height } = await readJsonBody(req);
  if (!m.duration && Number.isFinite(duration) && duration > 0) m.duration = Math.round(duration);
  if (!m.width && Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0) { m.width = width; m.height = height; }
  saveDb(); json(res, 200, { ok: true });
});
route('POST', '/api/movies/:id/poster', async (req, res, p) => {
  const m = getEditable(req, res, p.id); if (!m) return;
  const kind = req.query.get('kind') === 'backdrop' ? 'backdrop' : 'poster';
  saveImage(m, kind, await readBody(req, 15 * 1024 * 1024));
  if (kind === 'poster') m.lockPoster = true;
  saveDb(); json(res, 200, { movie: movieJson(m, req.user) });
});
route('POST', '/api/movies/:id/subtitles', async (req, res, p) => {
  const m = getEditable(req, res, p.id); if (!m) return;
  const name = path.basename(req.query.get('filename') || '');
  const buf = await readBody(req, 10 * 1024 * 1024);
  try { addSubtitle(m, buf, name, req.query.get('label')); } catch (e) { return fail(res, 400, e.message); }
  saveDb(); json(res, 200, { movie: movieJson(m, req.user) });
});
route('DELETE', '/api/movies/:id/subtitles/:sid', (req, res, p) => {
  const m = getEditable(req, res, p.id); if (!m) return;
  const s = (m.subtitles || []).find((x) => x.id === p.sid);
  if (!s) return fail(res, 404, 'No such subtitle track');
  m.subtitles = m.subtitles.filter((x) => x !== s);
  fs.rmSync(path.join(movieDir(m), s.id + '.vtt'), { force: true });
  saveDb(); json(res, 200, { movie: movieJson(m, req.user) });
});

// ---- TMDB ----
route('GET', '/api/tmdb/search', async (req, res) => {
  if (!db.settings.tmdbKey) return fail(res, 400, 'An admin needs to add a TMDB key first');
  const y = parseInt(req.query.get('year'), 10);
  json(res, 200, { results: await tmdb.search(db.settings.tmdbKey, req.query.get('q'), Number.isFinite(y) ? y : null) });
});
route('POST', '/api/movies/:id/match', async (req, res, p) => {
  const m = getEditable(req, res, p.id); if (!m) return;
  const { tmdbId } = await readJsonBody(req);
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) return fail(res, 400, 'Pick a movie');
  if (!db.settings.tmdbKey) return fail(res, 400, 'An admin needs to add a TMDB key first');
  await applyTmdb(m, tmdbId);
  json(res, 200, { movie: movieJson(m, req.user) });
});
route('POST', '/api/movies/:id/unmatch', (req, res, p) => {
  const m = getEditable(req, res, p.id); if (!m) return;
  m.matched = false; m.tmdbId = null; m.unmatched = true;
  saveDb(); json(res, 200, { movie: movieJson(m, req.user) });
});

// ---- people ----
route('GET', '/api/people', (req, res) => {
  const count = new Map();
  for (const m of db.movies) {
    const names = new Set([...(m.cast || []).map((c) => c.name), ...(m.directors || [])]);
    for (const n of names) { const k = personKey(n); const c = count.get(k) || { name: n, films: 0, directed: 0, acted: 0 }; c.films++; count.set(k, c); }
    for (const n of m.directors || []) count.get(personKey(n)).directed++;
    for (const c of m.cast || []) count.get(personKey(c.name)).acted++;
  }
  const people = [...count.entries()].map(([k, c]) => ({ ...c, photo: (db.people[k] || {}).photo ? `/media/person/${encodeURIComponent(k)}` : '' }));
  json(res, 200, { people });
});
route('GET', '/api/person', async (req, res) => {
  const key = personKey(req.query.get('name'));
  if (!key) return fail(res, 400, 'Who?');
  const acted = [], directed = [];
  let name = '';
  for (const m of db.movies) {
    const c = (m.cast || []).find((x) => personKey(x.name) === key);
    if (c) { acted.push({ ...cardJson(m, req.user), character: c.character }); name = c.name; }
    const d = (m.directors || []).find((x) => personKey(x) === key);
    if (d) { directed.push(cardJson(m, req.user)); name = d; }
  }
  const rec = db.people[key] || {};
  if (!name && !rec.name) return fail(res, 404, 'Nobody by that name in the library');
  if (rec.tmdbId && db.settings.tmdbKey && !rec.fetched) {
    try {
      Object.assign(rec, await tmdb.person(db.settings.tmdbKey, rec.tmdbId), { fetched: true });
      await fetchPhoto(rec);
      saveDb();
    } catch (e) { console.error(`  TMDB person ${rec.name}: ${e.message}`); }
  }
  const byYear = (a, b) => (b.year || 0) - (a.year || 0);
  json(res, 200, { person: {
    name: rec.name || name, photo: rec.photo ? `/media/person/${encodeURIComponent(key)}` : '', bio: rec.bio || '', birthday: rec.birthday || '',
    deathday: rec.deathday || '', placeOfBirth: rec.placeOfBirth || '', knownFor: rec.knownFor || '', imdbId: rec.imdbId || '', tmdbId: rec.tmdbId || null,
  }, acted: acted.sort(byYear), directed: directed.sort(byYear) });
});

// ---- uploads (resumable: the page sends the file in pieces and can pick up where it stopped) ----
route('POST', '/api/uploads', async (req, res) => {
  const body = await readJsonBody(req);
  const name = path.basename(String(body.filename || ''));
  const ext = path.extname(name).toLowerCase();
  if (!VIDEO_MIME[ext]) return fail(res, 400, 'Unsupported video type. Use MP4, MKV, WebM, MOV or AVI.');
  const size = Number(body.size);
  if (!Number.isInteger(size) || size <= 0) return fail(res, 400, 'Missing file size');
  if (size > MAX_UPLOAD) return fail(res, 413, `Movies can be at most ${MAX_UPLOAD_GB} GB here`);
  try {
    const st = fs.statfsSync(TMP_DIR);
    if (st.bavail * st.bsize < size + 1024 ** 3) return fail(res, 507, 'Not enough free disk space for this movie');
  } catch (_) {}
  const existing = uploads.find((u) => u.owner === req.user.id && u.originalName === name && u.size === size);
  if (existing) return json(res, 200, { id: existing.id, received: existing.received, size });
  const guess = parseName(path.basename(name, ext));
  const u = { id: newId(), owner: req.user.id, originalName: name, ext, size, received: 0, createdAt: new Date().toISOString(),
    title: cleanLine(body.title, 200) || guess.title || path.basename(name, ext), year: Number.isInteger(body.year) ? body.year : guess.year };
  fs.writeFileSync(partPath(u), '');
  uploads.push(u);
  saveUploads();
  json(res, 200, { id: u.id, received: 0, size });
});
function findUpload(res, id, user) {
  const u = uploads.find((x) => x.id === id);
  if (!u || u.owner !== user.id) { fail(res, 404, 'Upload not found. Start it again.'); return null; }
  return u;
}
function discardUpload(u) {
  uploads = uploads.filter((x) => x !== u);
  fs.rmSync(partPath(u), { force: true });
  saveUploads();
}
function finishUpload(user, u) {
  const m = { id: newId(), owner: user.id, originalName: u.originalName, ext: u.ext, size: u.size, filename: 'movie' + u.ext,
    title: u.title, year: u.year || null, addedAt: new Date().toISOString(), subtitles: [], tags: [], genres: [], cast: [], directors: [], images: {} };
  fs.mkdirSync(movieDir(m), { recursive: true });
  fs.renameSync(partPath(u), path.join(movieDir(m), m.filename));
  uploads = uploads.filter((x) => x !== u);
  saveUploads();
  db.movies.push(m);
  saveDb();
  enqueue(m);
  queueMatch(m);
  return { movie: cardJson(m, user) };
}
route('GET', '/api/uploads/:id', (req, res, p) => { const u = findUpload(res, p.id, req.user); if (u) json(res, 200, { id: u.id, received: u.received, size: u.size }); });
route('DELETE', '/api/uploads/:id', (req, res, p) => { const u = findUpload(res, p.id, req.user); if (u) { discardUpload(u); json(res, 200, { ok: true }); } });
route('PUT', '/api/uploads/:id', async (req, res, p) => {
  const u = findUpload(res, p.id, req.user);
  if (!u) return req.resume();
  const offset = parseInt(req.headers['upload-offset'] || '0', 10);
  if (offset !== u.received || u.busy) { req.resume(); return json(res, 409, { error: 'Out of step', received: u.received, size: u.size }); }
  u.busy = true;
  const dest = fs.createWriteStream(partPath(u), { flags: 'a', highWaterMark: 4 * 1024 * 1024 });
  const { err, tooBig, stalled } = await consumeBody(req, dest, u.size - u.received);
  u.busy = false;
  try { u.received = fs.statSync(partPath(u)).size; } catch (_) {}
  saveUploads();
  if (tooBig) return fail(res, 413, 'File is larger than it said');
  if (u.received === u.size) return json(res, 200, finishUpload(req.user, u));
  if (err || stalled) { if (!res.headersSent && !res.destroyed) json(res, 409, { error: stalled ? 'Upload stalled' : 'Upload interrupted', received: u.received, size: u.size }); return; }
  json(res, 200, { received: u.received, size: u.size });
}, { raw: true });

// ---- media ----
route('GET', '/media/person/:key', (req, res, p) => {
  const key = personKey(p.key);
  if (!(db.people[key] || {}).photo) return send(res, 404, 'Not found');
  serveFile(req, res, personPhoto(key), 'image/jpeg', { 'Cache-Control': 'private, max-age=86400' });
});

route('GET', '/media/:id/video', (req, res, p) => {
  const m = findMovie(p.id); if (!m) return send(res, 404, 'Not found');
  if (m.browserCopy && req.query.get('original') !== '1') return serveFile(req, res, path.join(movieDir(m), m.browserCopy), 'video/mp4');
  serveFile(req, res, originalPath(m), VIDEO_MIME[m.ext] || 'application/octet-stream');
});
route('GET', '/media/:id/download', (req, res, p) => {
  const m = findMovie(p.id); if (!m) return send(res, 404, 'Not found');
  serveFile(req, res, originalPath(m), 'application/octet-stream', { 'Content-Disposition': attachment(m.originalName || m.title + m.ext) });
});
for (const kind of ['poster', 'backdrop', 'thumb']) {
  route('GET', `/media/:id/${kind}`, (req, res, p) => {
    const m = findMovie(p.id); const file = m && imageFile(m, kind);
    if (!file) return send(res, 404, 'Not found');
    serveFile(req, res, file, IMAGE_MIME[m.images[kind]], { 'Cache-Control': 'private, max-age=31536000, immutable' });
  });
}
route('GET', '/media/:id/sub/:sid', (req, res, p) => {
  const m = findMovie(p.id); const sid = p.sid.replace(/\.vtt$/, '');
  if (!m || !(m.subtitles || []).some((s) => s.id === sid)) return send(res, 404, 'Not found');
  serveFile(req, res, path.join(movieDir(m), sid + '.vtt'), 'text/vtt; charset=utf-8', { 'Cache-Control': 'no-cache' });
});
// ---- admin ----
function adminJson() {
  const s = db.settings;
  return {
    settings: { allowSignup: !!s.allowSignup, tmdbKeySet: !!s.tmdbKey, folders: s.folders, scanMinutes: s.scanMinutes, autoMatch: !!s.autoMatch, hiddenCount: s.hiddenSources.length },
    users: db.users.map((u) => ({ ...publicUser(u), movies: db.movies.filter((m) => m.owner === u.id).length })),
    scan, ffmpeg: ffmpegOk, transcode: transcodeOn,
    stats: { movies: db.movies.length, matched: db.movies.filter((m) => m.matched).length, unmatched: db.movies.filter((m) => !m.matched).length,
      queue: jobs.length + (jobRunning ? 1 : 0), matching: matchQueue.length + (matching ? 1 : 0) },
  };
}
route('GET', '/api/admin', adminOnly((req, res) => json(res, 200, adminJson())));
route('PATCH', '/api/admin/settings', adminOnly(async (req, res) => {
  const b = await readJsonBody(req);
  const s = db.settings;
  if (typeof b.allowSignup === 'boolean') s.allowSignup = b.allowSignup;
  if (typeof b.autoMatch === 'boolean') s.autoMatch = b.autoMatch;
  if (typeof b.tmdbKey === 'string') {
    const k = b.tmdbKey.trim();
    if (k) {
      try { await tmdb.search(k, 'The Godfather', 1972); } catch (e) { return fail(res, 400, e.message.startsWith('TMDB refused') ? 'TMDB refused that key' : `Couldn’t reach TMDB: ${e.message}`); }
    }
    s.tmdbKey = k;
  }
  if (b.scanMinutes != null) {
    const n = Number(b.scanMinutes);
    if (![0, 15, 60, 360, 1440].includes(n)) return fail(res, 400, 'Pick how often to look');
    s.scanMinutes = n;
  }
  if (Array.isArray(b.folders)) {
    const list = [...new Set(b.folders.map((f) => String(f || '').trim()).filter(Boolean))].slice(0, 20);
    for (const f of list) {
      if (!path.isAbsolute(f)) return fail(res, 400, `Use a full path: ${f}`);
      let st; try { st = fs.statSync(f); } catch (_) { return fail(res, 400, `Can’t find ${f}`); }
      if (!st.isDirectory()) return fail(res, 400, `${f} isn’t a folder`);
    }
    s.folders = list.map((f) => path.resolve(f));
  }
  saveDbNow();
  scheduleScan();
  json(res, 200, adminJson());
}));
route('POST', '/api/admin/scan', adminOnly((req, res) => { scanFolders().catch(console.error); json(res, 200, adminJson()); }));
route('POST', '/api/admin/unhide', adminOnly((req, res) => { db.settings.hiddenSources = []; saveDb(); scanFolders().catch(console.error); json(res, 200, adminJson()); }));
route('POST', '/api/admin/match-all', adminOnly((req, res) => {
  if (!db.settings.tmdbKey) return fail(res, 400, 'Add a TMDB key first');
  for (const m of db.movies) if (!m.matched) { delete m.unmatched; if (!matchQueue.includes(m.id)) matchQueue.push(m.id); }
  pumpMatch();
  json(res, 200, adminJson());
}));
route('POST', '/api/admin/users', adminOnly(async (req, res) => {
  const { username, password, isAdmin } = await readJsonBody(req);
  if (!validUsername(username)) return fail(res, 400, 'Username: 3–32 letters, numbers, dots, dashes or underscores');
  if (!validPassword(password)) return fail(res, 400, 'Password needs at least 6 characters');
  if (findUser(username)) return fail(res, 409, 'That username is taken');
  db.users.push({ id: newId(), username, ...(await hashPassword(password)), isAdmin: !!isAdmin, createdAt: new Date().toISOString(), progress: {}, list: [], watched: {} });
  saveDbNow(); json(res, 200, adminJson());
}));
route('PATCH', '/api/admin/users/:id', adminOnly(async (req, res, p) => {
  const u = db.users.find((x) => x.id === p.id); if (!u) return fail(res, 404, 'No such user');
  const b = await readJsonBody(req);
  if (typeof b.isAdmin === 'boolean') {
    if (!b.isAdmin && u.isAdmin && db.users.filter((x) => x.isAdmin).length === 1) return fail(res, 400, 'There has to be at least one admin');
    u.isAdmin = b.isAdmin;
  }
  if (b.password != null) {
    if (!validPassword(b.password)) return fail(res, 400, 'Password needs at least 6 characters');
    Object.assign(u, await hashPassword(b.password));
    for (const [k, s] of sessions) if (s.userId === u.id) sessions.delete(k);
    saveSessions();
  }
  saveDbNow(); json(res, 200, adminJson());
}));
route('DELETE', '/api/admin/users/:id', adminOnly((req, res, p) => {
  const u = db.users.find((x) => x.id === p.id); if (!u) return fail(res, 404, 'No such user');
  if (u.id === req.user.id) return fail(res, 400, 'You can’t delete yourself');
  db.users = db.users.filter((x) => x !== u);
  for (const m of db.movies) if (m.owner === u.id) m.owner = req.user.id; // their movies stay, now looked after by you
  for (const [k, s] of sessions) if (s.userId === u.id) sessions.delete(k);
  saveSessions(); saveDbNow(); json(res, 200, adminJson());
}));

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  req.query = url.searchParams;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  const token = parseCookies(req).ff_session;
  const sess = token && sessions.get(token);
  if (sess && sess.expires > Date.now()) req.user = db.users.find((u) => u.id === sess.userId);
  else if (sess) { sessions.delete(token); saveSessions(); }

  let pathname;
  try { pathname = decodeURI(url.pathname); } catch (_) { return send(res, 400, 'Bad request'); }
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  // changes only from Firefly's own pages
  if (method !== 'GET' && req.headers.origin) {
    let ok = false;
    try { ok = new URL(req.headers.origin).host === req.headers.host; } catch (_) {}
    if (!ok) { req.resume(); return fail(res, 403, 'Cross-site request refused'); }
  }
  for (const r of routes) {
    const m = r.re.exec(pathname);
    if (!m || r.method !== method) continue;
    if (!r.public && !req.user) {
      req.resume();
      if (pathname.startsWith('/api/') || pathname.startsWith('/media/')) return fail(res, 401, 'Not logged in');
      return redirect(res, '/login?next=' + encodeURIComponent(req.url));
    }
    const params = r.keys.length ? Object.fromEntries(r.keys.map((k, i) => [k, m[i + 1]])) : m.slice(1);
    try { await r.handler(req, res, params); }
    catch (e) {
      if (!e.status) console.error(e);
      if (!res.headersSent) fail(res, e.status || 500, e.status ? e.message : 'Server error');
    }
    return;
  }
  req.resume();
  if (!req.user && !pathname.startsWith('/api/')) return redirect(res, '/login');
  send(res, 404, 'Not found');
});
server.requestTimeout = 0;
server.headersTimeout = 60e3;

function shutdown() {
  try { saveDbNow(); saveSessions(); } catch (_) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { console.error(`\n  Port ${PORT} is already in use. Close the other program or change PORT in start.bat.\n`); process.exit(EXIT_NEEDS_YOU); }
  logCrash(e); process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  const bound = server.address().port;
  console.log(`LISTENING ${bound}`);
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log('\n  Firefly is running!\n');
  console.log(`  On this computer:   http://localhost:${bound}`);
  for (const ip of ips) console.log(`  On your network:    http://${ip}:${bound}`);
  console.log(`\n  Data is stored in: ${DATA_DIR}`);
  if (db.users.length === 0) {
    console.log(`\n  First-run setup code: ${setupToken.slice(0, 4)}-${setupToken.slice(4)}`);
    console.log('  Enter it when you create the first account. That account is the admin.');
  }
  console.log(ffmpegOk ? '\n  ffmpeg found: stills, running times, embedded subtitles and browser copies of MKV/AVI/MOV are handled here.'
    : '\n  ffmpeg not found. MP4 (H.264 + AAC) and WebM play in the browser; install ffmpeg for MKV and more.');
  if (!db.settings.tmdbKey) console.log('  Add a free TMDB key in Admin to get posters, plots and cast automatically.');
  console.log('\n  Keep this window open. Close it (or press Ctrl+C) to stop the server.\n');
  // pick up anything left half-done
  for (const m of db.movies) { if (!m.probed || (transcodeOn && NEEDS_COPY.has(m.ext) && !m.browserCopy && !m.copyFailed)) enqueue(m); if (!m.matched && !m.unmatched) queueMatch(m); }
  if (db.settings.folders.length) setTimeout(() => scanFolders().catch(console.error), 2000).unref();
  scheduleScan();
});
