import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db/index.ts';
import type { AppConfig } from '../config/index.ts';
import { badRequest, forbidden, unauthorized } from '../lib/errors.ts';
import { verifyPassword } from './passwords.ts';
import { AuthWorkLimiter } from './auth-limits.ts';
import type { UserRow } from './users.ts';

/**
 * Two-step verification (TOTP, RFC 6238) — zero new dependencies on purpose, matching
 * the scrypt decision in passwords.ts: node:crypto covers HMAC-SHA1 and AES-GCM.
 *
 * A TOTP secret must be recoverable to verify codes, so unlike refresh tokens it cannot
 * be stored as a hash. It is stored AES-256-GCM-encrypted under a key that lives in
 * DATA_DIR/totp.key (or READER_TOTP_SECRET), keeping a leaked database backup from also
 * leaking every account's second factor. Recovery-code hashes need no key, so a lost
 * totp.key degrades to "codes rejected, recovery codes still work" — fail closed, never
 * bypassed (see decryptSecret).
 */

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const DUMMY_HMAC_KEY = Buffer.alloc(20, 7);
const RECOVERY_CODE_COUNT = 8;

interface TotpRow {
  user_id: string;
  secret_encrypted: string;
  enabled: number;
  recovery_hashes: string;
  last_step: number;
  created_at: number;
  confirmed_at: number | null;
}

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of text.toUpperCase()) {
    const index = B32_ALPHABET.indexOf(char);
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

/** RFC 4226 HMAC-SHA1 HOTP, the primitive TOTP (RFC 6238) is built on. */
function hotp(key: Buffer, counter: number): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', key).update(buf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const code =
    ((digest[offset]! & 0x7f) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
  return String(code % 1_000_000).padStart(6, '0');
}

/**
 * Returns the step of the matching window (±1 tolerance for clock drift), or null.
 * Steps at or below `lastStep` are rejected, which burns each code for its whole
 * lifetime and blocks replay of a just-used code inside the same window.
 */
function matchStep(key: Buffer, code: string, lastStep: number): number | null {
  const now = Math.floor(Date.now() / 30_000);
  for (const candidate of [now - 1, now, now + 1]) {
    if (candidate <= lastStep) continue;
    const expected = Buffer.from(hotp(key, candidate));
    if (expected.length === code.length && timingSafeEqual(expected, Buffer.from(code))) return candidate;
  }
  return null;
}

function recoveryCode(): string {
  const raw = randomBytes(6).toString('hex');
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function normalizeRecovery(input: string): string {
  return input.toLowerCase().replace(/[^0-9a-z]/g, '');
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export class TotpService {
  private readonly passwordWork = new AuthWorkLimiter();
  private aesKey: Buffer | null = null;

  constructor(
    private readonly db: Db,
    private readonly config: AppConfig,
  ) {}

  isEnabled(userId: string): boolean {
    const row = this.db.get<{ enabled: number }>('SELECT enabled FROM user_totp WHERE user_id = ?', userId);
    return row?.enabled === 1;
  }

  /** Starts (or restarts) enrollment: a fresh secret, not yet enabled. */
  setup(userId: string): { secret: string; otpauthUri: string } {
    const secret = base32Encode(randomBytes(20));
    this.db.run(
      `INSERT INTO user_totp (user_id, secret_encrypted, enabled, recovery_hashes, last_step, created_at, confirmed_at)
       VALUES (?,?,0,'[]',0,?,NULL)
       ON CONFLICT(user_id) DO UPDATE SET
         secret_encrypted=excluded.secret_encrypted, enabled=0, recovery_hashes='[]',
         last_step=0, created_at=excluded.created_at, confirmed_at=NULL`,
      userId,
      this.encryptSecret(userId, secret),
      Date.now(),
    );
    const user = this.db.get<{ username: string }>('SELECT username FROM users WHERE id = ?', userId);
    const label = `reader:${encodeURIComponent(user?.username ?? userId)}`;
    return {
      secret,
      otpauthUri: `otpauth://totp/${label}?secret=${secret}&issuer=reader&algorithm=SHA1&digits=6&period=30`,
    };
  }

  /** Confirms enrollment with one valid code; returns recovery codes, shown exactly once. */
  async enable(userId: string, code: string): Promise<string[]> {
    const row = this.db.get<TotpRow>('SELECT * FROM user_totp WHERE user_id = ?', userId);
    if (!row || row.enabled === 1) throw badRequest('invalid code', 'INVALID_CODE');
    const secret = this.decryptSecret(userId, row.secret_encrypted);
    const normalized = code.replace(/\s+/g, '');
    if (!secret || !/^\d{6}$/.test(normalized)) throw badRequest('invalid code', 'INVALID_CODE');
    if (matchStep(base32Decode(secret), normalized, row.last_step) === null)
      throw badRequest('invalid code', 'INVALID_CODE');
    // enable() does not advance last_step on purpose: the code the reader just typed must
    // still work for their first real login, or the feature looks broken out of the box.
    const recovery = Array.from({ length: RECOVERY_CODE_COUNT }, recoveryCode);
    this.db.run(
      'UPDATE user_totp SET enabled=1, recovery_hashes=?, confirmed_at=? WHERE user_id=?',
      JSON.stringify(recovery.map((c) => sha256Hex(normalizeRecovery(c)))),
      Date.now(),
      userId,
    );
    this.bumpAndRevoke(userId);
    return recovery;
  }

  /** Turns 2FA back off; the account password is the authority for that. */
  async disable(userId: string, password: string): Promise<void> {
    const user = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
    const ok = user && (await this.passwordWork.run(() => verifyPassword(password, user.password_hash)));
    // 400, not 401: this is a confirmation form inside an authenticated page. A 401 here
    // would make the client drop the session over a typo.
    if (!user || !ok) throw badRequest('current password is incorrect', 'BAD_PASSWORD');
    this.db.run('DELETE FROM user_totp WHERE user_id = ?', userId);
    this.bumpAndRevoke(userId);
  }

  /** Admin lifeline: clears 2FA so the account can sign in with its password again. Idempotent. */
  adminReset(userId: string): void {
    if (!this.db.get<{ user_id: string }>('SELECT user_id FROM user_totp WHERE user_id = ?', userId)) return;
    this.db.run('DELETE FROM user_totp WHERE user_id = ?', userId);
    this.bumpAndRevoke(userId);
  }

  /**
   * Passwordless sign-in: a valid TOTP code (any window ±1, not yet used) or a recovery
   * code authenticates the account. Returns the user row; session issuance stays with
   * UserService so the signing path has exactly one implementation.
   */
  async authenticate(username: string, code: string): Promise<UserRow> {
    const trimmed = username.trim();
    const user = this.db.get<UserRow>('SELECT * FROM users WHERE username = ? COLLATE NOCASE', trimmed);
    const row = user ? this.db.get<TotpRow>('SELECT * FROM user_totp WHERE user_id = ?', user.id) : undefined;
    const normalized = code.replace(/\s+/g, '');
    if (!user || !row || row.enabled !== 1) {
      // Same-shaped work for missing users so timing cannot enumerate usernames.
      createHmac('sha1', DUMMY_HMAC_KEY).update(Buffer.from(normalized)).digest();
      throw unauthorized('invalid username or code', 'BAD_CREDENTIALS');
    }
    if (/^\d{6}$/.test(normalized)) {
      const secret = this.decryptSecret(user.id, row.secret_encrypted);
      const step = secret ? matchStep(base32Decode(secret), normalized, row.last_step) : null;
      if (step === null) throw unauthorized('invalid username or code', 'BAD_CREDENTIALS');
      this.db.run('UPDATE user_totp SET last_step = ? WHERE user_id = ?', step, user.id);
    } else {
      const remaining = JSON.parse(row.recovery_hashes) as string[];
      const index = remaining.indexOf(sha256Hex(normalizeRecovery(normalized)));
      if (index < 0) throw unauthorized('invalid username or code', 'BAD_CREDENTIALS');
      remaining.splice(index, 1);
      this.db.run('UPDATE user_totp SET recovery_hashes = ? WHERE user_id = ?', JSON.stringify(remaining), user.id);
    }
    if (user.disabled === 1) throw forbidden('account disabled', 'ACCOUNT_DISABLED');
    return user;
  }

  /** A security-sensitive 2FA change invalidates every existing session (changePassword semantics). */
  private bumpAndRevoke(userId: string): void {
    this.db.run('UPDATE users SET auth_version = auth_version + 1, updated_at = ? WHERE id = ?', Date.now(), userId);
    this.db.run(
      'UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
      Date.now(),
      userId,
    );
  }

  private encryptSecret(userId: string, secret: string): string {
    const key = this.loadKey(true)!;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    // AAD binds the ciphertext to its account: a row cannot be swapped between users.
    cipher.setAAD(Buffer.from(userId, 'utf8'));
    const ct = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return `v1:${nonce.toString('base64')}:${ct.toString('base64')}:${cipher.getAuthTag().toString('base64')}`;
  }

  private decryptSecret(userId: string, stored: string): string | null {
    try {
      const [version, nonceB64, ctB64, tagB64] = stored.split(':');
      if (version !== 'v1' || !nonceB64 || !ctB64 || !tagB64) return null;
      const key = this.loadKey(false);
      if (!key) return null;
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonceB64, 'base64'));
      decipher.setAAD(Buffer.from(userId, 'utf8'));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      // Wrong key, tampered ciphertext, malformed record: fail closed, never bypass.
      return null;
    }
  }

  /**
   * The AES key for secret storage: READER_TOTP_SECRET, or DATA_DIR/totp.key (created on
   * first setup). Loaded lazily so constructing the service stays side-effect-free and
   * a missing key only fails the paths that truly need it — verification fails closed,
   * recovery codes keep working, and EACCES on the setup path surfaces to that request.
   */
  private loadKey(create: boolean): Buffer | null {
    if (this.aesKey) return this.aesKey;
    const fromEnv = process.env.READER_TOTP_SECRET;
    if (fromEnv && fromEnv.length >= 16) {
      this.aesKey = createHash('sha256').update(fromEnv).digest();
      return this.aesKey;
    }
    const path = join(this.config.dataDir, 'totp.key');
    try {
      if (existsSync(path)) {
        const existing = readFileSync(path, 'utf8').trim();
        if (existing.length >= 16) {
          this.aesKey = createHash('sha256').update(existing).digest();
          return this.aesKey;
        }
      }
      if (!create) return null;
      const generated = randomBytes(48).toString('base64url');
      writeFileSync(path, generated, { mode: 0o600 });
      this.aesKey = createHash('sha256').update(generated).digest();
      return this.aesKey;
    } catch (err) {
      if (!create && (err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }
}
