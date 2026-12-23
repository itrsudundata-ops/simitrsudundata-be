import { Injectable, Logger } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import type { SessionUserDto } from '@simita/shared';
import { PrismaService, type DbRow } from '../prisma/prisma.service';
import { fmtDatetime, nowCompactStamp, nowSql, s, toInt } from '../common/helpers';
import { getRequestContext } from '../common/request-context';

export interface AuditInput {
  actor?: Partial<SessionUserDto> | null;
  action: string;
  module: string;
  entityType: string;
  entityId: string | number;
  before?: unknown;
  after?: unknown;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);
  private tableReady = false;

  constructor(private readonly prisma: PrismaService) {}

  private async ensureTable(): Promise<void> {
    if (this.tableReady) return;
    await this.prisma.dbExec(`
      CREATE TABLE IF NOT EXISTS global_audit_log (
        id VARCHAR(48) NOT NULL PRIMARY KEY,
        actor_id VARCHAR(40) NOT NULL DEFAULT '',
        actor_name VARCHAR(120) NOT NULL DEFAULT '',
        actor_role VARCHAR(40) NOT NULL DEFAULT '',
        action VARCHAR(80) NOT NULL,
        module VARCHAR(60) NOT NULL,
        entity_type VARCHAR(60) NOT NULL DEFAULT '',
        entity_id VARCHAR(80) NOT NULL DEFAULT '',
        before_json LONGTEXT NULL,
        after_json LONGTEXT NULL,
        ip_address VARCHAR(64) NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL,
        KEY idx_gaud_created (created_at),
        KEY idx_gaud_module (module),
        KEY idx_gaud_action (action)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    this.tableReady = true;
  }

  private safeJson(val: unknown): string | null {
    if (val === undefined || val === null) return null;
    try {
      return JSON.stringify(val);
    } catch {
      return null;
    }
  }

  async log(input: AuditInput): Promise<void> {
    try {
      await this.ensureTable();
      const ctx = getRequestContext();
      const actor = input.actor || ctx.user || null;
      const id = `AUD-${nowCompactStamp()}-${randomInt(1000, 9999)}`;
      await this.prisma.dbInsert('global_audit_log', {
        id,
        actor_id: s(actor?.id),
        actor_name: s(actor?.nama || actor?.username) || 'Sistem',
        actor_role: s(actor?.role),
        action: s(input.action).slice(0, 80),
        module: s(input.module).slice(0, 60),
        entity_type: s(input.entityType).slice(0, 60),
        entity_id: s(input.entityId).slice(0, 80),
        before_json: this.safeJson(input.before),
        after_json: this.safeJson(input.after),
        ip_address: s(ctx.clientIp).slice(0, 64),
        created_at: nowSql(),
      });
    } catch (err) {
      this.logger.warn(`Failed to write global audit log: ${(err as Error).message}`);
    }
  }

  async list(filters: {
    module?: string;
    action?: string;
    query?: string;
    limit?: number;
  } = {}): Promise<Array<Record<string, any>>> {
    await this.ensureTable();
    const limit = Math.min(Math.max(toInt(filters.limit, 200), 1), 500);
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (s(filters.module)) {
      clauses.push('module = ?');
      params.push(s(filters.module));
    }
    if (s(filters.action)) {
      clauses.push('action = ?');
      params.push(s(filters.action));
    }
    if (s(filters.query)) {
      const like = `%${s(filters.query)}%`;
      clauses.push('(actor_name LIKE ? OR action LIKE ? OR entity_id LIKE ? OR before_json LIKE ? OR after_json LIKE ?)');
      params.push(like, like, like, like, like);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await this.prisma.dbAll(
      `SELECT * FROM global_audit_log ${where} ORDER BY created_at DESC, id DESC LIMIT ${limit}`,
      params,
    );
    return rows.map((r: DbRow) => ({
      id: s(r.id),
      actorId: s(r.actor_id),
      actorName: s(r.actor_name),
      actorRole: s(r.actor_role),
      action: s(r.action),
      module: s(r.module),
      entityType: s(r.entity_type),
      entityId: s(r.entity_id),
      beforeJson: r.before_json ? String(r.before_json) : null,
      afterJson: r.after_json ? String(r.after_json) : null,
      ipAddress: s(r.ip_address),
      createdAt: fmtDatetime(r.created_at),
    }));
  }
}
