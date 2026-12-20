import * as SQLite from 'expo-sqlite';
import { Platform } from 'react-native';
import { SQLITE_MIGRATIONS } from '@/database/migrations';

const DB_NAME = 'karobarx_v1.db';

let dbInstance: SQLite.SQLiteDatabase | null = null;
let initPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let writeQueue: Promise<unknown> = Promise.resolve();
let activeTxnDb: SQLite.SQLiteDatabase | null = null;
const inFlightTxKeys = new Map<string, Promise<unknown>>();

/**
 * Executes an async database task inside a platform-compatible transaction:
 * - Android & iOS: uses `withExclusiveTransactionAsync` for strict write isolation.
 * - Web: uses `withTransactionAsync` (the supported Expo SQLite Web API) protected
 *   by the module-level `writeQueue` mutex and re-entrancy guard.
 */
async function runPlatformTransaction<T>(
  db: SQLite.SQLiteDatabase,
  fn: (txn: SQLite.SQLiteDatabase) => Promise<T>,
): Promise<T> {
  // Prevent nested BEGIN / duplicate transaction execution if already inside an active transaction
  if (activeTxnDb) {
    return fn(activeTxnDb);
  }

  let result!: T;

  if (Platform.OS === 'web') {
    if (typeof db.isInTransactionSync === 'function' && db.isInTransactionSync()) {
      activeTxnDb = db;
      try {
        return await fn(db);
      } finally {
        activeTxnDb = null;
      }
    }

    await db.withTransactionAsync(async () => {
      activeTxnDb = db;
      try {
        result = await fn(db);
      } finally {
        activeTxnDb = null;
      }
    });
    return result;
  }

  await db.withExclusiveTransactionAsync(async (txn) => {
    const txnDb = txn as unknown as SQLite.SQLiteDatabase;
    activeTxnDb = txnDb;
    try {
      result = await fn(txnDb);
    } finally {
      activeTxnDb = null;
    }
  });
  return result;
}

export async function getDatabase(): Promise<SQLite.SQLiteDatabase> {
  if (dbInstance) return dbInstance;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const db = await SQLite.openDatabaseAsync(DB_NAME);
    const walPragma = Platform.OS === 'web' ? '' : 'PRAGMA journal_mode = WAL;';
    await db.execAsync(`
      ${walPragma}
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const appliedRows = await db.getAllAsync<{ version: number }>(
      'SELECT version FROM schema_migrations ORDER BY version ASC',
    );
    const appliedSet = new Set(appliedRows.map((r) => r.version));

    for (const migration of SQLITE_MIGRATIONS) {
      if (!appliedSet.has(migration.version)) {
        await runPlatformTransaction(db, async (txn) => {
          // Re-check inside transaction to guarantee migrations never execute twice
          const already = await txn.getFirstAsync<{ version: number }>(
            'SELECT version FROM schema_migrations WHERE version = ?',
            migration.version,
          );
          if (already) return;

          await txn.execAsync(migration.sql);
          await txn.runAsync(
            'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
            migration.version,
            migration.name,
            new Date().toISOString(),
          );
        });
      }
    }

    dbInstance = db;
    return db;
  })().catch((err) => {
    initPromise = null;
    throw err;
  });

  return initPromise;
}

export interface DbTransactionOptions {
  /** Optional deduplication key to coalesce duplicate in-flight transactions */
  dedupeKey?: string;
}

/**
 * Serializes write transactions across all platforms so concurrent UI actions
 * and background sync never collide or interleave on Web or Native SQLite.
 */
export async function withDbTransaction<T>(
  fn: (db: SQLite.SQLiteDatabase) => Promise<T>,
  options?: DbTransactionOptions,
): Promise<T> {
  if (activeTxnDb) {
    return fn(activeTxnDb);
  }

  const dedupeKey = options?.dedupeKey;
  if (dedupeKey && inFlightTxKeys.has(dedupeKey)) {
    return inFlightTxKeys.get(dedupeKey) as Promise<T>;
  }

  const run = writeQueue.then(async () => {
    const db = await getDatabase();
    return runPlatformTransaction(db, fn);
  });

  if (dedupeKey) {
    inFlightTxKeys.set(dedupeKey, run);
    run.finally(() => {
      inFlightTxKeys.delete(dedupeKey);
    }).catch(() => undefined);
  }

  writeQueue = run.catch(() => undefined);
  return run;
}

/** Allows injecting an in-memory mock database in unit tests */
export function __setTestDatabase(db: SQLite.SQLiteDatabase | null): void {
  dbInstance = db;
  initPromise = db ? Promise.resolve(db) : null;
  writeQueue = Promise.resolve();
  activeTxnDb = null;
  inFlightTxKeys.clear();
}
