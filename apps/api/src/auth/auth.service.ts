import { Injectable } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import {
  ACL_CATALOG,
  aclAllPermissions,
  aclCanUser,
  aclDefaultPermissions,
  aclValidatePermissions,
  inventoryTabViewKey,
  type AppRefsDto,
  type CategoryOptionDto,
  type CategoryTreeNodeDto,
  type InventoryRole,
  type RoomRefDto,
  type SessionUserDto,
} from '@simita/shared';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { AuditService } from '../security/audit.service';
import { TotpService } from '../security/totp.service';
import { AppError, fail } from '../common/app-error';
import { getRequestContext } from '../common/request-context';
import {
  fmtDate,
  futureSql,
  nowSql,
  randomHex,
  s,
  todayStr,
  toInt,
} from '../common/helpers';
import { setRequestUser } from '../common/request-context';

export function normalizeBcryptHash(hash: string): string {
  if (hash.startsWith('$2y$')) {
    return '$2b$' + hash.slice(4);
  }
  return hash;
}

export function verifyPasswordHash(plain: string, stored: string): boolean {
  if (!stored) return false;
  if (
    stored.startsWith('$2y$') ||
    stored.startsWith('$2a$') ||
    stored.startsWith('$2b$')
  ) {
    return bcrypt.compareSync(plain, normalizeBcryptHash(stored));
  }
  return false;
}

