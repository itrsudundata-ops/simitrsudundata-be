export const TICKET_STATUSES = ['Open', 'In Progress', 'Pending', 'Selesai'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const PRIORITIES = ['Rendah', 'Sedang', 'Tinggi', 'Urgent'] as const;
export type TicketPriority = (typeof PRIORITIES)[number];

export const KPI_PERIOD_STATUSES = ['draft', 'active', 'closed'] as const;
export type KpiPeriodStatus = (typeof KPI_PERIOD_STATUSES)[number];

export const KPI_CALCULATION_TYPES = ['higher_better', 'lower_better'] as const;
export type KpiCalculationType = (typeof KPI_CALCULATION_TYPES)[number];

export const KPI_APPROVAL_STATUSES = ['draft', 'submitted', 'approved', 'rejected'] as const;
export type KpiApprovalStatus = (typeof KPI_APPROVAL_STATUSES)[number];

export const LOGBOOK_STATUSES = ['Progress', 'Done', 'Problem'] as const;
export type LogbookStatus = (typeof LOGBOOK_STATUSES)[number];

export const EVAL_PAHAM_OPTIONS = ['Ya', 'Sebagian', 'Tidak'] as const;
export type EvalPaham = (typeof EVAL_PAHAM_OPTIONS)[number];

export const EVAL_KEMAMPUAN_OPTIONS = ['Belum', 'Dasar', 'Cukup', 'Mahir'] as const;
export type EvalKemampuan = (typeof EVAL_KEMAMPUAN_OPTIONS)[number];

export const EVAL_INTERVAL_OPTIONS = [
  { value: '1_week', label: '1 minggu' },
  { value: '1_month', label: '1 bulan' },
  { value: '3_months', label: '3 bulan' },
  { value: '6_months', label: '6 bulan' },
  { value: '12_months', label: '12 bulan' },
] as const;

export const INVENTORY_ROLES = ['admin', 'technician', 'head', 'reporter', 'viewer'] as const;
export type InventoryRole = (typeof INVENTORY_ROLES)[number];

export const INVENTORY_TABS = [
  { id: 'dashboard', label: 'Dashboard', aclKey: 'inventory_dashboard.view' },
  { id: 'summary', label: 'Ringkasan Tahunan', aclKey: 'inventory_summary.view' },
  { id: 'assets', label: 'Aset per Unit', aclKey: 'inventory_assets.view' },
  { id: 'stock', label: 'Barang & Stok', aclKey: 'inventory_stock.view' },
  { id: 'maintenance', label: 'Maintenance', aclKey: 'inventory_maintenance.view' },
  { id: 'network', label: 'Jaringan', aclKey: 'inventory_network.view' },
  { id: 'procurement', label: 'Pengadaan', aclKey: 'inventory_procurement.view' },
  { id: 'disposal', label: 'Penghapusan Aset', aclKey: 'inventory_disposal.view' },
  { id: 'reports', label: 'Laporan', aclKey: 'inventory_reports.view' },
  { id: 'master', label: 'Master Perangkat', aclKey: 'inventory_master.view' },
  { id: 'governance', label: 'Usulan & Persetujuan', aclKey: 'inventory_governance.view' },
  { id: 'software', label: 'Perangkat Lunak & Lisensi', aclKey: 'inventory_software.view' },
  { id: 'access', label: 'Hak Akses', aclKey: 'inventory_access.view' },
  { id: 'audit', label: 'Audit & Backup', aclKey: 'inventory_audit.view' },
  { id: 'reporter', label: 'Pengajuan Saya', aclKey: 'inventory_reporter.view' },
] as const;

export type InventoryTabId = (typeof INVENTORY_TABS)[number]['id'];

export interface AclPermissionItem {
  key: string;
  label: string;
}

export interface AclCatalogGroup {
  id: string;
  label: string;
  permissions: AclPermissionItem[];
}

export const ACL_CATALOG: AclCatalogGroup[] = [
  {
    id: 'tickets',
    label: 'Manajemen Tiket',
    permissions: [
      { key: 'tickets.view', label: 'Lihat' },
      { key: 'tickets.create', label: 'Tambah' },
      { key: 'tickets.edit', label: 'Ubah / status / lampiran' },
      { key: 'tickets.delete', label: 'Hapus' },
      { key: 'tickets.export', label: 'Ekspor' },
    ],
  },
  {
    id: 'reports',
    label: 'Laporan & Statistik',
    permissions: [
      { key: 'reports.view', label: 'Lihat' },
      { key: 'reports.export', label: 'Ekspor' },
    ],
  },
  {
    id: 'reviews',
    label: 'Ulasan & Kepuasan',
    permissions: [
      { key: 'reviews.view', label: 'Lihat' },
      { key: 'reviews.export', label: 'Ekspor' },
    ],
  },
  {
    id: 'kpi',
    label: 'Modul KPI',
    permissions: [
      { key: 'kpi.view', label: 'Lihat' },
      { key: 'kpi.create', label: 'Input realisasi' },
      { key: 'kpi.edit', label: 'Ubah realisasi' },
      { key: 'kpi.delete', label: 'Hapus realisasi' },
      { key: 'kpi.approve', label: 'Setujui / tolak' },
    ],
  },
  {
    id: 'workspace',
    label: 'Workspace IT',
    permissions: [
      { key: 'workspace.view', label: 'Lihat' },
      { key: 'workspace.create', label: 'Tambah' },
      { key: 'workspace.edit', label: 'Ubah' },
      { key: 'workspace.delete', label: 'Hapus' },
    ],
  },
  {
    id: 'inventory',
    label: 'Manajemen Inventaris',
    permissions: [
      { key: 'inventory.view', label: 'Lihat semua menu' },
      { key: 'inventory_dashboard.view', label: 'Menu: Dashboard' },
      { key: 'inventory_summary.view', label: 'Menu: Ringkasan Tahunan' },
      { key: 'inventory_assets.view', label: 'Menu: Aset per Unit' },
      { key: 'inventory_stock.view', label: 'Menu: Barang & Stok' },
      { key: 'inventory_maintenance.view', label: 'Menu: Maintenance' },
      { key: 'inventory_network.view', label: 'Menu: Jaringan' },
      { key: 'inventory_procurement.view', label: 'Menu: Pengadaan' },
      { key: 'inventory_disposal.view', label: 'Menu: Penghapusan Aset' },
      { key: 'inventory_reports.view', label: 'Menu: Laporan' },
      { key: 'inventory_master.view', label: 'Menu: Master Perangkat' },
      { key: 'inventory_governance.view', label: 'Menu: Usulan & Persetujuan' },
      { key: 'inventory_software.view', label: 'Menu: Perangkat Lunak & Lisensi' },
      { key: 'inventory_access.view', label: 'Menu: Hak Akses Inventaris' },
      { key: 'inventory_audit.view', label: 'Menu: Audit & Backup' },
      { key: 'inventory_reporter.view', label: 'Peran Pelapor: Lihat pengajuan sendiri' },
      { key: 'inventory_reporter.create', label: 'Peran Pelapor: Buat tiket / permintaan' },
      { key: 'inventory.create', label: 'Tambah / impor' },
      { key: 'inventory.edit', label: 'Ubah' },
      { key: 'inventory.delete', label: 'Hapus / arsip' },
      { key: 'inventory.export', label: 'Ekspor laporan' },
      { key: 'inventory.approve', label: 'Verifikasi / persetujuan' },
    ],
  },
  {
    id: 'logbook',
    label: 'Logbook Harian',
    permissions: [
      { key: 'logbook.view', label: 'Lihat' },
      { key: 'logbook.create', label: 'Tambah' },
      { key: 'logbook.edit', label: 'Ubah / lampiran' },
      { key: 'logbook.delete', label: 'Hapus' },
      { key: 'logbook.export', label: 'Ekspor' },
    ],
  },
  {
    id: 'evaluation',
    label: 'Evaluasi Modul',
    permissions: [
      { key: 'evaluation.view', label: 'Lihat' },
      { key: 'evaluation.create', label: 'Tambah penilaian' },
      { key: 'evaluation.edit', label: 'Ubah checklist / penilaian' },
      { key: 'evaluation.delete', label: 'Hapus penilaian' },
      { key: 'evaluation.export', label: 'Ekspor laporan' },
    ],
  },
];

export type SidebarSectionKey = 'ops' | 'hardware' | 'network' | 'reports' | 'admin';

export interface RolePreset {
  role: string;
  group: 'Sistem' | 'Tim IT' | 'Pimpinan & Unit' | 'Legacy';
  icon: string;
  description: string;
  recommendedInventoryRole: InventoryRole;
  sidebarOrder: SidebarSectionKey[];
  permissions: string[];
}

export const ROLE_PRESETS: RolePreset[] = [
  {
    role: 'Admin',
    group: 'Sistem',
    icon: '👑',
    description: 'Akses penuh seluruh modul, Master Data, ACL, Telegram, Audit Log & Backup.',
    recommendedInventoryRole: 'admin',
    sidebarOrder: ['ops', 'hardware', 'network', 'reports', 'admin'],
    permissions: [], // Admin always resolves to all permissions
  },
  {
    role: 'IT Developer',
    group: 'Tim IT',
    icon: '💻',
    description: 'Pengembangan sistem, tiket bug/fitur, Workspace IT, KB/SOP, Logbook & Evaluasi.',
    recommendedInventoryRole: 'viewer',
    sidebarOrder: ['ops', 'reports', 'hardware', 'network', 'admin'],
    permissions: [
      'tickets.view', 'tickets.create', 'tickets.edit', 'tickets.export',
      'workspace.view', 'workspace.create', 'workspace.edit',
      'logbook.view', 'logbook.create', 'logbook.edit', 'logbook.export',
      'evaluation.view', 'evaluation.create', 'evaluation.edit', 'evaluation.export',
      'kpi.view', 'kpi.create', 'kpi.edit',
      'reports.view', 'reviews.view',
      'inventory_dashboard.view', 'inventory_assets.view', 'inventory_software.view', 'inventory_network.view',
    ],
  },
  {
    role: 'IT Implementor',
    group: 'Tim IT',
    icon: '🧩',
    description: 'Pendampingan unit, Evaluasi Modul SIMRS, Knowledge Base/SOP, Logbook & Tiket.',
    recommendedInventoryRole: 'viewer',
    sidebarOrder: ['ops', 'reports', 'hardware', 'network', 'admin'],
    permissions: [
      'tickets.view', 'tickets.create', 'tickets.edit', 'tickets.export',
      'workspace.view', 'workspace.create', 'workspace.edit',
      'logbook.view', 'logbook.create', 'logbook.edit', 'logbook.export',
      'evaluation.view', 'evaluation.create', 'evaluation.edit', 'evaluation.delete', 'evaluation.export',
      'kpi.view', 'kpi.create', 'kpi.edit',
      'reports.view', 'reports.export', 'reviews.view', 'reviews.export',
      'inventory_dashboard.view', 'inventory_assets.view',
    ],
  },
  {
    role: 'IT Support',
    group: 'Tim IT',
    icon: '🎧',
    description: 'Helpdesk garda depan: Tiket, Monitor Real-time, Workspace IT, Logbook & KB/SOP.',
    recommendedInventoryRole: 'technician',
    sidebarOrder: ['ops', 'hardware', 'network', 'reports', 'admin'],
    permissions: [
      'tickets.view', 'tickets.create', 'tickets.edit', 'tickets.export',
      'workspace.view', 'workspace.create', 'workspace.edit',
      'logbook.view', 'logbook.create', 'logbook.edit', 'logbook.export',
      'reviews.view', 'kpi.view', 'kpi.create', 'kpi.edit',
      'evaluation.view', 'inventory_dashboard.view', 'inventory_assets.view', 'inventory_maintenance.view',
      'inventory.create',
    ],
  },
  {
    role: 'IT Hardware',
    group: 'Tim IT',
    icon: '🛠',
    description: 'Pengelolaan perangkat keras, PC, printer, stok sparepart, maintenance & pengadaan.',
    recommendedInventoryRole: 'technician',
    sidebarOrder: ['hardware', 'ops', 'network', 'reports', 'admin'],
    permissions: [
      'inventory_dashboard.view', 'inventory_summary.view', 'inventory_assets.view',
      'inventory_stock.view', 'inventory_maintenance.view', 'inventory_procurement.view',
      'inventory_disposal.view', 'inventory_reports.view', 'inventory_master.view',
      'inventory.create', 'inventory.edit', 'inventory.export',
      'tickets.view', 'tickets.create', 'tickets.edit',
      'logbook.view', 'logbook.create', 'logbook.edit', 'logbook.export',
      'kpi.view', 'kpi.create', 'kpi.edit',
    ],
  },
  {
    role: 'IT Jaringan',
    group: 'Tim IT',
    icon: '🌐',
    description: 'Pengelolaan perangkat jaringan, titik/port LAN, IPAM, insiden & work order jaringan.',
    recommendedInventoryRole: 'technician',
    sidebarOrder: ['network', 'hardware', 'ops', 'reports', 'admin'],
    permissions: [
      'inventory_dashboard.view', 'inventory_summary.view', 'inventory_assets.view',
      'inventory_stock.view', 'inventory_maintenance.view', 'inventory_network.view',
      'inventory_reports.view', 'inventory.create', 'inventory.edit', 'inventory.export',
      'tickets.view', 'tickets.create', 'tickets.edit',
      'logbook.view', 'logbook.create', 'logbook.edit', 'logbook.export',
      'kpi.view', 'kpi.create', 'kpi.edit',
    ],
  },
  {
    role: 'Kepala Ruangan',
    group: 'Pimpinan & Unit',
    icon: '🏥',
    description: 'Verifikasi aset & pengajuan kerusakan/jaringan pada ruang lingkup unitnya.',
    recommendedInventoryRole: 'head',
    sidebarOrder: ['hardware', 'ops', 'reports', 'network', 'admin'],
    permissions: [
      'inventory_dashboard.view', 'inventory_assets.view',
      'inventory_reporter.view', 'inventory_reporter.create',
      'tickets.view', 'tickets.create',
      'reviews.view', 'evaluation.view', 'kpi.view',
    ],
  },
  {
    role: 'Kepala Tim',
    group: 'Pimpinan & Unit',
    icon: '📋',
    description: 'Koordinator shift/SLA, review & persetujuan KPI tim, laporan & pengawasan tiket.',
    recommendedInventoryRole: 'technician',
    sidebarOrder: ['reports', 'ops', 'hardware', 'network', 'admin'],
    permissions: [
      'tickets.view', 'tickets.create', 'tickets.edit', 'tickets.export',
      'reports.view', 'reports.export',
      'reviews.view', 'reviews.export',
      'kpi.view', 'kpi.create', 'kpi.edit', 'kpi.approve',
      'workspace.view', 'logbook.view', 'logbook.export',
      'evaluation.view', 'evaluation.export',
      'inventory.view', 'inventory.export', 'inventory.approve',
    ],
  },
  {
    role: 'Kepala Bidang',
    group: 'Pimpinan & Unit',
    icon: '🏛',
    description: 'Akses eksekutif: Dashboard Direksi, Laporan, Ulasan, Persetujuan KPI & Pengawasan Aset.',
    recommendedInventoryRole: 'viewer',
    sidebarOrder: ['reports', 'hardware', 'network', 'ops', 'admin'],
    permissions: [
      'reports.view', 'reports.export',
      'reviews.view', 'reviews.export',
      'kpi.view', 'kpi.approve',
      'evaluation.view', 'evaluation.export',
      'tickets.view',
      'inventory_dashboard.view', 'inventory_summary.view', 'inventory_reports.view', 'inventory_governance.view',
      'inventory.export', 'inventory.approve',
    ],
  },
];

export const ALL_ROLE_NAMES: string[] = [
  ...ROLE_PRESETS.map((r) => r.role),
  'Petugas',
  'Viewer',
];

export function findRolePreset(role: string | undefined): RolePreset | undefined {
  const target = (role || '').trim().toLowerCase();
  return ROLE_PRESETS.find((r) => r.role.toLowerCase() === target);
}

export function aclAllPermissions(): string[] {
  const keys: string[] = [];
  for (const group of ACL_CATALOG) {
    for (const p of group.permissions) {
      keys.push(p.key);
    }
  }
  return keys;
}

export function aclAllRoleDefaults(): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const p of ROLE_PRESETS) {
    map[p.role] = p.role === 'Admin' ? aclAllPermissions() : Array.from(new Set(p.permissions));
  }
  map.Petugas = aclDefaultPermissions('Petugas');
  map.Viewer = aclDefaultPermissions('Viewer');
  return map;
}

