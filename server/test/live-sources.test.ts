import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../src/db/index.ts';
import { LiveSources } from '../src/media/live/sources.ts';

const PLAYLIST = [
  '#EXTM3U',
  '##EXT-X-VERSION:3',
  '#EXTINF:-1 group-title="央视频道" response-time="120ms",CCTV1',
  'http://1.1.1.1/cctv1.m3u8',
  '#EXTINF:-1 group-title="卫视频道" response-time="80ms",湖南卫视',
  'http://1.1.1.2/hn.m3u8',
  '#EXTINF:-1 group-title="央视频道",CCTV2',
  'http://1.1.1.3/cctv2.m3u8',
].join('\n');

const admin = { id: 'admin', role: 'admin' } as const;
const member = { id: 'member', role: 'member' } as const;

const CHANNEL_DELAYS: Record<string, number> = {
  'http://1.1.1.1/cctv1.m3u8': 60,
  'http://1.1.1.2/hn.m3u8': 10,
  'http://1.1.1.3/cctv2.m3u8': 30,
};

const SEGMENT_BYTES: Record<string, number> = {
  'http://1.1.1.1/seg.ts': 300_000,
  'http://1.1.1.2/seg.ts': 900_000,
  'http://1.1.1.3/seg.ts': 600_000,
};

const channelFetcher = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url === 'https://example.com/cn_all.m3u8') return new Response(PLAYLIST);
  const bytes = SEGMENT_BYTES[url];
  if (bytes !== undefined)
    return new Response('x', { status: 206, headers: { 'content-range': `bytes 0-0/${bytes}` } });
  const delay = CHANNEL_DELAYS[url];
  if (delay === undefined) return new Response('nope', { status: 404 });
  await new Promise((resolve) => setTimeout(resolve, delay));
  return new Response('#EXTM3U\n#EXTINF:5,\nseg.ts');
}) as typeof fetch;

function fixture(): { media: Db; sources: LiveSources } {
  const media = new Db(':memory:');
  for (const id of ['admin', 'member', 'other'])
    media.run(
      "INSERT INTO users(id,username,password_hash,role,created_at,updated_at) VALUES(?,?,'unused','member',0,0)",
      id,
      id,
    );
  return { media, sources: new LiveSources(media, channelFetcher) };
}

async function created(sources: LiveSources, access: 'all' | 'restricted' = 'all') {
  return sources.create(admin, { name: '主源', url: 'https://example.com/cn_all.m3u8', access });
}

test('管理员创建源后 list 可见、成员对 restricted 不可见', async () => {
  const { sources } = fixture();
  const source = await created(sources, 'restricted');
  assert.equal(source.channelCount, 0);
  assert.deepEqual(
    sources.list(admin).map((s) => s.id),
    [source.id],
  );
  assert.deepEqual(sources.list(member), []);
  assert.throws(() => sources.get(member, source.id), { statusCode: 404 });
});

test('refresh 单事务重建频道并按实测码率排序', async () => {
  const { sources } = fixture();
  const source = await created(sources);
  const { channelCount } = await sources.refresh(admin, source.id);
  assert.equal(channelCount, 3);
  const row = sources.get(admin, source.id);
  assert.equal(row.channelCount, 3);
  assert.equal(row.lastRefreshOk, true);
  assert.notEqual(row.lastRefreshAt, null);
  const { items, groups } = sources.channels(admin, {});
  assert.deepEqual(groups, ['央视频道', '卫视频道']);
  assert.deepEqual(
    items.map((c) => c.name),
    ['CCTV1', 'CCTV2', '湖南卫视'],
  );
  const latencies = items.map((c) => c.responseMs);
  assert.ok(latencies.every((ms): ms is number => typeof ms === 'number'));
  assert.notEqual(items[2]!.responseMs, 80);
});

test('refresh 过滤死链、非 HLS 与死分片，并按实测码率排序', async () => {
  const media = new Db(':memory:');
  media.run(
    "INSERT INTO users(id,username,password_hash,role,created_at,updated_at) VALUES('admin','admin','unused','admin',0,0)",
  );
  const playlist = [
    '#EXTM3U',
    '#EXTINF:-1 group-title="A" response-time="1ms",快线',
    'http://dead.example/fast.m3u8',
    '#EXTINF:-1 group-title="A" response-time="2ms",慢线',
    'http://dead.example/slow.m3u8',
    '#EXTINF:-1 group-title="B" response-time="3ms",报错',
    'http://dead.example/error.m3u8',
    '#EXTINF:-1 group-title="B" response-time="4ms",网页',
    'http://dead.example/html.m3u8',
    '#EXTINF:-1 group-title="B" response-time="5ms",空清单',
    'http://dead.example/empty.m3u8',
    '#EXTINF:-1 group-title="B" response-time="6ms",死分片',
    'http://dead.example/dead-seg.m3u8',
  ].join('\n');
  const sources = new LiveSources(media, (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === 'https://example.com/cn_all.m3u8') return new Response(playlist);
    if (url.endsWith('/fast.m3u8')) return new Response('#EXTM3U\n#EXTINF:5,\nseg-fast.ts');
    if (url.endsWith('/slow.m3u8')) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response('\uFEFF#EXTM3U\n#EXTINF:5,\nseg-slow.ts');
    }
    if (url.endsWith('/dead-seg.m3u8')) return new Response('#EXTM3U\n#EXTINF:5,\nseg-dead.ts');
    if (url.endsWith('/seg-fast.ts'))
      return new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/250000' } });
    if (url.endsWith('/seg-slow.ts'))
      return new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/500000' } });
    if (url.endsWith('/seg-dead.ts')) return new Response('gone', { status: 404 });
    if (url.endsWith('/error.m3u8')) throw new Error('ECONNREFUSED');
    if (url.endsWith('/html.m3u8'))
      return new Response('<html>not a playlist</html>', { headers: { 'content-type': 'text/html' } });
    return new Response('');
  }) as typeof fetch);
  const source = await sources.create(admin, { name: '主源', url: 'https://example.com/cn_all.m3u8', access: 'all' });
  const { channelCount } = await sources.refresh(admin, source.id);
  assert.equal(channelCount, 2);
  const { items, groups } = sources.channels(admin, {});
  assert.deepEqual(groups, ['A']);
  assert.deepEqual(
    items.map((c) => c.name),
    ['快线', '慢线'],
  );
  const latencies = items.map((c) => c.responseMs);
  assert.ok(latencies.every((ms): ms is number => typeof ms === 'number'));
  assert.notEqual(items[0]!.responseMs, 1);
});

