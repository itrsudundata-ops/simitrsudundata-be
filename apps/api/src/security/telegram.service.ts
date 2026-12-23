import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { fmtDate, fmtHm, nowSql, s, toInt, toNum } from '../common/helpers';

export interface TelegramConfig {
  enabled: boolean;
  botToken: string;
  chatId: string;
  groupChatIds: Record<string, string>;
  notifyPortal: boolean;
  notifyUrgent: boolean;
  notifyStatus: boolean;
  notifySla: boolean;
  notifyStock: boolean;
  notifyBackup: boolean;
  slaWarnHours: number;
}

const escHtml = (v: unknown): string =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

@Injectable()
export class TelegramService {
  private readonly logger = new Logger(TelegramService.name);
  private readonly slaAlerted = new Set<string>();

  constructor(private readonly prisma: PrismaService) {}

  private async setCfg(k: string, v: string): Promise<void> {
    await this.prisma.dbExec(
      `INSERT INTO app_config (k, v) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE v = VALUES(v)`,
      [k, v],
    );
  }

  async getConfig(maskToken = false): Promise<TelegramConfig & { hasToken: boolean }> {
    const rows = await this.prisma.dbAll(
      "SELECT k, v FROM app_config WHERE k LIKE 'TELEGRAM_%'",
    );
    const map: Record<string, string> = {};
    for (const r of rows) map[s(r.k)] = String(r.v ?? '');

    const rawToken = map.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '';
    const hasToken = rawToken.trim() !== '';
    const maskedToken = hasToken && maskToken ? `${rawToken.slice(0, 6)}••••${rawToken.slice(-4)}` : rawToken;

    let groupChatIds: Record<string, string> = {};
    try {
      const parsed = JSON.parse(map.TELEGRAM_GROUP_CHATS_JSON || '{}');
      if (parsed && typeof parsed === 'object') groupChatIds = parsed;
    } catch {
      groupChatIds = {};
    }

    const bool = (k: string, def = true): boolean =>
      k in map ? s(map[k]).toLowerCase() === 'ya' || s(map[k]) === '1' || s(map[k]).toLowerCase() === 'true' : def;

    return {
      enabled: bool('TELEGRAM_ENABLED', false),
      botToken: maskedToken,
      hasToken,
      chatId: map.TELEGRAM_CHAT_ID || process.env.TELEGRAM_CHAT_ID || '',
      groupChatIds,
      notifyPortal: bool('TELEGRAM_NOTIFY_PORTAL', true),
      notifyUrgent: bool('TELEGRAM_NOTIFY_URGENT', true),
      notifyStatus: bool('TELEGRAM_NOTIFY_STATUS', true),
      notifySla: bool('TELEGRAM_NOTIFY_SLA', true),
      notifyStock: bool('TELEGRAM_NOTIFY_STOCK', true),
      notifyBackup: bool('TELEGRAM_NOTIFY_BACKUP', true),
      slaWarnHours: Math.max(1, toNum(map.TELEGRAM_SLA_HOURS, 20)),
    };
  }

  async saveConfig(raw: Record<string, any>): Promise<TelegramConfig & { hasToken: boolean }> {
    const cur = await this.getConfig(false);
    const incomingToken = String(raw.botToken ?? '').trim();
    const shouldKeepToken = incomingToken === '' || incomingToken.includes('••••');
    const finalToken = raw.clearToken ? '' : shouldKeepToken ? cur.botToken : incomingToken;

    const yn = (v: unknown) => (v ? 'ya' : 'tidak');
    const groupMap: Record<string, string> = {};
    if (raw.groupChatIds && typeof raw.groupChatIds === 'object') {
      for (const [k, v] of Object.entries(raw.groupChatIds)) {
        const ck = s(k);
        const cv = s(v);
        if (ck && cv) groupMap[ck] = cv;
      }
    }

    await this.setCfg('TELEGRAM_ENABLED', yn(raw.enabled));
    await this.setCfg('TELEGRAM_BOT_TOKEN', finalToken);
    await this.setCfg('TELEGRAM_CHAT_ID', s(raw.chatId));
    await this.setCfg('TELEGRAM_GROUP_CHATS_JSON', JSON.stringify(groupMap));
    await this.setCfg('TELEGRAM_NOTIFY_PORTAL', yn(raw.notifyPortal));
    await this.setCfg('TELEGRAM_NOTIFY_URGENT', yn(raw.notifyUrgent));
    await this.setCfg('TELEGRAM_NOTIFY_STATUS', yn(raw.notifyStatus));
    await this.setCfg('TELEGRAM_NOTIFY_SLA', yn(raw.notifySla));
    await this.setCfg('TELEGRAM_NOTIFY_STOCK', yn(raw.notifyStock));
    await this.setCfg('TELEGRAM_NOTIFY_BACKUP', yn(raw.notifyBackup));
    await this.setCfg('TELEGRAM_SLA_HOURS', String(Math.max(1, Math.min(168, toInt(raw.slaWarnHours, 20)))));

    return this.getConfig(true);
  }

