import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../src/db/index.ts';
import { DatabaseMediaAccounts } from '../src/media/accounts.ts';
import { LiveSources } from '../src/media/live/sources.ts';
import { LivePlayback } from '../src/media/live/playback.ts';

const PLAYLIST = ['#EXTM3U', '#EXTINF:-1 group-title="央视频道",CCTV1', 'http://1.1.1.1/cctv1.m3u8'].join('\n');
const admin = { id: 'admin', role: 'admin' } as const;

async function fixture() {
  const media = new Db(':memory:');
  const accounts = new DatabaseMediaAccounts(media);
  const sources = new LiveSources(media, async () => new Response(PLAYLIST));
  const playback = new LivePlayback(media, sources, accounts);
  for (const id of ['admin', 'member'])
    media.run(
      "INSERT INTO users(id,username,password_hash,role,created_at,updated_at) VALUES(?,?,'unused','member',0,0)",
      id,
      id,
    );
  const source = await sources.create(admin, { name: '主源', url: 'https://example.com/list.m3u8', access: 'all' });
  await sources.refresh(admin, source.id);
  const channel = sources.channels(admin, {}).items[0]!;
  return { media, sources, playback, channel };
}

test('创建会话返回 Playback 同形对象且 streamUrl 前缀正确', async () => {
  const { playback, channel } = await fixture();
  const session = playback.create(admin, channel.id);
  assert.equal(session.partId, `live:${channel.id}`);
  assert.ok(session.streamUrl.startsWith(`/api/v1/media/streams/live/${session.id}?ticket=`));
  assert.equal(session.contentType, 'application/vnd.apple.mpegurl');
  assert.equal(session.position, 0);
  assert.equal(session.end, null);
  assert.equal(session.revision, 0);
  assert.equal(session.live, true);
  const ticket = new URL(session.streamUrl, 'http://fixture').searchParams.get('ticket')!;
  const authorized = playback.authorizeStream(session.id, ticket);
  assert.equal(authorized.channel.id, channel.id);
});

test('错票据抛 401 MEDIA_TICKET', async () => {
  const { playback, channel } = await fixture();
  const session = playback.create(admin, channel.id);
  const ticket = new URL(session.streamUrl, 'http://fixture').searchParams.get('ticket')!;
  assert.throws(() => playback.authorizeStream(session.id, `x${ticket.slice(1)}`), {
    statusCode: 401,
    code: 'MEDIA_TICKET',
  });
});

test('过期会话按 MEDIA_TICKET 拒绝', async () => {
  const { media, playback, channel } = await fixture();
  const session = playback.create(admin, channel.id);
  media.run('UPDATE live_sessions SET expires_at=? WHERE id=?', Date.now() - 1, session.id);
  const ticket = new URL(session.streamUrl, 'http://fixture').searchParams.get('ticket')!;
  assert.throws(() => playback.authorizeStream(session.id, ticket), { code: 'MEDIA_TICKET' });
});

test('auth_version 升级后票据失效', async () => {
  const { media, playback, channel } = await fixture();
  const session = playback.create(admin, channel.id);
  media.run("UPDATE users SET auth_version=9 WHERE id='admin'");
  const ticket = new URL(session.streamUrl, 'http://fixture').searchParams.get('ticket')!;
  assert.throws(() => playback.authorizeStream(session.id, ticket), { code: 'MEDIA_TICKET' });
});

test('media_enabled=0 用户创建被拒', async () => {
  const { media, playback, channel } = await fixture();
  media.run("UPDATE users SET media_enabled=0 WHERE id='admin'");
  assert.throws(() => playback.create(admin, channel.id), { statusCode: 401 });
});

test('restricted 源对无权成员 create 抛 404', async () => {
  const { sources, playback, channel } = await fixture();
  sources.setAccess(admin, (sources.list(admin)[0] as { id: string }).id, 'restricted', []);
  const member = { id: 'member', role: 'member' } as const;
  assert.throws(() => playback.create(member, channel.id), { statusCode: 404 });
});
