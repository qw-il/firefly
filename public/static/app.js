// Shared by every Firefly page: talking to the server, the top bar, movie cards, uploads and little helpers.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'style') e.style.cssText = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
}

async function api(method, url, body, opts = {}) {
  const init = { method, headers: {} };
  if (body instanceof Blob || body instanceof ArrayBuffer) init.body = body;
  else if (body !== undefined) { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
  const res = await fetch(url, init);
  if (res.status === 401 && !opts.allow401) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); throw new Error('Not logged in'); }
  let data = {};
  try { data = await res.json(); } catch (_) {}
  if (!res.ok) throw Object.assign(new Error(data.error || `Something went wrong (${res.status})`), { status: res.status, data });
  return data;
}

function toast(msg, ms = 2600) {
  let t = $('.toast');
  if (!t) { t = el('div', { class: 'toast', role: 'status' }); document.body.append(t); }
  t.textContent = msg;
  t.classList.add('in');
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove('in'), ms);
}

const fmtRuntime = (min) => (!min ? '' : min >= 60 ? `${Math.floor(min / 60)}h ${min % 60 ? (min % 60) + 'm' : ''}`.trim() : `${min}m`);
const runtimeOf = (m) => fmtRuntime(m.runtime || Math.round((m.duration || 0) / 60));
function fmtTime(s) {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), mm = Math.floor(s / 60) % 60, ss = s % 60;
  return (h ? h + ':' + String(mm).padStart(2, '0') : mm) + ':' + String(ss).padStart(2, '0');
}
function fmtBytes(b) {
  if (!b) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return b.toFixed(i > 2 ? 2 : 0) + ' ' + u[i];
}
const quality = (h) => (h >= 2000 ? '4K' : h >= 1000 ? 'HD' : h >= 700 ? '720p' : h ? 'SD' : '');
const initials = (name) => String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
const hue = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
const personUrl = (name) => '/person?name=' + encodeURIComponent(name);

function posterBox(m, { wide = false } = {}) {
  const src = wide ? (m.backdrop || m.poster) : m.poster;
  const box = el('div', { class: 'poster' });
  if (src) {
    const img = el('img', { src, alt: '', loading: 'lazy', decoding: 'async' });
    img.onerror = () => img.replaceWith(el('div', { class: 'ph', text: m.title }));
    box.append(img);
  } else box.append(el('div', { class: 'ph', text: m.title }));
  return box;
}

function movieCard(m, { wide = false, sub } = {}) {
  const box = posterBox(m, { wide });
  if (m.watched) box.append(el('span', { class: 'watched-tick', title: 'Watched', text: '✓' }));
  if (m.rating && !wide) box.append(el('span', { class: 'badge star', text: '★ ' + m.rating.toFixed(1) }));
  if (wide && m.progress) box.append(el('span', { class: 'badge', text: fmtTime(Math.max(0, m.progress.d - m.progress.t)) + ' left' }));
  if (m.progress && m.progress.d) box.append(el('div', { class: 'bar' }, el('i', { style: `width:${Math.min(100, (m.progress.t / m.progress.d) * 100)}%` })));
  return el('a', { class: 'card' + (wide ? ' wide' : ''), href: '/movie/' + m.id, title: m.title + (m.year ? ` (${m.year})` : '') },
    box,
    el('div', { class: 't', text: m.title }),
    el('div', { class: 's', text: sub != null ? sub : [m.year, runtimeOf(m)].filter(Boolean).join(' · ') }));
}

function personCard(p, sub) {
  return el('a', { class: 'person-card', href: personUrl(p.name) },
    el('div', { class: 'face' }, p.photo ? el('img', { src: p.photo, alt: '', loading: 'lazy' }) : initials(p.name)),
    el('div', { class: 'n', text: p.name }),
    sub ? el('div', { class: 'c', text: sub }) : null);
}

// ---------- the top bar ----------
let ME = null;
async function topbar(active, { search = true } = {}) {
  const me = await api('GET', '/api/me');
  ME = me;
  const q = new URLSearchParams(location.search).get('q') || '';
  const input = search ? el('input', { class: 'search', type: 'search', placeholder: 'Search movies, people, genres', value: q, 'aria-label': 'Search' }) : null;
  if (input) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && location.pathname !== '/') location.href = '/?q=' + encodeURIComponent(input.value.trim());
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { e.preventDefault(); input.focus(); }
    });
  }
  const menu = el('div', { class: 'menu', hidden: true },
    el('div', { class: 'who', text: 'Signed in as ' + me.user.username }),
    me.user.isAdmin ? el('a', { href: '/admin', text: 'Admin' }) : null,
    el('button', { text: 'Change password', onclick: changePassword }),
    el('button', { text: 'Sign out', onclick: async () => { await api('POST', '/api/logout'); location.href = '/login'; } }));
  const av = el('button', { class: 'avatar', style: `--hue:${hue(me.user.username)}`, 'aria-label': 'Account', text: initials(me.user.username),
    onclick: (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; } });
  document.addEventListener('click', () => { menu.hidden = true; });
  const links = [['/', 'Home', 'home'], ['/?view=list', 'My List', 'list'], ['/people', 'People', 'people']];
  const bar = el('header', { class: 'topbar' },
    el('a', { class: 'brand', href: '/' }, el('img', { src: '/static/logo.svg', alt: '' }), 'Firefly'),
    el('nav', { class: 'nav' }, links.map(([href, label, key]) => el('a', { href, class: key === active ? 'on' : null, text: label }))),
    el('div', { class: 'spacer' }),
    input,
    el('div', { class: 'user-menu' }, av, menu));
  document.body.prepend(bar);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  return { me, search: input };
}

