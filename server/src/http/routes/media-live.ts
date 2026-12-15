import type { FastifyInstance } from 'fastify';
import { rewriteManifest, signSegmentUrl, verifySegment } from '../../media/live/hls.ts';
import type { LiveSources } from '../../media/live/sources.ts';
import type { LivePlayback } from '../../media/live/playback.ts';
import { AppError } from '../../lib/errors.ts';

const UPSTREAM_TIMEOUT_MS = 10_000;

async function fetchUpstream(url: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    return await fetch(url, { signal: controller.signal, redirect: 'follow' });
  } finally {
    clearTimeout(timer);
  }
}

/** Live-TV routes: subscription management, channel listing and the manifest-rewriting HLS proxy. */
export function registerLiveRoutes(
  app: FastifyInstance,
  options: {
    sources: LiveSources;
    playback: LivePlayback;
    auth: (request: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => Promise<void>;
    requireAdmin: (request: import('fastify').FastifyRequest) => void;
    currentUser: (request: import('fastify').FastifyRequest) => { id: string; role: 'admin' | 'member' };
  },
): void {
  const { sources, playback, auth, requireAdmin, currentUser } = options;
  const adminOnly = [auth, async (request: import('fastify').FastifyRequest) => requireAdmin(request)];
  const adminBody = {
    logLevel: 'silent' as const,
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'url', 'access'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 200 },
        url: { type: 'string', minLength: 1, maxLength: 4000 },
        access: { type: 'string', enum: ['all', 'restricted'] },
      },
    },
  };

  app.get('/api/v1/media/live/sources', { preHandler: auth }, async (request) => ({
    items: sources.list(currentUser(request)),
  }));
  app.post('/api/v1/media/live/sources', { preHandler: adminOnly, schema: adminBody }, async (request, reply) => {
    const source = await sources.create(currentUser(request), request.body as never);
    // 首刷：失败不阻断创建，状态卡会显示原因（spec：POST 成功后立即首刷）。
    try {
      await sources.refresh(currentUser(request), source.id);
    } catch {
      /* 状态已记录在 last_refresh_* */
    }
    return reply.status(201).send(sources.get(currentUser(request), source.id));
  });
  app.patch<{ Params: { id: string }; Body: { name?: string; url?: string } }>(
    '/api/v1/media/live/sources/:id',
    { logLevel: 'silent', preHandler: adminOnly },
    async (request) => sources.update(currentUser(request), request.params.id!, request.body ?? {}),
  );
  app.delete<{ Params: { id: string } }>(
    '/api/v1/media/live/sources/:id',
    { logLevel: 'silent', preHandler: adminOnly },
    async (request, reply) => {
      sources.remove(currentUser(request), request.params.id!);
      return reply.status(204).send();
    },
  );
  app.get<{ Params: { id: string } }>(
    '/api/v1/media/live/sources/:id/configuration',
    { logLevel: 'silent', preHandler: adminOnly },
    async (request) => sources.configuration(currentUser(request), request.params.id!),
  );
  app.put<{ Params: { id: string }; Body: { access: 'all' | 'restricted'; userIds?: string[] } }>(
    '/api/v1/media/live/sources/:id/access',
    { logLevel: 'silent', preHandler: adminOnly },
    async (request) => {
      sources.setAccess(currentUser(request), request.params.id!, request.body.access, request.body.userIds ?? []);
      return { ok: true };
    },
  );
  app.post<{ Params: { id: string } }>(
    '/api/v1/media/live/sources/:id/refresh',
    { logLevel: 'silent', preHandler: adminOnly },
    async (request, reply) => {
      const { channelCount } = await sources.refresh(currentUser(request), request.params.id!);
      return reply.status(202).send({ state: 'refreshed', channelCount });
    },
  );
  app.get<{ Querystring: { sourceId?: string; group?: string } }>(
    '/api/v1/media/live/channels',
    { preHandler: auth },
    async (request) => sources.channels(currentUser(request), request.query ?? {}),
  );
  app.post<{ Body: { channelId: string } }>(
    '/api/v1/media/live/play',
    { preHandler: auth, schema: { body: { type: 'object', required: ['channelId'], properties: { channelId: { type: 'string' } } } } },
    async (request) => playback.create(currentUser(request), request.body.channelId),
  );

  const ticketSchema = {
    querystring: {
      type: 'object',
      required: ['ticket'],
      properties: {
        ticket: { type: 'string', minLength: 40, maxLength: 100 },
        u: { type: 'string', maxLength: 4096 },
        s: { type: 'string', maxLength: 64 },
      },
    },
  };

  // Live edge of the shared stream surveillance hook: the manifest itself is a
  // plain string (no Readable), so validation happens here and inside onSend
  // for segment streams (1s re-validation still applies to segs).
  app.get<{ Params: { session: string }; Querystring: { ticket: string } }>(
    '/api/v1/media/streams/live/:session',
    {
      logLevel: 'silent',
      schema: ticketSchema,
    },
    async (request, reply) => {
      const { channel } = playback.authorizeStream(request.params.session!, request.query.ticket!);
      let upstream: Response;
      try {
        upstream = await fetchUpstream(channel.url);
      } catch {
        throw new AppError(502, 'LIVE_UPSTREAM_UNAVAILABLE', '直播源暂时不可用');
      }
      const type = upstream.headers.get('content-type') ?? '';
      const text = await upstream.text();
      if (!/^application\/(vnd\.apple\.|x-)?mpegurl/i.test(type) && !text.trimStart().startsWith('#EXTM3U'))
        throw new AppError(502, 'LIVE_UNSUPPORTED_SOURCE', '直播源不是可用的 HLS 流');
      reply.header('cache-control', 'private, no-store').header('referrer-policy', 'no-referrer');
      return reply.type('application/vnd.apple.mpegurl').send(
        rewriteManifest(text, channel.url, (uri) => signSegmentUrl(request.query.ticket!, request.params.session!, uri)),
      );
    },
  );

  app.get<{ Params: { session: string }; Querystring: { ticket: string; u: string; s: string } }>(
    '/api/v1/media/streams/live/:session/seg',
    {
      logLevel: 'silent',
      schema: ticketSchema,
    },
    async (request, reply) => {
      const ticket = request.query.ticket!;
      playback.authorizeStream(request.params.session!, ticket);
      let upstreamUrl: string;
      try {
        upstreamUrl = new URL(Buffer.from(request.query.u!, 'base64url').toString()).toString();
      } catch {
        throw new AppError(403, 'LIVE_SEGMENT_FORBIDDEN', '无效的分片地址');
      }
      if (!verifySegment(ticket, upstreamUrl, request.query.s!))
        throw new AppError(403, 'LIVE_SEGMENT_FORBIDDEN', '无效的分片地址');
      let upstream: Response;
      try {
        upstream = await fetchUpstream(upstreamUrl);
      } catch {
        throw new AppError(502, 'LIVE_UPSTREAM_UNAVAILABLE', '直播源暂时不可用');
      }
      reply.header('cache-control', 'private, no-store').header('referrer-policy', 'no-referrer');
      reply.status(upstream.status);
      const type = upstream.headers.get('content-type');
      if (type) reply.type(type);
      const body = upstream.body;
      if (!body) return reply.send(await upstream.arrayBuffer());
      reply.raw.once('close', () => body.cancel().catch(() => {}));
      return reply.send(body);
    },
  );
}
