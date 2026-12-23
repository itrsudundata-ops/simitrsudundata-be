import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { fail } from '../../common/app-error';
import { cut, nowSql, s, toInt } from '../../common/helpers';

@Injectable()
export class MasterService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
  ) {}

  async masterGetData(token: unknown): Promise<Record<string, any>> {
    await this.auth.requireAdmin(token);
    const rooms = await this.prisma.dbAll(
      'SELECT id, kode, nama, status FROM ruangan ORDER BY nama',
    );
    const categories = await this.prisma.dbAll(
      `SELECT c.id, c.nilai, c.parent_id, c.urutan, p.nilai AS parent_nilai
       FROM app_refs c
       LEFT JOIN app_refs p ON p.id = c.parent_id AND p.jenis = 'kategori'
       WHERE c.jenis = 'kategori'
       ORDER BY COALESCE(c.parent_id, c.id), c.parent_id IS NOT NULL, c.urutan, c.nilai`,
    );

    const [catCount, subCount, picCount, userCount] = await Promise.all([
      this.prisma.dbVal(
        "SELECT COUNT(*) FROM app_refs WHERE jenis = 'kategori' AND parent_id IS NULL",
      ),
      this.prisma.dbVal(
        "SELECT COUNT(*) FROM app_refs WHERE jenis = 'kategori' AND parent_id IS NOT NULL",
      ),
      this.prisma.dbVal('SELECT COUNT(*) FROM pic_groups'),
      this.prisma.dbVal('SELECT COUNT(*) FROM users'),
    ]);

    return {
      rooms,
      categories,
      counts: {
        rooms: rooms.length,
        categories: toInt(catCount),
        subcategories: toInt(subCount),
        pic: toInt(picCount),
        users: toInt(userCount),
      },
    };
  }

  async masterSaveRoom(token: unknown, rawData: unknown): Promise<{ id: number }> {
    await this.auth.requireAdmin(token);
    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, any>)
        : {};
    let id = Math.max(0, toInt(data.id, 0));
    const code = cut(String(data.code ?? '').trim(), 30);
    const name = cut(String(data.name ?? '').trim(), 120);
    const status = s(data.status || 'Aktif');

    if (!name) fail('Nama ruangan wajib diisi.');
    if (!['Aktif', 'Nonaktif'].includes(status)) fail('Status ruangan tidak valid.');
    if (
      await this.prisma.dbOne(
        'SELECT id FROM ruangan WHERE nama = ? AND id <> ? LIMIT 1',
        [name, id],
      )
    ) {
      fail('Nama ruangan sudah digunakan.');
    }

    if (id > 0) {
      const oldName = await this.prisma.dbVal(
        'SELECT nama FROM ruangan WHERE id = ?',
        [id],
      );
      if (
        oldName !== null &&
        s(oldName) !== name &&
        (await this.prisma.dbOne(
          'SELECT id FROM pic_rooms WHERE room_name = ? LIMIT 1',
          [name],
        ))
      ) {
        fail('Nama tersebut sudah digunakan pada pemetaan kelompok PIC lain.');
      }
    }

    return this.prisma.tx(async () => {
      const old =
        id > 0
          ? await this.prisma.dbOne(
              'SELECT id, nama FROM ruangan WHERE id = ?',
              [id],
            )
          : null;
      if (id > 0 && !old) fail('Ruangan tidak ditemukan.');
      const nowName = s(old?.nama);
      if (id > 0) {
        await this.prisma.dbUpdate(
          'ruangan',
          { kode: code, nama: name, status },
          'id = ?',
          [id],
        );
      } else {
        id = await this.prisma.dbInsert('ruangan', {
          kode: code,
          nama: name,
          status,
        });
      }

      if (nowName && nowName !== name) {
        await this.prisma.dbUpdate(
          'pic_rooms',
          { room_name: name, updated_at: nowSql() },
          'room_name = ?',
          [nowName],
        );
      }
      if (status === 'Nonaktif') {
        await this.prisma.dbUpdate(
          'pic_rooms',
          { status: 'Nonaktif', updated_at: nowSql() },
          'room_name = ?',
          [name],
        );
      }
      return { id };
    });
  }

  async masterDeleteRoom(token: unknown, rawId: unknown): Promise<{ id: number }> {
    await this.auth.requireAdmin(token);
    const id = toInt(rawId, 0);
    const room = await this.prisma.dbOne(
      'SELECT id, nama FROM ruangan WHERE id = ?',
      [id],
    );
    if (!room) fail('Ruangan tidak ditemukan.');

    await this.prisma.tx(async () => {
      await this.prisma.dbUpdate(
        'ruangan',
        { status: 'Nonaktif' },
        'id = ?',
        [toInt(room.id)],
      );
      await this.prisma.dbUpdate(
        'pic_rooms',
        { status: 'Nonaktif', updated_at: nowSql() },
        'room_name = ?',
        [s(room.nama)],
      );
    });
    return { id };
  }

  async masterSaveRef(
    token: unknown,
    rawKind: unknown,
    rawData: unknown,
  ): Promise<{ id: number }> {
    await this.auth.requireAdmin(token);
    const kind = s(rawKind);
    if (kind !== 'kategori') fail('Jenis master tidak valid.');

    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, any>)
        : {};
    let id = Math.max(0, toInt(data.id, 0));
    const parentId = Math.max(0, toInt(data.parentId, 0));
    const value = cut(String(data.value ?? '').trim(), 120);

    if (!value) fail('Nama wajib diisi.');
    if (
      parentId > 0 &&
      !(await this.prisma.dbOne(
        "SELECT id FROM app_refs WHERE id = ? AND jenis = 'kategori' AND parent_id IS NULL LIMIT 1",
        [parentId],
      ))
    ) {
      fail('Jenis kendala utama tidak valid.');
    }
    if (id > 0 && parentId === id) {
      fail('Jenis kendala tidak dapat menjadi subjenis dirinya sendiri.');
    }
    if (
      await this.prisma.dbOne(
        'SELECT id FROM app_refs WHERE jenis = ? AND nilai = ? AND id <> ? LIMIT 1',
        [kind, value, id],
      )
    ) {
      fail('Nama tersebut sudah digunakan.');
    }

    if (id > 0) {
      const existing = await this.prisma.dbOne(
        `SELECT c.id, c.nilai, c.parent_id, p.nilai AS parent_nilai
         FROM app_refs c LEFT JOIN app_refs p ON p.id = c.parent_id
         WHERE c.id = ? AND c.jenis = ?`,
        [id, kind],
      );
      if (!existing) fail('Data master tidak ditemukan.');
      if (existing.parent_id === null && parentId > 0) {
        fail('Jenis kendala utama tidak dapat diubah menjadi subjenis.');
      }
      if (existing.parent_id !== null && parentId === 0) {
        fail('Subjenis harus terhubung ke jenis kendala utama.');
      }
      if (s(existing.nilai) !== value) {
        const used =
          existing.parent_id === null
            ? toInt(
                await this.prisma.dbVal(
                  `SELECT COUNT(*) FROM tickets
                   WHERE kategori_induk = ? OR (kategori_induk = '' AND kategori = ?)`,
                  [s(existing.nilai), s(existing.nilai)],
                ),
              )
            : toInt(
                await this.prisma.dbVal(
                  'SELECT COUNT(*) FROM tickets WHERE kategori_induk = ? AND kategori = ?',
                  [s(existing.parent_nilai), s(existing.nilai)],
                ),
              );
        if (used > 0) {
          fail(
            'Jenis kendala sudah digunakan pada tiket; buat pilihan baru agar riwayat tetap konsisten.',
          );
        }
      }
      if (
        existing.parent_id !== null &&
        toInt(existing.parent_id) !== parentId
      ) {
        const oldParentName = s(
          await this.prisma.dbVal('SELECT nilai FROM app_refs WHERE id = ?', [
            toInt(existing.parent_id),
          ]),
        );
        const used = toInt(
          await this.prisma.dbVal(
            'SELECT COUNT(*) FROM tickets WHERE kategori_induk = ? AND kategori = ?',
            [oldParentName, s(existing.nilai)],
          ),
        );
        if (used > 0) {
          fail('Subjenis sudah digunakan pada tiket dan tidak dapat dipindahkan.');
        }
      }

      await this.prisma.dbUpdate(
        'app_refs',
        {
          nilai: value,
          parent_id: parentId > 0 ? parentId : null,
        },
        'id = ?',
        [id],
      );
    } else {
      const order = toInt(
        await this.prisma.dbVal(
          'SELECT COALESCE(MAX(urutan), -1) + 1 FROM app_refs WHERE jenis = ? AND parent_id <=> ?',
          [kind, parentId > 0 ? parentId : null],
        ),
        0,
      );
      id = await this.prisma.dbInsert('app_refs', {
        jenis: kind,
        nilai: value,
        parent_id: parentId > 0 ? parentId : null,
        urutan: order,
      });
    }
    return { id };
  }

  async masterDeleteRef(
    token: unknown,
    rawKind: unknown,
    rawId: unknown,
  ): Promise<{ id: number }> {
    await this.auth.requireAdmin(token);
    const kind = s(rawKind);
    const id = toInt(rawId, 0);
    if (kind !== 'kategori') fail('Jenis master tidak valid.');

    const ref = await this.prisma.dbOne(
      'SELECT id, nilai, parent_id FROM app_refs WHERE id = ? AND jenis = ?',
      [id, kind],
    );
    if (!ref) fail('Data master tidak ditemukan.');

    if (
      ref.parent_id === null &&
      toInt(
        await this.prisma.dbVal(
          "SELECT COUNT(*) FROM app_refs WHERE jenis = 'kategori' AND parent_id = ?",
          [id],
        ),
      ) > 0
    ) {
      fail('Hapus atau pindahkan subjenis terlebih dahulu.');
    }

    if (
      ref.parent_id === null &&
      toInt(
        await this.prisma.dbVal(
          `SELECT COUNT(*) FROM tickets
           WHERE kategori_induk = ? OR (kategori_induk = '' AND kategori = ?)`,
          [s(ref.nilai), s(ref.nilai)],
        ),
      ) > 0
    ) {
      fail('Jenis kendala ini sudah digunakan pada tiket dan tidak dapat dihapus.');
    }

    if (ref.parent_id !== null) {
      const parentName = s(
        await this.prisma.dbVal('SELECT nilai FROM app_refs WHERE id = ?', [
          toInt(ref.parent_id),
        ]),
      );
      if (
        toInt(
          await this.prisma.dbVal(
            'SELECT COUNT(*) FROM tickets WHERE kategori_induk = ? AND kategori = ?',
            [parentName, s(ref.nilai)],
          ),
        ) > 0
      ) {
        fail('Subjenis ini sudah digunakan pada tiket dan tidak dapat dihapus.');
      }
    }

    await this.prisma.dbExec('DELETE FROM app_refs WHERE id = ?', [id]);
    return { id };
  }
}
