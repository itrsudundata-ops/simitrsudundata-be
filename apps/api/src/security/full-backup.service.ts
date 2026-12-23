import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { randomInt } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { PrismaService } from '../prisma/prisma.service';
import { TelegramService } from './telegram.service';
import { fmtDatetime, nowCompactStamp, nowSql, s, todayStr, toInt } from '../common/helpers';
import { fail } from '../common/app-error';

const KEEP_LATEST = 14;

/** Build a POSIX ustar tar buffer from a directory (zero external deps, works on Windows & Linux) */
function createTarBuffer(rootDir: string): { buffer: Buffer; fileCount: number } {
  const chunks: Buffer[] = [];
  let fileCount = 0;

  const writeHeader = (relPath: string, size: number, mtimeSec: number) => {
    const hdr = Buffer.alloc(512, 0);
    const safeName = relPath.replace(/\\/g, '/').slice(0, 99);
    hdr.write(safeName, 0, 'utf8');
    hdr.write('0000644\0', 100, 'ascii');
    hdr.write('0000000\0', 108, 'ascii');
    hdr.write('0000000\0', 116, 'ascii');
    hdr.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    hdr.write(`${mtimeSec.toString(8).padStart(11, '0')}\0`, 136, 'ascii');
    hdr.write('        ', 148, 'ascii'); // checksum placeholder
    hdr.write('0', 156, 'ascii'); // regular file
    hdr.write('ustar\0', 257, 'ascii');
    hdr.write('00', 263, 'ascii');

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    chunks.push(hdr);
  };

  const walk = (dir: string, prefix: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        const stat = fs.statSync(full);
        const content = fs.readFileSync(full);
        writeHeader(rel, content.length, Math.floor(stat.mtimeMs / 1000));
        chunks.push(content);
        const pad = (512 - (content.length % 512)) % 512;
        if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
        fileCount++;
      }
    }
  };

  walk(rootDir, '');
  // EOF marker: two 512-byte zero blocks
  chunks.push(Buffer.alloc(1024, 0));
  return { buffer: Buffer.concat(chunks), fileCount };
}

