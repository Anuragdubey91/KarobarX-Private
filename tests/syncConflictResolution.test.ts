import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { saveCustomer } from '@/database/repositories/customerRepo';
import { getPendingOutboxCount } from '@/database/repositories/syncRepo';
import { getDatabase } from '@/database/sqlite';
import { syncNow } from '@/services/syncEngine';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
  addNetworkStateListener: jest.fn(() => ({ remove: jest.fn() })),
}));

const mockUpsert = jest.fn();
const mockMaybeSingle = jest.fn();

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
              limit: async () => ({ data: [], error: null }),
            }),
          }),
        }),
      }),
      upsert: (payload: Record<string, unknown>, opts: Record<string, unknown>) =>
        mockUpsert(table, payload, opts),
    }),
  }),
}));

describe('Cloud Sync Conflict Resolution & Idempotency', () => {
  let businessId = '';

  beforeEach(async () => {
    createInMemoryTestDb();
    mockUpsert.mockReset();
    mockMaybeSingle.mockReset();
    mockUpsert.mockResolvedValue({ error: null });
    mockMaybeSingle.mockResolvedValue({ data: null, error: null });

    const res = await saveBusinessAndSettings({
      owner_id: 'user-1',
      name: 'Sync Shop',
      owner_name: 'Owner',
      category: 'Retail',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'SS',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
    });
    businessId = res.business.id;
  });

  afterEach(() => {
    teardownTestDb();
  });

  it('pushes pending outbox items and clears outbox after successful upsert', async () => {
    await saveCustomer({ business_id: businessId, name: 'Raju' });
    const pendingBefore = await getPendingOutboxCount(businessId);
    expect(pendingBefore).toBeGreaterThan(0);

    const res = await syncNow(businessId, true);
    expect(res.status).toBe('synced');
    expect(res.pushed).toBe(pendingBefore);
    expect(await getPendingOutboxCount(businessId)).toBe(0);
  });

  it('does NOT overwrite newer cloud records with older local records', async () => {
    const cust = await saveCustomer({ business_id: businessId, name: 'Older Local' });

    // Cloud reports a newer updated_at timestamp for this customer
    mockMaybeSingle.mockImplementation(async (table: string) => {
      if (table === 'customers') {
        return {
          data: { id: cust.id, updated_at: '2099-01-01T00:00:00.000Z' },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    await syncNow(businessId, true);

    const customerUpserts = mockUpsert.mock.calls.filter((c) => c[0] === 'customers');
    expect(customerUpserts).toHaveLength(0);
  });

  it('treats duplicate idempotency_key conflict (23505) on retry as already synced', async () => {
    await saveCustomer({ business_id: businessId, name: 'Retry Customer' });

    mockUpsert.mockImplementation(async (table: string) => {
      if (table === 'customers') {
        return {
          error: {
            code: '23505',
            message: 'duplicate key value violates unique constraint "idempotency_key"',
          },
        };
      }
      return { error: null };
    });

    const db = await getDatabase();
    const before = await db.getFirstAsync<{ cnt: number }>('SELECT COUNT(*) as cnt FROM sync_outbox');
    expect((before?.cnt ?? 0) > 0).toBe(true);

    const res = await syncNow(businessId, true);
    expect(res.status).toBe('synced');
    expect(await getPendingOutboxCount(businessId)).toBe(0);
  });
});
