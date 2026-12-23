import { Injectable } from '@nestjs/common';
import { randomBytes, randomInt } from 'node:crypto';
import type { SessionUserDto } from '@simita/shared';
import { PrismaService, type DbRow } from '../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { StorageService } from '../../storage/storage.service';
import { fail } from '../../common/app-error';
import {
  checkRef,
  cut,
  fmtDate,
  fmtDatetime,
  nowCompactStamp,
  nowSql,
  s,
  simAddDays,
  simDate,
  simReqDate,
  stampId,
  todayStr,
  toInt,
  toNum,
  uniqStr,
} from '../../common/helpers';

const ITEM_STATUS = ['Progress', 'Done', 'Problem'];
const PRIORITAS = ['Rendah', 'Sedang', 'Tinggi', 'Urgent'];
const CTX_DAYS = 31;
const MAX_FILES = 10;

@Injectable()
export class LogbookService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly storage: StorageService,
  ) {}

  private isAdmin(me: SessionUserDto): boolean {
    return me.role.toLowerCase() === 'admin';
  }

  private isCreator(me: SessionUserDto, creator: string): boolean {
    if (this.isAdmin(me)) return true;
    const c = s(creator).toLowerCase();
    if (!c) return false;
    return c === me.username.toLowerCase() || c === me.nama.toLowerCase();
  }

  private canEditItem(me: SessionUserDto, creator: string): boolean {
    return this.auth.aclCan(me, 'logbook.edit') || this.isCreator(me, creator);
  }

  private canDelete(me: SessionUserDto, creator: string): boolean {
    return this.auth.aclCan(me, 'logbook.delete') || this.isCreator(me, creator);
  }

  private pick(v: unknown, list: string[], label: string): string {
    const val = s(v);
    if (!val) fail(`${label} wajib dipilih.`);
    for (const x of list) if (x.toLowerCase() === val.toLowerCase()) return x;
    fail(`${label} "${val}" tidak valid. Pilihan: ${list.join(', ')}.`);
  }

  fmtItem(r: DbRow): Record<string, any> {
    return {
      id: s(r.id),
      tanggal: fmtDate(r.tanggal),
      aktivitas: s(r.aktivitas),
      status: s(r.status),
      prioritas: s(r.prioritas),
      pic: s(r.pic),
      kendala: String(r.kendala ?? ''),
      tindakLanjut: String(r.tindak_lanjut ?? ''),
      carryDari: fmtDate(r.carry_dari),
      urutan: toInt(r.urutan),
      oleh: s(r.dibuat_oleh),
      dibuat: fmtDatetime(r.dibuat_pada),
      diubah: fmtDatetime(r.diubah_pada),
    };
  }

  private fmtDay(r: DbRow): Record<string, any> {
    return {
      tanggal: fmtDate(r.tanggal),
      rencana: String(r.rencana ?? ''),
      catatan: String(r.catatan ?? ''),
      oleh: s(r.dibuat_oleh),
      dibuat: fmtDatetime(r.dibuat_pada),
      diubah: fmtDatetime(r.diubah_pada),
    };
  }

  private fmtFile(r: DbRow): Record<string, any> {
    const fid = s(r.file_id);
    return {
      id: s(r.id),
      itemId: s(r.item_id),
      nama: s(r.nama),
      keterangan: String(r.keterangan ?? ''),
      tipe: s(r.tipe),
      kb: toNum(r.ukuran_kb),
      fileId: fid,
      url: this.storage.fileUrl(fid),
      oleh: s(r.diunggah_oleh),
      waktu: fmtDatetime(r.waktu_unggah),
    };
  }

  private async itemsBetween(from: string, to: string): Promise<Array<Record<string, any>>> {
    const rows = await this.prisma.dbAll(
      'SELECT * FROM logbook_items WHERE tanggal >= ? AND tanggal <= ? ORDER BY tanggal ASC, urutan ASC',
      [from, to],
    );
    return rows.map((r) => this.fmtItem(r));
  }

  private async filesFor(items: Array<Record<string, any>>): Promise<Record<string, any[]>> {
    if (!items.length) return {};
    const ids = Array.from(new Set(items.map((i) => i.id)));
    const ph = ids.map(() => '?').join(',');
    const rows = await this.prisma.dbAll(
      `SELECT * FROM logbook_files WHERE item_id IN (${ph}) ORDER BY waktu_unggah ASC, id ASC`,
      ids,
    );
    const out: Record<string, any[]> = {};
    for (const r of rows) {
      const f = this.fmtFile(r);
      (out[f.itemId] ||= []).push(f);
    }
    return out;
  }

  private async prioList(): Promise<string[]> {
    const refs = await this.auth.getRefs();
    return refs.prioritas.length ? refs.prioritas : PRIORITAS;
  }

  async tlGetData(token: unknown, from: unknown = '', to: unknown = ''): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const today = todayStr();
    let to2 = simDate(to) || today;
    let from2 = simDate(from) || simAddDays(today, -60);
    if (from2 > to2) [from2, to2] = [to2, from2];
    const ctx = simAddDays(from2, -CTX_DAYS);
    const items = await this.itemsBetween(ctx, to2);
    const days = (
      await this.prisma.dbAll(
        'SELECT * FROM logbook_days WHERE tanggal >= ? AND tanggal <= ? ORDER BY tanggal ASC',
        [from2, to2],
      )
    ).map((r) => this.fmtDay(r));
    const pub = await this.auth.publicUsers();
    const refs = await this.auth.getRefs();
    return {
      me: { id: me.id, nama: me.nama, username: me.username, role: me.role, unit: me.unit },
      today,
      canEdit:
        this.auth.aclCan(me, 'logbook.create') ||
        this.auth.aclCan(me, 'logbook.edit') ||
        this.auth.aclCan(me, 'logbook.delete'),
      canCreate: this.auth.aclCan(me, 'logbook.create'),
      canEditItems: this.auth.aclCan(me, 'logbook.edit'),
      canDelete: this.auth.aclCan(me, 'logbook.delete'),
      canExport: this.auth.aclCan(me, 'logbook.export'),
      isAdmin: this.isAdmin(me),
      statusItem: ITEM_STATUS,
      refs: {
        prioritas: refs.prioritas.length ? refs.prioritas : PRIORITAS,
        petugas: uniqStr([...pub.names, ...refs.petugas]),
      },
      range: { from: from2, to: to2, ctx },
      items,
      days,
      files: await this.filesFor(items),
    };
  }

  private async nextUrut(tanggal: string): Promise<number> {
    return toInt(await this.prisma.dbVal('SELECT COALESCE(MAX(urutan),0) FROM logbook_items WHERE tanggal = ?', [tanggal])) + 1;
  }

  private async newItemId(): Promise<string> {
    for (let i = 0; i < 20; i++) {
      const id = stampId('LB');
      if (!(await this.prisma.dbOne('SELECT id FROM logbook_items WHERE id = ?', [id]))) return id;
    }
    return `${stampId('LB')}-${randomBytes(2).toString('hex')}`;
  }

  async tlSaveItem(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const tanggal = simReqDate(data.tanggal, 'Tanggal logbook');
    const aktivitas = cut(data.aktivitas, 220);
    if (!aktivitas) fail('Aktivitas wajib diisi.');
    const status = this.pick(data.status, ITEM_STATUS, 'Status item');
    const kendala = cut(data.kendala, 2000);
    const tindak = cut(data.tindakLanjut, 2000);
    if (status === 'Problem' && (!kendala || !tindak)) {
      fail('Status "Problem" wajib disertai catatan kendala dan tindak lanjut.');
    }
    const prioritas = checkRef('Prioritas', s(data.prioritas) || 'Sedang', await this.prioList(), true);
    const pic = cut(data.pic, 120) || me.nama;
    return this.prisma.tx(async () => {
      let id = s(data.id);
      const now = nowSql();
      if (id) {
        const cur = await this.prisma.dbOne('SELECT * FROM logbook_items WHERE id = ?', [id]);
        if (!cur) fail('Item logbook tidak ditemukan.');
        if (!this.canEditItem(me, s(cur.dibuat_oleh))) {
          fail('Hanya Administrator, pengguna dengan izin ubah, atau pembuat item yang dapat mengubah item ini.');
        }
        let urutan = toInt(cur.urutan);
        if (fmtDate(cur.tanggal) !== tanggal) {
          const mx = toInt(await this.prisma.dbVal('SELECT COALESCE(MAX(urutan),0) FROM logbook_items WHERE tanggal = ? AND id <> ?', [tanggal, id]));
          urutan = Math.max(urutan, mx) + 1;
        }
        await this.prisma.dbUpdate(
          'logbook_items',
          { tanggal, aktivitas, status, prioritas, pic, kendala, tindak_lanjut: tindak, urutan, diubah_pada: now },
          'id = ?',
          [id],
        );
      } else {
        this.auth.aclRequireUser(me, 'logbook.create');
        id = await this.newItemId();
        await this.prisma.dbInsert('logbook_items', {
          id, tanggal, aktivitas, status, prioritas, pic, kendala, tindak_lanjut: tindak,
          carry_dari: null, urutan: await this.nextUrut(tanggal),
          dibuat_oleh: me.username, dibuat_pada: now, diubah_pada: now,
        });
      }
      const row = await this.prisma.dbOne('SELECT * FROM logbook_items WHERE id = ?', [id]);
      return { ok: true, id, item: this.fmtItem(row!) };
    });
  }

  async tlSetItemStatus(token: unknown, rawId: unknown, rawStatus: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const status = this.pick(rawStatus, ITEM_STATUS, 'Status item');
    const id = s(rawId);
    if (!id) fail('Item logbook tidak valid.');
    return this.prisma.tx(async () => {
      const cur = await this.prisma.dbOne('SELECT * FROM logbook_items WHERE id = ?', [id]);
      if (!cur) fail('Item logbook tidak ditemukan.');
      if (!this.canEditItem(me, s(cur.dibuat_oleh))) {
        fail('Hanya Administrator, pengguna dengan izin ubah, atau pembuat item yang dapat mengubah item ini.');
      }
      if (status === 'Problem' && (!s(cur.kendala) || !s(cur.tindak_lanjut))) {
        fail('Status "Problem" wajib disertai catatan kendala & tindak lanjut. Gunakan tombol Ubah untuk mengisinya.');
      }
      await this.prisma.dbUpdate('logbook_items', { status, diubah_pada: nowSql() }, 'id = ?', [id]);
      const row = await this.prisma.dbOne('SELECT * FROM logbook_items WHERE id = ?', [id]);
      return { ok: true, item: this.fmtItem(row!) };
    });
  }

  async tlDeleteItem(token: unknown, rawId: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const id = s(rawId);
    if (!id) fail('Item logbook tidak valid.');
    return this.prisma.tx(async () => {
      const cur = await this.prisma.dbOne('SELECT id, dibuat_oleh FROM logbook_items WHERE id = ?', [id]);
      if (!cur) fail('Item logbook tidak ditemukan.');
      if (!this.canDelete(me, s(cur.dibuat_oleh))) {
        fail('Hanya Administrator atau pembuat item yang dapat menghapus item ini.');
      }
      for (const f of await this.prisma.dbAll('SELECT file_id FROM logbook_files WHERE item_id = ?', [id])) {
        await this.storage.deleteStoredFile(f.file_id);
      }
      await this.prisma.dbExec('DELETE FROM logbook_files WHERE item_id = ?', [id]);
      await this.prisma.dbExec('DELETE FROM logbook_items WHERE id = ?', [id]);
      return { ok: true, id };
    });
  }

  async tlSaveDay(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const tanggal = simReqDate(data.tanggal, 'Tanggal logbook');
    const rencana = cut(data.rencana, 4000);
    const catatan = cut(data.catatan, 4000);
    return this.prisma.tx(async () => {
      const cur = await this.prisma.dbOne('SELECT tanggal FROM logbook_days WHERE tanggal = ?', [tanggal]);
      if (!rencana && !catatan) {
        if (cur) await this.prisma.dbExec('DELETE FROM logbook_days WHERE tanggal = ?', [tanggal]);
        return { ok: true, deleted: true, tanggal };
      }
      const now = nowSql();
      if (cur) {
        await this.prisma.dbUpdate('logbook_days', { rencana, catatan, diubah_pada: now }, 'tanggal = ?', [tanggal]);
      } else {
        await this.prisma.dbInsert('logbook_days', {
          tanggal, rencana, catatan, dibuat_oleh: me.username, dibuat_pada: now, diubah_pada: now,
        });
      }
      const row = await this.prisma.dbOne('SELECT * FROM logbook_days WHERE tanggal = ?', [tanggal]);
      return { ok: true, day: this.fmtDay(row!) };
    });
  }

  private async carryPlan(tanggal: string, sourceDate: unknown): Promise<Record<string, any>> {
    let src = simDate(sourceDate);
    if (!src) {
      src = fmtDate(await this.prisma.dbVal('SELECT MAX(tanggal) FROM logbook_items WHERE tanggal < ?', [tanggal]));
    }
    if (!src) return { source: '', pending: [], todo: [], skip: 0 };
    if (src >= tanggal) {
      return { source: src, pending: [], todo: [], skip: 0, error: 'Tanggal sumber carry-over harus sebelum tanggal tujuan.' };
    }
    const pending = (await this.itemsBetween(src, src)).filter((x) => x.status !== 'Done');
    const target = await this.itemsBetween(tanggal, tanggal);
    const ada = new Set(target.map((x) => `${x.carryDari || ''}|${String(x.aktivitas).toLowerCase()}`));
    const todo = pending.filter((x) => !ada.has(`${src}|${String(x.aktivitas).toLowerCase()}`));
    return { source: src, pending, todo, skip: pending.length - todo.length };
  }

  async tlCarryPreview(token: unknown, rawTanggal: unknown, sourceDate: unknown = ''): Promise<Record<string, any>> {
    await this.auth.getSessionUser(token);
    const tgl = simReqDate(rawTanggal, 'Tanggal tujuan');
    const plan = await this.carryPlan(tgl, sourceDate);
    if (!plan.source) {
      return { ok: false, source: '', pending: 0, skip: 0, items: [], message: 'Tidak ada tanggal sebelumnya yang memiliki item logbook.' };
    }
    if (plan.error) {
      return { ok: false, source: plan.source, pending: 0, skip: 0, items: [], message: plan.error };
    }
    const todo = plan.todo as Array<Record<string, any>>;
    let msg = '';
    if (!todo.length) {
      msg = plan.pending.length
        ? `Semua item belum Done dari tanggal ${plan.source} sudah ada pada tanggal ${tgl}.`
        : `Semua item pada tanggal ${plan.source} sudah berstatus Done. Tidak ada yang perlu di-carry-over.`;
    }
    return {
      ok: todo.length > 0,
      source: plan.source,
      pending: plan.pending.length,
      skip: plan.skip,
      items: todo.map((x) => ({ aktivitas: x.aktivitas, status: x.status })),
      message: msg,
    };
  }

  async tlCarryOver(token: unknown, rawTanggal: unknown, sourceDate: unknown = ''): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const tgl = simReqDate(rawTanggal, 'Tanggal tujuan');
    return this.prisma.tx(async () => {
      const plan = await this.carryPlan(tgl, sourceDate);
      if (!plan.source) fail('Tidak ada tanggal sebelumnya yang memiliki item logbook.');
      if (plan.error) fail(plan.error);
      if (!plan.pending.length) {
        fail(`Semua item pada tanggal ${plan.source} sudah berstatus Done. Tidak ada yang perlu di-carry-over.`);
      }
      const todo = plan.todo as Array<Record<string, any>>;
      if (!todo.length) fail(`Semua item belum Done dari tanggal ${plan.source} sudah ada pada tanggal ${tgl}.`);
      let urut = (await this.nextUrut(tgl)) - 1;
      const out: Array<Record<string, any>> = [];
      const now = nowSql();
      for (const x of todo) {
        urut++;
        const id = await this.newItemId();
        await this.prisma.dbInsert('logbook_items', {
          id, tanggal: tgl, aktivitas: x.aktivitas, status: x.status, prioritas: x.prioritas,
          pic: x.pic, kendala: x.kendala, tindak_lanjut: x.tindakLanjut, carry_dari: plan.source,
          urutan: urut, dibuat_oleh: me.username, dibuat_pada: now, diubah_pada: now,
        });
        const row = await this.prisma.dbOne('SELECT * FROM logbook_items WHERE id = ?', [id]);
        out.push(this.fmtItem(row!));
      }
      return { ok: true, copied: out.length, skipped: plan.skip, source: plan.source, items: out };
    });
  }

  async tlUploadFiles(token: unknown, rawItemId: unknown, files: unknown, keterangan: unknown = ''): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const itemId = s(rawItemId);
    if (!itemId) fail('Item logbook tidak valid.');
    if (!Array.isArray(files) || !files.length) fail('Tidak ada berkas yang diunggah.');
    const list = files.slice(0, MAX_FILES);
    const ket = cut(keterangan, 300);
    const cfg = await this.auth.getAppConfig();
    return this.prisma.tx(async () => {
      if (!(await this.prisma.dbOne('SELECT id FROM logbook_items WHERE id = ?', [itemId]))) {
        fail('Item logbook tidak ditemukan.');
      }
      const out: Array<Record<string, any>> = [];
      for (const f of list) {
        const chk = await this.storage.compressImageIfNeeded(this.storage.checkBase64File(cfg, f));
        const st = await this.storage.storeUploadedFile(`logbook/${itemId}`, chk);
        const idFile = `LBF-${nowCompactStamp()}-${randomInt(100, 1000)}`;
        const now = nowSql();
        await this.prisma.dbInsert('logbook_files', {
          id: idFile, item_id: itemId, nama: st.nama, keterangan: ket, tipe: st.tipe,
          ukuran_kb: st.kb, file_id: st.fileId, url: '', diunggah_oleh: me.nama, waktu_unggah: now,
        });
        out.push({
          id: idFile, itemId, nama: st.nama, keterangan: ket, tipe: st.tipe, kb: st.kb,
          fileId: st.fileId, url: st.url, oleh: me.nama, waktu: fmtDatetime(now),
        });
      }
      return { ok: true, itemId, files: out };
    });
  }

  async tlDeleteFile(token: unknown, rawIdFile: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const idFile = s(rawIdFile);
    if (!idFile) fail('Lampiran tidak valid.');
    return this.prisma.tx(async () => {
      const row = await this.prisma.dbOne('SELECT * FROM logbook_files WHERE id = ?', [idFile]);
      if (!row) fail('Lampiran tidak ditemukan.');
      if (!this.canDelete(me, s(row.diunggah_oleh))) {
        fail('Hanya Administrator atau pengunggah yang dapat menghapus lampiran ini.');
      }
      await this.storage.deleteStoredFile(row.file_id);
      await this.prisma.dbExec('DELETE FROM logbook_files WHERE id = ?', [idFile]);
      return { ok: true, id: idFile, itemId: s(row.item_id) };
    });
  }
}
