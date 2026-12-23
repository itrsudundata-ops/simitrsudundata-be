import * as dotenv from 'dotenv';
import * as path from 'node:path';
import 'reflect-metadata';

dotenv.config({ path: path.resolve(__dirname, '../../../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { InventoryService } from '../modules/inventory/inventory.service';

async function main(): Promise<void> {
  const ctx = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const inv = ctx.get(InventoryService);
    const res = await inv.runAutoBackupToDisk('CLI Backup');
    console.log(`Backup inventaris berhasil disimpan ke: ${res.path} (${res.record_count} baris data)`);
  } finally {
    await ctx.close();
  }
}

main().catch((err) => {
  console.error('Backup gagal:', err);
  process.exit(1);
});