export function aclDefaultPermissions(role: string): string[] {
  const normalized = (role || '').trim().toLowerCase();
  if (normalized === 'admin') {
    return aclAllPermissions();
  }
  const preset = findRolePreset(role);
  if (preset && preset.permissions.length > 0) {
    return Array.from(new Set(preset.permissions));
  }
  const permissions: string[] = ACL_CATALOG.map((g) => `${g.id}.view`);
  permissions.push(
    'reports.export',
    'reviews.export',
    'inventory.export',
    'logbook.export',
    'evaluation.export',
  );
  if (normalized !== 'viewer') {
    permissions.push(
      'tickets.create',
      'tickets.edit',
      'tickets.delete',
      'tickets.export',
      'kpi.create',
      'kpi.edit',
      'workspace.create',
      'workspace.edit',
      'workspace.delete',
      'inventory.create',
      'inventory.edit',
      'inventory.delete',
      'logbook.create',
      'logbook.edit',
      'logbook.delete',
      'evaluation.create',
      'evaluation.edit',
      'evaluation.delete',
    );
  }
  return Array.from(new Set(permissions));
}

export function aclValidatePermissions(input: unknown): string[] {
  if (!Array.isArray(input)) {
    throw new Error('Daftar hak akses tidak valid.');
  }
  const allowed = new Set(aclAllPermissions());
  const out: string[] = [];
  for (const raw of input) {
    const key = String(raw ?? '').trim();
    if (!allowed.has(key)) {
      throw new Error(`Hak akses "${key}" tidak valid.`);
    }
    out.push(key);
    const parts = key.split('.');
    if (parts.length === 2 && parts[1] !== 'view') {
      const viewKey = `${parts[0]}.view`;
      if (allowed.has(viewKey)) {
        out.push(viewKey);
      }
    }
  }
  return Array.from(new Set(out));
}

