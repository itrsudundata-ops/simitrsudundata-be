import { randomBytes } from 'node:crypto';
import * as net from 'node:net';
import type { SessionUserDto } from '@simita/shared';
import { fail } from '../../common/app-error';
import { s } from '../../common/helpers';

export interface InventoryActor extends SessionUserDto {
  inventoryRole: 'admin' | 'technician' | 'head' | 'reporter' | 'viewer';
  inventoryScope: string;
}

export const INVENTORY_MASTER_TYPES: Record<string, [string, string[]]> = {
  location: ['Lokasi', ['unit', 'instalasi', 'ruangan', 'depo', 'gedung', 'lantai']],
  category: ['Kategori aset', ['hardware', 'network']],
  brand: ['Merek', ['']],
  model: ['Model', ['']],
  vendor: ['Vendor / pemasok', ['']],
  status: ['Status aset', ['']],
};

export function invId(prefix = 'INV'): string {
  return `${prefix}-${randomBytes(6).toString('hex').toUpperCase()}`;
}

export function invDate(value: unknown, label: string): string | null {
  const x = s(value);
  if (!x) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(x);
  if (!m) fail(`${label} tidak valid.`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== mo ||
    dt.getUTCDate() !== d
  ) {
    fail(`${label} tidak valid.`);
  }
  return x;
}

export function invDatetime(value: unknown, label: string): string {
  const x = s(value).replace('T', ' ');
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(x);
  if (!m) fail(`${label} tidak valid.`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const sec = Number(m[6] || 0);
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== mo ||
    dt.getUTCDate() !== d ||
    h > 23 ||
    mi > 59 ||
    sec > 59
  ) {
    fail(`${label} tidak valid.`);
  }
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${String(sec).padStart(2, '0')}`;
}

export function invYear(value: unknown): number {
  const x = s(value);
  if (!/^\d{4}$/.test(x)) fail('Tahun inventaris harus antara 2000 dan 2100.');
  const y = Number(x);
  if (y < 2000 || y > 2100) fail('Tahun inventaris harus antara 2000 dan 2100.');
  return y;
}

export function invUint(value: unknown, label: string): number {
  if (value === null || value === undefined || value === '') return 0;
  const x = s(value);
  if (!/^\d+$/.test(x)) {
    fail(`${label} harus berupa bilangan bulat antara 0 dan 1.000.000.`);
  }
  const n = Number(x);
  if (!Number.isSafeInteger(n) || n < 0 || n > 1_000_000) {
    fail(`${label} harus berupa bilangan bulat antara 0 dan 1.000.000.`);
  }
  return n;
}

export function invStockQty(
  value: unknown,
  label: string,
  allowZero = true,
): string {
  const x = s(value).replace(',', '.');
  if (!/^\d{1,11}(?:\.\d{1,3})?$/.test(x)) {
    fail(`${label} harus berupa angka dengan maksimal tiga angka desimal.`);
  }
  const [whole, frac = ''] = x.split('.');
  const fracPadded = frac.padEnd(3, '0');
  const milli = Number(whole) * 1000 + Number(fracPadded);
  if (!allowZero && milli < 1) {
    fail(`${label} harus lebih besar dari nol.`);
  }
  return `${Number(whole)}.${fracPadded}`;
}

export function invStockMilli(value: unknown): number {
  const x = s(value).replace(',', '.');
  const [whole = '0', frac = ''] = x.split('.');
  return Number(whole) * 1000 + Number(frac.slice(0, 3).padEnd(3, '0'));
}

export function invMilliToQty(milli: number): string {
  const whole = Math.trunc(milli / 1000);
  const rem = Math.abs(milli % 1000);
  return `${whole}.${String(rem).padStart(3, '0')}`;
}

export function invMoney(value: unknown, label = 'Harga satuan'): string {
  const x = s(value).replace(',', '.');
  if (x === '') return '0.00';
  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(x)) fail(`${label} tidak valid.`);
  const [whole, frac = ''] = x.split('.');
  return `${Number(whole)}.${frac.padEnd(2, '0')}`;
}

export function invInScope(actor: InventoryActor, room: string): boolean {
  return (
    actor.inventoryRole === 'admin' ||
    actor.inventoryRole === 'technician' ||
    (actor.inventoryRole === 'head' &&
      actor.inventoryScope !== '' &&
      actor.inventoryScope === room)
  );
}

export function invRequireAssetScope(
  actor: InventoryActor,
  asset: Record<string, any>,
): void {
  if (!invInScope(actor, s(asset.room_name))) {
    fail(
      'Akses ditolak: perangkat berada di luar unit yang menjadi tanggung jawab Anda.',
      403,
    );
  }
}

export function invIsValidIp(ip: string): boolean {
  return net.isIP(ip) !== 0;
}

function ipv4ToBigInt(ip: string): bigint {
  const parts = ip.split('.').map(Number);
  return parts.reduce((acc, p) => (acc << 8n) | BigInt(p), 0n);
}

function ipv6ToBigInt(ip: string): bigint {
  let parts = ip.split('::');
  let head: string[] = parts[0] ? parts[0].split(':') : [];
  let tail: string[] = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
  // Handle IPv4-mapped IPv6 if present
  const expandLast = (arr: string[]): string[] => {
    const last = arr[arr.length - 1];
    if (last && last.includes('.')) {
      const oct = last.split('.').map(Number);
      arr.pop();
      arr.push(((oct[0] << 8) | oct[1]).toString(16));
      arr.push(((oct[2] << 8) | oct[3]).toString(16));
    }
    return arr;
  };
  head = expandLast(head);
  tail = expandLast(tail);
  const missing = 8 - head.length - tail.length;
  const full = [...head, ...Array(Math.max(0, missing)).fill('0'), ...tail];
  return full.reduce((acc, h) => (acc << 16n) | BigInt(parseInt(h || '0', 16)), 0n);
}

export function invIpInSubnet(ip: string, subnet: string): boolean {
  const parts = subnet.trim().split('/');
  if (parts.length !== 2 || !/^\d+$/.test(parts[1])) return false;
  const ipVer = net.isIP(ip);
  const netVer = net.isIP(parts[0]);
  if (ipVer === 0 || ipVer !== netVer) return false;
  const prefix = Number(parts[1]);
  const bits = ipVer === 4 ? 32 : 128;
  if (prefix < 0 || prefix > bits) return false;

  const ipVal = ipVer === 4 ? ipv4ToBigInt(ip) : ipv6ToBigInt(ip);
  const netVal = netVer === 4 ? ipv4ToBigInt(parts[0]) : ipv6ToBigInt(parts[0]);
  const hostBits = BigInt(bits - prefix);
  if (hostBits > 0n) {
    if ((ipVal >> hostBits) !== (netVal >> hostBits)) return false;
  } else {
    if (ipVal !== netVal) return false;
  }

  if (ipVer === 4 && prefix <= 30) {
    const hostMask = (1n << hostBits) - 1n;
    const hostPart = ipVal & hostMask;
    if (hostPart === 0n || hostPart === hostMask) return false;
  }
  return true;
}

export function invSubnetUsable(subnet: string): number | null {
  const parts = subnet.trim().split('/');
  if (parts.length !== 2 || !/^\d+$/.test(parts[1])) return null;
  if (net.isIP(parts[0]) !== 4) return null;
  const prefix = Number(parts[1]);
  if (prefix < 0 || prefix > 32) return null;
  const total = Math.pow(2, 32 - prefix);
  return prefix <= 30 ? Math.max(0, total - 2) : total;
}
