import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.ts';
import { badRequest } from '../lib/errors.ts';
import type { BookDto, ShelfService } from './shelf.ts';

/**
 * Sync payload is deliberately small and append-only where possible (§4): the
 * server is the single source of truth and the client only renders and caches.
 *
 * Every record carries `updatedAt` and is stored per user, so a client that was
 * offline for a week can push its local changes and receive only what changed
 * on the server since `since`.
 */
/** Progress history: entries kept per book, and what still counts as reading on in one place. */
const HISTORY_KEEP = 50;
const HISTORY_SESSION_MS = 30 * 60 * 1000;
const HISTORY_JUMP = 0.05;
/**
 * Progress merge thresholds (进度协同设计 2026-12-16): a write within EPSILON of
 * the stored percentage is the same place; beyond REGRESSION it is a jump back
 * that needs evidence — a conscious user command or real dwell time — before it
 * may pull the current position back. A device whose restore failed and lands on
 * page one has neither, so its 0% can never wipe a real reading position again.
 */
export const PROGRESS_EPSILON = 0.005;
export const PROGRESS_REGRESSION = 0.05;
export const PROGRESS_DWELL_MIN_SECONDS = 120;
const SYNC_PAGE_SIZE = 5000;
const SYNC_STRING_LIMITS: Record<string, number> = {
  id: 16_384,
  bookId: 16_384,
  locator: 65_536,
  chapterTitle: 4096,
  device: 1024,
  type: 32,
  text: 1_048_576,
  comment: 1_048_576,
  color: 100,
  clientId: 128,
};

export interface ProgressRecord {
  bookId: string;
  /** Opaque locator: EPUB CFI, pagination index or PDF page. Client-defined. */
  locator: string;
  percentage: number;
  chapterTitle: string;
  device: string;
  updatedAt: number;
  /** Writing device's install id and its monotonic per-write sequence: replay detection. Older clients send neither. */
  clientId?: string;
  seq?: number;
  /** Active reading seconds this session at this position — the dwell evidence for a regression. */
  sessionSeconds?: number;
  /** A conscious user command (目录/笔记/进度历史/进度条/恢复弹窗); it regresses the current position freely. */
  explicit?: boolean;
  // The furthest watermark below is server-computed and appears on pull only; a pushed value is ignored.
  furthestPercentage?: number;
  furthestLocator?: string;
  furthestChapterTitle?: string;
  furthestDevice?: string;
  furthestAt?: number;
}

export interface NoteRecord {
  id: string;
  bookId: string;
  type: 'note' | 'highlight' | 'bookmark';
  locator: string;
  /** Selected text for highlights, empty for bookmarks. */
  text: string;
  /** Reader's own comment; left empty for highlights without a note. */
  comment: string;
  color: string;
  /**
   * The chapter the note was made in, as the reader saw it named. Optional on the way
   * in: a client that predates it sends none, and the stored value is then kept.
   */
  chapterTitle?: string;
  /** The reader's own labels. Optional on the way in, like `chapterTitle`. */
  tags?: string[];
  updatedAt: number;
  deleted: boolean;
}

export const NOTE_TAG_MAX_LENGTH = 32;
export const NOTE_TAGS_MAX = 10;

/**
 * Tags as one column: each tag on its own line, with a newline before the first and
 * after the last, so "has this tag" is `instr(tags, '\n' || ? || '\n')` and never
 * matches a tag that merely contains another. No tags is the empty string.
 */
export function encodeTags(tags: readonly string[]): string {
  const clean = [...new Set(tags.map((tag) => tag.replace(/\s+/g, ' ').trim()).filter(Boolean))];
  return clean.length ? `\n${clean.join('\n')}\n` : '';
}
export function decodeTags(stored: string): string[] {
  return stored.split('\n').filter(Boolean);
}

export interface SyncPushRequest {
  progress?: ProgressRecord[];
  notes?: NoteRecord[];
}

