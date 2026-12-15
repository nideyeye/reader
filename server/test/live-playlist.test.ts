import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlaylist } from '../src/media/live/playlist.ts';

const EXTINF_FIXTURE = [
  '#EXTM3U',
  '##EXT-X-VERSION:3',
  '#EXTINF:-1 tvg-name="CCTV1" tvg-logo="https://gitee.com/mytv-android/myTVlogo/raw/main/img/CCTV1.png" group-title="央视频道" response-time="120ms",CCTV1',
  'http://livod-cdn.example.com/gitv_live/G_CCTV-1-HQ/G_CCTV-1-HQ.m3u8',
  '',
  '#EXTINF:-1 tvg-logo="https://i.imgur.com/TpA3cUl.png" group-title="General",CCTV-1 (720p)',
  'http://203.0.113.20:82/live/cctv1hd.m3u8',
  '',
].join('\n');

test('解析 EXTINF 提取名称分组台标与 response-time', () => {
  const [first] = parsePlaylist(EXTINF_FIXTURE);
  assert.deepEqual(first, {
    name: 'CCTV1',
    url: 'http://livod-cdn.example.com/gitv_live/G_CCTV-1-HQ/G_CCTV-1-HQ.m3u8',
    group: '央视频道',
    logo: 'https://gitee.com/mytv-android/myTVlogo/raw/main/img/CCTV1.png',
    responseMs: 120,
  });
});

test('容忍坏行（## 开头、无名字行、空行）', () => {
  const channels = parsePlaylist(EXTINF_FIXTURE);
  assert.equal(channels.length, 2);
  assert.equal(channels[1].name, 'CCTV-1 (720p)');
});

test('无 group-title 归"其他"', () => {
  const channels = parsePlaylist(['#EXTM3U', '#EXTINF:-1,湖南卫视', 'http://1.2.3.4/live.m3u8'].join('\n'));
  assert.equal(channels[0].group, '其他');
  assert.equal(channels[0].logo, null);
  assert.equal(channels[0].responseMs, null);
});

test('按 URL 去重', () => {
  const channels = parsePlaylist(
    ['#EXTM3U', '#EXTINF:-1,台一', 'http://1.2.3.4/a.m3u8', '#EXTINF:-1,台二', 'http://1.2.3.4/a.m3u8'].join('\n'),
  );
  assert.equal(channels.length, 1);
  assert.equal(channels[0].name, '台一');
});

test('解析纯文本"名称,URL"格式', () => {
  const channels = parsePlaylist(['CCTV-1,http://1.2.3.4/cctv1.m3u8', '湖南卫视,http://1.2.3.4/hn.m3u8'].join('\n'));
  assert.deepEqual(
    channels.map((c) => [c.name, c.url]),
    [
      ['CCTV-1', 'http://1.2.3.4/cctv1.m3u8'],
      ['湖南卫视', 'http://1.2.3.4/hn.m3u8'],
    ],
  );
  assert.equal(channels[0].group, '其他');
});

test('跳过非 http URL 与空行', () => {
  const channels = parsePlaylist(
    ['', 'not-a-url', 'rtsp://1.2.3.4/x', '#EXTINF:-1,台', 'http://1.2.3.4/a.m3u8'].join('\n'),
  );
  assert.equal(channels.length, 1);
});

test('非法百分号编码不中断解析，回退 URL 原文', () => {
  const channels = parsePlaylist(
    ['#EXTM3U', '#EXTINF:-1', 'http://1.2.3.4/%ZZ.m3u8', '#EXTINF:-1,台二', 'http://1.2.3.4/ok.m3u8'].join('\n'),
  );
  assert.equal(channels.length, 2);
  assert.equal(channels[1].name, '台二');
});

test('EXTINF 消费后清空，裸 URL 行不继承上一条的名称分组', () => {
  const channels = parsePlaylist(
    ['#EXTM3U', '#EXTINF:-1 group-title="央视频道",CCTV1', 'http://1.2.3.4/a.m3u8', 'http://1.2.3.4/b.m3u8'].join('\n'),
  );
  assert.equal(channels[0].name, 'CCTV1');
  assert.equal(channels[1].name, 'b.m3u8');
  assert.equal(channels[1].group, '其他');
});
