import * as Network from 'expo-network';
import {
  syncPendingPaymentOrders,
  syncPendingSupportTickets,
} from '@/database/repositories/adminRepo';
import { withDbTransaction } from '@/database/sqlite';
import {
  getDueOutboxItems,
  getFailedOutboxCount,
  getPendingOutboxCount,
  getSyncMeta,
  markOutboxItemFailed,
  markOutboxItemSynced,
  resetFailedOutboxRetries,
  setSyncMeta,
} from '@/database/repositories/syncRepo';
import { refreshActiveShopEntitlement } from '@/services/authService';
import { getSupabase, isSupabaseConfigured } from '@/services/supabase';
import { useAuthStore } from '@/stores/authStore';
import { nowIso } from '@/utils/id';

const TABLE_SYNC_ORDER = [
  'businesses',
  'business_settings',
  'staff_members',
  'product_categories',
  'products',
  'customers',
  'suppliers',
  'quotations',
  'quotation_items',
  'delivery_orders',
  'delivery_order_items',
  'sales',
  'sale_items',
  'sale_payments',
  'sale_audit_logs',
  'held_bills',
  'purchases',
  'purchase_items',
  'purchase_payments',
  'expense_categories',
  'expenses',
  'customer_ledger',
  'supplier_ledger',
  'inventory_movements',
  'notifications',
  'staff_activity_logs',
] as const;

const PULL_PAGE_SIZE = 500;

/**
 * Compares two ISO-8601 / Postgres timestamptz strings numerically by epoch milliseconds
 * so `2026-12-20T20:00:00.000Z` vs `2026-12-20T20:00:00+00:00` always orders accurately.
 */
export function compareIsoTimestamps(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  const strA = String(a ?? '').trim();
  const strB = String(b ?? '').trim();
  if (!strA && !strB) return 0;
  if (!strA) return -1;
  if (!strB) return 1;
  const msA = Date.parse(strA);
  const msB = Date.parse(strB);
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    if (msA < msB) return -1;
    if (msA > msB) return 1;
    return 0;
  }
  return strA < strB ? -1 : strA > strB ? 1 : 0;
}

const NATURAL_NUMBER_COLUMNS: Partial<Record<string, string>> = {
  sales: 'invoice_number',
  quotations: 'quotation_number',
  delivery_orders: 'order_number',
};

let activeSyncPromise: Promise<SyncResult> | null = null;

export interface SyncResult {
  status: 'synced' | 'offline' | 'unconfigured' | 'partial' | 'error';
  pushed: number;
  pulled: number;
  pending: number;
  failed: number;
  error?: string;
}

export async function refreshSyncCounters(businessId?: string): Promise<void> {
  const [pending, failed, lastSyncedAt] = await Promise.all([
    getPendingOutboxCount(businessId),
    getFailedOutboxCount(businessId),
    businessId ? getSyncMeta(`last_synced_${businessId}`) : Promise.resolve(null),
  ]);
  useAuthStore.getState().setSyncStats({
    pendingCount: pending,
    failedCount: failed,
    lastSyncedAt,
  });
}

export async function syncNow(businessId: string, forceRetry = false): Promise<SyncResult> {
  if (activeSyncPromise) return activeSyncPromise;

  activeSyncPromise = runSyncInternal(businessId, forceRetry).finally(() => {
    activeSyncPromise = null;
  });

  return activeSyncPromise;
}

