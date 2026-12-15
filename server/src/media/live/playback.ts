import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { MediaDatabase } from '../read-database.ts';
import { unauthorized } from '../../lib/errors.ts';
import { DatabaseMediaAccounts } from '../accounts.ts';
import type { MediaAccounts } from '../accounts.ts';
import { LiveSources, type LiveChannelRow, type MediaActorLike } from './sources.ts';

const SESSION_TTL = 6 * 60 * 60 * 1000;
const CLEANUP_GRACE = 24 * 60 * 60 * 1000;

export interface LiveSessionView {
  id: string;
  partId: string;
  streamUrl: string;
  contentType: 'application/vnd.apple.mpegurl';
  expiresAt: number;
  position: 0;
  start: 0;
  end: null;
  revision: 0;
  live: true;
}

interface SessionRow {
  id: string;
  channel_id: string;
  user_id: string;
  token_hash: string;
  auth_version: number;
  expires_at: number;
}

/**
 * Ticket sessions for live channels, mirroring `media/playback.ts` semantics:
 * hashed tickets, per-user auth_version revocation, no renewals (a live
 * session is short-lived by nature).
 */
export class LivePlayback {
  constructor(
    private readonly db: MediaDatabase,
    private readonly sources: LiveSources,
    private readonly accounts: MediaAccounts = new DatabaseMediaAccounts(db),
  ) {
    db.transaction(() => {
      db.run(`CREATE TABLE IF NOT EXISTS live_sessions (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES live_channels(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        auth_version INTEGER NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`);
      db.run('CREATE INDEX IF NOT EXISTS live_sessions_expiry ON live_sessions(expires_at)');
    });
  }

  create(actor: MediaActorLike, channelId: string): LiveSessionView {
    const channel = this.sources.assertChannelVisible(actor, channelId);
    const user = this.accounts.get(actor.id);
    if (!user || user.disabled || user.media_enabled === 0) throw unauthorized();
    const now = Date.now();
    this.db.run('DELETE FROM live_sessions WHERE expires_at<?', now - CLEANUP_GRACE);
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    this.db.run(
      'INSERT INTO live_sessions(id,channel_id,user_id,token_hash,auth_version,created_at,expires_at) VALUES(?,?,?,?,?,?,?)',
      id,
      channel.id,
      actor.id,
      this.hash(token),
      user.auth_version,
      now,
      now + SESSION_TTL,
    );
    return {
      id,
      partId: `live:${channel.id}`,
      streamUrl: `/api/v1/media/streams/live/${id}?ticket=${token}`,
      contentType: 'application/vnd.apple.mpegurl',
      expiresAt: now + SESSION_TTL,
      position: 0,
      start: 0,
      end: null,
      revision: 0,
      live: true,
    };
  }

  authorizeStream(id: string, ticket: string): { actor: MediaActorLike; channel: LiveChannelRow } {
    const session = this.db.get<SessionRow>(
      'SELECT * FROM live_sessions WHERE id=? AND token_hash=?',
      id,
      this.hash(ticket),
    );
    if (!session || session.expires_at <= Date.now()) throw unauthorized('media ticket expired', 'MEDIA_TICKET');
    const user = this.accounts.get(session.user_id);
    if (!user || user.disabled || user.media_enabled === 0 || user.auth_version !== session.auth_version)
      throw unauthorized('media session revoked', 'MEDIA_TICKET');
    const channel = this.sources.assertChannelVisible({ id: user.id, role: user.role }, session.channel_id);
    return { actor: { id: user.id, role: user.role }, channel };
  }

  private hash(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }
}
