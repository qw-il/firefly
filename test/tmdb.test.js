const { test } = require('node:test');
const assert = require('node:assert/strict');
const tmdb = require('../tmdb');

function fakeFetch(routes) {
  const seen = [];
  global.fetch = async (url, init) => {
    seen.push({ url: String(url), init });
    for (const [re, body] of routes) if (re.test(String(url))) return { ok: true, status: 200, json: async () => body };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return seen;
}

test('searches with a v3 key in the query and skips adult results', async () => {
  const seen = fakeFetch([[/search\/movie/, { results: [
    { id: 949, title: 'Heat', original_title: 'Heat', release_date: '1995-12-15', vote_count: 7000, overview: 'x', poster_path: '/a.jpg' },
    { id: 1, title: 'Heat', adult: true, release_date: '1995-01-01' },
  ] }]]);
  const r = await tmdb.search('abc123', 'Heat', 1995);
  assert.equal(r.length, 1);
  assert.equal(r[0].year, 1995);
  assert.match(seen[0].url, /api_key=abc123/);
  assert.match(seen[0].url, /include_adult=false/);
});

test('uses a v4 token as a bearer header', async () => {
  const seen = fakeFetch([[/search\/movie/, { results: [] }]]);
  await tmdb.search('eyJhbGciOi.token', 'Heat');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer eyJhbGciOi.token');
  assert.doesNotMatch(seen[0].url, /api_key/);
});

test('picks a confident match only', () => {
  const results = [
    { tmdbId: 2, title: 'Heat Wave', year: 2022, votes: 10 },
    { tmdbId: 949, title: 'Heat', year: 1995, votes: 7000 },
  ];
  assert.equal(tmdb.pickMatch(results, 'Heat', 1995).tmdbId, 949);
  assert.equal(tmdb.pickMatch(results, 'Something Else', 1995), null);
});

test('reads details: credits, certification, trailer, collection', async () => {
  fakeFetch([[/movie\/603/, {
    id: 603, imdb_id: 'tt0133093', title: 'The Matrix', original_title: 'The Matrix', release_date: '1999-03-31', runtime: 136, vote_average: 8.217,
    genres: [{ name: 'Action' }, { name: 'Science Fiction' }], belongs_to_collection: { id: 2344, name: 'The Matrix Collection' },
    credits: { cast: [{ id: 6384, name: 'Keanu Reeves', character: 'Neo', profile_path: '/k.jpg' }], crew: [{ id: 9339, name: 'Lilly Wachowski', job: 'Director' }, { id: 9340, name: 'Lana Wachowski', job: 'Director' }] },
    release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'R' }] }] },
    videos: { results: [{ site: 'YouTube', key: 'vKQi3bBA1y8', type: 'Trailer', official: true }] },
  }]]);
  const d = await tmdb.details('k', 603);
  assert.equal(d.title, 'The Matrix');
  assert.equal(d.rating, 8.2);
  assert.equal(d.certification, 'R');
  assert.equal(d.trailer, 'vKQi3bBA1y8');
  assert.equal(d.collection.name, 'The Matrix Collection');
  assert.deepEqual(d.directors.map((p) => p.name), ['Lilly Wachowski', 'Lana Wachowski']);
  assert.equal(d.cast[0].character, 'Neo');
});

test('refuses adult titles', async () => {
  fakeFetch([[/movie\/5/, { id: 5, adult: true, title: 'x' }]]);
  await assert.rejects(tmdb.details('k', 5), /movies only/);
});
