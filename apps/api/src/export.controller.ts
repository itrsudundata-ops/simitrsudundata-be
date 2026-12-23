import {
  Body,
  Controller,
  Headers,
  Post,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { AuthService } from './auth/auth.service';
import { ExcelService, type ExcelSheetSpec } from './common/excel.service';
import { InventoryService } from './modules/inventory/inventory.service';
import { fail } from './common/app-error';
import { s } from './common/helpers';
import { extractAuthToken } from './security/cookies';

@Controller('api/export')
export class ExportController {
  constructor(
    private readonly auth: AuthService,
    private readonly excel: ExcelService,
    private readonly inv: InventoryService,
  ) {}

  private sendXlsx(res: Response, filename: string, buffer: Buffer): void {
    const safe = filename.replace(/[^A-Za-z0-9._-]+/g, '-');
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${safe}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(buffer);
  }

  /** Generic styled ExcelJS workbook generator (single or multi-sheet) */
  @Post('xlsx')
  async exportXlsx(
    @Headers('x-auth-token') headerToken: string | undefined,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
    @Body()
    body: {
      filename?: string;
      sheets?: ExcelSheetSpec[];
    },
    @Res() res: Response,
  ): Promise<void> {
    const token = extractAuthToken(headerToken, authHeader, cookieHeader);
    await this.auth.getSessionUser(token);
    if (!Array.isArray(body?.sheets) || body.sheets.length === 0) {
      fail('Data lembar kerja Excel tidak boleh kosong.');
    }
    const buffer = await this.excel.buildWorkbookBuffer(body.sheets);
    this.sendXlsx(res, s(body.filename) || 'export-simita.xlsx', buffer);
  }

  /** Dedicated Inventory Reports Multi-Sheet Workbook (.xlsx) */
  @Post('inventory-reports')
  async exportInventoryReports(
    @Headers('x-auth-token') headerToken: string | undefined,
    @Headers('authorization') authHeader: string | undefined,
    @Headers('cookie') cookieHeader: string | undefined,
    @Body() filters: Record<string, unknown>,
    @Res() res: Response,
  ): Promise<void> {
    const token = extractAuthToken(headerToken, authHeader, cookieHeader);
    const user = await this.auth.getSessionUser(token);
    const allowed =
      user.role.toLowerCase() === 'admin' ||
      this.auth.aclCan(user, 'inventory.export');
    if (!allowed) fail('Akses ekspor laporan inventaris ditolak.', 403);
    const { filename, buffer } = await this.inv.exportReportsWorkbook(
      token,
      filters || {},
    );
    this.sendXlsx(res, filename, buffer);
  }
}
