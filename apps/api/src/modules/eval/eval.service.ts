import { Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import type { SessionUserDto } from '@simita/shared';
import { PrismaService, type DbRow } from '../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { StorageService } from '../../storage/storage.service';
import { fail } from '../../common/app-error';
import {
  cut,
  fmtDate,
  fmtDatetime,
  nowCompactStamp,
  nowSql,
  s,
  simReqDate,
  todayStr,
  toInt,
  toNum,
} from '../../common/helpers';

const PAHAM = ['Ya', 'Sebagian', 'Tidak'];
const KEMAMPUAN = ['Belum', 'Dasar', 'Cukup', 'Mahir'];
const INTERVALS: Record<string, string> = {
  '1_week': '1 minggu',
  '1_month': '1 bulan',
  '3_months': '3 bulan',
  '6_months': '6 bulan',
  '12_months': '12 bulan',
};

const USER_SQL = `SELECT eu.*, r.nama AS master_ruangan, su.nama AS supervisor_nama
  FROM eval_users eu
  LEFT JOIN ruangan r ON r.id = eu.room_id
  LEFT JOIN users su ON su.id = eu.supervisor_id
  ORDER BY COALESCE(r.nama, eu.ruangan) ASC, eu.nama ASC`;

@Injectable()
export class EvalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly storage: StorageService,
  ) {}

  private isAdmin(me: SessionUserDto): boolean {
    return me.role.toLowerCase() === 'admin';
  }

  private intervalLabel(i: string): string {
    return INTERVALS[i] ?? INTERVALS['1_month'];
  }

  private async canEdit(me: SessionUserDto, mapId: string, moduleId: string): Promise<boolean> {
    if (this.isAdmin(me)) return true;
    const map = await this.prisma.dbOne('SELECT username, supervisor_id FROM eval_users WHERE id = ?', [mapId]);
    const mod = await this.prisma.dbOne('SELECT pic_user_id FROM eval_modules WHERE id = ?', [moduleId]);
    if (!map || !mod) return false;
    return (
      (s(map.username) !== '' && s(map.username).toLowerCase() === me.username.toLowerCase()) ||
      s(map.supervisor_id) === me.id ||
      s(mod.pic_user_id) === me.id
    );
  }

  private async requireEdit(me: SessionUserDto, mapId: string, moduleId: string): Promise<void> {
    if (!(await this.canEdit(me, mapId, moduleId))) {
      fail('Akses ditolak: evaluasi ini hanya dapat diubah oleh user terkait, atasannya, atau PIC modul.', 403);
    }
  }

  private pick(v: unknown, list: string[], label: string): string {
    const val = s(v);
    if (!val) fail(`${label} wajib dipilih.`);
    for (const x of list) if (x.toLowerCase() === val.toLowerCase()) return x;
    fail(`${label} "${val}" tidak valid. Pilihan: ${list.join(', ')}.`);
  }

  private status(v: unknown): string {
    const st = (s(v) || 'Aktif').toLowerCase();
    if (st === 'aktif') return 'Aktif';
    if (st === 'nonaktif') return 'Nonaktif';
    fail('Status harus "Aktif" atau "Nonaktif".');
  }

  private async nextId(table: string, prefix: string): Promise<string> {
    const rows = await this.prisma.dbAll(`SELECT id FROM \`${table}\``);
    let max = 0;
    for (const r of rows) {
      const m = /-(\d+)$/.exec(String(r.id || ''));
      if (m && Number(m[1]) > max) max = Number(m[1]);
    }
    return `${prefix}-${String(max + 1).padStart(3, '0')}`;
  }

  private async urut(v: unknown, table: string, moduleId: string | null, cur: DbRow | null): Promise<number> {
    const raw = s(v).replace(',', '.');
    if (raw !== '') {
      const n = Number.isFinite(Number(raw)) ? Math.round(Number(raw)) : 0;
      return Math.max(0, Math.min(9999, n));
    }
    if (cur) return Math.round(toNum(cur.urutan));
    const mx =
      moduleId !== null
        ? toInt(await this.prisma.dbVal(`SELECT COALESCE(MAX(urutan),0) FROM \`${table}\` WHERE module_id = ?`, [moduleId]))
        : toInt(await this.prisma.dbVal(`SELECT COALESCE(MAX(urutan),0) FROM \`${table}\``));
    return Math.min(mx + 1, 9999);
  }

  private fmtModule(r: DbRow): Record<string, any> {
    const interval = s(r.evaluation_interval) || '1_month';
    return {
      id: s(r.id), nama: s(r.nama), deskripsi: String(r.deskripsi ?? ''), urutan: toInt(r.urutan),
      status: s(r.status) || 'Aktif', picUserId: s(r.pic_user_id), picName: s(r.pic_nama),
      interval, intervalLabel: this.intervalLabel(interval),
      dibuat: fmtDatetime(r.dibuat_pada), diubah: fmtDatetime(r.diubah_pada),
    };
  }

  private fmtFeature(r: DbRow): Record<string, any> {
    return {
      id: s(r.id), moduleId: s(r.module_id), nama: s(r.nama), deskripsi: String(r.deskripsi ?? ''),
      urutan: toInt(r.urutan), status: s(r.status) || 'Aktif', dibuat: fmtDatetime(r.dibuat_pada),
    };
  }

  private fmtUser(r: DbRow): Record<string, any> {
    return {
      id: s(r.id), roomId: r.room_id === null || r.room_id === undefined ? '' : String(r.room_id),
      ruangan: s(r.master_ruangan) || s(r.ruangan), nama: s(r.nama), jabatan: s(r.jabatan),
      username: s(r.username), supervisorId: s(r.supervisor_id), supervisorName: s(r.supervisor_nama),
      status: s(r.status) || 'Aktif', dibuat: fmtDatetime(r.dibuat_pada),
    };
  }

  private fmtAssessment(r: DbRow): Record<string, any> {
    return {
      id: s(r.id), tanggal: fmtDate(r.tanggal), mapId: s(r.map_id), ruangan: s(r.ruangan),
      user: s(r.nama_user), moduleId: s(r.module_id), modul: s(r.nama_modul),
      featureId: s(r.feature_id), fitur: s(r.nama_fitur), paham: s(r.paham), kemampuan: s(r.kemampuan),
      kendala: String(r.kendala ?? ''), evaluator: s(r.evaluator),
      dibuat: fmtDatetime(r.dibuat_pada), diubah: fmtDatetime(r.diubah_pada),
    };
  }

  private fmtFile(r: DbRow): Record<string, any> {
    const fid = s(r.file_id);
    return {
      id: s(r.id), mapId: s(r.map_id), featureId: s(r.feature_id), ruangan: s(r.ruangan),
      user: s(r.nama_user), modul: s(r.nama_modul), fitur: s(r.nama_fitur), nama: s(r.nama),
      keterangan: String(r.keterangan ?? ''), tipe: s(r.tipe), kb: toNum(r.ukuran_kb),
      fileId: fid, url: this.storage.fileUrl(fid), oleh: s(r.diunggah_oleh), waktu: fmtDatetime(r.waktu_unggah),
    };
  }

  async evGetData(token: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const modules = (
      await this.prisma.dbAll(
        'SELECT m.*, u.nama AS pic_nama FROM eval_modules m LEFT JOIN users u ON u.id = m.pic_user_id ORDER BY m.urutan ASC, m.nama ASC',
      )
    ).map((r) => this.fmtModule(r));
    const features = (await this.prisma.dbAll('SELECT * FROM eval_features ORDER BY urutan ASC, nama ASC')).map((r) => this.fmtFeature(r));
    const users = (await this.prisma.dbAll(USER_SQL)).map((r) => this.fmtUser(r));
    const nilai = (await this.prisma.dbAll('SELECT * FROM eval_assessments ORDER BY tanggal DESC, id DESC')).map((r) => this.fmtAssessment(r));
    const files = (await this.prisma.dbAll('SELECT * FROM eval_files ORDER BY waktu_unggah ASC, id ASC')).map((r) => this.fmtFile(r));
    const rooms = await this.prisma.dbAll("SELECT id, kode, nama FROM ruangan WHERE status = 'Aktif' ORDER BY nama ASC");
    const accountUsers = await this.prisma.dbAll(
      "SELECT id, username, nama, role, unit FROM users WHERE status = 'Aktif' ORDER BY nama ASC",
    );

    const byMod = new Map<string, Array<Record<string, any>>>();
    for (const f of features) {
      if (!byMod.has(f.moduleId)) byMod.set(f.moduleId, []);
      byMod.get(f.moduleId)!.push(f);
    }
    const stats = {
      modul: modules.length, fitur: features.length, user: users.length, evaluasi: nilai.length,
      paham: { ya: 0, sebagian: 0, tidak: 0 } as Record<string, number>,
      kemampuan: { belum: 0, dasar: 0, cukup: 0, mahir: 0 } as Record<string, number>,
      kendala: 0,
    };
    for (const n of nilai) {
      const p = String(n.paham).toLowerCase();
      if (p in stats.paham) stats.paham[p]++;
      const k = String(n.kemampuan).toLowerCase();
      if (k in stats.kemampuan) stats.kemampuan[k]++;
      if (s(n.kendala)) stats.kendala++;
    }

    // Edit rights per map/module for UI (user, supervisor, module PIC)
    const editable: string[] = [];
    if (!this.isAdmin(me)) {
      for (const u of users) {
        for (const m of modules) {
          const isSelf = u.username && u.username.toLowerCase() === me.username.toLowerCase();
          if (isSelf || u.supervisorId === me.id || m.picUserId === me.id) editable.push(`${u.id}|${m.id}`);
        }
      }
    }

    return {
      me: { id: me.id, nama: me.nama, username: me.username, role: me.role, unit: me.unit },
      today: todayStr(),
      isAdmin: this.isAdmin(me),
      canExport: this.auth.aclCan(me, 'evaluation.export'),
      editable,
      pahamList: PAHAM,
      kemampuanList: KEMAMPUAN,
      modules: modules.map((m) => ({ ...m, features: byMod.get(m.id) || [] })),
      features,
      users,
      rooms,
      accountUsers,
      assessments: nilai,
      files,
      stats,
    };
  }

  async evSaveModule(token: unknown, raw: unknown): Promise<Record<string, any>> {
    await this.auth.requireAdmin(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    let id = s(data.id);
    const nama = cut(data.nama, 120);
    if (!nama) fail('Nama modul wajib diisi.');
    const deskripsi = cut(data.deskripsi, 1000);
    const status = this.status(data.status);
    const interval = s(data.interval || '1_month');
    if (!(interval in INTERVALS)) fail('Jadwal evaluasi tidak valid.');
    const picUserId = s(data.picUserId);
    if (picUserId && !(await this.prisma.dbOne("SELECT id FROM users WHERE id = ? AND status = 'Aktif'", [picUserId]))) {
      fail('PIC modul harus dipilih dari akun Manajemen User yang aktif.');
    }
    return this.prisma.tx(async () => {
      let cur: DbRow | null = null;
      if (id) {
        cur = await this.prisma.dbOne('SELECT * FROM eval_modules WHERE id = ?', [id]);
        if (!cur) fail('Modul tidak ditemukan.');
      }
      if (await this.prisma.dbOne('SELECT id FROM eval_modules WHERE LOWER(nama) = LOWER(?) AND id <> ?', [nama, id])) {
        fail(`Nama modul "${nama}" sudah ada.`);
      }
      const urutan = await this.urut(data.urutan, 'eval_modules', null, cur);
      const now = nowSql();
      const row = {
        nama, deskripsi, urutan, status, pic_user_id: picUserId || null,
        evaluation_interval: interval, diubah_pada: now,
      };
      if (cur) {
        await this.prisma.dbUpdate('eval_modules', row, 'id = ?', [id]);
      } else {
        id = await this.nextId('eval_modules', 'MOD');
        await this.prisma.dbInsert('eval_modules', { id, ...row, dibuat_pada: now });
      }
      return { ok: true, id };
    });
  }

  async evDeleteModule(token: unknown, rawId: unknown): Promise<Record<string, any>> {
    await this.auth.requireAdmin(token);
    const id = s(rawId);
    return this.prisma.tx(async () => {
      const cur = await this.prisma.dbOne('SELECT * FROM eval_modules WHERE id = ?', [id]);
      if (!cur) fail('Modul tidak ditemukan.');
      const fc = toInt(await this.prisma.dbVal('SELECT COUNT(*) FROM eval_features WHERE module_id = ?', [id]));
      if (fc > 0) fail(`Modul "${s(cur.nama)}" masih memiliki ${fc} fitur. Hapus fiturnya terlebih dahulu.`);
      const nc = toInt(await this.prisma.dbVal('SELECT COUNT(*) FROM eval_assessments WHERE module_id = ?', [id]));
      if (nc > 0) fail(`Modul "${s(cur.nama)}" sudah memiliki ${nc} data evaluasi dan tidak dapat dihapus. Nonaktifkan saja modulnya.`);
      await this.prisma.dbExec('DELETE FROM eval_modules WHERE id = ?', [id]);
      return { ok: true, id };
    });
  }

  async evSaveFeature(token: unknown, raw: unknown): Promise<Record<string, any>> {
    await this.auth.requireAdmin(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    let id = s(data.id);
    const moduleId = s(data.moduleId);
    const nama = cut(data.nama, 160);
    if (!nama) fail('Nama fitur wajib diisi.');
    const deskripsi = cut(data.deskripsi, 1000);
    const status = this.status(data.status);
    return this.prisma.tx(async () => {
      const mod = await this.prisma.dbOne('SELECT * FROM eval_modules WHERE id = ?', [moduleId]);
      if (!mod) fail('Modul induk tidak ditemukan.');
      let cur: DbRow | null = null;
      if (id) {
        cur = await this.prisma.dbOne('SELECT * FROM eval_features WHERE id = ?', [id]);
        if (!cur) fail('Fitur tidak ditemukan.');
        if (s(cur.module_id) !== s(mod.id)) fail(`Fitur "${s(cur.nama)}" bukan bagian dari modul "${s(mod.nama)}".`);
      }
      if (await this.prisma.dbOne('SELECT id FROM eval_features WHERE module_id = ? AND LOWER(nama) = LOWER(?) AND id <> ?', [mod.id, nama, id])) {
        fail(`Fitur "${nama}" sudah ada pada modul ini.`);
      }
      const urutan = await this.urut(data.urutan, 'eval_features', s(mod.id), cur);
      const now = nowSql();
      if (cur) {
        await this.prisma.dbUpdate('eval_features', { module_id: mod.id, nama, deskripsi, urutan, status, diubah_pada: now }, 'id = ?', [id]);
      } else {
        id = await this.nextId('eval_features', 'FTR');
        await this.prisma.dbInsert('eval_features', {
          id, module_id: mod.id, nama, deskripsi, urutan, status, dibuat_pada: now, diubah_pada: now,
        });
      }
      return { ok: true, id };
    });
  }

  async evDeleteFeature(token: unknown, rawId: unknown): Promise<Record<string, any>> {
    await this.auth.requireAdmin(token);
    const id = s(rawId);
    return this.prisma.tx(async () => {
      const cur = await this.prisma.dbOne('SELECT * FROM eval_features WHERE id = ?', [id]);
      if (!cur) fail('Fitur tidak ditemukan.');
      const nc = toInt(await this.prisma.dbVal('SELECT COUNT(*) FROM eval_assessments WHERE feature_id = ?', [id]));
      if (nc > 0) fail(`Fitur "${s(cur.nama)}" sudah memiliki ${nc} data evaluasi dan tidak dapat dihapus. Nonaktifkan saja fiturnya.`);
      await this.prisma.dbExec('DELETE FROM eval_features WHERE id = ?', [id]);
      return { ok: true, id, moduleId: s(cur.module_id) };
    });
  }

  async evSaveUserMap(token: unknown, raw: unknown): Promise<Record<string, any>> {
    await this.auth.requireAdmin(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    let id = s(data.id);
    const roomIdValue = s(data.roomId);
    if (roomIdValue && !/^\d+$/.test(roomIdValue)) fail('Pilihan ruangan tidak valid.');
    const roomId = toInt(roomIdValue, 0);
    const room = roomId > 0 ? await this.prisma.dbOne("SELECT id, nama FROM ruangan WHERE id = ? AND status = 'Aktif'", [roomId]) : null;
    if (!room) fail('Ruangan wajib dipilih dari Master Ruangan yang aktif.');
    const ruangan = s(room.nama);
    const nama = cut(data.nama, 120);
    if (!nama) fail('Nama user wajib diisi.');
    const jabatan = cut(data.jabatan, 120);
    const username = cut(data.username, 60);
    const supervisorId = s(data.supervisorId);
    if (supervisorId && !(await this.prisma.dbOne("SELECT id FROM users WHERE id = ? AND status = 'Aktif'", [supervisorId]))) {
      fail('Atasan harus dipilih dari akun Manajemen User yang aktif.');
    }
    const status = this.status(data.status);
    return this.prisma.tx(async () => {
      let cur: DbRow | null = null;
      if (id) {
        cur = await this.prisma.dbOne('SELECT * FROM eval_users WHERE id = ?', [id]);
        if (!cur) fail('Pemetaan user tidak ditemukan.');
      }
      if (await this.prisma.dbOne('SELECT id FROM eval_users WHERE LOWER(ruangan) = LOWER(?) AND LOWER(nama) = LOWER(?) AND id <> ?', [ruangan, nama, id])) {
        fail(`User "${nama}" pada ruangan "${ruangan}" sudah dipetakan.`);
      }
      const now = nowSql();
      const row = {
        room_id: roomId, ruangan, nama, jabatan, username,
        supervisor_id: supervisorId || null, status, diubah_pada: now,
      };
      if (cur) {
        await this.prisma.dbUpdate('eval_users', row, 'id = ?', [id]);
      } else {
        id = await this.nextId('eval_users', 'MAP');
        await this.prisma.dbInsert('eval_users', { id, ...row, dibuat_pada: now });
      }
      return { ok: true, id };
    });
  }

  async evDeleteUserMap(token: unknown, rawId: unknown): Promise<Record<string, any>> {
    await this.auth.requireAdmin(token);
    const id = s(rawId);
    return this.prisma.tx(async () => {
      const cur = await this.prisma.dbOne('SELECT * FROM eval_users WHERE id = ?', [id]);
      if (!cur) fail('Pemetaan user tidak ditemukan.');
      const nc = toInt(await this.prisma.dbVal('SELECT COUNT(*) FROM eval_assessments WHERE map_id = ?', [id]));
      if (nc > 0) fail(`User "${s(cur.nama)}" sudah memiliki ${nc} data evaluasi dan tidak dapat dihapus. Nonaktifkan saja pemetaannya.`);
      await this.prisma.dbExec('DELETE FROM eval_users WHERE id = ?', [id]);
      return { ok: true, id };
    });
  }

  async evImportUsers(token: unknown): Promise<Record<string, any>> {
    await this.auth.requireAdmin(token);
    return this.prisma.tx(async () => {
      const users = await this.auth.listUsers();
      const existing = await this.prisma.dbAll('SELECT username, nama FROM eval_users');
      const byUser = new Set<string>();
      const byName = new Set<string>();
      for (const r of existing) {
        if (s(r.username)) byUser.add(s(r.username).toLowerCase());
        byName.add(s(r.nama).toLowerCase());
      }
      let added = 0;
      let skipped = 0;
      let unmatchedRooms = 0;
      const now = nowSql();
      for (const u of users) {
        if ((u.status || 'Aktif') !== 'Aktif') { skipped++; continue; }
        const uname = s(u.username).toLowerCase();
        const nama = s(u.nama);
        if (!nama) { skipped++; continue; }
        if ((uname && byUser.has(uname)) || byName.has(nama.toLowerCase())) { skipped++; continue; }
        const unit = s(u.unit) || 'Instalasi SIMRS';
        const room = await this.prisma.dbOne("SELECT id, nama FROM ruangan WHERE LOWER(nama) = LOWER(?) AND status = 'Aktif'", [unit]);
        if (!room) { skipped++; unmatchedRooms++; continue; }
        await this.prisma.dbInsert('eval_users', {
          id: await this.nextId('eval_users', 'MAP'), room_id: toInt(room.id), ruangan: s(room.nama),
          nama, jabatan: s(u.unit), username: s(u.username), status: 'Aktif',
          dibuat_pada: now, diubah_pada: now,
        });
        if (uname) byUser.add(uname);
        byName.add(nama.toLowerCase());
        added++;
      }
      const all = (await this.prisma.dbAll(USER_SQL)).map((r) => this.fmtUser(r));
      return { ok: true, added, skipped, unmatchedRooms, users: all };
    });
  }

  async evSaveChecklist(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const tanggal = simReqDate(data.tanggal, 'Tanggal evaluasi');
    const rowsIn = data.rows;
    if (!Array.isArray(rowsIn) || !rowsIn.length) fail('Tidak ada fitur yang dikirim untuk disimpan.');
    return this.prisma.tx(async () => {
      const map = await this.prisma.dbOne('SELECT * FROM eval_users WHERE id = ?', [s(data.user_id)]);
      if (!map) fail('Pemetaan user tidak ditemukan. Pilih user terlebih dahulu.');
      if (s(map.status) !== 'Aktif') fail(`Pemetaan user "${s(map.nama)}" berstatus Nonaktif.`);
      const mod = await this.prisma.dbOne('SELECT * FROM eval_modules WHERE id = ?', [s(data.module_id)]);
      if (!mod) fail('Modul tidak ditemukan.');
      await this.requireEdit(me, s(map.id), s(mod.id));
      const feats = await this.prisma.dbAll('SELECT * FROM eval_features WHERE module_id = ?', [mod.id]);
      if (!feats.length) fail(`Modul "${s(mod.nama)}" belum memiliki fitur.`);
      const byId = new Map(feats.map((f) => [s(f.id), f]));
      const existing = await this.prisma.dbAll('SELECT * FROM eval_assessments WHERE map_id = ? AND module_id = ?', [map.id, mod.id]);
      const byFeat = new Map<string, DbRow[]>();
      for (const ex of existing) {
        const k = s(ex.feature_id);
        if (!byFeat.has(k)) byFeat.set(k, []);
        byFeat.get(k)!.push(ex);
      }
      let created = 0;
      let updated = 0;
      let removed = 0;
      const toDelete: string[] = [];
      for (const row of rowsIn) {
        if (!row || typeof row !== 'object') continue;
        const fid = s(row.feature_id);
        const f = byId.get(fid);
        if (!f) fail(`Ada data fitur yang bukan bagian dari modul "${s(mod.nama)}". Muat ulang halaman.`);
        let paham = s(row.paham);
        let kem = s(row.kemampuan);
        const kendala = cut(row.kendala, 1000);
        const found = byFeat.get(fid) || [];
        const cur = found[0] || null;
        for (let i = 1; i < found.length; i++) toDelete.push(s(found[i].id));
        if (!paham && !kem && !kendala) {
          if (cur) toDelete.push(s(cur.id));
          continue;
        }
        if (!paham) fail(`Fitur "${s(f.nama)}": checklist pemahaman wajib dipilih.`);
        if (!kem) fail(`Fitur "${s(f.nama)}": tingkat kemampuan wajib dipilih.`);
        paham = this.pick(paham, PAHAM, 'Pemahaman');
        kem = this.pick(kem, KEMAMPUAN, 'Tingkat kemampuan');
        const now = nowSql();
        const obj: Record<string, unknown> = {
          tanggal, map_id: map.id, ruangan: map.ruangan, nama_user: map.nama,
          module_id: mod.id, nama_modul: mod.nama, feature_id: f.id, nama_fitur: f.nama,
          paham, kemampuan: kem, kendala, evaluator: me.nama, diubah_pada: now,
        };
        if (cur) {
          const changed =
            fmtDate(cur.tanggal) !== tanggal || s(cur.paham) !== paham ||
            s(cur.kemampuan) !== kem || s(cur.kendala) !== kendala;
          if (changed) {
            await this.prisma.dbUpdate('eval_assessments', obj, 'id = ?', [cur.id]);
            updated++;
          }
        } else {
          obj.id = await this.nextId('eval_assessments', 'EVA');
          obj.dibuat_pada = now;
          await this.prisma.dbInsert('eval_assessments', obj);
          created++;
        }
      }
      for (const idDel of toDelete) {
        removed += await this.prisma.dbExec('DELETE FROM eval_assessments WHERE id = ?', [idDel]);
      }
      const out = (
        await this.prisma.dbAll('SELECT * FROM eval_assessments WHERE map_id = ? AND module_id = ? ORDER BY tanggal DESC, id DESC', [map.id, mod.id])
      ).map((r) => this.fmtAssessment(r));
      return { ok: true, created, updated, removed, assessments: out };
    });
  }

  async evSaveAssessment(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const id = s(data.id);
    if (!id) fail('Data evaluasi tidak valid.');
    const paham = this.pick(data.paham, PAHAM, 'Pemahaman');
    const kem = this.pick(data.kemampuan, KEMAMPUAN, 'Tingkat kemampuan');
    const kendala = cut(data.kendala, 1000);
    return this.prisma.tx(async () => {
      const cur = await this.prisma.dbOne('SELECT * FROM eval_assessments WHERE id = ?', [id]);
      if (!cur) fail('Data evaluasi tidak ditemukan.');
      await this.requireEdit(me, s(cur.map_id), s(cur.module_id));
      const tanggal = simReqDate(data.tanggal ?? cur.tanggal, 'Tanggal evaluasi');
      await this.prisma.dbUpdate(
        'eval_assessments',
        { tanggal, paham, kemampuan: kem, kendala, evaluator: s(cur.evaluator) || me.nama, diubah_pada: nowSql() },
        'id = ?',
        [id],
      );
      const row = await this.prisma.dbOne('SELECT * FROM eval_assessments WHERE id = ?', [id]);
      return { ok: true, assessment: this.fmtAssessment(row!) };
    });
  }

  async evDeleteAssessment(token: unknown, rawId: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const id = s(rawId);
    return this.prisma.tx(async () => {
      const cur = await this.prisma.dbOne('SELECT * FROM eval_assessments WHERE id = ?', [id]);
      if (!cur) fail('Data evaluasi tidak ditemukan.');
      await this.requireEdit(me, s(cur.map_id), s(cur.module_id));
      await this.prisma.dbExec('DELETE FROM eval_assessments WHERE id = ?', [id]);
      return { ok: true, id, mapId: s(cur.map_id), moduleId: s(cur.module_id) };
    });
  }

  async evUploadFiles(token: unknown, rawMapId: unknown, rawFeatureId: unknown, files: unknown, keterangan: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const mapId = s(rawMapId);
    const featureId = s(rawFeatureId);
    if (!mapId || !featureId) fail('User / fitur evaluasi tidak valid.');
    if (!Array.isArray(files) || !files.length) fail('Tidak ada berkas yang diunggah.');
    const list = files.slice(0, 10);
    const ket = cut(keterangan, 300);
    const cfg = await this.auth.getAppConfig();
    return this.prisma.tx(async () => {
      const map = await this.prisma.dbOne('SELECT * FROM eval_users WHERE id = ?', [mapId]);
      if (!map) fail('Pemetaan user tidak ditemukan.');
      const f = await this.prisma.dbOne('SELECT * FROM eval_features WHERE id = ?', [featureId]);
      if (!f) fail('Fitur tidak ditemukan.');
      const mod = await this.prisma.dbOne('SELECT * FROM eval_modules WHERE id = ?', [f.module_id]);
      await this.requireEdit(me, s(map.id), s(f.module_id));
      const out: Array<Record<string, any>> = [];
      for (const file of list) {
        const chk = await this.storage.compressImageIfNeeded(this.storage.checkBase64File(cfg, file));
        const st = await this.storage.storeUploadedFile('evaluasi', chk);
        const idFile = `EVF-${nowCompactStamp()}-${randomInt(100, 1000)}`;
        const now = nowSql();
        await this.prisma.dbInsert('eval_files', {
          id: idFile, map_id: map.id, feature_id: f.id, ruangan: map.ruangan, nama_user: map.nama,
          nama_modul: mod ? mod.nama : '', nama_fitur: f.nama, nama: st.nama, keterangan: ket,
          tipe: st.tipe, ukuran_kb: st.kb, file_id: st.fileId, url: '', diunggah_oleh: me.nama, waktu_unggah: now,
        });
        out.push({
          id: idFile, mapId: s(map.id), featureId: s(f.id), ruangan: s(map.ruangan), user: s(map.nama),
          modul: mod ? s(mod.nama) : '', fitur: s(f.nama), nama: st.nama, keterangan: ket, tipe: st.tipe,
          kb: st.kb, fileId: st.fileId, url: st.url, oleh: me.nama, waktu: fmtDatetime(now),
        });
      }
      return { ok: true, files: out };
    });
  }

  async evDeleteFile(token: unknown, rawIdFile: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const idFile = s(rawIdFile);
    if (!idFile) fail('Lampiran tidak valid.');
    return this.prisma.tx(async () => {
      const row = await this.prisma.dbOne('SELECT * FROM eval_files WHERE id = ?', [idFile]);
      if (!row) fail('Lampiran tidak ditemukan.');
      const feature = await this.prisma.dbOne('SELECT module_id FROM eval_features WHERE id = ?', [row.feature_id]);
      if (!feature) fail('Fitur evaluasi lampiran tidak ditemukan.');
      await this.requireEdit(me, s(row.map_id), s(feature.module_id));
      await this.storage.deleteStoredFile(row.file_id);
      await this.prisma.dbExec('DELETE FROM eval_files WHERE id = ?', [idFile]);
      return { ok: true, id: idFile, mapId: s(row.map_id), featureId: s(row.feature_id) };
    });
  }
}
