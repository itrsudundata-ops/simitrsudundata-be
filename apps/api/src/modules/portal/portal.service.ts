import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { TicketsService } from '../tickets/tickets.service';
import { PicService } from '../pic/pic.service';
import { fail } from '../../common/app-error';
import {
  checkRef,
  fmtDate,
  fmtDatetime,
  fmtHm,
  futureSql,
  nowHm,
  nowSql,
  nowYmdHm,
  s,
  todayStr,
  toInt,
} from '../../common/helpers';
import { getRequestContext } from '../../common/request-context';

@Injectable()
export class PortalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly realtime: RealtimeGateway,
    @Inject(forwardRef(() => TicketsService))
    private readonly tickets: TicketsService,
    @Inject(forwardRef(() => PicService))
    private readonly pic: PicService,
  ) {}

  async portalEnter(): Promise<Record<string, string>> {
    const cfg = await this.auth.getAppConfig();
    if (s(cfg.PORTAL_AKTIF || 'ya').toLowerCase() === 'tidak') {
      fail('Portal pelaporan sedang ditutup. Silakan hubungi Instalasi SIMRS.');
    }
    return cfg;
  }

  async checkRateLimit(key: string, max: number, ttlSec: number): Promise<boolean> {
    const k = `rl_${key}`.slice(0, 100);
    const now = nowSql();
    const exp = futureSql(ttlSec);

    return this.prisma.tx(async () => {
      await this.prisma.dbExec('DELETE FROM rate_limits WHERE expires_at < ?', [now]);
      const row = await this.prisma.dbOne(
        'SELECT hits, expires_at FROM rate_limits WHERE rl_key = ? FOR UPDATE',
        [k],
      );
      if (!row || s(row.expires_at) < now) {
        await this.prisma.dbExec(
          `INSERT INTO rate_limits (rl_key, hits, expires_at) VALUES (?, 1, ?)
           ON DUPLICATE KEY UPDATE hits = 1, expires_at = VALUES(expires_at)`,
          [k, exp],
        );
        return true;
      }
      const hits = toInt(row.hits, 0);
      if (hits >= max) return false;
      await this.prisma.dbUpdate('rate_limits', { hits: hits + 1 }, 'rl_key = ?', [k]);
      return true;
    });
  }

  private clean(v: unknown, max: number): string {
    const str = String(v ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '').trim();
    return Array.from(str).slice(0, max).join('');
  }

  private pick(list: string[], wanted: string, fallback: string): string {
    const lower = wanted.toLowerCase();
    for (const item of list) {
      if (s(item).toLowerCase() === lower) return s(item);
    }
    return fallback;
  }

  private cleanDevice(d: unknown): string {
    const clean = String(d ?? '').replace(/[^A-Za-z0-9_-]/g, '');
    return clean.slice(0, 40) || 'anon';
  }

  clientKey(): string {
    const ip = getRequestContext().clientIp || '127.0.0.1';
    return createHash('sha256').update(ip).digest('hex').slice(0, 40);
  }

  async activeRooms(): Promise<string[]> {
    const refs = await this.auth.getRefs();
    const names: string[] = [];
    for (const room of refs.ruangan) {
      if (room.aktif) names.push(s(room.nama));
    }
    const picRooms = await this.pic.activeRoomNames();
    names.push(...picRooms);

    const unique = new Map<string, string>();
    for (const rawName of names) {
      const name = rawName.trim();
      const key = name.toLowerCase();
      if (name && !unique.has(key)) {
        unique.set(key, name);
      }
    }
    return Array.from(unique.values());
  }

  async portalInit(): Promise<Record<string, any>> {
    const cfg = await this.portalEnter();
    const refs = await this.auth.getRefs();
    return {
      judul: s(cfg.JUDUL_APLIKASI) || 'SIMITA - Sistem Manajemen IT Terpadu',
      ruangan: await this.activeRooms(),
      kategori: refs.kategoriOptions,
      maxFiles: 3,
    };
  }

  async portalPicForRoom(roomNameInput: unknown): Promise<{
    groupName: string;
    members: string[];
  } | null> {
    await this.portalEnter();
    const requested = this.clean(roomNameInput, 120);
    if (!requested) fail('Pilih ruangan terlebih dahulu.');
    const active = await this.activeRooms();
    const room = this.pick(active, requested, '');
    if (!room) fail('Ruangan yang dipilih tidak aktif atau tidak valid.');

    const group = await this.prisma.dbOne(
      `SELECT g.id, g.name FROM pic_rooms r
       INNER JOIN pic_groups g ON g.id = r.group_id
       WHERE r.room_name = ? AND r.status = 'Aktif' AND g.status = 'Aktif'
       LIMIT 1`,
      [room],
    );
    if (!group) return null;

    const members = await this.prisma.dbAll(
      `SELECT u.nama FROM pic_group_members m
       INNER JOIN users u ON u.id = m.user_id
       WHERE m.group_id = ? AND u.status = 'Aktif'
       ORDER BY u.nama`,
      [toInt(group.id)],
    );
    return {
      groupName: s(group.name),
      members: members.map((m) => s(m.nama)),
    };
  }

  async portalCreate(rawData: unknown): Promise<Record<string, any>> {
    await this.portalEnter();
    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, any>)
        : {};
    if (data.website) fail('Permintaan tidak valid.');

    const dev = this.cleanDevice(data.device);
    if (!(await this.checkRateLimit(`c_${dev}`, 5, 600))) {
      fail('Terlalu banyak laporan dari perangkat ini. Silakan coba lagi dalam beberapa menit.');
    }
    if (!(await this.checkRateLimit('c_all', 60, 600))) {
      fail('Sistem sedang menerima banyak laporan. Silakan coba lagi dalam beberapa menit.');
    }

    const nama = this.clean(data.pelapor, 80);
    const kontak = this.clean(data.kontak, 40);
    const desk = this.clean(data.deskripsi, 1500);
    const kategoriInduk = this.clean(data.kategoriInduk, 120);
    const kategoriSub = this.clean(data.kategoriSub, 120);

    if (!nama) fail('Nama pelapor wajib diisi.');
    if (!s(data.ruangan)) fail('Ruangan wajib dipilih.');
    if (Array.from(desk).length < 10) {
      fail('Deskripsi kendala terlalu singkat. Jelaskan minimal 10 karakter.');
    }

    const refs = await this.auth.getRefs();
    const aktif = await this.activeRooms();
    const ruangan = checkRef('Ruangan', data.ruangan, aktif, true);
    const prioritas = data.mendesak
      ? this.pick(refs.prioritas, 'Tinggi', 'Tinggi')
      : this.pick(refs.prioritas, 'Sedang', 'Sedang');

    const res = await this.tickets.saveTicket({
      tglLapor: todayStr(),
      jamLapor: nowHm(),
      ruangan,
      pelapor: nama,
      kontak,
      kategoriInduk,
      kategoriSub,
      deskripsi: desk,
      prioritas,
      status: 'Open',
      petugas: '',
      sumber: 'Portal',
    });

    // Optional QR Asset auto-link (non-fatal if invalid)
    const rawAssetId = this.clean(data.assetId, 60);
    let linkedAssetCode = '';
    if (rawAssetId) {
      const asset = await this.prisma.dbOne(
        "SELECT id, asset_code, asset_name FROM inventory_assets WHERE (id = ? OR asset_code = ?) AND status = 'active' LIMIT 1",
        [rawAssetId, rawAssetId],
      );
      if (asset) {
        const now = nowSql();
        await this.prisma.dbInsert('inventory_asset_tickets', {
          asset_id: s(asset.id),
          ticket_no: res.noTiket,
          created_by: `${nama} (Portal QR)`,
          created_at: now,
        });
        await this.prisma.dbInsert('inventory_asset_history', {
          id: `HST-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random() * 900 + 100)}`,
          asset_id: s(asset.id),
          event_type: 'repair',
          event_date: todayStr(),
          description: `Tiket kerusakan dari Scan QR Portal: ${res.noTiket}. ${desk.slice(0, 200)}`,
          room_from: '',
          room_to: '',
          cost: 0,
          created_by: `${nama} (Portal QR)`,
          created_at: now,
        });
        linkedAssetCode = s(asset.asset_code);
      }
    }

    const t = res;

    let gagal = 0;
    const files = Array.isArray(data.files) ? data.files.slice(0, 3) : [];
    for (let i = 0; i < files.length; i++) {
      try {
        const f = files[i] as Record<string, unknown>;
        const rawB64 = String(f?.base64 ?? '').trim();
        const cleanB64 = rawB64.includes(',') ? rawB64.split(',').pop() || '' : rawB64;
        if (!cleanB64 || cleanB64.length > 5_000_000) {
          fail('Ukuran lampiran terlalu besar.');
        }
        let bytes: Buffer = Buffer.from(cleanB64, 'base64');
        if (bytes.length < 4) fail('Lampiran harus berupa foto.');

        const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
        if (!isJpeg) {
          // Convert valid PNG/WEBP image to compressed JPEG via sharp
          bytes = await sharp(bytes)
            .rotate()
            .resize(1280, 1280, { fit: 'inside', withoutEnlargement: true })
            .flatten({ background: '#ffffff' })
            .jpeg({ quality: 78, mozjpeg: true })
            .toBuffer();
        }

        await this.tickets.uploadEvidenceBuffer(
          t.noTiket,
          {
            name: `lampiran-pelapor-${i + 1}.jpg`,
            mimeType: 'image/jpeg',
            bytes,
          },
          'Lampiran dari pelapor (portal)',
          `${nama} (Portal)`,
        );
      } catch {
        gagal++;
      }
    }

    return {
      noTiket: t.noTiket,
      tglLapor: t.tglLapor,
      jamLapor: t.jamLapor,
      picGroupName: s(t.picGroupName),
      linkedAssetCode,
      lampiranGagal: gagal,
    };
  }

  /** Privacy-safe asset lookup from QR code or asset code for public portal reporting */
  async portalAssetByQr(rawValue: unknown): Promise<Record<string, any>> {
    await this.portalEnter();
    const client = this.clientKey();
    if (!(await this.checkRateLimit(`qr_${client}`, 40, 600))) {
      fail('Terlalu banyak pemindaian QR. Coba lagi beberapa saat.');
    }
    const raw = this.clean(rawValue, 300);
    if (!raw) fail('Kode QR kosong atau tidak valid.');

    let code = raw;
    try {
      if (raw.includes('://') || raw.includes('?')) {
        const u = new URL(raw, 'http://localhost');
        code = u.searchParams.get('inventory_asset') || u.searchParams.get('asset') || u.searchParams.get('code') || raw;
      }
    } catch {
      // treat as raw code
    }
    code = this.clean(code, 80);
    if (!code) fail('Kode aset dari QR tidak dikenali.');

    const asset = await this.prisma.dbOne(
      `SELECT id, asset_code, asset_name, asset_type, room_name, group_name, condition_status
       FROM inventory_assets
       WHERE (id = ? OR UPPER(asset_code) = UPPER(?)) AND status = 'active'
       LIMIT 1`,
      [code, code],
    );
    if (!asset) fail(`Aset aktif dengan kode "${code}" tidak ditemukan.`);

    const roomName = s(asset.room_name);
    let picInfo: { groupName: string; members: string[] } | null = null;
    if (roomName) {
      try {
        picInfo = await this.portalPicForRoom(roomName);
      } catch {
        picInfo = null;
      }
    }

    return {
      id: s(asset.id),
      asset_code: s(asset.asset_code),
      asset_name: s(asset.asset_name),
      asset_type: s(asset.asset_type),
      room_name: roomName,
      group_name: s(asset.group_name),
      condition_status: s(asset.condition_status),
      picInfo,
    };
  }

  async portalTrack(rawNoTiket: unknown, _device: unknown = ''): Promise<Record<string, any>> {
    await this.portalEnter();
    const id = this.clean(rawNoTiket, 30).toUpperCase();
    if (!/^TKT-\d{6}-\d{2,}$/.test(id)) {
      fail('Format nomor tiket tidak valid. Contoh: TKT-250115-03');
    }

    const client = this.clientKey();
    if (
      !(await this.checkRateLimit(`t_${client}`, 30, 600)) ||
      !(await this.checkRateLimit('t_all', 400, 600))
    ) {
      fail('Terlalu banyak pengecekan. Silakan coba lagi dalam beberapa menit.');
    }

    const row = await this.prisma.dbOne(
      `SELECT no_tiket, tgl_lapor, waktu_open, kategori_induk, kategori, status,
              tgl_selesai, waktu_selesai, rating, ulasan, waktu_ulasan
       FROM tickets WHERE no_tiket = ?`,
      [id],
    );
    if (!row) fail('Nomor tiket tidak ditemukan.');

    const katInduk = s(row.kategori_induk);
    const katSub = s(row.kategori);
    const kategori = katInduk !== '' ? `${katInduk} — ${katSub}` : katSub;
    const tglSelesai = fmtDate(row.tgl_selesai);
    const jamSelesai = tglSelesai !== '' ? fmtHm(row.waktu_selesai) : '';

    return {
      noTiket: s(row.no_tiket),
      tglLapor: fmtDate(row.tgl_lapor),
      jamLapor: fmtHm(row.waktu_open),
      kategori,
      status: s(row.status),
      tglSelesai,
      jamSelesai,
      rating: toInt(row.rating, 0),
      ulasan: s(row.ulasan),
      waktuUlasan: fmtDatetime(row.waktu_ulasan),
      now: nowYmdHm(),
    };
  }

  async portalReview(
    rawNoTiket: unknown,
    rawRating: unknown,
    rawUlasan: unknown,
    _device: unknown = '',
  ): Promise<Record<string, any>> {
    await this.portalEnter();
    const id = this.clean(rawNoTiket, 30).toUpperCase();
    if (!/^TKT-\d{6}-\d{2,}$/.test(id)) fail('Nomor tiket tidak valid.');

    const client = this.clientKey();
    if (
      !(await this.checkRateLimit(`r_${client}`, 15, 600)) ||
      !(await this.checkRateLimit('r_all', 200, 600))
    ) {
      fail('Terlalu banyak pengiriman ulasan. Silakan coba lagi dalam beberapa menit.');
    }

    const stars = toInt(rawRating, 0);
    if (stars < 1 || stars > 5) fail('Silakan pilih rating 1 sampai 5 bintang.');
    const text = this.clean(rawUlasan, 1000);

    const res = await this.prisma.tx(async () => {
      const row = await this.prisma.dbOne(
        'SELECT status, rating FROM tickets WHERE no_tiket = ? FOR UPDATE',
        [id],
      );
      if (!row) fail('Nomor tiket tidak ditemukan.');
      if (s(row.status) !== 'Selesai') {
        fail('Ulasan hanya dapat dikirim setelah tiket berstatus Selesai.');
      }
      if (toInt(row.rating, 0) >= 1) {
        fail('Tiket ini sudah pernah diberi ulasan.');
      }

      const now = nowSql();
      const nowDisplay = nowYmdHm();
      await this.prisma.dbUpdate(
        'tickets',
        {
          rating: stars,
          ulasan: text,
          waktu_ulasan: now,
          diubah_pada: now,
        },
        'no_tiket = ?',
        [id],
      );

      return {
        ok: true,
        noTiket: id,
        rating: stars,
        ulasan: text,
        waktuUlasan: nowDisplay,
      };
    });

    this.realtime.notifyTicketsChanged({ action: 'reviewed', noTiket: id });
    return res;
  }

  /** Privacy-safe smart assist for /portal: suggest categories, matching public FAQs, and open duplicate tickets */
  async portalSmartAssist(
    rawRoom: unknown = '',
    rawDescription: unknown = '',
  ): Promise<Record<string, any>> {
    await this.portalEnter();
    const room = this.clean(rawRoom, 120);
    const desc = this.clean(rawDescription, 600).toLowerCase();
    const stopWords = new Set([
      'yang', 'dan', 'di', 'ke', 'dari', 'tidak', 'bisa', 'ada', 'sudah', 'belum', 'saat', 'dengan', 'untuk',
      'ini', 'itu', 'pada', 'atau', 'juga', 'karena', 'masih', 'akan', 'mohon', 'tolong', 'kendala', 'error', 'mengalami',
    ]);
    const tokens = Array.from(
      new Set(
        desc
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 3 && !stopWords.has(w)),
      ),
    ).slice(0, 14);

    if (tokens.length === 0 && !room) {
      return { suggestions: [], faqs: [], duplicates: [] };
    }

    const refs = await this.auth.getRefs();
    const catScores = new Map<string, { opt: any; score: number }>();

    const keywordMap: Array<[string[], string[]]> = [
      [['print', 'printer', 'cetak', 'kertas', 'tinta', 'etiket', 'struk', 'macet'], ['printer', 'hardware']],
      [['login', 'password', 'sandi', 'akun', 'akses', 'masuk', 'user', 'terkunci'], ['akses akun', 'login', 'hak akses']],
      [['jaringan', 'internet', 'wifi', 'lan', 'kabel', 'putus', 'koneksi', 'lambat', 'offline'], ['jaringan', 'koneksi', 'lan']],
      [['monitor', 'layar', 'mati', 'gelap', 'pc', 'komputer', 'cpu', 'keyboard', 'mouse', 'rusak'], ['hardware', 'monitor', 'pc']],
      [['resep', 'eresep', 'tte', 'obat', 'depo', 'farmasi'], ['resep', 'tte', 'rme']],
      [['sep', 'bpjs', 'rujukan', 'mjkn', 'antrian', 'kontrol', 'jadwal'], ['sep', 'antrian', 'surat kontrol', 'mjkn']],
      [['resume', 'icd', 'rme', 'operasi', 'lab', 'laboratorium', 'simpan'], ['rme', 'resume', 'icd', 'laboratorium']],
      [['laporan', 'data', 'tarik', 'rekap', 'excel', 'opname'], ['permintaan data', 'laporan']],
      [['batal', 'salah', 'ubah', 'pulang', 'final', 'kunjungan'], ['perubahan data', 'pembatalan']],
    ];

    for (const opt of refs.kategoriOptions) {
      const hay = `${opt.parent} ${opt.sub}`.toLowerCase();
      let score = 0;
      for (const t of tokens) {
        if (hay.includes(t)) score += 3;
      }
      for (const [kwords, targets] of keywordMap) {
        if (kwords.some((kw) => tokens.some((t) => t.includes(kw) || kw.includes(t)))) {
          if (targets.some((tg) => hay.includes(tg))) score += 2;
        }
      }
      if (score > 0) catScores.set(opt.label, { opt, score });
    }

    const suggestions = Array.from(catScores.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((x) => x.opt);

    let faqs: Array<Record<string, any>> = [];
    if (tokens.length > 0) {
      try {
        const kbRows = await this.prisma.dbAll(
          "SELECT id, title, category, symptoms, solution FROM kb_articles WHERE audience = 'public' ORDER BY helpful_count DESC",
        );
        faqs = kbRows
          .map((r) => {
            const hay = `${s(r.title)} ${s(r.category)} ${s(r.symptoms)} ${s(r.solution)}`.toLowerCase();
            let score = 0;
            for (const t of tokens) {
              if (hay.includes(t)) score++;
            }
            return { id: s(r.id), title: s(r.title), category: s(r.category), solution: s(r.solution), score };
          })
          .filter((x) => x.score >= 1)
          .sort((a, b) => b.score - a.score)
          .slice(0, 2);
      } catch {
        faqs = [];
      }
    }

    let duplicates: Array<Record<string, any>> = [];
    if (room) {
      const openRows = await this.prisma.dbAll(
        `SELECT no_tiket, tgl_lapor, waktu_open, kategori_induk, kategori, status, deskripsi
         FROM tickets
         WHERE LOWER(ruangan) = LOWER(?) AND status <> 'Selesai'
         ORDER BY tgl_lapor DESC, no_tiket DESC
         LIMIT 25`,
        [room],
      );
      duplicates = openRows
        .map((r) => {
          const hay = `${s(r.kategori_induk)} ${s(r.kategori)} ${s(r.deskripsi)}`.toLowerCase();
          let matched = 0;
          for (const t of tokens) {
            if (hay.includes(t)) matched++;
          }
          return {
            noTiket: s(r.no_tiket),
            tglLapor: fmtDate(r.tgl_lapor),
            jamLapor: fmtHm(r.waktu_open),
            kategori: s(r.kategori_induk) ? `${s(r.kategori_induk)} — ${s(r.kategori)}` : s(r.kategori),
            status: s(r.status),
            score: matched,
          };
        })
        .filter((x) => (tokens.length >= 2 ? x.score >= 1 : true))
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);
    }

    return { suggestions, faqs, duplicates };
  }
}