test('refresh 全部频道探测失败时保留旧频道并记录错误', async () => {
  const media = new Db(':memory:');
  media.run(
    "INSERT INTO users(id,username,password_hash,role,created_at,updated_at) VALUES('admin','admin','unused','admin',0,0)",
  );
  let alive = true;
  const sources = new LiveSources(media, (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === 'https://example.com/cn_all.m3u8') return new Response(PLAYLIST);
    if (url.endsWith('/seg.ts'))
      return alive
        ? new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/300000' } })
        : new Response('gone', { status: 503 });
    if (!alive) return new Response('gone', { status: 503 });
    return new Response('#EXTM3U\n#EXTINF:5,\nseg.ts');
  }) as typeof fetch);
  const source = await sources.create(admin, { name: '主源', url: 'https://example.com/cn_all.m3u8', access: 'all' });
  await sources.refresh(admin, source.id);
  alive = false;
  await assert.rejects(() => sources.refresh(admin, source.id), /没有可用的直播频道/);
  const row = sources.get(admin, source.id);
  assert.equal(row.lastRefreshOk, false);
  assert.match(row.lastRefreshError ?? '', /没有可用的直播频道/);
  assert.equal(sources.channels(admin, {}).items.length, 3);
});

test('refresh 失败保留旧频道并写 last_refresh_error', async () => {
  const media = new Db(':memory:');
  for (const id of ['admin', 'member', 'other'])
    media.run(
      "INSERT INTO users(id,username,password_hash,role,created_at,updated_at) VALUES(?,?,'unused','member',0,0)",
      id,
      id,
    );
  let ok = true;
  const sources = new LiveSources(media, async () => {
    if (!ok) throw new Error('upstream gone');
    return new Response(PLAYLIST);
  });
  const source = await sources.create(admin, { name: '主源', url: 'https://example.com/cn_all.m3u8', access: 'all' });
  await sources.refresh(admin, source.id);
  ok = false;
  await assert.rejects(() => sources.refresh(admin, source.id), /upstream gone/);
  const row = sources.get(admin, source.id);
  assert.equal(row.channelCount, 3);
  assert.equal(row.lastRefreshOk, false);
  assert.match(row.lastRefreshError ?? '', /upstream gone/);
  assert.equal(sources.channels(admin, {}).items.length, 3);
});

test('channels 按 access 过滤', async () => {
  const { sources } = fixture();
  const source = await created(sources, 'restricted');
  await sources.refresh(admin, source.id);
  assert.deepEqual(sources.channels(member, {}).items, []);
  sources.setAccess(admin, source.id, 'restricted', ['member']);
  assert.equal(sources.channels(member, {}).items.length, 3);
  sources.setAccess(admin, source.id, 'all', []);
  assert.equal(sources.channels(member, {}).items.length, 3);
});

test('非管理员写操作抛 ADMIN_REQUIRED', async () => {
  const { sources } = fixture();
  await assert.rejects(() => sources.create(member, { name: 'x', url: 'https://e.com/a.m3u8', access: 'all' }), {
    code: 'ADMIN_REQUIRED',
  });
});

test('非法配置被拒绝', async () => {
  const { sources } = fixture();
  await assert.rejects(() => sources.create(admin, { name: '', url: 'https://e.com/a.m3u8', access: 'all' }), {
    statusCode: 400,
  });
  await assert.rejects(() => sources.create(admin, { name: 'x', url: 'ftp://e.com/a', access: 'all' }), {
    statusCode: 400,
  });
});

test('update/remove 管理源', async () => {
  const { sources } = fixture();
  const source = await created(sources);
  const updated = sources.update(admin, source.id, { name: '备份源' });
  assert.equal(updated.name, '备份源');
  sources.remove(admin, source.id);
  assert.deepEqual(sources.list(admin), []);
  assert.throws(() => sources.get(admin, source.id), { statusCode: 404 });
});

test('refresh 对上游超时按中止处理并记录错误', async () => {
  const media = new Db(':memory:');
  media.run(
    "INSERT INTO users(id,username,password_hash,role,created_at,updated_at) VALUES('admin','admin','unused','admin',0,0)",
  );
  const sources = new LiveSources(
    media,
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('upstream timeout')));
      }),
    30,
  );
  const source = await sources.create(admin, { name: '慢源', url: 'https://e.com/a.m3u8', access: 'all' });
  const started = Date.now();
  await assert.rejects(() => sources.refresh(admin, source.id), /upstream timeout/);
  assert.ok(Date.now() - started < 2000);
  const row = sources.get(admin, source.id);
  assert.equal(row.lastRefreshOk, false);
  assert.match(row.lastRefreshError ?? '', /upstream timeout/);
});
