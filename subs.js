// Subtitle text decoding and SRT/VTT → WebVTT. ASS/SSA lives in ass.js.
const { assToVtt } = require('./ass');

function stripBom(s) {
  return s.replace(/^\uFEFF/, '');
}

// Old Windows SRTs are usually Windows-1252, not ISO-8859-1 (they differ on bytes 0x80–0x9F).
function decodeWindows1252(buf) {
  try { return new TextDecoder('windows-1252').decode(buf); }
  catch (_) { return buf.toString('latin1'); }
}

// Browsers only understand WebVTT. Callers pass the raw uploaded bytes.
function decodeText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return stripBom(buf.subarray(2).toString('utf16le'));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const b = Buffer.from(buf.subarray(2));
    b.swap16();
    return stripBom(b.toString('utf16le'));
  }
  let body = buf;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) body = buf.subarray(3);
  const utf8 = body.toString('utf8');
  // Node inserts U+FFFD where the bytes are not valid UTF-8. A normal space is not that signal:
  // almost every subtitle contains one, and re-decoding those as Latin-1 corrupts UTF-8.
  if (utf8.includes('\uFFFD')) return decodeWindows1252(body);
  return utf8;
}

function srtToVtt(text) {
  const body = text
    .replace(/\r\n?/g, '\n')
    .replace(/^\s+/, '')
    .replace(/(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/g, (_, h, m, s, ms) => `${h.padStart(2, '0')}:${m}:${s}.${ms.padEnd(3, '0')}`)
    .replace(/\{\\an?\d+\}/g, '');
  return 'WEBVTT\n\n' + body.trim() + '\n';
}

function toVtt(buf, ext) { // -> { vtt, colors }
  const text = decodeText(buf);
  if (ext === '.ass' || ext === '.ssa') return assToVtt(text);
  if (ext === '.vtt') {
    const t = text.replace(/\r\n?/g, '\n');
    return { vtt: t.startsWith('WEBVTT') ? t : 'WEBVTT\n\n' + t, colors: [] };
  }
  const vtt = srtToVtt(text);
  if (!/-->/.test(vtt)) throw new Error('No subtitle timings found - is this really an .srt file?');
  return { vtt, colors: [] };
}

module.exports = { decodeText, srtToVtt, toVtt };