export interface SyncPullResult {
  serverTime: number;
  hasMore: boolean;
  progress: ProgressRecord[];
  notes: NoteRecord[];
}

export function validateSyncRecord(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw badRequest('sync records must be objects', 'BAD_PAYLOAD');
  const record = value as Record<string, unknown>;
  for (const [field, limit] of Object.entries(SYNC_STRING_LIMITS)) {
    const fieldValue = record[field];
    if (fieldValue !== undefined && (typeof fieldValue !== 'string' || fieldValue.length > limit))
      throw badRequest(`invalid ${field}`, 'BAD_PAYLOAD');
  }
  if (
    record.updatedAt !== undefined &&
    (typeof record.updatedAt !== 'number' || !Number.isSafeInteger(record.updatedAt) || record.updatedAt < 0)
  )
    throw badRequest('invalid updatedAt', 'BAD_PAYLOAD');
  if (
    record.seq !== undefined &&
    (typeof record.seq !== 'number' || !Number.isSafeInteger(record.seq) || record.seq < 0)
  )
    throw badRequest('invalid seq', 'BAD_PAYLOAD');
  if (
    record.sessionSeconds !== undefined &&
    (typeof record.sessionSeconds !== 'number' || !Number.isFinite(record.sessionSeconds) || record.sessionSeconds < 0)
  )
    throw badRequest('invalid sessionSeconds', 'BAD_PAYLOAD');
  if (record.explicit !== undefined && typeof record.explicit !== 'boolean')
    throw badRequest('invalid explicit', 'BAD_PAYLOAD');
  if (record.percentage !== undefined && (typeof record.percentage !== 'number' || !Number.isFinite(record.percentage)))
    throw badRequest('invalid percentage', 'BAD_PAYLOAD');
  if (record.deleted !== undefined && typeof record.deleted !== 'boolean')
    throw badRequest('invalid deleted', 'BAD_PAYLOAD');
  if (record.tags !== undefined) {
    const tags = record.tags;
    if (
      !Array.isArray(tags) ||
      tags.length > NOTE_TAGS_MAX ||
      tags.some((tag) => typeof tag !== 'string' || !tag.trim() || tag.trim().length > NOTE_TAG_MAX_LENGTH)
    ) {
      throw badRequest(
        `tags must be at most ${NOTE_TAGS_MAX} non-empty strings of at most ${NOTE_TAG_MAX_LENGTH} characters`,
        'BAD_PAYLOAD',
      );
    }
  }
}

/**
 * One row of the "继续阅读" strip: a whole book plus where the reader left off.
 *
 * It is a `BookDto` with the progress flattened onto it, and that is the *contract*
 * rather than a convenience. The client's `ContinueReadingItem extends Book`, so
 * the card is drawn from the same columns as the shelf's own grid and opens through
 * the same `openBook(book)` path — which reads `book.id`.
 *
 * It used to answer the progress row's own shape instead: `bookId` and `updatedAt`
 * where the card wanted `id` and `lastReadAt`. Nothing failed loudly — the card
 * rendered, because `title` and `coverUrl` happened to be spelled the same — and
 * tapping it called `openBook` with `{ id: undefined }`, i.e. `#/book/undefined`,
 * which 404s and is reported as "这本书不在书架上了". A field-name drift between
 * two hand-written types, with no request that ever contains the right name.
 */
export type ContinueReadingItem = BookDto & {
  percentage: number;
  chapterTitle: string;
  /** When the reader last turned a page here; `null` if progress was never pushed. */
  lastReadAt: number | null;
};

export class SyncService {
  constructor(
    private readonly db: Db,
    /**
     * The shelf's own DTO builder, injected rather than duplicated.
     *
     * This endpoint's whole job is "the shelf, ordered by recency of reading", so
     * a book it returns has to be byte-for-byte what `GET /books` would return for
     * the same row — overrides applied, `addedAt` resolved, cover URL built. A
     * second `SELECT` with its own column list is how the original drift happened.
     */
    private readonly shelf: ShelfService,
  ) {}