  async sendMessage(
    chatId: string,
    htmlText: string,
    overrideToken?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const cfg = await this.getConfig(false);
    const token = (overrideToken && !overrideToken.includes('••••') ? overrideToken : cfg.botToken).trim();
    const target = s(chatId);
    if (!token) return { ok: false, error: 'Bot Token Telegram belum diisi.' };
    if (!target) return { ok: false, error: 'Chat ID Telegram belum diisi.' };

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const resp = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: target,
          text: htmlText,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: ctrl.signal,
      });
      const json: any = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.ok) {
        return { ok: false, error: json?.description || `HTTP ${resp.status}` };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message || 'Gagal menghubungi server Telegram.' };
    } finally {
      clearTimeout(timer);
    }
  }

  private async broadcast(html: string, picGroupId?: number | null): Promise<void> {
    const cfg = await this.getConfig(false);
    if (!cfg.enabled || !cfg.hasToken) return;
    const targets = new Set<string>();
    if (cfg.chatId) targets.add(cfg.chatId);
    if (picGroupId && cfg.groupChatIds[String(picGroupId)]) {
      targets.add(cfg.groupChatIds[String(picGroupId)]);
    }
    for (const chatId of targets) {
      const res = await this.sendMessage(chatId, html);
      if (!res.ok) {
        this.logger.warn(`Telegram send failed (${chatId}): ${res.error}`);
      }
    }
  }

  async notifyTicketCreated(ticket: {
    noTiket: string;
    ruangan: string;
    pelapor: string;
    kategori: string;
    prioritas: string;
    sumber: string;
    deskripsi: string;
    picGroupId?: number;
    picGroupName?: string;
  }): Promise<void> {
    const cfg = await this.getConfig(false);
    if (!cfg.enabled) return;
    const isPortal = ticket.sumber.toLowerCase() === 'portal';
    const isUrgent = ['Tinggi', 'Urgent'].includes(ticket.prioritas);
    if (!((isPortal && cfg.notifyPortal) || (isUrgent && cfg.notifyUrgent))) return;

    const head = isUrgent ? '🚨 <b>TIKET PRIORITAS TINGGI / URGENT</b>' : '🎫 <b>TIKET BARU DARI PORTAL</b>';
    const lines = [
      head,
      `No. Tiket: <code>${escHtml(ticket.noTiket)}</code>`,
      `Ruangan: <b>${escHtml(ticket.ruangan)}</b>`,
      ticket.picGroupName ? `PIC: ${escHtml(ticket.picGroupName)}` : '',
      `Pelapor: ${escHtml(ticket.pelapor || '-')}`,
      `Kendala: ${escHtml(ticket.kategori || '-')}`,
      `Prioritas: <b>${escHtml(ticket.prioritas)}</b>`,
      `Deskripsi: ${escHtml(ticket.deskripsi.slice(0, 220))}`,
    ].filter(Boolean);

    void this.broadcast(lines.join('\n'), ticket.picGroupId);
  }

  async notifyTicketStatusChanged(ticket: {
    noTiket: string;
    ruangan: string;
    status: string;
    petugas: string;
    picGroupId?: number;
  }): Promise<void> {
    const cfg = await this.getConfig(false);
    if (!cfg.enabled || !cfg.notifyStatus) return;
    const icon = ticket.status === 'Selesai' ? '✅' : ticket.status === 'In Progress' ? '⚙️' : '🔄';
    const msg = [
      `${icon} <b>UPDATE STATUS TIKET</b>`,
      `No. Tiket: <code>${escHtml(ticket.noTiket)}</code>`,
      `Ruangan: ${escHtml(ticket.ruangan)}`,
      `Status: <b>${escHtml(ticket.status)}</b>`,
      `Petugas: ${escHtml(ticket.petugas || '-')}`,
    ].join('\n');
    void this.broadcast(msg, ticket.picGroupId);
  }

  async notifyStockLow(item: { itemCode: string; name: string; currentStock: number; minStock: number; unit: string }): Promise<void> {
    const cfg = await this.getConfig(false);
    if (!cfg.enabled || !cfg.notifyStock) return;
    const msg = [
      '⚠️ <b>PERINGATAN STOK SPAREPART MINIMUM</b>',
      `Barang: <b>${escHtml(item.name)}</b> (<code>${escHtml(item.itemCode)}</code>)`,
      `Sisa Stok: <b>${escHtml(item.currentStock)} ${escHtml(item.unit)}</b> (min. ${escHtml(item.minStock)} ${escHtml(item.unit)})`,
    ].join('\n');
    void this.broadcast(msg);
  }

  async notifyBackupResult(res: { ok: boolean; dbFile?: string; uploadsFile?: string; totalRows?: number; sizeKB?: number; error?: string }): Promise<void> {
    const cfg = await this.getConfig(false);
    if (!cfg.enabled || !cfg.notifyBackup) return;
    const msg = res.ok
      ? [
          '💾 <b>BACKUP HARIAN SIMITA BERHASIL</b>',
          `Waktu: ${escHtml(nowSql())}`,
          `Database: <code>${escHtml(res.dbFile)}</code> (${escHtml(res.totalRows)} baris)`,
          `Lampiran: <code>${escHtml(res.uploadsFile)}</code>`,
          `Total Ukuran: ${escHtml(res.sizeKB)} KB`,
        ].join('\n')
      : [
          '❌ <b>BACKUP HARIAN SIMITA GAGAL</b>',
          `Waktu: ${escHtml(nowSql())}`,
          `Error: ${escHtml(res.error || 'Unknown error')}`,
        ].join('\n');
    void this.broadcast(msg);
  }

  @Cron(CronExpression.EVERY_30_MINUTES)
  async checkSlaWarnings(): Promise<void> {
    try {
      const cfg = await this.getConfig(false);
      if (!cfg.enabled || !cfg.notifySla || !cfg.hasToken) return;
      const openRows = await this.prisma.dbAll(
        `SELECT t.no_tiket, t.tgl_lapor, t.waktu_open, t.ruangan, t.prioritas, t.status, a.group_id
         FROM tickets t
         LEFT JOIN pic_ticket_assignments a ON a.ticket_no = t.no_tiket
         WHERE t.status <> 'Selesai'`,
      );
      const nowMs = Date.now();
      for (const r of openRows) {
        const no = s(r.no_tiket);
        if (this.slaAlerted.has(no)) continue;
        const d = fmtDate(r.tgl_lapor);
        const hm = fmtHm(r.waktu_open) || '00:00';
        const openMs = Date.parse(`${d}T${hm}:00+08:00`);
        if (!Number.isFinite(openMs)) continue;
        const hours = (nowMs - openMs) / 3_600_000;
        if (hours >= cfg.slaWarnHours) {
          this.slaAlerted.add(no);
          const msg = [
            '⏰ <b>PENGINGAT SLA TIKET</b>',
            `No. Tiket: <code>${escHtml(no)}</code>`,
            `Ruangan: <b>${escHtml(r.ruangan)}</b>`,
            `Status: ${escHtml(r.status)} · Prioritas: <b>${escHtml(r.prioritas)}</b>`,
            `Umur tiket: <b>${hours.toFixed(1)} jam</b> (ambang ${cfg.slaWarnHours} jam)`,
          ].join('\n');
          await this.broadcast(msg, toInt(r.group_id, 0) || null);
        }
      }
    } catch (err) {
      this.logger.warn(`SLA check error: ${(err as Error).message}`);
    }
  }
}
