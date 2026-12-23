import { Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { nowSql, s, toInt } from '../common/helpers';

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += B32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function base32Decode(str: string): Buffer {
  const clean = str.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = B32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

@Injectable()
export class TotpService {
  private tableReady = false;

  constructor(private readonly prisma: PrismaService) {}

  private deriveKey(): Buffer {
    const secret =
      process.env.TOTP_ENC_SECRET ||
      process.env.FILE_SIGNING_SECRET ||
      process.env.DATABASE_URL ||
      'simita-totp-local-key';
    return createHash('sha256').update(`simita-totp-v1:${secret}`).digest();
  }

  private encryptSecret(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.deriveKey(), iv);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, enc]).toString('base64');
  }

  private decryptSecret(blob: string): string {
    const buf = Buffer.from(blob, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const data = buf.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', this.deriveKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  }

  private async ensureTable(): Promise<void> {
    if (this.tableReady) return;
    await this.prisma.dbExec(`
      CREATE TABLE IF NOT EXISTS user_totp (
        user_id VARCHAR(40) NOT NULL PRIMARY KEY,
        secret_enc TEXT NOT NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    this.tableReady = true;
  }

  generateSecret(): string {
    return base32Encode(randomBytes(20));
  }

  buildOtpAuthUri(secret: string, accountLabel: string, issuer = 'SIMITA RSUD Undata'): string {
    const encIssuer = encodeURIComponent(issuer);
    const encLabel = encodeURIComponent(`${issuer}:${accountLabel}`);
    return `otpauth://totp/${encLabel}?secret=${secret}&issuer=${encIssuer}&algorithm=SHA1&digits=6&period=30`;
  }

  hotp(secretBase32: string, counter: number): string {
    const key = base32Decode(secretBase32);
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(counter), 0);
    const digest = createHmac('sha1', key).update(msg).digest();
    const offset = digest[digest.length - 1] & 0x0f;
    const code =
      ((digest[offset] & 0x7f) << 24) |
      ((digest[offset + 1] & 0xff) << 16) |
      ((digest[offset + 2] & 0xff) << 8) |
      (digest[offset + 3] & 0xff);
    return String(code % 1_000_000).padStart(6, '0');
  }

  verifyCode(secretBase32: string, rawCode: unknown, window = 1): boolean {
    const code = s(rawCode).replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) return false;
    const step = Math.floor(Date.now() / 1000 / 30);
    for (let w = -window; w <= window; w++) {
      if (this.hotp(secretBase32, step + w) === code) {
        return true;
      }
    }
    return false;
  }

  async isEnabled(userId: string): Promise<boolean> {
    await this.ensureTable();
    const row = await this.prisma.dbOne('SELECT enabled FROM user_totp WHERE user_id = ?', [userId]);
    return Boolean(row && toInt(row.enabled) === 1);
  }

  async savePendingSecret(userId: string, secret: string): Promise<void> {
    await this.ensureTable();
    const now = nowSql();
    const enc = this.encryptSecret(secret);
    await this.prisma.dbExec(
      `INSERT INTO user_totp (user_id, secret_enc, enabled, created_at, updated_at)
       VALUES (?, ?, 0, ?, ?)
       ON DUPLICATE KEY UPDATE secret_enc = VALUES(secret_enc), enabled = 0, updated_at = VALUES(updated_at)`,
      [userId, enc, now, now],
    );
  }

  async verifyUserCode(userId: string, code: unknown): Promise<boolean> {
    await this.ensureTable();
    const row = await this.prisma.dbOne('SELECT secret_enc FROM user_totp WHERE user_id = ?', [userId]);
    if (!row || !s(row.secret_enc)) return false;
    try {
      const secret = this.decryptSecret(s(row.secret_enc));
      return this.verifyCode(secret, code);
    } catch {
      return false;
    }
  }

  async enable(userId: string): Promise<void> {
    await this.ensureTable();
    await this.prisma.dbUpdate('user_totp', { enabled: 1, updated_at: nowSql() }, 'user_id = ?', [userId]);
  }

  async disable(userId: string): Promise<void> {
    await this.ensureTable();
    await this.prisma.dbExec('DELETE FROM user_totp WHERE user_id = ?', [userId]);
  }
}