  /**
   * Merges a client batch. Progress conflicts resolve by content causality, not by
   * clock: forward writes win, backwards ones need evidence (see upsertProgress).
   * Notes stay last-writer-wins on updatedAt, which is correct there because each
   * device belongs to one reader: there is no editorial conflict to arbitrate.
   */
  push(userId: string, payload: SyncPushRequest): { accepted: number; rejected: number } {
    let accepted = 0;
    let rejected = 0;
    for (const item of [...(payload.progress ?? []), ...(payload.notes ?? [])]) validateSyncRecord(item);

    this.db.transaction(() => {
      for (const item of payload.progress ?? []) {
        if (
          !item ||
          typeof item.bookId !== 'string' ||
          !item.bookId ||
          !Number.isSafeInteger(item.updatedAt) ||
          item.updatedAt < 0
        ) {
          rejected += 1;
          continue;
        }
        if (this.upsertProgress(userId, item) === 'applied') accepted += 1;
      }
      for (const item of payload.notes ?? []) {
        if (!item || typeof item.bookId !== 'string' || !item.bookId || typeof item.id !== 'string' || !item.id) {
          rejected += 1;
          continue;
        }
        const owner = this.db.get<{ user_id: string; book_id: string }>(
          'SELECT user_id,book_id FROM notes WHERE id=?',
          item.id,
        );
        if (owner && (owner.user_id !== userId || owner.book_id !== item.bookId)) {
          rejected++;
          continue;
        }
        this.upsertNote(userId, item);
        accepted += 1;
      }
    });

    return { accepted, rejected };
  }

