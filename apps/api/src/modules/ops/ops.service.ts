import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { randomInt } from 'node:crypto';
import { PrismaService, type DbRow } from '../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { TelegramService } from '../../security/telegram.service';
import { AuditService } from '../../security/audit.service';
import { fail } from '../../common/app-error';
import {
  cut,
  fmtDate,
  fmtDatetime,
  fmtHm,
  nowCompactStamp,
  nowHm,
  nowSql,
  s,
  simDate,
  todayStr,
  toInt,
  toNum,
} from '../../common/helpers';

const DEFAULT_POLICIES = [
  { id: 'SLA-URG', priority: 'Urgent', response_hours: 1, escalate_hours: 2, resolution_hours: 4, shift_mode: '24h' },
  { id: 'SLA-HIG', priority: 'Tinggi', response_hours: 2, escalate_hours: 4, resolution_hours: 8, shift_mode: '24h' },
  { id: 'SLA-MED', priority: 'Sedang', response_hours: 4, escalate_hours: 12, resolution_hours: 24, shift_mode: 'office' },
  { id: 'SLA-LOW', priority: 'Rendah', response_hours: 8, escalate_hours: 24, resolution_hours: 48, shift_mode: 'office' },
];

const SHIFT_PRESETS: Record<string, { start: string; end: string }> = {
  Pagi: { start: '07:30', end: '14:00' },
  Sore: { start: '14:00', end: '21:00' },
  Malam: { start: '21:00', end: '07:30' },
  'On-Call': { start: '00:00', end: '23:59' },
};

