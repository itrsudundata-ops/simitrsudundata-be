import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { SessionUserDto, TicketDto } from '@simita/shared';
import { PrismaService, type DbRow } from '../../prisma/prisma.service';
import { AuthService, hashPassword, verifyPasswordHash } from '../../auth/auth.service';
import { SimgosCryptoService } from '../../common/simgos-crypto.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { TicketsService } from '../tickets/tickets.service';
import { PortalService } from '../portal/portal.service';
import { AuditService } from '../../security/audit.service';
import { fail } from '../../common/app-error';
import {
  cut,
  fmtDate,
  fmtDatetime,
  futureSql,
  nowHm,
  nowSql,
  randomHex,
  s,
  simReqDate,
  todayStr,
  toInt,
} from '../../common/helpers';
import { getRequestContext } from '../../common/request-context';

@Injectable()
export class PicService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly simgosCrypto: SimgosCryptoService,
    private readonly realtime: RealtimeGateway,
    @Inject(forwardRef(() => TicketsService))
    private readonly tickets: TicketsService,
    @Inject(forwardRef(() => PortalService))
    private readonly portal: PortalService,
    private readonly audit: AuditService,
  ) {}

  async userHasAccess(user: { id?: string; role?: string }): Promise<boolean> {
    if (s(user.role).toLowerCase() === 'admin') return true;
    const found = await this.prisma.dbVal(
      `SELECT 1 FROM pic_group_members m
       INNER JOIN pic_groups g ON g.id = m.group_id
       WHERE m.user_id = ? AND g.status = 'Aktif' LIMIT 1`,
      [s(user.id)],
    );
    return Boolean(found);
  }

  async activeRoomNames(): Promise<string[]> {
    const rows = await this.prisma.dbAll(
      `SELECT r.room_name FROM pic_rooms r
       INNER JOIN pic_groups g ON g.id = r.group_id
       WHERE r.status = 'Aktif' AND g.status = 'Aktif'
       ORDER BY r.room_name`,
    );
    return rows.map((r) => s(r.room_name)).filter(Boolean);
  }

  private async verifyGroupAccess(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
  ): Promise<[SessionUserDto, DbRow]> {
    const actor = await this.auth.getSessionUser(token);
    const groupId = toInt(rawGroupId, 0);
    const password = String(rawPassword ?? '');
    if (groupId < 1) fail('Kelompok PIC tidak valid.');

    const group = await this.prisma.dbOne(
      'SELECT * FROM pic_groups WHERE id = ? LIMIT 1',
      [groupId],
    );
    const isAdmin = actor.role.toLowerCase() === 'admin';
    if (!group || (s(group.status) !== 'Aktif' && !isAdmin)) {
      fail('Kelompok PIC tidak ditemukan atau sudah nonaktif.');
    }

    const isMember = Boolean(
      await this.prisma.dbVal(
        'SELECT 1 FROM pic_group_members WHERE group_id = ? AND user_id = ? LIMIT 1',
        [groupId, actor.id],
      ),
    );
    if (!isAdmin && !isMember) {
      fail('Akses ditolak: Anda bukan anggota kelompok PIC ini.', 403);
    }

    // Strict password check even for Admin (zero bypass per security spec)
    if (!password || !verifyPasswordHash(password, s(group.password_hash))) {
      fail('Password kelompok PIC salah.');
    }

    return [actor, group];
  }

  async picGetData(token: unknown): Promise<Record<string, any>> {
    const actor = await this.auth.getSessionUser(token);
    const isAdmin = actor.role.toLowerCase() === 'admin';
    if (!isAdmin && !(await this.userHasAccess(actor))) {
      fail('Anda belum terdaftar sebagai anggota kelompok PIC.', 403);
    }

    const groups = isAdmin
      ? await this.prisma.dbAll(
          `SELECT g.id, g.name, g.status, COUNT(m.user_id) AS member_count
           FROM pic_groups g LEFT JOIN pic_group_members m ON m.group_id = g.id
           GROUP BY g.id ORDER BY g.name`,
        )
      : await this.prisma.dbAll(
          `SELECT g.id, g.name, g.status, COUNT(m2.user_id) AS member_count
           FROM pic_groups g
           INNER JOIN pic_group_members mine ON mine.group_id = g.id AND mine.user_id = ?
           LEFT JOIN pic_group_members m2 ON m2.group_id = g.id
           WHERE g.status = 'Aktif'
           GROUP BY g.id ORDER BY g.name`,
          [actor.id],
        );

    const users = isAdmin
      ? await this.prisma.dbAll(
          "SELECT id, username, nama, role FROM users WHERE status = 'Aktif' ORDER BY nama",
        )
      : [];

    // Also include memberIds for Admin Master PIC editing convenience
    const memberRows = isAdmin
      ? await this.prisma.dbAll('SELECT group_id, user_id FROM pic_group_members')
      : [];
    const membersByGroup = new Map<number, string[]>();
    for (const mr of memberRows) {
      const gid = toInt(mr.group_id);
      if (!membersByGroup.has(gid)) membersByGroup.set(gid, []);
      membersByGroup.get(gid)!.push(s(mr.user_id));
    }

    return {
      isAdmin,
      groups: groups.map((g) => ({
        id: toInt(g.id),
        name: s(g.name),
        status: s(g.status),
        memberCount: toInt(g.member_count),
        memberIds: membersByGroup.get(toInt(g.id)) || [],
      })),
      users: users.map((u) => ({
        id: s(u.id),
        username: s(u.username),
        name: s(u.nama),
        role: s(u.role),
      })),
    };
  }

  async picWorkspaceSummary(token: unknown): Promise<Record<string, any>> {
    const actor = await this.auth.getSessionUser(token);
    const isAdmin = actor.role.toLowerCase() === 'admin';
    if (!isAdmin && !(await this.userHasAccess(actor))) {
      fail('Anda belum terdaftar sebagai anggota kelompok PIC.', 403);
    }

    const where = isAdmin
      ? "g.status = 'Aktif'"
      : `g.status = 'Aktif' AND EXISTS (
           SELECT 1 FROM pic_group_members mine
           WHERE mine.group_id = g.id AND mine.user_id = ?
         )`;
    const params = isAdmin ? [] : [actor.id];
    const rows = await this.prisma.dbAll(
      `SELECT g.id, g.name,
              (SELECT COUNT(*) FROM pic_group_members m
               INNER JOIN users u ON u.id = m.user_id
               WHERE m.group_id = g.id AND u.status = 'Aktif') AS member_count,
              (SELECT COUNT(*) FROM pic_ticket_assignments a
               INNER JOIN tickets t ON t.no_tiket = a.ticket_no
               WHERE a.group_id = g.id AND t.status = 'Open') AS new_ticket_count,
              (SELECT COUNT(*) FROM pic_ticket_assignments a
               INNER JOIN tickets t ON t.no_tiket = a.ticket_no
               WHERE a.group_id = g.id) AS ticket_count,
              (SELECT MAX(a.assigned_at) FROM pic_ticket_assignments a
               WHERE a.group_id = g.id) AS last_assigned_at
       FROM pic_groups g WHERE ${where} ORDER BY g.name`,
      params,
    );

    return {
      groups: rows.map((g) => ({
        id: toInt(g.id),
        name: s(g.name),
        memberCount: toInt(g.member_count),
        newTicketCount: toInt(g.new_ticket_count),
        ticketCount: toInt(g.ticket_count),
        lastAssignedAt: fmtDatetime(g.last_assigned_at),
      })),
    };
  }

  async backfillGroupTickets(groupId: number): Promise<void> {
    await this.prisma.dbExec(
      `INSERT INTO pic_ticket_assignments (ticket_no, group_id, assignment_source, assigned_by, assigned_at)
       SELECT t.no_tiket, r.group_id, 'Otomatis', '', ?
       FROM tickets t
       INNER JOIN pic_rooms r ON r.room_name = t.ruangan AND r.group_id = ?
       INNER JOIN pic_groups g ON g.id = r.group_id
       WHERE r.status = 'Aktif' AND g.status = 'Aktif'
       ON DUPLICATE KEY UPDATE group_id = VALUES(group_id),
         assignment_source = VALUES(assignment_source),
         assigned_by = VALUES(assigned_by),
         assigned_at = VALUES(assigned_at)`,
      [nowSql(), groupId],
    );
  }

  async picGroupSave(token: unknown, rawData: unknown): Promise<{ id: number }> {
    const actor = await this.auth.requireAdmin(token);
    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, any>)
        : {};
    let id = Math.max(0, toInt(data.id, 0));
    const name = cut(String(data.name ?? '').trim(), 120);
    const password = String(data.password ?? '');
    const status = s(data.status || 'Aktif');
    const memberIds = Array.isArray(data.memberIds)
      ? Array.from(new Set(data.memberIds.map((x) => s(x)).filter(Boolean)))
      : [];

    if (!name) fail('Nama kelompok PIC wajib diisi.');
    if (!['Aktif', 'Nonaktif'].includes(status)) fail('Status kelompok PIC tidak valid.');
    if (password !== '' && (password.length < 8 || password.length > 72)) {
      fail('Password kelompok harus 8–72 karakter.');
    }
    if (id === 0 && password === '') {
      fail('Password wajib diisi untuk kelompok baru.');
    }

    const dup = await this.prisma.dbOne(
      'SELECT id FROM pic_groups WHERE name = ? AND id <> ? LIMIT 1',
      [name, id],
    );
    if (dup) fail('Nama kelompok PIC sudah digunakan.');

    if (memberIds.length > 0) {
      const ph = memberIds.map(() => '?').join(',');
      const activeRows = await this.prisma.dbAll(
        `SELECT id FROM users WHERE status = 'Aktif' AND id IN (${ph})`,
        memberIds,
      );
      if (activeRows.length !== memberIds.length) {
        fail('Daftar anggota memuat user yang tidak aktif atau tidak ditemukan.');
      }
    }

    const res = await this.prisma.tx(async () => {
      const now = nowSql();
      if (id > 0) {
        const exists = await this.prisma.dbOne(
          'SELECT id FROM pic_groups WHERE id = ?',
          [id],
        );
        if (!exists) fail('Kelompok PIC tidak ditemukan.');
        const upd: Record<string, unknown> = {
          name,
          status,
          updated_at: now,
        };
        if (password !== '') {
          upd.password_hash = hashPassword(password);
        }
        await this.prisma.dbUpdate('pic_groups', upd, 'id = ?', [id]);
        await this.prisma.dbExec('DELETE FROM pic_group_members WHERE group_id = ?', [id]);
      } else {
        id = await this.prisma.dbInsert('pic_groups', {
          name,
          password_hash: hashPassword(password),
          status,
          created_by: actor.nama || actor.username,
          created_at: now,
          updated_at: now,
        });
      }

      for (const userId of memberIds) {
        await this.prisma.dbExec(
          'INSERT INTO pic_group_members (group_id, user_id) VALUES (?, ?)',
          [id, userId],
        );
      }

      if (status === 'Aktif') {
        await this.backfillGroupTickets(id);
      } else {
        await this.prisma.dbUpdate(
          'pic_rooms',
          { status: 'Nonaktif', updated_at: now },
          'group_id = ?',
          [id],
        );
        await this.prisma.dbExec(
          `UPDATE pic_room_accounts a INNER JOIN pic_rooms r ON r.id = a.room_id
           SET a.status = 'Nonaktif', a.updated_at = ? WHERE r.group_id = ?`,
          [now, id],
        );
        await this.prisma.dbExec(
          `DELETE s FROM pic_room_sessions s
           INNER JOIN pic_room_accounts a ON a.id = s.account_id
           INNER JOIN pic_rooms r ON r.id = a.room_id WHERE r.group_id = ?`,
          [id],
        );
      }
      return { id };
    });

    this.realtime.notifyWorkspaceChanged({ action: 'group_saved', groupId: res.id });
    return res;
  }

  async picGroupResetPassword(
    token: unknown,
    rawGroupId: unknown,
    rawNewPassword: unknown,
  ): Promise<{ id: number }> {
    const admin = await this.auth.requireAdmin(token);
    const id = toInt(rawGroupId, 0);
    const password = String(rawNewPassword ?? '');
    const grp = id > 0 ? await this.prisma.dbOne('SELECT id, name FROM pic_groups WHERE id = ?', [id]) : null;
    if (!grp) {
      fail('Kelompok PIC tidak ditemukan.');
    }
    if (password.length < 8 || password.length > 72) {
      fail('Password kelompok harus 8–72 karakter.');
    }
    await this.prisma.dbUpdate(
      'pic_groups',
      {
        password_hash: hashPassword(password),
        updated_at: nowSql(),
      },
      'id = ?',
      [id],
    );
    await this.audit.log({
      actor: admin,
      action: 'reset_pic_password',
      module: 'pic',
      entityType: 'pic_group',
      entityId: id,
      before: { groupName: s(grp.name) },
      after: { groupName: s(grp.name), passwordReset: true },
    });
    return { id };
  }

  async picGroupDelete(token: unknown, rawGroupId: unknown): Promise<{ id: number }> {
    await this.auth.requireAdmin(token);
    const id = toInt(rawGroupId, 0);
    if (id < 1) fail('Kelompok PIC tidak valid.');

    await this.prisma.tx(async () => {
      const exists = await this.prisma.dbOne(
        'SELECT id FROM pic_groups WHERE id = ?',
        [id],
      );
      if (!exists) fail('Kelompok PIC tidak ditemukan.');
      const now = nowSql();
      await this.prisma.dbUpdate(
        'pic_groups',
        { status: 'Nonaktif', updated_at: now },
        'id = ?',
        [id],
      );
      await this.prisma.dbUpdate(
        'pic_rooms',
        { status: 'Nonaktif', updated_at: now },
        'group_id = ?',
        [id],
      );
      await this.prisma.dbExec(
        `UPDATE pic_room_accounts a INNER JOIN pic_rooms r ON r.id = a.room_id
         SET a.status = 'Nonaktif', a.updated_at = ? WHERE r.group_id = ?`,
        [now, id],
      );
      await this.prisma.dbExec(
        `DELETE s FROM pic_room_sessions s
         INNER JOIN pic_room_accounts a ON a.id = s.account_id
         INNER JOIN pic_rooms r ON r.id = a.room_id WHERE r.group_id = ?`,
        [id],
      );
    });

    this.realtime.notifyWorkspaceChanged({ action: 'group_deleted', groupId: id });
    return { id };
  }

  async picGroupData(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
  ): Promise<Record<string, any>> {
    const [actor, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const id = toInt(group.id);

    const [
      members,
      rooms,
      accounts,
      remote,
      simgosAccounts,
      logbook,
      tickets,
    ] = await Promise.all([
      this.prisma.dbAll(
        `SELECT u.id, u.username, u.nama, u.role, u.status FROM pic_group_members m
         INNER JOIN users u ON u.id = m.user_id WHERE m.group_id = ? ORDER BY u.nama`,
        [id],
      ),
      this.prisma.dbAll(
        'SELECT id, room_name, status FROM pic_rooms WHERE group_id = ? ORDER BY room_name',
        [id],
      ),
      this.prisma.dbAll(
        `SELECT a.id, a.room_id, a.username, a.display_name, a.status
         FROM pic_room_accounts a INNER JOIN pic_rooms r ON r.id = a.room_id
         WHERE r.group_id = ? ORDER BY r.room_name, a.username`,
        [id],
      ),
      this.prisma.dbAll(
        `SELECT x.id, x.room_id, x.access_type, x.access_value, x.device_note, x.notes
         FROM pic_remote_access x INNER JOIN pic_rooms r ON r.id = x.room_id
         WHERE r.group_id = ? ORDER BY r.room_name, x.access_type`,
        [id],
      ),
      this.prisma.dbAll(
        `SELECT a.id, a.room_id, a.account_name, a.username, a.notes
         FROM pic_simgos_accounts a INNER JOIN pic_rooms r ON r.id = a.room_id
         WHERE r.group_id = ? ORDER BY r.room_name, a.account_name, a.username`,
        [id],
      ),
      this.prisma.dbAll(
        `SELECT l.id, l.room_id, l.log_date, l.activity, l.status, l.notes, l.created_by, l.created_by_id, l.created_at
         FROM pic_workspace_logbook l WHERE l.group_id = ? ORDER BY l.log_date DESC, l.id DESC`,
        [id],
      ),
      this.prisma.dbAll(
        `SELECT t.*, a.group_id AS pic_group_id, g.name AS pic_group_name
         FROM pic_ticket_assignments a
         INNER JOIN tickets t ON t.no_tiket = a.ticket_no
         INNER JOIN pic_groups g ON g.id = a.group_id
         WHERE a.group_id = ? ORDER BY t.tgl_lapor DESC, t.no_tiket DESC`,
        [id],
      ),
    ]);

    return {
      group: {
        id,
        name: s(group.name),
        status: s(group.status),
      },
      isAdmin: actor.role.toLowerCase() === 'admin',
      members: members.map((m) => ({
        id: s(m.id),
        username: s(m.username),
        name: s(m.nama),
        role: s(m.role),
        status: s(m.status),
      })),
      rooms: rooms.map((r) => ({
        id: toInt(r.id),
        name: s(r.room_name),
        status: s(r.status),
      })),
      accounts: accounts.map((a) => ({
        id: toInt(a.id),
        roomId: toInt(a.room_id),
        username: s(a.username),
        displayName: s(a.display_name),
        status: s(a.status),
      })),
      remoteAccess: remote.map((x) => ({
        id: toInt(x.id),
        roomId: toInt(x.room_id),
        type: s(x.access_type),
        value: s(x.access_value),
        deviceNote: s(x.device_note),
        notes: s(x.notes),
      })),
      simgosAccounts: simgosAccounts.map((a) => ({
        id: toInt(a.id),
        roomId: toInt(a.room_id),
        accountName: s(a.account_name),
        username: s(a.username),
        notes: s(a.notes),
      })),
      logbook: logbook.map((entry) => ({
        id: toInt(entry.id),
        roomId: entry.room_id === null ? 0 : toInt(entry.room_id),
        date: fmtDate(entry.log_date),
        activity: s(entry.activity),
        status: s(entry.status),
        notes: s(entry.notes),
        createdById: s(entry.created_by_id),
        createdBy: s(entry.created_by),
        createdAt: fmtDatetime(entry.created_at),
      })),
      tickets: tickets.map((t) => this.tickets.rowToTicket(t)),
    };
  }

  async picSimgosAccountSecret(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
    rawAccountId: unknown,
  ): Promise<{ password: string; warning?: string }> {
    const [actor, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const account = await this.prisma.dbOne(
      `SELECT a.id, a.account_name, a.username, a.password_encrypted, r.room_name
       FROM pic_simgos_accounts a
       INNER JOIN pic_rooms r ON r.id = a.room_id
       WHERE a.id = ? AND r.group_id = ?`,
      [toInt(rawAccountId), toInt(group.id)],
    );
    if (!account) fail('Akun SIMGOS tidak ditemukan pada kelompok ini.');

    // Audit every reveal attempt (NEVER store plaintext password in audit log!)
    await this.audit.log({
      actor,
      action: 'reveal_simgos_password',
      module: 'workspace',
      entityType: 'simgos_account',
      entityId: toInt(account.id),
      before: null,
      after: {
        groupId: toInt(group.id),
        groupName: s(group.name),
        roomName: s(account.room_name),
        accountName: s(account.account_name),
        username: s(account.username),
      },
    });

    const dec = this.simgosCrypto.decryptPassword(s(account.password_encrypted));
    if (!dec.ok) {
      return {
        password: '',
        warning: dec.warning,
      };
    }
    return { password: dec.password };
  }

  async picSimgosAccountSave(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
    rawData: unknown,
  ): Promise<{ id: number }> {
    const [, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const gid = toInt(group.id);
    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, any>)
        : {};
    let id = Math.max(0, toInt(data.id, 0));
    const roomId = toInt(data.roomId, 0);
    if (
      !(await this.prisma.dbOne(
        'SELECT id FROM pic_rooms WHERE id = ? AND group_id = ?',
        [roomId, gid],
      ))
    ) {
      fail('Pilih ruangan yang terdaftar pada kelompok ini.');
    }

    const accountName = cut(String(data.accountName ?? '').trim(), 120);
    const username = cut(String(data.username ?? '').trim(), 120);
    const newPassword = String(data.newPassword ?? '');
    const notes = cut(String(data.notes ?? '').trim(), 2000);

    if (!username) fail('Username SIMGOS wajib diisi.');
    if (newPassword !== '' && newPassword.length > 1024) {
      fail('Password SIMGOS maksimal 1024 karakter.');
    }
    if (id === 0 && newPassword === '') {
      fail('Password SIMGOS wajib diisi untuk akun baru.');
    }

    if (id > 0) {
      const existing = await this.prisma.dbOne(
        'SELECT id FROM pic_simgos_accounts WHERE id = ? AND room_id IN (SELECT id FROM pic_rooms WHERE group_id = ?)',
        [id, gid],
      );
      if (!existing) fail('Akun SIMGOS tidak ditemukan pada kelompok ini.');
    }

    const now = nowSql();
    const row: Record<string, unknown> = {
      room_id: roomId,
      account_name: accountName,
      username,
      notes,
      updated_at: now,
    };
    if (newPassword !== '') {
      row.password_encrypted = this.simgosCrypto.encryptPassword(newPassword);
    }

    if (id > 0) {
      await this.prisma.dbUpdate('pic_simgos_accounts', row, 'id = ?', [id]);
    } else {
      row.created_at = now;
      id = await this.prisma.dbInsert('pic_simgos_accounts', row);
    }
    return { id };
  }

  async picSimgosAccountDelete(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
    rawAccountId: unknown,
  ): Promise<{ id: number }> {
    const [, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const id = toInt(rawAccountId, 0);
    const row = await this.prisma.dbOne(
      `SELECT a.id FROM pic_simgos_accounts a INNER JOIN pic_rooms r ON r.id = a.room_id
       WHERE a.id = ? AND r.group_id = ?`,
      [id, toInt(group.id)],
    );
    if (!row) fail('Akun SIMGOS tidak ditemukan pada kelompok ini.');
    await this.prisma.dbExec('DELETE FROM pic_simgos_accounts WHERE id = ?', [id]);
    return { id };
  }

  async picWorkspaceLogbookSave(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
    rawData: unknown,
  ): Promise<{ id: number }> {
    const [actor, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const gid = toInt(group.id);
    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, any>)
        : {};
    const roomId = toInt(data.roomId, 0);
    if (
      roomId > 0 &&
      !(await this.prisma.dbOne(
        'SELECT id FROM pic_rooms WHERE id = ? AND group_id = ?',
        [roomId, gid],
      ))
    ) {
      fail('Ruangan tidak terdaftar pada kelompok ini.');
    }

    const date = simReqDate(data.date, 'Tanggal logbook');
    const activity = cut(String(data.activity ?? '').trim(), 220);
    const status = s(data.status || 'Progress');
    const notes = cut(String(data.notes ?? '').trim(), 2000);

    if (!activity) fail('Aktivitas logbook wajib diisi.');
    if (!['Progress', 'Done', 'Problem'].includes(status)) {
      fail('Status logbook tidak valid.');
    }
    if (status === 'Problem' && !notes) {
      fail('Catatan wajib diisi untuk aktivitas berstatus Problem.');
    }

    const id = await this.prisma.dbInsert('pic_workspace_logbook', {
      group_id: gid,
      room_id: roomId > 0 ? roomId : null,
      log_date: date,
      activity,
      status,
      notes,
      created_by_id: actor.id,
      created_by: cut(actor.nama || actor.username, 150),
      created_at: nowSql(),
    });
    return { id };
  }

  async picWorkspaceLogbookDelete(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
    rawEntryId: unknown,
  ): Promise<{ id: number }> {
    const [actor, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const id = toInt(rawEntryId, 0);
    const entry = await this.prisma.dbOne(
      'SELECT id, created_by_id FROM pic_workspace_logbook WHERE id = ? AND group_id = ?',
      [id, toInt(group.id)],
    );
    if (!entry) fail('Catatan logbook tidak ditemukan pada kelompok ini.');
    const isAdmin = actor.role.toLowerCase() === 'admin';
    if (!isAdmin && s(entry.created_by_id) !== actor.id) {
      fail('Hanya pembuat catatan atau Admin yang dapat menghapus logbook ini.');
    }
    await this.prisma.dbExec('DELETE FROM pic_workspace_logbook WHERE id = ?', [
      id,
    ]);
    return { id };
  }

  async picRoomSave(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
    rawData: unknown,
  ): Promise<{ id: number }> {
    const [, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const gid = toInt(group.id);
    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, any>)
        : {};
    let id = Math.max(0, toInt(data.id, 0));
    const name = cut(String(data.name ?? '').trim(), 120);
    const status = s(data.status || 'Aktif');

    if (!name) fail('Nama ruangan wajib diisi.');
    if (!['Aktif', 'Nonaktif'].includes(status)) fail('Status ruangan tidak valid.');
    const dup = await this.prisma.dbOne(
      'SELECT id FROM pic_rooms WHERE room_name = ? AND id <> ? LIMIT 1',
      [name, id],
    );
    if (dup) fail('Ruangan tersebut sudah terdaftar pada kelompok PIC lain.');

    const now = nowSql();
    if (id > 0) {
      const exists = await this.prisma.dbOne(
        'SELECT id FROM pic_rooms WHERE id = ? AND group_id = ?',
        [id, gid],
      );
      if (!exists) fail('Ruangan tidak ditemukan pada kelompok ini.');
      await this.prisma.dbUpdate(
        'pic_rooms',
        { room_name: name, status, updated_at: now },
        'id = ?',
        [id],
      );
    } else {
      id = await this.prisma.dbInsert('pic_rooms', {
        group_id: gid,
        room_name: name,
        status,
        created_at: now,
        updated_at: now,
      });
    }

    if (status === 'Aktif' && s(group.status) === 'Aktif') {
      await this.backfillGroupTickets(gid);
    }
    this.realtime.notifyWorkspaceChanged({ action: 'room_saved', groupId: gid });
    return { id };
  }

  async picRoomDelete(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
    rawRoomId: unknown,
  ): Promise<{ id: number }> {
    const [, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const gid = toInt(group.id);
    const id = toInt(rawRoomId, 0);
    const exists = await this.prisma.dbOne(
      'SELECT id FROM pic_rooms WHERE id = ? AND group_id = ?',
      [id, gid],
    );
    if (!exists) fail('Ruangan tidak ditemukan pada kelompok ini.');

    const now = nowSql();
    await this.prisma.dbUpdate(
      'pic_rooms',
      { status: 'Nonaktif', updated_at: now },
      'id = ?',
      [id],
    );
    await this.prisma.dbUpdate(
      'pic_room_accounts',
      { status: 'Nonaktif', updated_at: now },
      'room_id = ?',
      [id],
    );
    await this.prisma.dbExec(
      `DELETE s FROM pic_room_sessions s
       INNER JOIN pic_room_accounts a ON a.id = s.account_id WHERE a.room_id = ?`,
      [id],
    );
    this.realtime.notifyWorkspaceChanged({ action: 'room_deleted', groupId: gid });
    return { id };
  }

  async picAccountSave(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
    rawData: unknown,
  ): Promise<{ id: number }> {
    const [, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const gid = toInt(group.id);
    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, any>)
        : {};
    let id = Math.max(0, toInt(data.id, 0));
    const roomId = toInt(data.roomId, 0);
    if (
      !(await this.prisma.dbOne(
        'SELECT id FROM pic_rooms WHERE id = ? AND group_id = ?',
        [roomId, gid],
      ))
    ) {
      fail('Pilih ruangan yang terdaftar pada kelompok ini.');
    }

    const username = String(data.username ?? '').trim();
    const displayName = cut(String(data.displayName ?? '').trim(), 120);
    const newPassword = String(data.newPassword ?? '');
    const status = s(data.status || 'Aktif');

    if (!/^[A-Za-z0-9._-]{3,80}$/.test(username)) {
      fail(
        'Username harus 3–80 karakter (huruf, angka, titik, garis bawah, atau tanda hubung).',
      );
    }
    if (!displayName) fail('Nama pelapor akun ruangan wajib diisi.');
    if (!['Aktif', 'Nonaktif'].includes(status)) fail('Status akun ruangan tidak valid.');
    if (id === 0 && (newPassword.length < 8 || newPassword.length > 72)) {
      fail('Password akun ruangan harus 8–72 karakter.');
    }
    if (newPassword !== '' && (newPassword.length < 8 || newPassword.length > 72)) {
      fail('Password akun ruangan harus 8–72 karakter.');
    }

    const dup = await this.prisma.dbOne(
      'SELECT id FROM pic_room_accounts WHERE username = ? AND id <> ? LIMIT 1',
      [username, id],
    );
    if (dup) fail('Username akun ruangan sudah digunakan.');

    const now = nowSql();
    if (id > 0) {
      const existing = await this.prisma.dbOne(
        `SELECT a.id FROM pic_room_accounts a INNER JOIN pic_rooms r ON r.id = a.room_id
         WHERE a.id = ? AND r.group_id = ?`,
        [id, gid],
      );
      if (!existing) fail('Akun ruangan tidak ditemukan pada kelompok ini.');
      const upd: Record<string, unknown> = {
        room_id: roomId,
        username,
        display_name: displayName,
        status,
        updated_at: now,
      };
      if (newPassword !== '') {
        upd.password_hash = hashPassword(newPassword);
      }
      await this.prisma.dbUpdate('pic_room_accounts', upd, 'id = ?', [id]);
      await this.prisma.dbExec(
        'DELETE FROM pic_room_sessions WHERE account_id = ?',
        [id],
      );
    } else {
      id = await this.prisma.dbInsert('pic_room_accounts', {
        room_id: roomId,
        username,
        display_name: displayName,
        password_hash: hashPassword(newPassword),
        status,
        created_at: now,
        updated_at: now,
      });
    }
    return { id };
  }

  async picAccountDelete(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
    rawAccountId: unknown,
  ): Promise<{ id: number }> {
    const [, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const id = toInt(rawAccountId, 0);
    const row = await this.prisma.dbOne(
      `SELECT a.id FROM pic_room_accounts a INNER JOIN pic_rooms r ON r.id = a.room_id
       WHERE a.id = ? AND r.group_id = ?`,
      [id, toInt(group.id)],
    );
    if (!row) fail('Akun ruangan tidak ditemukan pada kelompok ini.');
    await this.prisma.dbUpdate(
      'pic_room_accounts',
      { status: 'Nonaktif', updated_at: nowSql() },
      'id = ?',
      [id],
    );
    await this.prisma.dbExec(
      'DELETE FROM pic_room_sessions WHERE account_id = ?',
      [id],
    );
    return { id };
  }

  async picRemoteSave(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
    rawData: unknown,
  ): Promise<{ id: number }> {
    const [, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const gid = toInt(group.id);
    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, any>)
        : {};
    let id = Math.max(0, toInt(data.id, 0));
    const roomId = toInt(data.roomId, 0);
    if (
      !(await this.prisma.dbOne(
        'SELECT id FROM pic_rooms WHERE id = ? AND group_id = ?',
        [roomId, gid],
      ))
    ) {
      fail('Pilih ruangan yang terdaftar pada kelompok ini.');
    }

    const type = s(data.type);
    if (!['AnyDesk', 'UltraViewer', 'IP'].includes(type)) {
      fail('Jenis akses remote tidak valid.');
    }
    const value = cut(String(data.value ?? '').trim(), 180);
    const deviceNote = cut(String(data.deviceNote ?? '').trim(), 180);
    const notes = cut(String(data.notes ?? '').trim(), 2000);
    if (!value) fail('ID atau alamat akses wajib diisi.');
    if (!deviceNote) fail('Keterangan PC wajib diisi.');

    const now = nowSql();
    const row: Record<string, unknown> = {
      room_id: roomId,
      access_type: type,
      access_value: value,
      device_note: deviceNote,
      notes,
      updated_at: now,
    };

    if (id > 0) {
      const exists = await this.prisma.dbOne(
        `SELECT x.id FROM pic_remote_access x INNER JOIN pic_rooms r ON r.id = x.room_id
         WHERE x.id = ? AND r.group_id = ?`,
        [id, gid],
      );
      if (!exists) fail('Data remote akses tidak ditemukan pada kelompok ini.');
      await this.prisma.dbUpdate('pic_remote_access', row, 'id = ?', [id]);
    } else {
      row.created_at = now;
      id = await this.prisma.dbInsert('pic_remote_access', row);
    }
    return { id };
  }

  async picRemoteDelete(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
    rawRemoteId: unknown,
  ): Promise<{ id: number }> {
    const [, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const id = toInt(rawRemoteId, 0);
    const row = await this.prisma.dbOne(
      `SELECT x.id FROM pic_remote_access x INNER JOIN pic_rooms r ON r.id = x.room_id
       WHERE x.id = ? AND r.group_id = ?`,
      [id, toInt(group.id)],
    );
    if (!row) fail('Data remote akses tidak ditemukan pada kelompok ini.');
    await this.prisma.dbExec('DELETE FROM pic_remote_access WHERE id = ?', [id]);
    return { id };
  }

  async picSaveTicket(
    token: unknown,
    rawGroupId: unknown,
    rawPassword: unknown,
    rawData: unknown,
  ): Promise<TicketDto> {
    const [actor, group] = await this.verifyGroupAccess(
      token,
      rawGroupId,
      rawPassword,
    );
    const gid = toInt(group.id);
    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, any>)
        : {};
    const roomName = cut(String(data.ruangan ?? '').trim(), 120);
    if (
      !(await this.prisma.dbOne(
        "SELECT id FROM pic_rooms WHERE group_id = ? AND room_name = ? AND status = 'Aktif'",
        [gid, roomName],
      ))
    ) {
      fail('Pilih ruangan aktif pada kelompok PIC ini.');
    }
    const description = String(data.deskripsi ?? '').trim();
    if (Array.from(description).length < 10) {
      fail('Deskripsi kendala minimal 10 karakter.');
    }
    return this.tickets.saveTicket({
      tglLapor: todayStr(),
      jamLapor: nowHm(),
      ruangan: roomName,
      pelapor: cut(String(data.pelapor ?? '').trim(), 120),
      kontak: cut(String(data.kontak ?? '').trim(), 60),
      kategoriInduk: data.kategoriInduk ?? '',
      kategoriSub: data.kategoriSub ?? '',
      deskripsi: description,
      prioritas: data.prioritas ?? 'Sedang',
      status: 'Open',
      petugas: '',
      sumber: 'PIC',
      picGroupId: gid,
      picAssignedBy: actor.nama || actor.username,
    });
  }

  async syncTicketAssignment(
    ticketNo: string,
    roomName: string,
    requestedGroupId: unknown = null,
    assignedBy = '',
  ): Promise<void> {
    let groupId = toInt(requestedGroupId, 0);
    const source = groupId > 0 ? 'Manual' : 'Otomatis';
    if (groupId > 0) {
      const mapping = await this.prisma.dbOne(
        `SELECT r.id FROM pic_rooms r INNER JOIN pic_groups g ON g.id = r.group_id
         WHERE r.group_id = ? AND r.room_name = ? AND r.status = 'Aktif' AND g.status = 'Aktif' LIMIT 1`,
        [groupId, roomName],
      );
      if (!mapping) fail('Kelompok PIC yang dipilih tidak menangani ruangan tiket ini.');
    } else {
      const mapping = await this.prisma.dbOne(
        `SELECT r.group_id FROM pic_rooms r INNER JOIN pic_groups g ON g.id = r.group_id
         WHERE r.room_name = ? AND r.status = 'Aktif' AND g.status = 'Aktif' LIMIT 1`,
        [roomName],
      );
      groupId = toInt(mapping?.group_id, 0);
    }

    if (groupId < 1) {
      const historical = await this.prisma.dbOne(
        `SELECT a.group_id FROM pic_ticket_assignments a
         INNER JOIN pic_rooms r ON r.group_id = a.group_id
         WHERE a.ticket_no = ? AND r.room_name = ? LIMIT 1`,
        [ticketNo, roomName],
      );
      if (historical) return;
      await this.prisma.dbExec(
        'DELETE FROM pic_ticket_assignments WHERE ticket_no = ?',
        [ticketNo],
      );
      return;
    }

    await this.prisma.dbExec(
      `INSERT INTO pic_ticket_assignments (ticket_no, group_id, assignment_source, assigned_by, assigned_at)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE group_id = VALUES(group_id),
         assignment_source = VALUES(assignment_source),
         assigned_by = VALUES(assigned_by),
         assigned_at = VALUES(assigned_at)`,
      [ticketNo, groupId, source, cut(assignedBy, 150), nowSql()],
    );
  }

  async picRoomLogin(
    rawUsername: unknown,
    rawPassword: unknown,
  ): Promise<Record<string, any>> {
    await this.portal.portalEnter();
    const user = String(rawUsername ?? '').trim();
    const pass = String(rawPassword ?? '');
    if (!user || !pass) fail('Username dan password wajib diisi.');

    const ip = getRequestContext().clientIp || '127.0.0.1';
    const key = createHash('sha256')
      .update(`${user.toLowerCase()}|${ip}`)
      .digest('hex');
    if (
      !(await this.portal.checkRateLimit(`pic_login_${key}`, 8, 900)) ||
      !(await this.portal.checkRateLimit('pic_login_all', 300, 600))
    ) {
      fail('Terlalu banyak percobaan masuk. Coba kembali beberapa menit lagi.');
    }

    const account = await this.prisma.dbOne(
      `SELECT a.id, a.username, a.display_name, a.password_hash, r.id AS room_id, r.room_name,
              g.name AS group_name
       FROM pic_room_accounts a
       INNER JOIN pic_rooms r ON r.id = a.room_id
       INNER JOIN pic_groups g ON g.id = r.group_id
       WHERE a.username = ? AND a.status = 'Aktif' AND r.status = 'Aktif' AND g.status = 'Aktif'
       LIMIT 1`,
      [user],
    );
    if (!account || !verifyPasswordHash(pass, s(account.password_hash))) {
      fail('Username atau password tidak sesuai.');
    }

    const token = randomHex(32);
    const tokenHash = createHash('sha256').update(token).digest('hex');
    await this.prisma.dbExec(
      'INSERT INTO pic_room_sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)',
      [tokenHash, toInt(account.id), futureSql(12 * 3600)],
    );

    return {
      token,
      displayName: s(account.display_name),
      roomName: s(account.room_name),
      groupName: s(account.group_name),
    };
  }

  private async getRoomActor(rawToken: unknown): Promise<DbRow> {
    const token = s(rawToken);
    if (!token) fail('Sesi akun ruangan tidak ditemukan. Silakan masuk kembali.');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const row = await this.prisma.dbOne(
      `SELECT a.id, a.username, a.display_name, r.id AS room_id, r.room_name, g.id AS group_id
       FROM pic_room_sessions s
       INNER JOIN pic_room_accounts a ON a.id = s.account_id
       INNER JOIN pic_rooms r ON r.id = a.room_id
       INNER JOIN pic_groups g ON g.id = r.group_id
       WHERE s.token_hash = ? AND s.expires_at >= ?
         AND a.status = 'Aktif' AND r.status = 'Aktif' AND g.status = 'Aktif'
       LIMIT 1`,
      [tokenHash, nowSql()],
    );
    if (!row) fail('Sesi akun ruangan berakhir. Silakan masuk kembali.');
    return row;
  }

  async picRoomLogout(rawToken: unknown): Promise<{ ok: true }> {
    const token = s(rawToken);
    if (token) {
      const tokenHash = createHash('sha256').update(token).digest('hex');
      await this.prisma.dbExec(
        'DELETE FROM pic_room_sessions WHERE token_hash = ?',
        [tokenHash],
      );
    }
    return { ok: true };
  }

  async picRoomCreateTicket(
    rawToken: unknown,
    rawData: unknown,
  ): Promise<Record<string, any>> {
    await this.portal.portalEnter();
    const account = await this.getRoomActor(rawToken);
    if (
      !(await this.portal.checkRateLimit(
        `pic_submit_${toInt(account.id)}`,
        6,
        600,
      ))
    ) {
      fail('Terlalu banyak laporan dari akun ini. Silakan coba beberapa menit lagi.');
    }

    const data =
      rawData && typeof rawData === 'object'
        ? (rawData as Record<string, any>)
        : {};
    const description = cut(String(data.deskripsi ?? '').trim(), 1500);
    if (Array.from(description).length < 10) {
      fail('Deskripsi kendala minimal 10 karakter.');
    }

    const ticket = await this.tickets.saveTicket({
      tglLapor: todayStr(),
      jamLapor: nowHm(),
      ruangan: s(account.room_name),
      pelapor: s(account.display_name),
      kontak: cut(String(data.kontak ?? '').trim(), 60),
      kategoriInduk: cut(String(data.kategoriInduk ?? '').trim(), 120),
      kategoriSub: cut(String(data.kategoriSub ?? '').trim(), 120),
      deskripsi: description,
      prioritas: data.mendesak ? 'Tinggi' : 'Sedang',
      status: 'Open',
      petugas: '',
      sumber: 'Portal',
      picGroupId: toInt(account.group_id),
      picAssignedBy: s(account.username),
    });

    return {
      noTiket: ticket.noTiket,
      tglLapor: ticket.tglLapor,
      ruangan: ticket.ruangan,
    };
  }

  async picRoomInit(): Promise<Record<string, any>> {
    const refs = await this.auth.getRefs();
    return { kategori: refs.kategoriOptions };
  }
}
