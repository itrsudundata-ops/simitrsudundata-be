import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService, type DbRow } from '../../prisma/prisma.service';
import { AuthService } from '../../auth/auth.service';
import { StorageService } from '../../storage/storage.service';
import { InventoryCoreService } from './inventory-core.service';
import { fail } from '../../common/app-error';
import { cut, nowCompactStamp, nowSql, s, todayStr, toInt } from '../../common/helpers';
import {
  invDate,
  invDatetime,
  invId,
  invInScope,
  invIpInSubnet,
  invIsValidIp,
  invRequireAssetScope,
  invStockQty,
  invUint,
} from './inventory.helpers';

@Injectable()
export class InventoryNetworkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly storage: StorageService,
    private readonly core: InventoryCoreService,
  ) {}

  private async networkAsset(assetId: string): Promise<DbRow | null> {
    if (!assetId) return null;
    return this.prisma.dbOne(
      `SELECT a.* FROM inventory_assets a
       JOIN inventory_master_data c ON c.catalog_type = 'category'
         AND c.subtype = 'network' AND c.name = a.asset_type AND c.is_active = 1
       WHERE a.id = ? AND a.status = 'active' LIMIT 1`,
      [assetId],
    );
  }

  async getNetworkData(token: unknown): Promise<Record<string, any>> {
    const a = await this.core.requireRole(token, ['admin', 'technician', 'head']);
    const isHead = a.inventoryRole === 'head';
    const masterData = await this.core.getMasterData(token);
    if (isHead) {
      masterData.catalogs = {
        location: masterData.catalogs.location.filter(
          (row: DbRow) => s(row.subtype) === 'ruangan' && s(row.name) === a.inventoryScope,
        ),
        category: [], brand: [], model: [], vendor: [], status: [],
      };
      masterData.users = [];
    }
    const scopeSql = isHead ? ' AND a.room_name = ?' : '';
    const scopeParams = isHead ? [a.inventoryScope] : [];

    const [networkAssets, ipDevices, points, allocations, incidents, requests, files, locations, units, technicians, stockItems] =
      await Promise.all([
        this.prisma.dbAll(
          `SELECT a.* FROM inventory_assets a
           JOIN inventory_master_data c ON c.catalog_type = 'category' AND c.subtype = 'network' AND c.name = a.asset_type AND c.is_active = 1
           WHERE a.status = 'active'${scopeSql} ORDER BY a.asset_code`,
          scopeParams,
        ),
        this.prisma.dbAll(
          `SELECT a.id, a.asset_code, a.asset_name, a.asset_type, a.room_name, a.ip_address
           FROM inventory_assets a WHERE a.status = 'active'${scopeSql} ORDER BY a.asset_code`,
          scopeParams,
        ),
        this.prisma.dbAll(
          `SELECT p.*, a.asset_code AS switch_code, a.asset_name AS switch_name
           FROM inventory_network_points p LEFT JOIN inventory_assets a ON a.id = p.switch_asset_id
           WHERE 1 = 1${isHead ? ' AND p.room_name = ?' : ''} ORDER BY p.room_name, p.point_code`,
          scopeParams,
        ),
        this.prisma.dbAll(
          `SELECT i.*, a.asset_code, p.point_code
           FROM inventory_ip_allocations i
           LEFT JOIN inventory_assets a ON a.id = i.asset_id
           LEFT JOIN inventory_network_points p ON p.id = i.point_id
           WHERE 1 = 1${isHead ? ' AND i.room_name = ?' : ''} ORDER BY (i.status = 'allocated') DESC, i.room_name, i.ip_address`,
          scopeParams,
        ),
        this.prisma.dbAll(
          `SELECT n.*, a.asset_code, p.point_code
           FROM inventory_network_incidents n
           LEFT JOIN inventory_assets a ON a.id = n.asset_id
           LEFT JOIN inventory_network_points p ON p.id = n.point_id
           WHERE 1 = 1${isHead ? ' AND n.room_name = ?' : ''} ORDER BY (n.status = 'resolved') DESC, n.incident_at DESC LIMIT 300`,
          scopeParams,
        ),
        this.prisma.dbAll(
          `SELECT r.*,
                  (SELECT COUNT(*) FROM inventory_network_request_materials m WHERE m.request_id = r.id) AS material_count,
                  (SELECT GROUP_CONCAT(CONCAT(m.item_name, ' ', m.quantity, ' ', m.unit) SEPARATOR ', ')
                   FROM inventory_network_request_materials m WHERE m.request_id = r.id) AS materials_text
           FROM inventory_network_requests r
           WHERE 1 = 1${isHead ? ' AND r.room_name = ?' : ''}
           ORDER BY FIELD(r.status,'submitted','approved','scheduled','in_progress','completed','rejected'), r.requested_date DESC LIMIT 300`,
          scopeParams,
        ),
        this.prisma.dbAll(
          `SELECT f.*, r.room_name FROM inventory_network_files f
           LEFT JOIN inventory_network_requests r ON f.entity_type = 'request' AND r.id = f.entity_id
           WHERE ${isHead ? "f.entity_type = 'request' AND r.room_name = ?" : "f.entity_type IN ('topology','request')"}
           ORDER BY f.created_at DESC LIMIT 300`,
          scopeParams,
        ),
        this.prisma.dbAll(
          `SELECT name, subtype FROM inventory_master_data
           WHERE catalog_type = 'location' AND subtype = 'ruangan' AND is_active = 1${isHead ? ' AND name = ?' : ''} ORDER BY name`,
          scopeParams,
        ),
        isHead ? Promise.resolve([]) : this.prisma.dbAll(
          "SELECT name, subtype FROM inventory_master_data WHERE catalog_type = 'location' AND subtype IN ('unit','instalasi','depo','gedung') AND is_active = 1 ORDER BY name",
        ),
        isHead ? Promise.resolve([]) : this.prisma.dbAll(
          `SELECT DISTINCT u.id, u.nama FROM users u LEFT JOIN inventory_role_assignments r ON r.user_id = u.id
           WHERE u.status = 'Aktif' AND (LOWER(u.role) IN ('admin','teknisi','petugas') OR r.inventory_role = 'technician') ORDER BY u.nama`,
        ),
        isHead ? Promise.resolve([]) : this.prisma.dbAll(
          'SELECT id, item_code, name, unit, current_stock FROM inventory_stock_items WHERE is_active = 1 AND current_stock > 0 ORDER BY name',
        ),
      ]);

    const filesWithUrl = files.map((f) => ({ ...f, url: this.storage.fileUrl(s(f.file_id)) }));
    return {
      network_assets: networkAssets,
      network_devices: networkAssets,
      ip_devices: ipDevices,
      points,
      allocations,
      incidents,
      requests,
      files: filesWithUrl,
      locations,
      units,
      catalogs: masterData.catalogs,
      users: masterData.users,
      technicians,
      stock_items: stockItems,
      summary: {
        devices: networkAssets.length,
        points: points.filter((p) => s(p.status) === 'active').length,
        ip_allocated: allocations.filter((x) => s(x.status) !== 'released').length,
        incidents_open: incidents.filter((n) => s(n.status) !== 'resolved').length,
        requests_open: requests.filter((r) => !['completed', 'rejected'].includes(s(r.status))).length,
      },
    };
  }

  async saveNetworkPoint(token: unknown, raw: unknown): Promise<{ id: string }> {
    const a = await this.core.requireEditor(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const id = s(data.id);
    const current = id ? await this.prisma.dbOne('SELECT * FROM inventory_network_points WHERE id = ?', [id]) : null;
    if (id && !current) fail('Titik jaringan tidak ditemukan.');
    const code = cut(String(data.point_code ?? '').trim(), 60);
    if (!code) fail('ID titik jaringan wajib diisi.');
    if (await this.prisma.dbOne('SELECT id FROM inventory_network_points WHERE point_code = ? AND id <> ? LIMIT 1', [code, id])) {
      fail('ID titik jaringan sudah digunakan.');
    }
    const room = await this.core.networkRoom(a, s(data.room_name));
    const pointType = s(data.point_type || 'data');
    if (!['data', 'voice', 'access_point', 'cctv', 'other'].includes(pointType)) fail('Jenis titik jaringan tidak valid.');
    const status = s(data.status || 'active');
    if (!['active', 'inactive', 'faulty'].includes(status)) fail('Status titik jaringan tidak valid.');
    const switchId = s(data.switch_asset_id);
    const sw = await this.networkAsset(switchId);
    if (switchId && !sw) fail('Pilih perangkat jaringan aktif sebagai switch.');
    if (sw) invRequireAssetScope(a, sw);
    const values = {
      point_code: code, room_name: s(room.name), point_type: pointType, cable_type: cut(data.cable_type, 60),
      switch_asset_id: switchId, switch_port: cut(data.switch_port, 40), vlan: cut(data.vlan, 30),
      status, notes: s(data.notes), updated_by: a.nama, updated_at: nowSql(),
    };
    const newId = id || invId('NPT');
    await this.prisma.tx(async () => {
      if (current) {
        const locked = await this.prisma.dbOne('SELECT * FROM inventory_network_points WHERE id = ? FOR UPDATE', [id]);
        if (!locked) fail('Titik jaringan tidak ditemukan.');
        await this.prisma.dbUpdate('inventory_network_points', values, 'id = ?', [id]);
        await this.core.audit(a, 'update', 'network_point', id, locked, values);
      } else {
        await this.prisma.dbInsert('inventory_network_points', { ...values, id: newId, created_by: a.nama, created_at: values.updated_at });
        await this.core.audit(a, 'create', 'network_point', newId, null, values);
      }
    });
    return { id: newId };
  }

  async saveIpAllocation(token: unknown, raw: unknown): Promise<{ id: string }> {
    const a = await this.core.requireEditor(token);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    let id = s(data.id);
    const ip = s(data.ip_address);
    if (!invIsValidIp(ip)) fail('Alamat IP tidak valid.');
    const subnet = cut(String(data.subnet ?? '').trim(), 64);
    if (!invIpInSubnet(ip, subnet)) fail('Alamat IP tidak termasuk dalam subnet yang diisi.');
    const allocationType = s(data.allocation_type || 'static');
    if (!['static', 'reserved'].includes(allocationType)) fail('Jenis alokasi IP tidak valid.');
    const status = s(data.status || 'allocated');
    if (!['allocated', 'reserved', 'released'].includes(status)) fail('Status alokasi IP tidak valid.');
    if (status === 'allocated' && allocationType !== 'static') fail('IP terpakai harus berjenis alokasi statis.');
    if (status === 'reserved' && allocationType !== 'reserved') fail('IP cadangan harus berjenis alokasi cadangan.');
    const assetId = s(data.asset_id);
    const asset = assetId ? await this.prisma.dbOne("SELECT * FROM inventory_assets WHERE id = ? AND status = 'active'", [assetId]) : null;
    if (assetId && !asset) fail('Pilih perangkat jaringan aktif.');
    if (asset) invRequireAssetScope(a, asset);
    if (asset && allocationType !== 'static') fail('Perangkat yang ditautkan harus memakai alokasi statis.');
    if (asset && status === 'reserved') fail('Alamat IP cadangan tidak dapat ditautkan ke aset.');
    const pointId = s(data.point_id);
    const point = pointId ? await this.prisma.dbOne('SELECT * FROM inventory_network_points WHERE id = ?', [pointId]) : null;
    if (pointId && !point) fail('Titik jaringan tidak ditemukan.');
    if (point && !invInScope(a, s(point.room_name))) fail('Titik jaringan berada di luar unit tanggung jawab Anda.', 403);
    const roomName = asset ? s(asset.room_name) : point ? s(point.room_name) : s(data.room_name);
    const room = await this.core.networkRoom(a, roomName);
    if (asset && point && s(asset.room_name) !== s(point.room_name)) fail('Ruangan titik jaringan dan perangkat tidak sama.');
    const deviceName = asset ? s(asset.asset_name) : cut(String(data.device_name ?? '').trim(), 150);
    if (!deviceName) fail('Nama perangkat atau pengguna untuk alokasi IP wajib diisi.');

    const values = {
      ip_address: ip, subnet, vlan: cut(data.vlan, 30), device_name: deviceName,
      asset_id: assetId, point_id: pointId, room_name: s(room.name),
      allocation_type: allocationType, status, notes: s(data.notes),
      updated_by: a.nama, updated_at: nowSql(),
    };
    return this.prisma.tx(async () => {
      let current = id ? await this.prisma.dbOne('SELECT * FROM inventory_ip_allocations WHERE id = ? FOR UPDATE', [id]) : null;
      if (id && !current) fail('Alokasi alamat IP tidak ditemukan.');
      const existing = await this.prisma.dbOne('SELECT * FROM inventory_ip_allocations WHERE ip_address = ? FOR UPDATE', [ip]);
      if (existing && (!current || s(existing.id) !== s(current.id))) {
        if (s(existing.status) !== 'released') fail('Alamat IP sudah dialokasikan atau dicadangkan.');
        if (current) fail('Alamat IP tersebut memiliki catatan lama. Buka catatan itu untuk mengaktifkannya kembali.');
        current = existing;
        id = s(existing.id);
      }
      const prevAssetId = current ? s(current.asset_id) : '';
      const otherAsset = await this.prisma.dbOne(
        "SELECT id FROM inventory_assets WHERE status = 'active' AND ip_address = ? AND id <> ? AND id <> ? LIMIT 1",
        [ip, assetId, prevAssetId],
      );
      if (otherAsset) fail('Alamat IP masih tercatat pada perangkat lain di inventaris.');
      const newId = current ? s(current.id) : invId('IP');
      if (current) {
        await this.prisma.dbUpdate('inventory_ip_allocations', values, 'id = ?', [newId]);
        await this.core.audit(a, 'update', 'ip_allocation', newId, current, values);
      } else {
        await this.prisma.dbInsert('inventory_ip_allocations', { ...values, id: newId, created_by: a.nama, created_at: values.updated_at });
        await this.core.audit(a, 'allocate', 'ip_allocation', newId, null, values);
      }
      if (current && s(current.asset_id) && s(current.asset_id) !== assetId) {
        await this.prisma.dbUpdate('inventory_assets', { ip_address: '', updated_by: a.nama, updated_at: nowSql() }, 'id = ? AND ip_address = ?', [current.asset_id, current.ip_address]);
      }
      if (assetId && status === 'allocated') {
        await this.prisma.dbUpdate('inventory_assets', { ip_address: ip, updated_by: a.nama, updated_at: nowSql() }, 'id = ?', [assetId]);
      } else if (current && s(current.asset_id)) {
        await this.prisma.dbUpdate('inventory_assets', { ip_address: '', updated_by: a.nama, updated_at: nowSql() }, 'id = ? AND ip_address = ?', [current.asset_id, current.ip_address]);
      }
      return { id: newId };
    });
  }

  async saveNetworkIncident(token: unknown, raw: unknown): Promise<{ id: string }> {
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const id = s(data.id);
    const a = id
      ? await this.core.requireEditor(token)
      : await this.core.requireRole(token, ['admin', 'technician', 'head']);
    const current = id ? await this.prisma.dbOne('SELECT * FROM inventory_network_incidents WHERE id = ?', [id]) : null;
    if (id && !current) fail('Insiden jaringan tidak ditemukan.');
    const room = await this.core.networkRoom(a, s(data.room_name || current?.room_name));
    const assetId = s(data.asset_id || current?.asset_id);
    const asset = await this.networkAsset(assetId);
    if (assetId && !asset) fail('Pilih perangkat jaringan aktif.');
    if (asset) {
      invRequireAssetScope(a, asset);
      if (s(asset.room_name) !== s(room.name)) fail('Ruangan insiden harus sama dengan ruangan perangkat.');
    }
    const pointId = s(data.point_id || current?.point_id);
    const point = pointId ? await this.prisma.dbOne('SELECT * FROM inventory_network_points WHERE id = ?', [pointId]) : null;
    if (pointId && !point) fail('Titik jaringan tidak ditemukan.');
    if (point && s(point.room_name) !== s(room.name)) fail('Ruangan insiden harus sama dengan ruangan titik jaringan.');
    const cause = s(data.cause || current?.cause);
    if (!cause) fail('Penyebab atau keluhan gangguan wajib diisi.');
    const action = s(data.action_taken ?? current?.action_taken);
    const status = s(data.status || current?.status || 'open');
    if (!['open', 'in_progress', 'resolved'].includes(status)) fail('Status insiden tidak valid.');
    if (current) {
      const allowed: Record<string, string[]> = {
        open: ['open', 'in_progress', 'resolved'],
        in_progress: ['in_progress', 'resolved'],
        resolved: ['resolved'],
      };
      if (!(allowed[s(current.status)] || []).includes(status)) fail('Perubahan status insiden tidak diperbolehkan.');
    } else if (status !== 'open') {
      fail('Insiden baru harus berstatus terbuka.');
    }
    if (status === 'resolved' && !action) fail('Penanganan wajib diisi sebelum insiden diselesaikan.');
    const downtime = invUint(data.downtime_minutes ?? current?.downtime_minutes ?? 0, 'Durasi gangguan');
    const incidentAt = current ? s(current.incident_at) : invDatetime(data.incident_at, 'Waktu kejadian');
    const now = nowSql();
    const newId = id || invId('NIN');
    const values: Record<string, unknown> = {
      incident_at: incidentAt, room_name: s(room.name), asset_id: assetId, point_id: pointId,
      cause, action_taken: action, downtime_minutes: downtime, status,
      resolved_at: status === 'resolved' ? current?.resolved_at || now : null,
      updated_by: a.nama, updated_at: now,
    };
    await this.prisma.tx(async () => {
      if (current) {
        const locked = await this.prisma.dbOne('SELECT * FROM inventory_network_incidents WHERE id = ? FOR UPDATE', [id]);
        if (!locked) fail('Insiden jaringan tidak ditemukan.');
        await this.prisma.dbUpdate('inventory_network_incidents', values, 'id = ?', [id]);
        await this.core.audit(a, 'update', 'network_incident', id, locked, values);
      } else {
        await this.prisma.dbInsert('inventory_network_incidents', {
          ...values, id: newId,
          incident_no: `NET-${nowCompactStamp().slice(0, 6)}-${randomBytes(3).toString('hex').toUpperCase()}`,
          created_by: a.nama, created_at: now,
        });
        await this.core.audit(a, 'create', 'network_incident', newId, null, values);
      }
    });
    return { id: newId };
  }

  async saveNetworkRequest(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const id = s(data.id);
    const a = id
      ? await this.core.requireEditor(token)
      : await this.core.requireRole(token, ['admin', 'technician', 'head', 'reporter']);
    const current = id ? await this.prisma.dbOne('SELECT * FROM inventory_network_requests WHERE id = ?', [id]) : null;
    if (id && !current) fail('Permintaan pemasangan jaringan tidak ditemukan.');
    if (current && !invInScope(a, s(current.room_name))) fail('Permintaan berada di luar unit tanggung jawab Anda.', 403);

    if (!current) {
      const requestType = s(data.request_type || 'new_point');
      if (!['new_point', 'add_point', 'relocation'].includes(requestType)) fail('Jenis permintaan jaringan tidak valid.');
      const room = await this.core.networkRoom(a, s(data.room_name));
      const unitName = cut(String(data.unit_name ?? '').trim(), 120);
      if (unitName && !(await this.prisma.dbOne("SELECT id FROM inventory_master_data WHERE catalog_type = 'location' AND subtype IN ('unit','instalasi','depo','gedung') AND name = ? AND is_active = 1", [unitName]))) {
        fail('Pilih unit aktif dari Master Perangkat.');
      }
      const reason = s(data.reason);
      if (!reason) fail('Alasan kebutuhan pemasangan wajib diisi.');
      const priority = s(data.priority || 'normal');
      if (!['low', 'normal', 'high', 'urgent'].includes(priority)) fail('Prioritas permintaan tidak valid.');
      const now = nowSql();
      const newId = invId('NWR');
      const requestNo = `NET-REQ-${nowCompactStamp().slice(0, 6)}-${randomBytes(3).toString('hex').toUpperCase()}`;
      let initPointId = '';
      let initPointCode = '';
      if (requestType === 'relocation' && s(data.point_id)) {
        const pt = await this.prisma.dbOne('SELECT id, point_code FROM inventory_network_points WHERE id = ? LIMIT 1', [s(data.point_id)]);
        if (!pt) fail('Titik jaringan yang dipilih tidak ditemukan.');
        initPointId = s(pt.id);
        initPointCode = s(pt.point_code);
      }
      const values = {
        id: newId, request_no: requestNo, request_type: requestType, requester_id: a.id,
        requester_name: a.nama, unit_name: unitName, room_name: s(room.name), reason, priority,
        requested_date: todayStr(), scheduled_date: null, technician_id: '', technician_name: '',
        status: 'submitted', progress: 0, result: '', connectivity_test: '', point_id: initPointId, point_code: initPointCode,
        point_type: 'data', cable_type: '', switch_asset_id: '', switch_port: '', vlan: '',
        completed_at: null, notes: s(data.notes), created_by: a.nama, updated_by: a.nama, created_at: now, updated_at: now,
      };
      await this.prisma.tx(async () => {
        await this.prisma.dbInsert('inventory_network_requests', values);
        await this.core.audit(a, 'create', 'network_request', newId, null, values);
      });
      return { id: newId, request_no: requestNo };
    }

    const status = s(data.status || current.status);
    const transitions: Record<string, string[]> = {
      submitted: ['approved', 'rejected'],
      approved: ['scheduled', 'in_progress', 'completed', 'rejected'],
      scheduled: ['in_progress', 'completed', 'rejected'],
      in_progress: ['in_progress', 'completed'],
      completed: [],
      rejected: [],
    };
    if (!(transitions[s(current.status)] || []).includes(status)) fail('Perubahan status work order tidak diperbolehkan.');
    const progress = invUint(data.progress ?? current.progress, 'Progres pekerjaan');
    if (progress > 100) fail('Progres pekerjaan maksimal 100 persen.');
    if (status === 'completed' && progress !== 100) fail('Progres harus 100 persen untuk menyelesaikan work order.');
    if (status === 'in_progress' && progress >= 100) fail('Pilih status selesai jika progres sudah 100 persen.');
    const scheduledDate = invDate(data.scheduled_date ?? current.scheduled_date, 'Tanggal jadwal teknisi');
    const techId = s(data.technician_id ?? current.technician_id);
    const tech = techId ? await this.core.maintenanceTechnician(techId) : { id: '', nama: '' };
    if (['scheduled', 'in_progress'].includes(status) && !scheduledDate) fail('Tanggal jadwal teknisi wajib diisi.');
    if (['scheduled', 'in_progress'].includes(status) && !s(tech.id)) fail('Teknisi penanggung jawab wajib dipilih.');
    const result = s(data.result ?? current.result);
    const connectivityTest = s(data.connectivity_test ?? current.connectivity_test);
    const parts = Array.isArray(data.parts) ? data.parts : [];
    if (parts.length && status !== 'completed') fail('Material hanya dicatat saat work order diselesaikan.');
    if (parts.length > 30) fail('Maksimal 30 jenis material untuk satu pekerjaan.');
    const pointType = s(data.point_type || current.point_type || 'data');
    if (!['data', 'voice', 'access_point', 'cctv', 'other'].includes(pointType)) fail('Jenis titik jaringan tidak valid.');
    const reqRoom = await this.core.networkRoom(a, s(data.room_name || current.room_name));
    let pointId = s(data.point_id ?? current.point_id);
    const pointCode = cut(String(data.point_code ?? current.point_code).trim(), 60);
    const switchId = s(data.switch_asset_id ?? current.switch_asset_id);
    const sw = await this.networkAsset(switchId);
    if (switchId && !sw) fail('Pilih perangkat jaringan aktif sebagai switch.');
    if (sw) invRequireAssetScope(a, sw);
    if (status === 'completed') {
      if (!result) fail('Hasil pekerjaan wajib diisi sebelum work order diselesaikan.');
      if (!connectivityTest) fail('Hasil tes konektivitas wajib diisi sebelum work order diselesaikan.');
      if (s(current.request_type) === 'relocation') {
        if (!pointId || !(await this.prisma.dbOne('SELECT id FROM inventory_network_points WHERE id = ?', [pointId]))) {
          fail('Pilih titik jaringan yang akan dipindahkan.');
        }
      } else {
        if (!pointCode) fail('ID titik baru wajib diisi agar otomatis tercatat pada data titik jaringan.');
        if (await this.prisma.dbOne('SELECT id FROM inventory_network_points WHERE point_code = ? LIMIT 1', [pointCode])) {
          fail('ID titik jaringan tersebut sudah terdaftar.');
        }
      }
    }

    const now = nowSql();
    return this.prisma.tx(async () => {
      const locked = await this.prisma.dbOne('SELECT * FROM inventory_network_requests WHERE id = ? FOR UPDATE', [id]);
      if (!locked) fail('Permintaan pemasangan jaringan tidak ditemukan.');
      if (s(locked.status) !== s(current.status)) fail('Status work order berubah. Muat ulang data sebelum menyimpan.');
      const values: Record<string, unknown> = {
        status, progress, scheduled_date: scheduledDate, technician_id: s(tech.id), technician_name: s(tech.nama),
        result, connectivity_test: connectivityTest, room_name: s(reqRoom.name), point_code: pointCode,
        point_type: pointType, cable_type: cut(data.cable_type ?? locked.cable_type, 60),
        switch_asset_id: switchId, switch_port: cut(data.switch_port ?? locked.switch_port, 40),
        vlan: cut(data.vlan ?? locked.vlan, 30), notes: s(data.notes ?? locked.notes),
        updated_by: a.nama, updated_at: now,
      };
      if (status === 'completed') {
        if (s(locked.request_type) === 'relocation') {
          const point = await this.prisma.dbOne('SELECT * FROM inventory_network_points WHERE id = ? FOR UPDATE', [pointId]);
          if (!point) fail('Titik jaringan yang akan dipindahkan tidak ditemukan.');
          const pv = { room_name: s(reqRoom.name), switch_asset_id: switchId, switch_port: values.switch_port, vlan: values.vlan, updated_by: a.nama, updated_at: now };
          await this.prisma.dbUpdate('inventory_network_points', pv, 'id = ?', [pointId]);
          await this.prisma.dbUpdate('inventory_ip_allocations', { room_name: s(reqRoom.name), updated_by: a.nama, updated_at: now }, "point_id = ? AND status <> 'released'", [pointId]);
          await this.core.audit(a, 'relocate', 'network_point', pointId, point, pv);
          values.point_id = pointId;
        } else {
          pointId = invId('NPT');
          const pv = {
            id: pointId, point_code: pointCode, room_name: s(reqRoom.name), point_type: pointType,
            cable_type: values.cable_type, switch_asset_id: switchId, switch_port: values.switch_port,
            vlan: values.vlan, status: 'active', notes: `Dibuat dari work order ${s(locked.request_no)}`,
            created_by: a.nama, updated_by: a.nama, created_at: now, updated_at: now,
          };
          await this.prisma.dbInsert('inventory_network_points', pv);
          await this.core.audit(a, 'create_from_work_order', 'network_point', pointId, null, pv);
          values.point_id = pointId;
        }
        values.completed_at = now;
        const used: string[] = [];
        for (const part of parts) {
          if (!part || typeof part !== 'object') fail('Data material jaringan tidak valid.');
          const pObj = part as Record<string, any>;
          const itemId = s(pObj.item_id);
          const qty = invStockQty(pObj.quantity, 'Jumlah material', false);
          const stockItem = await this.prisma.dbOne('SELECT * FROM inventory_stock_items WHERE id = ? AND is_active = 1', [itemId]);
          if (!stockItem) fail('Pilih material aktif yang tersedia di stok.');
          const mov = await this.core.stockMove(token, {
            item_id: itemId, movement_date: todayStr(), quantity: qty, room_name: s(reqRoom.name),
            purpose: `Pemasangan jaringan ${s(locked.request_no)}: ${s(locked.reason)}`,
            reference_no: s(locked.request_no), notes: `Material work order jaringan ${s(locked.request_no)}`,
          }, 'issue');
          await this.prisma.dbInsert('inventory_network_request_materials', {
            id: invId('NMT'), request_id: id, stock_item_id: itemId, movement_id: mov.id,
            item_code: s(stockItem.item_code), item_name: s(stockItem.name), quantity: qty,
            unit: s(stockItem.unit), created_at: nowSql(),
          });
          used.push(`${s(stockItem.name)} ${qty} ${s(stockItem.unit)}`);
        }
        if (used.length) values.result = `${result}\nMaterial: ${used.join(', ')}`;
      }
      await this.prisma.dbUpdate('inventory_network_requests', values, 'id = ?', [id]);
      await this.core.audit(a, `work_order_${status}`, 'network_request', id, locked, values);
      return { id, status, point_id: s(values.point_id || locked.point_id) };
    });
  }

  async uploadNetworkFiles(token: unknown, rawEntityType: unknown, rawEntityId: unknown, files: unknown, rawFileKind: unknown = '', rawNotes: unknown = ''): Promise<Record<string, any>> {
    const a = await this.core.requireEditor(token);
    const entityType = s(rawEntityType);
    let entityId = s(rawEntityId);
    let fileKind = s(rawFileKind);
    if (entityType === 'topology') {
      entityId = 'main';
      fileKind = 'diagram';
    } else if (entityType === 'request') {
      const req = await this.prisma.dbOne('SELECT * FROM inventory_network_requests WHERE id = ?', [entityId]);
      if (!req) fail('Work order pemasangan tidak ditemukan.');
      if (!invInScope(a, s(req.room_name))) fail('Work order berada di luar unit tanggung jawab Anda.', 403);
      if (!['work_photo', 'connectivity_test', 'handover'].includes(fileKind)) fail('Jenis lampiran pekerjaan tidak valid.');
    } else {
      fail('Jenis lampiran jaringan tidak valid.');
    }
    if (!Array.isArray(files) || !files.length) fail('Pilih berkas yang akan diunggah.');
    if (files.length > 5) fail('Maksimal 5 berkas untuk setiap unggahan.');
    const cfg = await this.auth.getAppConfig();
    const out: Array<Record<string, any>> = [];
    for (const file of files) {
      const checked = await this.storage.compressImageIfNeeded(this.storage.checkBase64File(cfg, file));
      const stored = await this.storage.storeUploadedFile(`jaringan/${entityType}/${entityId}`, checked);
      const id = invId('NFI');
      const row = {
        id, entity_type: entityType, entity_id: entityId, file_kind: fileKind,
        file_id: stored.fileId, file_name: stored.nama, notes: cut(rawNotes, 300),
        created_by: a.nama, created_at: nowSql(),
      };
      await this.prisma.dbInsert('inventory_network_files', row);
      await this.core.audit(a, 'upload', 'network_file', id, null, row);
      out.push({ ...row, url: stored.url });
    }
    return { files: out };
  }

  async deleteNetworkFile(token: unknown, rawId: unknown): Promise<{ id: string }> {
    const a = await this.core.requireEditor(token);
    const id = s(rawId);
    const file = await this.prisma.dbOne('SELECT * FROM inventory_network_files WHERE id = ?', [id]);
    if (!file) fail('Lampiran jaringan tidak ditemukan.');
    if (s(file.entity_type) === 'request') {
      const req = await this.prisma.dbOne('SELECT room_name FROM inventory_network_requests WHERE id = ?', [file.entity_id]);
      if (req && !invInScope(a, s(req.room_name))) fail('Lampiran berada di luar unit tanggung jawab Anda.', 403);
    }
    await this.prisma.tx(async () => {
      await this.prisma.dbExec('DELETE FROM inventory_network_files WHERE id = ?', [id]);
      await this.storage.deleteStoredFile(file.file_id);
      await this.core.audit(a, 'delete', 'network_file', id, file, null);
    });
    return { id };
  }

  // ==================== PENGADAAN ====================
  async getProcurementData(token: unknown): Promise<Record<string, any>> {
    const a = await this.core.requireRole(token, ['admin', 'technician', 'head']);
    const isHead = a.inventoryRole === 'head';
    const scopeSql = isHead ? ' WHERE room_name = ?' : '';
    const scopeParams = isHead ? [a.inventoryScope] : [];

    const [requests, requirements, available, categories, locations, submitted, approved, processing] = await Promise.all([
      this.prisma.dbAll(
        `SELECT * FROM inventory_procurement_requests${scopeSql}
         ORDER BY FIELD(status,'submitted','approved','processing','received','rejected'), requested_at DESC LIMIT 500`,
        scopeParams,
      ),
      this.prisma.dbAll(
        `SELECT group_name, room_name, asset_type, SUM(quantity) AS required_quantity
         FROM inventory_procurement_requests
         WHERE status IN ('submitted','approved','processing','received')${isHead ? ' AND room_name = ?' : ''}
         GROUP BY group_name, room_name, asset_type`,
        scopeParams,
      ),
      this.prisma.dbAll(
        `SELECT group_name, room_name, asset_type, COUNT(*) AS available_quantity
         FROM inventory_assets WHERE status = 'active'${isHead ? ' AND room_name = ?' : ''}
         GROUP BY group_name, room_name, asset_type`,
        scopeParams,
      ),
      this.prisma.dbAll("SELECT name FROM inventory_master_data WHERE catalog_type = 'category' AND subtype IN ('hardware','network') AND is_active = 1 ORDER BY name"),
      this.prisma.dbAll(
        `SELECT l.name, l.subtype, p.name AS parent_name FROM inventory_master_data l
         LEFT JOIN inventory_master_data p ON p.id = l.parent_id AND p.catalog_type = 'location'
         WHERE l.catalog_type = 'location' AND l.is_active = 1
           AND l.subtype IN ('unit','instalasi','depo','gedung','ruangan')${isHead ? ' AND l.name = ?' : ''}
         ORDER BY l.subtype, l.name`,
        scopeParams,
      ),
      this.prisma.dbVal(`SELECT COUNT(*) FROM inventory_procurement_requests WHERE status = 'submitted'${isHead ? ' AND room_name = ?' : ''}`, scopeParams),
      this.prisma.dbVal(`SELECT COUNT(*) FROM inventory_procurement_requests WHERE status = 'approved'${isHead ? ' AND room_name = ?' : ''}`, scopeParams),
      this.prisma.dbVal(`SELECT COUNT(*) FROM inventory_procurement_requests WHERE status = 'processing'${isHead ? ' AND room_name = ?' : ''}`, scopeParams),
    ]);

    const availMap = new Map<string, number>();
    for (const r of available) availMap.set(JSON.stringify([s(r.group_name), s(r.room_name), s(r.asset_type)]), toInt(r.available_quantity));
    const summary = requirements.map((r) => {
      const key = JSON.stringify([s(r.group_name), s(r.room_name), s(r.asset_type)]);
      const avail = availMap.get(key) || 0;
      const req = toInt(r.required_quantity);
      return { ...r, required_quantity: req, available_quantity: avail, shortage: Math.max(0, req - avail) };
    });

    return {
      requests, availability: summary, categories, locations,
      summary: {
        submitted: toInt(submitted), approved: toInt(approved), processing: toInt(processing),
        shortage: summary.reduce((acc, x) => acc + x.shortage, 0),
      },
    };
  }

  async saveProcurementRequest(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const a = await this.core.requireRole(token, ['admin', 'technician', 'head']);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const roomName = cut(String(data.room_name ?? '').trim(), 150);
    const room = await this.prisma.dbOne(
      `SELECT l.name, p.name AS parent_name FROM inventory_master_data l
       LEFT JOIN inventory_master_data p ON p.id = l.parent_id AND p.catalog_type = 'location'
       WHERE l.catalog_type = 'location' AND l.subtype = 'ruangan' AND l.name = ? AND l.is_active = 1 LIMIT 1`,
      [roomName],
    );
    if (!room) fail('Pilih ruangan aktif dari Master Perangkat.');
    if (!invInScope(a, roomName)) fail('Anda hanya dapat mengusulkan kebutuhan untuk unit tanggung jawab Anda.', 403);
    let groupName = cut(String(data.group_name ?? '').trim(), 120);
    const roomRec = await this.prisma.dbOne('SELECT group_name FROM inventory_records WHERE room_name = ? ORDER BY year DESC LIMIT 1', [roomName]);
    if (a.inventoryRole === 'head' || !groupName) {
      groupName = roomRec ? cut(roomRec.group_name, 120) : cut(room.parent_name, 120);
    } else if (!(await this.prisma.dbOne("SELECT id FROM inventory_master_data WHERE catalog_type = 'location' AND subtype IN ('unit','instalasi','depo','gedung') AND name = ? AND is_active = 1 LIMIT 1", [groupName]))) {
      fail('Pilih unit aktif dari Master Perangkat.');
    }
    if (!groupName) fail('Unit / instalasi wajib ditentukan untuk rekap kebutuhan.');
    const assetType = cut(String(data.asset_type ?? '').trim(), 40);
    if (!assetType || !(await this.prisma.dbOne("SELECT id FROM inventory_master_data WHERE catalog_type = 'category' AND subtype IN ('hardware','network') AND name = ? AND is_active = 1 LIMIT 1", [assetType]))) {
      fail('Pilih kategori perangkat aktif dari Master Perangkat.');
    }
    const quantity = invUint(data.quantity ?? 0, 'Jumlah kebutuhan');
    if (quantity < 1 || quantity > 100000) fail('Jumlah kebutuhan harus antara 1 dan 100.000.');
    const reason = String(data.reason ?? '').trim();
    if (!reason || reason.length > 5000) fail('Alasan kebutuhan wajib diisi (maksimal 5.000 karakter).');
    const priority = s(data.priority || 'normal');
    if (!['low', 'normal', 'high', 'urgent'].includes(priority)) fail('Prioritas usulan tidak valid.');

    const id = invId('PRC');
    const now = nowSql();
    const requestNo = `PRC-${nowCompactStamp().slice(0, 6)}-${randomBytes(3).toString('hex').toUpperCase()}`;
    const after = {
      id, request_no: requestNo, group_name: groupName, room_name: roomName, asset_type: assetType,
      quantity, reason, priority, status: 'submitted', requested_by_id: a.id, requested_by: a.nama,
      requested_at: now, reviewed_by: '', reviewed_at: null, received_by: '', received_at: null,
      decision_note: '', updated_by: a.nama, updated_at: now,
    };
    await this.prisma.tx(async () => {
      await this.prisma.dbInsert('inventory_procurement_requests', after);
      await this.core.audit(a, 'submit', 'procurement', id, null, after);
    });
    return { id, request_no: requestNo, status: 'submitted' };
  }

  async transitionProcurementRequest(token: unknown, rawId: unknown, rawStatus: unknown, rawNote: unknown = ''): Promise<Record<string, any>> {
    const a = await this.core.requireRole(token, ['admin', 'technician']);
    const id = s(rawId);
    const status = s(rawStatus);
    const note = String(rawNote ?? '').trim();
    if (!['approved', 'processing', 'received', 'rejected'].includes(status)) fail('Status pengadaan tidak valid.');
    if (status === 'rejected' && !note) fail('Catatan wajib diisi saat usulan ditolak.');
    return this.prisma.tx(async () => {
      const req = await this.prisma.dbOne('SELECT * FROM inventory_procurement_requests WHERE id = ? FOR UPDATE', [id]);
      if (!req) fail('Usulan pengadaan tidak ditemukan.');
      const allowed: Record<string, string[]> = {
        submitted: ['approved', 'rejected'],
        approved: ['processing'],
        processing: ['received'],
      };
      if (!(allowed[s(req.status)] || []).includes(status)) fail('Perubahan status pengadaan tidak sesuai alur.');
      if (s(req.status) === 'submitted' && a.inventoryRole !== 'admin') {
        fail('Hanya Admin SIMRS yang dapat menyetujui atau menolak usulan.', 403);
      }
      const now = nowSql();
      const values: Record<string, unknown> = { status, decision_note: note, updated_by: a.nama, updated_at: now };
      if (['approved', 'rejected'].includes(status)) { values.reviewed_by = a.nama; values.reviewed_at = now; }
      if (status === 'received') { values.received_by = a.nama; values.received_at = now; }
      await this.prisma.dbUpdate('inventory_procurement_requests', values, 'id = ?', [id]);
      await this.core.audit(a, `procurement_${status}`, 'procurement', id, req, values);
      return { id, status };
    });
  }

  // ==================== PENGHAPUSAN ASET ====================
  async getDisposalData(token: unknown): Promise<Record<string, any>> {
    const a = await this.core.requireRole(token, ['admin', 'technician', 'head']);
    const isHead = a.inventoryRole === 'head';
    const scopeSql = isHead ? ' AND room_name = ?' : '';
    const scopeParams = isHead ? [a.inventoryScope] : [];

    const [assets, requests, files, conditions, pending, approved, disposed] = await Promise.all([
      this.prisma.dbAll(`SELECT * FROM inventory_assets WHERE status = 'active'${scopeSql} ORDER BY room_name, asset_code`, scopeParams),
      this.prisma.dbAll(
        `SELECT d.*, a.asset_code, a.asset_name, a.asset_type, a.group_name, a.room_name
         FROM inventory_disposal_requests d JOIN inventory_assets a ON a.id = d.asset_id
         WHERE 1 = 1${isHead ? ' AND a.room_name = ?' : ''}
         ORDER BY FIELD(d.status,'pending','approved','rejected'), d.requested_at DESC LIMIT 500`,
        scopeParams,
      ),
      this.prisma.dbAll(
        `SELECT f.*, a.room_name FROM inventory_disposal_files f
         JOIN inventory_disposal_requests d ON d.id = f.request_id
         JOIN inventory_assets a ON a.id = d.asset_id
         ${isHead ? 'WHERE a.room_name = ?' : ''} ORDER BY f.created_at DESC LIMIT 1000`,
        scopeParams,
      ),
      this.prisma.dbAll("SELECT name FROM inventory_master_data WHERE catalog_type = 'status' AND is_active = 1 ORDER BY name"),
      this.prisma.dbVal(`SELECT COUNT(*) FROM inventory_disposal_requests d JOIN inventory_assets a ON a.id = d.asset_id WHERE d.status = 'pending'${isHead ? ' AND a.room_name = ?' : ''}`, scopeParams),
      this.prisma.dbVal(`SELECT COUNT(*) FROM inventory_disposal_requests d JOIN inventory_assets a ON a.id = d.asset_id WHERE d.status = 'approved'${isHead ? ' AND a.room_name = ?' : ''}`, scopeParams),
      this.prisma.dbVal(`SELECT COUNT(*) FROM inventory_disposal_requests d JOIN inventory_assets a ON a.id = d.asset_id WHERE d.final_status = 'Dihapus'${isHead ? ' AND a.room_name = ?' : ''}`, scopeParams),
    ]);

    return {
      assets, requests,
      files: files.map((f) => ({ ...f, url: this.storage.fileUrl(s(f.file_id)) })),
      conditions,
      summary: { pending: toInt(pending), approved: toInt(approved), disposed: toInt(disposed) },
    };
  }

  async saveDisposalRequest(token: unknown, raw: unknown): Promise<Record<string, any>> {
    const a = await this.core.requireRole(token, ['admin', 'technician', 'head']);
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    const asset = await this.prisma.dbOne("SELECT * FROM inventory_assets WHERE id = ? AND status = 'active'", [s(data.asset_id)]);
    if (!asset) fail('Perangkat aktif tidak ditemukan.');
    invRequireAssetScope(a, asset);
    const reason = String(data.reason ?? '').trim();
    if (!reason || reason.length > 5000) fail('Alasan penghapusan wajib diisi (maksimal 5.000 karakter).');
    const condition = cut(String(data.condition_status ?? '').trim(), 30);
    if (!condition || !(await this.prisma.dbOne("SELECT id FROM inventory_master_data WHERE catalog_type = 'status' AND name = ? AND is_active = 1 LIMIT 1", [condition]))) {
      fail('Pilih kondisi aset dari Master Perangkat.');
    }
    const id = invId('DSP');
    const requestNo = `DSP-${nowCompactStamp().slice(0, 6)}-${randomBytes(3).toString('hex').toUpperCase()}`;
    const now = nowSql();
    const after = {
      id, request_no: requestNo, asset_id: s(asset.id), reason, condition_status: condition,
      status: 'pending', requested_by_id: a.id, requested_by: a.nama, requested_at: now,
      reviewed_by: '', reviewed_at: null, decision_note: '', final_status: '', updated_at: now,
    };
    await this.prisma.tx(async () => {
      const locked = await this.prisma.dbOne("SELECT id FROM inventory_assets WHERE id = ? AND status = 'active' FOR UPDATE", [asset.id]);
      if (!locked) fail('Aset sudah tidak aktif atau tidak tersedia.');
      if (await this.prisma.dbOne("SELECT id FROM inventory_disposal_requests WHERE asset_id = ? AND status = 'pending' LIMIT 1", [asset.id])) {
        fail('Usulan penghapusan untuk aset ini masih menunggu persetujuan.');
      }
      await this.prisma.dbInsert('inventory_disposal_requests', after);
      await this.core.audit(a, 'disposal_request', 'disposal', id, null, { ...after, asset_code: asset.asset_code });
    });
    return { id, request_no: requestNo, status: 'pending' };
  }

  async uploadDisposalFiles(token: unknown, rawRequestId: unknown, rawFileKind: unknown, files: unknown): Promise<Record<string, any>> {
    const a = await this.core.requireRole(token, ['admin', 'technician', 'head']);
    const id = s(rawRequestId);
    const fileKind = s(rawFileKind);
    if (!['photo', 'handover'].includes(fileKind)) fail('Jenis lampiran penghapusan tidak valid.');
    const req = await this.prisma.dbOne(
      'SELECT d.*, a.room_name FROM inventory_disposal_requests d JOIN inventory_assets a ON a.id = d.asset_id WHERE d.id = ?',
      [id],
    );
    if (!req || s(req.status) !== 'pending') fail('Usulan penghapusan tidak tersedia untuk lampiran.');
    if (!invInScope(a, s(req.room_name))) fail('Usulan berada di luar unit tanggung jawab Anda.', 403);
    if (!Array.isArray(files) || !files.length) fail('Pilih berkas yang akan diunggah.');
    if (files.length > 5) fail('Maksimal 5 berkas untuk setiap unggahan.');
    const existingCount = toInt(await this.prisma.dbVal('SELECT COUNT(*) FROM inventory_disposal_files WHERE request_id = ? AND file_kind = ?', [id, fileKind]));
    if (fileKind === 'handover' && existingCount > 0) fail('Berita acara sudah diunggah untuk usulan ini.');
    if (fileKind === 'photo' && existingCount + files.length > 5) fail('Maksimal 5 foto untuk setiap usulan.');
    const cfg = await this.auth.getAppConfig();
    const out: Array<Record<string, any>> = [];
    for (const file of files) {
      const checked = await this.storage.compressImageIfNeeded(this.storage.checkBase64File(cfg, file));
      if (fileKind === 'photo' && !checked.mime.startsWith('image/')) fail('Lampiran foto harus berupa berkas gambar.');
      if (fileKind === 'handover' && checked.mime !== 'application/pdf' && !checked.mime.startsWith('image/')) {
        fail('Berita acara harus berupa PDF atau hasil pindai gambar.');
      }
      const stored = await this.storage.storeUploadedFile(`penghapusan/${id}`, checked);
      const fileId = invId('DFI');
      const row = { id: fileId, request_id: id, file_kind: fileKind, file_id: stored.fileId, file_name: stored.nama, created_by: a.nama, created_at: nowSql() };
      await this.prisma.dbInsert('inventory_disposal_files', row);
      await this.core.audit(a, 'upload', 'disposal_file', fileId, null, row);
      out.push({ ...row, url: stored.url });
    }
    return { files: out };
  }

  async reviewDisposalRequest(token: unknown, rawId: unknown, rawDecision: unknown, rawNote: unknown = ''): Promise<Record<string, any>> {
    const a = await this.core.requireRole(token, ['admin']);
    const id = s(rawId);
    const decision = s(rawDecision);
    const note = String(rawNote ?? '').trim();
    if (!['approved', 'rejected'].includes(decision)) fail('Keputusan penghapusan tidak valid.');
    if (decision === 'rejected' && !note) fail('Catatan wajib diisi saat usulan ditolak.');
    return this.prisma.tx(async () => {
      const req = await this.prisma.dbOne('SELECT * FROM inventory_disposal_requests WHERE id = ? FOR UPDATE', [id]);
      if (!req || s(req.status) !== 'pending') fail('Usulan penghapusan tidak ditemukan atau sudah ditinjau.');
      const asset = await this.prisma.dbOne('SELECT * FROM inventory_assets WHERE id = ? FOR UPDATE', [req.asset_id]);
      if (!asset || s(asset.status) !== 'active') fail('Aset sudah tidak aktif atau tidak tersedia.');
      if (decision === 'approved') {
        const kinds = (await this.prisma.dbAll('SELECT DISTINCT file_kind FROM inventory_disposal_files WHERE request_id = ?', [id])).map((r) => s(r.file_kind));
        if (!kinds.includes('photo') || !kinds.includes('handover')) {
          fail('Lampirkan foto kondisi aset dan berita acara sebelum menyetujui penghapusan.');
        }
      }
      const now = nowSql();
      const finalStatus = decision === 'approved' ? 'Dihapus' : '';
      if (decision === 'approved') {
        await this.prisma.dbUpdate('inventory_assets', {
          status: 'archived', condition_status: finalStatus, archived_at: now, updated_by: a.nama, updated_at: now,
        }, 'id = ?', [asset.id]);
        await this.prisma.dbInsert('inventory_asset_history', {
          id: invId('HST'), asset_id: s(asset.id), event_type: 'note', event_date: todayStr(),
          description: `Aset dihapus melalui usulan ${s(req.request_no)}. Kondisi saat usulan: ${s(req.condition_status)}. Alasan: ${s(req.reason)}`,
          room_from: s(asset.room_name), room_to: '', cost: 0, created_by: a.nama, created_at: now,
        });
      }
      const values = { status: decision, reviewed_by: a.nama, reviewed_at: now, decision_note: note, final_status: finalStatus, updated_at: now };
      await this.prisma.dbUpdate('inventory_disposal_requests', values, 'id = ?', [id]);
      await this.core.audit(a, `disposal_${decision}`, 'disposal', id, req, { ...values, asset_code: asset.asset_code });
      return { id, status: decision, final_status: finalStatus };
    });
  }
}
