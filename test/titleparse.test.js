const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseName, fromPath, sortKey } = require('../titleparse');

const cases = [
  ['The.Matrix.1999.1080p.BluRay.x264-GROUP', 'The Matrix', 1999],
  ['Blade Runner 2049 (2017) [2160p]', 'Blade Runner 2049', 2017],
  ['Blade.Runner.2049.2160p.UHD.BluRay', 'Blade Runner 2049', null],
  ['1917', '1917', null],
  ['1917 (2019)', '1917', 2019],
  ['2001 A Space Odyssey 1968', '2001 A Space Odyssey', 1968],
  ['Spirited_Away_2001_720p', 'Spirited Away', 2001],
  ['[YTS] Heat (1995) [1080p]', 'Heat', 1995],
  ['Amelie.WEBRip.x265', 'Amelie', null],
  ['Mad Max Fury Road', 'Mad Max Fury Road', null],
  ['Inception.2010.Extended.1080p', 'Inception', 2010],
];
for (const [input, title, year] of cases) {
  test(`parses ${input}`, () => {
    assert.deepEqual(parseName(input), { title, year });
  });
}

test('uses the folder when the file name is generic', () => {
  assert.deepEqual(fromPath('/films/Heat (1995)/movie.mkv'), { title: 'Heat', year: 1995 });
  assert.deepEqual(fromPath('/films/Heat (1995)/abc-heat.mkv'), { title: 'Heat', year: 1995 });
});
test('takes the year from the folder when the file agrees on the title', () => {
  assert.deepEqual(fromPath('/films/Heat (1995)/Heat.1080p.mkv'), { title: 'Heat', year: 1995 });
  assert.deepEqual(fromPath('/films/Collection/Alien.1979.mkv'), { title: 'Alien', year: 1979 });
});
test('sorts without leading articles', () => {
  assert.equal(sortKey('The Matrix'), 'matrix');
  assert.equal(sortKey('A Quiet Place'), 'quiet place');
});
