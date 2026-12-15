import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Db } from '../src/db/index.ts';
import { loadConfig } from '../src/config/index.ts';
import { UserService } from '../src/services/users.ts';
import { signAccessToken } from '../src/services/tokens.ts';
import type { AppContext } from '../src/http/context.ts';
import { registerMediaRoutes } from '../src/http/routes/media.ts';
import { registerErrorHandler } from '../src/http/errors.ts';

const PLAYLIST = [
  '#EXTM3U',
  '##EXT-X-VERSION:3',
  '#EXTINF:5 group-title="央视频道",CCTV1',
  'http://upstream.example/live/cctv1.m3u8',
  '#EXTINF:5 group-title="卫视频道"',
  'http://upstream.example/live/hn.ts',
].join('\n');
const UPSTREAM_MANIFEST = 'http://upstream.example/live/cctv1.m3u8';

async function app() {
  const base = await mkdtemp(join(tmpdir(), 'live-api-'));
  await mkdir(join(base, 'books'));
  process.env.BOOKS_DIR = join(base, 'books');
  process.env.DATA_DIR = join(base, 'data');
  process.env.READER_TOKEN_SECRET = 'live-api-test-secret';
  const config = loadConfig(),
    db = new Db(':memory:');
  const users = new UserService(db, config);
  for (const [id, role] of [
    ['admin', 'admin'],
    ['member', 'member'],
  ] as const)
    db.run('INSERT INTO users(id,username,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,0,0)', id, id, 'unused', role);
  const instance = Fastify({ logger: false });
  registerErrorHandler(instance);
  registerMediaRoutes(instance, { db, config, users } as AppContext);
  const admin = { authorization: 'Bearer ' + signAccessToken(config, { id: 'admin', role: 'admin' }).token };
  const member = { authorization: 'Bearer ' + signAccessToken(config, { id: 'member', role: 'member' }).token };
  return { instance, admin, member };
}

async function sourceWithStubPlaylist(instance: import('fastify').FastifyInstance, admin: { authorization: string }) {
  const created = await instance.inject({
    method: 'POST',
    url: '/api/v1/media/live/sources',
    headers: admin,
    payload: { name: '主源', url: UPSTREAM_MANIFEST, access: 'all' },
  });
  assert.equal(created.statusCode, 201);
  return created.json();
}

test('直播源 CRUD、频道列表与权限过滤', async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(PLAYLIST, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } })) as typeof fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const { instance, admin, member } = await app();
  t.after(() => instance.close());
  const source = await sourceWithStubPlaylist(instance, admin);
  assert.equal((await instance.inject({ url: '/api/v1/media/live/sources', headers: member })).statusCode, 200);
  const refreshed = await instance.inject({ method: 'POST', url: `/api/v1/media/live/sources/${source.id}/refresh`, headers: admin });
  assert.equal(refreshed.statusCode, 202);
  assert.equal(refreshed.json().channelCount, 2);
  await instance.inject({
    method: 'PUT',
    url: `/api/v1/media/live/sources/${source.id}/access`,
    headers: admin,
    payload: { access: 'restricted', userIds: ['member'] },
  });
  const config = await instance.inject({ url: `/api/v1/media/live/sources/${source.id}/configuration`, headers: admin });
  assert.equal(config.statusCode, 200);
  assert.deepEqual(config.json(), { access: 'restricted', userIds: ['member'] });
  const channels = await instance.inject({ url: '/api/v1/media/live/channels', headers: member });
  assert.equal(channels.statusCode, 200);
  const body = channels.json();
  assert.deepEqual(body.groups, ['央视频道', '卫视频道']);
  assert.equal(body.items.length, 2);
  // 收紧权限后成员不再可见
  await instance.inject({
    method: 'PUT',
    url: `/api/v1/media/live/sources/${source.id}/access`,
    headers: admin,
    payload: { access: 'restricted', userIds: [] },
  });
  assert.equal((await instance.inject({ url: '/api/v1/media/live/channels', headers: member })).json().items.length, 0);
  assert.equal((await instance.inject({ url: '/api/v1/media/live/channels', headers: admin })).json().items.length, 2);
});

