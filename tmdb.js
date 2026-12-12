// The Movie Database (themoviedb.org): posters, backdrops, plot, genres, cast and crew for films.
// An admin pastes either a v3 API key or a v4 "API Read Access Token" in Admin; both work.
// Only themoviedb.org's own hosts are ever contacted.

const API = 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p/';

function authed(key, url) {
  const k = String(key || '').trim();
  if (!k) throw Object.assign(new Error('Add a TMDB key in Admin first'), { status: 400 });
  const headers = { Accept: 'application/json', 'User-Agent': 'Firefly media hub' };
  if (k.startsWith('eyJ')) headers.Authorization = 'Bearer ' + k; // v4 read access token (a JWT)
  else url.searchParams.set('api_key', k);
  return headers;
}

async function get(key, pathname, params = {}) {
  const url = new URL(API + pathname);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, String(v));
  const headers = authed(key, url);
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (res.status === 401) throw Object.assign(new Error('TMDB refused the key. Check it in Admin.'), { status: 400 });
  if (res.status === 404) throw Object.assign(new Error('Not found on TMDB'), { status: 404 });
  if (!res.ok) throw Object.assign(new Error(`TMDB answered ${res.status}`), { status: 502 });
  return res.json();
}

async function image(file, size) {
  if (!file || !/^\/[\w.-]+$/.test(file)) return null;
  const res = await fetch(IMG + size + file, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length > 100 ? buf : null;
}

const yearOf = (d) => (/^\d{4}/.test(d || '') ? +d.slice(0, 4) : null);

function resultJson(r) {
  return {
    tmdbId: r.id, title: r.title, originalTitle: r.original_title, year: yearOf(r.release_date),
    overview: r.overview || '', posterUrl: r.poster_path ? IMG + 'w185' + r.poster_path : '', rating: r.vote_average || 0,
    votes: r.vote_count || 0, popularity: r.popularity || 0,
  };
}

async function search(key, query, year) {
  const q = String(query || '').trim();
  if (!q) return [];
  let data = await get(key, '/search/movie', { query: q, year: year || '', include_adult: 'false' });
  // a wrong year in the file name shouldn't hide the film
  if (year && !(data.results || []).length) data = await get(key, '/search/movie', { query: q, include_adult: 'false' });
  return (data.results || []).filter((r) => !r.adult).slice(0, 12).map(resultJson);
}

const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');

// The best search result for a title and year, or null if nothing is a confident match
function pickMatch(results, title, year) {
  const want = norm(title);
  const scored = results.map((r) => {
    let score = 0;
    if (norm(r.title) === want || norm(r.originalTitle) === want) score += 3;
    else if (norm(r.title).startsWith(want) || want.startsWith(norm(r.title))) score += 1;
    if (year && r.year === year) score += 2;
    else if (year && r.year && Math.abs(r.year - year) === 1) score += 1;
    score += Math.min(1, Math.log10((r.votes || 0) + 1) / 4);
    return { r, score };
  }).sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best) return null;
  if (best.score >= 4 || (best.score >= 3 && !year)) return best.r;
  return null;
}

async function details(key, tmdbId) {
  const d = await get(key, `/movie/${encodeURIComponent(tmdbId)}`, { append_to_response: 'credits,release_dates,videos' });
  if (d.adult) throw Object.assign(new Error('Firefly is for movies only'), { status: 400 });
  const crew = (d.credits && d.credits.crew) || [];
  const cast = ((d.credits && d.credits.cast) || []).slice(0, 20);
  let certification = '';
  for (const r of (d.release_dates && d.release_dates.results) || []) {
    if (r.iso_3166_1 !== 'US') continue;
    const c = (r.release_dates || []).map((x) => x.certification).find(Boolean);
    if (c) certification = c;
  }
  const trailer = ((d.videos && d.videos.results) || [])
    .filter((v) => v.site === 'YouTube' && /^[\w-]{6,20}$/.test(v.key))
    .sort((a, b) => (b.type === 'Trailer') - (a.type === 'Trailer') || (b.official === true) - (a.official === true))[0];
  return {
    tmdbId: d.id,
    imdbId: d.imdb_id || '',
    title: d.title,
    originalTitle: d.original_title !== d.title ? d.original_title : '',
    year: yearOf(d.release_date),
    releaseDate: d.release_date || '',
    tagline: d.tagline || '',
    overview: d.overview || '',
    genres: (d.genres || []).map((g) => g.name),
    runtime: d.runtime || 0,
    rating: Math.round((d.vote_average || 0) * 10) / 10,
    certification,
    language: d.original_language || '',
    countries: (d.production_countries || []).map((c) => c.name).slice(0, 4),
    studios: (d.production_companies || []).map((c) => c.name).slice(0, 4),
    collection: d.belongs_to_collection ? { id: d.belongs_to_collection.id, name: d.belongs_to_collection.name } : null,
    trailer: trailer ? trailer.key : '',
    posterPath: d.poster_path || '',
    backdropPath: d.backdrop_path || '',
    directors: crew.filter((c) => c.job === 'Director').map((c) => ({ name: c.name, tmdbId: c.id, profilePath: c.profile_path || '' })),
    writers: [...new Map(crew.filter((c) => c.department === 'Writing').map((c) => [c.id, c])).values()].slice(0, 4).map((c) => ({ name: c.name, tmdbId: c.id })),
    cast: cast.map((c) => ({ name: c.name, character: c.character || '', tmdbId: c.id, profilePath: c.profile_path || '' })),
  };
}

async function person(key, tmdbId) {
  const p = await get(key, `/person/${encodeURIComponent(tmdbId)}`);
  return {
    bio: (p.biography || '').slice(0, 4000), birthday: p.birthday || '', deathday: p.deathday || '',
    placeOfBirth: p.place_of_birth || '', knownFor: p.known_for_department || '', profilePath: p.profile_path || '',
    imdbId: p.imdb_id || '',
  };
}

module.exports = { search, details, person, image, pickMatch, norm };
