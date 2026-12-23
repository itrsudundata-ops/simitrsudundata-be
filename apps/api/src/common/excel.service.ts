import { Injectable } from '@nestjs/common';
import * as ExcelJS from 'exceljs';

export interface ExcelSheetSpec {
  name: string;
  title?: string;
  subtitle?: string;
  columns: { header: string; key: string; width?: number }[];
  rows: Record<string, unknown>[];
}

@Injectable()
export class ExcelService {
  async buildWorkbookBuffer(sheets: ExcelSheetSpec[]): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'SIMITA RSUD Undata';
    workbook.created = new Date();

    for (const spec of sheets) {
      const cleanName = (spec.name || 'Data')
        .replace(/[*?:\\/[\]]+/g, ' ')
        .trim()
        .slice(0, 31) || 'Sheet';
      const sheet = workbook.addWorksheet(cleanName);

      let headerRowIndex = 1;
      if (spec.title) {
        const titleRow = sheet.addRow([spec.title]);
        titleRow.font = { name: 'Calibri', size: 13, bold: true, color: { argb: 'FF15514D' } };
        headerRowIndex++;
      }
      if (spec.subtitle) {
        const subRow = sheet.addRow([spec.subtitle]);
        subRow.font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF4B5563' } };
        sheet.addRow([]);
        headerRowIndex += 2;
      }

      const headers = spec.columns.map((c) => c.header);
      const headerRow = sheet.getRow(headerRowIndex);
      headerRow.values = headers;
      headerRow.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
      headerRow.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
      headerRow.height = 24;

      spec.columns.forEach((col, idx) => {
        const column = sheet.getColumn(idx + 1);
        column.width = col.width ?? Math.max(14, Math.min(42, col.header.length + 6));
        const cell = headerRow.getCell(idx + 1);
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FF15514D' },
        };
        cell.border = {
          top: { style: 'thin', color: { argb: 'FF15514D' } },
          left: { style: 'thin', color: { argb: 'FFD1D5DB' } },
          bottom: { style: 'thin', color: { argb: 'FF15514D' } },
          right: { style: 'thin', color: { argb: 'FFD1D5DB' } },
        };
      });

      for (const rowObj of spec.rows) {
        const values = spec.columns.map((col) => {
          const val = rowObj[col.key];
          if (val === null || val === undefined) return '';
          if (typeof val === 'boolean') return val ? 'Ya' : 'Tidak';
          return val as ExcelJS.CellValue;
        });
        const r = sheet.addRow(values);
        r.font = { name: 'Calibri', size: 10 };
        r.alignment = { vertical: 'top', wrapText: true };
        r.eachCell({ includeEmpty: true }, (cell) => {
          cell.border = {
            top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
            left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
            bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
            right: { style: 'thin', color: { argb: 'FFE5E7EB' } },
          };
        });
      }

      sheet.views = [{ state: 'frozen', ySplit: headerRowIndex }];
    }

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(arrayBuffer);
  }
}
