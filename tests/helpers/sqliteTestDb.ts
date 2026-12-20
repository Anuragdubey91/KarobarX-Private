import { DatabaseSync } from 'node:sqlite';
import type * as SQLite from 'expo-sqlite';
import { SQLITE_MIGRATIONS } from '@/database/migrations';
import { __setTestDatabase } from '@/database/sqlite';

export interface SpyDbOptions {
  skipMigrations?: boolean;
  onBeginExclusive?: () => void;
  onBeginWeb?: () => void;
}

export function createInMemoryTestDb(options?: SpyDbOptions): SQLite.SQLiteDatabase {
  const native = new DatabaseSync(':memory:');
  native.exec('PRAGMA foreign_keys = ON;');
  let inTxn = false;

  const flattenParams = (params: unknown[]): Array<string | number | null | Uint8Array> => {
    const arr = params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
    return arr.map((v) => (v === undefined ? null : (v as string | number | null | Uint8Array)));
  };

  const adapter = {
    isInTransactionSync() {
      return inTxn;
    },
    async execAsync(sql: string) {
      native.exec(sql);
    },
    async runAsync(sql: string, ...params: unknown[]) {
      const stmt = native.prepare(sql);
      const res = stmt.run(...flattenParams(params));
      return {
        lastInsertRowId: Number(res.lastInsertRowid ?? 0),
        changes: Number(res.changes ?? 0),
      };
    },
    async getFirstAsync<T>(sql: string, ...params: unknown[]): Promise<T | null> {
      const stmt = native.prepare(sql);
      const row = stmt.get(...flattenParams(params));
      return (row as T | undefined) ?? null;
    },
    async getAllAsync<T>(sql: string, ...params: unknown[]): Promise<T[]> {
      const stmt = native.prepare(sql);
      return stmt.all(...flattenParams(params)) as T[];
    },
    async withTransactionAsync(fn: () => Promise<void>) {
      options?.onBeginWeb?.();
      if (inTxn) {
        throw new Error('cannot start a transaction within a transaction');
      }
      inTxn = true;
      native.exec('BEGIN');
      try {
        await fn();
        native.exec('COMMIT');
      } catch (err) {
        native.exec('ROLLBACK');
        throw err;
      } finally {
        inTxn = false;
      }
    },
    async withExclusiveTransactionAsync(fn: (txn: SQLite.SQLiteDatabase) => Promise<void>) {
      options?.onBeginExclusive?.();
      if (inTxn) {
        throw new Error('cannot start a transaction within a transaction');
      }
      inTxn = true;
      native.exec('BEGIN IMMEDIATE');
      try {
        await fn(adapter as unknown as SQLite.SQLiteDatabase);
        native.exec('COMMIT');
      } catch (err) {
        native.exec('ROLLBACK');
        throw err;
      } finally {
        inTxn = false;
      }
    },
  };

  if (!options?.skipMigrations) {
    for (const m of SQLITE_MIGRATIONS) {
      native.exec(m.sql);
    }
    __setTestDatabase(adapter as unknown as SQLite.SQLiteDatabase);
  }

  return adapter as unknown as SQLite.SQLiteDatabase;
}

export function teardownTestDb(): void {
  __setTestDatabase(null);
}
