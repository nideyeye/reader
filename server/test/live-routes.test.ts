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
    db.run(
      'INSERT INTO users(id,username,password_hash,role,created_at,updated_at) VALUES(?,?,?,?,0,0)',
      id,
      id,
      'unused',
      role,
    );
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
  globalThis.fetch = (async () =>
    new Response(PLAYLIST, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } })) as typeof fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const { instance, admin, member } = await app();
  t.after(() => instance.close());
  const source = await sourceWithStubPlaylist(instance, admin);
  assert.equal((await instance.inject({ url: '/api/v1/media/live/sources', headers: member })).statusCode, 200);
  const refreshed = await instance.inject({
    method: 'POST',
    url: `/api/v1/media/live/sources/${source.id}/refresh`,
    headers: admin,
  });
  assert.equal(refreshed.statusCode, 202);
  assert.equal(refreshed.json().channelCount, 2);
  await instance.inject({
    method: 'PUT',
    url: `/api/v1/media/live/sources/${source.id}/access`,
    headers: admin,
    payload: { access: 'restricted', userIds: ['member'] },
  });
  const config = await instance.inject({
    url: `/api/v1/media/live/sources/${source.id}/configuration`,
    headers: admin,
  });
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

test('刷新失败映射为 502 LIVE_UPSTREAM_UNAVAILABLE 并记录错误', async (t) => {
  const realFetch = globalThis.fetch;
  let fail = false;
  globalThis.fetch = (async () => {
    if (fail) throw new Error('boom');
    return new Response(PLAYLIST, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const { instance, admin } = await app();
  t.after(() => instance.close());
  const source = await sourceWithStubPlaylist(instance, admin);
  fail = true;
  const refreshed = await instance.inject({
    method: 'POST',
    url: `/api/v1/media/live/sources/${source.id}/refresh`,
    headers: admin,
  });
  assert.equal(refreshed.statusCode, 502);
  assert.equal(refreshed.json().error.code, 'LIVE_UPSTREAM_UNAVAILABLE');
  const listed = (await instance.inject({ url: '/api/v1/media/live/sources', headers: admin })).json();
  assert.equal(listed.items[0].lastRefreshOk, false);
  assert.match(listed.items[0].lastRefreshError, /boom/);
});

test('302 重定向后相对分片按最终 URL 解析', async (t) => {
  const realFetch = globalThis.fetch;
  const playlist = ['#EXTM3U', '#EXTINF:-1,频道A', 'http://upstream.example/redirect.m3u8'].join('\n');
  const manifest = ['#EXTM3U', '#EXTINF:5,', 'seg.ts'].join('\n');
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('cn_all.m3u8'))
      return new Response(playlist, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    const response = new Response(manifest, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    Object.defineProperty(response, 'url', { value: 'http://mirror.example/live/index.m3u8' });
    return response;
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const { instance, admin, member } = await app();
  t.after(() => instance.close());
  const created = await instance.inject({
    method: 'POST',
    url: '/api/v1/media/live/sources',
    headers: admin,
    payload: { name: '重定向源', url: 'https://example.com/cn_all.m3u8', access: 'all' },
  });
  assert.equal(created.statusCode, 201);
  const { items } = (await instance.inject({ url: '/api/v1/media/live/channels', headers: admin })).json();
  const played = (
    await instance.inject({
      method: 'POST',
      url: '/api/v1/media/live/play',
      headers: member,
      payload: { channelId: items[0].id },
    })
  ).json();
  const manifestReply = await instance.inject({ url: played.streamUrl, headers: member });
  assert.equal(manifestReply.statusCode, 200);
  const segLine = manifestReply.body.split('\n').find((line: string) => line.includes('/seg?'))!;
  const decoded = Buffer.from(new URL(segLine, 'http://fixture').searchParams.get('u')!, 'base64url').toString();
  assert.equal(decoded, 'http://mirror.example/live/seg.ts');
});

test('清单读完响应体阶段出错返回 502，上游 404 归为不可用', async (t) => {
  const realFetch = globalThis.fetch;
  let mode: 'text-fail' | 'not-found' = 'text-fail';
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('cn_all.m3u8'))
      return new Response(PLAYLIST, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    if (mode === 'not-found') return new Response('nope', { status: 404 });
    const response = new Response(PLAYLIST, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    Object.defineProperty(response, 'text', { value: () => Promise.reject(new Error('socket reset')) });
    return response;
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const { instance, admin, member } = await app();
  t.after(() => instance.close());
  const created = await instance.inject({
    method: 'POST',
    url: '/api/v1/media/live/sources',
    headers: admin,
    payload: { name: '源', url: 'https://example.com/cn_all.m3u8', access: 'all' },
  });
  assert.equal(created.statusCode, 201);
  const { items } = (await instance.inject({ url: '/api/v1/media/live/channels', headers: admin })).json();
  const played = (
    await instance.inject({
      method: 'POST',
      url: '/api/v1/media/live/play',
      headers: member,
      payload: { channelId: items[0].id },
    })
  ).json();
  const failed = await instance.inject({ url: played.streamUrl, headers: member });
  assert.equal(failed.statusCode, 502);
  assert.equal(failed.json().error.code, 'LIVE_UPSTREAM_UNAVAILABLE');
  mode = 'not-found';
  const missing = await instance.inject({ url: played.streamUrl, headers: member });
  assert.equal(missing.statusCode, 502);
  assert.equal(missing.json().error.code, 'LIVE_UPSTREAM_UNAVAILABLE');
});

test('分片透传 Range/206 与 Content-Range', async (t) => {
  const realFetch = globalThis.fetch;
  const manifest = ['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXTINF:5,', 'seg.ts'].join('\n');
  let lastRange = '';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('cn_all.m3u8'))
      return new Response(['#EXTM3U', '#EXTINF:-1,频道A', 'http://upstream.example/live/a.m3u8'].join('\n'), {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    if (url.endsWith('/live/a.m3u8')) {
      const response = new Response(manifest, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      Object.defineProperty(response, 'url', { value: url });
      return response;
    }
    lastRange = new Headers(init?.headers).get('range') ?? '';
    return new Response('SEG', {
      status: lastRange ? 206 : 200,
      headers: { 'content-type': 'video/mp2t', ...(lastRange ? { 'content-range': 'bytes 0-3/1880000' } : {}) },
    });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const { instance, admin, member } = await app();
  t.after(() => instance.close());
  await instance.inject({
    method: 'POST',
    url: '/api/v1/media/live/sources',
    headers: admin,
    payload: { name: '源', url: 'https://example.com/cn_all.m3u8', access: 'all' },
  });
  const { items } = (await instance.inject({ url: '/api/v1/media/live/channels', headers: admin })).json();
  const played = (
    await instance.inject({
      method: 'POST',
      url: '/api/v1/media/live/play',
      headers: member,
      payload: { channelId: items[0].id },
    })
  ).json();
  const manifestReply = await instance.inject({ url: played.streamUrl, headers: member });
  const segPath = manifestReply.body.split('\n').find((line: string) => line.includes('/seg?'))!;
  const ranged = await instance.inject({ url: segPath, headers: { ...member, range: 'bytes=0-3' } });
  assert.equal(ranged.statusCode, 206);
  assert.equal(ranged.headers['content-range'], 'bytes 0-3/1880000');
  assert.equal(ranged.body, 'SEG');
  assert.equal(lastRange, 'bytes=0-3');
});

test('经 seg 取回嵌套清单时二次改写并保持最终基址', async (t) => {
  const realFetch = globalThis.fetch;
  const nested = ['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXTINF:5,', 'inner.ts'].join('\n');
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('cn_all.m3u8'))
      return new Response(['#EXTM3U', '#EXTINF:-1,多线路', 'http://upstream.example/live/master.m3u8'].join('\n'), {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    if (url.endsWith('/live/master.m3u8'))
      return new Response(['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1000', 'variant/index.m3u8'].join('\n'), {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    if (url.endsWith('/live/variant/index.m3u8')) {
      const response = new Response(nested, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      Object.defineProperty(response, 'url', { value: url });
      return response;
    }
    return new Response('SEGMENT', { headers: { 'content-type': 'video/mp2t' } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const { instance, admin, member } = await app();
  t.after(() => instance.close());
  await instance.inject({
    method: 'POST',
    url: '/api/v1/media/live/sources',
    headers: admin,
    payload: { name: '源', url: 'https://example.com/cn_all.m3u8', access: 'all' },
  });
  const { items } = (await instance.inject({ url: '/api/v1/media/live/channels', headers: admin })).json();
  const played = (
    await instance.inject({
      method: 'POST',
      url: '/api/v1/media/live/play',
      headers: member,
      payload: { channelId: items[0].id },
    })
  ).json();
  const masterReply = await instance.inject({ url: played.streamUrl, headers: member });
  const variantUrl = masterReply.body.split('\n').find((line: string) => line.includes('/seg?'))!;
  const variantReply = await instance.inject({ url: variantUrl, headers: member });
  assert.equal(variantReply.statusCode, 200);
  assert.match(variantReply.headers['content-type'] as string, /application\/vnd\.apple\.mpegurl/);
  const innerUrl = variantReply.body.split('\n').find((line: string) => line.includes('/seg?'))!;
  const decoded = Buffer.from(new URL(innerUrl, 'http://fixture').searchParams.get('u')!, 'base64url').toString();
  assert.equal(decoded, 'http://upstream.example/live/variant/inner.ts');
});

test('活跃分片流在撤权后被流监控掐断', async (t) => {
  const { createServer } = await import('node:http');
  const upstream = createServer((_req, res) => {
    const url = new URL(_req.url ?? '/', 'http://x');
    if (url.pathname === '/seg.ts') {
      res.writeHead(200, { 'content-type': 'video/mp2t' });
      const timer = setInterval(() => res.write(Buffer.alloc(188)), 50);
      res.on('close', () => clearInterval(timer));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    res.end(['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXTINF:5,', 'seg.ts'].join('\n'));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => upstream.close());
  const upstreamPort = (upstream.address() as import('node:net').AddressInfo).port;
  const upstreamBase = `http://127.0.0.1:${upstreamPort}`;
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === 'https://example.com/cn_all.m3u8')
      return new Response(['#EXTM3U', '#EXTINF:-1,频道A', `${upstreamBase}/live.m3u8`].join('\n'), {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    return realFetch(input, init);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const { instance, admin, member } = await app();
  const address = await instance.listen({ port: 0, host: '127.0.0.1' });
  t.after(() => instance.close());
  const created = await instance.inject({
    method: 'POST',
    url: '/api/v1/media/live/sources',
    headers: admin,
    payload: { name: '源', url: 'https://example.com/cn_all.m3u8', access: 'all' },
  });
  assert.equal(created.statusCode, 201);
  const { items } = (await instance.inject({ url: '/api/v1/media/live/channels', headers: admin })).json();
  const played = (
    await instance.inject({
      method: 'POST',
      url: '/api/v1/media/live/play',
      headers: member,
      payload: { channelId: items[0].id },
    })
  ).json();
  const manifest = await realFetch(address + played.streamUrl, { headers: member });
  const segPath = (await manifest.text()).split('\n').find((line) => line.includes('/seg?'))!;
  const live = await realFetch(address + segPath, { headers: member });
  assert.equal(live.status, 200);
  const reader = live.body!.getReader();
  const first = await reader.read();
  assert.ok(first.value && first.value.length > 0);
  // 撤权：成员对该源不再可见
  await instance.inject({
    method: 'PUT',
    url: `/api/v1/media/live/sources/${created.json().id}/access`,
    headers: admin,
    payload: { access: 'restricted', userIds: [] },
  });
  let closed = false;
  const deadline = Date.now() + 4000;
  while (!closed && Date.now() < deadline) {
    try {
      const chunk = await reader.read();
      if (chunk.done) closed = true;
    } catch {
      closed = true;
    }
  }
  assert.ok(closed, 'revocation should tear down the active segment stream within a few seconds');
});

test('上游不可达与非 HLS 上游返回语义化错误', async (t) => {
  const realFetch = globalThis.fetch;
  let mode: 'ok' | 'down' | 'html' = 'ok';
  globalThis.fetch = (async () => {
    if (mode === 'down') throw new Error('boom');
    if (mode === 'html')
      return new Response('<html>not a playlist</html>', { headers: { 'content-type': 'text/html' } });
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