function changePassword() {
  const d = el('dialog', {},
    el('h2', { text: 'Change password' }),
    el('form', { method: 'dialog' },
      el('label', { text: 'Current password' }), el('input', { type: 'password', name: 'current', autocomplete: 'current-password', required: true }),
      el('label', { text: 'New password' }), el('input', { type: 'password', name: 'password', autocomplete: 'new-password', minlength: 6, required: true }),
      el('div', { class: 'error' }),
      el('div', { class: 'foot' }, el('button', { type: 'button', text: 'Cancel', onclick: () => d.close() }), el('button', { class: 'primary', text: 'Change' }))));
  $('form', d).addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/me/password', { current: e.target.current.value, password: e.target.password.value });
      d.close(); toast('Password changed');
    } catch (err) { $('.error', d).textContent = err.message; }
  });
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
}

// ---------- uploads: in pieces, so a dropped connection picks up where it stopped ----------
const CHUNK = 16 * 1024 * 1024;
async function uploadFile(file, onProgress, signal) {
  let up = await api('POST', '/api/uploads', { filename: file.name, size: file.size });
  let received = up.received;
  let tries = 0;
  while (true) {
    if (signal && signal.aborted) throw new Error('Cancelled');
    const end = Math.min(file.size, received + CHUNK);
    try {
      const res = await fetch('/api/uploads/' + up.id, { method: 'PUT', headers: { 'Upload-Offset': String(received) }, body: file.slice(received, end), signal });
      const data = await res.json().catch(() => ({}));
      if (data.movie) { onProgress(1); return data.movie; }
      if (res.status === 409 && Number.isFinite(data.received)) { received = data.received; continue; }
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      received = data.received;
      tries = 0;
      onProgress(received / file.size);
    } catch (e) {
      if (signal && signal.aborted) throw new Error('Cancelled');
      if (++tries > 8) throw e;
      await new Promise((r) => setTimeout(r, Math.min(15000, 1000 * 2 ** tries)));
      try { received = (await api('GET', '/api/uploads/' + up.id)).received; } catch (_) { up = await api('POST', '/api/uploads', { filename: file.name, size: file.size }); received = up.received; }
    }
  }
}

function openUploader(onDone) {
  const list = el('div', { class: 'up-list' });
  const pick = el('input', { type: 'file', accept: 'video/*,.mkv,.avi,.m2ts,.ts', multiple: true, hidden: true });
  const drop = el('div', { class: 'drop', tabindex: 0, role: 'button' },
    el('div', { style: 'font-size:34px' }, '🎬'),
    el('div', {}, el('b', { text: 'Drop movie files here' }), ' or click to choose'),
    el('div', { class: 'small', text: 'MP4, MKV, WebM, MOV, AVI. Titles, posters and cast are filled in from the file name.' }));
  const d = el('dialog', {}, el('h2', { text: 'Add movies' }),
    el('p', { class: 'muted small', text: 'Got a folder of films on the server PC already? An admin can add it under Admin → Library folders instead, no upload needed.' }),
    drop, pick, list,
    el('div', { class: 'foot' }, el('button', { text: 'Close', onclick: () => { if (!active || confirm('Stop the uploads that are still going? You can start them again later and they carry on where they stopped.')) d.close(); } })));
  let active = 0, queue = [], added = 0;
  const ctrl = new AbortController();
  const next = () => {
    while (active < 2 && queue.length) {
      const { file, row } = queue.shift();
      active++;
      const bar = $('i', row);
      const label = $('.st', row);
      uploadFile(file, (f) => { bar.style.width = (f * 100).toFixed(1) + '%'; label.textContent = Math.round(f * 100) + '%'; }, ctrl.signal)
        .then((m) => { label.textContent = 'Added as “' + m.title + '”'; added++; })
        .catch((e) => { label.textContent = e.message; label.style.color = 'var(--danger)'; })
        .finally(() => { active--; next(); });
    }
  };
  const add = (files) => {
    for (const file of files) {
      const row = el('div', { class: 'up-item' }, el('div', {}, el('b', { text: file.name }), ' ', el('span', { class: 'muted', text: fmtBytes(file.size) }), ' — ', el('span', { class: 'st', text: 'waiting' })),
        el('div', { class: 'meter' }, el('i')));
      list.append(row);
      queue.push({ file, row });
    }
    next();
  };
  drop.onclick = () => pick.click();
  drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') pick.click(); };
  pick.onchange = () => add(pick.files);
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); add(e.dataTransfer.files); };
  d.addEventListener('cancel', (e) => { if (active) e.preventDefault(); });
  d.addEventListener('close', () => { if (active || queue.length) ctrl.abort(); d.remove(); if (added && onDone) onDone(); });
  document.body.append(d);
  d.showModal();
  return { add };
}
