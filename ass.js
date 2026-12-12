// Converts Advanced SubStation Alpha (.ass) and SubStation Alpha (.ssa) subtitles to WebVTT.
//
// Browsers can't render ASS, so we keep what WebVTT can express:
//   - timing, line breaks
//   - italic / bold / underline (from styles and inline tags)
//   - text colour (from styles and inline \c / \1c tags), via an embedded STYLE block
//   - placement: top / middle / bottom, left / centre / right (\an, \a, style Alignment, \pos)
// Fonts, outlines, karaoke timing, animation (\t, \move, \fad) and vector drawings are dropped.

function parseTime(t) { // h:mm:ss.cc
  const m = /^\s*(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?\s*$/.exec(t || '');
  if (!m) return NaN;
  const frac = m[4] ? parseInt(m[4].padEnd(3, '0'), 10) / 1000 : 0;
  return +m[1] * 3600 + +m[2] * 60 + +m[3] + frac;
}
function fmtTime(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

// ASS colours are &HAABBGGRR or &HBBGGRR& (also plain decimal in old SSA files). Returns "rrggbb" or null.
function parseColor(v) {
  if (v == null) return null;
  let s = String(v).trim().replace(/&/g, '');
  let n;
  if (/^h/i.test(s)) n = parseInt(s.slice(1), 16);
  else if (/^-?\d+$/.test(s)) n = parseInt(s, 10) >>> 0;
  else return null;
  if (!Number.isFinite(n)) return null;
  const r = n & 0xff, g = (n >> 8) & 0xff, b = (n >> 16) & 0xff;
  return [r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// Old SSA alignment (1-3 bottom, 5-7 top, 9-11 middle) -> numpad style used by ASS (\an)
function legacyAlign(a) {
  a = +a;
  if (a >= 9) return a - 5;      // 9,10,11 -> 4,5,6
  if (a >= 5) return a + 2;      // 5,6,7  -> 7,8,9
  return a;                      // 1,2,3
}
const truthy = (v) => v !== undefined && v !== '' && +v !== 0;

function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function assToVtt(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let section = '', legacy = false;
  let styleFormat = null, eventFormat = null;
  let resX = 0, resY = 0;
  const styles = {};
  const events = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      section = sec[1].toLowerCase();
      if (section === 'v4 styles') legacy = true;
      continue;
    }
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const val = line.slice(i + 1).trim();

    if (section === 'script info') {
      if (key === 'playresx') resX = parseFloat(val) || 0;
      if (key === 'playresy') resY = parseFloat(val) || 0;
      if (key === 'scripttype' && /v4\.00$/i.test(val)) legacy = true;
    } else if (section.includes('styles')) {
      if (key === 'format') styleFormat = val.split(',').map((s) => s.trim().toLowerCase());
      else if (key === 'style' && styleFormat) {
        const parts = val.split(',');
        const f = {};
        styleFormat.forEach((name, idx) => { f[name] = (parts[idx] || '').trim(); });
        styles[(f.name || '').toLowerCase()] = {
          bold: truthy(f.bold), italic: truthy(f.italic), underline: truthy(f.underline),
          color: parseColor(f.primarycolour || f.primarycolor),
          align: f.alignment ? (legacy ? legacyAlign(f.alignment) : +f.alignment) : 2,
        };
      }
    } else if (section === 'events') {
      if (key === 'format') eventFormat = val.split(',').map((s) => s.trim().toLowerCase());
      else if (key === 'dialogue') {
        const fmt = eventFormat || ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
        const parts = val.split(',');
        const f = {};
        fmt.forEach((name, idx) => {
          // the last field (Text) may itself contain commas
          f[name] = idx === fmt.length - 1 ? parts.slice(idx).join(',') : (parts[idx] || '').trim();
        });
        events.push(f);
      }
    }
  }

  if (!events.length) throw new Error('No dialogue lines found - is this really an .ass/.ssa file?');
  if (!resX && resY) resX = resY * 4 / 3;
  if (!resY && resX) resY = resX * 3 / 4;
  if (!resX) { resX = 384; resY = 288; } // ASS default

  const colorsUsed = new Set();
  const cues = [];
  const seen = new Set();

  for (const ev of events) {
    const start = parseTime(ev.start), end = parseTime(ev.end);
    if (!(end > start)) continue;
    const base = styles[(ev.style || '').replace(/^\*/, '').toLowerCase()] || styles.default
      || { bold: false, italic: false, underline: false, color: null, align: 2 };

    let raw = ev.text || '';
    // drop animated transforms first: their arguments contain tags that would otherwise be applied
    raw = raw.replace(/\\t\((?:[^()]|\([^()]*\))*\)/g, '');

    let state = { b: base.bold, i: base.italic, u: base.underline, c: base.color };
    let align = base.align, pos = null, drawing = false;
    const runs = []; // {text, b, i, u, c}

    const pushText = (t) => {
      if (drawing || !t) return;
      t = t.replace(/\\N/g, '\n').replace(/\\n/g, ' ').replace(/\\h/g, ' ');
      runs.push({ text: t, ...state });
    };

    let idx = 0;
    while (idx < raw.length) {
      const open = raw.indexOf('{', idx);
      if (open < 0) { pushText(raw.slice(idx)); break; }
      pushText(raw.slice(idx, open));
      const close = raw.indexOf('}', open);
      if (close < 0) { pushText(raw.slice(open)); break; }
      const block = raw.slice(open + 1, close);
      idx = close + 1;
      if (!block.includes('\\')) continue; // a plain {comment}

      const tagRe = /\\(1c|c|an|a|pos|move|i|b|u|r|p|fn|fs|bord|shad|blur|be|k[fo]?|K|[a-z]+)\s*(\([^)]*\)|[^\\]*)/gi;
      let m;
      while ((m = tagRe.exec(block))) {
        const tag = m[1].toLowerCase(), arg = m[2].trim();
        if (tag === 'i') state.i = arg === '' ? !base.italic : truthy(arg);
        else if (tag === 'b') state.b = arg === '' ? !base.bold : truthy(arg); // \b1 or weight like \b700
        else if (tag === 'u') state.u = arg === '' ? !base.underline : truthy(arg);
        else if (tag === 'c' || tag === '1c') state.c = arg ? parseColor(arg) : base.color;
        else if (tag === 'an') { const n = parseInt(arg, 10); if (n >= 1 && n <= 9) align = n; }
        else if (tag === 'a') { const n = parseInt(arg, 10); if (n) align = legacyAlign(n); }
        else if (tag === 'pos' || tag === 'move') {
          const nums = arg.replace(/[()]/g, '').split(',').map(parseFloat);
          if (nums.length >= 2 && nums.every(Number.isFinite)) pos = { x: nums[0], y: nums[1] };
        } else if (tag === 'p') drawing = parseInt(arg, 10) > 0;
        else if (tag === 'r') {
          const s = arg && styles[arg.toLowerCase()];
          const st = s || base;
          state = { b: st.bold, i: st.italic, u: st.underline, c: st.color };
        }
        // everything else (fonts, borders, karaoke, fades, clips...) is ignored
      }
    }

    // build cue text: each run fully closes its own tags, so the markup is always valid
    let body = '';
    for (const r of runs) {
      let t = esc(r.text);
      if (!t) continue;
      if (r.u) t = `<u>${t}</u>`;
      if (r.i) t = `<i>${t}</i>`;
      if (r.b) t = `<b>${t}</b>`;
      if (r.c && r.c !== 'ffffff') { colorsUsed.add(r.c); t = `<c.c${r.c}>${t}</c>`; }
      body += t;
    }
    body = body
      .split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n')
      .replace(/^\n+|\n+$/g, '')
      .replace(/\n{2,}/g, '\n'); // blank lines would end the cue
    if (!body.replace(/<[^>]+>/g, '').trim()) continue;

    // placement. Chrome ignores anchor suffixes like "line:80%,end", and a percentage `line` sets the cue's
    // TOP edge, so bottom/middle-anchored lines are nudged up by roughly their height.
    const col = (align - 1) % 3;           // 0 left, 1 centre, 2 right
    const row = Math.floor((align - 1) / 3); // 0 bottom, 1 middle, 2 top
    const lineCount = body.split('\n').length;
    const lift = [8 * lineCount, 4 * lineCount, 0][row];
    const pct = (n) => `${Math.min(95, Math.max(0, n)).toFixed(1).replace(/\.0$/, '')}%`;
    const settings = [];
    if (pos) {
      settings.push(`line:${pct((pos.y / resY) * 100 - lift)}`);
      settings.push(`position:${pct((pos.x / resX) * 100)}`);
      settings.push(`align:${['left', 'center', 'right'][col]}`);
    } else {
      if (row === 2) settings.push('line:5%');
      else if (row === 1) settings.push(`line:${pct(50 - lift)}`);
      if (col === 0) settings.push('align:left', 'position:5%');
      else if (col === 2) settings.push('align:right', 'position:95%');
    }

    const key = `${start}|${end}|${settings.join(' ')}|${body}`;
    if (seen.has(key)) continue; // layered duplicates used for glow/outline effects
    seen.add(key);
    cues.push({ start, end, settings: settings.join(' '), body });
  }

  if (!cues.length) throw new Error('No readable dialogue found in this subtitle file');
  cues.sort((a, b) => a.start - b.start || a.end - b.end);

  let out = 'WEBVTT\n\n';
  if (colorsUsed.size) {
    out += 'STYLE\n' + [...colorsUsed].map((c) => `::cue(.c${c}) { color: #${c}; }`).join('\n') + '\n\n';
  }
  cues.forEach((c, n) => {
    out += `${n + 1}\n${fmtTime(c.start)} --> ${fmtTime(c.end)}${c.settings ? ' ' + c.settings : ''}\n${c.body}\n\n`;
  });
  return { vtt: out, colors: [...colorsUsed] };
}

module.exports = { assToVtt };
