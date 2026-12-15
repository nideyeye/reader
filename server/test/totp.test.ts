import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { Db } from '../src/db/index.ts';
import { UserService } from '../src/services/users.ts';
import { TotpService } from '../src/services/totp.ts';
import { buildApp } from '../src/http/app.ts';
import type { AppContext } from '../src/http/context.ts';
import type { AppConfig } from '../src/config/index.ts';

// Test-side RFC 4226/6238 implementation, written independently from the production
// one on purpose: a shared implementation would share its bugs.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of text.toUpperCase()) {
    const index = B32.indexOf(char);
    if (index < 0) continue;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}
function hotp(key: Buffer, counter: number): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', key).update(buf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const code =
    ((digest[offset]! & 0x7f) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
  return String(code % 1_000_000).padStart(6, '0');
}
const step = () => Math.floor(Date.now() / 30_000);
const isCode =
  (code: string) =>
  (err: unknown): boolean =>
    err instanceof Error && (err as { code?: string }).code === code;

async function fixtures() {
  const root = await mkdtemp(join(tmpdir(), 'reader-totp-'));
  await mkdir(join(root, 'data'));
  const config = {
    dataDir: join(root, 'data'),
    jwtSecret: 'isolated-totp-test-secret',
    accessTokenTtl: 604800,
    refreshTokenTtl: 31536000,
    logLevel: 'silent',
  } as unknown as AppConfig;
  const db = new Db(join(root, 'data', 'reader.db'));
  const users = new UserService(db, config);
  const totp = new TotpService(db, config);
  return { root, config, db, users, totp };
}

test('totp: setup→enable→authenticate with real window codes, replay guard, recovery codes, disable', async (t) => {
  const { root, db, users, totp } = await fixtures();
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  const { id: userId } = await users.create({ username: 'owner', password: 'password123' });

  // setup hands out a base32 secret and an otpauth URI carrying it; nothing is enabled yet.
  const { secret, otpauthUri } = totp.setup(userId);
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.ok(otpauthUri.includes(`secret=${secret}`));
  assert.match(otpauthUri, /^otpauth:\/\/totp\/reader:owner\?/);
  assert.equal(totp.isEnabled(userId), false);
  // A half-configured (enabled=0) row must not authenticate anything.
  await assert.rejects(() => totp.authenticate('owner', hotp(b32decode(secret), step())), isCode('BAD_CREDENTIALS'));

  const key = b32decode(secret);
  const right = hotp(key, step());
  const wrong = String((Number(right) + 1) % 1_000_000).padStart(6, '0');
  await assert.rejects(() => totp.enable(userId, wrong), isCode('INVALID_CODE'));

  // The next window's code is accepted too (±1 window tolerance). Enabling is a
  // security-sensitive change: auth_version is bumped and sessions revoked.
  db.run(
    `INSERT INTO refresh_tokens (id, user_id, token_hash, device, created_at, expires_at, revoked_at)
     VALUES (?,?,?,?,?,?,NULL)`,
    'rt-totp-1',
    userId,
    'dummy-hash',
    '',
    Date.now(),
    Date.now() + 1000,
  );
  const next = hotp(key, step() + 1);
  const recovery = await totp.enable(userId, next);
  assert.equal(recovery.length, 8);
  assert.match(recovery[0]!, /^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/);
  assert.equal(new Set(recovery).size, 8);
  assert.equal(totp.isEnabled(userId), true);
  assert.equal(db.get<{ v: number }>('SELECT auth_version AS v FROM users WHERE id=?', userId)!.v, 1);
  assert.equal(
    db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id=? AND revoked_at IS NOT NULL',
      userId,
    )!.n,
    1,
  );

  // enable() deliberately does NOT advance last_step: the code just typed at setup must
  // still work for the first real login, then be burned by the replay guard.
  const row = await totp.authenticate('owner', next);
  assert.equal(row.id, userId);
  await assert.rejects(() => totp.authenticate('owner', next), isCode('BAD_CREDENTIALS'));

  // Recovery codes: single use, tolerant of case and separators.
  await totp.authenticate('owner', recovery[1]!.toUpperCase().replaceAll('-', ''));
  await assert.rejects(() => totp.authenticate('owner', recovery[1]!), isCode('BAD_CREDENTIALS'));

  // Unknown users answer exactly like wrong codes (no enumeration, same error).
  await assert.rejects(() => totp.authenticate('ghost', hotp(key, step())), isCode('BAD_CREDENTIALS'));

  // Disabled accounts fail with ACCOUNT_DISABLED after a valid code.
  db.run('UPDATE user_totp SET last_step=0 WHERE user_id=?', userId);
  users.setDisabled(userId, true);
  await assert.rejects(() => totp.authenticate('owner', hotp(key, step())), isCode('ACCOUNT_DISABLED'));
  users.setDisabled(userId, false);

  // A corrupted encrypted secret fails closed: a valid code is rejected, not bypassed.
  db.run('UPDATE user_totp SET last_step=0, secret_encrypted=? WHERE user_id=?', 'v1:AAAA:AAAA:AAAA', userId);
  await assert.rejects(() => totp.authenticate('owner', hotp(key, step())), isCode('BAD_CREDENTIALS'));

  // Re-setup overwrites the broken row; disable requires the account password.
  const again = totp.setup(userId);
  assert.notEqual(again.secret, secret);
  const fresh = await totp.enable(userId, hotp(b32decode(again.secret), step()));
  assert.equal(fresh.length, 8);
  await assert.rejects(() => totp.disable(userId, 'not-the-password'), isCode('BAD_PASSWORD'));
  await totp.disable(userId, 'password123');
  assert.equal(totp.isEnabled(userId), false);
  // Password login semantics restored: no row, no second factor.
  await assert.rejects(() => totp.authenticate('owner', fresh[0]!), isCode('BAD_CREDENTIALS'));

  // adminReset is idempotent.
  totp.adminReset(userId);
  assert.equal(totp.isEnabled(userId), false);
});

