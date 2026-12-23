import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import {
  ACL_CATALOG,
  aclAllRoleDefaults,
  type LiveTicketDto,
  type TicketDto,
} from '@simita/shared';
import { PrismaService, type DbRow } from '../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { StorageService } from '../../storage/storage.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { PicService } from '../pic/pic.service';
import { AuditService } from '../../security/audit.service';
import { TelegramService } from '../../security/telegram.service';
import { fail } from '../../common/app-error';
import {
  calcHours,
  checkRef,
  cut,
  fmtDate,
  fmtDatetime,
  fmtDmyHm,
  fmtHm,
  normJam,
  nowCompactStamp,
  nowHm,
  nowSql,
  nowYmdHm,
  parseWallClockMs,
  s,
  simDate,
  todayStr,
  toInt,
  toNum,
  uniqStr,
} from '../../common/helpers';

@Injectable()
export class TicketsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly storage: StorageService,
    private readonly realtime: RealtimeGateway,
    @Inject(forwardRef(() => PicService))
    private readonly pic: PicService,
    private readonly audit: AuditService,
    private readonly telegram: TelegramService,
  ) {}

  rowToTicket(r: DbRow): TicketDto {
    const tgl = fmtDate(r.tgl_lapor);
    const tglS = fmtDate(r.tgl_selesai);
    const jl = fmtHm(r.waktu_open) || '00:00';
    const js = tglS !== '' ? fmtHm(r.waktu_selesai) || '00:00' : '';
    const dur =
      tgl !== '' && tglS !== ''
        ? calcHours(parseWallClockMs(tgl, jl), parseWallClockMs(tglS, js))
        : null;
    const rat = toInt(r.rating, 0);
    const katInduk = s(r.kategori_induk);
    const katSub = s(r.kategori);

    return {
      noTiket: s(r.no_tiket),
      tglLapor: tgl,
      jamLapor: jl,
      ruangan: s(r.ruangan),
      pelapor: s(r.pelapor),
      modul: s(r.modul),
      kategoriInduk: katInduk,
      kategoriSub: katSub,
      kategori: katInduk !== '' ? `${katInduk} — ${katSub}` : katSub,
      deskripsi: String(r.deskripsi ?? ''),
      tindakan: String(r.tindakan ?? ''),
      prioritas: s(r.prioritas),
      status: s(r.status),
      tglSelesai: tglS,
      jamSelesai: js,
      durasiJam: dur,
      petugas: s(r.petugas),
      petugasLain: s(r.petugas_lain),
      catatan: String(r.catatan ?? ''),
      jumlahBukti: toInt(r.jumlah_bukti, 0),
      folderUrl: '',
      kontak: s(r.kontak),
      sumber: s(r.sumber),
      rating: rat >= 1 && rat <= 5 ? rat : 0,
      ulasan: String(r.ulasan ?? ''),
      waktuUlasan: fmtDatetime(r.waktu_ulasan),
      picGroupId: toInt(r.pic_group_id, 0),
      picGroupName: s(r.pic_group_name),
    };
  }

  async getTickets(): Promise<TicketDto[]> {
    const rows = await this.prisma.dbAll(
      `SELECT t.*, a.group_id AS pic_group_id, g.name AS pic_group_name
       FROM tickets t
       LEFT JOIN pic_ticket_assignments a ON a.ticket_no = t.no_tiket
       LEFT JOIN pic_groups g ON g.id = a.group_id
       ORDER BY t.tgl_lapor DESC, t.no_tiket DESC`,
    );
    return rows.map((r) => this.rowToTicket(r));
  }

  async getLiveTickets(token: unknown): Promise<LiveTicketDto[]> {
    const me = await this.auth.getSessionUser(token);
    if (!this.auth.aclCan(me, 'tickets.view')) {
      fail('Akses dashboard tiket ditolak.', 403);
    }

    const today = todayStr();
    const rows = await this.prisma.dbAll(
      `SELECT no_tiket, tgl_lapor, waktu_open, ruangan, kategori_induk, kategori,
              deskripsi, prioritas, status, tgl_selesai, waktu_selesai, petugas
       FROM tickets
       WHERE status <> 'Selesai' OR tgl_selesai >= ?
       ORDER BY (status = 'Selesai') ASC, tgl_lapor DESC, waktu_open DESC
       LIMIT 500`,
      [today],
    );

    return rows.map((row) => {
      const katInduk = s(row.kategori_induk);
      const katSub = s(row.kategori);
      const category = katInduk !== '' ? `${katInduk} — ${katSub}` : katSub;
      const desc = String(row.deskripsi ?? '').trim();
      const chars = Array.from(desc);
      return {
        noTiket: s(row.no_tiket),
        tglLapor: fmtDate(row.tgl_lapor),
        jamLapor: fmtHm(row.waktu_open),
        ruangan: s(row.ruangan),
        kategori: category,
        deskripsi:
          chars.length > 180 ? `${chars.slice(0, 180).join('')}…` : desc,
        prioritas: s(row.prioritas),
        status: s(row.status),
        tglSelesai: fmtDate(row.tgl_selesai),
        jamSelesai: fmtHm(row.waktu_selesai),
        petugas: s(row.petugas),
      };
    });
  }

  async getBootstrap(token: unknown): Promise<Record<string, any>> {
    const cfg = await this.auth.getAppConfig();
    const me = await this.auth.getSessionUser(token);
    const pub = await this.auth.publicUsers();
    const refs = await this.auth.getRefs();

    const canReadTickets =
      this.auth.aclCan(me, 'tickets.view') ||
      this.auth.aclCan(me, 'reports.view') ||
      this.auth.aclCan(me, 'reviews.view');
    const isAdmin = me.role.toLowerCase() === 'admin';

    return {
      me,
      permissions: me.permissions,
      aclCatalog: isAdmin ? ACL_CATALOG : [],
      aclDefaults: isAdmin ? aclAllRoleDefaults() : {},
      profiles: pub.profiles,
      petugasList: uniqStr([...pub.names, ...refs.petugas]),
      googleUser: me.username,
      config: {
        judul:
          s(cfg.JUDUL_APLIKASI) || 'SIMITA - Sistem Manajemen IT Terpadu',
        petugasDefault: s(cfg.PETUGAS_DEFAULT),
        maxFileMB: Number(cfg.MAX_FILE_MB || 10) || 10,
        ekstensi: this.storage.allowedExtensions(cfg),
        portalAktif: s(cfg.PORTAL_AKTIF || 'Ya').toLowerCase() !== 'tidak',
      },
      refs,
      tickets: canReadTickets ? await this.getTickets() : [],
      users: isAdmin ? await this.auth.listUsers() : [],
      picAccess: await this.pic.userHasAccess(me),
      today: todayStr(),
      now: nowYmdHm(),
    };
  }

  async nextTicketNo(tglLapor: string): Promise<string> {
    const prefix = `TKT-${tglLapor.slice(2, 4)}${tglLapor.slice(5, 7)}${tglLapor.slice(8, 10)}-`;
    const rows = await this.prisma.dbAll(
      'SELECT no_tiket FROM tickets WHERE no_tiket LIKE ?',
      [`${prefix}%`],
    );
    let max = 0;
    for (const r of rows) {
      const str = String(r.no_tiket || '');
      if (str.startsWith(prefix)) {
        const n = parseInt(str.slice(prefix.length), 10);
        if (!Number.isNaN(n) && n > max) max = n;
      }
    }
    const next = max + 1;
    return prefix + (next < 10 ? `0${next}` : String(next));
  }

  async saveTicket(rawData: unknown): Promise<TicketDto> {
    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, any>)
        : {};
    const tglLapor = simDate(data.tglLapor);
    if (!tglLapor) fail('Tanggal lapor wajib diisi.');
    if (!s(data.ruangan)) fail('Ruangan wajib diisi.');
    const deskripsi = String(data.deskripsi ?? '').trim();
    if (!deskripsi) fail('Deskripsi masalah wajib diisi.');

    let status = s(data.status) || 'Open';
    let prioritas = s(data.prioritas) || 'Sedang';
    let tglSelesai = simDate(data.tglSelesai);
    if (status === 'Selesai' && !tglSelesai) tglSelesai = todayStr();
    if (status !== 'Selesai') tglSelesai = '';
    if (tglSelesai && tglSelesai < tglLapor) {
      fail('Tanggal selesai tidak boleh sebelum tanggal lapor.');
    }

    const jamLapor = normJam(data.jamLapor, nowHm());
    const jamSelesai = normJam(data.jamSelesai, nowHm());
    const openMs = parseWallClockMs(tglLapor, jamLapor);
    const closeMs = tglSelesai ? parseWallClockMs(tglSelesai, jamSelesai) : null;
    if (closeMs !== null && openMs !== null && closeMs < openMs) {
      fail('Waktu selesai (close) tidak boleh sebelum waktu lapor (open).');
    }

    const existingNoTicket = s(data.noTiket);
    const existingTicket = existingNoTicket
      ? await this.prisma.dbOne(
          'SELECT ruangan, modul, kategori_induk, kategori FROM tickets WHERE no_tiket = ?',
          [existingNoTicket],
        )
      : null;
    if (existingNoTicket && !existingTicket) {
      fail(`Tiket ${existingNoTicket} tidak ditemukan.`);
    }

    const refs = await this.auth.getRefs();
    status = checkRef('Status', status, refs.status, true);
    prioritas = checkRef('Prioritas', prioritas, refs.prioritas, true);

    const kategoriInduk = cut(String(data.kategoriInduk ?? '').trim(), 120);
    const kategori = cut(String(data.kategoriSub ?? '').trim(), 120);
    if (!kategoriInduk || !kategori) {
      const isUnchangedLegacyCategory =
        existingTicket &&
        s(existingTicket.kategori_induk) === '' &&
        kategoriInduk === '' &&
        kategori === s(existingTicket.kategori);
      if (!isUnchangedLegacyCategory) {
        fail('Jenis kendala wajib dipilih.');
      }
    } else {
      const validPair = await this.prisma.dbOne(
        `SELECT c.id FROM app_refs p
         INNER JOIN app_refs c ON c.parent_id = p.id AND c.jenis = 'kategori'
         WHERE p.jenis = 'kategori' AND p.parent_id IS NULL AND p.nilai = ? AND c.nilai = ?
         LIMIT 1`,
        [kategoriInduk, kategori],
      );
      if (!validPair) {
        fail('Jenis kendala yang dipilih tidak valid.');
      }
    }

    const modul =
      'modul' in data
        ? cut(String(data.modul ?? '').trim(), 120)
        : s(existingTicket?.modul);

    const petugas = s(data.petugas);
    const plArr: string[] = [];
    for (const part of String(data.petugasLain ?? '').split(',')) {
      const p = part.trim();
      if (p && p !== petugas && !plArr.includes(p)) {
        plArr.push(p);
      }
    }
    const petugasLain = plArr.join(', ');

    const ruanganList = [
      ...refs.ruangan.map((r) => r.nama),
      ...(await this.pic.activeRoomNames()),
    ];
    if (existingTicket) {
      const existingRoom = s(existingTicket.ruangan);
      if (
        existingRoom &&
        existingRoom.toLowerCase() === s(data.ruangan).toLowerCase()
      ) {
        ruanganList.push(existingRoom);
      }
    }
    const ruangan = checkRef('Ruangan', data.ruangan, ruanganList, true);

    const savedTicket = await this.prisma.tx(async () => {
      let noTiket = s(data.noTiket);
      const now = nowSql();
      const row: Record<string, unknown> = {
        tgl_lapor: tglLapor,
        waktu_open: `${tglLapor} ${jamLapor}:00`,
        ruangan,
        pelapor: s(data.pelapor),
        modul,
        kategori_induk: kategoriInduk,
        kategori,
        deskripsi,
        tindakan: String(data.tindakan ?? '').trim(),
        prioritas,
        status,
        tgl_selesai: tglSelesai || null,
        waktu_selesai: tglSelesai ? `${tglSelesai} ${jamSelesai}:00` : null,
        durasi_jam:
          closeMs !== null && openMs !== null
            ? calcHours(openMs, closeMs)
            : null,
        petugas,
        petugas_lain: petugasLain,
        catatan: String(data.catatan ?? '').trim(),
        diubah_pada: now,
      };
      if ('kontak' in data) {
        row.kontak = cut(data.kontak, 60);
      }
      if (data.sumber) {
        row.sumber = cut(data.sumber, 30);
      }

      if (noTiket) {
        const exists = await this.prisma.dbOne(
          'SELECT no_tiket FROM tickets WHERE no_tiket = ?',
          [noTiket],
        );
        if (!exists) fail(`Tiket ${noTiket} tidak ditemukan.`);
        await this.prisma.dbUpdate('tickets', row, 'no_tiket = ?', [noTiket]);
      } else {
        noTiket = await this.nextTicketNo(tglLapor);
        row.no_tiket = noTiket;
        row.jumlah_bukti = 0;
        row.kontak = row.kontak ?? '';
        row.sumber = row.sumber ?? 'Internal';
        row.rating = 0;
        row.ulasan = '';
        row.dibuat_pada = now;
        await this.prisma.dbInsert('tickets', row);
      }

      await this.pic.syncTicketAssignment(
        noTiket,
        ruangan,
        data.picGroupId ?? null,
        s(data.picAssignedBy),
      );

      const saved = await this.prisma.dbOne(
        `SELECT t.*, a.group_id AS pic_group_id, g.name AS pic_group_name
         FROM tickets t
         LEFT JOIN pic_ticket_assignments a ON a.ticket_no = t.no_tiket
         LEFT JOIN pic_groups g ON g.id = a.group_id
         WHERE t.no_tiket = ?`,
        [noTiket],
      );
      if (!saved) fail('Gagal membaca tiket yang baru disimpan.');
      return this.rowToTicket(saved);
    });

    this.realtime.notifyTicketsChanged({
      action: existingNoTicket ? 'updated' : 'created',
      noTiket: savedTicket.noTiket,
    });
    if (!existingNoTicket) {
      void this.telegram.notifyTicketCreated({
        noTiket: savedTicket.noTiket,
        ruangan: savedTicket.ruangan,
        pelapor: savedTicket.pelapor,
        kategori: savedTicket.kategori,
        prioritas: savedTicket.prioritas,
        sumber: savedTicket.sumber,
        deskripsi: savedTicket.deskripsi,
        picGroupId: savedTicket.picGroupId || undefined,
        picGroupName: savedTicket.picGroupName || undefined,
      });
    }
    return savedTicket;
  }

  async quickStatus(
    rawNoTiket: unknown,
    rawStatus: unknown,
    rawAmbilOleh: unknown = '',
  ): Promise<TicketDto> {
    const noTiket = s(rawNoTiket);
    const refs = await this.auth.getRefs();
    const status = checkRef('Status', rawStatus, refs.status, true);
    const ambilOleh = s(rawAmbilOleh);

    const updated = await this.prisma.tx(async () => {
      const cur = await this.prisma.dbOne(
        'SELECT * FROM tickets WHERE no_tiket = ?',
        [noTiket],
      );
      if (!cur) fail('Tiket tidak ditemukan.');

      const now = nowSql();
      const upd: Record<string, unknown> = {
        status,
        diubah_pada: now,
      };
      if (ambilOleh && !s(cur.petugas)) {
        upd.petugas = cut(ambilOleh, 80);
      }
      if (status === 'Selesai') {
        let tglS = fmtDate(cur.tgl_selesai);
        let ws = s(cur.waktu_selesai);
        if (!tglS) {
          tglS = todayStr();
          ws = now;
          upd.tgl_selesai = tglS;
          upd.waktu_selesai = ws;
        }
        const openStr = s(cur.waktu_open) || `${fmtDate(cur.tgl_lapor)} 00:00:00`;
        const closeStr = ws || `${tglS} 00:00:00`;
        upd.durasi_jam = calcHours(openStr, closeStr);
      } else {
        upd.tgl_selesai = null;
        upd.waktu_selesai = null;
        upd.durasi_jam = null;
      }

      await this.prisma.dbUpdate('tickets', upd, 'no_tiket = ?', [noTiket]);
      const saved = await this.prisma.dbOne(
        `SELECT t.*, a.group_id AS pic_group_id, g.name AS pic_group_name
         FROM tickets t
         LEFT JOIN pic_ticket_assignments a ON a.ticket_no = t.no_tiket
         LEFT JOIN pic_groups g ON g.id = a.group_id
         WHERE t.no_tiket = ?`,
        [noTiket],
      );
      return this.rowToTicket(saved!);
    });

    this.realtime.notifyTicketsChanged({ action: 'status', noTiket });
    void this.telegram.notifyTicketStatusChanged({
      noTiket: updated.noTiket,
      ruangan: updated.ruangan,
      status: updated.status,
      petugas: updated.petugas,
      picGroupId: updated.picGroupId || undefined,
    });
    return updated;
  }

  async deleteTicket(rawNoTiket: unknown): Promise<{ ok: true }> {
    const noTiket = s(rawNoTiket);
    const before = await this.prisma.tx(async () => {
      const exists = await this.prisma.dbOne(
        'SELECT no_tiket, tgl_lapor, ruangan, pelapor, kategori_induk, kategori, prioritas, status, petugas, deskripsi FROM tickets WHERE no_tiket = ?',
        [noTiket],
      );
      if (!exists) fail('Tiket tidak ditemukan.');
      const evs = await this.prisma.dbAll(
        'SELECT file_id FROM ticket_evidence WHERE no_tiket = ?',
        [noTiket],
      );
      for (const ev of evs) {
        await this.storage.deleteStoredFile(ev.file_id);
      }
      await this.prisma.dbExec(
        'DELETE FROM ticket_evidence WHERE no_tiket = ?',
        [noTiket],
      );
      await this.prisma.dbExec('DELETE FROM tickets WHERE no_tiket = ?', [
        noTiket,
      ]);
      return exists;
    });

    await this.audit.log({
      action: 'delete_ticket',
      module: 'tickets',
      entityType: 'ticket',
      entityId: noTiket,
      before,
      after: null,
    });
    this.realtime.notifyTicketsChanged({ action: 'deleted', noTiket });
    return { ok: true };
  }

  async getEvidence(rawNoTiket: unknown): Promise<Array<Record<string, any>>> {
    const rows = await this.prisma.dbAll(
      'SELECT * FROM ticket_evidence WHERE no_tiket = ? ORDER BY waktu_unggah ASC, id ASC',
      [s(rawNoTiket)],
    );
    return rows.map((r) => {
      const fid = s(r.file_id);
      return {
        id: s(r.id),
        nama: s(r.nama),
        keterangan: String(r.keterangan ?? ''),
        tipe: s(r.tipe),
        ukuranKB: toNum(r.ukuran_kb, 0),
        fileId: fid,
        url: this.storage.fileUrl(fid),
        oleh: s(r.diunggah_oleh),
        waktu: fmtDmyHm(r.waktu_unggah),
      };
    });
  }

  async getReportAttachments(
    rawNoTikets: unknown,
    withImages: unknown = false,
  ): Promise<Record<string, Array<Record<string, any>>>> {
    const list = Array.isArray(rawNoTikets)
      ? Array.from(new Set(rawNoTikets.map((x) => s(x)).filter(Boolean)))
      : [];
    if (list.length === 0) return {};

    const ph = list.map(() => '?').join(',');
    const rows = await this.prisma.dbAll(
      `SELECT * FROM ticket_evidence WHERE no_tiket IN (${ph}) ORDER BY waktu_unggah ASC, id ASC`,
      list,
    );

    let thumbs: Record<string, string> = {};
    if (withImages) {
      const imgIds = rows
        .filter((r) => s(r.tipe).startsWith('image/'))
        .map((r) => s(r.file_id));
      thumbs = await this.storage.simThumbs(imgIds, 40);
    }

    const out: Record<string, Array<Record<string, any>>> = {};
    for (const r of rows) {
      const nt = s(r.no_tiket);
      const fid = s(r.file_id);
      if (!out[nt]) out[nt] = [];
      out[nt].push({
        nama: s(r.nama),
        keterangan: String(r.keterangan ?? ''),
        tipe: s(r.tipe),
        ukuranKB: toNum(r.ukuran_kb, 0),
        url: this.storage.fileUrl(fid),
        oleh: s(r.diunggah_oleh),
        waktu: fmtDmyHm(r.waktu_unggah),
        thumb: thumbs[fid] ?? '',
        fileId: fid,
      });
    }
    return out;
  }

  async getPhotoData(
    fileId: unknown,
  ): Promise<{ dataUrl: string; tooLarge?: boolean }> {
    const res = await this.storage.getFilePreview(fileId, 12);
    if (res.tooLarge) return { dataUrl: '', tooLarge: true };
    return { dataUrl: res.dataUrl };
  }

  async getPreview(fileId: unknown): Promise<{
    mime: string;
    dataUrl: string;
    tooLarge?: boolean;
  }> {
    return this.storage.getFilePreview(fileId, 6);
  }

  async uploadEvidence(
    rawNoTiket: unknown,
    rawFile: unknown,
    defaultUploader = 'System',
  ): Promise<Record<string, any>> {
    const noTiket = s(rawNoTiket);
    if (!noTiket) fail('No Tiket kosong.');
    const cfg = await this.auth.getAppConfig();
    const rawChk = this.storage.checkBase64File(cfg, rawFile);
    const chk = await this.storage.compressImageIfNeeded(rawChk);
    const f =
      rawFile && typeof rawFile === 'object'
        ? (rawFile as Record<string, unknown>)
        : {};
    const ket = s(f.keterangan);
    const uploader = s(f.uploader) || defaultUploader;

    return this.saveCheckedEvidence(noTiket, chk, ket, uploader);
  }

  async uploadEvidenceBuffer(
    noTiketInput: string,
    fileInput: { name: string; mimeType?: string; bytes: Buffer },
    keterangan: string,
    uploader: string,
  ): Promise<Record<string, any>> {
    const noTiket = s(noTiketInput);
    if (!noTiket) fail('No Tiket kosong.');
    const cfg = await this.auth.getAppConfig();
    const rawChk = this.storage.checkBufferFile(cfg, fileInput);
    const chk = await this.storage.compressImageIfNeeded(rawChk);
    return this.saveCheckedEvidence(noTiket, chk, s(keterangan), s(uploader) || 'System');
  }

  private async saveCheckedEvidence(
    noTiket: string,
    chk: { name: string; bytes: Buffer; mime: string },
    ket: string,
    uploader: string,
  ): Promise<Record<string, any>> {
    const result = await this.prisma.tx(async () => {
      const exists = await this.prisma.dbOne(
        'SELECT no_tiket FROM tickets WHERE no_tiket = ?',
        [noTiket],
      );
      if (!exists) fail(`Tiket ${noTiket} tidak ditemukan.`);

      const st = await this.storage.storeUploadedFile(`tiket/${noTiket}`, chk);
      const bid = `BKT-${nowCompactStamp()}-${randomInt(100, 1000)}`;
      const now = nowSql();

      await this.prisma.dbInsert('ticket_evidence', {
        id: bid,
        no_tiket: noTiket,
        nama: st.nama,
        keterangan: ket,
        tipe: st.tipe,
        ukuran_kb: st.kb,
        file_id: st.fileId,
        diunggah_oleh: uploader,
        waktu_unggah: now,
      });

      const count = toInt(
        await this.prisma.dbVal(
          'SELECT COUNT(*) FROM ticket_evidence WHERE no_tiket = ?',
          [noTiket],
        ),
        0,
      );
      await this.prisma.dbUpdate(
        'tickets',
        { jumlah_bukti: count, diubah_pada: now },
        'no_tiket = ?',
        [noTiket],
      );

      return {
        id: bid,
        nama: st.nama,
        keterangan: ket,
        tipe: st.tipe,
        ukuranKB: st.kb,
        fileId: st.fileId,
        url: st.url,
        oleh: uploader,
        waktu: fmtDmyHm(now),
        jumlahBukti: count,
        folderUrl: '',
      };
    });

    this.realtime.notifyTicketsChanged({ action: 'evidence', noTiket });
    return result;
  }

  async updateEvidenceNote(
    rawIdBukti: unknown,
    rawKeterangan: unknown,
  ): Promise<{ ok: true }> {
    const id = s(rawIdBukti);
    const exists = await this.prisma.dbOne(
      'SELECT id FROM ticket_evidence WHERE id = ?',
      [id],
    );
    if (!exists) fail('Bukti tidak ditemukan.');
    await this.prisma.dbUpdate(
      'ticket_evidence',
      { keterangan: s(rawKeterangan) },
      'id = ?',
      [id],
    );
    return { ok: true };
  }

  async deleteEvidence(rawIdBukti: unknown): Promise<{ jumlahBukti: number }> {
    const id = s(rawIdBukti);
    return this.prisma.tx(async () => {
      const row = await this.prisma.dbOne(
        'SELECT * FROM ticket_evidence WHERE id = ?',
        [id],
      );
      if (!row) fail('Bukti tidak ditemukan.');
      const noTiket = s(row.no_tiket);
      await this.storage.deleteStoredFile(row.file_id);
      await this.prisma.dbExec('DELETE FROM ticket_evidence WHERE id = ?', [id]);

      const count = toInt(
        await this.prisma.dbVal(
          'SELECT COUNT(*) FROM ticket_evidence WHERE no_tiket = ?',
          [noTiket],
        ),
        0,
      );
      const tExists = await this.prisma.dbOne(
        'SELECT no_tiket FROM tickets WHERE no_tiket = ?',
        [noTiket],
      );
      if (tExists) {
        await this.prisma.dbUpdate(
          'tickets',
          { jumlah_bukti: count, diubah_pada: nowSql() },
          'no_tiket = ?',
          [noTiket],
        );
      }
      return { jumlahBukti: count };
    });
  }

  /** 1-click integration: copy ticket into today's (or chosen date's) Logbook Harian */
  async ticketCopyToLogbook(
    token: unknown,
    rawNoTiket: unknown,
    rawOpts: unknown = {},
  ): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    if (me.role.toLowerCase() !== 'admin' && !this.auth.aclCan(me, 'logbook.create')) {
      fail('Izin membuat item Logbook Harian diperlukan.', 403);
    }
    const noTiket = s(rawNoTiket).toUpperCase();
    if (!noTiket) fail('Nomor tiket tidak valid.');
    const tRow = await this.prisma.dbOne('SELECT * FROM tickets WHERE no_tiket = ?', [noTiket]);
    if (!tRow) fail('Tiket tidak ditemukan.');

    const opts = (rawOpts && typeof rawOpts === 'object' ? rawOpts : {}) as Record<string, unknown>;
    const tanggal = simDate(opts.tanggal) || todayStr();
    const st = s(tRow.status);
    const lbStatus = st === 'Selesai' ? 'Done' : st === 'Pending' ? 'Problem' : 'Progress';
    const katInduk = s(tRow.kategori_induk);
    const katSub = s(tRow.kategori);
    const kat = katInduk ? `${katInduk} — ${katSub}` : katSub;
    const aktivitas = cut(`[${noTiket}] ${s(tRow.ruangan)} — ${kat}`, 220);
    const kendala = cut(String(tRow.deskripsi ?? ''), 2000);
    const tindak = cut(
      String(tRow.tindakan ?? '').trim() ||
        (lbStatus === 'Problem' ? 'Menunggu tindak lanjut penanganan tiket.' : ''),
      2000,
    );
    const pic = cut(s(tRow.petugas) || me.nama, 120);
    const prioRaw = s(tRow.prioritas) || 'Sedang';
    const prioritas = ['Rendah', 'Sedang', 'Tinggi', 'Urgent'].includes(prioRaw) ? prioRaw : 'Sedang';

    const existing = await this.prisma.dbOne(
      'SELECT id, tanggal FROM logbook_items WHERE aktivitas LIKE ? ORDER BY dibuat_pada DESC LIMIT 1',
      [`[${noTiket}]%`],
    );

    const id = `LB-${nowCompactStamp()}-${randomInt(1000, 9999)}`;
    const now = nowSql();
    const nextUrutan =
      toInt(
        await this.prisma.dbVal('SELECT COALESCE(MAX(urutan),0) FROM logbook_items WHERE tanggal = ?', [tanggal]),
      ) + 1;

    await this.prisma.dbInsert('logbook_items', {
      id,
      tanggal,
      aktivitas,
      status: lbStatus,
      prioritas,
      pic,
      kendala,
      tindak_lanjut: tindak,
      carry_dari: null,
      urutan: nextUrutan,
      dibuat_oleh: me.username,
      dibuat_pada: now,
      diubah_pada: now,
    });

    return {
      ok: true,
      id,
      tanggal,
      aktivitas,
      status: lbStatus,
      duplicateWarning: Boolean(existing),
    };
  }

  /** Fetch assets already linked to a ticket + candidate active assets (same room prioritized) */
  async ticketGetLinkedAssets(token: unknown, rawNoTiket: unknown): Promise<Record<string, any>> {
    await this.auth.getSessionUser(token);
    const noTiket = s(rawNoTiket).toUpperCase();
    if (!noTiket) fail('Nomor tiket tidak valid.');
    const tRow = await this.prisma.dbOne('SELECT no_tiket, ruangan FROM tickets WHERE no_tiket = ?', [noTiket]);
    if (!tRow) fail('Tiket tidak ditemukan.');

    const linked = await this.prisma.dbAll(
      `SELECT a.id, a.asset_code, a.asset_name, a.asset_type, a.room_name, a.condition_status,
              l.created_by, l.created_at
       FROM inventory_asset_tickets l
       INNER JOIN inventory_assets a ON a.id = l.asset_id
       WHERE l.ticket_no = ?
       ORDER BY l.created_at DESC`,
      [noTiket],
    );

    const room = s(tRow.ruangan);
    const candidates = await this.prisma.dbAll(
      `SELECT id, asset_code, asset_name, asset_type, room_name, condition_status
       FROM inventory_assets
       WHERE status = 'active'
       ORDER BY (LOWER(room_name) = LOWER(?)) DESC, room_name ASC, asset_code ASC
       LIMIT 200`,
      [room],
    );

    return {
      noTiket,
      ruangan: room,
      linked: linked.map((r) => ({
        id: s(r.id),
        asset_code: s(r.asset_code),
        asset_name: s(r.asset_name),
        asset_type: s(r.asset_type),
        room_name: s(r.room_name),
        condition_status: s(r.condition_status),
        created_by: s(r.created_by),
        created_at: fmtDatetime(r.created_at),
      })),
      candidates: candidates.map((r) => ({
        id: s(r.id),
        asset_code: s(r.asset_code),
        asset_name: s(r.asset_name),
        asset_type: s(r.asset_type),
        room_name: s(r.room_name),
        condition_status: s(r.condition_status),
        sameRoom: room !== '' && s(r.room_name).toLowerCase() === room.toLowerCase(),
      })),
    };
  }

  /** 1-click integration: link ticket to an inventory asset & append maintenance/repair history */
  async ticketLinkAsset(
    token: unknown,
    rawNoTiket: unknown,
    rawAssetId: unknown,
    rawNote: unknown = '',
  ): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const noTiket = s(rawNoTiket).toUpperCase();
    const assetId = s(rawAssetId);
    if (!noTiket || !assetId) fail('Nomor tiket dan aset wajib dipilih.');

    const tRow = await this.prisma.dbOne('SELECT * FROM tickets WHERE no_tiket = ?', [noTiket]);
    if (!tRow) fail('Tiket tidak ditemukan.');
    const asset = await this.prisma.dbOne("SELECT * FROM inventory_assets WHERE id = ? AND status = 'active'", [assetId]);
    if (!asset) fail('Aset aktif tidak ditemukan.');

    const existing = await this.prisma.dbOne(
      'SELECT asset_id FROM inventory_asset_tickets WHERE asset_id = ? AND ticket_no = ?',
      [assetId, noTiket],
    );
    if (!existing) {
      await this.prisma.tx(async () => {
        const now = nowSql();
        const extra = s(rawNote);
        const tindakan = s(tRow.tindakan);
        const descParts = [
          `Ditautkan dari tiket ${noTiket} (${s(tRow.status)}).`,
          s(tRow.deskripsi) ? `Keluhan: ${cut(s(tRow.deskripsi), 200)}` : '',
          tindakan ? `Tindakan: ${cut(tindakan, 250)}` : '',
          extra ? `Catatan: ${cut(extra, 200)}` : '',
        ].filter(Boolean);

        await this.prisma.dbInsert('inventory_asset_tickets', {
          asset_id: assetId,
          ticket_no: noTiket,
          created_by: me.nama,
          created_at: now,
        });
        await this.prisma.dbInsert('inventory_asset_history', {
          id: `HST-${nowCompactStamp()}-${randomInt(1000, 9999)}`,
          asset_id: assetId,
          event_type: s(tRow.status) === 'Selesai' ? 'maintenance' : 'repair',
          event_date: fmtDate(tRow.tgl_selesai) || fmtDate(tRow.tgl_lapor) || todayStr(),
          description: descParts.join(' '),
          room_from: '',
          room_to: '',
          cost: 0,
          created_by: me.nama,
          created_at: now,
        });
      });
    }

    const res = await this.ticketGetLinkedAssets(token, noTiket);
    return { ...res, alreadyLinked: Boolean(existing) };
  }

  async ticketUnlinkAsset(
    token: unknown,
    rawNoTiket: unknown,
    rawAssetId: unknown,
  ): Promise<Record<string, any>> {
    await this.auth.getSessionUser(token);
    const noTiket = s(rawNoTiket).toUpperCase();
    const assetId = s(rawAssetId);
    if (!noTiket || !assetId) fail('Parameter tidak valid.');
    await this.prisma.dbExec(
      'DELETE FROM inventory_asset_tickets WHERE ticket_no = ? AND asset_id = ?',
      [noTiket, assetId],
    );
    return this.ticketGetLinkedAssets(token, noTiket);
  }
}