export function hashPassword(plain: string): string {
  return bcrypt.hashSync(plain, 10);
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly totp: TotpService,
  ) {}

  async getAppConfig(): Promise<Record<string, string>> {
    const rows = await this.prisma.dbAll('SELECT k, v FROM app_config');
    const cfg: Record<string, string> = {};
    for (const r of rows) {
      cfg[s(r.k)] = String(r.v ?? '');
    }
    return cfg;
  }

  async getRefs(): Promise<AppRefsDto> {
    const refs: AppRefsDto = {
      status: [],
      prioritas: [],
      kategori: [],
      kategoriOptions: [],
      kategoriTree: [],
      modul: [],
      petugas: [],
      ruangan: [],
    };

    const rows = await this.prisma.dbAll(
      'SELECT id, jenis, nilai, parent_id FROM app_refs ORDER BY urutan ASC, id ASC',
    );
    const categoryRows: Array<Record<string, any>> = [];
    for (const r of rows) {
      const jenis = s(r.jenis);
      if (jenis === 'kategori') {
        categoryRows.push(r);
      } else if (
        jenis === 'status' ||
        jenis === 'prioritas' ||
        jenis === 'modul' ||
        jenis === 'petugas'
      ) {
        refs[jenis].push(s(r.nilai));
      }
    }

    const categoryParents = new Map<number, CategoryTreeNodeDto>();
    for (const r of categoryRows) {
      if (r.parent_id === null || r.parent_id === undefined) {
        const pid = toInt(r.id);
        categoryParents.set(pid, {
          id: pid,
          nilai: s(r.nilai),
          children: [],
        });
      }
    }

    for (const r of categoryRows) {
      if (r.parent_id === null || r.parent_id === undefined) continue;
      const parent = categoryParents.get(toInt(r.parent_id));
      if (!parent) continue;
      const sub = s(r.nilai);
      const label = `${parent.nilai} — ${sub}`;
      const opt: CategoryOptionDto = {
        parentId: parent.id,
        parent: parent.nilai,
        id: toInt(r.id),
        sub,
        label,
      };
      parent.children.push(opt);
      refs.kategoriOptions.push(opt);
      refs.kategori.push(label);
    }

    for (const parent of categoryParents.values()) {
      refs.kategoriTree.push(parent);
    }

    const roomRows = await this.prisma.dbAll(
      'SELECT kode, nama, status FROM ruangan ORDER BY id ASC',
    );
    const ruangan: RoomRefDto[] = roomRows.map((r) => ({
      kode: s(r.kode),
      nama: s(r.nama),
      aktif: s(r.status) !== 'Nonaktif',
    }));
    refs.ruangan = ruangan;

    return refs;
  }

  async aclPermissionsForUser(userId: string, role: string): Promise<string[]> {
    if (role.trim().toLowerCase() === 'admin') {
      return aclAllPermissions();
    }
    const row = await this.prisma.dbOne(
      'SELECT permissions_json FROM user_acl WHERE user_id = ?',
      [userId],
    );
    if (!row) {
      return aclDefaultPermissions(role);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(row.permissions_json || '[]'));
    } catch {
      fail('Data ACL pengguna tidak valid.');
    }
    try {
      return aclValidatePermissions(parsed);
    } catch (err) {
      fail((err as Error).message);
    }
  }

  aclCan(user: { role?: string; permissions?: string[] }, permission: string): boolean {
    return aclCanUser(user.role, user.permissions, permission);
  }

  aclRequireUser<T extends { role?: string; permissions?: string[] }>(
    user: T,
    permission: string,
  ): T {
    if (!this.aclCan(user, permission)) {
      fail(`Akses ditolak: izin "${permission}" tidak diberikan.`);
    }
    return user;
  }

  async aclRequire(token: unknown, permission: string): Promise<SessionUserDto> {
    const user = await this.getSessionUser(token);
    return this.aclRequireUser(user, permission);
  }

  private async saveUserAcl(userId: string, permissions: string[]): Promise<void> {
    await this.prisma.dbExec(
      `INSERT INTO user_acl (user_id, permissions_json, updated_at) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE permissions_json = VALUES(permissions_json), updated_at = VALUES(updated_at)`,
      [userId, JSON.stringify(permissions), nowSql()],
    );
  }

  async newSession(username: string): Promise<string> {
    const token = randomHex(32);
    const ttl = this.storage.sessionTtl();
    const exp = futureSql(Math.max(60, ttl));
    await this.prisma.dbExec('DELETE FROM user_sessions WHERE expires_at < ?', [nowSql()]);
    await this.prisma.dbExec(
      'INSERT INTO user_sessions (token, username, expires_at) VALUES (?, ?, ?)',
      [token, username, exp],
    );
    return token;
  }

  async logoutUser(token: unknown): Promise<{ ok: true }> {
    const t = s(token);
    if (t) {
      await this.prisma.dbExec('DELETE FROM user_sessions WHERE token = ?', [t]);
    }
    return { ok: true };
  }

  async findUserByName(uname: string): Promise<SessionUserDto | null> {
    const r = await this.prisma.dbOne(
      'SELECT id, username, nama, role, unit, status, foto FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1',
      [uname.trim()],
    );
    if (!r) return null;
    const id = s(r.id);
    const role = s(r.role) || 'Petugas';
    const permissions = await this.aclPermissionsForUser(id, role);
    const invAssign = await this.prisma.dbOne(
      'SELECT inventory_role, unit_scope FROM inventory_role_assignments WHERE user_id = ?',
      [id],
    );
    let inventoryRole: InventoryRole =
      role.toLowerCase() === 'admin' ? 'admin' : 'viewer';
    let inventoryScope = '';
    if (invAssign && inventoryRole !== 'admin') {
      inventoryRole = (s(invAssign.inventory_role) as InventoryRole) || 'viewer';
      inventoryScope = s(invAssign.unit_scope);
    }

    return {
      id,
      username: s(r.username),
      nama: s(r.nama) || s(r.username),
      role,
      unit: s(r.unit),
      status: s(r.status) || 'Aktif',
      foto: String(r.foto ?? ''),
      permissions,
      inventoryRole,
      inventoryScope,
    };
  }

  async getSessionUser(token: unknown): Promise<SessionUserDto> {
    const err = 'Sesi berakhir. Silakan login kembali.';
    const t = s(token);
    if (!t) fail(err, 401);
    const sess = await this.prisma.dbOne(
      'SELECT username FROM user_sessions WHERE token = ? AND expires_at >= ? LIMIT 1',
      [t, nowSql()],
    );
    if (!sess) fail(err, 401);
    const user = await this.findUserByName(s(sess.username));
    if (!user || user.status !== 'Aktif') fail(err, 401);
    setRequestUser(user);
    return user;
  }

  async requireAdmin(token: unknown): Promise<SessionUserDto> {
    const u = await this.getSessionUser(token);
    if (u.role.toLowerCase() !== 'admin') {
      fail('Akses ditolak: fitur ini hanya untuk Administrator.', 403);
    }
    return u;
  }

  private async checkLoginRateLimit(key: string, max: number, ttlSec: number): Promise<boolean> {
    const k = `rl_auth_${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
    const now = nowSql();
    const row = await this.prisma.dbOne('SELECT hits, expires_at FROM rate_limits WHERE rl_key = ?', [k]);
    if (!row || s(row.expires_at) < now) return true;
    return toInt(row.hits, 0) < max;
  }

  private async bumpLoginRateLimit(key: string, ttlSec: number): Promise<void> {
    const k = `rl_auth_${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
    const now = nowSql();
    const exp = futureSql(ttlSec);
    const row = await this.prisma.dbOne('SELECT hits, expires_at FROM rate_limits WHERE rl_key = ?', [k]);
    if (!row || s(row.expires_at) < now) {
      await this.prisma.dbExec(
        `INSERT INTO rate_limits (rl_key, hits, expires_at) VALUES (?, 1, ?)
         ON DUPLICATE KEY UPDATE hits = 1, expires_at = VALUES(expires_at)`,
        [k, exp],
      );
    } else {
      await this.prisma.dbUpdate('rate_limits', { hits: toInt(row.hits, 0) + 1 }, 'rl_key = ?', [k]);
    }
  }

  private async clearLoginRateLimit(key: string): Promise<void> {
    const k = `rl_auth_${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
    await this.prisma.dbExec('DELETE FROM rate_limits WHERE rl_key = ?', [k]);
  }

  async loginUser(
    username: unknown,
    password: unknown,
    totpCode: unknown = '',
  ): Promise<{ ok: true; user: SessionUserDto; token: string } | { ok: false; requireTotp: true; message: string }> {
    const u = String(username ?? '').trim();
    const p = String(password ?? '').trim();
    if (!u || !p) fail('Username dan password wajib diisi.');

    const ip = getRequestContext().clientIp || '127.0.0.1';
    const userIpKey = `${ip}|${u.toLowerCase()}`;
    if (!(await this.checkLoginRateLimit(ip, 25, 600)) || !(await this.checkLoginRateLimit(userIpKey, 8, 600))) {
      throw new AppError('Terlalu banyak percobaan login gagal. Silakan tunggu 10 menit sebelum mencoba lagi.', 429);
    }

    const r = await this.prisma.dbOne(
      'SELECT * FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1',
      [u],
    );
    if (!r) {
      await this.bumpLoginRateLimit(ip, 600);
      await this.bumpLoginRateLimit(userIpKey, 600);
      fail('Username atau password salah.');
    }

    const stored = String(r.password ?? '');
    let okPass = false;
    if (
      stored.startsWith('$2y$') ||
      stored.startsWith('$2a$') ||
      stored.startsWith('$2b$')
    ) {
      okPass = verifyPasswordHash(p, stored);
    } else {
      okPass = stored === p;
      if (okPass) {
        await this.prisma.dbUpdate(
          'users',
          { password: hashPassword(p) },
          'id = ?',
          [s(r.id)],
        );
      }
    }

    if (!okPass) {
      await this.bumpLoginRateLimit(ip, 600);
      await this.bumpLoginRateLimit(userIpKey, 600);
      fail('Username atau password salah.');
    }

    const st = s(r.status) || 'Aktif';
    if (st !== 'Aktif') {
      fail('Akun Anda berstatus Nonaktif. Hubungi Administrator.');
    }

    // Optional 2FA (TOTP) enforcement
    const userId = s(r.id);
    if (await this.totp.isEnabled(userId)) {
      const code = s(totpCode);
      if (!code) {
        return {
          ok: false,
          requireTotp: true,
          message: 'Akun ini dilindungi 2FA. Masukkan kode 6 digit dari aplikasi Authenticator.',
        };
      }
      if (!(await this.totp.verifyUserCode(userId, code))) {
        await this.bumpLoginRateLimit(userIpKey, 600);
        fail('Kode 2FA (Authenticator) salah atau kedaluwarsa.');
      }
    }

    await this.clearLoginRateLimit(userIpKey);

    const user = await this.findUserByName(s(r.username));
    if (!user) fail('Username atau password salah.');
    const token = await this.newSession(user.username);
    setRequestUser(user);

    return {
      ok: true,
      user,
      token,
    };
  }

  async totpGetStatus(token: unknown): Promise<{ enabled: boolean }> {
    const me = await this.getSessionUser(token);
    return { enabled: await this.totp.isEnabled(me.id) };
  }

  async totpStartSetup(token: unknown): Promise<{ secret: string; otpauthUri: string }> {
    const me = await this.getSessionUser(token);
    const secret = this.totp.generateSecret();
    await this.totp.savePendingSecret(me.id, secret);
    return {
      secret,
      otpauthUri: this.totp.buildOtpAuthUri(secret, me.username),
    };
  }

  async totpConfirmEnable(token: unknown, code: unknown): Promise<{ ok: true; enabled: true }> {
    const me = await this.getSessionUser(token);
    const ok = await this.totp.verifyUserCode(me.id, code);
    if (!ok) fail('Kode 6 digit tidak valid. Pastikan waktu HP sinkron lalu coba lagi.');
    await this.totp.enable(me.id);
    await this.audit.log({
      actor: me,
      action: 'totp_enable',
      module: 'security',
      entityType: 'user',
      entityId: me.id,
      before: { totpEnabled: false },
      after: { totpEnabled: true },
    });
    return { ok: true, enabled: true };
  }

  async totpDisableForUser(token: unknown, password: unknown): Promise<{ ok: true; enabled: false }> {
    const me = await this.getSessionUser(token);
    const r = await this.prisma.dbOne('SELECT password FROM users WHERE id = ?', [me.id]);
    if (!r || !verifyPasswordHash(String(password ?? ''), String(r.password ?? ''))) {
      fail('Password akun salah. 2FA tidak dinonaktifkan.');
    }
    await this.totp.disable(me.id);
    await this.audit.log({
      actor: me,
      action: 'totp_disable',
      module: 'security',
      entityType: 'user',
      entityId: me.id,
      before: { totpEnabled: true },
      after: { totpEnabled: false },
    });
    return { ok: true, enabled: false };
  }

  async listUsers(): Promise<Array<Record<string, any>>> {
    const rows = await this.prisma.dbAll(
      'SELECT id, username, nama, role, unit, status, dibuat_pada FROM users ORDER BY id ASC',
    );
    const out: Array<Record<string, any>> = [];
    for (const r of rows) {
      if (!s(r.username)) continue;
      const id = s(r.id);
      const role = s(r.role) || 'Petugas';
      out.push({
        id,
        username: s(r.username),
        nama: s(r.nama),
        role,
        unit: s(r.unit),
        status: s(r.status) || 'Aktif',
        dibuat: fmtDate(r.dibuat_pada),
        permissions: await this.aclPermissionsForUser(id, role),
      });
    }
    return out;
  }

  async publicUsers(): Promise<{ names: string[]; profiles: Record<string, string> }> {
    const rows = await this.prisma.dbAll(
      'SELECT username, nama, role, status, foto FROM users ORDER BY id ASC',
    );
    const names: string[] = [];
    const profiles: Record<string, string> = {};
    for (const r of rows) {
      if (!s(r.username)) continue;
      const nama = s(r.nama) || s(r.username);
      const role = (s(r.role) || 'Petugas').toLowerCase();
      const aktif = (s(r.status) || 'Aktif') === 'Aktif';
      if (aktif && role !== 'viewer') {
        names.push(nama);
      }
      const foto = String(r.foto ?? '');
      if (foto) {
        profiles[nama] = foto;
      }
    }
    return { names, profiles };
  }

  private async countActiveAdmins(excludeId = ''): Promise<number> {
    const c = await this.prisma.dbVal<number>(
      "SELECT COUNT(*) FROM users WHERE id <> ? AND LOWER(role) = 'admin' AND status = 'Aktif'",
      [excludeId],
    );
    return toInt(c);
  }

  async saveUser(token: unknown, rawData: unknown): Promise<Record<string, any>> {
    await this.requireAdmin(token);
    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, unknown>)
        : {};
    let id = s(data.id);
    const username = s(data.username);
    const nama = s(data.nama);
    const role = s(data.role) || 'Petugas';
    const unit = s(data.unit);
    const status = s(data.status) || 'Aktif';
    const password = s(data.password);

    let permissions: string[];
    if ('permissions' in data) {
      try {
        permissions = aclValidatePermissions(data.permissions);
      } catch (err) {
        fail((err as Error).message);
      }
    } else if (id !== '') {
      permissions = await this.aclPermissionsForUser(id, role);
    } else {
      permissions = aclDefaultPermissions(role);
    }

    if (status === 'Aktif' && role.toLowerCase() !== 'admin') {
      let hasPage = false;
      for (const group of ACL_CATALOG) {
        for (const perm of group.permissions) {
          if (perm.key.endsWith('.view') && permissions.includes(perm.key)) {
            hasPage = true;
            break;
          }
        }
        if (hasPage) break;
      }
      if (!hasPage) {
        fail('Pilih minimal satu halaman untuk akun yang aktif.');
      }
    }

    if (!username) fail('Username wajib diisi.');
    if (!nama) fail('Nama lengkap wajib diisi.');
    if (!id && !password) fail('Password wajib diisi untuk user baru.');

    const willBeAdmin = role.toLowerCase() === 'admin' && status === 'Aktif';
    if (id && !willBeAdmin && (await this.countActiveAdmins(id)) < 1) {
      fail('Minimal harus ada satu akun Admin yang aktif.');
    }

    return this.prisma.tx(async () => {
      const dup = await this.prisma.dbOne(
        'SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND id <> ?',
        [username, id],
      );
      if (dup) fail(`Username "${username}" sudah digunakan.`);

      let beforeSnap: Record<string, unknown> | null = null;
      let dibuat = todayStr();
      if (id) {
        const cur = await this.prisma.dbOne('SELECT id, username, nama, role, unit, status, dibuat_pada FROM users WHERE id = ?', [id]);
        if (!cur) fail('User tidak ditemukan.');
        const oldRole = s(cur.role) || 'Petugas';
        beforeSnap = {
          username: s(cur.username),
          nama: s(cur.nama),
          role: oldRole,
          unit: s(cur.unit),
          status: s(cur.status),
          permissions: await this.aclPermissionsForUser(id, oldRole),
        };
        const upd: Record<string, unknown> = {
          username,
          nama,
          role,
          unit,
          status,
        };
        if (password) {
          upd.password = hashPassword(password);
        }
        await this.prisma.dbUpdate('users', upd, 'id = ?', [id]);
        dibuat = fmtDate(cur.dibuat_pada);
      } else {
        const ids = await this.prisma.dbAll('SELECT id FROM users');
        let maxNum = 0;
        for (const row of ids) {
          const m = /USR-(\d+)/.exec(String(row.id || ''));
          if (m) {
            const n = Number(m[1]);
            if (n > maxNum) maxNum = n;
          }
        }
        const next = maxNum + 1;
        id = `USR-${String(next).padStart(3, '0')}`;
        await this.prisma.dbInsert('users', {
          id,
          username,
          password: hashPassword(password),
          nama,
          role,
          unit,
          status,
          dibuat_pada: dibuat,
        });
      }

      await this.saveUserAcl(id, role.toLowerCase() === 'admin' ? [] : permissions);

      const finalPerms = role.toLowerCase() === 'admin' ? aclAllPermissions() : permissions;
      await this.audit.log({
        action: beforeSnap ? 'update_user_acl' : 'create_user',
        module: 'master',
        entityType: 'user',
        entityId: id,
        before: beforeSnap,
        after: { username, nama, role, unit, status, passwordChanged: Boolean(password), permissions: finalPerms },
      });

      return {
        id,
        username,
        nama,
        role,
        unit,
        status,
        dibuat,
        permissions: finalPerms,
      };
    });
  }

  async deleteUser(token: unknown, rawIdUser: unknown): Promise<{ ok: true }> {
    const admin = await this.requireAdmin(token);
    const idUser = s(rawIdUser);
    if (!idUser) fail('ID User tidak valid.');
    if (idUser === admin.id) {
      fail('Anda tidak dapat menghapus akun yang sedang digunakan.');
    }

    return this.prisma.tx(async () => {
      const cur = await this.prisma.dbOne(
        'SELECT id, username, nama, role, unit, status FROM users WHERE id = ?',
        [idUser],
      );
      if (!cur) fail('User tidak ditemukan.');
      if (s(cur.username).toLowerCase() === 'admin') {
        fail('Akun default admin tidak dapat dihapus.');
      }
      if ((await this.countActiveAdmins(idUser)) < 1) {
        fail('Minimal harus ada satu akun Admin yang aktif.');
      }
      await this.prisma.dbExec('DELETE FROM users WHERE id = ?', [idUser]);
      await this.audit.log({
        actor: admin,
        action: 'delete_user',
        module: 'master',
        entityType: 'user',
        entityId: idUser,
        before: { username: s(cur.username), nama: s(cur.nama), role: s(cur.role), unit: s(cur.unit), status: s(cur.status) },
        after: null,
      });
      return { ok: true as const };
    });
  }

  async saveProfilePhoto(
    token: unknown,
    dataUrlInput: unknown,
  ): Promise<{ ok: true; foto: string }> {
    const u = await this.getSessionUser(token);
    let dataUrl = String(dataUrlInput ?? '').trim();
    if (dataUrl !== '') {
      const match = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/i.exec(
        dataUrl,
      );
      if (!match) {
        fail('Format atau ukuran foto tidak valid.');
      }
      const mimeSub = match[1].toLowerCase();
      if (mimeSub !== 'jpeg' || dataUrl.length > 45000) {
        const buf = Buffer.from(match[2], 'base64');
        dataUrl = await this.storage.squareAvatarBase64(buf);
      }
      if (dataUrl.length > 45000) {
        fail('Ukuran foto terlalu besar.');
      }
    }
    await this.prisma.dbUpdate('users', { foto: dataUrl }, 'id = ?', [u.id]);
    return { ok: true, foto: dataUrl };
  }

  async saveProfilePhotoBuffer(
    token: unknown,
    fileBuffer: Buffer,
  ): Promise<{ ok: true; foto: string }> {
    const u = await this.getSessionUser(token);
    const dataUrl = await this.storage.squareAvatarBase64(fileBuffer);
    await this.prisma.dbUpdate('users', { foto: dataUrl }, 'id = ?', [u.id]);
    return { ok: true, foto: dataUrl };
  }

  /**
   * Exact parity with api.php api_acl_enforce($fn, $args, $headerToken).
   */
  async enforceRpcAcl(
    fn: string,
    args: unknown[],
    headerToken: string,
  ): Promise<SessionUserDto | null> {
    const token = headerToken !== '' ? headerToken : s(args[0]);
    let user: SessionUserDto | null = null;

    if (fn.startsWith('inventory')) {
      user = await this.getSessionUser(token);
      if (user.role.toLowerCase() !== 'admin') {
        const assignment = await this.prisma.dbOne(
          'SELECT inventory_role FROM inventory_role_assignments WHERE user_id = ?',
          [user.id],
        );
        if (assignment && s(assignment.inventory_role) === 'reporter') {
          let allowed = [
            'inventoryGetReporterData',
            'inventorySubmitReporterTicket',
          ].includes(fn);
          if (fn === 'inventoryGetData') {
            allowed = s(args[2]) === 'reporter';
          }
          if (fn === 'inventorySaveNetworkRequest') {
            const reqObj =
              args[1] && typeof args[1] === 'object'
                ? (args[1] as Record<string, unknown>)
                : {};
            allowed = s(reqObj.id) === '';
          }
          if (!allowed) {
            fail(
              'Pelapor hanya dapat membuat tiket atau permintaan jaringan dan melihat pengajuannya sendiri.',
              403,
            );
          }
        }
      }
    }

    const rules = this.getRpcAclRule(fn, args);
    if (!rules) {
      if (headerToken !== '' && !user) {
        try {
          user = await this.getSessionUser(headerToken);
        } catch {
          // Allow public endpoints even if stale header sent
          if (
            ![
              'loginUser',
              'logoutUser',
              'portalInit',
              'portalPicForRoom',
              'portalAssetByQr',
              'portalSmartAssist',
              'portalCreate',
              'portalTrack',
              'portalReview',
              'kbPublicList',
              'kbMarkHelpful',
              'picRoomLogin',
              'picRoomLogout',
              'picRoomCreateTicket',
              'picRoomInit',
            ].includes(fn)
          ) {
            throw new Error('SESSION_CHECK_REQUIRED');
          }
        }
      }
      return user;
    }

    if (!user) {
      user = await this.getSessionUser(token);
    }
    if (user.role.toLowerCase() === 'admin') {
      return user;
    }

    for (const rule of rules) {
      const parts = rule.split('.');
      let moduleCan =
        parts.length === 2 && this.aclCan(user, `${parts[0]}.view`);
      if (parts.length === 2 && parts[0] === 'inventory') {
        const viewKey = this.getInventoryActionViewKey(fn, args);
        moduleCan =
          this.aclCan(user, 'inventory.view') ||
          (viewKey !== null && this.aclCan(user, viewKey));
      }
      if (moduleCan && this.aclCan(user, rule)) {
        return user;
      }
    }

    fail('Akses ditolak: izin fitur ini belum diberikan oleh Administrator.', 403);
  }

  private isDataEdit(args: unknown[], index: number, field = 'id'): boolean {
    const data = args[index];
    if (!data || typeof data !== 'object') return false;
    return Boolean(s((data as Record<string, unknown>)[field]));
  }

  private getInventoryActionViewKey(fn: string, args: unknown[]): string | null {
    const tabs: Record<string, string | null> = {
      inventorySearch: null,
      inventoryGetMasterData: 'master',
      inventorySaveMasterData: 'master',
      inventoryDeleteMasterData: 'master',
      inventoryGetStockData: 'stock',
      inventorySaveStockItem: 'stock',
      inventoryReceiveStock: 'stock',
      inventoryIssueStock: 'stock',
      inventoryGetStockCard: 'stock',
      inventoryGetMaintenanceData: 'maintenance',
      inventorySaveMaintenanceSchedule: 'maintenance',
      inventoryCompleteMaintenance: 'maintenance',
      inventoryCreateExternalService: 'maintenance',
      inventoryReturnExternalService: 'maintenance',
      inventoryGetNetworkData: 'network',
      inventorySaveNetworkPoint: 'network',
      inventorySaveIpAllocation: 'network',
      inventorySaveNetworkIncident: 'network',
      inventorySaveNetworkRequest: 'network',
      inventoryUploadNetworkFiles: 'network',
      inventoryDeleteNetworkFile: 'network',
      inventoryGetProcurementData: 'procurement',
      inventorySaveProcurementRequest: 'procurement',
      inventoryTransitionProcurementRequest: 'procurement',
      inventoryGetDisposalData: 'disposal',
      inventorySaveDisposalRequest: 'disposal',
      inventoryReviewDisposalRequest: 'disposal',
      inventoryUploadDisposalFiles: 'disposal',
      inventoryGetDashboard: 'dashboard',
      inventoryGetReports: 'reports',
      inventoryGetReporterData: 'reporter',
      inventorySubmitReporterTicket: 'reporter',
      inventoryCreateYear: 'summary',
      inventoryPreviewSyncYearToAssets: 'summary',
      inventorySyncYearToAssets: 'summary',
      inventorySaveRecord: 'summary',
      inventoryDeleteRecord: 'summary',
      inventoryListAssets: 'assets',
      inventoryGetAsset: 'assets',
      inventorySaveAsset: 'assets',
      inventoryImportAssets: 'assets',
      inventorySaveAssetHistory: 'assets',
      inventoryRequestVerification: 'assets',
      inventoryConfirmVerification: 'assets',
      inventoryRequestArchive: 'assets',
      inventoryReviewArchive: 'assets',
      inventoryGetGovernance: 'governance',
      inventorySaveProposal: 'governance',
      inventoryReviewProposal: 'governance',
      inventoryGetSoftware: 'software',
      inventorySaveSoftware: 'software',
      inventoryGetRoles: 'access',
      inventorySaveRoleAssignment: 'access',
      inventoryGetAudit: 'audit',
      inventoryCreateDamageTicket: 'assets',
    };
    if (fn === 'inventoryGetData') {
      return inventoryTabViewKey(s(args[2]) || 'summary');
    }
    if (!(fn in tabs) || tabs[fn] === null) return null;
    return inventoryTabViewKey(tabs[fn]!);
  }

  private getRpcAclRule(fn: string, args: unknown[]): string[] | null {
    if (fn === 'inventoryGetData') {
      return [inventoryTabViewKey(s(args[2]) || 'summary'), 'inventory.view'];
    }
    const rules: Record<string, string[]> = {
      inventorySearch: [
        'inventory_assets.view',
        'inventory_stock.view',
        'inventory_maintenance.view',
        'inventory_network.view',
        'inventory_procurement.view',
        'inventory_disposal.view',
        'inventory_reports.view',
      ],
      getLiveTickets: ['tickets.view'],
      getEvidence: ['tickets.view'],
      getReportAttachments: ['tickets.view', 'reports.view', 'reviews.view'],
      getPhotoData: ['tickets.view', 'reports.view', 'reviews.view'],
      getPreview: ['tickets.view'],
      simGetThumbs: [
        'tickets.view',
        'logbook.view',
        'evaluation.view',
        'inventory.view',
      ],
      saveTicket: [
        this.isDataEdit(args, 0, 'noTiket') ? 'tickets.edit' : 'tickets.create',
      ],
      quickStatus: ['tickets.edit'],
      deleteTicket: ['tickets.delete'],
      uploadEvidence: ['tickets.edit'],
      updateEvidenceNote: ['tickets.edit'],
      deleteEvidence: ['tickets.delete'],
      kpiGetData: ['kpi.view'],
      kpiGetDashboard: ['kpi.view'],
      kpiGetTicketMetrics: ['kpi.view'],
      ticketCopyToLogbook: ['tickets.view'],
      ticketGetLinkedAssets: ['tickets.view'],
      ticketLinkAsset: ['tickets.view'],
      ticketUnlinkAsset: ['tickets.view'],
      kbList: ['tickets.view'],
      kbSave: ['tickets.view'],
      kbDelete: ['tickets.delete'],
      kbPromoteFromTicket: ['tickets.view'],
      opsGetSlaShiftData: ['tickets.view'],
      opsSaveShift: ['tickets.view'],
      opsDeleteShift: ['tickets.view'],
      opsGetExecutiveDashboard: ['reports.view', 'kpi.view'],
      kpiSaveRealization: [
        this.isDataEdit(args, 1) ? 'kpi.edit' : 'kpi.create',
      ],
      kpiSubmitRealization: ['kpi.edit'],
      kpiDeleteRealization: ['kpi.delete'],
      kpiReviewRealization: ['kpi.approve'],
      tlGetData: ['logbook.view'],
      tlSaveItem: ['logbook.view'],
      tlSetItemStatus: ['logbook.view'],
      tlDeleteItem: ['logbook.view'],
      tlSaveDay: ['logbook.edit'],
      tlCarryPreview: ['logbook.create'],
      tlCarryOver: ['logbook.create'],
      tlUploadFiles: ['logbook.edit'],
      tlDeleteFile: ['logbook.delete'],
      evGetData: ['evaluation.view'],
      evSaveChecklist: ['evaluation.view'],
      evSaveAssessment: ['evaluation.view'],
      evDeleteAssessment: ['evaluation.view'],
      evUploadFiles: ['evaluation.view'],
      evDeleteFile: ['evaluation.view'],
      inventoryGetMasterData: ['inventory_master.view', 'inventory.view'],
      inventorySaveMasterData: ['inventory_master.view', 'inventory.view'],
      inventoryDeleteMasterData: ['inventory_master.view', 'inventory.view'],
      inventoryGetStockData: ['inventory_stock.view', 'inventory.view'],
      inventorySaveStockItem: [
        this.isDataEdit(args, 1) ? 'inventory.edit' : 'inventory.create',
      ],
      inventoryReceiveStock: ['inventory.create'],
      inventoryIssueStock: ['inventory.edit'],
      inventoryGetStockCard: ['inventory_stock.view', 'inventory.view'],
      inventoryGetMaintenanceData: [
        'inventory_maintenance.view',
        'inventory.view',
      ],
      inventorySaveMaintenanceSchedule: [
        this.isDataEdit(args, 1) ? 'inventory.edit' : 'inventory.create',
      ],
      inventoryCompleteMaintenance: ['inventory.edit'],
      inventoryCreateExternalService: ['inventory.create'],
      inventoryReturnExternalService: ['inventory.edit'],
      inventoryGetNetworkData: ['inventory_network.view', 'inventory.view'],
      inventorySaveNetworkPoint: [
        this.isDataEdit(args, 1) ? 'inventory.edit' : 'inventory.create',
      ],
      inventorySaveIpAllocation: [
        this.isDataEdit(args, 1) ? 'inventory.edit' : 'inventory.create',
      ],
      inventorySaveNetworkIncident: [
        this.isDataEdit(args, 1) ? 'inventory.edit' : 'inventory.create',
      ],
      inventorySaveNetworkRequest: this.isDataEdit(args, 1)
        ? ['inventory.edit']
        : ['inventory.create', 'inventory_reporter.create'],
      inventoryUploadNetworkFiles: ['inventory.edit'],
      inventoryDeleteNetworkFile: ['inventory.edit'],
      inventoryGetProcurementData: [
        'inventory_procurement.view',
        'inventory.view',
      ],
      inventorySaveProcurementRequest: [
        this.isDataEdit(args, 1) ? 'inventory.edit' : 'inventory.create',
      ],
      inventoryTransitionProcurementRequest: ['inventory.edit'],
      inventoryGetDisposalData: ['inventory_disposal.view', 'inventory.view'],
      inventorySaveDisposalRequest: [
        this.isDataEdit(args, 1) ? 'inventory.edit' : 'inventory.create',
      ],
      inventoryReviewDisposalRequest: ['inventory.approve'],
      inventoryUploadDisposalFiles: ['inventory.create'],
      inventoryGetDashboard: ['inventory_dashboard.view', 'inventory.view'],
      inventoryGetReports: ['inventory_reports.view', 'inventory.view'],
      inventoryGetReporterData: ['inventory_reporter.view'],
      inventorySubmitReporterTicket: ['inventory_reporter.create'],
      inventoryListAssets: ['inventory_assets.view', 'inventory.view'],
      inventoryGetAsset: ['inventory_assets.view', 'inventory.view'],
      inventoryCreateYear: ['inventory.create'],
      inventoryPreviewSyncYearToAssets: ['inventory_summary.view', 'inventory.view'],
      inventorySyncYearToAssets: ['inventory.create'],
      inventorySaveRecord: [
        this.isDataEdit(args, 1) ? 'inventory.edit' : 'inventory.create',
      ],
      inventoryDeleteRecord: ['inventory.delete'],
      inventorySaveAsset: [
        this.isDataEdit(args, 1) ? 'inventory.edit' : 'inventory.create',
      ],
      inventoryImportAssets: ['inventory.create'],
      inventorySaveAssetHistory: ['inventory.edit'],
      inventoryRequestVerification: ['inventory.edit'],
      inventoryConfirmVerification: ['inventory.approve'],
      inventoryRequestArchive: ['inventory.delete'],
      inventoryReviewArchive: ['inventory.approve'],
      inventoryGetGovernance: ['inventory_governance.view', 'inventory.view'],
      inventorySaveProposal: [
        this.isDataEdit(args, 1) ? 'inventory.edit' : 'inventory.create',
      ],
      inventoryReviewProposal: ['inventory.approve'],
      inventoryGetSoftware: ['inventory_software.view', 'inventory.view'],
      inventorySaveSoftware: [
        this.isDataEdit(args, 1) ? 'inventory.edit' : 'inventory.create',
      ],
      inventoryGetRoles: ['inventory_access.view', 'inventory.view'],
      inventoryGetAudit: ['inventory_audit.view', 'inventory.view'],
      inventoryCreateDamageTicket: ['inventory.create'],
      picWorkspaceSummary: ['workspace.view'],
      picGroupData: ['workspace.view'],
      picRoomSave: [
        this.isDataEdit(args, 2) ? 'workspace.edit' : 'workspace.create',
      ],
      picRoomDelete: ['workspace.delete'],
      picAccountSave: [
        this.isDataEdit(args, 2) ? 'workspace.edit' : 'workspace.create',
      ],
      picAccountDelete: ['workspace.delete'],
      picSimgosAccountSave: [
        this.isDataEdit(args, 2) ? 'workspace.edit' : 'workspace.create',
      ],
      picSimgosAccountDelete: ['workspace.delete'],
      picSimgosAccountSecret: ['workspace.view'],
      picRemoteSave: [
        this.isDataEdit(args, 2) ? 'workspace.edit' : 'workspace.create',
      ],
      picRemoteDelete: ['workspace.delete'],
      picWorkspaceLogbookSave: ['workspace.create'],
      picWorkspaceLogbookDelete: ['workspace.delete'],
      picSaveTicket: ['tickets.create'],
    };
    return rules[fn] ?? null;
  }
}