  /**
   * Merges one progress write (进度协同设计 2026-12-16). The furthest watermark is a
   * max-merge no write can pull back; the current position follows content causality
   * — forward regardless of the device clock, a small step back freely, a big jump
   * back only with evidence. A write that fails the gate still reaches the history
   * but counts in neither accepted nor rejected: it is normal operation, not an error.
   */
  private upsertProgress(userId: string, record: ProgressRecord): 'applied' | 'gate-dropped' {
    const percentage = clampPercentage(record.percentage);
    const stored = this.db.get<{
      percentage: number;
      updated_at: number;
      furthest_percentage: number;
      client_id: string;
      device_seq: number;
    }>(
      'SELECT percentage, updated_at, furthest_percentage, client_id, device_seq FROM reading_progress WHERE user_id = ? AND book_id = ?',
      userId,
      record.bookId,
    );

    if (!stored) {
      this.db.run(
        `INSERT INTO reading_progress (user_id, book_id, locator, percentage, chapter_title, device, updated_at,
           furthest_percentage, furthest_locator, furthest_chapter_title, furthest_device, furthest_at, client_id, device_seq)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        userId,
        record.bookId,
        record.locator ?? '',
        percentage,
        record.chapterTitle ?? '',
        record.device ?? '',
        record.updatedAt,
        percentage,
        record.locator ?? '',
        record.chapterTitle ?? '',
        record.device ?? '',
        Date.now(),
        record.clientId ?? '',
        record.seq ?? 0,
      );
      this.recordHistory(userId, record, percentage);
      return 'applied';
    }

    // Replay detection: the same device re-sending an older write. A conscious user
    // command (explicit) is never swallowed by it.
    if (
      record.explicit !== true &&
      !!record.clientId &&
      record.clientId === stored.client_id &&
      (record.seq ?? 0) <= stored.device_seq &&
      percentage <= stored.percentage
    ) {
      this.recordHistory(userId, record, percentage);
      return 'gate-dropped';
    }

    if (percentage > stored.furthest_percentage + PROGRESS_EPSILON) {
      this.db.run(
        `UPDATE reading_progress SET furthest_percentage = ?, furthest_locator = ?, furthest_chapter_title = ?,
           furthest_device = ?, furthest_at = ? WHERE user_id = ? AND book_id = ?`,
        percentage,
        record.locator ?? '',
        record.chapterTitle ?? '',
        record.device ?? '',
        Date.now(),
        userId,
        record.bookId,
      );
    }

    // A big regression without evidence is exactly what a device whose locator
    // restore failed looks like; drop it to the history and keep the reader's place.
    const delta = percentage - stored.percentage;
    const evidence = record.explicit === true || (record.sessionSeconds ?? 0) >= PROGRESS_DWELL_MIN_SECONDS;
    if (delta <= -PROGRESS_REGRESSION && !evidence) {
      this.recordHistory(userId, record, percentage);
      return 'gate-dropped';
    }
    // A clearly forward write ignores the device clock (a slow clock must not strand
    // a reader at an older page); a write to the same place is a tie that updatedAt
    // settles, so a stale resend from another device changes nothing.
    const forward = delta > PROGRESS_EPSILON || delta < -PROGRESS_EPSILON || record.updatedAt >= stored.updated_at;
    if (!forward) {
      this.recordHistory(userId, record, percentage);
      return 'gate-dropped';
    }

    this.db.run(
      `UPDATE reading_progress SET locator = ?, percentage = ?, chapter_title = ?, device = ?,
         updated_at = MAX(?, updated_at), client_id = ?, device_seq = ? WHERE user_id = ? AND book_id = ?`,
      record.locator ?? '',
      percentage,
      record.chapterTitle ?? '',
      record.device ?? '',
      record.updatedAt,
      // A client that omits its identity (older build, plain PUT) keeps the stored one.
      record.clientId !== undefined ? record.clientId : stored.client_id,
      record.seq !== undefined ? record.seq : stored.device_seq,
      userId,
      record.bookId,
    );
    this.recordHistory(userId, record, percentage);
    return 'applied';
  }

  /**
   * Adds a progress write to the book's history (schema: reading_progress_history).
   *
   * Reading on through one chapter on one device is one entry that moves forward,
   * not a row per page: the latest entry of the same device is updated when the
   * write is newer, in the same chapter, within 5% of it and within half an hour.
   * Anything else — another chapter, a jump, another device, a write that arrives
   * out of order — is a new entry, because those are exactly the places a reader may
   * want back. The newest 50 per book are kept.
   */
  private recordHistory(userId: string, record: ProgressRecord, percentage: number): void {
    const device = record.device ?? '',
      chapter = record.chapterTitle ?? '';
    const latest = this.db.get<{ id: number; chapter_title: string; percentage: number; updated_at: number }>(
      `SELECT id, chapter_title, percentage, updated_at FROM reading_progress_history
       WHERE user_id = ? AND book_id = ? AND device = ? ORDER BY updated_at DESC, id DESC LIMIT 1`,
      userId,
      record.bookId,
      device,
    );
    const continues =
      latest &&
      record.updatedAt >= latest.updated_at &&
      record.updatedAt - latest.updated_at <= HISTORY_SESSION_MS &&
      latest.chapter_title === chapter &&
      Math.abs(latest.percentage - percentage) < HISTORY_JUMP;
    if (continues) {
      this.db.run(
        'UPDATE reading_progress_history SET locator = ?, percentage = ?, updated_at = ? WHERE id = ?',
        record.locator ?? '',
        percentage,
        record.updatedAt,
        latest.id,
      );
      return;
    }
    this.db.run(
      `INSERT INTO reading_progress_history (user_id, book_id, locator, percentage, chapter_title, device, updated_at)
       VALUES (?,?,?,?,?,?,?)`,
      userId,
      record.bookId,
      record.locator ?? '',
      percentage,
      chapter,
      device,
      record.updatedAt,
    );
    this.db.run(
      `DELETE FROM reading_progress_history WHERE user_id = ? AND book_id = ? AND id NOT IN (
         SELECT id FROM reading_progress_history WHERE user_id = ? AND book_id = ?
         ORDER BY updated_at DESC, id DESC LIMIT ?)`,
      userId,
      record.bookId,
      userId,
      record.bookId,
      HISTORY_KEEP,
    );
  }

  /** The book's reading history, newest first. */
  progressHistory(userId: string, bookId: string, limit = 30): ProgressRecord[] {
    return this.db
      .all<{ locator: string; percentage: number; chapter_title: string; device: string; updated_at: number }>(
        `SELECT locator, percentage, chapter_title, device, updated_at FROM reading_progress_history
       WHERE user_id = ? AND book_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?`,
        userId,
        bookId,
        Math.max(1, Math.min(HISTORY_KEEP, limit)),
      )
      .map((row) => ({
        bookId,
        locator: row.locator,
        percentage: row.percentage,
        chapterTitle: row.chapter_title,
        device: row.device,
        updatedAt: row.updated_at,
      }));
  }

  private upsertNote(userId: string, record: NoteRecord): void {
    if (record.type && !['note', 'highlight', 'bookmark'].includes(record.type)) {
      throw badRequest(`unsupported note type: ${record.type}`, 'BAD_NOTE_TYPE');
    }
    // A client that predates chapter titles and tags sends neither. Its edit of the
    // comment must not wipe what a newer client stored, so a missing field means
    // "as it was", not "empty".
    const stored =
      record.chapterTitle === undefined || record.tags === undefined
        ? this.db.get<{ chapter_title: string; tags: string }>(
            'SELECT chapter_title, tags FROM notes WHERE id = ?',
            record.id,
          )
        : undefined;
    const chapterTitle = record.chapterTitle ?? stored?.chapter_title ?? '';
    const tags = record.tags ? encodeTags(record.tags) : (stored?.tags ?? '');
    this.db.run(
      `INSERT INTO notes (id, user_id, book_id, type, locator, text, comment, color, updated_at, deleted, chapter_title, tags)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         chapter_title = CASE WHEN excluded.updated_at >= notes.updated_at THEN excluded.chapter_title ELSE notes.chapter_title END,
         tags = CASE WHEN excluded.updated_at >= notes.updated_at THEN excluded.tags ELSE notes.tags END,
         type = CASE WHEN excluded.updated_at >= notes.updated_at THEN excluded.type ELSE notes.type END,
         locator = CASE WHEN excluded.updated_at >= notes.updated_at THEN excluded.locator ELSE notes.locator END,
         text = CASE WHEN excluded.updated_at >= notes.updated_at THEN excluded.text ELSE notes.text END,
         comment = CASE WHEN excluded.updated_at >= notes.updated_at THEN excluded.comment ELSE notes.comment END,
         color = CASE WHEN excluded.updated_at >= notes.updated_at THEN excluded.color ELSE notes.color END,
         deleted = CASE WHEN excluded.updated_at >= notes.updated_at THEN excluded.deleted ELSE notes.deleted END,
         updated_at = MAX(excluded.updated_at, notes.updated_at)
       WHERE notes.user_id = excluded.user_id AND notes.book_id = excluded.book_id`,
      record.id,
      userId,
      record.bookId,
      record.type ?? 'note',
      record.locator ?? '',
      record.text ?? '',
      record.comment ?? '',
      record.color ?? '',
      record.updatedAt ?? Date.now(),
      record.deleted ? 1 : 0,
      chapterTitle,
      tags,
    );
  }

  /** Everything changed strictly after `since`, for the client's catch-up. */
  pull(userId: string, since: number, bookId?: string, includeProgress = true): SyncPullResult {
    return this.db.transaction(() => this.pullPage(userId, since, bookId, includeProgress));
  }

  private pullPage(
    userId: string,
    since: number,
    bookId: string | undefined,
    includeProgress: boolean,
  ): SyncPullResult {
    this.db.run('UPDATE sync_clock SET revision = MAX(revision, ?) WHERE id = 1', Date.now());
    const watermark = this.db.get<{ revision: number }>('SELECT revision FROM sync_clock WHERE id = 1')!.revision;
    const progressRows = includeProgress
      ? this.db.all<{
          book_id: string;
          locator: string;
          percentage: number;
          chapter_title: string;
          device: string;
          updated_at: number;
          sync_revision: number;
          furthest_percentage: number;
          furthest_locator: string;
          furthest_chapter_title: string;
          furthest_device: string;
          furthest_at: number;
        }>(
          `SELECT book_id, locator, percentage, chapter_title, device, updated_at, sync_revision,
                  furthest_percentage, furthest_locator, furthest_chapter_title, furthest_device, furthest_at
       FROM reading_progress WHERE user_id = ? AND sync_revision > ? ${bookId ? 'AND book_id = ?' : ''}
       ORDER BY sync_revision ASC LIMIT ${SYNC_PAGE_SIZE + 1}`,
          ...(bookId ? [userId, since, bookId] : [userId, since]),
        )
      : [];

    const noteRows = this.db.all<{
      id: string;
      book_id: string;
      type: string;
      locator: string;
      text: string;
      comment: string;
      color: string;
      updated_at: number;
      deleted: number;
      sync_revision: number;
      chapter_title: string;
      tags: string;
    }>(
      `SELECT id, book_id, type, locator, text, comment, color, updated_at, deleted, sync_revision, chapter_title, tags
       FROM notes WHERE user_id = ? AND sync_revision > ? ${bookId ? 'AND book_id = ?' : ''}
       ORDER BY sync_revision ASC LIMIT ${SYNC_PAGE_SIZE + 1}`,
      ...(bookId ? [userId, since, bookId] : [userId, since]),
    );

    const revisions = [...progressRows, ...noteRows]
      .map((row) => row.sync_revision)
      .sort((left, right) => left - right);
    const hasMore = revisions.length > SYNC_PAGE_SIZE;
    const serverTime = hasMore ? revisions[SYNC_PAGE_SIZE - 1]! : Math.max(since, watermark);
    return {
      serverTime,
      hasMore,
      progress: progressRows
        .filter((row) => row.sync_revision <= serverTime)
        .map((row) => ({
          bookId: row.book_id,
          locator: row.locator,
          percentage: row.percentage,
          chapterTitle: row.chapter_title,
          device: row.device,
          updatedAt: row.updated_at,
          furthestPercentage: row.furthest_percentage,
          furthestLocator: row.furthest_locator,
          furthestChapterTitle: row.furthest_chapter_title,
          furthestDevice: row.furthest_device,
          furthestAt: row.furthest_at,
        })),
      notes: noteRows
        .filter((row) => row.sync_revision <= serverTime)
        .map((row) => ({
          id: row.id,
          bookId: row.book_id,
          type: row.type as NoteRecord['type'],
          locator: row.locator,
          text: row.text,
          comment: row.comment,
          color: row.color,
          chapterTitle: row.chapter_title,
          tags: decodeTags(row.tags),
          updatedAt: row.updated_at,
          deleted: row.deleted === 1,
        })),
    };
  }

  progressFor(userId: string, bookId: string): ProgressRecord | null {
    const row = this.db.get<{
      book_id: string;
      locator: string;
      percentage: number;
      chapter_title: string;
      device: string;
      updated_at: number;
      furthest_percentage: number;
      furthest_locator: string;
      furthest_chapter_title: string;
      furthest_device: string;
      furthest_at: number;
    }>(
      `SELECT book_id, locator, percentage, chapter_title, device, updated_at,
              furthest_percentage, furthest_locator, furthest_chapter_title, furthest_device, furthest_at
       FROM reading_progress WHERE user_id = ? AND book_id = ?`,
      userId,
      bookId,
    );
    if (!row) return null;
    return {
      bookId: row.book_id,
      locator: row.locator,
      percentage: row.percentage,
      chapterTitle: row.chapter_title,
      device: row.device,
      updatedAt: row.updated_at,
      furthestPercentage: row.furthest_percentage,
      furthestLocator: row.furthest_locator,
      furthestChapterTitle: row.furthest_chapter_title,
      furthestDevice: row.furthest_device,
      furthestAt: row.furthest_at,
    };
  }

  /**
   * Continue-reading list: newest progress first, as whole books.
   *
   * The ordering key is `reading_progress.updated_at` — "what did I read last",
   * which is the question the strip asks. Everything else about the row comes from
   * `ShelfService`, because the answer to "which book is this" has to be the same
   * answer the shelf gives: identical overrides, identical `addedAt`, identical
   * cover URL. See `ContinueReadingItem` for why that is the contract rather than
   * duplication.
   */
  recentlyRead(userId: string, limit = 20): ContinueReadingItem[] {
    /*
     * The visibility rule is `ShelfService.list`'s rule, character for character.
     *
     * This query used to say `ub.hidden = 0` and stop there, while the shelf said
     * `ub.hidden = 0 AND EXISTS (a live file)`. So a book whose file had been
     * deleted — or whose only copy was on a drive that was not plugged in — was
     * still *offered* here, and opening the card made `ShelfService.get` throw
     * `book not found`, which the shell reports as "这本书不在书架上了".
     *
     * That message is a lie in the one case it fires: the card was drawn by this
     * endpoint, two lines above the shelf's own grid. The two queries have to
     * select the same set, and the fix is to make them the same predicate rather
     * than to teach the client to pre-check — a pre-check would fix the message and
     * leave a card the reader cannot read.
     *
     * `hidden = 0` is still checked here as well as by the `JOIN`: `user_books` is
     * per user and `p.user_id` is the same user, so this is belt and braces, and it
     * keeps the predicate readable as "what the shelf would show".
     */
    const rows = this.db.all<{
      book_id: string;
      percentage: number;
      chapter_title: string;
      updated_at: number;
    }>(
      `SELECT p.book_id, p.percentage, p.chapter_title, p.updated_at
       FROM reading_progress p
       JOIN user_books ub ON ub.book_id = p.book_id AND ub.user_id = p.user_id
       WHERE p.user_id = ? AND ub.hidden = 0
         AND (EXISTS (SELECT 1 FROM book_files f WHERE f.book_id = p.book_id AND f.missing = 0)
              OR EXISTS (SELECT 1 FROM acquired_files a WHERE a.book_id = p.book_id)
              OR EXISTS (SELECT 1 FROM chapter_publications c WHERE c.book_id = p.book_id AND c.user_id = p.user_id))
       ORDER BY p.updated_at DESC LIMIT ?`,
      userId,
      limit,
    );
    /*
     * Read through `shelf.getMany` rather than re-selecting the book columns here.
     *
     * The old query joined `books` for `title`, `author` and `cover_path`, which
     * looks equivalent and is not: it skipped the manual-override layer, so a book
     * renamed in the library manager was still offered under its embedded title —
     * and it could not produce `manualFields` or `addedAt` at all, which is why the
     * client's type had to be widened to a `Book` while the response stayed narrow.
     *
     * A row that disappears between the two statements (a rescan mid-request) is
     * dropped rather than rendered, for the same reason the `EXISTS` is above:
     * offering a book the reader cannot open is the defect this endpoint had.
     */
    const byId = this.shelf.getMany(
      userId,
      rows.map((row) => row.book_id),
    );
    return rows.flatMap((row) => {
      const book = byId.get(row.book_id);
      if (!book) return [];
      return [
        {
          ...book,
          percentage: row.percentage,
          chapterTitle: row.chapter_title,
          lastReadAt: row.updated_at,
        },
      ];
    });
  }

  /** Client-generated note ids are accepted, but this keeps the API ergonomic. */
  static newNoteId(): string {
    return randomUUID();
  }
}

function clampPercentage(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
