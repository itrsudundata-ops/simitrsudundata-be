import { Injectable } from '@nestjs/common';
import { calcKpiAchievement, type SessionUserDto } from '@simita/shared';
import { PrismaService, type DbRow } from '../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { AuditService } from '../../security/audit.service';
import { fail } from '../../common/app-error';
import { fmtDate, fmtDatetime, nowSql, s, toInt, toNum } from '../../common/helpers';

interface KpiCfg {
  cap: number;
  tercapai: number;
  perhatian: number;
  selfApprove: boolean;
}

const r2 = (x: number): number => Math.round(x * 100) / 100;

@Injectable()
export class KpiService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  async cfg(): Promise<KpiCfg> {
    const c = await this.auth.getAppConfig();
    const num = (k: string, d: number): number => {
      const raw = s(c[k]).replace(',', '.');
      if (raw === '') return d;
      const n = Number(raw);
      return Number.isFinite(n) ? n : d;
    };
    return {
      cap: num('KPI_CAP_PCT', 120),
      tercapai: num('KPI_BATAS_TERCAPAI', 100),
      perhatian: num('KPI_BATAS_PERHATIAN', 70),
      selfApprove: s(c.KPI_SETUJUI_SENDIRI || 'Tidak').toLowerCase() === 'ya',
    };
  }

  statusOf(pct: number | null, cfg: KpiCfg): string {
    if (pct === null) return 'belum';
    if (pct >= cfg.tercapai) return 'tercapai';
    return pct >= cfg.perhatian ? 'perhatian' : 'kurang';
  }

  private reqDate(v: unknown, label: string): string {
    const x = s(v);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(x)) fail(`${label} tidak valid.`);
    return x;
  }

  private reqNum(v: unknown, label: string, min: number | null = null): number {
    const x = s(v).replace(',', '.');
    if (x === '') fail(`${label} wajib diisi.`);
    const n = Number(x);
    if (!Number.isFinite(n)) fail(`${label} harus berupa angka.`);
    if (min !== null && n < min) fail(`${label} tidak boleh kurang dari ${min}.`);
    return n;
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

  async kpiUsers(): Promise<Array<Record<string, any>>> {
    const rows = await this.prisma.dbAll(
      'SELECT id, username, nama, unit, role, status FROM users ORDER BY id ASC',
    );
    const out: Array<Record<string, any>> = [];
    for (const r of rows) {
      if (!s(r.username)) continue;
      const role = s(r.role) || 'Petugas';
      if ((s(r.status) || 'Aktif') !== 'Aktif') continue;
      const perms = await this.auth.aclPermissionsForUser(s(r.id), role);
      if (!this.auth.aclCan({ role, permissions: perms }, 'kpi.view')) continue;
      out.push({ id: s(r.id), nama: s(r.nama) || s(r.username), unit: s(r.unit), role });
    }
    return out;
  }

  private isAdmin(u: SessionUserDto): boolean {
    return u.role.toLowerCase() === 'admin';
  }

  private lockMsg(p: DbRow): string {
    return `Periode "${s(p.name)}" berstatus closed (terkunci). Buka kembali periode (ubah status ke Aktif) bila perlu mengubah data.`;
  }

  fmtPeriod(r: DbRow): Record<string, any> {
    return {
      id: s(r.id),
      name: s(r.name),
      start_date: fmtDate(r.start_date),
      end_date: fmtDate(r.end_date),
      status: s(r.status),
      created_at: fmtDatetime(r.created_at),
    };
  }

  fmtIndicator(r: DbRow): Record<string, any> {
    return {
      id: s(r.id),
      code: s(r.code),
      name: s(r.name),
      category: s(r.category),
      calculation_type: s(r.calculation_type),
      unit: s(r.unit),
      default_weight: toNum(r.default_weight),
      description: String(r.description ?? ''),
      is_active: Boolean(toInt(r.is_active)),
      created_at: fmtDatetime(r.created_at),
    };
  }

  fmtTarget(r: DbRow): Record<string, any> {
    return {
      id: s(r.id),
      period_id: s(r.period_id),
      indicator_id: s(r.indicator_id),
      user_id: s(r.user_id),
      user_name: s(r.user_name),
      team_name: s(r.team_name),
      target_value: toNum(r.target_value),
      weight: toNum(r.weight),
      notes: String(r.notes ?? ''),
      created_at: fmtDatetime(r.created_at),
    };
  }

  fmtReal(r: DbRow): Record<string, any> {
    return {
      id: s(r.id),
      target_id: s(r.target_id),
      period_id: s(r.period_id),
      indicator_id: s(r.indicator_id),
      submitted_by: s(r.submitted_by),
      entry_date: fmtDate(r.entry_date),
      actual_value:
        r.actual_value === null || r.actual_value === '' ? '' : toNum(r.actual_value),
      achievement_pct: toNum(r.achievement_pct),
      weighted_score: toNum(r.weighted_score),
      notes: String(r.notes ?? ''),
      evidence_url: s(r.evidence_url),
      approval_status: s(r.approval_status),
      reviewed_by: s(r.reviewed_by),
      reviewed_at: fmtDatetime(r.reviewed_at),
      review_notes: String(r.review_notes ?? ''),
      created_at: fmtDatetime(r.created_at),
      updated_at: fmtDatetime(r.updated_at),
    };
  }

  private async recalc(onlyTargetId: string | null): Promise<number> {
    const cfg = await this.cfg();
    let sql = `SELECT r.*, t.target_value, t.weight, i.calculation_type, p.status AS period_status
      FROM kpi_realizations r
      JOIN kpi_targets t ON t.id = r.target_id
      JOIN kpi_indicators i ON i.id = r.indicator_id
      LEFT JOIN kpi_periods p ON p.id = r.period_id`;
    const params: unknown[] = [];
    if (onlyTargetId !== null) {
      sql += ' WHERE r.target_id = ?';
      params.push(onlyTargetId);
    }
    let n = 0;
    for (const r of await this.prisma.dbAll(sql, params)) {
      if (s(r.period_status) === 'closed') continue;
      if (r.actual_value === null || r.actual_value === '') continue;
      const c = calcKpiAchievement(
        s(r.calculation_type),
        toNum(r.target_value),
        toNum(r.actual_value),
        toNum(r.weight),
        cfg.cap,
      );
      if (c.ach !== toNum(r.achievement_pct) || c.score !== toNum(r.weighted_score)) {
        await this.prisma.dbUpdate(
          'kpi_realizations',
          { achievement_pct: c.ach, weighted_score: c.score },
          'id = ?',
          [r.id],
        );
        n++;
      }
    }
    return n;
  }

  async kpiGetData(token: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const admin = this.isAdmin(me);
    const canReview = this.auth.aclCan(me, 'kpi.approve');
    const periods = (
      await this.prisma.dbAll(
        `SELECT * FROM kpi_periods${admin ? '' : " WHERE status <> 'draft'"} ORDER BY start_date ASC`,
      )
    ).map((r) => this.fmtPeriod(r));
    const inds = (
      await this.prisma.dbAll('SELECT * FROM kpi_indicators ORDER BY code ASC')
    ).map((r) => this.fmtIndicator(r));
    let targets: DbRow[];
    let reals: DbRow[];
    if (admin || canReview) {
      targets = await this.prisma.dbAll('SELECT * FROM kpi_targets');
      reals = await this.prisma.dbAll('SELECT * FROM kpi_realizations');
    } else {
      targets = await this.prisma.dbAll('SELECT * FROM kpi_targets WHERE user_id = ?', [me.id]);
      reals = await this.prisma.dbAll(
        'SELECT r.* FROM kpi_realizations r JOIN kpi_targets t ON t.id = r.target_id WHERE t.user_id = ?',
        [me.id],
      );
    }
    const cfg = await this.cfg();
    return {
      me: { id: me.id, nama: me.nama, role: me.role, unit: me.unit },
      permissions: me.permissions,
      canReview,
      selfApprove: cfg.selfApprove,
      cfg: { cap: cfg.cap, tercapai: cfg.tercapai, perhatian: cfg.perhatian },
      periods,
      indicators: inds,
      targets: targets.map((r) => this.fmtTarget(r)),
      realizations: reals.map((r) => this.fmtReal(r)),
      users: admin || canReview ? await this.kpiUsers() : [],
    };
  }

  async kpiSavePeriod(token: unknown, raw: unknown): Promise<{ ok: true }> {
    await this.auth.requireAdmin(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const id = s(data.id);
    const name = s(data.name);
    if (!name) fail('Nama periode wajib diisi.');
    const start = this.reqDate(data.start_date, 'Tanggal mulai');
    const end = this.reqDate(data.end_date, 'Tanggal selesai');
    if (end < start) fail('Tanggal selesai tidak boleh sebelum tanggal mulai.');
    const status = s(data.status) || 'draft';
    if (!['draft', 'active', 'closed'].includes(status)) fail('Status periode tidak valid.');
    return this.prisma.tx(async () => {
      let cur: DbRow | null = null;
      if (id) {
        cur = await this.prisma.dbOne('SELECT * FROM kpi_periods WHERE id = ?', [id]);
        if (!cur) fail('Periode tidak ditemukan.');
      }
      const dup = await this.prisma.dbOne(
        'SELECT id FROM kpi_periods WHERE LOWER(name) = LOWER(?) AND id <> ?',
        [name, id],
      );
      if (dup) fail(`Nama periode "${name}" sudah ada.`);
      if (cur && s(cur.status) === 'closed' && status === 'closed') fail(this.lockMsg(cur));
      if (cur) {
        await this.prisma.dbUpdate(
          'kpi_periods',
          { name, start_date: start, end_date: end, status },
          'id = ?',
          [id],
        );
      } else {
        await this.prisma.dbInsert('kpi_periods', {
          id: await this.nextId('kpi_periods', 'PRD'),
          name,
          start_date: start,
          end_date: end,
          status,
          created_at: nowSql(),
        });
      }
      return { ok: true as const };
    });
  }

  async kpiSetPeriodStatus(token: unknown, rawId: unknown, rawStatus: unknown): Promise<{ ok: true }> {
    await this.auth.requireAdmin(token);
    const id = s(rawId);
    const status = s(rawStatus);
    if (!['draft', 'active', 'closed'].includes(status)) fail('Status periode tidak valid.');
    if (!(await this.prisma.dbOne('SELECT id FROM kpi_periods WHERE id = ?', [id]))) {
      fail('Periode tidak ditemukan.');
    }
    await this.prisma.dbUpdate('kpi_periods', { status }, 'id = ?', [id]);
    return { ok: true };
  }

  async kpiDeletePeriod(token: unknown, rawId: unknown): Promise<{ ok: true }> {
    await this.auth.requireAdmin(token);
    const id = s(rawId);
    if (!(await this.prisma.dbOne('SELECT id FROM kpi_periods WHERE id = ?', [id]))) {
      fail('Periode tidak ditemukan.');
    }
    if (toInt(await this.prisma.dbVal('SELECT COUNT(*) FROM kpi_targets WHERE period_id = ?', [id])) > 0) {
      fail('Periode sudah memiliki target KPI dan tidak dapat dihapus. Gunakan status Closed.');
    }
    await this.prisma.dbExec('DELETE FROM kpi_periods WHERE id = ?', [id]);
    return { ok: true };
  }

  async kpiSaveIndicator(token: unknown, raw: unknown): Promise<{ ok: true }> {
    await this.auth.requireAdmin(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const id = s(data.id);
    const code = s(data.code).toUpperCase();
    const name = s(data.name);
    if (!code) fail('Kode indikator wajib diisi.');
    if (!/^[A-Z0-9_.-]+$/.test(code)) {
      fail('Kode hanya boleh berisi huruf, angka, titik, strip, atau underscore.');
    }
    if (!name) fail('Nama indikator wajib diisi.');
    const type = s(data.calculation_type) || 'higher_better';
    if (!['higher_better', 'lower_better'].includes(type)) fail('Tipe perhitungan tidak valid.');
    const dw = this.reqNum(
      data.default_weight === '' || data.default_weight === undefined ? 0 : data.default_weight,
      'Bobot default',
      0,
    );
    if (dw > 100) fail('Bobot default maksimal 100.');
    return this.prisma.tx(async () => {
      let cur: DbRow | null = null;
      if (id) {
        cur = await this.prisma.dbOne('SELECT * FROM kpi_indicators WHERE id = ?', [id]);
        if (!cur) fail('Indikator tidak ditemukan.');
      }
      const dup = await this.prisma.dbOne(
        'SELECT id FROM kpi_indicators WHERE UPPER(code) = ? AND id <> ?',
        [code, id],
      );
      if (dup) fail(`Kode "${code}" sudah digunakan.`);
      if (cur && s(cur.calculation_type) !== type) {
        if (toInt(await this.prisma.dbVal('SELECT COUNT(*) FROM kpi_realizations WHERE indicator_id = ?', [id])) > 0) {
          fail('Tipe perhitungan tidak dapat diubah karena indikator sudah memiliki realisasi. Buat indikator baru.');
        }
      }
      const row: Record<string, unknown> = {
        code,
        name,
        category: s(data.category),
        calculation_type: type,
        unit: s(data.unit),
        default_weight: dw,
        description: s(data.description),
        is_active: data.is_active === false ? 0 : 1,
      };
      if (cur) {
        await this.prisma.dbUpdate('kpi_indicators', row, 'id = ?', [id]);
      } else {
        row.id = await this.nextId('kpi_indicators', 'IND');
        row.created_at = nowSql();
        await this.prisma.dbInsert('kpi_indicators', row);
      }
      return { ok: true as const };
    });
  }

  async kpiRecalcAll(token: unknown): Promise<{ ok: true; updated: number }> {
    await this.auth.requireAdmin(token);
    const n = await this.prisma.tx(() => this.recalc(null));
    return { ok: true, updated: n };
  }

  async kpiSaveTarget(token: unknown, raw: unknown): Promise<{ ok: true; created: number }> {
    await this.auth.requireAdmin(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const tv = this.reqNum(data.target_value, 'Nilai target', 0);
    if (tv <= 0) fail('Nilai target harus lebih besar dari 0.');
    const wRaw = s(data.weight);
    const cfgCap = (await this.cfg()).cap;
    void cfgCap;
    return this.prisma.tx(async () => {
      const id = s(data.id);
      let cur: DbRow | null = null;
      let period: DbRow | null;
      let ind: DbRow | null;
      let userIds: string[];
      if (id) {
        cur = await this.prisma.dbOne('SELECT * FROM kpi_targets WHERE id = ?', [id]);
        if (!cur) fail('Target tidak ditemukan.');
        period = await this.prisma.dbOne('SELECT * FROM kpi_periods WHERE id = ?', [cur.period_id]);
        ind = await this.prisma.dbOne('SELECT * FROM kpi_indicators WHERE id = ?', [cur.indicator_id]);
        userIds = [s(cur.user_id)];
      } else {
        period = await this.prisma.dbOne('SELECT * FROM kpi_periods WHERE id = ?', [s(data.period_id)]);
        ind = await this.prisma.dbOne('SELECT * FROM kpi_indicators WHERE id = ?', [s(data.indicator_id)]);
        userIds =
          Array.isArray(data.user_ids) && data.user_ids.length
            ? data.user_ids.map((x: unknown) => s(x))
            : data.user_id
              ? [s(data.user_id)]
              : [];
        if (!userIds.length) fail('Pilih minimal satu user.');
      }
      if (!period) fail('Periode tidak ditemukan.');
      if (!ind) fail('Indikator tidak ditemukan.');
      if (s(period.status) === 'closed') fail(this.lockMsg(period));
      if (!cur && !toInt(ind.is_active)) {
        fail('Indikator nonaktif tidak dapat ditetapkan sebagai target baru.');
      }
      const weight = wRaw === '' ? toNum(ind.default_weight) : this.reqNum(wRaw, 'Bobot', 0);
      if (!(weight > 0) || weight > 100) fail('Bobot harus lebih dari 0 dan maksimal 100.');

      const usersById = new Map<string, Record<string, any>>();
      for (const u of await this.kpiUsers()) usersById.set(u.id, u);
      const targets = await this.prisma.dbAll('SELECT * FROM kpi_targets WHERE period_id = ?', [period.id]);
      const plan: Array<Record<string, any>> = [];
      for (const uid of userIds) {
        const u = usersById.get(uid);
        if (!u && !cur) fail(`User ${uid} tidak ditemukan atau tidak aktif.`);
        let total = 0;
        for (const t of targets) {
          if (s(t.user_id) !== uid) continue;
          if (cur && s(t.id) === s(cur.id)) continue;
          if (!cur && s(t.indicator_id) === s(ind.id)) {
            fail(`Indikator "${s(ind.name)}" sudah ditetapkan untuk ${s(t.user_name)} pada periode ini.`);
          }
          total += toNum(t.weight);
        }
        if (total + weight > 100.0001) {
          const nm = u ? u.nama : s(cur?.user_name);
          fail(`Total bobot ${nm} menjadi ${r2(total + weight)} (maksimal 100).`);
        }
        if (u) plan.push(u);
      }
      const team = s(data.team_name);
      const notes = s(data.notes);
      let created = 0;
      if (cur) {
        await this.prisma.dbUpdate(
          'kpi_targets',
          {
            target_value: tv,
            weight,
            team_name: team !== '' ? team : s(cur.team_name),
            notes,
          },
          'id = ?',
          [cur.id],
        );
        await this.recalc(s(cur.id));
      } else {
        const now = nowSql();
        for (const u of plan) {
          await this.prisma.dbInsert('kpi_targets', {
            id: await this.nextId('kpi_targets', 'TGT'),
            period_id: period.id,
            indicator_id: ind.id,
            user_id: u.id,
            user_name: u.nama,
            team_name: team !== '' ? team : u.unit,
            target_value: tv,
            weight,
            notes,
            created_at: now,
          });
          created++;
        }
      }
      return { ok: true as const, created };
    });
  }

  async kpiDeleteTarget(token: unknown, rawId: unknown): Promise<Record<string, any>> {
    await this.auth.requireAdmin(token);
    const id = s(rawId);
    return this.prisma.tx(async () => {
      const t = await this.prisma.dbOne('SELECT * FROM kpi_targets WHERE id = ?', [id]);
      if (!t) fail('Target tidak ditemukan.');
      const p = await this.prisma.dbOne('SELECT * FROM kpi_periods WHERE id = ?', [t.period_id]);
      if (p && s(p.status) === 'closed') fail(this.lockMsg(p));
      const del = await this.prisma.dbExec('DELETE FROM kpi_realizations WHERE target_id = ?', [id]);
      await this.prisma.dbExec('DELETE FROM kpi_targets WHERE id = ?', [id]);
      return { ok: true, realisasiDihapus: del };
    });
  }

  async kpiSaveRealization(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const admin = this.isAdmin(me);
    const cfg = await this.cfg();
    return this.prisma.tx(async () => {
      const id = s(data.id);
      let cur: DbRow | null = null;
      if (id) {
        cur = await this.prisma.dbOne('SELECT * FROM kpi_realizations WHERE id = ?', [id]);
        if (!cur) fail('Realisasi tidak ditemukan.');
      }
      const target = await this.prisma.dbOne('SELECT * FROM kpi_targets WHERE id = ?', [
        cur ? cur.target_id : s(data.target_id),
      ]);
      if (!target) fail('Target KPI tidak ditemukan.');
      if (!admin && s(target.user_id) !== me.id) {
        fail('Anda hanya dapat mengisi realisasi untuk KPI yang ditugaskan kepada Anda.');
      }
      const period = await this.prisma.dbOne('SELECT * FROM kpi_periods WHERE id = ?', [target.period_id]);
      const ind = await this.prisma.dbOne('SELECT * FROM kpi_indicators WHERE id = ?', [target.indicator_id]);
      if (!period || !ind) fail('Data periode/indikator target tidak ditemukan.');
      if (s(period.status) === 'closed') fail(this.lockMsg(period));
      if (!admin && s(period.status) !== 'active') fail(`Periode "${s(period.name)}" belum aktif.`);
      if (cur && s(cur.approval_status) === 'approved') {
        fail('Realisasi yang sudah disetujui tidak dapat diubah. Minta evaluator membatalkan persetujuan terlebih dahulu.');
      }
      if (cur && s(cur.approval_status) === 'submitted' && !admin) {
        fail('Realisasi sudah diajukan dan menunggu review evaluator.');
      }
      const entry = this.reqDate(data.entry_date, 'Tanggal entri');
      const ps = fmtDate(period.start_date);
      const pe = fmtDate(period.end_date);
      if (entry < ps || entry > pe) {
        fail(`Tanggal entri harus berada dalam periode (${ps} s.d. ${pe}).`);
      }
      const actual = this.reqNum(data.actual_value, 'Nilai realisasi', 0);
      const ev = s(data.evidence_url);
      if (ev && !/^https?:\/\/\S+$/i.test(ev)) fail('Link bukti harus diawali http:// atau https://');
      const c = calcKpiAchievement(
        s(ind.calculation_type),
        toNum(target.target_value),
        actual,
        toNum(target.weight),
        cfg.cap,
      );
      const now = nowSql();
      const row: Record<string, unknown> = {
        target_id: target.id,
        period_id: period.id,
        indicator_id: ind.id,
        entry_date: entry,
        actual_value: actual,
        achievement_pct: c.ach,
        weighted_score: c.score,
        notes: s(data.notes),
        evidence_url: ev,
        approval_status: data.submit ? 'submitted' : 'draft',
        reviewed_by: '',
        reviewed_at: null,
        review_notes: '',
        updated_at: now,
      };
      let outId: string;
      if (cur) {
        await this.prisma.dbUpdate('kpi_realizations', row, 'id = ?', [cur.id]);
        outId = s(cur.id);
      } else {
        outId = await this.nextId('kpi_realizations', 'REA');
        row.id = outId;
        row.submitted_by = me.nama;
        row.created_at = now;
        await this.prisma.dbInsert('kpi_realizations', row);
      }
      return { ok: true, id: outId, achievement_pct: c.ach, weighted_score: c.score };
    });
  }

  async kpiSubmitRealization(token: unknown, rawId: unknown): Promise<{ ok: true }> {
    const me = await this.auth.getSessionUser(token);
    const id = s(rawId);
    return this.prisma.tx(async () => {
      const r = await this.prisma.dbOne('SELECT * FROM kpi_realizations WHERE id = ?', [id]);
      if (!r) fail('Realisasi tidak ditemukan.');
      const t = await this.prisma.dbOne('SELECT * FROM kpi_targets WHERE id = ?', [r.target_id]);
      const p = await this.prisma.dbOne('SELECT * FROM kpi_periods WHERE id = ?', [r.period_id]);
      const admin = this.isAdmin(me);
      if (!t || !p) fail('Data target/periode tidak ditemukan.');
      if (!admin && s(t.user_id) !== me.id) fail('Anda tidak berhak mengajukan realisasi ini.');
      if (s(p.status) === 'closed') fail(this.lockMsg(p));
      if (!admin && s(p.status) !== 'active') fail('Periode belum aktif.');
      if (!['draft', 'rejected'].includes(s(r.approval_status))) {
        fail('Hanya realisasi berstatus Draft atau Rejected yang dapat diajukan.');
      }
      await this.prisma.dbUpdate(
        'kpi_realizations',
        { approval_status: 'submitted', reviewed_by: '', reviewed_at: null, review_notes: '', updated_at: nowSql() },
        'id = ?',
        [id],
      );
      return { ok: true as const };
    });
  }

  async kpiReviewRealization(
    token: unknown,
    rawId: unknown,
    rawDecision: unknown,
    rawNotes: unknown,
  ): Promise<{ ok: true }> {
    const me = await this.auth.aclRequire(token, 'kpi.approve');
    const id = s(rawId);
    const decision = s(rawDecision);
    const notes = s(rawNotes);
    if (!['approved', 'rejected'].includes(decision)) fail('Keputusan tidak valid.');
    if (decision === 'rejected' && !notes) fail('Catatan review wajib diisi saat menolak realisasi.');
    const cfg = await this.cfg();
    return this.prisma.tx(async () => {
      const r = await this.prisma.dbOne('SELECT * FROM kpi_realizations WHERE id = ?', [id]);
      if (!r) fail('Realisasi tidak ditemukan.');
      if (s(r.approval_status) === 'draft') fail('Realisasi masih Draft dan belum diajukan.');
      const t = await this.prisma.dbOne('SELECT * FROM kpi_targets WHERE id = ?', [r.target_id]);
      const p = await this.prisma.dbOne('SELECT * FROM kpi_periods WHERE id = ?', [r.period_id]);
      if (p && s(p.status) === 'closed') fail(this.lockMsg(p));
      if (t && s(t.user_id) === me.id && !cfg.selfApprove) {
        fail('Evaluator tidak dapat me-review realisasi KPI miliknya sendiri. Minta evaluator lain.');
      }
      const now = nowSql();
      await this.prisma.dbUpdate(
        'kpi_realizations',
        { approval_status: decision, reviewed_by: me.nama, reviewed_at: now, review_notes: notes, updated_at: now },
        'id = ?',
        [id],
      );
      await this.audit.log({
        actor: me,
        action: decision === 'approved' ? 'approve_kpi' : 'reject_kpi',
        module: 'kpi',
        entityType: 'kpi_realization',
        entityId: id,
        before: {
          approval_status: s(r.approval_status),
          actual_value: toNum(r.actual_value),
          achievement_pct: toNum(r.achievement_pct),
          weighted_score: toNum(r.weighted_score),
          user_name: s(t?.user_name),
        },
        after: {
          approval_status: decision,
          reviewed_by: me.nama,
          review_notes: notes,
          actual_value: toNum(r.actual_value),
          achievement_pct: toNum(r.achievement_pct),
          weighted_score: toNum(r.weighted_score),
        },
      });
      return { ok: true as const };
    });
  }

  async kpiDeleteRealization(token: unknown, rawId: unknown): Promise<{ ok: true }> {
    const me = await this.auth.getSessionUser(token);
    const id = s(rawId);
    return this.prisma.tx(async () => {
      const r = await this.prisma.dbOne('SELECT * FROM kpi_realizations WHERE id = ?', [id]);
      if (!r) fail('Realisasi tidak ditemukan.');
      const t = await this.prisma.dbOne('SELECT * FROM kpi_targets WHERE id = ?', [r.target_id]);
      const p = await this.prisma.dbOne('SELECT * FROM kpi_periods WHERE id = ?', [r.period_id]);
      if (p && s(p.status) === 'closed') fail(this.lockMsg(p));
      if (!this.isAdmin(me)) {
        if (!t || s(t.user_id) !== me.id) fail('Anda tidak berhak menghapus realisasi ini.');
        if (!['draft', 'rejected'].includes(s(r.approval_status))) {
          fail('Hanya realisasi Draft atau Rejected yang dapat dihapus.');
        }
      }
      await this.prisma.dbExec('DELETE FROM kpi_realizations WHERE id = ?', [id]);
      return { ok: true as const };
    });
  }

  async kpiGetDashboard(token: unknown, rawPeriodId: unknown): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const admin = this.isAdmin(me);
    const p = await this.prisma.dbOne('SELECT * FROM kpi_periods WHERE id = ?', [s(rawPeriodId)]);
    if (!p) fail('Periode tidak ditemukan.');
    const period = this.fmtPeriod(p);
    if (!admin && period.status === 'draft') fail('Periode belum tersedia.');
    const canSeeAll = admin || this.auth.aclCan(me, 'kpi.approve');
    return this.buildSummary(period, canSeeAll ? '' : me.id);
  }

  async buildSummary(period: Record<string, any>, onlyUser: string): Promise<Record<string, any>> {
    const cfg = await this.cfg();
    const inds = new Map<string, Record<string, any>>();
    for (const r of await this.prisma.dbAll('SELECT * FROM kpi_indicators')) {
      const fi = this.fmtIndicator(r);
      inds.set(fi.id, fi);
    }
    const tParams: unknown[] = [period.id];
    let tSql = 'SELECT * FROM kpi_targets WHERE period_id = ?';
    if (onlyUser) {
      tSql += ' AND user_id = ?';
      tParams.push(onlyUser);
    }
    const targets = (await this.prisma.dbAll(tSql, tParams)).map((r) => this.fmtTarget(r));
    const reals = (
      await this.prisma.dbAll(
        'SELECT * FROM kpi_realizations WHERE period_id = ? ORDER BY entry_date ASC, created_at ASC, id ASC',
        [period.id],
      )
    ).map((r) => this.fmtReal(r));

    const latest = new Map<string, Record<string, any>>();
    const pending = new Map<string, number>();
    for (const r of reals) {
      if (r.approval_status === 'approved') latest.set(r.target_id, r);
      if (r.approval_status === 'submitted') pending.set(r.target_id, (pending.get(r.target_id) || 0) + 1);
    }

    const rows: Array<Record<string, any>> = [];
    const users = new Map<string, Record<string, any>>();
    const teams = new Map<string, Record<string, any>>();
    const indAgg = new Map<string, Record<string, any>>();
    const ov: Record<string, any> = { tercapai: 0, perhatian: 0, kurang: 0, belum: 0, pending: 0, n_target: 0 };

    for (const t of targets) {
      const ind = inds.get(t.indicator_id);
      if (!ind) continue;
      const b = latest.get(t.id) || null;
      const ach: number | null = b ? b.achievement_pct : null;
      const sc = b ? b.weighted_score : 0;
      const st = b ? this.statusOf(ach, cfg) : 'belum';
      const pend = pending.get(t.id) || 0;
      rows.push({
        target_id: t.id,
        user_id: t.user_id,
        user_name: t.user_name,
        team_name: t.team_name,
        indicator_id: ind.id,
        code: ind.code,
        name: ind.name,
        category: ind.category,
        unit: ind.unit,
        calculation_type: ind.calculation_type,
        target_value: t.target_value,
        weight: t.weight,
        actual_value: b ? b.actual_value : null,
        achievement_pct: ach,
        weighted_score: sc,
        status: st,
        pending: pend,
        entry_date: b ? b.entry_date : '',
      });
      ov[st]++;
      ov.pending += pend;
      ov.n_target++;

      if (!users.has(t.user_id)) {
        users.set(t.user_id, {
          user_id: t.user_id, user_name: t.user_name, team_name: t.team_name,
          weight_total: 0, weighted: 0, n_target: 0, tercapai: 0, perhatian: 0, kurang: 0, belum: 0,
        });
      }
      const u = users.get(t.user_id)!;
      u.weight_total += t.weight;
      u.weighted += sc;
      u.n_target++;
      u[st]++;

      const tk = t.team_name !== '' ? t.team_name : '(Tanpa Tim)';
      if (!teams.has(tk)) teams.set(tk, { team_name: tk, weight_total: 0, weighted: 0, n_target: 0, uids: new Set() });
      const tm = teams.get(tk)!;
      tm.weight_total += t.weight;
      tm.weighted += sc;
      tm.n_target++;
      tm.uids.add(t.user_id);

      if (!indAgg.has(ind.id)) {
        indAgg.set(ind.id, {
          indicator_id: ind.id, code: ind.code, name: ind.name, unit: ind.unit,
          calculation_type: ind.calculation_type, n_target: 0, n_ok: 0, sum_ach: 0,
          target_value: null, actual_value: null,
        });
      }
      const ia = indAgg.get(ind.id)!;
      ia.n_target++;
      if (b) {
        ia.n_ok++;
        ia.sum_ach += ach || 0;
      }
      ia.target_value = t.target_value;
      ia.actual_value = b ? b.actual_value : null;
    }

    const userArr = Array.from(users.values()).map((u) => {
      u.weight_total = r2(u.weight_total);
      u.score = u.weight_total > 0 ? r2((u.weighted / u.weight_total) * 100) : 0;
      u.weighted = r2(u.weighted);
      u.status = this.statusOf(u.score, cfg);
      return u;
    });
    userArr.sort((a, b) => b.score - a.score || String(a.user_name).localeCompare(String(b.user_name)));
    userArr.forEach((u, i) => {
      u.rank = i > 0 && u.score === userArr[i - 1].score ? userArr[i - 1].rank : i + 1;
    });

    const teamArr = Array.from(teams.values()).map((t) => {
      const sc = t.weight_total > 0 ? r2((t.weighted / t.weight_total) * 100) : 0;
      return { team_name: t.team_name, n_user: t.uids.size, n_target: t.n_target, score: sc, status: this.statusOf(sc, cfg) };
    });
    teamArr.sort((a, b) => b.score - a.score);

    const indArr = Array.from(indAgg.values()).map((ia) => {
      ia.avg_ach = ia.n_ok ? r2(ia.sum_ach / ia.n_ok) : null;
      if (ia.n_target !== 1) {
        ia.target_value = null;
        ia.actual_value = null;
      }
      return ia;
    });
    indArr.sort((a, b) => String(a.code).localeCompare(String(b.code)));

    ov.n_user = userArr.length;
    ov.avg_score = userArr.length
      ? r2(userArr.reduce((acc, u) => acc + u.score, 0) / userArr.length)
      : null;

    rows.sort((a, b) =>
      a.user_name === b.user_name
        ? String(a.code).localeCompare(String(b.code))
        : String(a.user_name).localeCompare(String(b.user_name)),
    );

    return {
      period: {
        id: period.id, name: period.name, start_date: period.start_date,
        end_date: period.end_date, status: period.status,
      },
      cfg: { cap: cfg.cap, tercapai: cfg.tercapai, perhatian: cfg.perhatian },
      overall: ov,
      users: userArr,
      teams: teamArr,
      indicators: indArr,
      rows,
    };
  }

  /** Pull automatic ticket metrics for a KPI period (team + per user) */
  async kpiGetTicketMetrics(
    token: unknown,
    rawPeriodId: unknown,
    rawUserId: unknown = '',
  ): Promise<Record<string, any>> {
    const me = await this.auth.getSessionUser(token);
    const admin = this.isAdmin(me);
    const canReview = this.auth.aclCan(me, 'kpi.approve');
    const periodId = s(rawPeriodId);
    if (!periodId) fail('Pilih periode KPI terlebih dahulu.');
    const pRow = await this.prisma.dbOne('SELECT * FROM kpi_periods WHERE id = ?', [periodId]);
    if (!pRow) fail('Periode KPI tidak ditemukan.');
    const period = this.fmtPeriod(pRow);
    const wantedUserId = admin || canReview ? s(rawUserId) : me.id;

    const ticketRows = await this.prisma.dbAll(
      `SELECT no_tiket, tgl_lapor, waktu_open, tgl_selesai, waktu_selesai, durasi_jam,
              status, prioritas, petugas, petugas_lain, rating
       FROM tickets
       WHERE tgl_lapor >= ? AND tgl_lapor <= ?`,
      [period.start_date, period.end_date],
    );

    const activeUsers = await this.kpiUsers();
    const calcBucket = (rows: DbRow[]) => {
      const total = rows.length;
      let done = 0;
      let open = 0;
      let urgent = 0;
      let sla24 = 0;
      const durs: number[] = [];
      const ratings: number[] = [];

      for (const r of rows) {
        const st = s(r.status);
        if (st === 'Selesai') done++;
        else open++;
        if (['Tinggi', 'Urgent'].includes(s(r.prioritas))) urgent++;

        if (st === 'Selesai') {
          let dur = r.durasi_jam !== null && r.durasi_jam !== '' ? toNum(r.durasi_jam, -1) : -1;
          if (dur < 0) {
            const tl = fmtDate(r.tgl_lapor);
            const ts = fmtDate(r.tgl_selesai);
            if (tl && ts) {
              const jl = fmtDatetime(r.waktu_open) || `${tl} 00:00`;
              const js = fmtDatetime(r.waktu_selesai) || `${ts} 00:00`;
              const msA = Date.parse(jl.replace(' ', 'T') + ':00Z');
              const msB = Date.parse(js.replace(' ', 'T') + ':00Z');
              if (Number.isFinite(msA) && Number.isFinite(msB) && msB >= msA) {
                dur = (msB - msA) / 3_600_000;
              }
            }
          }
          if (dur >= 0 && Number.isFinite(dur)) {
            durs.push(dur);
            if (dur <= 24) sla24++;
          }
        }
        const rat = toInt(r.rating, 0);
        if (rat >= 1 && rat <= 5) ratings.push(rat);
      }

      durs.sort((a, b) => a - b);
      const avgDur = durs.length ? r2(durs.reduce((a, b) => a + b, 0) / durs.length) : 0;
      const medDur = durs.length
        ? r2(
            durs.length % 2 === 1
              ? durs[Math.floor(durs.length / 2)]
              : (durs[durs.length / 2 - 1] + durs[durs.length / 2]) / 2,
          )
        : 0;
      const sla24Pct = durs.length ? r2((sla24 / durs.length) * 100) : 0;
      const avgRating = ratings.length ? r2(ratings.reduce((a, b) => a + b, 0) / ratings.length) : 0;

      return {
        totalTickets: total,
        completedTickets: done,
        openTickets: open,
        urgentTickets: urgent,
        completionPct: total > 0 ? r2((done / total) * 100) : 0,
        avgDurationHours: avgDur,
        medianDurationHours: medDur,
        completedWithDuration: durs.length,
        sla24Count: sla24,
        sla24Pct,
        avgRating,
        ratedCount: ratings.length,
      };
    };

    const userNamesMatch = (row: DbRow, u: { nama: string; username?: string }): boolean => {
      const candidates = [s(u.nama).toLowerCase(), s(u.username || '').toLowerCase()].filter(Boolean);
      const main = s(row.petugas).toLowerCase();
      if (main && candidates.includes(main)) return true;
      const others = s(row.petugas_lain)
        .split(',')
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean);
      return others.some((o) => candidates.includes(o));
    };

    const allUsersRaw = await this.prisma.dbAll('SELECT id, username, nama, unit, role FROM users');
    const byId = new Map<string, DbRow>();
    for (const u of allUsersRaw) byId.set(s(u.id), u);

    const targetUsers = wantedUserId
      ? activeUsers.filter((u) => u.id === wantedUserId)
      : activeUsers;

    const byUser = targetUsers.map((u) => {
      const rawU = byId.get(u.id);
      const matched = ticketRows.filter((r) =>
        userNamesMatch(r, { nama: u.nama, username: s(rawU?.username) }),
      );
      return {
        user_id: u.id,
        user_name: u.nama,
        unit: u.unit,
        ...calcBucket(matched),
      };
    });

    const team = calcBucket(ticketRows);
    const metricDefs = [
      { key: 'completedTickets', label: 'Tiket Selesai', unit: 'tiket' },
      { key: 'sla24Pct', label: 'Persentase SLA ≤ 24 Jam', unit: '%' },
      { key: 'completionPct', label: 'Persentase Penyelesaian', unit: '%' },
      { key: 'avgDurationHours', label: 'Rata-rata Resolusi', unit: 'jam' },
      { key: 'avgRating', label: 'Rata-rata Rating User', unit: 'bintang' },
      { key: 'totalTickets', label: 'Total Tiket Ditangani', unit: 'tiket' },
    ];

    return {
      period,
      team,
      byUser,
      metrics: metricDefs,
      totalRowsScanned: ticketRows.length,
    };
  }
}
