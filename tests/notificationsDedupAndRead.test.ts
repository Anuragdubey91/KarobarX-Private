import * as Network from 'expo-network';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { saveCustomer } from '@/database/repositories/customerRepo';
import { addCustomerKhataEntry } from '@/database/repositories/khataRepo';
import {
  getUnreadNotificationCount,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  scanBusinessAlerts,
} from '@/database/repositories/notificationsRepo';
import { saveProduct } from '@/database/repositories/productRepo';
import { createSale } from '@/database/repositories/salesRepo';
import { getDueOutboxItems } from '@/database/repositories/syncRepo';
import { getDatabase } from '@/database/sqlite';
import { syncNow } from '@/services/syncEngine';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
  addNetworkStateListener: jest.fn(() => ({ remove: jest.fn() })),
}));

const mockUpsert = jest.fn();
const mockUpdateEq = jest.fn();
const mockMaybeSingle = jest.fn();
const mockPullRows = jest.fn();

jest.mock('@/services/supabase', () => ({
  isSupabaseConfigured: true,
  SUPABASE_URL: 'https://demo.supabase.co',
  SUPABASE_ANON_KEY: 'demo-anon-key-long-enough',
  getSupabase: () => ({
    auth: {
      getSession: async () => ({
        data: { session: { access_token: 'jwt-123', user: { id: 'user-1' } } },
      }),
    },
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: () => mockMaybeSingle(table),
          gt: () => ({
            order: () => ({
              limit: () => mockPullRows(table),
            }),
          }),
        }),
      }),
      upsert: (payload: Record<string, unknown>, opts: Record<string, unknown>) =>
        mockUpsert(table, payload, opts),
      update: (payload: Record<string, unknown>) => ({
        eq: (_col1: string, val1: unknown) => ({
          eq: (_col2: string, val2: unknown) => mockUpdateEq(table, payload, val1, val2),
        }),
      }),
    }),
  }),
}));

