import * as dotenv from 'dotenv';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import * as bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';
import { todayStr } from '../common/helpers';

dotenv.config({ path: path.resolve(__dirname, '../../../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const forceIdx = args.indexOf('--force');
  const force = forceIdx !== -1;
  if (force) args.splice(forceIdx, 1);

  const resetIdx = args.indexOf('--reset');
  const isReset = resetIdx !== -1;
  if (isReset) args.splice(resetIdx, 1);

  const username = (args[0] || 'admin').trim();
  const nama = isReset
    ? (args[2] || 'Administrator SIMRS').trim()
    : (args[1] || 'Administrator SIMRS').trim();
  const customPassword = isReset ? (args[1] || '').trim() : (args[2] || '').trim();

  if (!/^[A-Za-z0-9._-]{3,80}$/.test(username)) {
    console.error(
      'Username harus 3-80 karakter (huruf, angka, titik, garis bawah, tanda hubung).',
    );
    process.exit(1);
  }

  const prisma = new PrismaClient();
  await prisma.$connect();

  try {
    if (isReset) {
      const existing = await prisma.$queryRawUnsafe<Array<{ id: string; username: string }>>(
        'SELECT id, username FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1',
        username,
      );
      const password = customPassword || randomBytes(12).toString('base64url');
      const hash = bcrypt.hashSync(password, 10);

      if (existing.length > 0) {
        await prisma.$executeRawUnsafe(
          "UPDATE users SET password = ?, role = 'Admin', status = 'Aktif' WHERE id = ?",
          hash,
          existing[0].id,
        );
        console.log(`Password akun Admin "${existing[0].username}" (${existing[0].id}) berhasil direset.`);
        console.log(`Username: ${existing[0].username}`);
        console.log(`Password baru: ${password}`);
        return;
      }
    }

    const activeAdmins = await prisma.$queryRawUnsafe<Array<{ cnt: bigint | number }>>(
      "SELECT COUNT(*) AS cnt FROM users WHERE LOWER(role) = 'admin' AND status = 'Aktif'",
    );
    const adminCount = Number(activeAdmins[0]?.cnt ?? 0);
    if (adminCount > 0 && !force) {
      console.error(
        'Akun Admin aktif sudah tersedia. Gunakan Manajemen User pada aplikasi, atau tambahkan flag "--reset <username> [password]" / "--force <username> [nama] [password]" untuk keperluan dev lokal.',
      );
      process.exit(1);
    }

    const dup = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      'SELECT id FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1',
      username,
    );
    if (dup.length > 0) {
      console.error(
        `Username "${username}" sudah digunakan (${dup[0].id}). Gunakan "--reset ${username} <passwordBaru>" bila ingin mereset password akun tersebut.`,
      );
      process.exit(1);
    }

    const ids = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      'SELECT id FROM users',
    );
    let maxNum = 0;
    for (const row of ids) {
      const m = /USR-(\d+)/.exec(String(row.id || ''));
      if (m) {
        const n = Number(m[1]);
        if (n > maxNum) maxNum = n;
      }
    }
    const id = `USR-${String(maxNum + 1).padStart(3, '0')}`;
    const password = customPassword || randomBytes(12).toString('base64url');
    const hash = bcrypt.hashSync(password, 10);

    await prisma.$executeRawUnsafe(
      `INSERT INTO users (id, username, password, nama, role, unit, status, foto, dibuat_pada)
       VALUES (?, ?, ?, ?, 'Admin', 'Instalasi SIMRS', 'Aktif', '', ?)`,
      id,
      username,
      hash,
      nama || username,
      todayStr(),
    );

    console.log('Akun Admin berhasil dibuat.');
    console.log(`ID: ${id}`);
    console.log(`Username: ${username}`);
    console.log(`Password sementara: ${password}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
