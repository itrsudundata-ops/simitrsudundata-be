import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PrismaService, type DbRow } from '../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { ExcelService, type ExcelSheetSpec } from '../../common/excel.service';
import { InventoryCoreService } from './inventory-core.service';
import { fail } from '../../common/app-error';
import { cut, fmtDate, fmtDatetime, nowCompactStamp, nowSql, s, todayStr, toInt, toNum } from '../../common/helpers';
import {
  type InventoryActor,
  invDate,
  invId,
  invInScope,
  invIsValidIp,
  invRequireAssetScope,
  invSubnetUsable,
  invUint,
  invYear,
} from './inventory.helpers';

const BACKUP_TABLES = [
  'inventory_years', 'inventory_records', 'inventory_room_meta', 'inventory_room_archives',
  'inventory_role_assignments', 'inventory_master_data', 'inventory_assets', 'inventory_asset_history',
  'inventory_asset_verifications', 'inventory_archive_requests', 'inventory_proposals',
  'inventory_software', 'inventory_asset_tickets', 'inventory_reporter_tickets',
  'inventory_stock_items', 'inventory_stock_movements',
  'inventory_pm_schedules', 'inventory_maintenance_records', 'inventory_maintenance_parts',
  'inventory_external_services',
  'inventory_network_points', 'inventory_ip_allocations', 'inventory_network_incidents',
  'inventory_network_requests', 'inventory_network_request_materials', 'inventory_network_files',
  'inventory_procurement_requests', 'inventory_disposal_requests', 'inventory_disposal_files',
  'inventory_audit_log', 'inventory_backup_runs',
];

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly excel: ExcelService,
    private readonly core: InventoryCoreService,
  ) {}

  // ==================== SEARCH ====================
  async search(token: unknown, rawQuery: unknown): Promise<{ results: Array<Record<string, string>> }> {
    const a = await this.core.actor(token);
    if (a.inventoryRole === 'reporter') fail('Pelapor hanya dapat mencari pengajuan miliknya sendiri.', 403);
    const query = cut(String(rawQuery ?? '').trim(), 100);
    if (query.length < 2) return { results: [] };
    const like = `%${query}%`;
    const canView = (perm: string): boolean =>
      this.auth.aclCan(a, 'inventory.view') || this.auth.aclCan(a, perm) || this.auth.aclCan(a, 'inventory_reports.view');

    const results: Array<Record<string, string>> = [];
    const append = (rows: Array<Record<string, string>>): void => {
      for (const r of rows) {
        if (results.length >= 40) break;
        results.push(r);
      }
    };

    if (canView('inventory_assets.view')) {
      const rows = await this.prisma.dbAll(
        `SELECT id, asset_code, asset_name, asset_type, room_name, condition_status FROM inventory_assets
         WHERE status = 'active' AND (asset_code LIKE ? OR asset_name LIKE ? OR serial_no LIKE ? OR hostname LIKE ? OR room_name LIKE ?)
         ORDER BY asset_code LIMIT 30`,
        [like, like, like, like, like],
      );
      append(rows.filter((r) => invInScope(a, s(r.room_name))).map((r) => ({
        tab: 'assets', id: s(r.id), title: `${s(r.asset_code)} · ${s(r.asset_name)}`,
        detail: `${s(r.asset_type)} · ${s(r.room_name)} · ${s(r.condition_status)}`, kind: 'asset',
      })));
    }
    if (canView('inventory_maintenance.view')) {
      const rows = await this.prisma.dbAll(
        `SELECT no_tiket, tgl_lapor, ruangan, status, prioritas, deskripsi FROM tickets
         WHERE modul LIKE '%Hardware%' AND (no_tiket LIKE ? OR ruangan LIKE ? OR deskripsi LIKE ?) ORDER BY tgl_lapor DESC LIMIT 30`,
        [like, like, like],
      );
      append(rows.filter((r) => invInScope(a, s(r.ruangan))).map((r) => ({
        tab: 'maintenance', id: s(r.no_tiket), title: `${s(r.no_tiket)} · ${s(r.ruangan)}`,
        detail: `${fmtDate(r.tgl_lapor)} · ${s(r.prioritas)} · ${s(r.status)} · ${s(r.deskripsi)}`, kind: 'ticket',
      })));
    }
    if (canView('inventory_network.view')) {
      const [pts, reqs, ips, incs] = await Promise.all([
        this.prisma.dbAll('SELECT id, point_code, room_name, point_type, vlan, status FROM inventory_network_points WHERE point_code LIKE ? OR room_name LIKE ? OR vlan LIKE ? ORDER BY room_name, point_code LIMIT 30', [like, like, like]),
        this.prisma.dbAll('SELECT id, request_no, room_name, reason, status, requested_date FROM inventory_network_requests WHERE request_no LIKE ? OR room_name LIKE ? OR reason LIKE ? ORDER BY created_at DESC LIMIT 30', [like, like, like]),
        this.prisma.dbAll('SELECT id, ip_address, subnet, vlan, device_name, room_name, status FROM inventory_ip_allocations WHERE ip_address LIKE ? OR subnet LIKE ? OR vlan LIKE ? OR device_name LIKE ? OR room_name LIKE ? ORDER BY room_name, ip_address LIMIT 30', [like, like, like, like, like]),
        this.prisma.dbAll('SELECT id, incident_no, incident_at, room_name, cause, status, downtime_minutes FROM inventory_network_incidents WHERE incident_no LIKE ? OR room_name LIKE ? OR cause LIKE ? OR action_taken LIKE ? ORDER BY incident_at DESC LIMIT 30', [like, like, like, like]),
      ]);
      append(pts.filter((r) => invInScope(a, s(r.room_name))).map((r) => ({ tab: 'network', id: s(r.id), title: `${s(r.point_code)} · ${s(r.room_name)}`, detail: `${s(r.point_type)} · VLAN ${s(r.vlan)} · ${s(r.status)}`, kind: 'network_point' })));
      append(reqs.filter((r) => invInScope(a, s(r.room_name))).map((r) => ({ tab: 'network', id: s(r.id), title: `${s(r.request_no)} · ${s(r.room_name)}`, detail: `${fmtDate(r.requested_date)} · ${s(r.status)} · ${s(r.reason)}`, kind: 'network_request' })));
      append(ips.filter((r) => invInScope(a, s(r.room_name))).map((r) => ({ tab: 'network', id: s(r.id), title: `${s(r.ip_address)} · ${s(r.device_name)}`, detail: `${s(r.subnet)} · VLAN ${s(r.vlan)} · ${s(r.room_name)} · ${s(r.status)}`, kind: 'ip_allocation' })));
      append(incs.filter((r) => invInScope(a, s(r.room_name))).map((r) => ({ tab: 'network', id: s(r.id), title: `${s(r.incident_no)} · ${s(r.room_name)}`, detail: `${fmtDatetime(r.incident_at)} · ${s(r.status)} · Downtime ${toInt(r.downtime_minutes)} menit · ${s(r.cause)}`, kind: 'network_incident' })));
    }
    if (canView('inventory_disposal.view')) {
      const rows = await this.prisma.dbAll(
        `SELECT d.request_no, d.status, d.reason, a.asset_code, a.asset_name, a.room_name FROM inventory_disposal_requests d
         LEFT JOIN inventory_assets a ON a.id = d.asset_id
         WHERE d.request_no LIKE ? OR d.reason LIKE ? OR a.asset_code LIKE ? OR a.asset_name LIKE ? OR a.room_name LIKE ?
         ORDER BY d.requested_at DESC LIMIT 30`,
        [like, like, like, like, like],
      );
      append(rows.filter((r) => invInScope(a, s(r.room_name))).map((r) => ({ tab: 'disposal', id: s(r.request_no), title: `${s(r.request_no)} · ${s(r.asset_code)} · ${s(r.asset_name)}`, detail: `${s(r.room_name)} · ${s(r.status)} · ${s(r.reason)}`, kind: 'disposal' })));
    }
    if (canView('inventory_procurement.view')) {
      const rows = await this.prisma.dbAll(
        `SELECT request_no, room_name, asset_type, quantity, status, reason FROM inventory_procurement_requests
         WHERE request_no LIKE ? OR room_name LIKE ? OR asset_type LIKE ? OR reason LIKE ? ORDER BY requested_at DESC LIMIT 30`,
        [like, like, like, like],
      );
      append(rows.filter((r) => invInScope(a, s(r.room_name))).map((r) => ({ tab: 'procurement', id: s(r.request_no), title: `${s(r.request_no)} · ${s(r.room_name)}`, detail: `${s(r.asset_type)} × ${toInt(r.quantity)} · ${s(r.status)} · ${s(r.reason)}`, kind: 'procurement' })));
    }
    if (a.inventoryRole !== 'head' && canView('inventory_stock.view')) {
      const rows = await this.prisma.dbAll(
        'SELECT id, item_code, name, category, current_stock, unit FROM inventory_stock_items WHERE is_active = 1 AND (item_code LIKE ? OR name LIKE ? OR category LIKE ?) ORDER BY item_code LIMIT 30',
        [like, like, like],
      );
      append(rows.map((r) => ({ tab: 'stock', id: s(r.id), title: `${s(r.item_code)} · ${s(r.name)}`, detail: `${s(r.category)} · Stok ${s(r.current_stock)} ${s(r.unit)}`, kind: 'stock' })));
    }
    return { results };
  }

  // ==================== DASHBOARD ====================
  async getDashboard(token: unknown): Promise<Record<string, any>> {
    const a = await this.core.actor(token);
    const isHead = a.inventoryRole === 'head';
    const assetScope = isHead ? ' AND a.room_name = ?' : '';
    const assetParams = isHead ? [a.inventoryScope] : [];

    const today = todayStr();
    const [ty, tm] = today.split('-').map(Number);
    const startDt = new Date(Date.UTC(ty, tm - 12, 1));
    const nextDt = new Date(Date.UTC(ty, tm, 1));
    const monthStart = `${startDt.getUTCFullYear()}-${String(startDt.getUTCMonth() + 1).padStart(2, '0')}-01`;
    const nextMonth = `${nextDt.getUTCFullYear()}-${String(nextDt.getUTCMonth() + 1).padStart(2, '0')}-01`;

    const [assetGroups, conditionGroups, assetCount, openTickets, dueMaint, lowStock, lowStockCount, warrantyDue, recentIncidents, ticketRows, maintDueCnt, warrantyDueCnt, openIncCnt] =
      await Promise.all([
        this.prisma.dbAll(`SELECT asset_type AS label, COUNT(*) AS quantity FROM inventory_assets a WHERE a.status = 'active'${assetScope} GROUP BY asset_type ORDER BY quantity DESC, asset_type`, assetParams),
        this.prisma.dbAll(`SELECT condition_status AS label, COUNT(*) AS quantity FROM inventory_assets a WHERE a.status = 'active'${assetScope} GROUP BY condition_status ORDER BY quantity DESC, condition_status`, assetParams),
        this.prisma.dbVal(`SELECT COUNT(*) FROM inventory_assets a WHERE a.status = 'active'${assetScope}`, assetParams),
        this.prisma.dbVal(`SELECT COUNT(DISTINCT t.no_tiket) FROM inventory_asset_tickets l JOIN tickets t ON t.no_tiket = l.ticket_no JOIN inventory_assets a ON a.id = l.asset_id WHERE t.status <> 'Selesai'${assetScope}`, assetParams),
        this.prisma.dbAll(`SELECT s.id, s.next_due_date, s.technician_name, a.asset_code, a.asset_name, a.room_name FROM inventory_pm_schedules s JOIN inventory_assets a ON a.id = s.asset_id WHERE s.is_active = 1 AND a.status = 'active' AND s.next_due_date <= DATE_ADD(CURDATE(), INTERVAL 30 DAY)${assetScope} ORDER BY s.next_due_date, a.asset_code LIMIT 100`, assetParams),
        isHead ? Promise.resolve([]) : this.prisma.dbAll('SELECT id, item_code, name, category, current_stock, minimum_stock, unit FROM inventory_stock_items WHERE is_active = 1 AND minimum_stock > 0 AND current_stock <= minimum_stock ORDER BY current_stock ASC, name LIMIT 100'),
        isHead ? Promise.resolve(null) : this.prisma.dbVal('SELECT COUNT(*) FROM inventory_stock_items WHERE is_active = 1 AND minimum_stock > 0 AND current_stock <= minimum_stock'),
        this.prisma.dbAll(`SELECT asset_code, asset_name, asset_type, room_name, warranty_end_date, DATEDIFF(warranty_end_date, CURDATE()) AS days_remaining FROM inventory_assets a WHERE a.status = 'active' AND a.warranty_end_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 30 DAY)${assetScope} ORDER BY warranty_end_date, asset_code LIMIT 100`, assetParams),
        this.prisma.dbAll(`SELECT n.incident_no, n.incident_at, n.room_name, n.cause, n.downtime_minutes, n.status, a.asset_code, p.point_code FROM inventory_network_incidents n LEFT JOIN inventory_assets a ON a.id = n.asset_id LEFT JOIN inventory_network_points p ON p.id = n.point_id WHERE 1 = 1${isHead ? ' AND n.room_name = ?' : ''} ORDER BY n.incident_at DESC LIMIT 10`, assetParams),
        this.prisma.dbAll(`SELECT DATE_FORMAT(t.tgl_lapor, '%Y-%m') AS month_key, COUNT(DISTINCT t.no_tiket) AS quantity FROM tickets t JOIN inventory_asset_tickets l ON l.ticket_no = t.no_tiket JOIN inventory_assets a ON a.id = l.asset_id WHERE t.tgl_lapor >= ? AND t.tgl_lapor < ?${assetScope} GROUP BY DATE_FORMAT(t.tgl_lapor, '%Y-%m')`, [monthStart, nextMonth, ...assetParams]),
        this.prisma.dbVal(`SELECT COUNT(*) FROM inventory_pm_schedules s JOIN inventory_assets a ON a.id = s.asset_id WHERE s.is_active = 1 AND a.status = 'active' AND s.next_due_date <= DATE_ADD(CURDATE(), INTERVAL 30 DAY)${assetScope}`, assetParams),
        this.prisma.dbVal(`SELECT COUNT(*) FROM inventory_assets a WHERE a.status = 'active' AND a.warranty_end_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 30 DAY)${assetScope}`, assetParams),
        this.prisma.dbVal(`SELECT COUNT(*) FROM inventory_network_incidents WHERE status <> 'resolved'${isHead ? ' AND room_name = ?' : ''}`, assetParams),
      ]);

    const tCounts = new Map<string, number>();
    for (const r of ticketRows) tCounts.set(s(r.month_key), toInt(r.quantity));
    const mNames = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    const ticketTrend: Array<Record<string, any>> = [];
    for (let i = 0; i < 12; i++) {
      const mDt = new Date(Date.UTC(startDt.getUTCFullYear(), startDt.getUTCMonth() + i, 1));
      const key = `${mDt.getUTCFullYear()}-${String(mDt.getUTCMonth() + 1).padStart(2, '0')}`;
      ticketTrend.push({ month: key, label: `${mNames[mDt.getUTCMonth()]} ${String(mDt.getUTCFullYear()).slice(2)}`, quantity: tCounts.get(key) || 0 });
    }

    return {
      summary: {
        assets: toInt(assetCount), open_tickets: toInt(openTickets),
        maintenance_due: toInt(maintDueCnt), low_stock: isHead ? null : toInt(lowStockCount),
        warranty_due: toInt(warrantyDueCnt), open_incidents: toInt(openIncCnt),
      },
      asset_categories: assetGroups, asset_conditions: conditionGroups,
      ticket_trend: ticketTrend, maintenance_due: dueMaint,
      low_stock_items: lowStock, warranty_due: warrantyDue, recent_incidents: recentIncidents,
    };
  }

  // ==================== REPORTS & MULTI-SHEET EXCEL ====================
  async getReports(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const a = await this.core.actor(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const today = todayStr();
    const from = invDate(data.from, 'Tanggal awal laporan') || `${today.slice(0, 4)}-01-01`;
    const to = invDate(data.to, 'Tanggal akhir laporan') || today;
    if (from > to) fail('Tanggal awal laporan tidak boleh melewati tanggal akhir.');

    const [unitRows, catRows] = await Promise.all([
      this.prisma.dbAll(
        `SELECT name FROM inventory_master_data WHERE catalog_type = 'location' AND subtype IN ('unit','instalasi','depo','gedung') AND is_active = 1
         UNION SELECT group_name AS name FROM inventory_assets WHERE group_name <> ''
         UNION SELECT group_name AS name FROM inventory_records WHERE group_name <> '' ORDER BY name`,
      ),
      this.prisma.dbAll(
        `SELECT name FROM inventory_master_data WHERE catalog_type = 'category' AND subtype IN ('hardware','network') AND is_active = 1
         UNION SELECT DISTINCT category AS name FROM inventory_stock_items WHERE category <> '' ORDER BY name`,
      ),
    ]);
    let units = unitRows.map((r) => s(r.name)).filter(Boolean);
    const categories = catRows.map((r) => s(r.name)).filter(Boolean);
    const isHead = a.inventoryRole === 'head';
    let unit = cut(String(data.unit ?? '').trim(), 150);
    if (isHead) {
      unit = a.inventoryScope;
      units = unit ? [unit] : [];
    } else if (unit && !units.includes(unit)) {
      fail('Unit laporan tidak valid.');
    }
    const category = cut(String(data.category ?? '').trim(), 80);
    if (category && !categories.includes(category)) fail('Kategori laporan tidak valid.');

    let rooms: string[] = [];
    if (isHead) {
      rooms = [a.inventoryScope];
    } else if (unit) {
      const rr = await this.prisma.dbAll(
        `SELECT room_name AS name FROM inventory_records WHERE group_name = ?
         UNION SELECT room_name AS name FROM inventory_assets WHERE group_name = ?
         UNION SELECT l.name AS name FROM inventory_master_data l JOIN inventory_master_data p ON p.id = l.parent_id
         WHERE l.catalog_type = 'location' AND l.subtype = 'ruangan' AND l.is_active = 1 AND p.name = ?`,
        [unit, unit, unit],
      );
      rooms = Array.from(new Set([...rr.map((r) => s(r.name)).filter(Boolean), unit]));
    }
    const makeIn = (arr: string[]): string => arr.map(() => '?').join(',');
    const assetScope = isHead ? ' AND a.room_name = ?' : unit ? ` AND (a.group_name = ? OR a.room_name IN (${makeIn(rooms)}))` : '';
    const assetParams = isHead ? [a.inventoryScope] : unit ? [unit, ...rooms] : [];
    const roomColScope = (col: string): string => (isHead ? ` AND ${col} = ?` : unit ? ` AND ${col} IN (${makeIn(rooms)})` : '');
    const roomParams = isHead ? [a.inventoryScope] : unit ? rooms : [];
    const netScope = isHead ? ' AND r.room_name = ?' : unit ? ` AND (r.unit_name = ? OR r.room_name IN (${makeIn(rooms)}))` : '';
    const netParams = isHead ? [a.inventoryScope] : unit ? [unit, ...rooms] : [];
    const assetCat = category ? ' AND a.asset_type = ?' : '';
    const catParams = category ? [category] : [];
    const dtParams = [`${from} 00:00:00`, `${to} 23:59:59`];

    const [inventory, placements, mutations, receipts, issues, stock, installations, networkRequests, maintenance, tickets, rep1, rep2, rep3, incidents, ipAllocations, warranties, procurement, disposals] =
      await Promise.all([
        this.prisma.dbAll(
          `SELECT a.asset_code, a.asset_name, a.asset_type, a.group_name, a.room_name, a.responsible,
                  a.manufacturer, a.model, a.serial_no, a.hostname, a.ip_address,
                  a.acquisition_date, a.acquisition_year, a.purchase_price, a.condition_status, a.status,
                  COALESCE(a.acquisition_date, STR_TO_DATE(CONCAT(a.acquisition_year, '-01-01'), '%Y-%m-%d')) AS acquired_on,
                  TIMESTAMPDIFF(YEAR, COALESCE(a.acquisition_date, STR_TO_DATE(CONCAT(a.acquisition_year, '-01-01'), '%Y-%m-%d')), CURDATE()) AS age_years
           FROM inventory_assets a
           WHERE COALESCE(a.acquisition_date, STR_TO_DATE(CONCAT(a.acquisition_year, '-01-01'), '%Y-%m-%d')) BETWEEN ? AND ?${assetScope}${assetCat}
           ORDER BY a.group_name, a.room_name, a.asset_code`,
          [from, to, ...assetParams, ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT a.asset_code, a.asset_name, a.asset_type, a.group_name, a.room_name, a.responsible, a.hostname, a.ip_address, a.condition_status
           FROM inventory_assets a WHERE a.status = 'active'${assetScope}${assetCat} ORDER BY a.group_name, a.room_name, a.asset_code`,
          [...assetParams, ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT h.event_date, a.asset_code, a.asset_name, a.asset_type, h.room_from, h.room_to, h.description, h.created_by
           FROM inventory_asset_history h JOIN inventory_assets a ON a.id = h.asset_id
           WHERE h.event_type = 'move' AND h.event_date BETWEEN ? AND ?${assetScope}${assetCat} ORDER BY h.event_date DESC, a.asset_code`,
          [from, to, ...assetParams, ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT m.movement_date, m.reference_no, m.item_code, m.item_name, m.category, m.quantity, m.unit, m.unit_price, m.vendor_name, m.condition_status, m.room_name, m.created_by
           FROM inventory_stock_movements m WHERE m.movement_type = 'receipt' AND m.movement_date BETWEEN ? AND ?${roomColScope('m.room_name')}${category ? ' AND m.category = ?' : ''}
           ORDER BY m.movement_date DESC, m.item_name`,
          [from, to, ...roomParams, ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT m.movement_date, m.reference_no, m.item_code, m.item_name, m.category, m.quantity, m.unit, m.room_name, m.purpose, m.created_by
           FROM inventory_stock_movements m WHERE m.movement_type = 'issue' AND m.movement_date BETWEEN ? AND ?${roomColScope('m.room_name')}${category ? ' AND m.category = ?' : ''}
           ORDER BY m.movement_date DESC, m.item_name`,
          [from, to, ...roomParams, ...catParams],
        ),
        isHead ? Promise.resolve([]) : this.prisma.dbAll(
          `SELECT item_code, name, category, current_stock, minimum_stock, unit, notes FROM inventory_stock_items WHERE is_active = 1${category ? ' AND category = ?' : ''} ORDER BY category, name`,
          catParams,
        ),
        this.prisma.dbAll(
          `SELECT r.request_no, r.completed_at, r.requested_date, r.unit_name, r.room_name, r.request_type, r.point_code, r.point_type, r.technician_name, r.result, r.connectivity_test,
                  (SELECT GROUP_CONCAT(CONCAT(m.item_name, ' ', m.quantity, ' ', m.unit) SEPARATOR ', ') FROM inventory_network_request_materials m WHERE m.request_id = r.id) AS materials_text
           FROM inventory_network_requests r WHERE r.status = 'completed' AND r.completed_at BETWEEN ? AND ?${netScope} ORDER BY r.completed_at DESC, r.request_no`,
          [...dtParams, ...netParams],
        ),
        this.prisma.dbAll(
          `SELECT r.request_no, r.status, r.progress, r.requested_date, r.scheduled_date, r.completed_at, r.unit_name, r.room_name, r.request_type, r.point_code, r.point_type, r.technician_name, r.result, r.connectivity_test,
                  (SELECT GROUP_CONCAT(CONCAT(m.item_name, ' ', m.quantity, ' ', m.unit) SEPARATOR ', ') FROM inventory_network_request_materials m WHERE m.request_id = r.id) AS materials_text
           FROM inventory_network_requests r WHERE r.requested_date BETWEEN ? AND ?${netScope} ORDER BY r.requested_date DESC, r.request_no`,
          [from, to, ...netParams],
        ),
        this.prisma.dbAll(
          `SELECT m.maintenance_date, m.maintenance_type, m.ticket_no, m.diagnosis, m.action_taken, m.checklist_result, m.technician_name, m.duration_minutes, m.cost, a.asset_code, a.asset_name, a.asset_type, a.group_name, a.room_name
           FROM inventory_maintenance_records m JOIN inventory_assets a ON a.id = m.asset_id
           WHERE m.maintenance_date BETWEEN ? AND ?${assetScope}${assetCat} ORDER BY m.maintenance_date DESC, a.asset_code`,
          [from, to, ...assetParams, ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT DISTINCT t.no_tiket, t.tgl_lapor, t.waktu_open, t.tgl_selesai, t.waktu_selesai, t.status, t.prioritas, t.durasi_jam, t.petugas, t.ruangan, a.asset_code, a.asset_name, a.asset_type, a.group_name,
                  NULL AS response_minutes, TIMESTAMPDIFF(MINUTE, t.waktu_open, t.waktu_selesai) AS completion_minutes, 'Target SLA belum dikonfigurasi' AS sla_status
           FROM inventory_asset_tickets l JOIN tickets t ON t.no_tiket = l.ticket_no JOIN inventory_assets a ON a.id = l.asset_id
           WHERE t.tgl_lapor BETWEEN ? AND ?${assetScope}${assetCat} ORDER BY t.tgl_lapor DESC, t.waktu_open DESC`,
          [from, to, ...assetParams, ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT h.event_date, a.asset_code, a.asset_name, a.asset_type, a.group_name, a.room_name, 'Riwayat aset' AS source, h.description, h.cost
           FROM inventory_asset_history h JOIN inventory_assets a ON a.id = h.asset_id
           WHERE h.event_type = 'repair'
             AND h.description NOT LIKE 'Corrective maintenance:%'
             AND h.description NOT LIKE 'Perangkat dikirim ke vendor %'
             AND h.description NOT LIKE 'Perangkat kembali dari vendor %'
             AND h.description NOT LIKE 'Tiket kerusakan %'
             AND h.event_date BETWEEN ? AND ?${assetScope}${assetCat} ORDER BY h.event_date DESC`,
          [from, to, ...assetParams, ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT m.maintenance_date AS event_date, a.asset_code, a.asset_name, a.asset_type, a.group_name, a.room_name, 'Corrective' AS source,
                  CONCAT(m.diagnosis, IF(m.action_taken = '', '', CONCAT(' | ', m.action_taken))) AS description, m.cost
           FROM inventory_maintenance_records m JOIN inventory_assets a ON a.id = m.asset_id
           WHERE m.maintenance_type = 'corrective' AND m.maintenance_date BETWEEN ? AND ?${assetScope}${assetCat} ORDER BY m.maintenance_date DESC`,
          [from, to, ...assetParams, ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT e.sent_date AS event_date, a.asset_code, a.asset_name, a.asset_type, a.group_name, a.room_name, 'Servis vendor' AS source,
                  CONCAT(IF(e.status = 'returned', '', '[Estimasi] '), e.vendor_name, ': ', e.diagnosis, IF(e.action_taken = '', '', CONCAT(' | ', e.action_taken))) AS description,
                  IF(e.status = 'returned', e.actual_cost, e.estimated_cost) AS cost
           FROM inventory_external_services e JOIN inventory_assets a ON a.id = e.asset_id
           WHERE e.sent_date BETWEEN ? AND ?${assetScope}${assetCat} ORDER BY e.sent_date DESC`,
          [from, to, ...assetParams, ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT n.incident_no, n.incident_at, n.room_name, n.cause, n.action_taken, n.downtime_minutes, n.status, a.asset_code, a.asset_type, p.point_code
           FROM inventory_network_incidents n LEFT JOIN inventory_assets a ON a.id = n.asset_id LEFT JOIN inventory_network_points p ON p.id = n.point_id
           WHERE n.incident_at BETWEEN ? AND ?${roomColScope('n.room_name')}${category ? ' AND a.asset_type = ?' : ''} ORDER BY n.incident_at DESC`,
          [...dtParams, ...roomParams, ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT i.ip_address, i.subnet, i.vlan, i.device_name, i.room_name, i.allocation_type, i.status, i.created_at, a.asset_code, a.asset_type, p.point_code
           FROM inventory_ip_allocations i LEFT JOIN inventory_assets a ON a.id = i.asset_id LEFT JOIN inventory_network_points p ON p.id = i.point_id
           WHERE 1 = 1${roomColScope('i.room_name')}${category ? ' AND a.asset_type = ?' : ''} ORDER BY i.subnet, i.ip_address`,
          [...roomParams, ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT a.asset_code, a.asset_name, a.asset_type, a.group_name, a.room_name, a.warranty_end_date, DATEDIFF(a.warranty_end_date, CURDATE()) AS days_remaining
           FROM inventory_assets a WHERE a.warranty_end_date BETWEEN ? AND ?${assetScope}${assetCat} ORDER BY a.warranty_end_date, a.asset_code`,
          [from, to, ...assetParams, ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT p.request_no, p.requested_at, p.group_name, p.room_name, p.asset_type, p.quantity, p.reason, p.priority, p.status, p.requested_by, p.reviewed_by, p.received_by
           FROM inventory_procurement_requests p WHERE DATE(p.requested_at) BETWEEN ? AND ?${isHead ? ' AND p.room_name = ?' : unit ? ` AND (p.group_name = ? OR p.room_name IN (${makeIn(rooms)}))` : ''}${category ? ' AND p.asset_type = ?' : ''}
           ORDER BY p.requested_at DESC`,
          [from, to, ...(isHead ? [a.inventoryScope] : unit ? [unit, ...rooms] : []), ...catParams],
        ),
        this.prisma.dbAll(
          `SELECT d.request_no, d.requested_at, d.reviewed_at, d.reason, d.condition_status, d.final_status, d.reviewed_by, a.asset_code, a.asset_name, a.asset_type, a.group_name, a.room_name
           FROM inventory_disposal_requests d JOIN inventory_assets a ON a.id = d.asset_id
           WHERE d.status = 'approved' AND DATE(d.reviewed_at) BETWEEN ? AND ?${assetScope}${assetCat} ORDER BY d.reviewed_at DESC`,
          [from, to, ...assetParams, ...catParams],
        ),
      ]);

    const repairs = [...rep1, ...rep2, ...rep3].sort((l, r) => s(r.event_date).localeCompare(s(l.event_date)));
    const ipSummaryMap = new Map<string, Record<string, any>>();
    for (const row of ipAllocations) {
      const key = `${s(row.subnet)}|${s(row.vlan)}`;
      if (!ipSummaryMap.has(key)) {
        const usable = invSubnetUsable(s(row.subnet));
        ipSummaryMap.set(key, {
          subnet: s(row.subnet), vlan: s(row.vlan), allocated: 0, reserved: 0, released: 0,
          total_usable: usable, available: null,
          capacity_note: usable === null ? 'Kapasitas belum dihitung (IPv6 atau subnet tidak valid).' : '',
        });
      }
      const entry = ipSummaryMap.get(key)!;
      if (s(row.status) === 'allocated') entry.allocated++;
      else if (s(row.status) === 'reserved') entry.reserved++;
      else entry.released++;
    }
    const ipSummary = Array.from(ipSummaryMap.values()).map((e) => {
      if (e.total_usable !== null) {
        e.available = Math.max(0, e.total_usable - e.allocated - e.reserved);
      }
      return e;
    });

    return {
      filters: { from, to, unit, category },
      options: { units, categories, stock_available: !isHead },
      inventory, placements, mutations, receipts, issues, stock, installations, network_requests: networkRequests,
      maintenance, tickets, repairs, incidents, ip_allocations: ipAllocations,
      ip_summary: ipSummary, warranties, procurement, disposals,
    };
  }

  async exportReportsWorkbook(token: unknown, rawFilters: unknown): Promise<{ filename: string; buffer: Buffer }> {
    const r = await this.getReports(token, rawFilters);
    const sub = `Periode: ${r.filters.from} s.d. ${r.filters.to}${r.filters.unit ? ` | Unit: ${r.filters.unit}` : ''}${r.filters.category ? ` | Kategori: ${r.filters.category}` : ''}`;
    const sheets: ExcelSheetSpec[] = [
      {
        name: 'Inventaris', title: 'Laporan Inventaris Perangkat', subtitle: sub,
        columns: [
          { header: 'Kode Aset', key: 'asset_code', width: 18 }, { header: 'Nama', key: 'asset_name', width: 26 },
          { header: 'Kategori', key: 'asset_type', width: 16 }, { header: 'Unit', key: 'group_name', width: 20 },
          { header: 'Ruangan', key: 'room_name', width: 22 }, { header: 'Merek', key: 'manufacturer', width: 14 },
          { header: 'Model', key: 'model', width: 16 }, { header: 'Serial', key: 'serial_no', width: 18 },
          { header: 'Hostname', key: 'hostname', width: 16 }, { header: 'IP', key: 'ip_address', width: 15 },
          { header: 'Thn/Tgl Perolehan', key: 'acquired_on', width: 16 }, { header: 'Usia (Thn)', key: 'age_years', width: 11 },
          { header: 'Harga', key: 'purchase_price', width: 15 }, { header: 'Kondisi', key: 'condition_status', width: 16 },
          { header: 'Status', key: 'status', width: 12 },
        ], rows: r.inventory,
      },
      {
        name: 'Penempatan', title: 'Penempatan Aset Aktif', subtitle: sub,
        columns: [
          { header: 'Kode Aset', key: 'asset_code', width: 18 }, { header: 'Nama', key: 'asset_name', width: 26 },
          { header: 'Kategori', key: 'asset_type', width: 16 }, { header: 'Unit', key: 'group_name', width: 20 },
          { header: 'Ruangan', key: 'room_name', width: 22 }, { header: 'PJ', key: 'responsible', width: 18 },
          { header: 'Hostname', key: 'hostname', width: 16 }, { header: 'IP', key: 'ip_address', width: 15 },
          { header: 'Kondisi', key: 'condition_status', width: 16 },
        ], rows: r.placements,
      },
      {
        name: 'Mutasi', title: 'Mutasi Perangkat', subtitle: sub,
        columns: [
          { header: 'Tanggal', key: 'event_date', width: 14 }, { header: 'Kode Aset', key: 'asset_code', width: 18 },
          { header: 'Nama', key: 'asset_name', width: 24 }, { header: 'Dari', key: 'room_from', width: 22 },
          { header: 'Ke', key: 'room_to', width: 22 }, { header: 'Keterangan', key: 'description', width: 34 },
          { header: 'Oleh', key: 'created_by', width: 18 },
        ], rows: r.mutations,
      },
      {
        name: 'Barang Masuk', title: 'Penerimaan Barang / BAST', subtitle: sub,
        columns: [
          { header: 'Tanggal', key: 'movement_date', width: 14 }, { header: 'No BAST', key: 'reference_no', width: 18 },
          { header: 'Kode', key: 'item_code', width: 16 }, { header: 'Nama Barang', key: 'item_name', width: 24 },
          { header: 'Kategori', key: 'category', width: 16 }, { header: 'Qty', key: 'quantity', width: 10 },
          { header: 'Satuan', key: 'unit', width: 10 }, { header: 'Harga Satuan', key: 'unit_price', width: 14 },
          { header: 'Vendor', key: 'vendor_name', width: 20 }, { header: 'Kondisi', key: 'condition_status', width: 14 },
          { header: 'Oleh', key: 'created_by', width: 16 },
        ], rows: r.receipts,
      },
      {
        name: 'Barang Keluar', title: 'Pengeluaran / Pemakaian Barang', subtitle: sub,
        columns: [
          { header: 'Tanggal', key: 'movement_date', width: 14 }, { header: 'Ref', key: 'reference_no', width: 18 },
          { header: 'Kode', key: 'item_code', width: 16 }, { header: 'Nama Barang', key: 'item_name', width: 24 },
          { header: 'Qty', key: 'quantity', width: 10 }, { header: 'Satuan', key: 'unit', width: 10 },
          { header: 'Ruangan', key: 'room_name', width: 22 }, { header: 'Keperluan', key: 'purpose', width: 30 },
          { header: 'Oleh', key: 'created_by', width: 16 },
        ], rows: r.issues,
      },
    ];
    if (r.options.stock_available) {
      sheets.push({
        name: 'Stok', title: 'Stok Barang Saat Ini', subtitle: sub,
        columns: [
          { header: 'Kode', key: 'item_code', width: 16 }, { header: 'Nama Barang', key: 'name', width: 28 },
          { header: 'Kategori', key: 'category', width: 16 }, { header: 'Stok', key: 'current_stock', width: 12 },
          { header: 'Minimum', key: 'minimum_stock', width: 12 }, { header: 'Satuan', key: 'unit', width: 12 },
          { header: 'Catatan', key: 'notes', width: 28 },
        ], rows: r.stock,
      });
    }
    sheets.push(
      {
        name: 'Work Order Jar.', title: 'Semua Work Order Jaringan', subtitle: sub,
        columns: [
          { header: 'No WO', key: 'request_no', width: 20 }, { header: 'Status', key: 'status', width: 14 },
          { header: 'Progres (%)', key: 'progress', width: 12 }, { header: 'Tgl Minta', key: 'requested_date', width: 14 },
          { header: 'Jadwal', key: 'scheduled_date', width: 14 }, { header: 'Selesai', key: 'completed_at', width: 18 },
          { header: 'Unit', key: 'unit_name', width: 18 }, { header: 'Ruangan', key: 'room_name', width: 20 },
          { header: 'Jenis', key: 'request_type', width: 14 }, { header: 'Titik', key: 'point_code', width: 14 },
          { header: 'Teknisi', key: 'technician_name', width: 20 }, { header: 'Hasil', key: 'result', width: 26 },
          { header: 'Tes Konektivitas', key: 'connectivity_test', width: 22 }, { header: 'Material', key: 'materials_text', width: 26 },
        ], rows: r.network_requests,
      },
      {
        name: 'Pemasangan Jaringan', title: 'Work Order Pemasangan Jaringan (Selesai)', subtitle: sub,
        columns: [
          { header: 'No WO', key: 'request_no', width: 18 }, { header: 'Selesai', key: 'completed_at', width: 18 },
          { header: 'Unit', key: 'unit_name', width: 18 }, { header: 'Ruangan', key: 'room_name', width: 22 },
          { header: 'Jenis', key: 'request_type', width: 14 }, { header: 'Titik', key: 'point_code', width: 16 },
          { header: 'Teknisi', key: 'technician_name', width: 18 }, { header: 'Hasil', key: 'result', width: 28 },
          { header: 'Tes Konektivitas', key: 'connectivity_test', width: 24 }, { header: 'Material', key: 'materials_text', width: 28 },
        ], rows: r.installations,
      },
      {
        name: 'Maintenance', title: 'Realisasi Maintenance', subtitle: sub,
        columns: [
          { header: 'Tanggal', key: 'maintenance_date', width: 14 }, { header: 'Jenis', key: 'maintenance_type', width: 14 },
          { header: 'Kode Aset', key: 'asset_code', width: 18 }, { header: 'Nama', key: 'asset_name', width: 24 },
          { header: 'Ruangan', key: 'room_name', width: 22 }, { header: 'Tiket', key: 'ticket_no', width: 16 },
          { header: 'Diagnosa', key: 'diagnosis', width: 26 }, { header: 'Tindakan', key: 'action_taken', width: 26 },
          { header: 'Teknisi', key: 'technician_name', width: 18 }, { header: 'Durasi (mnt)', key: 'duration_minutes', width: 12 },
          { header: 'Biaya', key: 'cost', width: 14 },
        ], rows: r.maintenance,
      },
      {
        name: 'Tiket & SLA', title: 'Tiket Kerusakan & SLA', subtitle: sub,
        columns: [
          { header: 'No Tiket', key: 'no_tiket', width: 18 }, { header: 'Tgl Lapor', key: 'tgl_lapor', width: 14 },
          { header: 'Kode Aset', key: 'asset_code', width: 18 }, { header: 'Ruangan', key: 'ruangan', width: 20 },
          { header: 'Prioritas', key: 'prioritas', width: 12 }, { header: 'Status', key: 'status', width: 14 },
          { header: 'Petugas', key: 'petugas', width: 18 }, { header: 'Durasi (Jam)', key: 'durasi_jam', width: 12 },
          { header: 'Menit Selesai', key: 'completion_minutes', width: 14 }, { header: 'SLA', key: 'sla_status', width: 26 },
        ], rows: r.tickets,
      },
      {
        name: 'Perbaikan & Biaya', title: 'Riwayat Perbaikan & Biaya', subtitle: sub,
        columns: [
          { header: 'Tanggal', key: 'event_date', width: 14 }, { header: 'Sumber', key: 'source', width: 16 },
          { header: 'Kode Aset', key: 'asset_code', width: 18 }, { header: 'Nama', key: 'asset_name', width: 24 },
          { header: 'Ruangan', key: 'room_name', width: 22 }, { header: 'Uraian', key: 'description', width: 38 },
          { header: 'Biaya', key: 'cost', width: 14 },
        ], rows: r.repairs,
      },
      {
        name: 'Insiden Jaringan', title: 'Insiden & Downtime Jaringan', subtitle: sub,
        columns: [
          { header: 'No Insiden', key: 'incident_no', width: 18 }, { header: 'Waktu', key: 'incident_at', width: 18 },
          { header: 'Ruangan', key: 'room_name', width: 22 }, { header: 'Aset/Titik', key: 'point_code', width: 16 },
          { header: 'Penyebab', key: 'cause', width: 28 }, { header: 'Penanganan', key: 'action_taken', width: 28 },
          { header: 'Downtime (mnt)', key: 'downtime_minutes', width: 14 }, { header: 'Status', key: 'status', width: 14 },
        ], rows: r.incidents,
      },
      {
        name: 'IPAM', title: 'Alokasi Alamat IP (IPAM)', subtitle: sub,
        columns: [
          { header: 'IP Address', key: 'ip_address', width: 16 }, { header: 'Subnet', key: 'subnet', width: 18 },
          { header: 'VLAN', key: 'vlan', width: 10 }, { header: 'Perangkat', key: 'device_name', width: 24 },
          { header: 'Ruangan', key: 'room_name', width: 22 }, { header: 'Tipe', key: 'allocation_type', width: 12 },
          { header: 'Status', key: 'status', width: 12 },
        ], rows: r.ip_allocations,
      },
      {
        name: 'Ringkasan Subnet', title: 'Ringkasan Kapasitas Subnet', subtitle: sub,
        columns: [
          { header: 'Subnet', key: 'subnet', width: 18 }, { header: 'VLAN', key: 'vlan', width: 10 },
          { header: 'Terpakai', key: 'allocated', width: 12 }, { header: 'Cadangan', key: 'reserved', width: 12 },
          { header: 'Dilepas', key: 'released', width: 12 }, { header: 'Total Usable', key: 'total_usable', width: 14 },
          { header: 'Tersedia', key: 'available', width: 12 }, { header: 'Catatan', key: 'capacity_note', width: 32 },
        ], rows: r.ip_summary,
      },
      {
        name: 'Garansi', title: 'Masa Garansi Perangkat', subtitle: sub,
        columns: [
          { header: 'Kode Aset', key: 'asset_code', width: 18 }, { header: 'Nama', key: 'asset_name', width: 26 },
          { header: 'Kategori', key: 'asset_type', width: 16 }, { header: 'Ruangan', key: 'room_name', width: 22 },
          { header: 'Akhir Garansi', key: 'warranty_end_date', width: 16 }, { header: 'Sisa Hari', key: 'days_remaining', width: 12 },
        ], rows: r.warranties,
      },
      {
        name: 'Pengadaan', title: 'Usulan Pengadaan', subtitle: sub,
        columns: [
          { header: 'No Usulan', key: 'request_no', width: 18 }, { header: 'Tanggal', key: 'requested_at', width: 18 },
          { header: 'Unit', key: 'group_name', width: 20 }, { header: 'Ruangan', key: 'room_name', width: 22 },
          { header: 'Kategori', key: 'asset_type', width: 16 }, { header: 'Qty', key: 'quantity', width: 10 },
          { header: 'Prioritas', key: 'priority', width: 12 }, { header: 'Status', key: 'status', width: 14 },
          { header: 'Alasan', key: 'reason', width: 32 }, { header: 'Pengusul', key: 'requested_by', width: 18 },
        ], rows: r.procurement,
      },
      {
        name: 'Penghapusan', title: 'Penghapusan Aset Disetujui', subtitle: sub,
        columns: [
          { header: 'No Usulan', key: 'request_no', width: 18 }, { header: 'Disetujui', key: 'reviewed_at', width: 18 },
          { header: 'Kode Aset', key: 'asset_code', width: 18 }, { header: 'Nama', key: 'asset_name', width: 24 },
          { header: 'Ruangan', key: 'room_name', width: 22 }, { header: 'Kondisi', key: 'condition_status', width: 14 },
          { header: 'Status Akhir', key: 'final_status', width: 14 }, { header: 'Alasan', key: 'reason', width: 32 },
          { header: 'Penyetuju', key: 'reviewed_by', width: 18 },
        ], rows: r.disposals,
      },
    );

    const buffer = await this.excel.buildWorkbookBuffer(sheets);
    return { filename: `Laporan-Inventaris-SIMITA-${r.filters.from}_${r.filters.to}.xlsx`, buffer };
  }

  // ==================== YEARLY SUMMARY ====================
  async getData(token: unknown, requestedYear: unknown = '', requestedTab = 'summary'): Promise<Record<string, any>> {
    const a = await this.core.actor(token);
    if (
      a.inventoryRole === 'reporter' ||
      (requestedTab !== 'summary' && !this.auth.aclCan(a, 'inventory.view') && !this.auth.aclCan(a, `inventory_${requestedTab}.view`))
    ) {
      return {
        year: Number(todayStr().slice(0, 4)), years: [], groups: [],
        summary: { rooms: 0, pc_total: 0, pc_current_year: 0, pc_previous_year: 0, pc_older: 0, ram_below_8: 0, pc_minimum: 0, pc_shortage: 0, network_points_needed: 0, unallocated_need: 0, pc_need: 0, pc_no_network: 0, upgrade_monitor: 0, upgrade_ssd: 0, upgrade_ram: 0, upgrade_mobo: 0, upgrade_processor: 0, upgrade_service: 0, asset_count: 0, attention_assets: 0 },
        records: [], trend: [], reminders: [], last_backup: '', last_updated: '',
        inventory_role: a.inventoryRole, inventory_scope: a.inventoryScope, restricted_context: true,
      };
    }
    const years = (await this.prisma.dbAll('SELECT year FROM inventory_years ORDER BY year DESC')).map((r) => toInt(r.year));
    let year: number;
    if (requestedYear === '' || requestedYear === null || requestedYear === undefined) {
      const curY = Number(todayStr().slice(0, 4));
      const latestWithRec = toInt(await this.prisma.dbVal('SELECT MAX(r.year) FROM inventory_records r LEFT JOIN inventory_room_archives ar ON ar.record_id = r.id WHERE ar.record_id IS NULL'));
      year = years.includes(curY) ? curY : latestWithRec || years[0] || curY;
    } else {
      year = invYear(requestedYear);
    }
    if (years.length && !years.includes(year)) fail('Tahun inventaris tidak ditemukan. Muat ulang pilihan tahun.');

    let records = years.length
      ? await this.prisma.dbAll(
          `SELECT r.*, m.pc_shortage, m.network_points_needed, m.unallocated_need, m.updated_by AS meta_updated_by, m.updated_at AS meta_updated_at,
                  (SELECT COUNT(*) FROM inventory_assets ia WHERE ia.group_name = r.group_name AND ia.room_name = r.room_name AND ia.status = 'active') AS unit_asset_count,
                  (SELECT COUNT(*) FROM inventory_assets ia WHERE ia.group_name = r.group_name AND ia.room_name = r.room_name AND ia.status = 'active' AND ia.condition_status <> 'Baik') AS unit_attention_count
           FROM inventory_records r
           LEFT JOIN inventory_room_meta m ON m.record_id = r.id
           LEFT JOIN inventory_room_archives ar ON ar.record_id = r.id
           WHERE r.year = ? AND ar.record_id IS NULL ORDER BY r.group_name, r.room_name`,
          [year],
        )
      : [];
    if (a.inventoryRole === 'head') records = records.filter((r) => invInScope(a, s(r.room_name)));

    const summary: Record<string, number> = {
      rooms: records.length, pc_total: 0, pc_current_year: 0, pc_previous_year: 0, pc_older: 0,
      ram_below_8: 0, pc_minimum: 0, pc_shortage: 0, network_points_needed: 0, unallocated_need: 0,
      pc_need: 0, pc_no_network: 0, upgrade_monitor: 0, upgrade_ssd: 0, upgrade_ram: 0,
      upgrade_mobo: 0, upgrade_processor: 0, upgrade_service: 0,
    };
    records = records.map((rec) => {
      const r: Record<string, any> = { ...rec };
      r.pc_shortage = toInt(r.pc_shortage);
      r.network_points_needed = toInt(r.network_points_needed);
      r.unallocated_need = r.unallocated_need === null || r.unallocated_need === undefined ? toInt(r.pc_need) : toInt(r.unallocated_need);
      r.pc_need = r.pc_shortage + r.network_points_needed + r.unallocated_need;
      r.updated_at = fmtDatetime(r.meta_updated_at || r.updated_at);
      r.updated_by = s(r.meta_updated_by || r.updated_by);
      const upSum = toInt(r.upgrade_monitor) + toInt(r.upgrade_ssd) + toInt(r.upgrade_ram) + toInt(r.upgrade_mobo) + toInt(r.upgrade_processor);
      r.status = r.pc_shortage > 0 || r.network_points_needed > 0 || r.unallocated_need > 0 || toInt(r.ram_below_8) > 0 || toInt(r.pc_no_network) > 0 || toInt(r.unit_attention_count) > 0 || upSum > 0 ? 'Perlu Perhatian' : 'Baik';
      r.fulfillment_status = toInt(r.pc_total) >= toInt(r.pc_minimum) ? 'Tercukupi' : 'Belum Cukup';
      for (const k of Object.keys(summary)) if (k !== 'rooms') summary[k] += toInt(r[k]);
      return r;
    });

    const isHead = a.inventoryRole === 'head';
    const remScope = isHead ? ' AND room_name = ?' : '';
    const remParams = isHead ? [a.inventoryScope, a.inventoryScope, a.inventoryScope] : [];
    const stockRemSql = isHead ? '' : `
      UNION ALL
      SELECT id, item_code AS asset_code, name AS asset_name, '' AS room_name, 'Stok Minimum' AS reminder_type, NULL AS due_date,
             CONCAT('Stok ', current_stock, ' ', unit, ' / minimum ', minimum_stock, ' ', unit) AS reminder_detail
      FROM inventory_stock_items WHERE is_active = 1 AND minimum_stock > 0 AND current_stock <= minimum_stock`;

    const [trend, assetSum, reminders, lastBackup, lastUpdated] = await Promise.all([
      this.prisma.dbAll(
        `SELECT r.year, COUNT(*) AS rooms, SUM(r.pc_total) AS pc_total,
                SUM(COALESCE(m.pc_shortage,0) + COALESCE(m.network_points_needed,0) + COALESCE(m.unallocated_need, r.pc_need)) AS needs
         FROM inventory_records r LEFT JOIN inventory_room_meta m ON m.record_id = r.id LEFT JOIN inventory_room_archives ar ON ar.record_id = r.id
         WHERE ar.record_id IS NULL GROUP BY r.year ORDER BY r.year`,
      ),
      this.prisma.dbOne(
        `SELECT COUNT(*) AS asset_count, COALESCE(SUM(condition_status <> 'Baik'), 0) AS attention_count FROM inventory_assets WHERE status = 'active'${isHead ? ' AND room_name = ?' : ''}`,
        isHead ? [a.inventoryScope] : [],
      ),
      this.prisma.dbAll(
        `SELECT id, asset_code, asset_name, room_name, 'Garansi' AS reminder_type, warranty_end_date AS due_date, CONCAT('Berakhir dalam ', DATEDIFF(warranty_end_date, CURDATE()), ' hari') AS reminder_detail
         FROM inventory_assets WHERE status = 'active' AND warranty_end_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 30 DAY)${remScope}
         UNION ALL
         SELECT id, asset_code, asset_name, room_name, 'Pemeliharaan' AS reminder_type, next_maintenance_date AS due_date, IF(next_maintenance_date < CURDATE(), 'Terlambat', 'Jatuh tempo') AS reminder_detail
         FROM inventory_assets WHERE status = 'active' AND next_maintenance_date <= DATE_ADD(CURDATE(), INTERVAL 30 DAY)${remScope}
         UNION ALL
         SELECT id, '' AS asset_code, product_name AS asset_name, room_name, 'Lisensi' AS reminder_type, expires_on AS due_date, CONCAT('Berakhir dalam ', DATEDIFF(expires_on, CURDATE()), ' hari') AS reminder_detail
         FROM inventory_software WHERE status = 'active' AND expires_on BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 30 DAY)${remScope}
         ${stockRemSql} ORDER BY due_date IS NULL, due_date LIMIT 100`,
        remParams,
      ),
      this.prisma.dbVal('SELECT MAX(created_at) FROM inventory_backup_runs'),
      this.prisma.dbVal('SELECT MAX(GREATEST(r.updated_at, COALESCE(m.updated_at, r.updated_at))) FROM inventory_records r LEFT JOIN inventory_room_meta m ON m.record_id = r.id WHERE r.year = ?', [year]),
    ]);

    return {
      year, years,
      groups: Array.from(new Set(records.map((r) => s(r.group_name)).filter(Boolean))),
      summary: { ...summary, asset_count: toInt(assetSum?.asset_count), attention_assets: toInt(assetSum?.attention_count) },
      records, trend, reminders,
      last_backup: lastBackup ? fmtDatetime(lastBackup) : '',
      last_updated: lastUpdated ? fmtDatetime(lastUpdated) : '',
      inventory_role: a.inventoryRole,
      inventory_scope: a.inventoryScope,
      restricted_context: false,
    };
  }

  async createYear(token: unknown, requestedYear: unknown, copyFrom: unknown = ''): Promise<{ year: number; copied: number }> {
    const u = await this.core.requireEditor(token);
    const year = invYear(requestedYear);
    const sourceYear = copyFrom === '' || copyFrom === null || copyFrom === undefined ? 0 : invYear(copyFrom);
    if (sourceYear === year) fail('Tahun sumber harus berbeda dari tahun baru.');
    if (sourceYear && sourceYear !== year - 1) fail(`Salin inventaris hanya tersedia dari tahun sebelumnya (${year - 1}).`);
    return this.prisma.tx(async () => {
      if (await this.prisma.dbOne('SELECT year FROM inventory_years WHERE year = ?', [year])) fail(`Inventaris tahun ${year} sudah tersedia.`);
      if (sourceYear && !(await this.prisma.dbOne('SELECT year FROM inventory_years WHERE year = ?', [sourceYear]))) fail('Tahun sumber untuk disalin tidak ditemukan.');
      const now = nowSql();
      await this.prisma.dbInsert('inventory_years', { year, created_by: u.nama, created_at: now });
      if (sourceYear) {
        const srcRows = await this.prisma.dbAll(
          'SELECT r.* FROM inventory_records r LEFT JOIN inventory_room_archives ar ON ar.record_id = r.id WHERE r.year = ? AND ar.record_id IS NULL ORDER BY r.group_name, r.room_name',
          [sourceYear],
        );
        for (const rec of srcRows) {
          const oldMeta = await this.prisma.dbOne('SELECT * FROM inventory_room_meta WHERE record_id = ?', [rec.id]);
          const newId = invId('INV');
          const { id: _oldId, ...rest } = rec;
          await this.prisma.dbInsert('inventory_records', {
            ...rest, id: newId, year,
            pc_older: toInt(rec.pc_previous_year) + toInt(rec.pc_older),
            pc_previous_year: toInt(rec.pc_current_year),
            pc_current_year: 0,
            created_by: u.nama, updated_by: u.nama, created_at: now, updated_at: now,
          });
          await this.prisma.dbInsert('inventory_room_meta', {
            record_id: newId,
            pc_shortage: toInt(oldMeta?.pc_shortage),
            network_points_needed: toInt(oldMeta?.network_points_needed),
            unallocated_need: oldMeta ? toInt(oldMeta.unallocated_need) : toInt(rec.pc_need),
            updated_by: u.nama, updated_at: now,
          });
        }
      }
      await this.core.audit(u, 'create_year', 'year', String(year), null, { year, copied_from: sourceYear || null });
      return { year, copied: sourceYear };
    });
  }

  async saveRecord(token: unknown, raw: unknown): Promise<{ id: string }> {
    const u = await this.core.requireEditor(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const year = invYear(data.year);
    if (!(await this.prisma.dbOne('SELECT year FROM inventory_years WHERE year = ?', [year]))) {
      fail('Buat tahun inventaris terlebih dahulu sebelum menambah ruangan.');
    }
    const group = s(data.group_name);
    const room = s(data.room_name);
    if (!group || group.length > 120) fail('Nama kelompok/unit wajib diisi (maksimal 120 karakter).');
    if (!room || room.length > 150) fail('Nama ruangan wajib diisi (maksimal 150 karakter).');
    let id = s(data.id);
    const current = id ? await this.prisma.dbOne('SELECT id FROM inventory_records WHERE id = ? AND year = ?', [id, year]) : null;
    if (id && !current) fail('Data inventaris tidak ditemukan atau tahun berubah.');
    if (current && (await this.prisma.dbOne('SELECT record_id FROM inventory_room_archives WHERE record_id = ?', [id]))) {
      fail('Data ruangan yang sudah diarsipkan tidak dapat diubah.');
    }
    if (await this.prisma.dbOne('SELECT id FROM inventory_records WHERE year = ? AND group_name = ? AND room_name = ? AND id <> ?', [year, group, room, id])) {
      fail('Ruangan tersebut sudah tercatat pada kelompok dan tahun ini.');
    }
    const now = nowSql();
    const meta = {
      pc_shortage: invUint(data.pc_shortage, 'Kekurangan PC'),
      network_points_needed: invUint(data.network_points_needed, 'Kebutuhan titik jaringan'),
      unallocated_need: invUint(data.unallocated_need, 'Kebutuhan yang belum dirinci'),
      updated_by: u.nama, updated_at: now,
    };
    const rowData: Record<string, unknown> = {
      year, group_name: group, room_name: room,
      pc_total: invUint(data.pc_total, 'Jumlah PC'),
      pc_current_year: invUint(data.pc_current_year, 'PC baru tahun berjalan'),
      pc_previous_year: invUint(data.pc_previous_year, 'PC tahun sebelumnya'),
      pc_older: invUint(data.pc_older, 'PC lama'),
      ram_below_8: invUint(data.ram_below_8, 'PC dengan RAM di bawah 8 GB'),
      pc_minimum: invUint(data.pc_minimum, 'Jumlah PC minimal'),
      pc_need: meta.pc_shortage + meta.network_points_needed + meta.unallocated_need,
      lan_info: cut(data.lan_info, 255), wifi_info: cut(data.wifi_info, 255),
      pc_no_network: invUint(data.pc_no_network, 'PC belum memiliki jaringan'),
      notes: s(data.notes), hardware_notes: s(data.hardware_notes),
      upgrade_monitor: invUint(data.upgrade_monitor, 'Kebutuhan monitor'),
      upgrade_ssd: invUint(data.upgrade_ssd, 'Kebutuhan SSD'),
      upgrade_ram: invUint(data.upgrade_ram, 'Kebutuhan RAM'),
      upgrade_mobo: invUint(data.upgrade_mobo, 'Kebutuhan motherboard'),
      upgrade_processor: invUint(data.upgrade_processor, 'Kebutuhan prosesor'),
      upgrade_service: invUint(data.upgrade_service, 'Kebutuhan jasa'),
      updated_by: u.nama, updated_at: now,
    };
    return this.prisma.tx(async () => {
      let before: DbRow | null = null;
      let oldMeta: DbRow | null = null;
      if (current) {
        before = await this.prisma.dbOne('SELECT * FROM inventory_records WHERE id = ?', [id]);
        oldMeta = await this.prisma.dbOne('SELECT * FROM inventory_room_meta WHERE record_id = ?', [id]);
        await this.prisma.dbUpdate('inventory_records', rowData, 'id = ?', [id]);
      } else {
        id = invId('INV');
        await this.prisma.dbInsert('inventory_records', { ...rowData, id, created_by: u.nama, created_at: now });
      }
      if (oldMeta) await this.prisma.dbUpdate('inventory_room_meta', meta, 'record_id = ?', [id]);
      else await this.prisma.dbInsert('inventory_room_meta', { record_id: id, ...meta });
      await this.core.audit(u, current ? 'update' : 'create', 'room', id, before, { ...rowData, ...meta });
      return { id };
    });
  }

  // ==================== ASSETS ====================
  async listAssets(token: unknown, showArchived = false): Promise<Record<string, any>> {
    const a = await this.core.actor(token);
    if (showArchived && a.inventoryRole !== 'admin') fail('Hanya Admin SIMRS yang dapat melihat arsip perangkat.', 403);
    let sql = 'SELECT * FROM inventory_assets';
    const params: unknown[] = [];
    if (!showArchived) sql += " WHERE status = 'active'";
    if (a.inventoryRole === 'head') {
      sql += `${showArchived ? ' WHERE' : ' AND'} room_name = ?`;
      params.push(a.inventoryScope);
    }
    sql += ' ORDER BY room_name, asset_code LIMIT 5000';
    const [assets, master] = await Promise.all([this.prisma.dbAll(sql, params), this.core.getMasterData(token)]);
    return { role: a.inventoryRole, assets, catalogs: master.catalogs, users: master.users };
  }

  async getAsset(token: unknown, rawAssetId: unknown): Promise<Record<string, any>> {
    const a = await this.core.actor(token);
    const asset = await this.prisma.dbOne('SELECT * FROM inventory_assets WHERE id = ?', [s(rawAssetId)]);
    if (!asset) fail('Perangkat tidak ditemukan.');
    invRequireAssetScope(a, asset);
    if (s(asset.status) === 'archived' && a.inventoryRole !== 'admin') fail('Perangkat sudah diarsipkan.');
    const [history, maintenance, externalServices, verifications, tickets] = await Promise.all([
      this.prisma.dbAll('SELECT * FROM inventory_asset_history WHERE asset_id = ? ORDER BY event_date DESC, created_at DESC', [asset.id]),
      this.prisma.dbAll('SELECT * FROM inventory_maintenance_records WHERE asset_id = ? ORDER BY maintenance_date DESC, created_at DESC', [asset.id]),
      this.prisma.dbAll('SELECT * FROM inventory_external_services WHERE asset_id = ? ORDER BY sent_date DESC, created_at DESC', [asset.id]),
      this.prisma.dbAll('SELECT * FROM inventory_asset_verifications WHERE asset_id = ? ORDER BY verified_at DESC', [asset.id]),
      this.prisma.dbAll('SELECT t.no_tiket, t.tgl_lapor, t.status, t.prioritas, t.deskripsi FROM inventory_asset_tickets l JOIN tickets t ON t.no_tiket = l.ticket_no WHERE l.asset_id = ? ORDER BY t.tgl_lapor DESC', [asset.id]),
    ]);
    for (const m of maintenance) {
      m.parts = await this.prisma.dbAll('SELECT item_code, item_name, quantity, unit FROM inventory_maintenance_parts WHERE maintenance_id = ? ORDER BY item_name', [m.id]);
    }
    return { ...asset, history, maintenance, external_services: externalServices, verifications, tickets, role: a.inventoryRole };
  }

  private async validateAssetValues(data: Record<string, any>, a: InventoryActor, current: DbRow | null): Promise<Record<string, unknown>> {
    let code = s(data.asset_code);
    if (!code && current) code = s(current.asset_code);
    const name = s(data.asset_name);
    const room = s(data.room_name);
    if (code.length > 80) fail('Kode aset maksimal 80 karakter.');
    if (!name || name.length > 150) fail('Nama perangkat wajib diisi (maksimal 150 karakter).');
    if (!room || room.length > 150) fail('Ruangan wajib diisi (maksimal 150 karakter).');
    if (current && !invInScope(a, s(current.room_name))) fail('Anda tidak berwenang mengubah perangkat di luar unit Anda.', 403);
    if (!invInScope(a, room)) fail('Teknisi hanya dapat mengelola aset sesuai hak akses.', 403);

    if (!(await this.prisma.dbOne("SELECT id FROM inventory_master_data WHERE catalog_type = 'location' AND subtype = 'ruangan' AND name = ? AND is_active = 1 LIMIT 1", [room])) && (!current || room !== s(current.room_name))) {
      fail('Pilih ruangan aktif dari master lokasi.');
    }
    const group = s(data.group_name) || s(current?.group_name);
    if (group && !(await this.prisma.dbOne("SELECT id FROM inventory_master_data WHERE catalog_type = 'location' AND subtype IN ('unit','instalasi','depo','gedung') AND name = ? AND is_active = 1 LIMIT 1", [group])) && (!current || group !== s(current.group_name))) {
      fail('Pilih unit atau instalasi aktif dari master lokasi.');
    }
    const serial = s(data.serial_no);
    if (serial.length > 150) fail('Nomor seri terlalu panjang (maksimal 150 karakter).');
    const ip = s(data.ip_address);
    if (ip && !invIsValidIp(ip)) fail('Alamat IP tidak valid.');
    const ramRaw = s(data.ram_gb);
    if (ramRaw && (Number.isNaN(Number(ramRaw)) || Number(ramRaw) < 0 || Number(ramRaw) > 4096)) fail('Kapasitas RAM tidak valid.');
    const stRaw = s(data.storage_gb);
    if (stRaw && (!/^\d+$/.test(stRaw) || Number(stRaw) > 10_000_000)) fail('Kapasitas penyimpanan tidak valid.');
    const acqDate = invDate(data.acquisition_date, 'Tanggal perolehan');
    const wStart = invDate(data.warranty_start_date, 'Tanggal mulai garansi');
    const wEnd = invDate(data.warranty_end_date, 'Tanggal akhir garansi');
    if (wStart && wEnd && wEnd < wStart) fail('Tanggal akhir garansi tidak boleh sebelum tanggal mulai garansi.');
    const nextMaint = invDate(data.next_maintenance_date, 'Tanggal pemeliharaan berikutnya');
    let yearStr = s(data.acquisition_year);
    if (yearStr && (!/^\d{4}$/.test(yearStr) || Number(yearStr) < 1980 || Number(yearStr) > 2100)) fail('Tahun perolehan tidak valid.');
    if (!yearStr && acqDate) yearStr = acqDate.slice(0, 4);

    const assetType = s(data.asset_type) || s(current?.asset_type) || 'PC';
    if (!(await this.prisma.dbOne("SELECT id FROM inventory_master_data WHERE catalog_type = 'category' AND name = ? AND is_active = 1", [assetType])) && (!current || assetType !== s(current.asset_type))) {
      fail('Kategori aset tidak ditemukan atau tidak aktif.');
    }
    const manufacturer = s(data.manufacturer) || s(current?.manufacturer);
    const model = s(data.model) || s(current?.model);
    const vendorName = s(data.vendor_name) || s(current?.vendor_name);
    for (const [val, type, label, curVal] of [
      [manufacturer, 'brand', 'Merek', s(current?.manufacturer)],
      [model, 'model', 'Model', s(current?.model)],
      [vendorName, 'vendor', 'Vendor / pemasok', s(current?.vendor_name)],
    ]) {
      if (val && !(await this.prisma.dbOne('SELECT id FROM inventory_master_data WHERE catalog_type = ? AND name = ? AND is_active = 1 LIMIT 1', [type, val])) && (!current || val !== curVal)) {
        fail(`${label} tidak ditemukan atau tidak aktif pada master data.`);
      }
    }
    const condition = s(data.condition_status) || s(current?.condition_status) || 'Baik';
    let statuses = (await this.prisma.dbAll("SELECT name FROM inventory_master_data WHERE catalog_type = 'status' AND is_active = 1")).map((r) => s(r.name));
    if (!statuses.length) statuses = ['Baik', 'Rusak Ringan', 'Rusak Berat', 'Dalam Perbaikan', 'Dipinjam', 'Dihapus'];
    if (!statuses.includes(condition) && (!current || condition !== s(current.condition_status))) fail('Status aset tidak valid.');
    const priceRaw = s(data.purchase_price ?? current?.purchase_price ?? '0').replace(',', '.') || '0';
    if (Number.isNaN(Number(priceRaw)) || Number(priceRaw) < 0 || Number(priceRaw) > 999_999_999_999) fail('Harga perolehan tidak valid.');

    return {
      asset_code: code, serial_no: serial || null, asset_type: cut(assetType, 40), asset_name: name,
      group_name: cut(group, 120), room_name: room, hostname: cut(data.hostname, 120),
      responsible: cut(data.responsible, 150), manufacturer: cut(manufacturer, 100),
      model: cut(model, 150), processor: cut(data.processor, 150),
      ram_gb: ramRaw ? Number(ramRaw) : null, storage_type: cut(data.storage_type, 40),
      storage_gb: stRaw ? Number(stRaw) : null, os_name: cut(data.os_name, 150), ip_address: ip,
      acquisition_date: acqDate, acquisition_year: yearStr ? Number(yearStr) : null,
      purchase_price: Number(priceRaw), procurement_source: cut(data.procurement_source, 150),
      funding_source: cut(data.funding_source, 150), vendor_name: cut(vendorName, 150),
      warranty_start_date: wStart, warranty_end_date: wEnd, condition_status: condition,
      accessories: s(data.accessories), next_maintenance_date: nextMaint,
    };
  }

  async saveAsset(token: unknown, raw: unknown): Promise<{ id: string; created: boolean }> {
    const a = await this.core.requireEditor(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    let id = s(data.id);
    const current = id ? await this.prisma.dbOne('SELECT * FROM inventory_assets WHERE id = ?', [id]) : null;
    if (id && !current) fail('Perangkat tidak ditemukan.');
    const values = await this.validateAssetValues(data, a, current);
    if (!values.asset_code) {
      let generated = '';
      do {
        generated = `AST-${nowCompactStamp().slice(0, 6)}-${randomBytes(3).toString('hex').toUpperCase()}`;
      } while (await this.prisma.dbOne('SELECT id FROM inventory_assets WHERE asset_code = ?', [generated]));
      values.asset_code = generated;
    }
    const dup = await this.prisma.dbOne(
      'SELECT id FROM inventory_assets WHERE (asset_code = ? OR (? IS NOT NULL AND serial_no = ?)) AND id <> ?',
      [values.asset_code, values.serial_no, values.serial_no, id],
    );
    if (dup) fail('Kode aset atau nomor seri sudah terdaftar.');
    const now = nowSql();
    values.updated_by = a.nama;
    values.updated_at = now;
    if (current) {
      const scheduled = await this.prisma.dbVal('SELECT MIN(next_due_date) FROM inventory_pm_schedules WHERE asset_id = ? AND is_active = 1', [id]);
      if (scheduled) values.next_maintenance_date = scheduled;
      await this.prisma.tx(async () => {
        await this.prisma.dbUpdate('inventory_assets', values, 'id = ?', [id]);
        await this.core.audit(a, 'update', 'asset', id, current, values);
        if (s(current.room_name) !== s(values.room_name) || s(current.group_name) !== s(values.group_name)) {
          await this.prisma.dbInsert('inventory_asset_history', {
            id: invId('HST'), asset_id: id, event_type: 'move', event_date: todayStr(),
            description: `Mutasi lokasi perangkat. Kelompok: ${s(current.group_name)} → ${s(values.group_name)}.`,
            room_from: s(current.room_name), room_to: s(values.room_name), cost: 0, created_by: a.nama, created_at: now,
          });
        }
      });
      return { id, created: false };
    }
    id = invId('INV');
    await this.prisma.tx(async () => {
      await this.prisma.dbInsert('inventory_assets', { ...values, id, status: 'active', archived_at: null, created_by: a.nama, created_at: now });
      await this.core.audit(a, 'create', 'asset', id, null, values);
    });
    return { id, created: true };
  }

  async importAssets(token: unknown, inputRows: unknown): Promise<{ imported: number; ids: string[] }> {
    await this.core.requireEditor(token);
    if (!Array.isArray(inputRows) || !inputRows.length) fail('Tidak ada baris aset untuk diimpor.');
    if (inputRows.length > 1000) fail('Impor dibatasi maksimal 1.000 baris per proses.');
    const ids: string[] = [];
    await this.prisma.tx(async () => {
      for (let i = 0; i < inputRows.length; i++) {
        try {
          const row = inputRows[i];
          if (!row || typeof row !== 'object') fail('Baris bukan objek data.');
          const res = await this.saveAsset(token, { ...(row as Record<string, unknown>), id: '' });
          ids.push(res.id);
        } catch (err) {
          fail(`Baris Excel ${i + 2}: ${(err as Error).message}`);
        }
      }
    });
    return { imported: ids.length, ids };
  }

  async saveAssetHistory(token: unknown, raw: unknown): Promise<{ id: string }> {
    const a = await this.core.requireRole(token, ['admin', 'technician']);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const asset = await this.prisma.dbOne("SELECT * FROM inventory_assets WHERE id = ? AND status = 'active'", [s(data.asset_id)]);
    if (!asset) fail('Perangkat aktif tidak ditemukan.');
    invRequireAssetScope(a, asset);
    const type = s(data.event_type);
    if (!['repair', 'move', 'upgrade', 'maintenance', 'note'].includes(type)) fail('Jenis riwayat perangkat tidak valid.');
    const desc = s(data.description);
    if (!desc) fail('Keterangan riwayat wajib diisi.');
    const cost = Number(s(data.cost ?? '0').replace(',', '.') || '0');
    if (Number.isNaN(cost) || cost < 0 || cost > 100_000_000_000) fail('Biaya riwayat tidak valid.');
    const eventDate = invDate(data.event_date || todayStr(), 'Tanggal riwayat') || todayStr();
    const id = invId('HST');
    await this.prisma.tx(async () => {
      let from = s(data.room_from);
      const to = s(data.room_to);
      let groupTo = s(data.group_to);
      if (type === 'move') {
        if (!to) fail('Ruangan tujuan wajib diisi untuk mutasi.');
        if (!invInScope(a, to)) fail('Teknisi tidak berwenang memindahkan aset ke luar unitnya.', 403);
        if (!from) from = s(asset.room_name);
        if (!groupTo) groupTo = s(asset.group_name);
      }
      await this.prisma.dbInsert('inventory_asset_history', {
        id, asset_id: s(asset.id), event_type: type, event_date: eventDate, description: desc,
        room_from: from, room_to: to, cost, created_by: a.nama, created_at: nowSql(),
      });
      if (type === 'move' && to) {
        await this.prisma.dbUpdate('inventory_assets', { room_name: to, group_name: groupTo, updated_by: a.nama, updated_at: nowSql() }, 'id = ?', [asset.id]);
      }
      await this.core.audit(a, 'create', 'asset_history', id, null, { asset_id: asset.id, event_type: type, description: desc, cost });
    });
    return { id };
  }

  async requestVerification(token: unknown, raw: unknown): Promise<{ id: string }> {
    const a = await this.core.requireRole(token, ['admin', 'technician']);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const asset = await this.prisma.dbOne("SELECT * FROM inventory_assets WHERE id = ? AND status = 'active'", [s(data.asset_id)]);
    if (!asset) fail('Perangkat aktif tidak ditemukan.');
    invRequireAssetScope(a, asset);
    const result = s(data.result);
    if (!['found', 'missing', 'damaged', 'relocated'].includes(result)) fail('Hasil verifikasi tidak valid.');
    const id = invId('VER');
    await this.prisma.tx(async () => {
      await this.prisma.dbInsert('inventory_asset_verifications', {
        id, asset_id: s(asset.id), result, notes: s(data.notes), verified_by: a.nama,
        verified_at: nowSql(), status: 'pending', confirmed_by: '', confirmed_at: null, decision_note: '',
      });
      await this.core.audit(a, 'request', 'verification', id, null, { asset_id: asset.id, result, notes: s(data.notes), status: 'pending' });
    });
    return { id };
  }

  async confirmVerification(token: unknown, rawId: unknown, rawDecision: unknown, rawNote: unknown = ''): Promise<{ id: string; status: string }> {
    const a = await this.core.requireRole(token, ['admin', 'head']);
    const v = await this.prisma.dbOne('SELECT v.*, a.room_name FROM inventory_asset_verifications v JOIN inventory_assets a ON a.id = v.asset_id WHERE v.id = ?', [s(rawId)]);
    if (!v || s(v.status) !== 'pending') fail('Verifikasi tidak ditemukan atau sudah ditangani.');
    invRequireAssetScope(a, v);
    if (a.inventoryRole === 'head' && s(v.verified_by) === a.nama) fail('Kepala Ruangan tidak dapat mengonfirmasi verifikasi yang dibuat sendiri.');
    const decision = s(rawDecision);
    if (!['confirmed', 'rejected'].includes(decision)) fail('Keputusan verifikasi tidak valid.');
    if (decision === 'rejected' && !s(rawNote)) fail('Catatan wajib diisi saat verifikasi ditolak.');
    await this.prisma.tx(async () => {
      await this.prisma.dbUpdate('inventory_asset_verifications', { status: decision, confirmed_by: a.nama, confirmed_at: nowSql(), decision_note: s(rawNote) }, 'id = ?', [v.id]);
      await this.core.audit(a, decision, 'verification', s(v.id), v, { status: decision, decision_note: s(rawNote) });
    });
    return { id: s(v.id), status: decision };
  }

  async requestArchive(token: unknown, entityType: string, rawEntityId: unknown, rawReason: unknown): Promise<{ id: string; status: string }> {
    const a = await this.core.requireRole(token, ['admin', 'technician', 'head']);
    const id = s(rawEntityId);
    const reason = s(rawReason);
    if (!['asset', 'room'].includes(entityType) || !id) fail('Data arsip tidak valid.');
    if (entityType === 'asset') fail('Gunakan tab Penghapusan Aset agar foto dan berita acara tercatat.');
    if (!reason) fail('Alasan pengarsipan wajib diisi.');
    const entity = await this.prisma.dbOne('SELECT r.* FROM inventory_records r LEFT JOIN inventory_room_archives ar ON ar.record_id = r.id WHERE r.id = ? AND ar.record_id IS NULL', [id]);
    if (!entity) fail('Data ruangan aktif tidak ditemukan.');
    if (!invInScope(a, s(entity.room_name))) fail('Akses ditolak untuk ruangan ini.', 403);
    if (await this.prisma.dbOne("SELECT id FROM inventory_archive_requests WHERE entity_type = ? AND entity_id = ? AND status = 'pending'", [entityType, id])) {
      fail('Permintaan arsip untuk data ini masih menunggu persetujuan.');
    }
    const reqId = invId('ARC');
    await this.prisma.tx(async () => {
      await this.prisma.dbInsert('inventory_archive_requests', {
        id: reqId, entity_type: entityType, entity_id: id, reason, requested_by: a.nama,
        requested_at: nowSql(), status: 'pending', reviewed_by: '', reviewed_at: null, decision_note: '',
      });
      await this.core.audit(a, 'archive_request', entityType, id, entity, { request_id: reqId, reason });
    });
    return { id: reqId, status: 'pending' };
  }

  async reviewArchive(token: unknown, rawId: unknown, rawDecision: unknown, rawNote: unknown = ''): Promise<{ id: string; status: string }> {
    const a = await this.core.requireRole(token, ['admin']);
    const req = await this.prisma.dbOne('SELECT * FROM inventory_archive_requests WHERE id = ?', [s(rawId)]);
    if (!req || s(req.status) !== 'pending') fail('Permintaan arsip tidak ditemukan atau sudah ditinjau.');
    const decision = s(rawDecision);
    if (!['approved', 'rejected'].includes(decision)) fail('Keputusan arsip tidak valid.');
    if (s(req.entity_type) === 'asset' && decision === 'approved') fail('Penghapusan aset harus diajukan melalui tab Penghapusan Aset beserta foto dan berita acara.');
    if (decision === 'rejected' && !s(rawNote)) fail('Catatan wajib diisi saat permintaan ditolak.');
    await this.prisma.tx(async () => {
      if (decision === 'approved') {
        const rec = await this.prisma.dbOne('SELECT * FROM inventory_records WHERE id = ?', [req.entity_id]);
        if (!rec) fail('Data ruangan tidak ditemukan.');
        if (toInt(await this.prisma.dbVal("SELECT COUNT(*) FROM inventory_assets WHERE group_name = ? AND room_name = ? AND status = 'active'", [rec.group_name, rec.room_name])) > 0) {
          fail('Arsipkan atau mutasikan aset per unit di ruangan ini sebelum mengarsipkan ringkasannya.');
        }
        const meta = await this.prisma.dbOne('SELECT * FROM inventory_room_meta WHERE record_id = ?', [rec.id]);
        await this.prisma.dbInsert('inventory_room_archives', {
          record_id: s(rec.id), snapshot_json: JSON.stringify({ ...rec, room_meta: meta }), archived_by: a.nama, archived_at: nowSql(),
        });
        await this.core.audit(a, 'archive', 'room', s(rec.id), rec, { archived_at: nowSql() });
      }
      await this.prisma.dbUpdate('inventory_archive_requests', { status: decision, reviewed_by: a.nama, reviewed_at: nowSql(), decision_note: s(rawNote) }, 'id = ?', [req.id]);
    });
    return { id: s(req.id), status: decision };
  }

  // ==================== GOVERNANCE, SOFTWARE, ROLES, AUDIT ====================
  async getGovernance(token: unknown): Promise<Record<string, any>> {
    const a = await this.core.actor(token);
    let arcSql = 'SELECT * FROM inventory_archive_requests';
    let prpSql = 'SELECT * FROM inventory_proposals';
    let verSql = 'SELECT v.*, a.asset_code, a.asset_name, a.room_name FROM inventory_asset_verifications v JOIN inventory_assets a ON a.id = v.asset_id';
    let arcP: unknown[] = [], prpP: unknown[] = [], verP: unknown[] = [];
    if (a.inventoryRole === 'head') {
      arcSql += " WHERE (entity_type = 'asset' AND entity_id IN (SELECT id FROM inventory_assets WHERE room_name = ?)) OR (entity_type = 'room' AND entity_id IN (SELECT id FROM inventory_records WHERE room_name = ?))";
      prpSql += ' WHERE room_name = ?'; verSql += ' WHERE a.room_name = ?';
      arcP = [a.inventoryScope, a.inventoryScope]; prpP = [a.inventoryScope]; verP = [a.inventoryScope];
    } else if (a.inventoryRole !== 'admin') {
      arcSql += ' WHERE requested_by = ?'; prpSql += ' WHERE proposed_by = ?'; verSql += ' WHERE v.verified_by = ?';
      arcP = [a.nama]; prpP = [a.nama]; verP = [a.nama];
    }
    const [archives, proposals, verifications] = await Promise.all([
      this.prisma.dbAll(`${arcSql} ORDER BY requested_at DESC LIMIT 300`, arcP),
      this.prisma.dbAll(`${prpSql} ORDER BY proposed_at DESC LIMIT 300`, prpP),
      this.prisma.dbAll(`${verSql} ORDER BY v.verified_at DESC LIMIT 300`, verP),
    ]);
    return { archives, proposals, verifications };
  }

  async saveProposal(token: unknown, raw: unknown): Promise<{ id: string; status: string }> {
    const a = await this.core.requireRole(token, ['admin', 'technician', 'head']);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const type = s(data.proposal_type);
    if (!['pc', 'network', 'upgrade', 'software', 'other'].includes(type)) fail('Jenis usulan tidak valid.');
    const desc = s(data.description);
    if (!desc) fail('Rincian usulan wajib diisi.');
    const room = s(data.room_name);
    if (a.inventoryRole === 'head' && room !== a.inventoryScope) fail('Kepala Ruangan hanya dapat mengusulkan untuk unitnya.', 403);
    const qty = invUint(data.quantity ?? 1, 'Jumlah usulan');
    if (qty < 1) fail('Jumlah usulan minimal 1.');
    const cost = Number(s(data.estimated_cost ?? '0').replace(',', '.') || '0');
    if (Number.isNaN(cost) || cost < 0 || cost > 100_000_000_000) fail('Estimasi biaya tidak valid.');
    const id = invId('PRP');
    const after = {
      id, proposal_type: type, group_name: cut(data.group_name, 120), room_name: cut(room, 150),
      description: desc, quantity: qty, estimated_cost: cost, status: 'pending',
      proposed_by: a.nama, proposed_at: nowSql(), reviewed_by: '', reviewed_at: null, decision_note: '',
    };
    await this.prisma.dbInsert('inventory_proposals', after);
    await this.core.audit(a, 'proposal', 'proposal', id, null, after);
    return { id, status: 'pending' };
  }

  async reviewProposal(token: unknown, rawId: unknown, rawDecision: unknown, rawNote: unknown = ''): Promise<{ id: string; status: string }> {
    const a = await this.core.requireRole(token, ['admin']);
    const p = await this.prisma.dbOne('SELECT * FROM inventory_proposals WHERE id = ?', [s(rawId)]);
    if (!p || s(p.status) !== 'pending') fail('Usulan tidak ditemukan atau sudah ditinjau.');
    const decision = s(rawDecision);
    if (!['approved', 'rejected'].includes(decision)) fail('Keputusan usulan tidak valid.');
    if (decision === 'rejected' && !s(rawNote)) fail('Catatan wajib diisi saat usulan ditolak.');
    await this.prisma.dbUpdate('inventory_proposals', { status: decision, reviewed_by: a.nama, reviewed_at: nowSql(), decision_note: s(rawNote) }, 'id = ?', [p.id]);
    await this.core.audit(a, decision, 'proposal', s(p.id), p, { status: decision, decision_note: s(rawNote) });
    return { id: s(p.id), status: decision };
  }

  async getSoftware(token: unknown): Promise<DbRow[]> {
    const a = await this.core.actor(token);
    let rows = await this.prisma.dbAll('SELECT * FROM inventory_software ORDER BY status, product_name');
    if (a.inventoryRole === 'head') {
      rows = rows.filter((r) => s(r.room_name) === a.inventoryScope).map((r) => ({ ...r, license_reference: '' }));
    }
    return rows;
  }

  async saveSoftware(token: unknown, raw: unknown): Promise<{ id: string }> {
    const a = await this.core.requireEditor(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    let id = s(data.id);
    const name = s(data.product_name);
    if (!name || name.length > 180) fail('Nama software wajib diisi (maksimal 180 karakter).');
    const count = invUint(data.license_count ?? 1, 'Jumlah lisensi');
    const used = invUint(data.used_count ?? 0, 'Lisensi terpakai');
    if (count < 1 || used > count) fail('Jumlah lisensi tidak valid.');
    const current = id ? await this.prisma.dbOne('SELECT * FROM inventory_software WHERE id = ?', [id]) : null;
    if (id && !current) fail('Data software tidak ditemukan.');
    const now = nowSql();
    const row = {
      product_name: name, vendor: cut(data.vendor, 150), version: cut(data.version, 100),
      license_type: cut(data.license_type, 80), license_count: count, used_count: used,
      license_reference: cut(data.license_reference, 150), group_name: cut(data.group_name, 120),
      room_name: cut(data.room_name, 150), expires_on: invDate(data.expires_on, 'Masa berlaku lisensi'),
      notes: s(data.notes), status: s(data.status || 'active') === 'inactive' ? 'inactive' : 'active',
      updated_by: a.nama, updated_at: now,
    };
    if (current) {
      await this.prisma.dbUpdate('inventory_software', row, 'id = ?', [id]);
    } else {
      id = invId('SFT');
      await this.prisma.dbInsert('inventory_software', { ...row, id, created_by: a.nama, created_at: now });
    }
    await this.core.audit(a, current ? 'update' : 'create', 'software', id, current, row);
    return { id };
  }

  async getRoles(token: unknown): Promise<Record<string, any>> {
    await this.core.requireRole(token, ['admin']);
    const [users, rooms] = await Promise.all([
      this.prisma.dbAll(
        `SELECT u.id, u.username, u.nama, u.role, u.unit, u.status,
                COALESCE(a.inventory_role, IF(LOWER(u.role) = 'admin', 'admin', 'viewer')) AS inventory_role,
                COALESCE(a.unit_scope, '') AS unit_scope
         FROM users u LEFT JOIN inventory_role_assignments a ON a.user_id = u.id
         WHERE u.status = 'Aktif' ORDER BY u.nama`,
      ),
      this.prisma.dbAll(
        "SELECT DISTINCT r.room_name FROM inventory_records r LEFT JOIN inventory_room_archives ar ON ar.record_id = r.id WHERE r.room_name <> '' AND ar.record_id IS NULL ORDER BY r.room_name",
      ),
    ]);
    return { users, rooms };
  }

  async saveRoleAssignment(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const admin = await this.core.requireRole(token, ['admin']);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const userId = s(data.user_id);
    const role = s(data.inventory_role);
    let scope = s(data.unit_scope);
    const target = await this.prisma.dbOne('SELECT id, username, nama, role, status FROM users WHERE id = ?', [userId]);
    if (!target || s(target.status) !== 'Aktif') fail('Pilih akun pengguna yang aktif.');
    if (s(target.role).toLowerCase() === 'admin') {
      await this.prisma.dbExec('DELETE FROM inventory_role_assignments WHERE user_id = ?', [userId]);
      await this.core.audit(admin, 'role_reset', 'user', userId, null, { inventory_role: 'admin' });
      return { user_id: userId, inventory_role: 'admin' };
    }
    const saveAcl = async (perms: string[]) => {
      await this.prisma.dbExec(
        'INSERT INTO user_acl (user_id, permissions_json, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE permissions_json = VALUES(permissions_json), updated_at = VALUES(updated_at)',
        [userId, JSON.stringify(perms), nowSql()],
      );
    };
    if (role === 'none') {
      const before = await this.prisma.dbOne('SELECT * FROM inventory_role_assignments WHERE user_id = ?', [userId]);
      await this.prisma.dbExec('DELETE FROM inventory_role_assignments WHERE user_id = ?', [userId]);
      const perms = (await this.auth.aclPermissionsForUser(userId, s(target.role))).filter((p) => !['inventory_reporter.view', 'inventory_reporter.create'].includes(p));
      await saveAcl(perms);
      await this.core.audit(admin, 'role_reset', 'user', userId, before, null);
      return { user_id: userId, inventory_role: 'viewer' };
    }
    if (!['technician', 'head', 'reporter'].includes(role)) fail('Peran inventaris tidak valid.');
    if (role === 'head') {
      if (!scope || !(await this.prisma.dbOne('SELECT id FROM inventory_records WHERE room_name = ? LIMIT 1', [scope]))) {
        fail('Kepala Ruangan harus ditetapkan pada nama ruangan yang tercatat.');
      }
    } else {
      scope = '';
    }
    const before = await this.prisma.dbOne('SELECT * FROM inventory_role_assignments WHERE user_id = ?', [userId]);
    const after = { user_id: userId, inventory_role: role, unit_scope: scope, created_by: admin.nama, updated_at: nowSql() };
    if (before) await this.prisma.dbUpdate('inventory_role_assignments', after, 'user_id = ?', [userId]);
    else await this.prisma.dbInsert('inventory_role_assignments', after);
    let perms = await this.auth.aclPermissionsForUser(userId, s(target.role));
    if (role === 'reporter') {
      perms = Array.from(new Set([...perms.filter((p) => p !== 'inventory.view'), 'inventory_reporter.view', 'inventory_reporter.create']));
      await saveAcl(perms);
    } else if (before && s(before.inventory_role) === 'reporter') {
      perms = perms.filter((p) => !['inventory_reporter.view', 'inventory_reporter.create'].includes(p));
      await saveAcl(perms);
    }
    await this.core.audit(admin, 'role_update', 'user', userId, before, after);
    return { user_id: userId, inventory_role: role, unit_scope: scope };
  }

  async getAudit(token: unknown): Promise<DbRow[]> {
    await this.core.requireRole(token, ['admin']);
    return this.prisma.dbAll('SELECT * FROM inventory_audit_log ORDER BY created_at DESC, id DESC LIMIT 500');
  }

  // ==================== BACKUP (MANUAL + CRON) ====================
  async createBackupSnapshot(actorName: string): Promise<{ data: Record<string, any>; record_count: number }> {
    const tables: Record<string, DbRow[]> = {};
    let recordCount = 0;
    for (const t of BACKUP_TABLES) {
      try {
        const rows = await this.prisma.dbAll(`SELECT * FROM \`${t}\``);
        tables[t] = rows;
        recordCount += rows.length;
      } catch {
        tables[t] = [];
      }
    }
    return {
      data: { created_at: nowSql(), created_by: actorName, tables },
      record_count: recordCount,
    };
  }

  async manualBackup(token: unknown): Promise<Record<string, any>> {
    const a = await this.core.requireRole(token, ['admin']);
    const snapshot = await this.createBackupSnapshot(a.nama);
    const id = invId('BKP');
    await this.prisma.dbInsert('inventory_backup_runs', {
      id, created_by: a.nama, created_at: nowSql(), record_count: snapshot.record_count,
    });
    await this.core.audit(a, 'backup', 'backup', id, null, { record_count: snapshot.record_count });
    return {
      filename: `inventory-backup-${todayStr()}.json`,
      record_count: snapshot.record_count,
      data: snapshot.data,
    };
  }

  async runAutoBackupToDisk(actorName = 'Cron Otomatis'): Promise<{ path: string; record_count: number }> {
    const dir = path.resolve((process.env.INVENTORY_BACKUP_DIR || 'D:/Xampp/inventory_backups').trim());
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const snapshot = await this.createBackupSnapshot(actorName);
    const filename = `inventory-backup-${todayStr()}-${nowCompactStamp().slice(6)}.json`;
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, JSON.stringify(snapshot.data, null, 2), 'utf8');
    const id = invId('BKP');
    await this.prisma.dbInsert('inventory_backup_runs', {
      id, created_by: actorName, created_at: nowSql(), record_count: snapshot.record_count,
    });
    return { path: filePath, record_count: snapshot.record_count };
  }

  /** Preview generating individual PC records in inventory_assets from Ringkasan Tahunan (inventory_records) */
  async previewSyncYearToAssets(
    token: unknown,
    rawYear: unknown,
    rawRecordId: unknown = '',
  ): Promise<Record<string, any>> {
    await this.core.requireRole(token, ['admin', 'technician']);
    const year = invYear(rawYear);
    const recordId = s(rawRecordId);

    const records = recordId
      ? await this.prisma.dbAll(
          'SELECT * FROM inventory_records WHERE id = ? AND year = ?',
          [recordId, year],
        )
      : await this.prisma.dbAll(
          'SELECT * FROM inventory_records WHERE year = ? ORDER BY group_name ASC, room_name ASC',
          [year],
        );

    const existingRows = await this.prisma.dbAll(
      "SELECT LOWER(TRIM(room_name)) AS rkey, COUNT(*) AS cnt FROM inventory_assets WHERE status = 'active' AND UPPER(asset_type) = 'PC' GROUP BY LOWER(TRIM(room_name))",
    );
    const existingByRoom = new Map<string, number>();
    for (const r of existingRows) {
      existingByRoom.set(s(r.rkey), toInt(r.cnt));
    }

    const items: Array<Record<string, any>> = [];
    let totalRecap = 0;
    let totalExisting = 0;
    let totalToCreate = 0;

    for (const rec of records) {
      const pcTotal = toInt(rec.pc_total);
      const roomName = s(rec.room_name);
      const key = roomName.toLowerCase().trim();
      const existing = existingByRoom.get(key) || 0;
      const toCreate = Math.max(0, pcTotal - existing);

      totalRecap += pcTotal;
      totalExisting += Math.min(pcTotal, existing);
      totalToCreate += toCreate;

      if (pcTotal > 0 || toCreate > 0) {
        items.push({
          record_id: s(rec.id),
          group_name: s(rec.group_name),
          room_name: roomName,
          pc_total: pcTotal,
          pc_current_year: toInt(rec.pc_current_year),
          pc_previous_year: toInt(rec.pc_previous_year),
          pc_older: toInt(rec.pc_older),
          ram_below_8: toInt(rec.ram_below_8),
          existing_pc: existing,
          to_create: toCreate,
          notes: s(rec.notes),
          hardware_notes: s(rec.hardware_notes),
        });
      }
    }

    return {
      year,
      recordId,
      roomCount: items.length,
      roomsNeedSync: items.filter((i) => i.to_create > 0).length,
      totalRecap,
      totalExisting,
      totalToCreate,
      items,
    };
  }

  /** Idempotently generate missing PC assets from Ringkasan Tahunan into inventory_assets */
  async syncYearToAssets(
    token: unknown,
    rawYear: unknown,
    rawRecordId: unknown = '',
  ): Promise<Record<string, any>> {
    const a = await this.core.requireRole(token, ['admin', 'technician']);
    const preview = await this.previewSyncYearToAssets(token, rawYear, rawRecordId);
    const year = preview.year as number;

    if (preview.totalToCreate === 0) {
      return { ok: true, year, created: 0, skippedRooms: preview.roomCount, sampleCodes: [] };
    }

    // Find highest sequence for AST-PC-{year}-NNN
    const prefix = `AST-PC-${year}-`;
    const codeRows = await this.prisma.dbAll(
      'SELECT asset_code FROM inventory_assets WHERE asset_code LIKE ?',
      [`${prefix}%`],
    );
    let seq = 0;
    const usedCodes = new Set<string>();
    for (const r of codeRows) {
      const code = s(r.asset_code);
      usedCodes.add(code);
      const m = new RegExp(`^AST-PC-${year}-(\\d+)$`).exec(code);
      if (m && Number(m[1]) > seq) seq = Number(m[1]);
    }

    const nextCode = (): string => {
      let candidate = '';
      do {
        seq++;
        candidate = `${prefix}${String(seq).padStart(3, '0')}`;
      } while (usedCodes.has(candidate));
      usedCodes.add(candidate);
      return candidate;
    };

    const now = nowSql();
    const today = todayStr();
    const sampleCodes: string[] = [];
    let created = 0;

    await this.prisma.tx(async () => {
      for (const it of preview.items) {
        const need = toInt(it.to_create);
        if (need <= 0) continue;

        // Build ordered pool of estimated acquisition years (newest first, skip already-existing count)
        const pool: Array<{ acqYear: number | null; label: string }> = [];
        for (let i = 0; i < it.pc_current_year; i++) {
          pool.push({ acqYear: year, label: `PC baru thn ${year}` });
        }
        for (let i = 0; i < it.pc_previous_year; i++) {
          pool.push({ acqYear: year - 1, label: `PC thn ${year - 1}` });
        }
        for (let i = 0; i < it.pc_older; i++) {
          pool.push({ acqYear: Math.max(2000, year - 5), label: `PC lama (estimasi ≤ ${year - 5})` });
        }
        while (pool.length < it.pc_total) {
          pool.push({ acqYear: null, label: 'Tahun perolehan belum dirinci' });
        }

        const startIdx = Math.min(it.existing_pc, pool.length);
        for (let i = 0; i < need; i++) {
          const slot = pool[startIdx + i] || { acqYear: null, label: 'Draf dari Ringkasan Tahunan' };
          const unitNum = it.existing_pc + i + 1;
          const id = `INV-${randomBytes(6).toString('hex').toUpperCase()}`;
          const assetCode = nextCode();
          const assetName = cut(`PC ${it.room_name} #${unitNum}`, 150);
          const ramFlag = i < it.ram_below_8 ? 'Catatan: RAM < 8 GB (perlu cek upgrade).' : '';
          const noteParts = [
            `Otomatis dari Ringkasan Tahunan ${year} (${slot.label}).`,
            ramFlag,
            it.hardware_notes ? `Hardware: ${cut(it.hardware_notes, 200)}` : '',
            it.notes ? `Catatan ruang: ${cut(it.notes, 200)}` : '',
            'Lengkapi merek, nomor seri, hostname, & IP saat verifikasi fisik.',
          ].filter(Boolean);

          await this.prisma.dbInsert('inventory_assets', {
            id,
            asset_code: assetCode,
            serial_no: null,
            asset_type: 'PC',
            asset_name: assetName,
            group_name: cut(it.group_name, 120),
            room_name: cut(it.room_name, 150),
            hostname: '',
            responsible: '',
            manufacturer: '',
            model: '',
            processor: '',
            ram_gb: null,
            storage_type: '',
            storage_gb: null,
            os_name: '',
            ip_address: '',
            acquisition_date: null,
            acquisition_year: slot.acqYear,
            purchase_price: 0,
            procurement_source: `Rekap Tahunan ${year}`,
            funding_source: '',
            vendor_name: '',
            warranty_start_date: null,
            warranty_end_date: null,
            condition_status: 'Baik',
            accessories: '',
            next_maintenance_date: null,
            status: 'active',
            archived_at: null,
            created_by: a.nama,
            updated_by: a.nama,
            created_at: now,
            updated_at: now,
          });

          await this.prisma.dbInsert('inventory_asset_history', {
            id: invId('HST'),
            asset_id: id,
            event_type: 'note',
            event_date: today,
            description: cut(noteParts.join(' '), 900),
            room_from: '',
            room_to: '',
            cost: 0,
            created_by: a.nama,
            created_at: now,
          });

          if (sampleCodes.length < 10) sampleCodes.push(assetCode);
          created++;
        }
      }

      await this.core.audit(a, 'sync_year_to_assets', 'inventory_year', String(year), null, {
        year,
        record_id: preview.recordId || 'ALL',
        created,
        rooms_affected: preview.roomsNeedSync,
      });
    });

    return {
      ok: true,
      year,
      created,
      roomsAffected: preview.roomsNeedSync,
      sampleCodes,
    };
  }

  @Cron(CronExpression.EVERY_DAY_AT_1AM, { timeZone: 'Asia/Makassar' })
  async scheduledDailyBackup(): Promise<void> {
    try {
      const res = await this.runAutoBackupToDisk('Cron Otomatis');
      this.logger.log(`Automatic daily inventory backup saved: ${res.path} (${res.record_count} rows)`);
    } catch (err) {
      this.logger.error(`Automatic daily inventory backup failed: ${(err as Error).message}`);
    }
  }
}
