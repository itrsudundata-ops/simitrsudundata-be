import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import * as fs from 'node:fs';
import { aclCanUser } from '@simita/shared';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from './storage.service';
import { AuthService } from '../auth/auth.service';
import { s } from '../common/helpers';

@Controller()
export class FilesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly auth: AuthService,
  ) {}

  @Get('api/files/:fileId')
  async serveApiFile(
    @Param('fileId') fileId: string,
    @Query('u') u: string,
    @Query('e') e: string,
    @Query('s') sig: string,
    @Res() res: Response,
  ): Promise<void> {
    await this.serveSignedFile(fileId, u, e, sig, res);
  }

  @Get('file.php')
  async serveLegacyFile(
    @Query('id') fileId: string,
    @Query('u') u: string,
    @Query('e') e: string,
    @Query('s') sig: string,
    @Res() res: Response,
  ): Promise<void> {
    await this.serveSignedFile(fileId, u, e, sig, res);
  }

  private async serveSignedFile(
    rawId: string,
    rawUserId: string,
    rawExpires: string,
    rawSignature: string,
    res: Response,
  ): Promise<void> {
    const id = s(rawId);
    if (!id) {
      res.status(400).type('text/plain').send('Parameter id tidak valid.');
      return;
    }

    try {
      const userId = s(rawUserId);
      const expires = Number(rawExpires);
      const signature = s(rawSignature);

      if (!this.storage.verifyFileAccessSignature(id, userId, expires, signature)) {
        res
          .status(403)
          .type('text/plain')
          .send('Akses berkas ditolak atau tautan sudah kedaluwarsa.');
        return;
      }

      const userRow = await this.prisma.dbOne(
        'SELECT id, username, nama, role, status FROM users WHERE id = ?',
        [userId],
      );
      if (!userRow || s(userRow.status) !== 'Aktif') {
        res.status(403).type('text/plain').send('Akses berkas ditolak.');
        return;
      }

      const role = s(userRow.role) || 'Petugas';
      const permissions = await this.auth.aclPermissionsForUser(s(userRow.id), role);

      let allowed = false;
      if (
        await this.prisma.dbOne(
          'SELECT file_id FROM ticket_evidence WHERE file_id = ? LIMIT 1',
          [id],
        )
      ) {
        allowed =
          aclCanUser(role, permissions, 'tickets.view') ||
          aclCanUser(role, permissions, 'reports.view') ||
          aclCanUser(role, permissions, 'reviews.view');
      } else if (
        await this.prisma.dbOne(
          'SELECT file_id FROM logbook_files WHERE file_id = ? LIMIT 1',
          [id],
        )
      ) {
        allowed = aclCanUser(role, permissions, 'logbook.view');
      } else if (
        await this.prisma.dbOne(
          'SELECT file_id FROM eval_files WHERE file_id = ? LIMIT 1',
          [id],
        )
      ) {
        allowed = aclCanUser(role, permissions, 'evaluation.view');
      } else {
        const networkFile = await this.prisma.dbOne(
          `SELECT f.entity_type, r.room_name
           FROM inventory_network_files f
           LEFT JOIN inventory_network_requests r
             ON f.entity_type = 'request' AND r.id = f.entity_id
           WHERE f.file_id = ? LIMIT 1`,
          [id],
        );
        if (networkFile) {
          allowed =
            aclCanUser(role, permissions, 'inventory.view') ||
            aclCanUser(role, permissions, 'inventory_network.view');
          if (allowed && s(networkFile.entity_type) === 'request' && role.toLowerCase() !== 'admin') {
            const assignment = await this.prisma.dbOne(
              'SELECT inventory_role, unit_scope FROM inventory_role_assignments WHERE user_id = ?',
              [s(userRow.id)],
            );
            if (
              assignment &&
              s(assignment.inventory_role) === 'head' &&
              s(assignment.unit_scope) !== s(networkFile.room_name)
            ) {
              allowed = false;
            }
          }
        } else {
          const disposalFile = await this.prisma.dbOne(
            `SELECT a.room_name
             FROM inventory_disposal_files f
             JOIN inventory_disposal_requests d ON d.id = f.request_id
             JOIN inventory_assets a ON a.id = d.asset_id
             WHERE f.file_id = ? LIMIT 1`,
            [id],
          );
          if (disposalFile) {
            allowed =
              aclCanUser(role, permissions, 'inventory.view') ||
              aclCanUser(role, permissions, 'inventory_disposal.view');
            if (allowed && role.toLowerCase() !== 'admin') {
              const assignment = await this.prisma.dbOne(
                'SELECT inventory_role, unit_scope FROM inventory_role_assignments WHERE user_id = ?',
                [s(userRow.id)],
              );
              if (
                assignment &&
                s(assignment.inventory_role) === 'head' &&
                s(assignment.unit_scope) !== s(disposalFile.room_name)
              ) {
                allowed = false;
              }
            }
          }
        }
      }

      if (!allowed) {
        res.status(403).type('text/plain').send('Akses berkas ditolak.');
        return;
      }

      const row = await this.prisma.dbOne(
        'SELECT rel_path, orig_name, mime_type FROM stored_files WHERE file_id = ?',
        [id],
      );
      if (!row) {
        res.status(404).type('text/plain').send('Berkas tidak ditemukan.');
        return;
      }

      const fullPath = this.storage.resolveStoredPath(s(row.rel_path));
      if (!fullPath) {
        res
          .status(404)
          .type('text/plain')
          .send(
            'Berkas fisik belum ditemukan di storage/uploads lokal. Salin folder uploads dari server produksi bila diperlukan.',
          );
        return;
      }

      const mime = s(row.mime_type) || 'application/octet-stream';
      const safeName = (s(row.orig_name) || 'lampiran').replace(/["\r\n]/g, '');
      const inlineAllowed = [
        'image/jpeg',
        'image/png',
        'image/gif',
        'image/webp',
        'application/pdf',
      ].includes(mime);
      const disp = inlineAllowed ? 'inline' : 'attachment';
      const stat = fs.statSync(fullPath);

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Length', stat.size);
      res.setHeader('Content-Disposition', `${disp}; filename="${safeName}"`);

      fs.createReadStream(fullPath).pipe(res);
    } catch {
      res.status(500).type('text/plain').send('Gagal memuat berkas.');
    }
  }
}
