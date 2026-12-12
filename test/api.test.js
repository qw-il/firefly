const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const root = path.join(__dirname, '..');
let proc, base, dataDir, libDir, admin, viewer;

function req(method, urlPath, { body, headers, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const h = { ...(headers || {}) };
    if (cookie) h.Cookie = cookie;
    if (payload && !Buffer.isBuffer(body) && typeof body !== 'string') h['Content-Type'] = 'application/json';
    if (payload) h['Content-Length'] = payload.length;
    const r = http.request(new URL(urlPath, base), { method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(raw.toString('utf8')); } catch (_) {}
        const sc = [].concat(res.headers['set-cookie'] || []);
        resolve({ status: res.statusCode, json, raw, headers: res.headers, cookie: sc.map((c) => c.split(';')[0]).join('; ') });
      });
    });
    r.on('error', reject);
    r.end(payload || undefined);
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('firefly api', { concurrency: 1 }, () => {
  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-'));
    libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-lib-'));
    proc = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, DATA_DIR: dataDir, PORT: '0', FFMPEG: '0' } });
    let log = '';
    base = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('server did not start\n' + log)), 10000);
      proc.stdout.on('data', (b) => { log += b; const m = log.match(/LISTENING (\d+)/); if (m) { clearTimeout(t); resolve('http://127.0.0.1:' + m[1]); } });
      proc.stderr.on('data', (b) => { log += b; });
      proc.on('exit', (c) => reject(new Error('exited ' + c + '\n' + log)));
    });
  });
  after(async () => {
    proc.kill('SIGTERM');
    await new Promise((r) => { proc.once('exit', r); setTimeout(r, 1500); });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(libDir, { recursive: true, force: true });
  });

  it('needs the setup code for the first account, which becomes admin', async () => {
    const info = await req('GET', '/api/auth-info');
    assert.equal(info.json.needsSetup, true);
    const bad = await req('POST', '/api/signup', { body: { username: 'boss', password: 'secret1', setupCode: 'NOPE-NOPE' } });
    assert.equal(bad.status, 403);
    const code = JSON.parse(fs.readFileSync(path.join(dataDir, 'setup.json'), 'utf8')).token;
    const ok = await req('POST', '/api/signup', { body: { username: 'boss', password: 'secret1', setupCode: code.slice(0, 4) + '-' + code.slice(4) } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.user.isAdmin, true);
    admin = ok.cookie;
    const closed = await req('POST', '/api/signup', { body: { username: 'other', password: 'secret1' } });
    assert.equal(closed.status, 403);
  });

  it('keeps pages and data behind a login', async () => {
    assert.equal((await req('GET', '/')).status, 302);
    assert.equal((await req('GET', '/api/movies')).status, 401);
    assert.equal((await req('GET', '/', { cookie: admin })).status, 200);
  });

  it('admins add viewers, who cannot reach admin', async () => {
    const r = await req('POST', '/api/admin/users', { cookie: admin, body: { username: 'viewer', password: 'secret2' } });
    assert.equal(r.status, 200);
    const login = await req('POST', '/api/login', { body: { username: 'viewer', password: 'secret2' } });
    assert.equal(login.status, 200);
    viewer = login.cookie;
    assert.equal((await req('GET', '/api/admin', { cookie: viewer })).status, 403);
    assert.equal((await req('POST', '/api/login', { body: { username: 'viewer', password: 'wrong' } })).status, 401);
  });

  it('refuses changes from other sites', async () => {
    const r = await req('PUT', '/api/movies/x/list', { cookie: admin, body: { on: true }, headers: { Origin: 'http://evil.example' } });
    assert.equal(r.status, 403);
  });

  let movie;
  it('uploads a movie in pieces and names it from the file', async () => {
    const data = Buffer.alloc(300000, 7);
    const start = await req('POST', '/api/uploads', { cookie: admin, body: { filename: 'The.Matrix.1999.1080p.BluRay.x264-GRP.mp4', size: data.length } });
    assert.equal(start.status, 200);
    const id = start.json.id;
    const a = await req('PUT', '/api/uploads/' + id, { cookie: admin, body: data.subarray(0, 100000), headers: { 'Upload-Offset': '0' } });
    assert.equal(a.json.received, 100000);
    const wrong = await req('PUT', '/api/uploads/' + id, { cookie: admin, body: data.subarray(0, 10), headers: { 'Upload-Offset': '0' } });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.json.received, 100000);
    const b = await req('PUT', '/api/uploads/' + id, { cookie: admin, body: data.subarray(100000), headers: { 'Upload-Offset': '100000' } });
    assert.equal(b.status, 200);
    movie = b.json.movie;
    assert.equal(movie.title, 'The Matrix');
    assert.equal(movie.year, 1999);
  });

  it('streams with byte ranges for seeking', async () => {
    const r = await req('GET', `/media/${movie.id}/video`, { cookie: viewer, headers: { Range: 'bytes=10-19' } });
    assert.equal(r.status, 206);
    assert.equal(r.raw.length, 10);
    assert.equal(r.headers['content-range'], 'bytes 10-19/300000');
    assert.equal((await req('GET', `/media/${movie.id}/video`)).status, 401);
  });

  it('lets only the uploader or an admin edit', async () => {
    assert.equal((await req('PATCH', '/api/movies/' + movie.id, { cookie: viewer, body: { title: 'Hacked' } })).status, 403);
    const r = await req('PATCH', '/api/movies/' + movie.id, { cookie: admin, body: { title: 'The Matrix', genres: 'Action, Science Fiction, action', cast: 'Keanu Reeves, Carrie-Anne Moss', directors: ['Lana Wachowski', 'Lilly Wachowski'], overview: 'A hacker learns the truth.' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.movie.genres, ['Action', 'Science Fiction']);
    assert.equal(r.json.movie.cast.length, 2);
    assert.equal((await req('PATCH', '/api/movies/' + movie.id, { cookie: admin, body: { year: 'soon' } })).status, 400);
  });

  it('adds subtitles and serves them as WebVTT', async () => {
    const srt = '1\n00:00:01,000 --> 00:00:02,500\nWake up, Neo.\n';
    const r = await req('POST', `/api/movies/${movie.id}/subtitles?filename=matrix.en.srt`, { cookie: admin, body: srt });
    assert.equal(r.status, 200);
    const sub = r.json.movie.subtitles[0];
    assert.equal(sub.label, 'English');
    const vtt = await req('GET', sub.src, { cookie: viewer });
    assert.match(vtt.raw.toString(), /^WEBVTT/);
    assert.match(vtt.raw.toString(), /00:00:01\.000 --> 00:00:02\.500/);
  });

  it('keeps each person’s place, list and watched films', async () => {
    await req('PUT', `/api/movies/${movie.id}/progress`, { cookie: viewer, body: { t: 1200, d: 8160 } });
    await req('PUT', `/api/movies/${movie.id}/list`, { cookie: viewer, body: { on: true } });
    let card = (await req('GET', '/api/movies', { cookie: viewer })).json.movies[0];
    assert.equal(card.progress.t, 1200);
    assert.equal(card.inList, true);
    const theirs = (await req('GET', '/api/movies', { cookie: admin })).json.movies[0];
    assert.equal(theirs.progress, null);
    assert.equal(theirs.inList, false);
    await req('PUT', `/api/movies/${movie.id}/progress`, { cookie: viewer, body: { t: 8100, d: 8160 } }); // into the credits
    card = (await req('GET', '/api/movies', { cookie: viewer })).json.movies[0];
    assert.equal(card.progress, null);
    assert.equal(card.watched, true);
  });

  it('lists people and their films', async () => {
    const people = (await req('GET', '/api/people', { cookie: viewer })).json.people;
    assert.ok(people.some((p) => p.name === 'Keanu Reeves' && p.acted === 1));
    const p = await req('GET', '/api/person?name=keanu%20reeves', { cookie: viewer });
    assert.equal(p.json.acted[0].id, movie.id);
    assert.equal((await req('GET', '/api/person?name=nobody', { cookie: viewer })).status, 404);
  });

  it('finds films in a library folder and leaves the files alone', async () => {
    const dir = path.join(libDir, 'Heat (1995)');
    fs.mkdirSync(dir);
    const file = path.join(dir, 'Heat.1995.1080p.mkv');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 40 * 1024 * 1024); // sparse: big enough to count as a film
    fs.writeFileSync(path.join(dir, 'Heat.1995.1080p.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHi\n');
    fs.writeFileSync(path.join(dir, 'sample.mkv'), 'x');
    const old = new Date(Date.now() - 3600e3);
    fs.utimesSync(file, old, old);
    assert.equal((await req('PATCH', '/api/admin/settings', { cookie: admin, body: { folders: ['relative/path'] } })).status, 400);
    const r = await req('PATCH', '/api/admin/settings', { cookie: admin, body: { folders: [libDir], scanMinutes: 0 } });
    assert.equal(r.status, 200);
    await req('POST', '/api/admin/scan', { cookie: admin });
    let heat;
    for (let i = 0; i < 40 && !heat; i++) {
      await wait(100);
      heat = (await req('GET', '/api/movies', { cookie: admin })).json.movies.find((m) => m.title === 'Heat');
    }
    assert.ok(heat, 'Heat was found');
    assert.equal(heat.year, 1995);
    const full = (await req('GET', '/api/movies/' + heat.id, { cookie: admin })).json.movie;
    assert.equal(full.subtitles.length, 1);
    assert.equal(full.file.fromFolder, true);
    // removing it hides it; the file stays
    assert.equal((await req('DELETE', '/api/movies/' + heat.id, { cookie: admin })).status, 200);
    assert.ok(fs.existsSync(file));
    await req('POST', '/api/admin/scan', { cookie: admin });
    await wait(300);
    assert.ok(!(await req('GET', '/api/movies', { cookie: admin })).json.movies.some((m) => m.title === 'Heat'));
  });

  it('deletes an uploaded movie and everyone’s state for it', async () => {
    assert.equal((await req('DELETE', '/api/movies/' + movie.id, { cookie: viewer })).status, 403);
    assert.equal((await req('DELETE', '/api/movies/' + movie.id, { cookie: admin })).status, 200);
    assert.equal((await req('GET', '/api/movies/' + movie.id, { cookie: admin })).status, 404);
    await wait(100);
    assert.ok(!fs.existsSync(path.join(dataDir, 'movies', movie.id)));
  });

  it('asks for a TMDB key before searching', async () => {
    const r = await req('GET', '/api/tmdb/search?q=heat', { cookie: admin });
    assert.equal(r.status, 400);
  });
});
