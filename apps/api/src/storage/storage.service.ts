import { Injectable } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import sharp from 'sharp';
import { PrismaService } from '../prisma/prisma.service';
import { fail } from '../common/app-error';
import {
  nowCompactStamp,
  nowDiskStamp,
  nowSql,
  randomHex,
  s,
  sanitizeName,
} from '../common/helpers';
import { getRequestContext } from '../common/request-context';

export interface CheckedFile {
  name: string;
  bytes: Buffer;
  mime: string;
}

export interface StoredFileDto {
  nama: string;
  tipe: string;
  kb: number;
  fileId: string;
  url: string;
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  txt: 'text/plain',
  mp4: 'video/mp4',
};

function detectMagicMime(buf: Buffer): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return 'image/png';
  }
  if (buf.length >= 6 && buf.subarray(0, 4).toString('ascii') === 'GIF8') {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  return null;
}

@Injectable()
export class StorageService {
  constructor(private readonly prisma: PrismaService) {}

  uploadBaseDir(): string {
    const rawDir =
      (process.env.UPLOAD_DIR || '').trim() ||
      path.resolve(process.cwd(), '../../storage/uploads');
    const dir = path.resolve(rawDir);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  }

  sessionTtl(): number {
    const ttl = Number(process.env.SESSION_TTL || 21600);
    return Number.isFinite(ttl) && ttl >= 60 ? Math.trunc(ttl) : 21600;
  }

  fileAccessSignature(fileId: string, userId: string, expires: number): string {
    const secret =
      (process.env.FILE_SIGNING_SECRET || '').trim() ||
      (process.env.DATABASE_URL || 'simita-file-secret');
    const key = createHash('sha256')
      .update(`file-access\0${secret}`)
      .digest();
    return createHmac('sha256', key)
      .update(`${fileId}\n${userId}\n${expires}`)
      .digest('hex');
  }