@Injectable()
export class FullBackupService {
  private readonly logger = new Logger(FullBackupService.name);
  private tableReady = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
  ) {}

  getBackupDir(): string {
    return path.resolve((process.env.FULL_BACKUP_DIR || 'D:/Xampp/simita_full_backups').trim());
  }

  getUploadDir(): string {
    return path.resolve((process.env.UPLOAD_DIR || './storage/uploads').trim());
  }

  private async ensureTable(): Promise<void> {
    if (this.tableReady) return;
    await this.prisma.dbExec(`
      CREATE TABLE IF NOT EXISTS full_backup_runs (
        id VARCHAR(48) NOT NULL PRIMARY KEY,
        db_filename VARCHAR(180) NOT NULL DEFAULT '',
        uploads_filename VARCHAR(180) NOT NULL DEFAULT '',
        table_count INT NOT NULL DEFAULT 0,
        row_count INT NOT NULL DEFAULT 0,
        upload_file_count INT NOT NULL DEFAULT 0,
        total_size_kb INT NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'success',
        error_msg TEXT NULL,
        created_by VARCHAR(120) NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL,
        KEY idx_fb_created (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    this.tableReady = true;
  }

  async runFullBackup(actorName = 'Cron Otomatis'): Promise<Record<string, any>> {
    await this.ensureTable();
    const dir = this.getBackupDir();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const stamp = `${todayStr()}-${nowCompactStamp().slice(6)}`;
    const dbFilename = `simita-db-${stamp}.json.gz`;
    const uploadsFilename = `simita-uploads-${stamp}.tar.gz`;
    const id = `FBK-${nowCompactStamp()}-${randomInt(100, 999)}`;

    try {
      // 1. Dump ALL tables in current database (gzipped JSON)
      const tableRows = await this.prisma.dbAll('SHOW TABLES');
      const tables: Record<string, any[]> = {};
      let rowCount = 0;
      for (const tr of tableRows) {
        const tblName = String(Object.values(tr)[0] ?? '').trim();
        if (!tblName || !/^[A-Za-z0-9_]+$/.test(tblName)) continue;
        // Skip volatile session/rate-limit bloat? Keep schema structure with rows so restore is exact.
        const rows = await this.prisma.dbAll(`SELECT * FROM \`${tblName}\``);
        tables[tblName] = rows;
        rowCount += rows.length;
      }

      const dbPayload = JSON.stringify({
        app: 'SIMITA v2',
        created_at: nowSql(),
        created_by: actorName,
        table_count: Object.keys(tables).length,
        row_count: rowCount,
        tables,
      });
      const dbGz = zlib.gzipSync(Buffer.from(dbPayload, 'utf8'), { level: 6 });
      fs.writeFileSync(path.join(dir, dbFilename), dbGz);

      // 2. Archive all physical uploads into .tar.gz
      const { buffer: tarBuf, fileCount } = createTarBuffer(this.getUploadDir());
      const upGz = zlib.gzipSync(tarBuf, { level: 6 });
      fs.writeFileSync(path.join(dir, uploadsFilename), upGz);

      const totalSizeKb = Math.round((dbGz.length + upGz.length) / 1024);
      await this.prisma.dbInsert('full_backup_runs', {
        id,
        db_filename: dbFilename,
        uploads_filename: uploadsFilename,
        table_count: Object.keys(tables).length,
        row_count: rowCount,
        upload_file_count: fileCount,
        total_size_kb: totalSizeKb,
        status: 'success',
        error_msg: null,
        created_by: actorName,
        created_at: nowSql(),
      });

      this.pruneOldBackups(dir);

      void this.telegram.notifyBackupResult({
        ok: true,
        dbFile: dbFilename,
        uploadsFile: uploadsFilename,
        totalRows: rowCount,
        sizeKB: totalSizeKb,
      });

      return {
        ok: true,
        id,
        dir,
        dbFilename,
        uploadsFilename,
        tableCount: Object.keys(tables).length,
        rowCount,
        uploadFileCount: fileCount,
        totalSizeKb,
      };
    } catch (err) {
      const msg = (err as Error).message || 'Backup gagal.';
      await this.prisma.dbInsert('full_backup_runs', {
        id,
        db_filename: '',
        uploads_filename: '',
        table_count: 0,
        row_count: 0,
        upload_file_count: 0,
        total_size_kb: 0,
        status: 'failed',
        error_msg: msg,
        created_by: actorName,
        created_at: nowSql(),
      });
      void this.telegram.notifyBackupResult({ ok: false, error: msg });
      throw err;
    }
  }

  private pruneOldBackups(dir: string): void {
    try {
      const files = fs.readdirSync(dir);
      for (const prefix of ['simita-db-', 'simita-uploads-']) {
        const matched = files.filter((f) => f.startsWith(prefix)).sort().reverse();
        for (const old of matched.slice(KEEP_LATEST)) {
          fs.unlinkSync(path.join(dir, old));
        }
      }
    } catch {
      // ignore retention cleanup error
    }
  }

  async listRuns(): Promise<Record<string, any>> {
    await this.ensureTable();
    const rows = await this.prisma.dbAll(
      'SELECT * FROM full_backup_runs ORDER BY created_at DESC LIMIT 30',
    );
    return {
      backupDir: this.getBackupDir(),
      uploadDir: this.getUploadDir(),
      keepLatest: KEEP_LATEST,
      runs: rows.map((r) => ({
        id: s(r.id),
        dbFilename: s(r.db_filename),
        uploadsFilename: s(r.uploads_filename),
        tableCount: toInt(r.table_count),
        rowCount: toInt(r.row_count),
        uploadFileCount: toInt(r.upload_file_count),
        totalSizeKb: toInt(r.total_size_kb),
        status: s(r.status),
        errorMsg: s(r.error_msg),
        createdBy: s(r.created_by),
        createdAt: fmtDatetime(r.created_at),
      })),
    };
  }

  resolveDownloadPath(filename: string): string {
    const safe = path.basename(filename);
    if (!/^simita-(db|uploads)-[\d-]+\.(json|tar)\.gz$/.test(safe)) {
      fail('Nama file backup tidak valid.');
    }
    const full = path.join(this.getBackupDir(), safe);
    if (!fs.existsSync(full)) fail('File backup tidak ditemukan di disk.', 404);
    return full;
  }

  /** Deep archive verification: actually gunzip & validate JSON structure or POSIX tar headers */
  verifyArchive(filename: string): Record<string, any> {
    const full = this.resolveDownloadPath(filename);
    const raw = fs.readFileSync(full);
    const compressedBytes = raw.length;
    try {
      const uncompressed = zlib.gunzipSync(raw);
      if (filename.endsWith('.json.gz')) {
        const parsed = JSON.parse(uncompressed.toString('utf8'));
        const tables = parsed && typeof parsed.tables === 'object' ? Object.keys(parsed.tables) : [];
        let rows = 0;
        for (const t of tables) {
          if (Array.isArray(parsed.tables[t])) rows += parsed.tables[t].length;
        }
        return {
          ok: true,
          filename: path.basename(filename),
          type: 'database_json_gz',
          compressedKB: Math.round(compressedBytes / 1024),
          uncompressedKB: Math.round(uncompressed.length / 1024),
          tableCount: tables.length,
          rowCount: rows,
          createdAt: s(parsed.created_at),
          message: `Arsip valid! ${tables.length} tabel dan ${rows} baris data berhasil dibaca ulang.`,
        };
      }
      // Validate POSIX ustar tar headers
      let offset = 0;
      const files: string[] = [];
      while (offset + 512 <= uncompressed.length) {
        const hdr = uncompressed.subarray(offset, offset + 512);
        if (hdr.every((b) => b === 0)) break;
        const name = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
        const sizeOct = hdr.subarray(124, 136).toString('ascii').replace(/[\0\s]/g, '');
        const size = parseInt(sizeOct || '0', 8);
        if (!Number.isFinite(size) || size < 0) throw new Error('Header tar tidak valid.');
        files.push(name);
        offset += 512 + Math.ceil(size / 512) * 512;
      }
      return {
        ok: true,
        filename: path.basename(filename),
        type: 'uploads_tar_gz',
        compressedKB: Math.round(compressedBytes / 1024),
        uncompressedKB: Math.round(uncompressed.length / 1024),
        fileCount: files.length,
        sampleFiles: files.slice(0, 10),
        message: `Arsip lampiran valid! ${files.length} file terverifikasi utuh.`,
      };
    } catch (err) {
      return {
        ok: false,
        filename: path.basename(filename),
        compressedKB: Math.round(compressedBytes / 1024),
        message: `Arsip gagal diverifikasi (kemungkinan rusak): ${(err as Error).message}`,
      };
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_1AM, { timeZone: 'Asia/Makassar' })
  async scheduledDailyFullBackup(): Promise<void> {
    try {
      const res = await this.runFullBackup('Cron Otomatis');
      this.logger.log(`Full daily backup saved: ${res.dbFilename} (${res.rowCount} rows) + ${res.uploadsFilename} (${res.uploadFileCount} files)`);
    } catch (err) {
      this.logger.error(`Full daily backup failed: ${(err as Error).message}`);
    }
  }
}
