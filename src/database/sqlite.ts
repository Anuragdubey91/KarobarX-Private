import * as SQLite from 'expo-sqlite';
import { Platform } from 'react-native';
import { SQLITE_MIGRATIONS } from '@/database/migrations';

const DB_NAME = 'karobarx_v1.db';
const WEB_SINGLETON_KEY = Symbol.for('karobarx.sqlite.webSingleton');
const OPFS_RETRY_DELAYS_MS = [150, 300, 500, 800];

export class OpfsMultiTabLockError extends Error {
  readonly isOpfsMultiTabLock = true;
  readonly isAuthCallback: boolean;

  constructor(isAuthCallback = false) {
    super(
      isAuthCallback
        ? 'Email verification succeeded and your session is saved, but KarobarX is open in another browser tab holding the local SQLite OPFS lock. Switch to your active KarobarX tab or close the other tab and tap Retry.'
        : 'KarobarX is already open in another browser tab holding the local SQLite OPFS file lock. Close the other KarobarX tab and tap Retry.',
    );
    this.name = 'OpfsMultiTabLockError';
    this.isAuthCallback = isAuthCallback;
  }
}

export function isOpfsLockError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof OpfsMultiTabLockError) return true;
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return (
    msg.includes('createSyncAccessHandle') ||
    msg.includes('NoModificationAllowedError') ||
    msg.includes('Access Handles cannot be created')
  );
}

interface WebSqliteSingletonState {
  dbInstance: SQLite.SQLiteDatabase | null;
  initPromise: Promise<SQLite.SQLiteDatabase> | null;
  unloadBound: boolean;
}

function getWebSingleton(): WebSqliteSingletonState {
  const g = globalThis as typeof globalThis & { [WEB_SINGLETON_KEY]?: WebSqliteSingletonState };
  if (!g[WEB_SINGLETON_KEY]) {
    g[WEB_SINGLETON_KEY] = { dbInstance: null, initPromise: null, unloadBound: false };
  }
  return g[WEB_SINGLETON_KEY];
}

interface TxnContextStore {
  getStore(): SQLite.SQLiteDatabase | undefined;
  run<T>(store: SQLite.SQLiteDatabase, fn: () => T): T;
}

function createTxnContextStore(): TxnContextStore | null {
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (name: string) => unknown } }).process;
    if (typeof proc?.getBuiltinModule === 'function') {
      const mod = proc.getBuiltinModule('async_hooks') as {
        AsyncLocalStorage?: new <T>() => {
          getStore(): T | undefined;
          run<R>(store: T, fn: () => R): R;
        };
      } | undefined;
      if (mod?.AsyncLocalStorage) {
        return new mod.AsyncLocalStorage<SQLite.SQLiteDatabase>();
      }
    }
  } catch {
    // Fallback cleanly when AsyncLocalStorage is unavailable (React Native Hermes / Browser)
  }
  return null;
}

const txnContextStore = createTxnContextStore();
let syncActiveTxnDb: SQLite.SQLiteDatabase | null = null;
let dbInstance: SQLite.SQLiteDatabase | null = null;
let initPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let writeQueue: Promise<unknown> = Promise.resolve();
const inFlightTxKeys = new Map<string, Promise<unknown>>();

