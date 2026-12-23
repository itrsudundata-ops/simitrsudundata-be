import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mysqlDateToLiteral } from '../common/helpers';

export interface SqlExecutor {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

export type DbRow = Record<string, any>;

function normalizeValue(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val === 'bigint') {
    const num = Number(val);
    return Number.isSafeInteger(num) ? num : val.toString();
  }
  if (val instanceof Date) {
    return mysqlDateToLiteral(val);
  }
  if (Buffer.isBuffer(val)) {
    return val.toString('utf8');
  }
  if (typeof val === 'object') {
    // Prisma.Decimal or decimal.js object
    const obj = val as Record<string, unknown>;
    if (typeof obj.toFixed === 'function' && typeof obj.toNumber === 'function') {
      return (obj as { toNumber: () => number }).toNumber();
    }
  }
  return val;
}

function normalizeRow(row: Record<string, unknown>): DbRow {
  const out: DbRow = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = normalizeValue(v);
  }
  return out;
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly txStorage = new AsyncLocalStorage<SqlExecutor>();

  async onModuleInit(): Promise<void> {
    await this.$connect();
    await this.$executeRawUnsafe("SET time_zone = '+08:00'");
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  private executor(): SqlExecutor {
    return this.txStorage.getStore() ?? this;
  }

  /**
   * Runs `fn` inside an InnoDB transaction.
   * Supports nested calls seamlessly via AsyncLocalStorage (just like db_tx in includes/db.php).
   */
  async tx<T>(fn: () => Promise<T>): Promise<T> {
    if (this.txStorage.getStore()) {
      return fn();
    }
    return this.$transaction(
      async (txClient) => {
        return this.txStorage.run(txClient as unknown as SqlExecutor, fn);
      },
      {
        maxWait: 15000,
        timeout: 60000,
      },
    );
  }

  async dbAll(sql: string, params: unknown[] = []): Promise<DbRow[]> {
    const rows = await this.executor().$queryRawUnsafe<Record<string, unknown>[]>(
      sql,
      ...params,
    );
    if (!Array.isArray(rows)) return [];
    return rows.map(normalizeRow);
  }

  async dbOne(sql: string, params: unknown[] = []): Promise<DbRow | null> {
    const rows = await this.dbAll(sql, params);
    return rows.length > 0 ? rows[0] : null;
  }

  async dbVal<T = any>(sql: string, params: unknown[] = []): Promise<T | null> {
    const row = await this.dbOne(sql, params);
    if (!row) return null;
    const keys = Object.keys(row);
    return keys.length > 0 ? (row[keys[0]] as T) : null;
  }

  async dbExec(sql: string, params: unknown[] = []): Promise<number> {
    const count = await this.executor().$executeRawUnsafe(sql, ...params);
    return Number(count);
  }

  /**
   * Inserts a row into `table` and returns `LAST_INSERT_ID()` on the exact same connection.
   */
  async dbInsert(table: string, data: Record<string, unknown>): Promise<number> {
    const cols = Object.keys(data);
    if (cols.length === 0) return 0;
    const placeholders = cols.map(() => '?').join(', ');
    const colList = cols.map((c) => `\`${c}\``).join(', ');
    const sql = `INSERT INTO \`${table}\` (${colList}) VALUES (${placeholders})`;
    const values = cols.map((c) => data[c]);

    const runOn = async (exec: SqlExecutor): Promise<number> => {
      await exec.$executeRawUnsafe(sql, ...values);
      const idRows = await exec.$queryRawUnsafe<Array<{ id: bigint | number }>>(
        'SELECT LAST_INSERT_ID() AS id',
      );
      const rawId = idRows?.[0]?.id ?? 0;
      return Number(rawId);
    };

    const currentTx = this.txStorage.getStore();
    if (currentTx) {
      return runOn(currentTx);
    }
    return this.$transaction(async (txClient) => runOn(txClient as unknown as SqlExecutor));
  }

  async dbUpdate(
    table: string,
    data: Record<string, unknown>,
    where: string,
    whereParams: unknown[] = [],
  ): Promise<number> {
    const cols = Object.keys(data);
    if (cols.length === 0) return 0;
    const setClause = cols.map((c) => `\`${c}\` = ?`).join(', ');
    const sql = `UPDATE \`${table}\` SET ${setClause} WHERE ${where}`;
    const values = [...cols.map((c) => data[c]), ...whereParams];
    return this.dbExec(sql, values);
  }
}
