import { Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { PrismaService, type DbRow } from '../prisma/prisma.service';
import { fail } from '../common/app-error';
import { cut, fmtDatetime, nowCompactStamp, nowSql, s } from '../common/helpers';

@Injectable()
export class SignatureService {
  private tableReady = false;

  constructor(private readonly prisma: PrismaService) {}

  private async ensureTable(): Promise<void> {
    if (this.tableReady) return;
    await this.prisma.dbExec(`
      CREATE TABLE IF NOT EXISTS digital_signatures (
        id VARCHAR(48) NOT NULL PRIMARY KEY,
        entity_type VARCHAR(40) NOT NULL,
        entity_id VARCHAR(80) NOT NULL,
        signer_name VARCHAR(120) NOT NULL,
        signer_role VARCHAR(120) NOT NULL DEFAULT '',
        signature_data_url LONGTEXT NOT NULL,
        signed_by VARCHAR(120) NOT NULL DEFAULT '',
        signed_at DATETIME NOT NULL,
        KEY idx_sig_entity (entity_type, entity_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    this.tableReady = true;
  }

  private fmt(r: DbRow): Record<string, any> {
    return {
      id: s(r.id),
      entityType: s(r.entity_type),
      entityId: s(r.entity_id),
      signerName: s(r.signer_name),
      signerRole: s(r.signer_role),
      signatureDataUrl: String(r.signature_data_url ?? ''),
      signedBy: s(r.signed_by),
      signedAt: fmtDatetime(r.signed_at),
    };
  }

  async save(input: {
    entityType: string;
    entityId: string;
    signerName: string;
    signerRole?: string;
    signatureDataUrl: string;
    signedBy: string;
  }): Promise<Record<string, any>> {
    await this.ensureTable();
    const entityType = cut(s(input.entityType), 40);
    const entityId = cut(s(input.entityId), 80);
    const signerName = cut(s(input.signerName), 120);
    const signerRole = cut(s(input.signerRole), 120);
    const dataUrl = String(input.signatureDataUrl ?? '').trim();

    if (!entityType || !entityId) fail('Dokumen target tanda tangan tidak valid.');
    if (!signerName) fail('Nama penandatangan wajib diisi.');
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) {
      fail('Format tanda tangan harus berupa gambar PNG.');
    }
    if (dataUrl.length > 350_000) fail('Ukuran tanda tangan terlalu besar.');

    const id = `SIG-${nowCompactStamp()}-${randomInt(100, 999)}`;
    const now = nowSql();
    await this.prisma.dbInsert('digital_signatures', {
      id,
      entity_type: entityType,
      entity_id: entityId,
      signer_name: signerName,
      signer_role: signerRole,
      signature_data_url: dataUrl,
      signed_by: cut(s(input.signedBy), 120),
      signed_at: now,
    });
    const row = await this.prisma.dbOne('SELECT * FROM digital_signatures WHERE id = ?', [id]);
    return this.fmt(row!);
  }

  async list(entityType: string, entityId: string): Promise<Array<Record<string, any>>> {
    await this.ensureTable();
    const rows = await this.prisma.dbAll(
      'SELECT * FROM digital_signatures WHERE entity_type = ? AND entity_id = ? ORDER BY signed_at DESC',
      [s(entityType), s(entityId)],
    );
    return rows.map((r) => this.fmt(r));
  }
}
