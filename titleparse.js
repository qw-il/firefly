// Turns a movie's file (or folder) name into a title and year, the way a movie library needs it:
//   "The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv"  -> { title: "The Matrix", year: 1999 }
//   "Blade Runner 2049 (2017) [2160p].mkv"         -> { title: "Blade Runner 2049", year: 2017 }
//   "1917.mkv"                                     -> { title: "1917", year: null }
// When the file name says little ("movie.mkv", "abc-xyz.mkv") but its folder is "Heat (1995)",
// fromPath() uses the folder instead.

const path = require('path');

// Release clutter: everything from the first of these on is not part of the title
const JUNK = new RegExp('^(?:' + [
  '480p', '576p', '720p', '1080p', '1080i', '2160p', '4320p', '4k', 'uhd', '8k', 'hd', 'fhd', 'sd',
  'bluray', 'blu-ray', 'bdrip', 'brrip', 'bdremux', 'remux', 'web', 'webrip', 'web-dl', 'webdl', 'hdrip', 'hdtv', 'dvdrip',
  'dvdscr', 'dvd', 'dvd5', 'dvd9', 'hdcam', 'cam', 'ts', 'telesync', 'screener', 'r5', 'vhsrip',
  'x264', 'x265', 'h264', 'h265', 'h 264', 'h 265', 'hevc', 'avc', 'xvid', 'divx', 'av1', 'vp9', '10bit', '8bit', 'hdr', 'hdr10', 'hdr10plus', 'dv', 'dovi', 'sdr',
  'aac', 'aac2', 'ac3', 'eac3', 'dts', 'dts-hd', 'dtshd', 'truehd', 'atmos', 'flac', 'mp3', 'ddp', 'ddp5', 'dd5', '5 1', '7 1', '2 0',
  'proper', 'repack', 'rerip', 'internal', 'limited', 'extended', 'unrated', 'uncut', 'remastered', 'imax', 'criterion',
  'directors cut', "director's cut", 'theatrical', 'multi', 'dual', 'dubbed', 'subbed', 'nf', 'amzn', 'dsnp', 'hmax', 'atvp', 'hulu', 'yts', 'yify', 'rarbg',
].map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[ .]')).join('|') + ')$', 'i');

const GENERIC = /^(?:movie|film|video|main|feature|title\s*\d*|vts[\s_-]?\d+[\s_-]?\d+|[a-z]{2,6}-[a-z0-9]{2,10})$/i;
const thisYear = () => new Date().getFullYear();
const plausibleYear = (y) => y >= 1888 && y <= thisYear() + 2;

function tidy(s) {
  return s.replace(/\s+/g, ' ').replace(/^[\s\-–:,]+|[\s\-–:,]+$/g, '').trim();
}

function parseName(raw) {
  let s = String(raw || '');
  s = s.replace(/\[[^\]]*\]/g, (m) => (/^\[(?:19|20)\d{2}\]$/.test(m) ? m : ' ')); // [GROUP] [1080p], keep [1999]
  s = s.replace(/\{[^}]*\}/g, ' '); // {tmdb-603} {edition-...}
  // dots and underscores as spaces, unless the name is already spaced (keeps "Mr. Smith", "S.W.A.T.")
  if (!/\s/.test(s.trim()) || /[._].*[._].*[._]/.test(s)) s = s.replace(/[._]+/g, ' ');
  s = s.replace(/\s+-\s*[A-Za-z0-9]+$/, (m) => (JUNK.test(m.replace(/^\s*-\s*/, '')) ? ' ' : m)); // trailing "-GROUP" after junk handled below
  const words = s.split(/\s+/).filter(Boolean);

  // The year: the last plausible year that isn't the first word
  let yearAt = -1;
  for (let i = words.length - 1; i > 0; i--) {
    const m = /^[([]?((?:18|19|20)\d{2})[)\]]?$/.exec(words[i]);
    if (m && plausibleYear(+m[1])) { yearAt = i; break; }
  }
  let titleWords;
  let year = null;
  if (yearAt > 0) {
    year = +/(\d{4})/.exec(words[yearAt])[1];
    titleWords = words.slice(0, yearAt);
  } else {
    titleWords = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i].replace(/^[([]+|[)\]]+$/g, '');
      const two = i + 1 < words.length ? w + ' ' + words[i + 1] : '';
      if (i > 0 && (JUNK.test(w) || JUNK.test(w.replace(/-[A-Za-z0-9]+$/, '')) || (two && JUNK.test(two)))) break;
      titleWords.push(words[i]);
    }
  }
  let title = tidy(titleWords.join(' ').replace(/[([]\s*$/, ''));
  title = title.replace(/\s*\(\s*\)$/, '');
  return { title, year };
}

// A whole path: the file name, or its folder when the file name is generic or has no year and the folder has one
function fromPath(file) {
  const base = path.basename(file, path.extname(file));
  const own = parseName(base);
  const folder = path.basename(path.dirname(file));
  if (!folder || folder === '.' || folder === path.sep) return own;
  const dir = parseName(folder);
  if (!own.title || GENERIC.test(base.trim())) return dir.title ? dir : own;
  if (!own.year && dir.year && dir.title && sameish(own.title, dir.title)) return { title: dir.title, year: dir.year };
  return own;
}
function sameish(a, b) {
  const n = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  return n(a) === n(b) || n(a).startsWith(n(b)) || n(b).startsWith(n(a));
}

// For sorting: "The Matrix" sorts under M
function sortKey(title) {
  return String(title || '').toLowerCase().replace(/^(?:the|a|an)\s+/, '').replace(/[^a-z0-9 ]+/g, '').trim();
}

module.exports = { parseName, fromPath, sortKey };
