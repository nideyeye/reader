import { randomUUID } from 'node:crypto';
import type { MediaDatabase } from '../read-database.ts';
import { badRequest, forbidden, notFound } from '../../lib/errors.ts';
import { parsePlaylist, type LiveChannelDraft } from './playlist.ts';

export interface LiveSource {
  id: string;
  name: string;
  url: string;
  access: 'all' | 'restricted';
  channelCount: number;
  lastRefreshAt: number | null;
  lastRefreshOk: boolean | null;
  lastRefreshError: string | null;
  createdAt: number;
  updatedAt: number;
}
export interface CreateLiveSource {
  name: string;
  url: string;
  access: 'all' | 'restricted';
}
export interface LiveChannel {
  id: string;
  sourceId: string;
  name: string;
  group: string;
  logo: string | null;
  responseMs: number | null;
}
export interface MediaActorLike {
  id: string;
  role: 'admin' | 'member';
}

interface SourceRow {
  id: string;
  name: string;
  url: string;
  access: 'all' | 'restricted';
  last_refresh_at: number | null;
  last_refresh_ok: number | null;
  last_refresh_error: string | null;
  channel_count: number;
  created_at: number;
  updated_at: number;
}
interface ChannelRow {
  id: string;
  source_id: string;
  name: string;
  group: string;
  url: string;
  logo: string | null;
  response_ms: number | null;
  position: number;
}
export type LiveChannelRow = ChannelRow;

const PROBE_TIMEOUT_MS = 4_000;
const PROBE_CONCURRENCY = 48;
const PROBE_READ_LIMIT = 16_384;
const MIN_SEGMENT_BYTES = 1024;
const MIN_VIDEO_BITRATE_KBPS = 300;

interface LiveProbe {
  responseMs: number;
  bitrateKbps: number | null;
}

interface ManifestHead {
  variant?: string;
  segment?: string;
  duration?: number | null;
}

function parseManifestHead(text: string, base: string): ManifestHead {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  let duration: number | null = null;
  let variant: string | null = null;
  let segment: string | null = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const value = Number(line.slice(8).split(',')[0]?.trim());
      if (Number.isFinite(value) && value > 0) duration = value;
      continue;
    }
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      variant = lines.slice(index + 1).find((next) => next && !next.startsWith('#')) ?? null;
      if (variant) break;
      continue;
    }
    if (!line.startsWith('#')) {
      segment = line;
      break;
    }
  }
  try {
    if (variant) return { variant: new URL(variant, base).toString() };
    if (segment) return { segment: new URL(segment, base).toString(), duration };
  } catch {
    /* malformed URI counts as dead */
  }
  return {};
}

