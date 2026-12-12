const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decodeText, toVtt } = require('../subs');
const { assToVtt } = require('../ass');

test('UTF-8 subtitles with spaces stay UTF-8', () => {
  const buf = Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nこんにちは world\nCafé déjà\n');
  const text = decodeText(buf);
  assert.match(text, /こんにちは world/);
  assert.match(text, /Café déjà/);
  const { vtt } = toVtt(buf, '.srt');
  assert.match(vtt, /こんにちは world/);
  assert.match(vtt, /00:00:01\.000 --> 00:00:02\.000/);
});

test('Windows-1252 bytes fall back, including an en dash', () => {
  const buf = Buffer.from([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x96, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64]);
  assert.equal(decodeText(buf), 'Hello \u2013 world');
});

test('UTF-8 BOM is stripped and not treated as Latin-1', () => {
  const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Hello there')]);
  assert.equal(decodeText(buf), 'Hello there');
});

test('UTF-16 LE with a BOM decodes', () => {
  const body = Buffer.from('こんにちは\n', 'utf16le');
  const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), body]);
  assert.match(decodeText(buf), /こんにちは/);
});

test('ASS italic tags become WebVTT', () => {
  const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, Bold, Italic, Underline, Alignment
Style: Default,Arial,20,&H00FFFFFF,0,0,0,2

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hello {\\i1}there{\\i0}
`;
  const { vtt } = assToVtt(ass);
  assert.match(vtt, /<i>there<\/i>/);
  assert.match(vtt, /00:00:01\.000 --> 00:00:02\.000/);
});