describe('KarobarX Notification Deduplication, Mark Read Persistence & Sync', () => {
  let businessId = '';
  let otherBusinessId = '';

  beforeEach(async () => {
    createInMemoryTestDb();
    jest.clearAllMocks();
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValue({
      isConnected: true,
      isInternetReachable: true,
    });
    mockMaybeSingle.mockResolvedValue({ data: null, error: null });
    mockUpsert.mockResolvedValue({ error: null });
    mockUpdateEq.mockResolvedValue({ error: null });
    mockPullRows.mockResolvedValue({ data: [], error: null });

    const { business } = await saveBusinessAndSettings({
      owner_id: 'owner-notif-1',
      name: 'Mohit Kirana Store',
      owner_name: 'Owner',
      category: 'Grocery',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-27',
      invoice_prefix: 'MK',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });
    businessId = business.id;

    const { business: biz2 } = await saveBusinessAndSettings({
      owner_id: 'owner-notif-2',
      name: 'Second Business',
      owner_name: 'Other',
      category: 'Retail',
      phone: '9000000002',
      currency: 'INR',
      financial_year: '2026-27',
      invoice_prefix: 'SB',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });
    otherBusinessId = biz2.id;
  });

  afterEach(() => {
    teardownTestDb();
  });

  it('prevents duplicate payment reminders across concurrent scans, refreshes, and sales', async () => {
    const mohit = await saveCustomer({
      business_id: businessId,
      name: 'Mohit',
      phone: '9876501234',
    });
    await addCustomerKhataEntry({
      businessId,
      customerId: mohit.id,
      entryType: 'baaki',
      amount: 15015,
      notes: 'Credit bill',
    });

    const salt = await saveProduct({
      business_id: businessId,
      name: 'Tata Salt 1kg',
      category_name: 'Groceries',
      unit: 'pack',
      purchase_price: 20,
      selling_price: 28,
      gst_rate: 0,
      opening_stock: 4,
      min_stock_level: 5,
    });

    // Listing notifications before scan generates nothing
    expect(await listNotifications(businessId)).toHaveLength(0);

    // Concurrent calls to scanBusinessAlerts must coalesce and produce exactly 1 reminder + 1 low_stock
    const [scan1, scan2, scan3] = await Promise.all([
      scanBusinessAlerts(businessId),
      scanBusinessAlerts(businessId),
      scanBusinessAlerts(businessId),
    ]);
    expect(scan1).toHaveLength(2);
    expect(scan2).toHaveLength(2);
    expect(scan3).toHaveLength(2);

    // Sequential re-scans (e.g. screen remounts) must create ZERO duplicates
    const rescan = await scanBusinessAlerts(businessId);
    expect(rescan).toHaveLength(0);

    // Even if a sale pushes stock further down within low_stock on the same day, no duplicate low_stock alert
    await createSale({
      businessId,
      items: [
        {
          productId: salt.id,
          productName: salt.name,
          unit: salt.unit,
          quantity: 1,
          unitPrice: 28,
          purchaseCost: 20,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 28,
      paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: 28 }],
    });

    const allNotifs = await listNotifications(businessId);
    const mohitReminders = allNotifs.filter((n) => n.type === 'customer_due');
    const stockAlerts = allNotifs.filter((n) => n.type === 'low_stock');
    expect(mohitReminders).toHaveLength(1);
    expect(mohitReminders[0].body).toContain('15015.00');
    expect(stockAlerts).toHaveLength(1);
    expect(await getUnreadNotificationCount(businessId)).toBe(2);
  });

  it('persists Mark as Read and Mark All Read across refreshes, scans, and multi-business isolation', async () => {
    const mohit = await saveCustomer({ business_id: businessId, name: 'Mohit', phone: '9876501234' });
    await addCustomerKhataEntry({
      businessId,
      customerId: mohit.id,
      entryType: 'baaki',
      amount: 15015,
    });
    const prod = await saveProduct({
      business_id: businessId,
      name: 'Oil Can',
      category_name: 'Groceries',
      unit: 'ltr',
      purchase_price: 100,
      selling_price: 120,
      gst_rate: 5,
      opening_stock: 1,
      min_stock_level: 5,
    });
    expect(prod.id).toBeTruthy();

    // Another business's unread notification must remain untouched by markAllNotificationsRead(businessId)
    const otherCust = await saveCustomer({ business_id: otherBusinessId, name: 'Other Biz Cust' });
    await addCustomerKhataEntry({
      businessId: otherBusinessId,
      customerId: otherCust.id,
      entryType: 'baaki',
      amount: 500,
    });

    await scanBusinessAlerts(businessId);
    await scanBusinessAlerts(otherBusinessId);

    const beforeList = await listNotifications(businessId);
    expect(beforeList).toHaveLength(2);
    expect(await getUnreadNotificationCount(businessId)).toBe(2);

    // 1. Mark single notification read (Mohit payment reminder)
    const mohitNotif = beforeList.find((n) => n.type === 'customer_due')!;
    const changed = await markNotificationRead(mohitNotif.id, businessId);
    expect(changed).toBe(true);
    expect(await getUnreadNotificationCount(businessId)).toBe(1);

    // Re-running scanBusinessAlerts & listNotifications after marking read MUST NOT recreate Mohit's notification
    const createdAfterRead = await scanBusinessAlerts(businessId);
    expect(createdAfterRead).toHaveLength(0);

    const afterSingleRead = await listNotifications(businessId);
    expect(afterSingleRead).toHaveLength(2);
    expect(afterSingleRead.find((n) => n.id === mohitNotif.id)?.is_read).toBe(true);

    // 2. Mark all read for businessId
    const markedCount = await markAllNotificationsRead(businessId);
    expect(markedCount).toBe(1);
    expect(await getUnreadNotificationCount(businessId)).toBe(0);

    // Scan again -> still 0 unread and still only 2 rows total
    expect(await scanBusinessAlerts(businessId)).toHaveLength(0);
    const afterAllRead = await listNotifications(businessId);
    expect(afterAllRead).toHaveLength(2);
    expect(afterAllRead.every((n) => n.is_read)).toBe(true);

    // Verify otherBusinessId still has its unread notification intact
    expect(await getUnreadNotificationCount(otherBusinessId)).toBe(1);
  });

  it('syncs read status offline -> online and protects newer local read state from older cloud unread rows', async () => {
    const mohit = await saveCustomer({ business_id: businessId, name: 'Mohit', phone: '9876501234' });
    await addCustomerKhataEntry({
      businessId,
      customerId: mohit.id,
      entryType: 'baaki',
      amount: 15015,
    });

    await scanBusinessAlerts(businessId);
    const [notif] = await listNotifications(businessId);

    // Go offline and mark as read
    (Network.getNetworkStateAsync as jest.Mock).mockResolvedValueOnce({
      isConnected: false,
      isInternetReachable: false,
    });
    await markNotificationRead(notif.id, businessId);
    const offlineSync = await syncNow(businessId);
    expect(offlineSync.status).toBe('offline');

    const dueOutbox = await getDueOutboxItems(businessId);
    const notifOutbox = dueOutbox.filter((o) => o.table_name === 'notifications');
    expect(notifOutbox.length).toBeGreaterThanOrEqual(1);

    // Cloud has an older unread version AND pulls a stale unread copy + a duplicate event_key copy under another UUID
    mockMaybeSingle.mockImplementation(async (table: string) => {
      if (table === 'notifications') {
        return {
          data: { id: notif.id, updated_at: '2020-01-01T00:00:00.000Z' },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    mockPullRows.mockImplementation(async (table: string) => {
      if (table === 'notifications') {
        return {
          data: [
            {
              id: notif.id,
              business_id: businessId,
              type: 'customer_due',
              title: notif.title,
              body: notif.body,
              entity_type: 'customer',
              entity_id: mohit.id,
              event_key: notif.event_key,
              is_read: false,
              created_at: notif.created_at,
              updated_at: '2020-01-01T00:00:00.000Z',
            },
            {
              // Cross-device duplicate UUID for same event_key -> must NOT duplicate
              id: 'remote-dup-uuid-9999',
              business_id: businessId,
              type: 'customer_due',
              title: notif.title,
              body: notif.body,
              entity_type: 'customer',
              entity_id: mohit.id,
              event_key: notif.event_key,
              is_read: false,
              created_at: notif.created_at,
              updated_at: notif.updated_at,
            },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    });

    const onlineSync = await syncNow(businessId);
    expect(onlineSync.status).toBe('synced');

    // Verify boolean is_read: true was pushed to Supabase
    const notifPushes = mockUpsert.mock.calls.filter(([tbl]) => tbl === 'notifications');
    expect(notifPushes.some(([, payload]) => payload.is_read === true)).toBe(true);

    // Local notification MUST remain read and NOT duplicated after sync
    const afterSync = await listNotifications(businessId);
    expect(afterSync).toHaveLength(1);
    expect(afterSync[0].id).toBe(notif.id);
    expect(afterSync[0].is_read).toBe(true);
    expect(await getUnreadNotificationCount(businessId)).toBe(0);
  });

  it('generates legitimate future reminders when reminder period advances or balance changes meaningfully', async () => {
    const mohit = await saveCustomer({ business_id: businessId, name: 'Mohit', phone: '9876501234' });
    await addCustomerKhataEntry({
      businessId,
      customerId: mohit.id,
      entryType: 'baaki',
      amount: 15015,
    });

    const day1 = new Date('2026-12-19T10:00:00');
    const createdDay1 = await scanBusinessAlerts(businessId, { now: day1 });
    expect(createdDay1).toHaveLength(1);
    await markNotificationRead(createdDay1[0].id, businessId);

    // Same day, same balance -> no duplicate
    expect(await scanBusinessAlerts(businessId, { now: new Date('2026-12-19T18:00:00') })).toHaveLength(0);

    // Balance increases meaningfully on the same day -> new reminder allowed
    await addCustomerKhataEntry({
      businessId,
      customerId: mohit.id,
      entryType: 'baaki',
      amount: 2000,
    });
    const createdAmtChanged = await scanBusinessAlerts(businessId, {
      now: new Date('2026-12-19T19:00:00'),
    });
    expect(createdAmtChanged).toHaveLength(1);
    expect(createdAmtChanged[0].body).toContain('17015.00');

    // New reminder period (next day) -> new legitimate reminder allowed
    const day2 = new Date('2026-12-20T09:00:00');
    const createdDay2 = await scanBusinessAlerts(businessId, { now: day2 });
    expect(createdDay2).toHaveLength(1);

    // All 3 historical/period reminders preserved cleanly (1 read + 2 unread)
    const all = await listNotifications(businessId);
    expect(all).toHaveLength(3);
    expect(all.filter((n) => n.is_read)).toHaveLength(1);
    expect(all.filter((n) => !n.is_read)).toHaveLength(2);
  });

  it('deduplicates legacy pre-migration notification rows and attaches event_key cleanly', async () => {
    const db = await getDatabase();
    const mohit = await saveCustomer({ business_id: businessId, name: 'Mohit', phone: '9876501234' });
    await addCustomerKhataEntry({
      businessId,
      customerId: mohit.id,
      entryType: 'baaki',
      amount: 15015,
    });

    const { toDateInputString } = require('@/utils/date') as typeof import('@/utils/date');
    const todayStr = toDateInputString();
    // Simulate a legacy read row created before event_key column existed
    await db.runAsync(
      `INSERT INTO notifications (
        id, business_id, type, title, body, entity_type, entity_id, event_key, is_read, scheduled_for, created_at, updated_at, sync_status
      ) VALUES (?, ?, 'customer_due', 'Payment Reminder: Mohit', 'Mohit has pending udhaar of 15015.00.', 'customer', ?, NULL, 1, NULL, ?, ?, 'synced')`,
      'legacy-notif-1',
      businessId,
      mohit.id,
      `${todayStr}T09:00:00.000Z`,
      `${todayStr}T09:05:00.000Z`,
    );

    // Scanning today matches legacy row and attaches event_key WITHOUT creating a duplicate unread row
    const created = await scanBusinessAlerts(businessId);
    expect(created).toHaveLength(0);

    const list = await listNotifications(businessId);
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('legacy-notif-1');
    expect(list[0].is_read).toBe(true);
    expect(list[0].event_key).toContain(`customer_due:${mohit.id}:`);
  });
});