test('totp: key material is lazily created in DATA_DIR and shared across instances', async (t) => {
  const { root, config, db, users, totp } = await fixtures();
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  const { id: userId } = await users.create({ username: 'owner', password: 'password123' });
  const { secret } = totp.setup(userId);
  // A second service instance (a restart) reads the same key file and can decrypt+verify
  // the secret the first instance wrote.
  const restarted = new TotpService(db, config);
  const codes = await restarted.enable(userId, hotp(b32decode(secret), step()));
  assert.equal(codes.length, 8);
  assert.equal(restarted.isEnabled(userId), true);
});

test('totp API: enroll, passwordless login, recovery, disable, admin reset, degradation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'reader-totp-api-'));
  await mkdir(join(root, 'data'));
  const config = {
    booksDir: join(root, 'books'),
    dataDir: join(root, 'data'),
    jwtSecret: 'isolated-totp-api-test-secret',
    accessTokenTtl: 604800,
    refreshTokenTtl: 31536000,
    logLevel: 'silent',
    corsOrigins: [],
    webDir: '',
    publicUrl: '',
  } as unknown as AppConfig;
  const db = new Db(join(root, 'data', 'reader.db'));
  const ctx = { db, config, users: new UserService(db, config) } as unknown as AppContext;
  const app = buildApp(ctx);
  t.after(async () => {
    await app.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  const postJson = (url: string, payload: unknown, token?: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      payload: JSON.stringify(payload),
    });

  // owner registers (first account = admin) and gets a session.
  const reg = await postJson('/api/v1/auth/register', { username: 'owner', password: 'password123' });
  assert.equal(reg.statusCode, 201);
  const owner = reg.json().session;
  const ownerHeaders = { authorization: 'Bearer ' + owner.accessToken };

  // Enrollment: setup hands out the secret; status reports not enabled yet.
  assert.equal((await app.inject({ url: '/api/v1/me/totp', headers: ownerHeaders })).json().enabled, false);
  const setupRes = await postJson('/api/v1/me/totp/setup', {}, owner.accessToken);
  assert.equal(setupRes.statusCode, 200);
  const { secret, otpauthUri } = setupRes.json();
  assert.ok(otpauthUri.includes(secret));
  const key = b32decode(secret);

  // Enabling with a valid current-window code returns 8 recovery codes, exactly once.
  const enableRes = await postJson('/api/v1/me/totp/enable', { code: hotp(key, step()) }, owner.accessToken);
  assert.equal(enableRes.statusCode, 200);
  const { recoveryCodes } = enableRes.json();
  assert.equal(recoveryCodes.length, 8);

  // Enabling revoked the pre-existing session (auth_version bump).
  assert.equal((await app.inject({ url: '/api/v1/auth/me', headers: ownerHeaders })).statusCode, 401);

  // The instance advertises 2FA support so a newer client can offer the authenticator
  // path only where the endpoint actually exists.
  assert.equal((await app.inject({ url: '/api/v1/instance' })).json().features.totp, true);

  // Password alone no longer signs in a 2FA-enabled account: challenge for the code.
  const pwBlocked = await postJson('/api/v1/auth/login', { username: 'owner', password: 'password123' });
  assert.equal(pwBlocked.statusCode, 401);
  assert.equal(pwBlocked.json().error.code, 'TOTP_REQUIRED');

  // Passwordless login: wrong code 401 BAD_CREDENTIALS (no distinct error for anything).
  const bad = await postJson('/api/v1/auth/login/totp', { username: 'owner', code: '000000' });
  assert.equal(bad.statusCode, 401);
  assert.equal(bad.json().error.code, 'BAD_CREDENTIALS');
  const usedCode = hotp(key, step());
  const good = await postJson('/api/v1/auth/login/totp', { username: 'owner', code: usedCode });
  assert.equal(good.statusCode, 200);
  const session = good.json();
  assert.equal(session.user.username, 'owner');
  assert.ok(session.refreshToken);
  assert.equal(
    (await app.inject({ url: '/api/v1/me/totp', headers: { authorization: 'Bearer ' + session.accessToken } })).json()
      .enabled,
    true,
  );

  // Replay of the same code inside its window is rejected; the next window's code works.
  assert.equal((await postJson('/api/v1/auth/login/totp', { username: 'owner', code: usedCode })).statusCode, 401);
  const nextWindow = await postJson('/api/v1/auth/login/totp', { username: 'owner', code: hotp(key, step() + 1) });
  assert.equal(nextWindow.statusCode, 200);

  // Recovery codes sign in without the authenticator; each works exactly once.
  const rec = await postJson('/api/v1/auth/login/totp', { username: 'owner', code: recoveryCodes[2]! });
  assert.equal(rec.statusCode, 200);
  assert.equal(
    (await postJson('/api/v1/auth/login/totp', { username: 'owner', code: recoveryCodes[2]! })).statusCode,
    401,
  );

  // Unknown users answer exactly like wrong codes (no username enumeration).
  const ghost = await postJson('/api/v1/auth/login/totp', { username: 'ghost', code: '123456' });
  assert.equal(ghost.statusCode, 401);
  assert.equal(ghost.json().error.code, 'BAD_CREDENTIALS');

  // Malformed bodies are 400, not 500.
  assert.equal((await postJson('/api/v1/auth/login/totp', { username: 'owner' })).statusCode, 400);

  // A member enrolls; the admin then resets their 2FA, and the password signs in again directly.
  const adminHeaders = session.accessToken;
  const member = await postJson('/api/v1/admin/users', { username: 'member1', password: 'password123' }, adminHeaders);
  assert.equal(member.statusCode, 201);
  const memberLogin = await postJson('/api/v1/auth/login', { username: 'member1', password: 'password123' });
  const memberToken = memberLogin.json().accessToken;
  const memberSetup = await postJson('/api/v1/me/totp/setup', {}, memberToken);
  const memberSecret = memberSetup.json().secret;
  const memberEnable = await postJson(
    '/api/v1/me/totp/enable',
    { code: hotp(b32decode(memberSecret), step()) },
    memberToken,
  );
  assert.equal(memberEnable.statusCode, 200);
  // The member's password is likewise gated by their enrollment.
  assert.equal(
    (await postJson('/api/v1/auth/login', { username: 'member1', password: 'password123' })).json().error.code,
    'TOTP_REQUIRED',
  );
  const resetRes = await postJson(
    '/api/v1/admin/users/' + memberLogin.json().user.id + '/totp/reset',
    {},
    session.accessToken,
  );
  assert.equal(resetRes.statusCode, 200);
  assert.equal(
    (await postJson('/api/v1/auth/login', { username: 'member1', password: 'password123' })).statusCode,
    200,
  );
  // Resetting an account without 2FA stays a 200 no-op.
  assert.equal(
    (await postJson('/api/v1/admin/users/' + memberLogin.json().user.id + '/totp/reset', {}, session.accessToken))
      .statusCode,
    200,
  );

  // Non-admins cannot reset anyone's 2FA.
  const memberAfterReset = await postJson('/api/v1/auth/login', { username: 'member1', password: 'password123' });
  const denied = await postJson(
    '/api/v1/admin/users/' + session.user.id + '/totp/reset',
    {},
    memberAfterReset.json().accessToken,
  );
  assert.equal(denied.statusCode, 403);

  // Lost totp.key (a restart after the key file vanished): TOTP fails closed, recovery
  // codes still work, so the account is never locked out.
  await rm(join(root, 'data', 'totp.key'));
  ctx.totp = new TotpService(db, config);
  assert.equal(
    (await postJson('/api/v1/auth/login/totp', { username: 'owner', code: hotp(key, step()) })).statusCode,
    401,
  );
  const saved = await postJson('/api/v1/auth/login/totp', { username: 'owner', code: recoveryCodes[3]! });
  assert.equal(saved.statusCode, 200);

  // Disabling 2FA takes the account password and restores single-factor login. A wrong
  // password is a 400, not a 401: the session is fine, only the confirmation was wrong,
  // and a 401 would make the web client sign the reader out over a typo.
  const ownerAgain = saved.json().accessToken;
  assert.equal((await postJson('/api/v1/me/totp/disable', { password: 'wrong' }, ownerAgain)).statusCode, 400);
  assert.equal((await postJson('/api/v1/me/totp/disable', { password: 'password123' }, ownerAgain)).statusCode, 200);
  assert.equal((await postJson('/api/v1/auth/login', { username: 'owner', password: 'password123' })).statusCode, 200);
});