/** Independent, additive live-TV schema; the catalog tables are never touched. */
export class LiveSources {
  constructor(
    private readonly db: MediaDatabase,
    private readonly fetcher: typeof fetch = globalThis.fetch,
    private readonly timeoutMs = 10_000,
  ) {
    db.transaction(() => {
      db.run(`CREATE TABLE IF NOT EXISTS live_sources (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL,
        access TEXT NOT NULL CHECK(access IN ('all','restricted')),
        last_refresh_at INTEGER, last_refresh_ok INTEGER, last_refresh_error TEXT,
        channel_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
      db.run(`CREATE TABLE IF NOT EXISTS live_source_users (
        source_id TEXT NOT NULL REFERENCES live_sources(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY(source_id,user_id))`);
      db.run(`CREATE TABLE IF NOT EXISTS live_channels (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES live_sources(id) ON DELETE CASCADE,
        name TEXT NOT NULL, url TEXT NOT NULL, "group" TEXT NOT NULL,
        logo TEXT, response_ms INTEGER, bitrate_kbps INTEGER, position INTEGER NOT NULL)`);
      const columns = db.all<{ name: string }>('PRAGMA table_info(live_channels)');
      if (!columns.some((column) => column.name === 'bitrate_kbps'))
        db.run('ALTER TABLE live_channels ADD COLUMN bitrate_kbps INTEGER');
      db.run(`CREATE INDEX IF NOT EXISTS live_channels_source ON live_channels(source_id, position)`);
    });
  }

  private public(row: SourceRow): LiveSource {
    return {
      id: row.id,
      name: row.name,
      url: row.url,
      access: row.access,
      channelCount: row.channel_count,
      lastRefreshAt: row.last_refresh_at,
      lastRefreshOk: row.last_refresh_ok === null ? null : row.last_refresh_ok === 1,
      lastRefreshError: row.last_refresh_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toChannel(row: ChannelRow): LiveChannel {
    return {
      id: row.id,
      sourceId: row.source_id,
      name: row.name,
      group: row.group,
      logo: row.logo,
      responseMs: row.response_ms,
    };
  }

  private admin(actor: MediaActorLike): void {
    if (actor.role !== 'admin') throw forbidden('admin role required', 'ADMIN_REQUIRED');
  }

  list(actor: MediaActorLike): LiveSource[] {
    return this.db
      .all<SourceRow>(
        `SELECT s.* FROM live_sources s WHERE ?='admin' OR s.access='all' OR EXISTS
          (SELECT 1 FROM live_source_users u WHERE u.source_id=s.id AND u.user_id=?)
         ORDER BY s.created_at, s.id`,
        actor.role,
        actor.id,
      )
      .map((row) => this.public(row));
  }

  get(actor: MediaActorLike, id: string): LiveSource {
    return this.public(this.accessibleSource(actor, id));
  }

  private accessibleSource(actor: MediaActorLike, id: string): SourceRow {
    const row = this.db.get<SourceRow>(
      `SELECT * FROM live_sources WHERE id=? AND (?='admin' OR access='all' OR EXISTS
        (SELECT 1 FROM live_source_users u WHERE u.source_id=live_sources.id AND u.user_id=?))`,
      id,
      actor.role,
      actor.id,
    );
    if (!row) throw notFound('live source not found');
    return row;
  }

  async create(actor: MediaActorLike, input: CreateLiveSource): Promise<LiveSource> {
    this.admin(actor);
    if (!input || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 200)
      throw badRequest('invalid live source configuration');
    if (typeof input.url !== 'string' || !/^https?:\/\//i.test(input.url))
      throw badRequest('invalid live source configuration');
    if (input.access !== 'all' && input.access !== 'restricted') throw badRequest('invalid live source configuration');
    const now = Date.now();
    const id = randomUUID();
    this.db.run(
      'INSERT INTO live_sources(id,name,url,access,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      id,
      input.name.trim(),
      input.url,
      input.access,
      now,
      now,
    );
    return this.get(actor, id);
  }

  update(actor: MediaActorLike, id: string, patch: { name?: string; url?: string }): LiveSource {
    this.admin(actor);
    const source = this.accessibleSource(actor, id);
    const name = patch.name === undefined ? source.name : String(patch.name).trim();
    const url = patch.url === undefined ? source.url : String(patch.url);
    if (!name || name.length > 200 || !/^https?:\/\//i.test(url)) throw badRequest('invalid live source configuration');
    this.db.run('UPDATE live_sources SET name=?, url=?, updated_at=? WHERE id=?', name, url, Date.now(), id);
    return this.get(actor, id);
  }

  remove(actor: MediaActorLike, id: string): void {
    this.admin(actor);
    this.accessibleSource(actor, id);
    this.db.run('DELETE FROM live_sources WHERE id=?', id);
  }

  setAccess(actor: MediaActorLike, id: string, access: 'all' | 'restricted', userIds: string[]): void {
    this.admin(actor);
    this.accessibleSource(actor, id);
    if (access !== 'all' && access !== 'restricted') throw badRequest('invalid live source access');
    this.db.transaction(() => {
      this.db.run('UPDATE live_sources SET access=?, updated_at=? WHERE id=?', access, Date.now(), id);
      this.db.run('DELETE FROM live_source_users WHERE source_id=?', id);
      for (const userId of userIds)
        this.db.run('INSERT INTO live_source_users(source_id,user_id) VALUES(?,?)', id, userId);
    });
  }

  /** Fetches the subscription and rebuilds the channel table in one transaction; failures keep the previous channels. */
  async refresh(actor: MediaActorLike, id: string): Promise<{ channelCount: number }> {
    this.admin(actor);
    const source = this.accessibleSource(actor, id);
    const now = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(source.url, { signal: controller.signal });
      if (!response.ok) throw new Error(`upstream responded ${response.status}`);
      const drafts: LiveChannelDraft[] = parsePlaylist(await response.text());
      const probes = await this.probeAll(drafts);
      const playable = drafts.flatMap((draft, position) => {
        const probe = probes[position];
        return probe ? [{ draft, position, ...probe }] : [];
      });
      if (drafts.length > 0 && playable.length === 0) throw new Error('没有可用的直播频道');
      this.db.transaction(() => {
        this.db.run('DELETE FROM live_channels WHERE source_id=?', id);
        for (const { draft, position, responseMs, bitrateKbps } of playable)
          this.db.run(
            'INSERT INTO live_channels(id,source_id,name,url,"group",logo,response_ms,bitrate_kbps,position) VALUES(?,?,?,?,?,?,?,?,?)',
            randomUUID(),
            id,
            draft.name,
            draft.url,
            draft.group,
            draft.logo,
            responseMs,
            bitrateKbps,
            position,
          );
        this.db.run(
          'UPDATE live_sources SET last_refresh_at=?, last_refresh_ok=1, last_refresh_error=NULL, channel_count=?, updated_at=? WHERE id=?',
          now,
          playable.length,
          now,
          id,
        );
      });
      return { channelCount: playable.length };
    } catch (error) {
      const message =
        (error as { name?: string })?.name === 'AbortError'
          ? 'upstream timeout'
          : error instanceof Error
            ? error.message
            : String(error);
      this.db.run(
        'UPDATE live_sources SET last_refresh_at=?, last_refresh_ok=0, last_refresh_error=?, updated_at=? WHERE id=?',
        now,
        message,
        now,
        id,
      );
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The playlist's response-time attribute is stale and often advertises dead
   * lines as fastest. Probe each channel's manifest and first segment header from
   * this server instead: the manifest must be a real #EXTM3U playlist, the first
   * segment must answer, and its header gives an estimated bitrate so low-rate
   * lines (which small servers can relay without endless buffering) sort first.
   * Returns null for dead lines.
   */
  private async probe(url: string): Promise<LiveProbe | null> {
    const started = Date.now();
    const manifest = await this.readManifest(url);
    if (!manifest) return null;
    const responseMs = Date.now() - started;
    let parsed = parseManifestHead(manifest.text, manifest.url);
    if (parsed.variant) {
      const variant = await this.readManifest(parsed.variant);
      if (!variant) return null;
      parsed = parseManifestHead(variant.text, variant.url);
    }
    if (!parsed.segment) return null;
    const bitrateKbps = await this.probeSegment(parsed.segment, parsed.duration ?? null);
    if (bitrateKbps === false || (bitrateKbps !== null && bitrateKbps < MIN_VIDEO_BITRATE_KBPS)) return null;
    return { responseMs, bitrateKbps };
  }

  private async readManifest(url: string): Promise<{ text: string; url: string } | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const response = await this.fetcher(url, { signal: controller.signal, redirect: 'follow' });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      const reader = response.body?.getReader();
      let head = '';
      if (reader) {
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (total < PROBE_READ_LIMIT) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          total += value.length;
        }
        await reader.cancel().catch(() => {});
        head = Buffer.concat(chunks).subarray(0, PROBE_READ_LIMIT).toString('utf8');
      } else {
        head = await response.text();
      }
      if (
        !head
          .replace(/^\uFEFF/, '')
          .trimStart()
          .startsWith('#EXTM3U')
      )
        return null;
      return { text: head, url: response.url || url };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Returns null for an unknown bitrate, false when the first segment is dead. */
  private async probeSegment(url: string, duration: number | null): Promise<number | null | false> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const response = await this.fetcher(url, {
        signal: controller.signal,
        redirect: 'follow',
        headers: { range: 'bytes=0-0' },
      });
      const rawTotal =
        response.headers.get('content-range')?.split('/').at(-1) ?? response.headers.get('content-length');
      const total = rawTotal == null ? null : Number(rawTotal);
      await response.body?.cancel().catch(() => {});
      if (!response.ok) return false;
      if (total !== null && Number.isFinite(total) && total <= MIN_SEGMENT_BYTES) return false;
      if (!duration || total === null || !Number.isFinite(total) || total <= 0) return null;
      const kbps = Math.round((total * 8) / (duration * 1000));
      return kbps > 0 ? kbps : null;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Bounded concurrent probes; results align with the input drafts. */
  private async probeAll(drafts: LiveChannelDraft[]): Promise<Array<LiveProbe | null>> {
    const results: Array<LiveProbe | null> = new Array(drafts.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < drafts.length) {
        const index = next++;
        results[index] = await this.probe(drafts[index]!.url);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, drafts.length) }, () => worker()));
    return results;
  }

  /** Admin: the access configuration shape consumed by the permissions editor. */
  configuration(actor: MediaActorLike, id: string): { access: 'all' | 'restricted'; userIds: string[] } {
    this.admin(actor);
    this.accessibleSource(actor, id);
    const rows = this.db.all<{ user_id: string }>(
      'SELECT user_id FROM live_source_users WHERE source_id=? ORDER BY user_id',
      id,
    );
    return { access: this.accessibleSource(actor, id).access, userIds: rows.map((row) => row.user_id) };
  }

  channels(
    actor: MediaActorLike,
    q: { sourceId?: string; group?: string } = {},
  ): { items: LiveChannel[]; groups: string[] } {
    const sources = this.list(actor).map((source) => source.id);
    if (!sources.length) return { items: [], groups: [] };
    if (q.sourceId && !sources.includes(q.sourceId)) return { items: [], groups: [] };
    const clauses = [`c.source_id IN (${sources.map(() => '?').join(',')})`];
    const params: string[] = [...sources];
    if (q.sourceId && sources.includes(q.sourceId)) {
      clauses.push('c.source_id=?');
      params.push(q.sourceId);
    }
    if (q.group) {
      clauses.push('c."group"=?');
      params.push(q.group);
    }
    const items = this.db
      .all<ChannelRow>(
        `SELECT * FROM live_channels c WHERE ${clauses.join(' AND ')}
         ORDER BY CASE WHEN c.bitrate_kbps IS NULL THEN 1 ELSE 0 END, c.bitrate_kbps,
           CASE WHEN c.response_ms IS NULL THEN 1 ELSE 0 END, c.response_ms, c.position`,
        ...params,
      )
      .map((row) => this.toChannel(row));
    const groups = this.db
      .all<{ group: string }>(
        `SELECT c."group" FROM live_channels c WHERE c.source_id IN (${sources.map(() => '?').join(',')})
         GROUP BY c."group" ORDER BY MIN(c.position)`,
        ...sources,
      )
      .map((row) => row.group);
    return { items, groups };
  }

  /** Package-internal: throws unless the actor may see this channel (used by live playback sessions). */
  assertChannelVisible(actor: MediaActorLike, channelId: string): LiveChannelRow {
    const row = this.db.get<ChannelRow>(
      `SELECT c.* FROM live_channels c JOIN live_sources s ON s.id=c.source_id WHERE c.id=? AND
        (?='admin' OR s.access='all' OR EXISTS (SELECT 1 FROM live_source_users u
          WHERE u.source_id=s.id AND u.user_id=?))`,
      channelId,
      actor.role,
      actor.id,
    );
    if (!row) throw notFound('live channel not found');
    return row;
  }
}