export function inventoryTabViewKey(tab: string): string {
  const found = INVENTORY_TABS.find((t) => t.id === tab);
  return found ? found.aclKey : 'inventory.view';
}

export function aclCanUser(
  role: string | undefined,
  permissions: string[] | undefined,
  permission: string,
): boolean {
  if ((role || '').trim().toLowerCase() === 'admin') return true;
  const list = permissions || [];
  if (list.includes(permission)) return true;
  if (permission.startsWith('inventory_') && permission.endsWith('.view')) {
    if (permission !== 'inventory_reporter.view' && list.includes('inventory.view')) {
      return true;
    }
  }
  return false;
}

export function canAccessAnyInventoryMenu(
  role: string | undefined,
  permissions: string[] | undefined,
): boolean {
  if ((role || '').trim().toLowerCase() === 'admin') return true;
  const list = permissions || [];
  if (list.includes('inventory.view')) return true;
  return INVENTORY_TABS.some((t) => list.includes(t.aclKey));
}

export interface SessionUserDto {
  id: string;
  username: string;
  nama: string;
  role: string;
  unit: string;
  status: string;
  foto: string;
  permissions: string[];
  inventoryRole?: InventoryRole;
  inventoryScope?: string;
}

export interface CategoryOptionDto {
  parentId: number;
  parent: string;
  id: number;
  sub: string;
  label: string;
}