test('POST play 返回 Playback 同形对象并播放改写后的清单', async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('.ts')) return new Response('SEGMENT_BYTES', { headers: { 'content-type': 'video/mp2t' } });
    return new Response(PLAYLIST, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const { instance, admin, member } = await app();
  t.after(() => instance.close());
  const source = await sourceWithStubPlaylist(instance, admin);
  await instance.inject({ method: 'POST', url: `/api/v1/media/live/sources/${source.id}/refresh`, headers: admin });
  const { items } = (await instance.inject({ url: '/api/v1/media/live/channels', headers: member })).json();
  const played = await instance.inject({
    method: 'POST',
    url: '/api/v1/media/live/play',
    headers: member,
    payload: { channelId: items[0].id },
  });
  assert.equal(played.statusCode, 200);
  const session = played.json();
  assert.equal(session.live, true);
  assert.equal(session.partId, `live:${items[0].id}`);
  assert.ok(session.streamUrl.startsWith(`/api/v1/media/streams/live/${session.id}?ticket=`));
  assert.equal(session.end, null);
  // 拉取清单：改写成分片代理地址
  const manifest = await instance.inject({ url: session.streamUrl, headers: member });
  assert.equal(manifest.statusCode, 200);
  assert.match(manifest.headers['content-type'] as string, /application\/vnd\.apple\.mpegurl/);
  assert.match(manifest.body, /\/api\/v1\/media\/streams\/live\/.+\/seg\?/);
  assert.ok(manifest.body.includes('##EXT-X-VERSION:3'));
  // 从改写清单取 .ts 分片的代理地址，透传上游字节
  const decode = (line: string) => {
    const url = new URL(line, 'http://fixture');
    return Buffer.from(url.searchParams.get('u')!, 'base64url').toString();
  };
  const segPath = manifest.body
    .split('\n')
    .filter((line) => line.includes('/seg?'))
    .find((line) => decode(line).endsWith('.ts'))!;
  const seg = await instance.inject({ url: segPath, headers: member });
  assert.equal(seg.statusCode, 200);
  assert.equal(seg.body, 'SEGMENT_BYTES');
  // 篡改签名被拒
  const tampered = segPath.replace(/s=[0-9a-f]+/, 's=00000000000000000000000000000000');
  assert.equal((await instance.inject({ url: tampered, headers: member })).statusCode, 403);
  // 撤权后同票据的分片请求被流监控掐断
  await instance.inject({
    method: 'PUT',
    url: `/api/v1/media/live/sources/${source.id}/access`,
    headers: admin,
    payload: { access: 'restricted', userIds: [] },
  });
  // 撤权后同票据的分片请求被流监控掐断（与媒体库撤权同为 404 notFound）
  assert.equal((await instance.inject({ url: segPath, headers: member })).statusCode, 404);
});

test('上游不可达与非 HLS 上游返回语义化错误', async (t) => {
  const realFetch = globalThis.fetch;
  let mode: 'ok' | 'down' | 'html' = 'ok';
  globalThis.fetch = (async () => {
    if (mode === 'down') throw new Error('boom');
    if (mode === 'html') return new Response('<html>not a playlist</html>', { headers: { 'content-type': 'text/html' } });
    return new Response(PLAYLIST, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const { instance, admin, member } = await app();
  t.after(() => instance.close());
  const source = await sourceWithStubPlaylist(instance, admin);
  const { items } = (await instance.inject({ url: '/api/v1/media/live/channels', headers: admin })).json();
  const played = await instance.inject({
    method: 'POST',
    url: '/api/v1/media/live/play',
    headers: member,
    payload: { channelId: items[0].id },
  });
  assert.equal(played.statusCode, 200);
  mode = 'down';
  const down = await instance.inject({ url: played.json().streamUrl, headers: member });
  assert.equal(down.statusCode, 502);
  assert.equal(down.json().error.code, 'LIVE_UPSTREAM_UNAVAILABLE');
  mode = 'html';
  const html = await instance.inject({ url: played.json().streamUrl, headers: member });
  assert.equal(html.statusCode, 502);
  assert.equal(html.json().error.code, 'LIVE_UNSUPPORTED_SOURCE');
});
