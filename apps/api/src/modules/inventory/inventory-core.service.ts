import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService, type DbRow } from '../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { TicketsService } from '../tickets/tickets.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { TelegramService } from '../../security/telegram.service';
import { fail } from '../../common/app-error';
import { cut, nowSql, s, todayStr, toInt, toNum, nowCompactStamp } from '../../common/helpers';
import {
  INVENTORY_MASTER_TYPES,
  type InventoryActor,
  invDate,
  invId,
  invInScope,
  invMilliToQty,
  invMoney,
  invRequireAssetScope,
  invStockMilli,
  invStockQty,
  invUint,
} from './inventory.helpers';

@Injectable()
export class InventoryCoreService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly realtime: RealtimeGateway,
    @Inject(forwardRef(() => TicketsService))
    private readonly tickets: TicketsService,
    private readonly telegram: TelegramService,
  ) {}

  async actor(token: unknown): Promise<InventoryActor> {
    const user = await this.auth.getSessionUser(token);
    let role: InventoryActor['inventoryRole'] =
      user.role.toLowerCase() === 'admin' ? 'admin' : 'viewer';
    let scope = '';
    const assignment = await this.prisma.dbOne(
      'SELECT inventory_role, unit_scope FROM inventory_role_assignments WHERE user_id = ?',
      [user.id],
    );
    if (assignment && role !== 'admin') {
      const r = s(assignment.inventory_role);
      if (['technician', 'head', 'reporter', 'viewer'].includes(r)) {
        role = r as InventoryActor['inventoryRole'];
      }
      scope = s(assignment.unit_scope);
    }
    return { ...user, inventoryRole: role, inventoryScope: scope };
  }

  async requireRole(
    token: unknown,
    roles: Array<InventoryActor['inventoryRole']>,
  ): Promise<InventoryActor> {
    const u = await this.actor(token);
    if (!roles.includes(u.inventoryRole)) {
      fail('Akses ditolak untuk peran inventaris Anda.', 403);
    }
    return u;
  }

  async requireEditor(token: unknown): Promise<InventoryActor> {
    return this.requireRole(token, ['admin', 'technician']);
  }

  async audit(
    actor: InventoryActor,
    action: string,
    entityType: string,
    entityId: string,
    before: unknown = null,
    after: unknown = null,
  ): Promise<void> {
    await this.prisma.dbInsert('inventory_audit_log', {
      actor_id: actor.id,
      actor_name: actor.nama,
      action,
      entity_type: entityType,
      entity_id: entityId,
      before_json: before === null ? null : JSON.stringify(before),
      after_json: after === null ? null : JSON.stringify(after),
      created_at: nowSql(),
    });
  }

  private async masterInUse(item: DbRow): Promise<boolean> {
    const columns: Record<string, string> = {
      category: 'asset_type',
      brand: 'manufacturer',
      model: 'model',
      vendor: 'vendor_name',
      status: 'condition_status',
    };
    const type = s(item.catalog_type);
    const column =
      type === 'location'
        ? s(item.subtype) === 'ruangan'
          ? 'room_name'
          : 'group_name'
        : columns[type] || '';
    if (!column) return false;
    return Boolean(
      await this.prisma.dbOne(
        `SELECT id FROM inventory_assets WHERE status = 'active' AND \`${column}\` = ? LIMIT 1`,
        [s(item.name)],
      ),
    );
  }

  async getMasterData(token: unknown, includeInactive = false): Promise<Record<string, any>> {
    const a = await this.actor(token);
    if (includeInactive && a.inventoryRole !== 'admin') {
      fail('Hanya Admin SIMRS yang dapat mengelola master data.', 403);
    }
    const rows = await this.prisma.dbAll(
      `SELECT * FROM inventory_master_data${includeInactive ? '' : ' WHERE is_active = 1'} ORDER BY catalog_type, subtype, name`,
    );
    const catalogs: Record<string, DbRow[]> = {
      location: [], category: [], brand: [], model: [], vendor: [], status: [],
    };
    for (const row of rows) {
      const key = s(row.catalog_type);
      if (catalogs[key]) catalogs[key].push(row);
    }
    const users = await this.prisma.dbAll(
      "SELECT id, username, nama, role FROM users WHERE status = 'Aktif' ORDER BY nama",
    );
    return { catalogs, users };
  }

  async saveMasterData(token: unknown, raw: unknown): Promise<{ id: string }> {
    const a = await this.requireRole(token, ['admin']);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const type = s(data.catalog_type);
    const typeDef = INVENTORY_MASTER_TYPES[type];
    if (!typeDef) fail('Jenis master data tidak valid.');
    const name = cut(String(data.name ?? '').trim(), 150);
    if (!name) fail('Nama master data wajib diisi.');
    const nameLimits: Record<string, number> = { category: 40, brand: 100, status: 30 };
    if (nameLimits[type] && name.length > nameLimits[type]) {
      fail(`${typeDef[0]} maksimal ${nameLimits[type]} karakter.`);
    }

    const id = s(data.id);
    const current = id
      ? await this.prisma.dbOne('SELECT * FROM inventory_master_data WHERE id = ?', [id])
      : null;
    if (id && (!current || s(current.catalog_type) !== type)) {
      fail('Master data tidak ditemukan.');
    }

    let parentId: string | null = s(data.parent_id) || null;
    if (type === 'location' && parentId !== null) {
      const parent = await this.prisma.dbOne(
        "SELECT id FROM inventory_master_data WHERE id = ? AND catalog_type = 'location' AND is_active = 1",
        [parentId],
      );
      if (!parent) fail('Lokasi induk tidak ditemukan atau tidak aktif.');
      let ancestor: string | null = parentId;
      while (ancestor !== null) {
        if (ancestor === id) fail('Lokasi tidak dapat menjadi induk bagi dirinya sendiri.');
        const r = await this.prisma.dbOne(
          'SELECT parent_id FROM inventory_master_data WHERE id = ?',
          [ancestor],
        );
        ancestor = r && r.parent_id !== null ? s(r.parent_id) : null;
      }
    } else if (type === 'model' && parentId !== null) {
      const brand = await this.prisma.dbOne(
        "SELECT id FROM inventory_master_data WHERE id = ? AND catalog_type = 'brand' AND is_active = 1",
        [parentId],
      );
      if (!brand) fail('Merek untuk model tidak ditemukan atau tidak aktif.');
    } else {
      parentId = null;
    }

    const subtype = s(data.subtype);
    if (type === 'location' && !typeDef[1].includes(subtype)) fail('Jenis lokasi tidak valid.');
    if (type === 'category' && !typeDef[1].includes(subtype)) fail('Kelompok kategori aset tidak valid.');
    if (type === 'location' && ['unit', 'instalasi', 'depo', 'gedung'].includes(subtype) && name.length > 120) {
      fail('Nama unit / instalasi maksimal 120 karakter.');
    }
    const email = s(data.email);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Alamat surel vendor tidak valid.');

    const dup = await this.prisma.dbOne(
      'SELECT id FROM inventory_master_data WHERE catalog_type = ? AND parent_id <=> ? AND LOWER(name) = LOWER(?) AND id <> ?',
      [type, parentId, name, id],
    );
    if (dup) fail('Nama tersebut sudah ada pada master data.');

    const values: Record<string, unknown> = {
      catalog_type: type,
      parent_id: parentId,
      subtype,
      name,
      detail: cut(data.detail, 255),
      phone: cut(data.phone, 60),
      email,
      address: cut(data.address, 255),
      is_active: data.is_active === false || data.is_active === 0 || data.is_active === '0' ? 0 : 1,
      updated_at: nowSql(),
    };

    if (current && (await this.masterInUse(current)) && (values.is_active === 0 || values.name !== s(current.name))) {
      fail('Master data masih digunakan oleh aset aktif dan tidak dapat dinonaktifkan atau diganti namanya.');
    }
    if (
      type === 'location' &&
      values.is_active === 0 &&
      id &&
      (await this.prisma.dbOne('SELECT id FROM inventory_master_data WHERE parent_id = ? AND is_active = 1 LIMIT 1', [id]))
    ) {
      fail('Nonaktifkan lokasi turunan terlebih dahulu.');
    }

    const newId = id || invId('MST');
    await this.prisma.tx(async () => {
      if (current) {
        await this.prisma.dbUpdate('inventory_master_data', values, 'id = ?', [newId]);
        await this.audit(a, 'update', `master_${type}`, newId, current, values);
      } else {
        await this.prisma.dbInsert('inventory_master_data', {
          ...values,
          id: newId,
          created_by: a.nama,
          created_at: values.updated_at,
        });
        await this.audit(a, 'create', `master_${type}`, newId, null, values);
      }
    });
    return { id: newId };
  }

  async deleteMasterData(token: unknown, rawId: unknown): Promise<{ id: string }> {
    const a = await this.requireRole(token, ['admin']);
    const id = s(rawId);
    const current = await this.prisma.dbOne(
      'SELECT * FROM inventory_master_data WHERE id = ? AND is_active = 1',
      [id],
    );
    if (!current) fail('Master data tidak ditemukan atau sudah nonaktif.');
    if (await this.prisma.dbOne('SELECT id FROM inventory_master_data WHERE parent_id = ? AND is_active = 1 LIMIT 1', [id])) {
      fail('Master data masih memiliki data turunan yang aktif.');
    }
    if (await this.masterInUse(current)) fail('Master data masih digunakan oleh aset aktif.');
    const values = { is_active: 0, updated_at: nowSql() };
    await this.prisma.tx(async () => {
      await this.prisma.dbUpdate('inventory_master_data', values, 'id = ?', [id]);
      await this.audit(a, 'deactivate', `master_${s(current.catalog_type)}`, id, current, values);
    });
    return { id };
  }

  // ==================== BARANG & STOK ====================
  async getStockData(token: unknown): Promise<Record<string, any>> {
    await this.requireRole(token, ['admin', 'technician']);
    const [items, vendors, locations, lowCount] = await Promise.all([
      this.prisma.dbAll('SELECT * FROM inventory_stock_items ORDER BY is_active DESC, name'),
      this.prisma.dbAll("SELECT name FROM inventory_master_data WHERE catalog_type = 'vendor' AND is_active = 1 ORDER BY name"),
      this.prisma.dbAll("SELECT id, name, subtype FROM inventory_master_data WHERE catalog_type = 'location' AND is_active = 1 ORDER BY name"),
      this.prisma.dbVal('SELECT COUNT(*) FROM inventory_stock_items WHERE is_active = 1 AND minimum_stock > 0 AND current_stock <= minimum_stock'),
    ]);
    return { items, vendors, locations, low_stock_count: toInt(lowCount) };
  }

  async saveStockItem(token: unknown, raw: unknown): Promise<{ id: string }> {
    const a = await this.requireEditor(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const id = s(data.id);
    const current = id
      ? await this.prisma.dbOne('SELECT * FROM inventory_stock_items WHERE id = ?', [id])
      : null;
    if (id && !current) fail('Data barang tidak ditemukan.');

    let code = s(data.item_code || current?.item_code);
    if (!code) {
      do {
        code = `BRG-${nowCompactStamp().slice(0, 6)}-${randomBytes(3).toString('hex').toUpperCase()}`;
      } while (await this.prisma.dbOne('SELECT id FROM inventory_stock_items WHERE item_code = ?', [code]));
    }
    if (code.length > 40) fail('Kode barang maksimal 40 karakter.');
    const name = cut(String(data.name ?? '').trim(), 150);
    if (!name) fail('Nama barang wajib diisi.');
    const category = cut(String(data.category ?? '').trim(), 80);
    if (!category) fail('Kategori barang wajib diisi.');
    const unit = cut(String(data.unit ?? '').trim(), 30);
    if (!unit) fail('Satuan barang wajib diisi.');
    const minimum = invStockQty(data.minimum_stock ?? '0', 'Batas stok minimum', true);
    const active =
      !('is_active' in data) || Boolean(data.is_active && data.is_active !== '0') ? 1 : 0;
    const dup = await this.prisma.dbOne(
      'SELECT id FROM inventory_stock_items WHERE item_code = ? AND id <> ?',
      [code, id],
    );
    if (dup) fail('Kode barang sudah digunakan.');

    const values: Record<string, unknown> = {
      item_code: code, name, category, unit, minimum_stock: minimum,
      notes: s(data.notes), is_active: active, updated_by: a.nama, updated_at: nowSql(),
    };
    const newId = id || invId('STK');
    await this.prisma.tx(async () => {
      if (current) {
        const locked = await this.prisma.dbOne('SELECT * FROM inventory_stock_items WHERE id = ? FOR UPDATE', [newId]);
        if (!locked) fail('Data barang tidak ditemukan.');
        if (!active && invStockMilli(locked.current_stock) > 0) {
          fail('Barang dengan stok tersedia tidak dapat dinonaktifkan.');
        }
        await this.prisma.dbUpdate('inventory_stock_items', values, 'id = ?', [newId]);
        await this.audit(a, 'update', 'stock_item', newId, locked, values);
      } else {
        await this.prisma.dbInsert('inventory_stock_items', {
          ...values, id: newId, current_stock: '0.000', created_by: a.nama, created_at: values.updated_at,
        });
        await this.audit(a, 'create', 'stock_item', newId, null, values);
      }
    });
    return { id: newId };
  }

  async stockMove(token: unknown, raw: unknown, movementType: 'receipt' | 'issue'): Promise<Record<string, any>> {
    const a = await this.requireEditor(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const itemId = s(data.item_id);
    const movementDate = invDate(data.movement_date, 'Tanggal transaksi');
    if (!movementDate) fail('Tanggal transaksi wajib diisi.');
    const quantity = invStockQty(data.quantity, 'Jumlah', false);
    const quantityMilli = invStockMilli(quantity);
    const unitPrice = movementType === 'receipt' ? invMoney(data.unit_price ?? '0', 'Harga satuan') : '0.00';
    const reference = cut(String(data.reference_no ?? '').trim(), 100);
    const vendor = cut(String(data.vendor_name ?? '').trim(), 150);
    const condition = s(data.condition_status);
    const room = cut(String(data.room_name ?? '').trim(), 150);
    const purpose = s(data.purpose);

    if (movementType === 'receipt') {
      if (!reference) fail('Nomor BAST wajib diisi untuk penerimaan barang.');
      if (!vendor) fail('Vendor / pemasok wajib diisi untuk penerimaan barang.');
      if (!(await this.prisma.dbOne("SELECT id FROM inventory_master_data WHERE catalog_type = 'vendor' AND is_active = 1 AND LOWER(name) = LOWER(?)", [vendor]))) {
        fail('Pilih vendor aktif dari Master Perangkat.');
      }
      if (!['Baik', 'Rusak Ringan', 'Rusak Berat'].includes(condition)) fail('Kondisi barang masuk tidak valid.');
    } else {
      if (!room) fail('Unit / ruangan tujuan wajib diisi.');
      if (!(await this.prisma.dbOne("SELECT id FROM inventory_master_data WHERE catalog_type = 'location' AND is_active = 1 AND name = ?", [room]))) {
        fail('Pilih unit / ruangan aktif dari master lokasi.');
      }
      if (!purpose) fail('Keperluan atau pekerjaan wajib diisi.');
    }

    return this.prisma.tx(async () => {
      const item = await this.prisma.dbOne('SELECT * FROM inventory_stock_items WHERE id = ? AND is_active = 1 FOR UPDATE', [itemId]);
      if (!item) fail('Barang tidak ditemukan atau sudah dinonaktifkan.');
      const currentMilli = invStockMilli(item.current_stock);
      if (movementType === 'issue' && quantityMilli > currentMilli) {
        fail(`Stok tidak mencukupi. Stok tersedia: ${s(item.current_stock)} ${s(item.unit)}.`);
      }
      const usableReceipt = movementType === 'receipt' && condition === 'Baik';
      const newMilli =
        movementType === 'issue'
          ? currentMilli - quantityMilli
          : usableReceipt
            ? currentMilli + quantityMilli
            : currentMilli;
      if (newMilli > 99_999_999_999_999) fail('Jumlah stok melebihi kapasitas penyimpanan.');
      const newBalance = invMilliToQty(newMilli);
      const now = nowSql();
      const id = invId('MOV');
      const movement = {
        id, item_id: s(item.id), movement_type: movementType, item_code: s(item.item_code),
        item_name: s(item.name), category: s(item.category), unit: s(item.unit),
        movement_date: movementDate, quantity, stock_balance_after: newBalance,
        unit_price: unitPrice, reference_no: reference, vendor_name: vendor,
        condition_status: condition, room_name: room, purpose, notes: s(data.notes),
        created_by: a.nama, created_at: now,
      };
      await this.prisma.dbUpdate('inventory_stock_items', { current_stock: newBalance, updated_by: a.nama, updated_at: now }, 'id = ?', [item.id]);
      await this.prisma.dbInsert('inventory_stock_movements', movement);
      await this.audit(a, movementType, 'stock_item', s(item.id), { current_stock: item.current_stock }, { current_stock: newBalance, movement });
      if (movementType === 'issue' && invStockMilli(item.minimum_stock) > 0 && newMilli <= invStockMilli(item.minimum_stock)) {
        void this.telegram.notifyStockLow({
          itemCode: s(item.item_code),
          name: s(item.name),
          currentStock: toNum(newBalance),
          minStock: toNum(item.minimum_stock),
          unit: s(item.unit),
        });
      }
      return { id, item_id: s(item.id), current_stock: newBalance, stock_added: usableReceipt };
    });
  }

  async getStockCard(token: unknown, rawItemId: unknown): Promise<Record<string, any>> {
    await this.requireRole(token, ['admin', 'technician']);
    const id = s(rawItemId);
    const item = await this.prisma.dbOne('SELECT * FROM inventory_stock_items WHERE id = ?', [id]);
    if (!item) fail('Data barang tidak ditemukan.');
    const movements = await this.prisma.dbAll(
      'SELECT * FROM inventory_stock_movements WHERE item_id = ? ORDER BY movement_date DESC, created_at DESC LIMIT 500',
      [id],
    );
    return { item, movements };
  }

  // ==================== MAINTENANCE ====================
  async maintenanceTechnician(userId: string): Promise<DbRow> {
    const tech = await this.prisma.dbOne(
      `SELECT u.id, u.nama FROM users u
       LEFT JOIN inventory_role_assignments r ON r.user_id = u.id
       WHERE u.id = ? AND u.status = 'Aktif'
         AND (LOWER(u.role) IN ('admin','teknisi','petugas','it support','it hardware','it jaringan','it developer','it implementor','kepala tim') OR r.inventory_role = 'technician')`,
      [userId],
    );
    if (!tech) fail('Pilih teknisi aktif dari Manajemen User.');
    return tech;
  }

  private async validateTicket(assetId: string, ticketNo: string): Promise<void> {
    if (!ticketNo) return;
    if (!(await this.prisma.dbOne('SELECT ticket_no FROM inventory_asset_tickets WHERE asset_id = ? AND ticket_no = ?', [assetId, ticketNo]))) {
      fail('Nomor tiket tidak terhubung dengan aset yang dipilih.');
    }
  }

  private nextDueDate(date: string, frequency: string): string {
    const [y, m, d] = date.split('-').map(Number);
    if (frequency === 'weekly') {
      const dt = new Date(Date.UTC(y, m - 1, d + 7));
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
    }
    const monthsMap: Record<string, number> = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 };
    const months = monthsMap[frequency] || 0;
    if (months < 1) fail('Frekuensi pemeliharaan tidak valid.');
    const targetMonthDate = new Date(Date.UTC(y, m - 1 + months, 1));
    const daysInMonth = new Date(Date.UTC(targetMonthDate.getUTCFullYear(), targetMonthDate.getUTCMonth() + 1, 0)).getUTCDate();
    return `${targetMonthDate.getUTCFullYear()}-${String(targetMonthDate.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, daysInMonth)).padStart(2, '0')}`;
  }

  private async refreshAssetMaintenanceDate(assetId: string, a: InventoryActor): Promise<void> {
    const nextDate = await this.prisma.dbVal('SELECT MIN(next_due_date) FROM inventory_pm_schedules WHERE asset_id = ? AND is_active = 1', [assetId]);
    await this.prisma.dbUpdate('inventory_assets', { next_maintenance_date: nextDate || null, updated_by: a.nama, updated_at: nowSql() }, 'id = ?', [assetId]);
  }

  async getMaintenanceData(token: unknown): Promise<Record<string, any>> {
    const a = await this.requireRole(token, ['admin', 'technician', 'head']);
    const isHead = a.inventoryRole === 'head';
    const scopeSql = isHead ? ' AND a.room_name = ?' : '';
    const scopeParams = isHead ? [a.inventoryScope] : [];

    const [schedules, records, externalServices, frequentAssets, tickets, assets, technicians, vendors, stockItems] = await Promise.all([
      this.prisma.dbAll(
        `SELECT s.*, a.asset_code, a.asset_name, a.group_name, a.room_name
         FROM inventory_pm_schedules s JOIN inventory_assets a ON a.id = s.asset_id
         WHERE 1 = 1${scopeSql} ORDER BY s.is_active DESC, s.next_due_date, a.asset_code`,
        scopeParams,
      ),
      this.prisma.dbAll(
        `SELECT m.*, a.asset_code, a.asset_name,
                (SELECT COUNT(*) FROM inventory_maintenance_parts p WHERE p.maintenance_id = m.id) AS part_count
         FROM inventory_maintenance_records m JOIN inventory_assets a ON a.id = m.asset_id
         WHERE 1 = 1${scopeSql} ORDER BY m.maintenance_date DESC, m.created_at DESC LIMIT 300`,
        scopeParams,
      ),
      this.prisma.dbAll(
        `SELECT e.*, a.asset_code, a.asset_name
         FROM inventory_external_services e JOIN inventory_assets a ON a.id = e.asset_id
         WHERE 1 = 1${scopeSql} ORDER BY (e.status = 'sent') DESC, e.sent_date DESC, e.created_at DESC LIMIT 200`,
        scopeParams,
      ),
      this.prisma.dbAll(
        `SELECT a.id, a.asset_code, a.asset_name, a.room_name,
                (SELECT COUNT(*) FROM inventory_maintenance_records m WHERE m.asset_id = a.id AND m.maintenance_type = 'corrective')
                + (SELECT COUNT(*) FROM inventory_external_services e WHERE e.asset_id = a.id) AS repair_count
         FROM inventory_assets a WHERE a.status = 'active'${scopeSql}
         HAVING repair_count >= 2 ORDER BY repair_count DESC, a.asset_code LIMIT 50`,
        scopeParams,
      ),
      this.prisma.dbAll(
        `SELECT l.asset_id, t.no_tiket, t.tgl_lapor, t.prioritas, t.status, t.deskripsi,
                a.asset_code, a.asset_name, a.room_name
         FROM inventory_asset_tickets l
         JOIN tickets t ON t.no_tiket = l.ticket_no
         JOIN inventory_assets a ON a.id = l.asset_id
         WHERE t.status <> 'Selesai'${scopeSql}
         ORDER BY t.tgl_lapor DESC, t.waktu_open DESC LIMIT 200`,
        scopeParams,
      ),
      this.prisma.dbAll(
        `SELECT id, asset_code, asset_name, room_name, next_maintenance_date
         FROM inventory_assets a WHERE status = 'active'${scopeSql} ORDER BY asset_code`,
        scopeParams,
      ),
      isHead ? Promise.resolve([]) : this.prisma.dbAll(
        `SELECT DISTINCT u.id, u.nama FROM users u LEFT JOIN inventory_role_assignments r ON r.user_id = u.id
         WHERE u.status = 'Aktif' AND (LOWER(u.role) IN ('admin','teknisi','petugas') OR r.inventory_role = 'technician') ORDER BY u.nama`,
      ),
      isHead ? Promise.resolve([]) : this.prisma.dbAll("SELECT name FROM inventory_master_data WHERE catalog_type = 'vendor' AND is_active = 1 ORDER BY name"),
      isHead ? Promise.resolve([]) : this.prisma.dbAll('SELECT id, item_code, name, unit, current_stock FROM inventory_stock_items WHERE is_active = 1 AND current_stock > 0 ORDER BY name'),
    ]);
    return { schedules, records, external_services: externalServices, frequent_assets: frequentAssets, tickets, assets, technicians, vendors, stock_items: stockItems };
  }

  async saveMaintenanceSchedule(token: unknown, raw: unknown): Promise<{ id: string }> {
    const a = await this.requireEditor(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const id = s(data.id);
    const current = id ? await this.prisma.dbOne('SELECT * FROM inventory_pm_schedules WHERE id = ?', [id]) : null;
    if (id && !current) fail('Jadwal preventive tidak ditemukan.');
    const assetId = s(data.asset_id || current?.asset_id);
    const asset = await this.prisma.dbOne("SELECT * FROM inventory_assets WHERE id = ? AND status = 'active'", [assetId]);
    if (!asset) fail('Pilih aset aktif untuk jadwal preventive.');
    const frequency = s(data.frequency);
    if (!['weekly', 'monthly', 'quarterly', 'semiannual', 'annual'].includes(frequency)) fail('Frekuensi preventive tidak valid.');
    const dueDate = invDate(data.next_due_date, 'Jadwal berikutnya');
    if (!dueDate) fail('Tanggal jadwal berikutnya wajib diisi.');
    const checklist = s(data.checklist_template);
    if (!checklist) fail('Checklist preventive wajib diisi.');
    const technician = await this.maintenanceTechnician(s(data.technician_id));
    const active = !('is_active' in data) || Boolean(data.is_active && data.is_active !== '0') ? 1 : 0;
    const now = nowSql();
    const values: Record<string, unknown> = {
      asset_id: assetId, frequency, next_due_date: dueDate, checklist_template: checklist,
      technician_id: s(technician.id), technician_name: s(technician.nama),
      is_active: active, notes: s(data.notes), updated_by: a.nama, updated_at: now,
    };
    const scheduleId = id || invId('PM');
    await this.prisma.tx(async () => {
      if (current) {
        const locked = await this.prisma.dbOne('SELECT * FROM inventory_pm_schedules WHERE id = ? FOR UPDATE', [scheduleId]);
        if (!locked) fail('Jadwal preventive tidak ditemukan.');
        await this.prisma.dbUpdate('inventory_pm_schedules', values, 'id = ?', [scheduleId]);
        await this.audit(a, 'update', 'pm_schedule', scheduleId, locked, values);
        if (s(locked.asset_id) !== assetId) await this.refreshAssetMaintenanceDate(s(locked.asset_id), a);
      } else {
        await this.prisma.dbInsert('inventory_pm_schedules', { ...values, id: scheduleId, created_by: a.nama, created_at: now });
        await this.audit(a, 'create', 'pm_schedule', scheduleId, null, values);
      }
      await this.refreshAssetMaintenanceDate(assetId, a);
    });
    return { id: scheduleId };
  }

  async completeMaintenance(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const a = await this.requireEditor(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const type = s(data.maintenance_type);
    if (!['preventive', 'corrective'].includes(type)) fail('Jenis maintenance tidak valid.');
    const scheduleId = type === 'preventive' ? s(data.schedule_id) : '';
    let assetId = s(data.asset_id);
    const date = invDate(data.maintenance_date, 'Tanggal maintenance');
    if (!date) fail('Tanggal maintenance wajib diisi.');
    const ticketNo = cut(String(data.ticket_no ?? '').trim(), 30);
    const diagnosis = s(data.diagnosis);
    const action = s(data.action_taken);
    const checklist = s(data.checklist_result);
    const notes = s(data.notes);
    if (type === 'corrective' && !diagnosis) fail('Diagnosa kerusakan wajib diisi.');
    if (!action) fail('Tindakan maintenance wajib diisi.');
    if (type === 'preventive' && !checklist) fail('Hasil checklist preventive wajib diisi.');
    const parts = Array.isArray(data.parts) ? data.parts : [];
    if (parts.length > 20) fail('Maksimal 20 jenis sparepart untuk satu pekerjaan.');
    const duration = invUint(data.duration_minutes ?? 0, 'Durasi maintenance');
    const cost = invMoney(data.cost ?? '0', 'Biaya maintenance');
    const technicianId = s(data.technician_id);
    const id = invId('MNT');

    return this.prisma.tx(async () => {
      let schedule: DbRow | null = null;
      if (type === 'preventive') {
        schedule = await this.prisma.dbOne('SELECT * FROM inventory_pm_schedules WHERE id = ? AND is_active = 1 FOR UPDATE', [scheduleId]);
        if (!schedule) fail('Jadwal preventive tidak ditemukan atau sudah nonaktif.');
        assetId = s(schedule.asset_id);
        if (await this.prisma.dbOne('SELECT id FROM inventory_maintenance_records WHERE schedule_id = ? AND maintenance_date = ? LIMIT 1', [scheduleId, date])) {
          fail('Jadwal ini sudah direalisasikan pada tanggal tersebut.');
        }
      }
      const asset = await this.prisma.dbOne("SELECT * FROM inventory_assets WHERE id = ? AND status = 'active' FOR UPDATE", [assetId]);
      if (!asset) fail('Perangkat aktif tidak ditemukan.');
      invRequireAssetScope(a, asset);
      await this.validateTicket(assetId, ticketNo);
      const technician = await this.maintenanceTechnician(technicianId || s(schedule?.technician_id));
      const record = {
        id, asset_id: assetId, schedule_id: scheduleId || null, maintenance_type: type, ticket_no: ticketNo,
        maintenance_date: date, diagnosis, action_taken: action, checklist_result: checklist,
        technician_id: s(technician.id), technician_name: s(technician.nama),
        duration_minutes: duration, cost, notes, created_by: a.nama, created_at: nowSql(),
      };
      await this.prisma.dbInsert('inventory_maintenance_records', record);
      const partsUsed: string[] = [];
      for (const part of parts) {
        if (!part || typeof part !== 'object') fail('Data sparepart tidak valid.');
        const pObj = part as Record<string, any>;
        const itemId = s(pObj.item_id);
        const qty = invStockQty(pObj.quantity, 'Jumlah sparepart', false);
        const stockItem = await this.prisma.dbOne('SELECT * FROM inventory_stock_items WHERE id = ? AND is_active = 1', [itemId]);
        if (!stockItem) fail('Pilih sparepart aktif yang tersedia.');
        const mov = await this.stockMove(token, {
          item_id: itemId, movement_date: date, quantity: qty, room_name: s(asset.room_name),
          purpose: `${type === 'preventive' ? 'Preventive' : 'Corrective'} maintenance ${s(asset.asset_code)}: ${action}`,
          reference_no: ticketNo, notes: `Pemakaian pada pekerjaan maintenance ${id}`,
        }, 'issue');
        await this.prisma.dbInsert('inventory_maintenance_parts', {
          id: invId('MPT'), maintenance_id: id, stock_item_id: itemId, movement_id: mov.id,
          item_code: s(stockItem.item_code), item_name: s(stockItem.name), quantity: qty,
          unit: s(stockItem.unit), created_at: nowSql(),
        });
        partsUsed.push(`${s(stockItem.name)} ${qty} ${s(stockItem.unit)}`);
      }
      let nextDate = '';
      if (schedule) {
        nextDate = this.nextDueDate(date, s(schedule.frequency));
        await this.prisma.dbUpdate('inventory_pm_schedules', { next_due_date: nextDate, updated_by: a.nama, updated_at: nowSql() }, 'id = ?', [scheduleId]);
        await this.refreshAssetMaintenanceDate(assetId, a);
      }
      const desc = `${type === 'preventive' ? 'Preventive maintenance' : 'Corrective maintenance'}: ${action}${partsUsed.length ? ` Sparepart: ${partsUsed.join(', ')}.` : ''}`;
      await this.prisma.dbInsert('inventory_asset_history', {
        id: invId('HST'), asset_id: assetId, event_type: type === 'preventive' ? 'maintenance' : 'repair',
        event_date: date, description: desc, room_from: '', room_to: '', cost: toNum(cost),
        created_by: a.nama, created_at: nowSql(),
      });
      await this.audit(a, 'complete', 'maintenance', id, null, { ...record, parts_used: partsUsed });
      return { id, parts_used: partsUsed, next_due_date: nextDate };
    });
  }

  async createExternalService(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const a = await this.requireEditor(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const assetId = s(data.asset_id);
    const asset = await this.prisma.dbOne("SELECT * FROM inventory_assets WHERE id = ? AND status = 'active'", [assetId]);
    if (!asset) fail('Perangkat aktif tidak ditemukan.');
    invRequireAssetScope(a, asset);
    const vendor = cut(String(data.vendor_name ?? '').trim(), 150);
    if (!vendor || !(await this.prisma.dbOne("SELECT id FROM inventory_master_data WHERE catalog_type = 'vendor' AND is_active = 1 AND LOWER(name) = LOWER(?)", [vendor]))) {
      fail('Pilih vendor aktif dari Master Perangkat.');
    }
    const ticketNo = cut(String(data.ticket_no ?? '').trim(), 30);
    await this.validateTicket(assetId, ticketNo);
    const sentDate = invDate(data.sent_date, 'Tanggal dikirim ke vendor');
    if (!sentDate) fail('Tanggal dikirim ke vendor wajib diisi.');
    const estReturn = invDate(data.estimated_return_date, 'Estimasi tanggal kembali');
    if (estReturn && estReturn < sentDate) fail('Estimasi kembali tidak boleh sebelum tanggal kirim.');
    const diagnosis = s(data.diagnosis);
    if (!diagnosis) fail('Diagnosa kerusakan wajib diisi.');
    const cost = invMoney(data.estimated_cost ?? '0', 'Estimasi biaya servis');
    const now = nowSql();
    const id = invId('EXT');
    const service = {
      id, asset_id: assetId, ticket_no: ticketNo, vendor_name: vendor, sent_date: sentDate,
      estimated_return_date: estReturn, returned_date: null, estimated_cost: cost, actual_cost: '0.00',
      diagnosis, action_taken: '', notes: s(data.notes), status: 'sent',
      created_by: a.nama, updated_by: a.nama, created_at: now, updated_at: now,
    };
    await this.prisma.tx(async () => {
      await this.prisma.dbInsert('inventory_external_services', service);
      await this.audit(a, 'send_vendor', 'external_service', id, null, service);
      await this.prisma.dbInsert('inventory_asset_history', {
        id: invId('HST'), asset_id: assetId, event_type: 'repair', event_date: sentDate,
        description: `Perangkat dikirim ke vendor ${vendor}. Diagnosa: ${diagnosis}`,
        room_from: '', room_to: '', cost: 0, created_by: a.nama, created_at: now,
      });
    });
    return { id, status: 'sent' };
  }

  async returnExternalService(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const a = await this.requireEditor(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const id = s(data.id);
    const returnedDate = invDate(data.returned_date, 'Tanggal kembali dari vendor');
    if (!returnedDate) fail('Tanggal kembali dari vendor wajib diisi.');
    const actualCost = invMoney(data.actual_cost ?? '0', 'Biaya aktual servis');
    const action = s(data.action_taken);
    if (!action) fail('Tindakan vendor wajib diisi.');
    const notes = s(data.notes);
    return this.prisma.tx(async () => {
      const service = await this.prisma.dbOne("SELECT * FROM inventory_external_services WHERE id = ? AND status = 'sent' FOR UPDATE", [id]);
      if (!service) fail('Servis vendor tidak ditemukan atau sudah ditutup.');
      if (returnedDate < s(service.sent_date).slice(0, 10)) fail('Tanggal kembali tidak boleh sebelum tanggal pengiriman.');
      const combinedNotes = s(service.notes) + (notes ? `${s(service.notes) ? '\n' : ''}Catatan pengembalian: ${notes}` : '');
      await this.prisma.dbUpdate('inventory_external_services', {
        returned_date: returnedDate, actual_cost: actualCost, action_taken: action,
        notes: combinedNotes, status: 'returned', updated_by: a.nama, updated_at: nowSql(),
      }, 'id = ?', [id]);
      await this.audit(a, 'return_vendor', 'external_service', id, service, {
        returned_date: returnedDate, actual_cost: actualCost, action_taken: action, status: 'returned',
      });
      await this.prisma.dbInsert('inventory_asset_history', {
        id: invId('HST'), asset_id: s(service.asset_id), event_type: 'repair', event_date: returnedDate,
        description: `Perangkat kembali dari vendor ${s(service.vendor_name)}. Tindakan: ${action}`,
        room_from: '', room_to: '', cost: toNum(actualCost), created_by: a.nama, created_at: nowSql(),
      });
      return { id, status: 'returned' };
    });
  }

  // ==================== DAMAGE TICKET & REPORTER ====================
  async createDamageTicket(token: unknown, rawAssetId: unknown, rawDescription: unknown): Promise<{ ticket_no: string }> {
    const a = await this.requireRole(token, ['admin', 'technician', 'head']);
    const asset = await this.prisma.dbOne("SELECT * FROM inventory_assets WHERE id = ? AND status = 'active'", [s(rawAssetId)]);
    if (!asset) fail('Perangkat aktif tidak ditemukan.');
    invRequireAssetScope(a, asset);
    const description = s(rawDescription);
    if (!description) fail('Jelaskan kerusakan perangkat.');
    const today = todayStr();
    const ticketNo = await this.tickets.nextTicketNo(today);
    await this.prisma.tx(async () => {
      const now = nowSql();
      await this.prisma.dbInsert('tickets', {
        no_tiket: ticketNo, tgl_lapor: today, waktu_open: now,
        ruangan: cut(s(asset.room_name), 120), pelapor: a.nama, kontak: '',
        modul: 'Lainnya', kategori_induk: 'Hardware', kategori: 'Hardware / PC',
        deskripsi: `Kerusakan inventaris ${s(asset.asset_code)} (${s(asset.asset_name)}): ${description}`,
        tindakan: '', prioritas: 'Tinggi', status: 'Open', tgl_selesai: null, waktu_selesai: null,
        durasi_jam: null, petugas: '', petugas_lain: '', catatan: '', sumber: 'Inventaris',
        jumlah_bukti: 0, rating: 0, ulasan: '', waktu_ulasan: null, dibuat_pada: now, diubah_pada: now,
      });
      await this.prisma.dbInsert('inventory_asset_tickets', { asset_id: s(asset.id), ticket_no: ticketNo, created_by: a.nama, created_at: now });
      await this.prisma.dbInsert('inventory_asset_history', {
        id: invId('HST'), asset_id: s(asset.id), event_type: 'repair', event_date: today,
        description: `Tiket kerusakan dibuat: ${ticketNo}. ${description}`, room_from: '', room_to: '',
        cost: 0, created_by: a.nama, created_at: now,
      });
      await this.audit(a, 'damage_ticket', 'asset', s(asset.id), null, { ticket_no: ticketNo, description });
    });
    this.realtime.notifyTicketsChanged({ action: 'created', noTiket: ticketNo });
    return { ticket_no: ticketNo };
  }

  async networkRoom(actor: InventoryActor, rawRoomName: string): Promise<DbRow> {
    const roomName = cut(rawRoomName.trim(), 150);
    if (!roomName) fail('Ruangan wajib dipilih.');
    const room = await this.prisma.dbOne(
      `SELECT id, name, parent_id FROM inventory_master_data
       WHERE catalog_type = 'location' AND subtype = 'ruangan' AND name = ? AND is_active = 1 LIMIT 1`,
      [roomName],
    );
    if (!room) fail('Pilih ruangan aktif dari Master Perangkat.');
    if (actor.inventoryRole !== 'reporter' && !invInScope(actor, roomName)) {
      fail('Anda hanya dapat mengelola jaringan pada unit tanggung jawab Anda.', 403);
    }
    return room;
  }

  async getReporterData(token: unknown, rawRoomName: unknown = ''): Promise<Record<string, any>> {
    const a = await this.requireRole(token, ['reporter']);
    const roomName = s(rawRoomName);
    if (roomName) await this.networkRoom(a, roomName);
    const [rooms, assets, tickets, networkRequests] = await Promise.all([
      this.prisma.dbAll("SELECT name FROM inventory_master_data WHERE catalog_type = 'location' AND subtype = 'ruangan' AND is_active = 1 ORDER BY name"),
      roomName
        ? this.prisma.dbAll("SELECT id, asset_code, asset_name, asset_type, room_name FROM inventory_assets WHERE status = 'active' AND room_name = ? ORDER BY asset_code", [roomName])
        : Promise.resolve([]),
      this.prisma.dbAll(
        `SELECT t.no_tiket, t.tgl_lapor, t.ruangan, t.status, t.prioritas, t.deskripsi,
                rt.asset_id, a.asset_code, a.asset_name
         FROM inventory_reporter_tickets rt
         JOIN tickets t ON t.no_tiket = rt.ticket_no
         LEFT JOIN inventory_assets a ON a.id = rt.asset_id
         WHERE rt.reporter_id = ? ORDER BY rt.created_at DESC`,
        [a.id],
      ),
      this.prisma.dbAll(
        `SELECT request_no, request_type, room_name, reason, priority, requested_date, status,
                scheduled_date, progress, result, connectivity_test
         FROM inventory_network_requests WHERE requester_id = ? ORDER BY created_at DESC`,
        [a.id],
      ),
    ]);
    return { rooms, assets, tickets, network_requests: networkRequests };
  }

  async submitReporterTicket(token: unknown, raw: unknown): Promise<{ ticket_no: string }> {
    const a = await this.requireRole(token, ['reporter']);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const room = await this.networkRoom(a, s(data.room_name));
    const description = cut(String(data.description ?? '').trim(), 4000);
    if (!description) fail('Jelaskan keluhan atau kebutuhan perangkat.');
    const priorityMap: Record<string, string> = { low: 'Rendah', normal: 'Sedang', high: 'Tinggi', urgent: 'Urgent' };
    const priority = s(data.priority || 'normal');
    if (!priorityMap[priority]) fail('Prioritas tiket tidak valid.');
    const assetId = s(data.asset_id);
    let asset: DbRow | null = null;
    if (assetId) {
      asset = await this.prisma.dbOne("SELECT id, asset_code, asset_name, room_name FROM inventory_assets WHERE id = ? AND status = 'active'", [assetId]);
      if (!asset || s(asset.room_name) !== s(room.name)) fail('Pilih aset aktif yang berada di ruangan laporan.');
    }
    const today = todayStr();
    const now = nowSql();
    const ticketNo = await this.tickets.nextTicketNo(today);
    await this.prisma.tx(async () => {
      await this.prisma.dbInsert('tickets', {
        no_tiket: ticketNo, tgl_lapor: today, waktu_open: now,
        ruangan: cut(s(room.name), 120), pelapor: a.nama, kontak: '',
        modul: 'Hardware & Jaringan', kategori_induk: 'Hardware', kategori: 'Hardware / PC',
        deskripsi: description, tindakan: '', prioritas: priorityMap[priority], status: 'Open',
        tgl_selesai: null, waktu_selesai: null, durasi_jam: null, petugas: '', petugas_lain: '',
        catatan: '', sumber: 'Inventaris', jumlah_bukti: 0, rating: 0, ulasan: '',
        waktu_ulasan: null, dibuat_pada: now, diubah_pada: now,
      });
      await this.prisma.dbInsert('inventory_reporter_tickets', {
        ticket_no: ticketNo, reporter_id: a.id, asset_id: asset ? s(asset.id) : '', created_at: now,
      });
      if (asset) {
        await this.prisma.dbInsert('inventory_asset_tickets', { asset_id: s(asset.id), ticket_no: ticketNo, created_by: a.nama, created_at: now });
        await this.prisma.dbInsert('inventory_asset_history', {
          id: invId('HST'), asset_id: s(asset.id), event_type: 'repair', event_date: today,
          description: `Tiket kerusakan dibuat: ${ticketNo}. ${description}`,
          room_from: '', room_to: '', cost: 0, created_by: a.nama, created_at: now,
        });
      }
      await this.audit(a, 'reporter_ticket', 'ticket', ticketNo, null, {
        room_name: s(room.name), asset_id: asset ? s(asset.id) : '', priority: priorityMap[priority], description,
      });
    });
    this.realtime.notifyTicketsChanged({ action: 'created', noTiket: ticketNo });
    return { ticket_no: ticketNo };
  }
}
