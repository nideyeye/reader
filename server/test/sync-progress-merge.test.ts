import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../src/db/index.ts';
import { PROGRESS_FURTHEST_BACKFILL_SQL } from '../src/db/schema.ts';
import { ShelfService } from '../src/services/shelf.ts';
import { SyncService } from '../src/services/sync.ts';

function seed(db: Pick<Db, 'run'>): void {
  db.run(
    "INSERT INTO users(id,username,password_hash,role,created_at,updated_at) VALUES('user','reader','unused','member',1,1),('other','other','unused','member',1,1)",
  );
  db.run(
    "INSERT INTO books(id,content_hash,format,created_at,updated_at) VALUES('book','hash','txt',1,1),('second','second','txt',1,1)",
  );
}

function progress(bookId = 'book', updatedAt = 1) {
  return { bookId, updatedAt, locator: 'chapter1', percentage: 0.5, chapterTitle: 'one', device: 'phone' };
}

test('furthest backfill converges and is idempotent', () => {
  const db = new Db(':memory:');
  seed(db);
  db.run(
    `INSERT INTO reading_progress(user_id,book_id,locator,percentage,chapter_title,device,updated_at)
     VALUES('user','book','ch5',0.8,'five','phone',1000)`,
  );
  db.run(PROGRESS_FURTHEST_BACKFILL_SQL);
  db.run(PROGRESS_FURTHEST_BACKFILL_SQL); // 幂等：每次启动都会重跑
  const row = db.get<{ furthest_percentage: number; furthest_locator: string; furthest_at: number }>(
    'SELECT furthest_percentage, furthest_locator, furthest_at FROM reading_progress',
  );
  assert.equal(row!.furthest_percentage, 0.8);
  assert.equal(row!.furthest_locator, 'ch5');
  assert.equal(row!.furthest_at, 1000);
});

test('furthest update bumps sync_revision so other devices pull it', () => {
  const db = new Db(':memory:');
  seed(db);
  const sync = new SyncService(db, new ShelfService(db));
  sync.push('user', { progress: [progress('book', 1000)] });
  const before = sync.pull('user', 0);
  db.run(
    "UPDATE reading_progress SET furthest_percentage = 0.9, furthest_locator = 'ch9' WHERE user_id='user' AND book_id='book'",
  );
  const after = sync.pull('user', before.serverTime);
  assert.equal(after.progress.length, 1); // 触发器已因 furthest 列更新而 bump revision
});