  verifyFileAccessSignature(
    fileId: string,
    userId: string,
    expires: number,
    signature: string,
  ): boolean {
    if (!fileId || !userId || !signature || !Number.isFinite(expires)) {
      return false;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const maxExpiry = nowSec + this.sessionTtl() + 60;
    if (expires < nowSec || expires > maxExpiry) {
      return false;
    }
    const expected = this.fileAccessSignature(fileId, userId, expires);
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  fileUrl(fileId: string, explicitUserId?: string): string {
    const baseUrl = `/api/files/${encodeURIComponent(fileId)}`;
    const ctxUserId = explicitUserId || getRequestContext().user?.id || '';
    if (!ctxUserId) {
      return baseUrl;
    }
    const expires = Math.floor(Date.now() / 1000) + this.sessionTtl();
    const sig = this.fileAccessSignature(fileId, ctxUserId, expires);
    return `${baseUrl}?u=${encodeURIComponent(ctxUserId)}&e=${expires}&s=${sig}`;
  }

  allowedExtensions(cfg: Record<string, string>): string[] {
    const raw =
      s(cfg.EKSTENSI_DIIZINKAN) ||
      'jpg,jpeg,png,gif,webp,pdf,doc,docx,xls,xlsx,csv,txt,mp4';
    return raw
      .toLowerCase()
      .split(',')
      .map((p) => p.trim().replace(/^\.+/, ''))
      .filter(Boolean);
  }

  checkBase64File(cfg: Record<string, string>, file: unknown): CheckedFile {
    if (!file || typeof file !== 'object') {
      fail('Berkas kosong.');
    }
    const f = file as Record<string, unknown>;
    const rawB64 = String(f.base64 ?? '').trim();
    if (!rawB64) {
      fail('Berkas kosong.');
    }
    const cleanB64 = rawB64.includes(',') ? rawB64.split(',').pop() || '' : rawB64;
    const bytes = Buffer.from(cleanB64, 'base64');
    return this.checkBufferFile(cfg, {
      name: String(f.name ?? 'bukti'),
      mimeType: String(f.mimeType ?? ''),
      bytes,
    });
  }

  checkBufferFile(
    cfg: Record<string, string>,
    input: { name: string; mimeType?: string; bytes: Buffer },
  ): CheckedFile {
    if (!input.bytes || input.bytes.length === 0) {
      fail('Berkas kosong.');
    }
    let name = sanitizeName(input.name || 'bukti');
    if (!name) name = 'bukti';
    const ext = path.extname(name).replace(/^\./, '').toLowerCase();
    const allowed = this.allowedExtensions(cfg);
    if (allowed.length > 0 && !allowed.includes(ext)) {
      fail(`Ekstensi .${ext} tidak diizinkan. Diizinkan: ${allowed.join(', ')}`);
    }

    const maxMb = Number(cfg.MAX_FILE_MB || 10) || 10;
    const maxBytes = Math.trunc(maxMb * 1024 * 1024);
    if (input.bytes.length > maxBytes) {
      fail(`Ukuran berkas melebihi batas ${maxMb} MB.`);
    }

    let mime = s(input.mimeType);
    const detected = detectMagicMime(input.bytes);
    if (detected) {
      if (!mime || mime === 'application/octet-stream' || detected.startsWith('image/')) {
        mime = detected;
      }
    }
    if (!mime || mime === 'application/octet-stream') {
      mime = MIME_BY_EXT[ext] || 'application/octet-stream';
    }

    return { name, bytes: input.bytes, mime };
  }

  /**
   * Optional sharp compression for uploaded photos when requested.
   */
  async compressImageIfNeeded(
    chk: CheckedFile,
    maxDimension = 1600,
    quality = 82,
  ): Promise<CheckedFile> {
    if (!chk.mime.startsWith('image/') || chk.mime === 'image/gif') {
      return chk;
    }
    try {
      const meta = await sharp(chk.bytes).metadata();
      if (
        (meta.width && meta.width > maxDimension) ||
        (meta.height && meta.height > maxDimension) ||
        chk.bytes.length > 1_200_000
      ) {
        const compressed = await sharp(chk.bytes)
          .rotate()
          .resize(maxDimension, maxDimension, {
            fit: 'inside',
            withoutEnlargement: true,
          })
          .flatten({ background: '#ffffff' })
          .jpeg({ quality, mozjpeg: true })
          .toBuffer();
        const baseName = chk.name.replace(/\.[^.]+$/, '');
        return {
          name: `${baseName}.jpg`,
          bytes: compressed,
          mime: 'image/jpeg',
        };
      }
    } catch {
      // Keep original buffer if sharp cannot decode non-standard image
    }
    return chk;
  }

  async storeUploadedFile(subdir: string, chk: CheckedFile): Promise<StoredFileDto> {
    const base = this.uploadBaseDir();
    const cleanSub = subdir
      .replace(/[^A-Za-z0-9_/-]/g, '_')
      .replace(/^\/+|\/+$/g, '');
    const targetDir = cleanSub ? path.join(base, cleanSub) : base;
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    const diskName = `${nowDiskStamp()}_${randomHex(3)}_${chk.name}`;
    const relPath = (cleanSub ? `${cleanSub}/` : '') + diskName;
    const fullPath = path.join(base, relPath);

    try {
      fs.writeFileSync(fullPath, chk.bytes);
    } catch {
      fail('Gagal menulis berkas ke server.');
    }

    const fileId = `F-${nowCompactStamp()}-${randomHex(5)}`;
    const size = chk.bytes.length;
    await this.prisma.dbInsert('stored_files', {
      file_id: fileId,
      rel_path: relPath,
      orig_name: chk.name,
      mime_type: chk.mime,
      size_bytes: size,
      created_at: nowSql(),
    });

    return {
      nama: chk.name,
      tipe: chk.mime,
      kb: Math.round((size / 1024) * 10) / 10,
      fileId,
      url: this.fileUrl(fileId),
    };
  }

  resolveStoredPath(relPath: string): string | null {
    if (!relPath) return null;
    const base = path.resolve(this.uploadBaseDir());
    const candidate = path.resolve(base, relPath.replace(/[/\\]+/g, path.sep));
    const basePrefix = base.endsWith(path.sep) ? base : base + path.sep;
    if (!candidate.startsWith(basePrefix)) {
      return null;
    }
    try {
      const stat = fs.statSync(candidate);
      return stat.isFile() ? candidate : null;
    } catch {
      return null;
    }
  }

  async deleteStoredFile(fileId: unknown): Promise<void> {
    const id = s(fileId);
    if (!id) return;
    const row = await this.prisma.dbOne(
      'SELECT rel_path FROM stored_files WHERE file_id = ?',
      [id],
    );
    if (row) {
      const fullPath = this.resolveStoredPath(s(row.rel_path));
      if (fullPath) {
        try {
          fs.unlinkSync(fullPath);
        } catch {
          // Ignore missing physical file
        }
      }
      await this.prisma.dbExec('DELETE FROM stored_files WHERE file_id = ?', [id]);
    }
  }

  async getFilePreview(
    fileId: unknown,
    maxMb = 6,
  ): Promise<{ mime: string; dataUrl: string; tooLarge?: boolean; missing?: boolean }> {
    const id = s(fileId);
    if (!id) fail('Berkas tidak valid.');
    const row = await this.prisma.dbOne(
      'SELECT rel_path, mime_type, size_bytes FROM stored_files WHERE file_id = ?',
      [id],
    );
    if (!row) fail('Berkas tidak ditemukan.');
    const mime = s(row.mime_type) || 'application/octet-stream';
    if (!mime.startsWith('image/')) {
      return { mime, dataUrl: '' };
    }
    const fullPath = this.resolveStoredPath(s(row.rel_path));
    if (!fullPath) {
      fail(
        'Berkas fisik belum tersedia di folder storage/uploads lokal (belum disalin dari server produksi).',
      );
    }
    const stat = fs.statSync(fullPath);
    if (stat.size > maxMb * 1024 * 1024) {
      return { mime, dataUrl: '', tooLarge: true };
    }
    const bytes = fs.readFileSync(fullPath);
    return {
      mime,
      dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
    };
  }

  async simThumbs(ids: unknown[], maxCount = 12): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    let count = 0;
    let totalBytes = 0;

    for (const rawId of ids) {
      if (count >= maxCount || totalBytes > 2_500_000) break;
      const id = s(rawId);
      if (!id) continue;
      const row = await this.prisma.dbOne(
        'SELECT rel_path, mime_type FROM stored_files WHERE file_id = ?',
        [id],
      );
      if (!row || !s(row.mime_type).startsWith('image/')) continue;
      const fullPath = this.resolveStoredPath(s(row.rel_path));
      if (!fullPath) continue;

      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.size > 4 * 1024 * 1024) continue;

      let raw: Buffer;
      try {
        raw = fs.readFileSync(fullPath);
      } catch {
        continue;
      }
      if (!raw.length) continue;

      let thumbBytes: Buffer | null = null;
      let thumbMime = s(row.mime_type);
      try {
        thumbBytes = await sharp(raw)
          .rotate()
          .resize(320, 320, { fit: 'inside', withoutEnlargement: true })
          .flatten({ background: '#ffffff' })
          .jpeg({ quality: 78 })
          .toBuffer();
        thumbMime = 'image/jpeg';
      } catch {
        if (raw.length <= 400_000) {
          thumbBytes = raw;
        }
      }
      if (!thumbBytes) continue;

      totalBytes += thumbBytes.length;
      out[id] = `data:${thumbMime};base64,${thumbBytes.toString('base64')}`;
      count++;
    }
    return out;
  }

  async squareAvatarBase64(imageBuffer: Buffer): Promise<string> {
    const out = await sharp(imageBuffer)
      .rotate()
      .resize(160, 160, { fit: 'cover', position: 'centre' })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 80, mozjpeg: true })
      .toBuffer();
    return `data:image/jpeg;base64,${out.toString('base64')}`;
  }
}
