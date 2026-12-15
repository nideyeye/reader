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

function fixture(): { media: Db; sources: LiveSources } {
  const media = new Db(':memory:');
  for (const id of ['admin', 'member', 'other'])
    media.run(
      "INSERT INTO users(id,username,password_hash,role,created_at,updated_at) VALUES(?,?,'unused','member',0,0)",
      id,
      id,
    );
  return { media, sources: new LiveSources(media, async () => new Response(PLAYLIST)) };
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

test('refresh 单事务重建频道并更新状态列', async () => {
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
    ['湖南卫视', 'CCTV1', 'CCTV2'],
  );
  assert.deepEqual(
    items.map((c) => c.responseMs),
    [80, 120, null],
  );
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