export interface CategoryTreeNodeDto {
  id: number;
  nilai: string;
  children: CategoryOptionDto[];
}

export interface RoomRefDto {
  kode: string;
  nama: string;
  aktif: boolean;
}

export interface AppRefsDto {
  status: string[];
  prioritas: string[];
  kategori: string[];
  kategoriOptions: CategoryOptionDto[];
  kategoriTree: CategoryTreeNodeDto[];
  modul: string[];
  petugas: string[];
  ruangan: RoomRefDto[];
}

export interface TicketDto {
  noTiket: string;
  tglLapor: string;
  jamLapor: string;
  ruangan: string;
  pelapor: string;
  modul: string;
  kategoriInduk: string;
  kategoriSub: string;
  kategori: string;
  deskripsi: string;
  tindakan: string;
  prioritas: string;
  status: string;
  tglSelesai: string;
  jamSelesai: string;
  durasiJam: number | null;
  petugas: string;
  petugasLain: string;
  catatan: string;
  jumlahBukti: number;
  folderUrl: string;
  kontak: string;
  sumber: string;
  rating: number;
  ulasan: string;
  waktuUlasan: string;
  picGroupId: number;
  picGroupName: string;
}

export interface LiveTicketDto {
  noTiket: string;
  tglLapor: string;
  jamLapor: string;
  ruangan: string;
  kategori: string;
  deskripsi: string;
  prioritas: string;
  status: string;
  tglSelesai: string;
  jamSelesai: string;
  petugas: string;
}

export function calcKpiAchievement(
  type: string,
  target: number,
  actual: number,
  weight: number,
  cap: number,
): { ach: number; score: number } {
  let ach = 0;
  if (type === 'lower_better') {
    if (actual <= 0) {
      ach = target <= 0 ? 100 : cap > 0 ? cap : 100;
    } else if (target <= 0) {
      ach = 0;
    } else {
      ach = (target / actual) * 100;
    }
  } else {
    ach = target > 0 ? (actual / target) * 100 : 0;
  }
  if (!Number.isFinite(ach) || ach < 0) ach = 0;
  if (cap > 0 && ach > cap) ach = cap;
  const roundedAch = Math.round(ach * 100) / 100;
  const roundedScore = Math.round((roundedAch / 100) * weight * 100) / 100;
  return { ach: roundedAch, score: roundedScore };
}
