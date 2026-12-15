import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { rewriteManifest, signSegmentUrl, verifySegment } from '../../media/live/hls.ts';
import type { LiveSources } from '../../media/live/sources.ts';
import type { LivePlayback } from '../../media/live/playback.ts';
import { AppError } from '../../lib/errors.ts';

const UPSTREAM_TIMEOUT_MS = 10_000;
const M3U8_CONTENT = /^application\/(vnd\.apple\.|x-)?mpegurl/i;

/** Opens a timed upstream request. The timer is cleared by the caller once the body is consumed (or abandoned). */
function startUpstream(url: string, headers?: Record<string, string>) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  return {
    controller,
    clear,
    fetch: fetch(url, { signal: controller.signal, redirect: 'follow', ...(headers ? { headers } : {}) }),
  };
}

async function fetchUpstreamHeaders(url: string, headers?: Record<string, string>): Promise<Response> {
  const request = startUpstream(url, headers);
  try {
    const response = await request.fetch;
    request.clear();
    return response;
  } catch (error) {
    request.clear();
    throw new AppError(502, 'LIVE_UPSTREAM_UNAVAILABLE', '直播源暂时不可用');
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
    {
      logLevel: 'silent',
      preHandler: adminOnly,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { name: { type: 'string', maxLength: 200 }, url: { type: 'string', maxLength: 4000 } },
        },
      },
    },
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
    {
      logLevel: 'silent',
      preHandler: adminOnly,
      schema: {
        body: {
          type: 'object',
          required: ['access'],
          properties: {
            access: { type: 'string', enum: ['all', 'restricted'] },
            userIds: { type: 'array', items: { type: 'string' }, maxItems: 100_000 },
          },
        },
      },
    },
    async (request) => {
      sources.setAccess(currentUser(request), request.params.id!, request.body.access, [
        ...new Set(request.body.userIds ?? []),
      ]);
      return { ok: true };
    },
  );
  app.post<{ Params: { id: string } }>(
    '/api/v1/media/live/sources/:id/refresh',
    { logLevel: 'silent', preHandler: adminOnly },
    async (request, reply) => {
      try {
        const { channelCount } = await sources.refresh(currentUser(request), request.params.id!);
        return reply.status(202).send({ state: 'refreshed', channelCount });
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(502, 'LIVE_UPSTREAM_UNAVAILABLE', '直播源刷新失败');
      }
    },
  );
  app.get<{ Querystring: { sourceId?: string; group?: string } }>(
    '/api/v1/media/live/channels',
    { preHandler: auth },
    async (request) => sources.channels(currentUser(request), request.query ?? {}),
  );
  app.post<{ Body: { channelId: string } }>(
    '/api/v1/media/live/play',
    {
      preHandler: auth,
      schema: { body: { type: 'object', required: ['channelId'], properties: { channelId: { type: 'string' } } } },
    },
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

  app.get<{ Params: { session: string }; Querystring: { ticket: string } }>(
    '/api/v1/media/streams/live/:session',
    { logLevel: 'silent', schema: ticketSchema },
    async (request, reply) => {
      const { channel } = playback.authorizeStream(request.params.session!, request.query.ticket!);
      const upstream = startUpstream(channel.url);
      let text: string;
      let contentType: string;
      let finalUrl: string;
      let ok: boolean;
      try {
        const response = await upstream.fetch;
        ok = response.ok;
        contentType = response.headers.get('content-type') ?? '';
        finalUrl = response.url || channel.url;
        text = (await response.text()).replace(/^\uFEFF/, '');
      } catch {
        throw new AppError(502, 'LIVE_UPSTREAM_UNAVAILABLE', '直播源暂时不可用');
      } finally {
        upstream.clear();
      }
      if (!ok) throw new AppError(502, 'LIVE_UPSTREAM_UNAVAILABLE', '直播源暂时不可用');
      if (!M3U8_CONTENT.test(contentType) && !text.trimStart().startsWith('#EXTM3U'))
        throw new AppError(502, 'LIVE_UNSUPPORTED_SOURCE', '直播源不是可用的 HLS 流');
      reply.header('cache-control', 'private, no-store').header('referrer-policy', 'no-referrer');
      const ticket = request.query.ticket!;
      const session = request.params.session!;
      return reply
        .type('application/vnd.apple.mpegurl')
        .send(rewriteManifest(text, finalUrl, (uri) => signSegmentUrl(ticket, session, uri)));
    },
  );

  app.get<{ Params: { session: string }; Querystring: { ticket: string; u: string; s: string } }>(
    '/api/v1/media/streams/live/:session/seg',
    { logLevel: 'silent', schema: ticketSchema },
    async (request, reply) => {
      const ticket = request.query.ticket!;
      const session = request.params.session!;
      playback.authorizeStream(session, ticket);
      let upstreamUrl: string;
      try {
        upstreamUrl = new URL(Buffer.from(request.query.u!, 'base64url').toString()).toString();
      } catch {
        throw new AppError(403, 'LIVE_SEGMENT_FORBIDDEN', '无效的分片地址');
      }
      if (!verifySegment(ticket, upstreamUrl, request.query.s!))
        throw new AppError(403, 'LIVE_SEGMENT_FORBIDDEN', '无效的分片地址');
      const range = request.headers.range;
      const upstreamRequest = startUpstream(upstreamUrl, range ? { range } : undefined);
      let upstream: Response;
      try {
        upstream = await upstreamRequest.fetch;
      } catch {
        upstreamRequest.clear();
        throw new AppError(502, 'LIVE_UPSTREAM_UNAVAILABLE', '直播源暂时不可用');
      }
      // Headers arrived: the streaming body may take as long as it likes (live segments are long-lived).
      upstreamRequest.clear();
      if (!upstream.ok && upstream.status !== 206) {
        upstream.body?.cancel().catch(() => {});
        throw new AppError(502, 'LIVE_UPSTREAM_UNAVAILABLE', '直播源暂时不可用');
      }
      const type = upstream.headers.get('content-type') ?? '';
      reply.header('cache-control', 'private, no-store').header('referrer-policy', 'no-referrer');
      // Nested playlists (master → variant, pre-roll ads) need the same rewrite with their own final URL as base.
      if (M3U8_CONTENT.test(type)) {
        let text: string;
        const nestedTimer = setTimeout(() => upstreamRequest.controller.abort(), UPSTREAM_TIMEOUT_MS);
        try {
          text = (await upstream.text()).replace(/^\uFEFF/, '');
        } catch {
          throw new AppError(502, 'LIVE_UPSTREAM_UNAVAILABLE', '直播源暂时不可用');
        } finally {
          clearTimeout(nestedTimer);
        }
        const base = upstream.url || upstreamUrl;
        return reply
          .type('application/vnd.apple.mpegurl')
          .send(rewriteManifest(text, base, (uri) => signSegmentUrl(ticket, session, uri)));
      }
      reply.status(upstream.status);
      for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const value = upstream.headers.get(name);
        if (value) reply.header(name, value);
      }
      const body = upstream.body;
      if (!body) return reply.send(await upstream.arrayBuffer());
      // Node stream (not web ReadableStream) so the media onSend hook can track and re-validate it.
      const nodeStream = Readable.fromWeb(body as import('node:stream/web').ReadableStream);
      reply.raw.once('close', () => nodeStream.destroy());
      return reply.send(nodeStream);
    },
  );
}