@Injectable()
export class OpsService {
  private readonly logger = new Logger(OpsService.name);
  private tablesReady = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly telegram: TelegramService,
    private readonly audit: AuditService,
  ) {}

  private async ensureTables(): Promise<void> {
    if (this.tablesReady) return;
    await this.prisma.dbExec(`
      CREATE TABLE IF NOT EXISTS sla_policies (
        id VARCHAR(24) NOT NULL PRIMARY KEY,
        priority VARCHAR(32) NOT NULL UNIQUE,
        response_hours DECIMAL(6,2) NOT NULL DEFAULT 2,
        escalate_hours DECIMAL(6,2) NOT NULL DEFAULT 6,
        resolution_hours DECIMAL(6,2) NOT NULL DEFAULT 24,
        shift_mode VARCHAR(16) NOT NULL DEFAULT '24h',
        updated_at DATETIME NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await this.prisma.dbExec(`
      CREATE TABLE IF NOT EXISTS staff_shifts (
        id VARCHAR(40) NOT NULL PRIMARY KEY,
        shift_date DATE NOT NULL,
        shift_type VARCHAR(24) NOT NULL,
        start_time VARCHAR(8) NOT NULL DEFAULT '07:30',
        end_time VARCHAR(8) NOT NULL DEFAULT '14:00',
        user_id VARCHAR(40) NOT NULL DEFAULT '',
        user_name VARCHAR(120) NOT NULL,
        area VARCHAR(120) NOT NULL DEFAULT 'Umum / Semua Ruangan',
        notes VARCHAR(300) NOT NULL DEFAULT '',
        created_by VARCHAR(120) NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL,
        KEY idx_shift_date (shift_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await this.prisma.dbExec(`
      CREATE TABLE IF NOT EXISTS sla_escalations (
        id VARCHAR(40) NOT NULL PRIMARY KEY,
        ticket_no VARCHAR(40) NOT NULL,
        level INT NOT NULL DEFAULT 1,
        priority VARCHAR(32) NOT NULL DEFAULT '',
        hours_elapsed DECIMAL(8,2) NOT NULL DEFAULT 0,
        threshold_hours DECIMAL(8,2) NOT NULL DEFAULT 0,
        on_duty VARCHAR(300) NOT NULL DEFAULT '',
        message VARCHAR(500) NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL,
        UNIQUE KEY uq_esc_ticket_lvl (ticket_no, level),
        KEY idx_esc_created (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const cnt = toInt(await this.prisma.dbVal('SELECT COUNT(*) FROM sla_policies'), 0);
    if (cnt === 0) {
      const now = nowSql();
      for (const p of DEFAULT_POLICIES) {
        await this.prisma.dbInsert('sla_policies', { ...p, updated_at: now });
      }
    }
    this.tablesReady = true;
  }

  /** Calculate elapsed hours (24h wall clock or office hours Mon–Fri 07:30–16:00 WITA) */
  calcElapsedHours(openDate: string, openHm: string, shiftMode: string, nowMs = Date.now()): number {
    if (!openDate) return 0;
    const startMs = Date.parse(`${openDate}T${openHm || '00:00'}:00+08:00`);
    if (!Number.isFinite(startMs) || nowMs <= startMs) return 0;
    if (shiftMode !== 'office') {
      return Math.round(((nowMs - startMs) / 3_600_000) * 100) / 100;
    }
    // Step hour-by-hour capped at 30 days for office hours
    const maxEnd = Math.min(nowMs, startMs + 30 * 24 * 3_600_000);
    let mins = 0;
    const stepMs = 15 * 60_000;
    for (let t = startMs; t < maxEnd; t += stepMs) {
      const wita = new Date(t + 8 * 3_600_000);
      const dow = wita.getUTCDay(); // 0=Sun, 6=Sat
      if (dow === 0 || dow === 6) continue;
      const hm = wita.getUTCHours() * 60 + wita.getUTCMinutes();
      const endMin = dow === 5 ? 16 * 60 + 30 : 16 * 60;
      if (hm >= 7 * 60 + 30 && hm < endMin) {
        mins += 15;
      }
    }
    return Math.round((mins / 60) * 100) / 100;
  }

  private async getCurrentOnDutyNames(): Promise<string[]> {
    const today = todayStr();
    const hm = nowHm();
    const rows = await this.prisma.dbAll(
      'SELECT shift_type, start_time, end_time, user_name FROM staff_shifts WHERE shift_date = ? ORDER BY shift_type ASC',
      [today],
    );
    const matches: string[] = [];
    for (const r of rows) {
      const st = s(r.start_time) || '00:00';
      const en = s(r.end_time) || '23:59';
      const active = en >= st ? hm >= st && hm <= en : hm >= st || hm <= en;
      if (active || s(r.shift_type) === 'On-Call') {
        matches.push(`${s(r.user_name)} (${s(r.shift_type)})`);
      }
    }
    return Array.from(new Set(matches));
  }

  async getSlaAndShiftData(token: unknown, rawFrom: unknown = '', rawTo: unknown = ''): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    await this.ensureTables();
    const today = todayStr();
    const from = simDate(rawFrom) || today;
    const to = simDate(rawTo) || from;

    const policies = await this.prisma.dbAll(
      "SELECT * FROM sla_policies ORDER BY FIELD(priority, 'Urgent', 'Tinggi', 'Sedang', 'Rendah')",
    );
    const policyMap = new Map<string, DbRow>();
    for (const p of policies) policyMap.set(s(p.priority), p);

    const shifts = await this.prisma.dbAll(
      'SELECT * FROM staff_shifts WHERE shift_date >= ? AND shift_date <= ? ORDER BY shift_date ASC, start_time ASC, user_name ASC',
      [from, to],
    );
    const onDutyNow = await this.getCurrentOnDutyNames();

    const openTickets = await this.prisma.dbAll(
      `SELECT t.no_tiket, t.tgl_lapor, t.waktu_open, t.ruangan, t.prioritas, t.status, t.petugas,
              a.group_id, g.name AS pic_group_name
       FROM tickets t
       LEFT JOIN pic_ticket_assignments a ON a.ticket_no = t.no_tiket
       LEFT JOIN pic_groups g ON g.id = a.group_id
       WHERE t.status <> 'Selesai'
       ORDER BY FIELD(t.prioritas, 'Urgent', 'Tinggi', 'Sedang', 'Rendah'), t.tgl_lapor ASC`,
    );

    const nowMs = Date.now();
    const watchlist = openTickets.map((t) => {
      const prio = s(t.prioritas) || 'Sedang';
      const pol = policyMap.get(prio) || policyMap.get('Sedang');
      const mode = s(pol?.shift_mode) || '24h';
      const elapsed = this.calcElapsedHours(fmtDate(t.tgl_lapor), fmtHm(t.waktu_open), mode, nowMs);
      const resH = toNum(pol?.resolution_hours, 24);
      const escH = toNum(pol?.escalate_hours, 12);
      const rspH = toNum(pol?.response_hours, 4);
      let slaState: 'ok' | 'warn' | 'escalate' | 'breach' = 'ok';
      if (elapsed >= resH) slaState = 'breach';
      else if (elapsed >= escH) slaState = 'escalate';
      else if (s(t.status) === 'Open' && elapsed >= rspH) slaState = 'warn';
      return {
        noTiket: s(t.no_tiket),
        tglLapor: fmtDate(t.tgl_lapor),
        jamLapor: fmtHm(t.waktu_open),
        ruangan: s(t.ruangan),
        prioritas: prio,
        status: s(t.status),
        petugas: s(t.petugas),
        picGroupName: s(t.pic_group_name),
        shiftMode: mode,
        elapsedHours: elapsed,
        responseHours: rspH,
        escalateHours: escH,
        resolutionHours: resH,
        slaState,
      };
    });

    const escalations = await this.prisma.dbAll(
      'SELECT * FROM sla_escalations ORDER BY created_at DESC LIMIT 100',
    );
    const staffUsers = await this.prisma.dbAll(
      "SELECT id, nama, role, unit FROM users WHERE status = 'Aktif' ORDER BY nama ASC",
    );

    const headChatCfg = await this.prisma.dbOne(
      "SELECT v FROM app_config WHERE k = 'TELEGRAM_ESCALATION_CHAT_ID' LIMIT 1",
    );

    return {
      isAdmin: me.role.toLowerCase() === 'admin',
      today,
      range: { from, to },
      onDutyNow,
      headChatId: s(headChatCfg?.v),
      policies: policies.map((p) => ({
        id: s(p.id),
        priority: s(p.priority),
        response_hours: toNum(p.response_hours),
        escalate_hours: toNum(p.escalate_hours),
        resolution_hours: toNum(p.resolution_hours),
        shift_mode: s(p.shift_mode),
        updated_at: fmtDatetime(p.updated_at),
      })),
      shifts: shifts.map((r) => ({
        id: s(r.id),
        shift_date: fmtDate(r.shift_date),
        shift_type: s(r.shift_type),
        start_time: s(r.start_time),
        end_time: s(r.end_time),
        user_id: s(r.user_id),
        user_name: s(r.user_name),
        area: s(r.area),
        notes: s(r.notes),
        created_by: s(r.created_by),
      })),
      watchlist,
      escalations: escalations.map((e) => ({
        id: s(e.id),
        ticket_no: s(e.ticket_no),
        level: toInt(e.level),
        priority: s(e.priority),
        hours_elapsed: toNum(e.hours_elapsed),
        threshold_hours: toNum(e.threshold_hours),
        on_duty: s(e.on_duty),
        message: s(e.message),
        created_at: fmtDatetime(e.created_at),
      })),
      staffUsers: staffUsers.map((u) => ({
        id: s(u.id),
        nama: s(u.nama),
        role: s(u.role),
        unit: s(u.unit),
      })),
    };
  }

  async saveSlaPolicy(token: unknown, raw: unknown): Promise<{ ok: true }> {
    const admin = await this.auth.requireAdmin(token);
    await this.ensureTables();
    const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    if (typeof d.headChatId === 'string') {
      await this.prisma.dbExec(
        `INSERT INTO app_config (k, v) VALUES ('TELEGRAM_ESCALATION_CHAT_ID', ?)
         ON DUPLICATE KEY UPDATE v = VALUES(v)`,
        [s(d.headChatId)],
      );
      return { ok: true };
    }
    const id = s(d.id);
    const responseH = Math.max(0.5, toNum(d.response_hours, 2));
    const escalateH = Math.max(responseH, toNum(d.escalate_hours, 6));
    const resolutionH = Math.max(escalateH, toNum(d.resolution_hours, 24));
    const shiftMode = s(d.shift_mode) === 'office' ? 'office' : '24h';

    const cur = await this.prisma.dbOne('SELECT * FROM sla_policies WHERE id = ?', [id]);
    if (!cur) fail('Kebijakan SLA tidak ditemukan.');
    await this.prisma.dbUpdate(
      'sla_policies',
      {
        response_hours: responseH,
        escalate_hours: escalateH,
        resolution_hours: resolutionH,
        shift_mode: shiftMode,
        updated_at: nowSql(),
      },
      'id = ?',
      [id],
    );
    await this.audit.log({
      actor: admin,
      action: 'update_sla_policy',
      module: 'ops',
      entityType: 'sla_policy',
      entityId: id,
      before: { priority: s(cur.priority), response_hours: toNum(cur.response_hours), escalate_hours: toNum(cur.escalate_hours), resolution_hours: toNum(cur.resolution_hours), shift_mode: s(cur.shift_mode) },
      after: { priority: s(cur.priority), response_hours: responseH, escalate_hours: escalateH, resolution_hours: resolutionH, shift_mode: shiftMode },
    });
    return { ok: true };
  }

  async saveShift(token: unknown, raw: unknown): Promise<{ ok: true; id: string }> {
    const me = await this.auth.getSessionUser(token);
    if (me.role.toLowerCase() !== 'admin' && !this.auth.aclCan(me, 'tickets.edit')) {
      fail('Izin mengelola jadwal shift belum diberikan.', 403);
    }
    await this.ensureTables();
    const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const shiftDate = simDate(d.shift_date) || todayStr();
    const shiftType = ['Pagi', 'Sore', 'Malam', 'On-Call'].includes(s(d.shift_type)) ? s(d.shift_type) : 'Pagi';
    const preset = SHIFT_PRESETS[shiftType];
    const startTime = cut(s(d.start_time) || preset.start, 8);
    const endTime = cut(s(d.end_time) || preset.end, 8);
    const userId = s(d.user_id);
    let userName = cut(s(d.user_name), 120);
    if (userId) {
      const u = await this.prisma.dbOne('SELECT nama FROM users WHERE id = ?', [userId]);
      if (u) userName = s(u.nama);
    }
    if (!userName) fail('Pilih petugas untuk jadwal shift.');
    const area = cut(s(d.area) || 'Umum / Semua Ruangan', 120);
    const notes = cut(s(d.notes), 300);

    let id = s(d.id);
    if (id) {
      await this.prisma.dbUpdate(
        'staff_shifts',
        { shift_date: shiftDate, shift_type: shiftType, start_time: startTime, end_time: endTime, user_id: userId, user_name: userName, area, notes },
        'id = ?',
        [id],
      );
    } else {
      id = `SHF-${nowCompactStamp()}-${randomInt(100, 999)}`;
      await this.prisma.dbInsert('staff_shifts', {
        id,
        shift_date: shiftDate,
        shift_type: shiftType,
        start_time: startTime,
        end_time: endTime,
        user_id: userId,
        user_name: userName,
        area,
        notes,
        created_by: me.nama,
        created_at: nowSql(),
      });
    }
    return { ok: true, id };
  }

  async deleteShift(token: unknown, rawId: unknown): Promise<{ ok: true }> {
    const me = await this.auth.getSessionUser(token);
    if (me.role.toLowerCase() !== 'admin' && !this.auth.aclCan(me, 'tickets.edit')) {
      fail('Izin menghapus jadwal shift belum diberikan.', 403);
    }
    await this.ensureTables();
    await this.prisma.dbExec('DELETE FROM staff_shifts WHERE id = ?', [s(rawId)]);
    return { ok: true };
  }

  async evaluateEscalations(triggerBy = 'Cron Otomatis'): Promise<{ scanned: number; created: number }> {
    await this.ensureTables();
    const policies = await this.prisma.dbAll('SELECT * FROM sla_policies');
    const policyMap = new Map<string, DbRow>();
    for (const p of policies) policyMap.set(s(p.priority), p);

    const openTickets = await this.prisma.dbAll(
      `SELECT t.no_tiket, t.tgl_lapor, t.waktu_open, t.ruangan, t.prioritas, t.status, t.petugas, a.group_id
       FROM tickets t
       LEFT JOIN pic_ticket_assignments a ON a.ticket_no = t.no_tiket
       WHERE t.status <> 'Selesai'`,
    );
    const onDuty = await this.getCurrentOnDutyNames();
    const onDutyText = onDuty.length ? onDuty.join(', ') : 'Belum ada jadwal shift hari ini';
    const headRow = await this.prisma.dbOne("SELECT v FROM app_config WHERE k = 'TELEGRAM_ESCALATION_CHAT_ID' LIMIT 1");
    const headChatId = s(headRow?.v);
    const nowMs = Date.now();
    let created = 0;

    for (const t of openTickets) {
      const no = s(t.no_tiket);
      const prio = s(t.prioritas) || 'Sedang';
      const pol = policyMap.get(prio) || policyMap.get('Sedang');
      if (!pol) continue;
      const mode = s(pol.shift_mode) || '24h';
      const elapsed = this.calcElapsedHours(fmtDate(t.tgl_lapor), fmtHm(t.waktu_open), mode, nowMs);
      const rspH = toNum(pol.response_hours, 4);
      const escH = toNum(pol.escalate_hours, 12);
      const resH = toNum(pol.resolution_hours, 24);

      let level = 0;
      let threshold = 0;
      let label = '';
      if (elapsed >= resH) {
        level = 3; threshold = resH; label = 'PELANGGARAN SLA RESOLUSI';
      } else if (elapsed >= escH) {
        level = 2; threshold = escH; label = 'ESKALASI KEPALA INSTALASI';
      } else if (s(t.status) === 'Open' && elapsed >= rspH) {
        level = 1; threshold = rspH; label = 'PERINGATAN BELUM DIRESPONS';
      }
      if (level === 0) continue;

      const exists = await this.prisma.dbOne(
        'SELECT id FROM sla_escalations WHERE ticket_no = ? AND level = ? LIMIT 1',
        [no, level],
      );
      if (exists) continue;

      const msg = `[Level ${level}] ${label}: ${no} (${s(t.ruangan)}, ${prio}) telah berjalan ${elapsed} jam (batas ${threshold} jam, mode ${mode}). Shift aktif: ${onDutyText}.`;
      await this.prisma.dbInsert('sla_escalations', {
        id: `ESC-${nowCompactStamp()}-${randomInt(100, 999)}`,
        ticket_no: no,
        level,
        priority: prio,
        hours_elapsed: elapsed,
        threshold_hours: threshold,
        on_duty: cut(onDutyText, 300),
        message: cut(msg, 500),
        created_at: nowSql(),
      });
      created++;

      // Send Telegram notification (main group + head escalation chat if configured)
      const html = [
        level >= 3 ? '🔴' : level === 2 ? '🟠' : '🟡',
        `<b>[SLA LEVEL ${level}] ${label}</b>`,
        `Tiket: <code>${no}</code> · Ruangan: <b>${s(t.ruangan)}</b>`,
        `Prioritas: <b>${prio}</b> · Status: ${s(t.status)}`,
        `Umur: <b>${elapsed} jam</b> (batas ${threshold} jam · mode ${mode})`,
        `Shift / On-Call aktif: ${onDutyText}`,
      ].join('\n');
      const tgCfg = await this.telegram.getConfig(false);
      if (tgCfg.enabled && tgCfg.hasToken) {
        const targets = new Set<string>();
        if (tgCfg.chatId) targets.add(tgCfg.chatId);
        if (level >= 2 && headChatId) targets.add(headChatId);
        const gid = toInt(t.group_id, 0);
        if (gid && tgCfg.groupChatIds[String(gid)]) targets.add(tgCfg.groupChatIds[String(gid)]);
        for (const cid of targets) {
          void this.telegram.sendMessage(cid, html);
        }
      }
    }

    if (created > 0) {
      this.logger.log(`SLA escalation check (${triggerBy}): ${created} new escalation(s) created.`);
    }
    return { scanned: openTickets.length, created };
  }

  @Cron('0 */15 * * * *')
  async scheduledEscalationCheck(): Promise<void> {
    try {
      await this.evaluateEscalations('Cron Otomatis');
    } catch (err) {
      this.logger.warn(`Scheduled SLA escalation error: ${(err as Error).message}`);
    }
  }

  /** Executive Dashboard for RSUD Undata Leadership / Direksi */
  async getExecutiveDashboard(token: unknown, rawMonths: unknown = 6): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const allowed =
      me.role.toLowerCase() === 'admin' ||
      this.auth.aclCan(me, 'reports.view') ||
      this.auth.aclCan(me, 'kpi.view');
    if (!allowed) {
      fail('Akses Dashboard Eksekutif memerlukan izin Laporan atau KPI.', 403);
    }
    await this.ensureTables();

    const months = Math.min(Math.max(toInt(rawMonths, 6), 3), 12);
    const today = todayStr();
    const curYear = Number(today.slice(0, 4));
    const curMonth = Number(today.slice(5, 7));

    const [tickets, assets, stockLowCount, maintCosts, extCosts, escCount, onDutyNow] = await Promise.all([
      this.prisma.dbAll(
        'SELECT no_tiket, tgl_lapor, waktu_open, tgl_selesai, waktu_selesai, durasi_jam, ruangan, prioritas, status, rating, kategori_induk FROM tickets',
      ),
      this.prisma.dbAll(
        "SELECT id, asset_type, room_name, condition_status, acquisition_year, warranty_end_date, purchase_price FROM inventory_assets WHERE status = 'active'",
      ),
      this.prisma.dbVal('SELECT COUNT(*) FROM inventory_stock_items WHERE is_active = 1 AND minimum_stock > 0 AND current_stock <= minimum_stock'),
      this.prisma.dbVal('SELECT COALESCE(SUM(cost), 0) FROM inventory_maintenance_records'),
      this.prisma.dbVal('SELECT COALESCE(SUM(actual_cost), 0) FROM inventory_external_services'),
      this.prisma.dbVal('SELECT COUNT(*) FROM sla_escalations'),
      this.getCurrentOnDutyNames(),
    ]);

    let done = 0;
    let urgent = 0;
    let open = 0;
    let sla24 = 0;
    const durs: number[] = [];
    const ratings: number[] = [];
    const roomMap = new Map<string, { room: string; total: number; urgent: number; open: number }>();
    const catMap = new Map<string, number>();

    // Build month buckets
    const monthBuckets: Array<{ ym: string; label: string; total: number; urgent: number; done: number }> = [];
    const bucketIdx = new Map<string, number>();
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    for (let i = months - 1; i >= 0; i--) {
      const dt = new Date(Date.UTC(curYear, curMonth - 1 - i, 1));
      const ym = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
      const label = `${monthNames[dt.getUTCMonth()]} ${String(dt.getUTCFullYear()).slice(2)}`;
      bucketIdx.set(ym, monthBuckets.length);
      monthBuckets.push({ ym, label, total: 0, urgent: 0, done: 0 });
    }

    for (const t of tickets) {
      const st = s(t.status);
      const prio = s(t.prioritas);
      const isUrg = ['Tinggi', 'Urgent'].includes(prio);
      const room = s(t.ruangan) || 'Lainnya';
      const ym = fmtDate(t.tgl_lapor).slice(0, 7);
      const cat = s(t.kategori_induk) || 'Lainnya';

      if (st === 'Selesai') done++;
      else open++;
      if (isUrg) urgent++;

      const rat = toInt(t.rating, 0);
      if (rat >= 1 && rat <= 5) ratings.push(rat);

      if (st === 'Selesai' && t.durasi_jam !== null && t.durasi_jam !== '') {
        const d = toNum(t.durasi_jam, -1);
        if (d >= 0) {
          durs.push(d);
          if (d <= 24) sla24++;
        }
      }

      if (!roomMap.has(room)) roomMap.set(room, { room, total: 0, urgent: 0, open: 0 });
      const rg = roomMap.get(room)!;
      rg.total++;
      if (isUrg) rg.urgent++;
      if (st !== 'Selesai') rg.open++;

      catMap.set(cat, (catMap.get(cat) || 0) + 1);

      const bi = bucketIdx.get(ym);
      if (bi !== undefined) {
        monthBuckets[bi].total++;
        if (isUrg) monthBuckets[bi].urgent++;
        if (st === 'Selesai') monthBuckets[bi].done++;
      }
    }

    // Asset health & aging
    let ageUnder3 = 0;
    let age3to5 = 0;
    let ageOver5 = 0;
    let condGood = 0;
    let condLight = 0;
    let condHeavy = 0;
    let warrantySoon = 0;
    let totalAssetValue = 0;
    const in30 = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);

    for (const a of assets) {
      const y = toInt(a.acquisition_year, curYear);
      const age = Math.max(0, curYear - y);
      if (age < 3) ageUnder3++;
      else if (age <= 5) age3to5++;
      else ageOver5++;

      const c = s(a.condition_status).toLowerCase();
      if (c.includes('berat')) condHeavy++;
      else if (c.includes('ringan')) condLight++;
      else condGood++;

      const w = fmtDate(a.warranty_end_date);
      if (w && w >= today && w <= in30) warrantySoon++;
      totalAssetValue += toNum(a.purchase_price, 0);
    }

    const total = tickets.length;
    const avgDur = durs.length ? Math.round((durs.reduce((a, b) => a + b, 0) / durs.length) * 100) / 100 : 0;
    const slaPct = durs.length ? Math.round((sla24 / durs.length) * 1000) / 10 : 0;
    const avgRating = ratings.length ? Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 100) / 100 : 0;

    return {
      generatedAt: nowSql(),
      months,
      kpi: {
        totalTickets: total,
        completedTickets: done,
        openTickets: open,
        urgentTickets: urgent,
        completionPct: total ? Math.round((done / total) * 1000) / 10 : 0,
        sla24Pct: slaPct,
        avgDurationHours: avgDur,
        avgRating,
        ratedCount: ratings.length,
        activeAssets: assets.length,
        assetsOver5Years: ageOver5,
        totalAssetValue: Math.round(totalAssetValue),
        maintenanceCost: Math.round(toNum(maintCosts) + toNum(extCosts)),
        lowStockItems: toInt(stockLowCount),
        warrantyExpiring30d: warrantySoon,
        escalationCount: toInt(escCount),
      },
      trend: monthBuckets,
      topRooms: Array.from(roomMap.values()).sort((a, b) => b.total - a.total || b.urgent - a.urgent).slice(0, 8),
      categories: Array.from(catMap.entries()).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, 8),
      assetHealth: {
        ageUnder3,
        age3to5,
        ageOver5,
        condGood,
        condLight,
        condHeavy,
      },
      onDutyNow,
    };
  }
}
