import { Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { PrismaService, type DbRow } from '../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { fail } from '../../common/app-error';
import { cut, fmtDatetime, nowCompactStamp, nowSql, s, toInt } from '../../common/helpers';

const STARTER_ARTICLES = [
  {
    id: 'KB-SEED-001',
    title: 'Tidak Bisa Login / Kendala Hak Akses SIMGOS',
    category: 'Akses Akun — Kendala login',
    symptoms: 'Muncul pesan username/password salah, akun terkunci, atau menu SIMGOS tidak tampil setelah pergantian unit/ruangan.',
    solution:
      '1. Pastikan tombol Caps Lock tidak aktif dan tidak ada spasi di awal/akhir username.\n2. Tutup tab browser lalu buka ulang SIMGOS (atau tekan Ctrl+Shift+R untuk refresh bersih).\n3. Jika password lupa atau menu belum terbuka karena mutasi ruangan, kirim laporan tiket dengan mencantumkan Nama Lengkap, NIP/Username, dan Ruangan tugas saat ini.',
    audience: 'public',
  },
  {
    id: 'KB-SEED-002',
    title: 'Printer / Struk / Etiket Obat Tidak Mencetak',
    category: 'Hardware (PC) — Printer',
    symptoms: 'Dokumen tertahan di antrean cetak, printer offline, atau lampu indikator printer berkedip.',
    solution:
      '1. Periksa kabel power dan kabel USB/LAN printer sudah terpasang kencang.\n2. Pastikan kertas/label terpasang benar dan tutup printer rapat (tidak ada paper jam).\n3. Matikan printer selama 10 detik lalu nyalakan kembali.\n4. Buka Settings → Printers & Scanners di Windows, pastikan printer tujuan berstatus Ready / Online.',
    audience: 'public',
  },
  {
    id: 'KB-SEED-003',
    title: 'Tidak Ada Koneksi Internet / Jaringan SIMRS Terputus',
    category: 'Jaringan — Tidak ada koneksi',
    symptoms: 'Halaman SIMGOS tidak bisa dibuka, ikon jaringan di pojok kanan bawah Windows bertanda silang merah atau bola dunia.',
    solution:
      '1. Periksa kabel LAN di bagian belakang CPU/PC dan colokan dinding, pastikan tidak longgar dan lampu indikator port berkedip.\n2. Jika menggunakan PC lain di ruangan yang sama juga terputus, kemungkinan gangguan pada switch/jaringan utama — segera tandai tiket sebagai Mendesak (Urgent).\n3. Restart komputer satu kali jika hanya 1 PC yang terdampak.',
    audience: 'public',
  },
  {
    id: 'KB-SEED-004',
    title: 'SOP Penanganan Tiket Antrian Online MJKN & Surat Kontrol',
    category: 'Antrian Online — Tidak bisa ambil antrian MJKN',
    symptoms: 'Pasien gagal ambil antrian MJKN atau nomor referensi surat kontrol gagal terbit.',
    solution:
      '1. Verifikasi jadwal dokter pada tanggal tujuan di master jadwal poliklinik.\n2. Pastikan kuota JKN belum penuh dan kode poli BPJS sudah terpetakan dengan benar.\n3. Cek status bridging BPJS di dashboard monitoring serta nomor rujukan/SEP pasien masih aktif.\n4. Catat kode error BPJS pada kolom Tindakan tiket sebelum menutup tiket.',
    audience: 'internal',
  },
];

@Injectable()
export class KbService {
  private tableReady = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
  ) {}

  private async ensureTable(): Promise<void> {
    if (this.tableReady) return;
    await this.prisma.dbExec(`
      CREATE TABLE IF NOT EXISTS kb_articles (
        id VARCHAR(40) NOT NULL PRIMARY KEY,
        title VARCHAR(200) NOT NULL,
        category VARCHAR(180) NOT NULL DEFAULT '',
        symptoms TEXT NOT NULL,
        solution TEXT NOT NULL,
        audience VARCHAR(20) NOT NULL DEFAULT 'public',
        views INT NOT NULL DEFAULT 0,
        helpful_count INT NOT NULL DEFAULT 0,
        source_ticket_no VARCHAR(40) NOT NULL DEFAULT '',
        created_by VARCHAR(120) NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        KEY idx_kb_audience (audience),
        KEY idx_kb_category (category)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const count = toInt(await this.prisma.dbVal('SELECT COUNT(*) FROM kb_articles'), 0);
    if (count === 0) {
      const now = nowSql();
      for (const art of STARTER_ARTICLES) {
        await this.prisma.dbInsert('kb_articles', {
          ...art,
          views: 0,
          helpful_count: 0,
          source_ticket_no: '',
          created_by: 'Sistem SIMITA',
          created_at: now,
          updated_at: now,
        });
      }
    }
    this.tableReady = true;
  }

  private fmtArticle(r: DbRow): Record<string, any> {
    return {
      id: s(r.id),
      title: s(r.title),
      category: s(r.category),
      symptoms: String(r.symptoms ?? ''),
      solution: String(r.solution ?? ''),
      audience: s(r.audience) === 'internal' ? 'internal' : 'public',
      views: toInt(r.views, 0),
      helpfulCount: toInt(r.helpful_count, 0),
      sourceTicketNo: s(r.source_ticket_no),
      createdBy: s(r.created_by),
      createdAt: fmtDatetime(r.created_at),
      updatedAt: fmtDatetime(r.updated_at),
    };
  }

  /** Mine recurring solutions directly from completed tickets (privacy-safe option for portal) */
  async mineFrequentSolutions(query = '', includeRefs = false): Promise<Array<Record<string, any>>> {
    const rows = await this.prisma.dbAll(
      `SELECT no_tiket, kategori_induk, kategori, tindakan, tgl_selesai
       FROM tickets
       WHERE status = 'Selesai' AND TRIM(COALESCE(tindakan, '')) <> ''
       ORDER BY tgl_selesai DESC, no_tiket DESC
       LIMIT 500`,
    );

    const groups = new Map<
      string,
      { category: string; solution: string; count: number; latestDate: string; tickets: string[] }
    >();
    const q = query.trim().toLowerCase();

    for (const r of rows) {
      const sol = String(r.tindakan ?? '').trim();
      if (sol.length < 8) continue;
      const katInduk = s(r.kategori_induk);
      const katSub = s(r.kategori);
      const category = katInduk ? `${katInduk} — ${katSub}` : katSub;
      if (q && !`${category} ${sol}`.toLowerCase().includes(q)) continue;

      const normSol = sol.toLowerCase().replace(/\s+/g, ' ').slice(0, 120);
      const key = `${category.toLowerCase()}|${normSol}`;
      if (!groups.has(key)) {
        groups.set(key, {
          category,
          solution: sol,
          count: 0,
          latestDate: s(r.tgl_selesai).slice(0, 10),
          tickets: [],
        });
      }
      const g = groups.get(key)!;
      g.count++;
      if (includeRefs && g.tickets.length < 5) {
        g.tickets.push(s(r.no_tiket));
      }
    }

    return Array.from(groups.values())
      .sort((a, b) => b.count - a.count || b.latestDate.localeCompare(a.latestDate))
      .slice(0, 20)
      .map((g, i) => ({
        key: `mined-${i}`,
        category: g.category,
        solution: g.solution,
        count: g.count,
        latestDate: g.latestDate,
        tickets: includeRefs ? g.tickets : [],
      }));
  }

  /** Public FAQ/SOP list for /portal (strictly public articles + privacy-safe recurring tips) */
  async kbPublicList(rawQuery: unknown = ''): Promise<Record<string, any>> {
    await this.ensureTable();
    const cfg = await this.auth.getAppConfig();
    if (s(cfg.PORTAL_AKTIF || 'ya').toLowerCase() === 'tidak') {
      fail('Portal sedang ditutup.');
    }
    const q = s(rawQuery).toLowerCase();
    const rows = await this.prisma.dbAll(
      "SELECT * FROM kb_articles WHERE audience = 'public' ORDER BY helpful_count DESC, updated_at DESC",
    );
    const articles = rows
      .map((r) => this.fmtArticle(r))
      .filter((a) => !q || `${a.title} ${a.category} ${a.symptoms} ${a.solution}`.toLowerCase().includes(q));

    const frequent = (await this.mineFrequentSolutions(q, false)).filter((x) => x.count >= 1).slice(0, 8);
    return { articles, frequent };
  }

  async kbMarkHelpful(rawId: unknown): Promise<{ ok: true; helpfulCount: number }> {
    await this.ensureTable();
    const id = s(rawId);
    if (!id) fail('Artikel tidak valid.');
    await this.prisma.dbExec(
      'UPDATE kb_articles SET helpful_count = helpful_count + 1 WHERE id = ?',
      [id],
    );
    const cnt = toInt(await this.prisma.dbVal('SELECT helpful_count FROM kb_articles WHERE id = ?', [id]), 0);
    return { ok: true, helpfulCount: cnt };
  }

  /** Internal KB list for IT staff */
  async kbList(
    token: unknown,
    rawQuery: unknown = '',
    rawAudience: unknown = '',
  ): Promise<Record<string, any>> {
    await this.auth.getSessionUser(token);
    await this.ensureTable();
    const q = s(rawQuery).toLowerCase();
    const aud = s(rawAudience).toLowerCase();
    const rows = await this.prisma.dbAll('SELECT * FROM kb_articles ORDER BY updated_at DESC, helpful_count DESC');
    const articles = rows
      .map((r) => this.fmtArticle(r))
      .filter((a) => (!aud || a.audience === aud))
      .filter((a) => !q || `${a.title} ${a.category} ${a.symptoms} ${a.solution}`.toLowerCase().includes(q));

    const frequent = await this.mineFrequentSolutions(q, true);
    return { articles, frequent };
  }

  async kbSave(token: unknown, rawData: unknown): Promise<{ ok: true; id: string; article: Record<string, any> }> {
    const me = await this.auth.getSessionUser(token);
    if (
      me.role.toLowerCase() !== 'admin' &&
      !this.auth.aclCan(me, 'tickets.edit') &&
      !this.auth.aclCan(me, 'tickets.create')
    ) {
      fail('Izin mengelola Knowledge Base belum diberikan.', 403);
    }
    await this.ensureTable();
    const d = (rawData && typeof rawData === 'object' ? rawData : {}) as Record<string, any>;
    let id = s(d.id);
    const title = cut(d.title, 200);
    const category = cut(d.category, 180);
    const symptoms = String(d.symptoms ?? '').trim();
    const solution = String(d.solution ?? '').trim();
    const audience = s(d.audience) === 'internal' ? 'internal' : 'public';
    const sourceTicketNo = cut(d.sourceTicketNo, 40);

    if (!title) fail('Judul panduan / SOP wajib diisi.');
    if (!solution) fail('Langkah solusi wajib diisi.');

    const now = nowSql();
    if (id) {
      const exists = await this.prisma.dbOne('SELECT id FROM kb_articles WHERE id = ?', [id]);
      if (!exists) fail('Artikel tidak ditemukan.');
      await this.prisma.dbUpdate(
        'kb_articles',
        { title, category, symptoms, solution, audience, updated_at: now },
        'id = ?',
        [id],
      );
    } else {
      id = `KB-${nowCompactStamp()}-${randomInt(100, 999)}`;
      await this.prisma.dbInsert('kb_articles', {
        id,
        title,
        category,
        symptoms,
        solution,
        audience,
        views: 0,
        helpful_count: 0,
        source_ticket_no: sourceTicketNo,
        created_by: me.nama,
        created_at: now,
        updated_at: now,
      });
    }

    const row = await this.prisma.dbOne('SELECT * FROM kb_articles WHERE id = ?', [id]);
    return { ok: true, id, article: this.fmtArticle(row!) };
  }

  async kbDelete(token: unknown, rawId: unknown): Promise<{ ok: true }> {
    const me = await this.auth.getSessionUser(token);
    if (me.role.toLowerCase() !== 'admin' && !this.auth.aclCan(me, 'tickets.delete')) {
      fail('Hanya Admin atau pengguna dengan izin hapus tiket yang dapat menghapus SOP.', 403);
    }
    await this.ensureTable();
    const id = s(rawId);
    if (!id) fail('ID artikel tidak valid.');
    await this.prisma.dbExec('DELETE FROM kb_articles WHERE id = ?', [id]);
    return { ok: true };
  }

  async kbPromoteFromTicket(
    token: unknown,
    rawNoTiket: unknown,
    rawAudience: unknown = 'internal',
  ): Promise<{ ok: true; id: string; article: Record<string, any> }> {
    const me = await this.auth.getSessionUser(token);
    if (
      me.role.toLowerCase() !== 'admin' &&
      !this.auth.aclCan(me, 'tickets.edit') &&
      !this.auth.aclCan(me, 'tickets.create')
    ) {
      fail('Izin menyimpan SOP belum diberikan.', 403);
    }
    const noTiket = s(rawNoTiket).toUpperCase();
    const tRow = await this.prisma.dbOne('SELECT * FROM tickets WHERE no_tiket = ?', [noTiket]);
    if (!tRow) fail('Tiket tidak ditemukan.');
    const tindakan = String(tRow.tindakan ?? '').trim();
    if (!tindakan) fail('Tiket belum memiliki Tindakan / Solusi untuk disimpan sebagai SOP.');

    const katInduk = s(tRow.kategori_induk);
    const katSub = s(tRow.kategori);
    const category = katInduk ? `${katInduk} — ${katSub}` : katSub;
    const title = cut(katSub ? `Solusi: ${katSub}` : `Solusi Kendala ${noTiket}`, 200);
    return this.kbSave(token, {
      title,
      category,
      symptoms: String(tRow.deskripsi ?? '').trim(),
      solution: tindakan,
      audience: s(rawAudience) === 'public' ? 'public' : 'internal',
      sourceTicketNo: noTiket,
    });
  }
}
