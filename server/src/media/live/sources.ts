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
        logo TEXT, response_ms INTEGER, position INTEGER NOT NULL)`);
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
      this.db.transaction(() => {
        this.db.run('DELETE FROM live_channels WHERE source_id=?', id);
        drafts.forEach((draft, position) =>
          this.db.run(
            'INSERT INTO live_channels(id,source_id,name,url,"group",logo,response_ms,position) VALUES(?,?,?,?,?,?,?,?)',
            randomUUID(),
            id,
            draft.name,
            draft.url,
            draft.group,
            draft.logo,
            draft.responseMs,
            position,
          ),
        );
        this.db.run(
          'UPDATE live_sources SET last_refresh_at=?, last_refresh_ok=1, last_refresh_error=NULL, channel_count=?, updated_at=? WHERE id=?',
          now,
          drafts.length,
          now,
          id,
        );
      });
      return { channelCount: drafts.length };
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
         ORDER BY CASE WHEN c.response_ms IS NULL THEN 1 ELSE 0 END, c.response_ms, c.position`,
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