function hasWebAuthRedirectInUrl(): boolean {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return false;
  try {
    const href = window.location?.href ?? '';
    return (
      href.includes('access_token=') ||
      href.includes('refresh_token=') ||
      href.includes('code=') ||
      href.includes('token_hash=') ||
      href.includes('type=signup') ||
      href.includes('type=recovery')
    );
  } catch {
    return false;
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openDatabaseWithWebOpfsRetry(): Promise<SQLite.SQLiteDatabase> {
  if (Platform.OS !== 'web') {
    return SQLite.openDatabaseAsync(DB_NAME);
  }

  let lastError: unknown;
  for (let attempt = 0; attempt <= OPFS_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await SQLite.openDatabaseAsync(DB_NAME);
    } catch (err) {
      lastError = err;
      if (!isOpfsLockError(err) || attempt === OPFS_RETRY_DELAYS_MS.length) {
        break;
      }
      await sleepMs(OPFS_RETRY_DELAYS_MS[attempt]);
    }
  }

  if (isOpfsLockError(lastError)) {
    throw new OpfsMultiTabLockError(hasWebAuthRedirectInUrl());
  }
  throw lastError;
}

function bindWebUnloadCleanup(): void {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return;
  const singleton = getWebSingleton();
  if (singleton.unloadBound || typeof window.addEventListener !== 'function') return;
  singleton.unloadBound = true;

  const releaseDbOnLeave = () => {
    const current = singleton.dbInstance ?? dbInstance;
    singleton.dbInstance = null;
    singleton.initPromise = null;
    dbInstance = null;
    initPromise = null;
    if (current && typeof current.closeAsync === 'function') {
      current.closeAsync().catch(() => undefined);
    }
  };

  window.addEventListener('pagehide', releaseDbOnLeave);
  window.addEventListener('beforeunload', releaseDbOnLeave);
}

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
  // Reuse ONLY if strictly inside the same active async call chain (or synchronous frame),
  // NEVER across unrelated concurrent callers awaiting on different async continuations.
  const inheritedTxn = txnContextStore?.getStore() ?? syncActiveTxnDb;
  if (inheritedTxn) {
    return fn(inheritedTxn);
  }

  const invokeWithContext = (txnDb: SQLite.SQLiteDatabase): Promise<T> => {
    const exec = () => {
      syncActiveTxnDb = txnDb;
      try {
        return fn(txnDb);
      } finally {
        syncActiveTxnDb = null;
      }
    };
    return txnContextStore ? txnContextStore.run(txnDb, exec) : exec();
  };

  let result!: T;

  if (Platform.OS === 'web') {
    await db.withTransactionAsync(async () => {
      result = await invokeWithContext(db);
    });
    return result;
  }

  await db.withExclusiveTransactionAsync(async (txn) => {
    const txnDb = txn as unknown as SQLite.SQLiteDatabase;
    result = await invokeWithContext(txnDb);
  });
  return result;
}

export function isDatabaseInitialized(): boolean {
  if (dbInstance) return true;
  if (Platform.OS === 'web') {
    return Boolean(getWebSingleton().dbInstance);
  }
  return false;
}

export async function getDatabase(): Promise<SQLite.SQLiteDatabase> {
  if (dbInstance) return dbInstance;
  if (Platform.OS === 'web') {
    const webSingleton = getWebSingleton();
    if (webSingleton.dbInstance) {
      dbInstance = webSingleton.dbInstance;
      return dbInstance;
    }
    if (webSingleton.initPromise) {
      initPromise = webSingleton.initPromise;
      return initPromise;
    }
  }
  if (initPromise) return initPromise;

  bindWebUnloadCleanup();

  const pending = (async () => {
    const db = await openDatabaseWithWebOpfsRetry();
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
    if (Platform.OS === 'web') {
      getWebSingleton().dbInstance = db;
    }
    return db;
  })().catch((err) => {
    initPromise = null;
    if (Platform.OS === 'web') {
      getWebSingleton().initPromise = null;
    }
    throw err;
  });

  initPromise = pending;
  if (Platform.OS === 'web') {
    getWebSingleton().initPromise = pending;
  }

  return pending;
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
  const inheritedTxn = txnContextStore?.getStore() ?? syncActiveTxnDb;
  if (inheritedTxn) {
    return fn(inheritedTxn);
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
  const webSingleton = getWebSingleton();
  webSingleton.dbInstance = db;
  webSingleton.initPromise = db ? Promise.resolve(db) : null;
  writeQueue = Promise.resolve();
  syncActiveTxnDb = null;
  inFlightTxKeys.clear();
}
