import { Injectable, Logger } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fail } from './app-error';

@Injectable()
export class SimgosCryptoService {
  private readonly logger = new Logger(SimgosCryptoService.name);

  private resolveKeyPath(): string {
    const envPath = (process.env.SIMGOS_KEY_PATH || '').trim();
    if (envPath !== '') {
      return path.resolve(envPath);
    }
    return path.resolve('D:/Xampp/simitrsudundata.key');
  }

  /**
   * Reads the 32-byte AES-256 key READ-ONLY when present.
   * Never modifies or overwrites an existing key file.
   */
  private getKey(allowCreateIfMissing = false): Buffer {
    const keyPath = this.resolveKeyPath();
    if (fs.existsSync(keyPath)) {
      const buf = fs.readFileSync(keyPath);
      if (buf.length === 32) {
        return buf;
      }
      fail(
        `Kunci enkripsi akun SIMGOS di "${keyPath}" tidak berukuran 32 byte (${buf.length} byte). Periksa SIMGOS_KEY_PATH.`,
      );
    }

    if (allowCreateIfMissing) {
      try {
        const dir = path.dirname(keyPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
        const key = randomBytes(32);
        fs.writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 });
        return key;
      } catch (err) {
        this.logger.warn(`Failed creating SIMGOS key at ${keyPath}: ${(err as Error).message}`);
      }
    }

    fail(
      `File kunci enkripsi SIMGOS tidak ditemukan di "${keyPath}". Salin simitrsudundata.key dari server produksi atau atur SIMGOS_KEY_PATH di .env.`,
    );
  }

  /**
   * Compatible 100% with includes/pic.php pic_encrypt_simgos_password:
   * base64(12-byte IV + 16-byte AuthTag + Ciphertext)
   */
  encryptPassword(plain: string): string {
    const key = this.getKey(true);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([iv, authTag, encrypted]).toString('base64');
  }

  /**
   * Compatible 100% with includes/pic.php pic_decrypt_simgos_password.
   * Returns a graceful warning (no HTTP 500) if the local development key
   * differs from the production key that encrypted older records in simita.sql.
   */
  decryptPassword(encryptedBase64: string): {
    ok: boolean;
    password: string;
    warning?: string;
  } {
    let payload: Buffer;
    try {
      payload = Buffer.from(encryptedBase64 || '', 'base64');
    } catch {
      return {
        ok: false,
        password: '',
        warning: 'Format data terenkripsi SIMGOS tidak valid.',
      };
    }

    if (payload.length < 28) {
      return {
        ok: false,
        password: '',
        warning: 'Data password SIMGOS tidak lengkap atau rusak.',
      };
    }

    let key: Buffer;
    try {
      key = this.getKey(false);
    } catch (err) {
      return {
        ok: false,
        password: '',
        warning: (err as Error).message,
      };
    }

    try {
      const iv = payload.subarray(0, 12);
      const tag = payload.subarray(12, 28);
      const ciphertext = payload.subarray(28);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
      ]).toString('utf8');
      return {
        ok: true,
        password: decrypted,
      };
    } catch {
      return {
        ok: false,
        password: '',
        warning:
          'Password lama tidak dapat didekripsi karena kunci SIMGOS lokal berbeda dengan kunci server produksi. Salin file simitrsudundata.key asli dari server produksi atau simpan password baru.',
      };
    }
  }
}