async function runSyncInternal(businessId: string, forceRetry: boolean): Promise<SyncResult> {
  const store = useAuthStore.getState();

  try {
    const net = await Network.getNetworkStateAsync();
    const isOnline = Boolean(net.isConnected && net.isInternetReachable !== false);

    if (!isOnline) {
      await refreshSyncCounters(businessId);
      store.setSyncStats({ syncState: 'offline' });
      const pending = await getPendingOutboxCount(businessId);
      return { status: 'offline', pushed: 0, pulled: 0, pending, failed: 0 };
    }

    const supabase = getSupabase();
    if (!isSupabaseConfigured || !supabase) {
      await refreshSyncCounters(businessId);
      store.setSyncStats({ syncState: 'idle' });
      const pending = await getPendingOutboxCount(businessId);
      return { status: 'unconfigured', pushed: 0, pulled: 0, pending, failed: 0 };
    }

    const { data: sessionData } = await supabase.auth.getSession();
    if (!sessionData.session) {
      await refreshSyncCounters(businessId);
      store.setSyncStats({ syncState: 'idle' });
      const pending = await getPendingOutboxCount(businessId);
      return { status: 'unconfigured', pushed: 0, pulled: 0, pending, failed: 0 };
    }

    store.setSyncStats({ syncState: 'syncing' });
    if (forceRetry) {
      await resetFailedOutboxRetries(businessId);
    }

    // 1. Push local outbox in dependency order (Pass 1: parent & child records; defer converted_sale_id until sales exist)
    let pushed = 0;
    let pushFailed = 0;
    const dueItems = await getDueOutboxItems(businessId, 200);
    const ordered = [...dueItems].sort((a, b) => {
      const idxA = TABLE_SYNC_ORDER.indexOf(a.table_name as (typeof TABLE_SYNC_ORDER)[number]);
      const idxB = TABLE_SYNC_ORDER.indexOf(b.table_name as (typeof TABLE_SYNC_ORDER)[number]);
      if (idxA !== idxB) return idxA - idxB;
      return compareIsoTimestamps(a.created_at, b.created_at);
    });

    interface DeferredConversion {
      item: (typeof ordered)[number];
      payload: Record<string, unknown>;
      convertedSaleId: string;
    }

    const deferredConversions: DeferredConversion[] = [];
    const syncedSaleIds = new Set<string>();

    for (const item of ordered) {
      try {
        const payload = JSON.parse(item.payload) as Record<string, unknown>;

        if (item.operation === 'delete') {
          let delErr: { message: string } | null = null;
          const delQuery = supabase
            .from(item.table_name)
            .delete()
            .eq('id', item.record_id);
          const scopedDel =
            item.table_name === 'businesses'
              ? await delQuery
              : await (
                  delQuery as unknown as {
                    eq: (col: string, val: string) => Promise<{ error: { message: string } | null }>;
                  }
                ).eq('business_id', businessId);
          delErr = scopedDel.error;
          if (delErr) {
            throw new Error(delErr.message);
          }
          await markOutboxItemSynced(item);
          pushed += 1;
          continue;
        }

        if (item.table_name === 'notifications' && 'is_read' in payload) {
          payload.is_read = Boolean(payload.is_read);
        }

        // Conflict guard: never overwrite newer cloud data with older local data
        const { data: cloudRow, error: fetchErr } = await supabase
          .from(item.table_name)
          .select('id, updated_at')
          .eq('id', item.record_id)
          .maybeSingle();

        if (fetchErr) {
          throw new Error(fetchErr.message);
        }

        const localUpdated = String(payload.updated_at ?? '');
        const cloudUpdated = cloudRow?.updated_at ? String(cloudRow.updated_at) : null;

        if (cloudUpdated && localUpdated && compareIsoTimestamps(cloudUpdated, localUpdated) > 0) {
          // Newer cloud data wins — drop older local push; pull phase will bring latest cloud row
          await markOutboxItemSynced(item);
          pushed += 1;
          continue;
        }

        // Two-pass safeguard: quotations/delivery_orders must exist before sales.quotation_id/delivery_order_id,
        // while converted_sale_id requires sales(id) to exist first. Push with converted_sale_id=null if new, then link in Pass 2.
        const isConvertibleParent =
          (item.table_name === 'quotations' || item.table_name === 'delivery_orders') &&
          typeof payload.converted_sale_id === 'string' &&
          payload.converted_sale_id.trim().length > 0;

        if (isConvertibleParent) {
          const convertedSaleId = String(payload.converted_sale_id).trim();
          if (!cloudRow?.id) {
            const pass1Payload = { ...payload, converted_sale_id: null };
            const { error: pass1Err } = await supabase
              .from(item.table_name)
              .upsert(pass1Payload, { onConflict: 'id' });
            if (pass1Err) {
              throw new Error(pass1Err.message);
            }
          }
          // Keep outbox item pending until Pass 2 links converted_sale_id after the sale exists on cloud
          deferredConversions.push({ item, payload, convertedSaleId });
          continue;
        }

        // Safe partial UPDATE when editing/soft-deleting remotely synced staff without modifying pin_hash
        let upsertErr: { code?: string; message: string } | null = null;
        if (item.table_name === 'staff_members' && !('pin_hash' in payload)) {
          const updatePayload = { ...payload };
          delete updatePayload.id;
          delete updatePayload.business_id;
          const res = await supabase
            .from('staff_members')
            .update(updatePayload)
            .eq('id', item.record_id)
            .eq('business_id', businessId);
          upsertErr = res.error;
        } else {
          const res = await supabase
            .from(item.table_name)
            .upsert(payload, { onConflict: 'id' });
          upsertErr = res.error;
        }

        // Compatibility fallback if remote Supabase notifications table hasn't added event_key/read_at yet
        if (
          upsertErr &&
          item.table_name === 'notifications' &&
          (upsertErr.message.includes('event_key') || upsertErr.message.includes('read_at'))
        ) {
          const legacyPayload = { ...payload };
          delete legacyPayload.event_key;
          delete legacyPayload.read_at;
          const retry = await supabase
            .from(item.table_name)
            .upsert(legacyPayload, { onConflict: 'id' });
          upsertErr = retry.error;
        }

        if (upsertErr) {
          // If duplicate idempotency_key, notification event_key, or multi-device natural number occurred
          if (upsertErr.code === '23505') {
            if (
              item.table_name === 'notifications' &&
              payload.event_key &&
              payload.is_read === true
            ) {
              await supabase
                .from('notifications')
                .update({
                  is_read: true,
                  read_at: payload.read_at ?? localUpdated,
                  updated_at: localUpdated,
                })
                .eq('business_id', businessId)
                .eq('event_key', String(payload.event_key));
            }
            if (
              upsertErr.message.includes('idempotency_key') ||
              upsertErr.message.includes('event_key')
            ) {
              await markOutboxItemSynced(item);
              if (item.table_name === 'sales') {
                syncedSaleIds.add(item.record_id);
              }
              pushed += 1;
              continue;
            }

            const numCol = NATURAL_NUMBER_COLUMNS[item.table_name];
            if (numCol && typeof payload[numCol] === 'string') {
              const suffix = item.record_id.slice(0, 4).toUpperCase();
              const baseNum = String(payload[numCol]);
              const nextNumber = baseNum.endsWith(`-${suffix}`) ? baseNum : `${baseNum}-${suffix}`;
              const retryRes = await supabase
                .from(item.table_name)
                .upsert({ ...payload, [numCol]: nextNumber }, { onConflict: 'id' });
              if (!retryRes.error) {
                await withDbTransaction(async (txn) => {
                  await txn.runAsync(
                    `UPDATE ${item.table_name} SET ${numCol} = ? WHERE id = ?`,
                    nextNumber,
                    item.record_id,
                  );
                });
                await markOutboxItemSynced(item);
                if (item.table_name === 'sales') {
                  syncedSaleIds.add(item.record_id);
                }
                pushed += 1;
                continue;
              }
              upsertErr = retryRes.error;
            }
          }
          throw new Error(upsertErr.message);
        }

        await markOutboxItemSynced(item);
        if (item.table_name === 'sales') {
          syncedSaleIds.add(item.record_id);
        }
        pushed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Sync push failed';
        pushFailed += 1;
        await markOutboxItemFailed(item.id, item.attempts, msg);
      }
    }

    // Pass 2: Link converted_sale_id on quotations & delivery_orders only once the referenced sale exists on Supabase
    for (const def of deferredConversions) {
      try {
        let saleReady = syncedSaleIds.has(def.convertedSaleId);
        if (!saleReady) {
          const { data: cloudSale, error: saleCheckErr } = await supabase
            .from('sales')
            .select('id')
            .eq('id', def.convertedSaleId)
            .maybeSingle();
          if (saleCheckErr) {
            throw new Error(saleCheckErr.message);
          }
          saleReady = Boolean(cloudSale?.id);
        }

        if (!saleReady) {
          pushFailed += 1;
          await markOutboxItemFailed(
            def.item.id,
            def.item.attempts,
            `Converted sale ${def.convertedSaleId} is not yet synced on cloud; conversion link deferred safely.`,
          );
          continue;
        }

        const { error: linkErr } = await supabase
          .from(def.item.table_name)
          .upsert(def.payload, { onConflict: 'id' });
        if (linkErr) {
          throw new Error(linkErr.message);
        }

        await markOutboxItemSynced(def.item);
        pushed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to link converted_sale_id';
        pushFailed += 1;
        await markOutboxItemFailed(def.item.id, def.item.attempts, msg);
      }
    }

    // 2. Pull cloud updates with pagination & per-table error isolation (never skip failed pulls or advance stale cursor)
    let pulled = 0;
    const lastSyncKey = `last_synced_${businessId}`;
    const globalLastSyncedAt = (await getSyncMeta(lastSyncKey)) ?? '1970-01-01T00:00:00.000Z';
    const syncTimestamp = nowIso();
    const pullFailures: string[] = [];

    for (const table of TABLE_SYNC_ORDER) {
      const tableCursorKey = `last_synced_${businessId}:${table}`;
      const tableCursor = (await getSyncMeta(tableCursorKey)) ?? globalLastSyncedAt;
      const filterCol = table === 'businesses' ? 'id' : 'business_id';
      const selectCols =
        table === 'staff_members'
          ? 'id, business_id, name, phone, email, role, permissions_json, is_active, created_at, updated_at, deleted_at'
          : '*';

      let offset = 0;
      let maxRemoteUpdated = tableCursor;
      let tableFailed = false;

      while (true) {
        const orderedQuery = supabase
          .from(table)
          .select(selectCols)
          .eq(filterCol, businessId)
          .gt('updated_at', tableCursor)
          .order('updated_at', { ascending: true });

        const hasRange = typeof (orderedQuery as { range?: unknown }).range === 'function';
        const { data: rows, error: pullErr } = hasRange
          ? await (
              orderedQuery as unknown as {
                range: (
                  from: number,
                  to: number,
                ) => Promise<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>;
              }
            ).range(offset, offset + PULL_PAGE_SIZE - 1)
          : await (
              orderedQuery as unknown as {
                limit: (
                  n: number,
                ) => Promise<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>;
              }
            ).limit(PULL_PAGE_SIZE);

        if (pullErr) {
          pullFailures.push(`${table}: ${pullErr.message}`);
          tableFailed = true;
          break;
        }

        if (!rows || rows.length === 0) {
          break;
        }

        await withDbTransaction(async (txn) => {
          const schemaCols = await txn.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);
          const allowedCols = new Set(
            schemaCols.map((c) => c.name).filter((n) => /^[a-z_][a-z0-9_]*$/.test(n)),
          );

          for (const remote of rows as unknown as Record<string, unknown>[]) {
            const rowScopeId = String(remote[filterCol] ?? '');
            if (rowScopeId !== businessId) continue;

            const remoteUpdated = String(remote.updated_at ?? '');
            if (compareIsoTimestamps(remoteUpdated, maxRemoteUpdated) > 0) {
              maxRemoteUpdated = remoteUpdated;
            }

            const id = String(remote.id);
            const localRow =
              table === 'notifications'
                ? await txn.getFirstAsync<{
                  id: string;
                  updated_at: string;
                  sync_status: string;
                  is_read: number;
                  pin_hash?: string;
                }>(
                  'SELECT id, updated_at, sync_status, is_read FROM notifications WHERE id = ?',
                  id,
                )
                : table === 'staff_members'
                  ? await txn.getFirstAsync<{
                    id: string;
                    updated_at: string;
                    sync_status: string;
                    pin_hash: string;
                    is_read?: number;
                  }>(
                    'SELECT id, updated_at, sync_status, pin_hash FROM staff_members WHERE id = ?',
                    id,
                  )
                  : await txn.getFirstAsync<{
                    id: string;
                    updated_at: string;
                    sync_status: string;
                    is_read?: number;
                    pin_hash?: string;
                  }>(
                    `SELECT id, updated_at, sync_status FROM ${table} WHERE id = ?`,
                    id,
                  );

            if (localRow) {
              if (
                table === 'notifications' &&
                localRow.sync_status === 'pending' &&
                localRow.is_read === 1
              ) {
                continue;
              }
              if (
                localRow.sync_status === 'pending' &&
                compareIsoTimestamps(localRow.updated_at, remoteUpdated) >= 0
              ) {
                continue;
              }
              if (compareIsoTimestamps(localRow.updated_at, remoteUpdated) >= 0) {
                continue;
              }
            } else if (table === 'notifications' && remote.event_key) {
              const byEventKey = await txn.getFirstAsync<{
                id: string;
                updated_at: string;
                sync_status: string;
                is_read: number;
              }>(
                'SELECT id, updated_at, sync_status, is_read FROM notifications WHERE business_id = ? AND event_key = ? LIMIT 1',
                businessId,
                String(remote.event_key),
              );
              if (byEventKey) {
                if (
                  Boolean(remote.is_read) &&
                  byEventKey.is_read === 0 &&
                  byEventKey.sync_status !== 'pending'
                ) {
                  await txn.runAsync(
                    `UPDATE notifications SET is_read = 1, read_at = COALESCE(read_at, ?), updated_at = ?, sync_status = 'synced' WHERE id = ?`,
                    (remote.read_at as string | null) ?? remoteUpdated,
                    remoteUpdated,
                    byEventKey.id,
                  );
                  pulled += 1;
                }
                continue;
              }
            }

            const sanitized: Record<string, unknown> = { ...remote, sync_status: 'synced' };
            if (table === 'staff_members') {
              const existingPin = (localRow as { pin_hash?: string } | null)?.pin_hash;
              sanitized.pin_hash = existingPin || '__PIN_SET_REMOTELY__';
            }
            for (const boolCol of [
              'gst_enabled',
              'allow_negative_stock',
              'is_active',
              'is_gst_invoice',
              'is_gst',
              'is_read',
            ]) {
              if (boolCol in sanitized && typeof sanitized[boolCol] === 'boolean') {
                sanitized[boolCol] = sanitized[boolCol] ? 1 : 0;
              }
            }

            const cols = Object.keys(sanitized).filter((c) => allowedCols.has(c));
            if (cols.length === 0) continue;
            const placeholders = cols.map(() => '?').join(', ');
            const vals = cols.map((c) => {
              const v = sanitized[c];
              return v === undefined ? null : (v as string | number | null);
            });

            await txn.runAsync(
              `INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`,
              ...vals,
            );
            pulled += 1;
          }
        });

        if (!hasRange || rows.length < PULL_PAGE_SIZE) {
          break;
        }
        offset += rows.length;
      }

      if (!tableFailed && compareIsoTimestamps(maxRemoteUpdated, tableCursor) > 0) {
        await setSyncMeta(tableCursorKey, maxRemoteUpdated);
      }
    }

    if (pullFailures.length === 0) {
      await setSyncMeta(lastSyncKey, syncTimestamp);
    }

    await syncPendingPaymentOrders().catch(() => undefined);
    await syncPendingSupportTickets().catch(() => undefined);
    if (store.user || store.business) {
      await refreshActiveShopEntitlement({
        pullCloud: true,
        userId: store.user?.id ?? null,
        business: store.business,
      }).catch(() => undefined);
    }
    const pending = await getPendingOutboxCount(businessId);
    const failed = await getFailedOutboxCount(businessId);
    const hasErrors = failed > 0 || pushFailed > 0 || pullFailures.length > 0;

    store.setSyncStats({
      syncState: hasErrors ? 'error' : 'idle',
      pendingCount: pending,
      failedCount: failed,
      lastSyncedAt: pullFailures.length === 0 ? syncTimestamp : undefined,
    });

    return {
      status: hasErrors ? 'partial' : 'synced',
      pushed,
      pulled,
      pending,
      failed,
      error: pullFailures.length > 0 ? pullFailures.join('; ') : undefined,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Sync failed';
    await refreshSyncCounters(businessId);
    store.setSyncStats({ syncState: 'error' });
    const pending = await getPendingOutboxCount(businessId);
    const failed = await getFailedOutboxCount(businessId);
    return { status: 'error', pushed: 0, pulled: 0, pending, failed, error: message };
  }
}
