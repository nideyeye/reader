import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rewriteManifest, signSegmentUrl, verifySegment } from '../src/media/live/hls.ts';

const MANIFEST = [
  '#EXTM3U',
  '##EXT-X-VERSION:3',
  '#EXTINF:5, no desc',
  'live_109_1_21073711.ts?key=example&key2=123456',
  '#EXTINF:5,',
  'http://other.example/x.ts?k=1',
  '#EXT-X-ENDLIST',
].join('\n');
const BASE = 'http://203.0.113.10:9901/tsfile/live/0109_1.m3u8';

test('绝对与相对 URI 都被改写为 makeSegUrl 的返回值', () => {
  const rewritten = rewriteManifest(MANIFEST, BASE, (uri) => `<${uri}>`);
  const lines = rewritten.split('\n');
  assert.equal(lines[0], '#EXTM3U');
  assert.equal(lines[1], '##EXT-X-VERSION:3');
  assert.equal(lines[2], '#EXTINF:5, no desc');
  assert.equal(lines[3], '<http://203.0.113.10:9901/tsfile/live/live_109_1_21073711.ts?key=example&key2=123456>');
  assert.equal(lines[5], '<http://other.example/x.ts?k=1>');
  assert.equal(lines[6], '#EXT-X-ENDLIST');
});

test('非 m3u8 文本原样逐行返回', () => {
  assert.equal(
    rewriteManifest('not a playlist', BASE, () => 'x'),
    'not a playlist',
  );
});

test('EXT-X-KEY 与 EXT-X-MAP 的 URI 属性同样被改写', () => {
  const manifest = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:5,',
    'seg.ts',
  ].join('\n');
  const rewritten = rewriteManifest(manifest, 'http://host/a/list.m3u8', (uri) => `<${uri}>`);
  const lines = rewritten.split('\n');
  assert.equal(lines[1], '#EXT-X-KEY:METHOD=AES-128,URI="<http://host/a/key.bin>"');
  assert.equal(lines[2], '#EXT-X-MAP:URI="<http://host/a/init.mp4>"');
  assert.equal(lines[4], '<http://host/a/seg.ts>');
});

test('签名可验证且篡改被拒绝', () => {
  const url = 'http://1.2.3.4/live/x.ts';
  const signed = signSegmentUrl('token-abc', 'sess1', url);
  const parsed = new URL(signed, 'http://fixture');
  assert.equal(parsed.pathname, '/api/v1/media/streams/live/sess1/seg');
  assert.equal(parsed.searchParams.get('u'), Buffer.from(url).toString('base64url'));
  assert.ok(verifySegment('token-abc', url, parsed.searchParams.get('s')!));
  assert.ok(!verifySegment('token-abc', 'http://1.2.3.4/other.ts', parsed.searchParams.get('s')!));
  assert.ok(!verifySegment('token-other', url, parsed.searchParams.get('s')!));
});
