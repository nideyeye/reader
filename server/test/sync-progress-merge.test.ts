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

function makeSync() {
  const db = new Db(':memory:');
  seed(db);
  return { db, sync: new SyncService(db, new ShelfService(db)) };
}

const pct = (sync: SyncService) => sync.progressFor('user', 'book')!;

test('forward write accepted regardless of device clock', () => {
  const { sync } = makeSync();
  // 存量 current updatedAt=2000；新写入 percentage 更高但 updatedAt=1000
  sync.push('user', { progress: [{ ...progress('book', 2000) }] });
  sync.push('user', { progress: [{ ...progress('book', 1000), percentage: 0.9 }] });
  assert.equal(pct(sync).percentage, 0.9);
});

test('gate: big regression without evidence keeps current, records history', () => {
  const { db, sync } = makeSync();
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8 }] });
  sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.01 }] });
  const row = pct(sync);
  assert.equal(row.percentage, 0.8); // current 不动
  assert.equal(row.updatedAt, 2000); // 行未更新
  const history = db.all("SELECT * FROM reading_progress_history WHERE user_id='user' AND book_id='book'");
  assert.ok(history.length >= 2); // 拒绝的写入仍在历史
});

test('gate: big regression with dwell evidence accepted, furthest untouched', () => {
  const { sync } = makeSync();
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8 }] });
  sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.2, sessionSeconds: 130 }] });
  assert.equal(pct(sync).percentage, 0.2);
  assert.equal(pct(sync).furthestPercentage, 0.8);
});

test('gate: explicit regression accepted', () => {
  const { sync } = makeSync();
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8 }] });
  sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.2, explicit: true }] });
  assert.equal(pct(sync).percentage, 0.2);
});

test('small step back accepted without evidence', () => {
  const { sync } = makeSync();
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8 }] });
  sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.76 }] });
  assert.equal(pct(sync).percentage, 0.76);
});

test('furthest is the max across devices and never decreases', () => {
  const { sync } = makeSync();
  sync.push('user', { progress: [{ ...progress('book', 1000), percentage: 0.8 }] });
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.3 }] });
  sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.95 }] });
  const row = pct(sync);
  assert.equal(row.furthestPercentage, 0.95);
  assert.equal(row.percentage, 0.95);
});

test('replay: same clientId older seq with lower-or-equal percentage dropped', () => {
  const { db, sync } = makeSync();
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8, clientId: 'c1', seq: 5 }] });
  sync.push('user', { progress: [{ ...progress('book', 1000), percentage: 0.6, clientId: 'c1', seq: 3 }] });
  assert.equal(pct(sync).percentage, 0.8);
  assert.equal(pct(sync).deviceSeq ?? undefined, undefined); // seq 不出现在出参
  const stored = db.get<{ device_seq: number }>('SELECT device_seq FROM reading_progress');
  assert.equal(stored!.device_seq, 5); // device_seq 未回退
});

test('explicit bypasses replay detection', () => {
  const { sync } = makeSync();
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8, clientId: 'c1', seq: 5 }] });
  sync.push('user', {
    progress: [{ ...progress('book', 3000), percentage: 0.2, clientId: 'c1', seq: 3, explicit: true }],
  });
  assert.equal(pct(sync).percentage, 0.2);
});

test('gate-dropped writes count in neither accepted nor rejected', () => {
  const { sync } = makeSync();
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8 }] });
  const result = sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.01 }] });
  assert.equal(result.accepted, 0);
  assert.equal(result.rejected, 0);
});

test('old client (no evidence fields) regression is gate-dropped, forward works', () => {
  const { sync } = makeSync();
  sync.push('user', { progress: [{ ...progress('book', 2000), percentage: 0.8 }] });
  assert.equal(sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.01 }] }).accepted, 0);
  assert.equal(sync.push('user', { progress: [{ ...progress('book', 3000), percentage: 0.85 }] }).accepted, 1);
});

test('pull and progressFor expose furthest fields', () => {
  const { sync } = makeSync();
  sync.push('user', { progress: [{ ...progress('book', 1000), percentage: 0.8 }] });
  const pulled = sync.pull('user', 0).progress[0]!;
  assert.equal(pulled.furthestPercentage, 0.8);
  assert.equal(sync.progressFor('user', 'book')!.furthestLocator, 'chapter1');
});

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
