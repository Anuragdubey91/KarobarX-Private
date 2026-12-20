import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { saveCustomer } from '@/database/repositories/customerRepo';
import {
  convertDeliveryOrderToInvoice,
  createDeliveryOrder,
} from '@/database/repositories/deliveryRepo';
import { saveProduct } from '@/database/repositories/productRepo';
import {
  convertQuotationToInvoice,
  createQuotation,
} from '@/database/repositories/quotationRepo';
import { getPendingOutboxCount } from '@/database/repositories/syncRepo';
import { __setTestDatabase, getDatabase } from '@/database/sqlite';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

describe('Offline Sync Dependencies: Two-Pass Quotation/Delivery Conversion & Business-First Shop Sync', () => {
  afterEach(() => {
    teardownTestDb();
    __setTestDatabase(null);
    jest.restoreAllMocks();
  });

  function setupStrictCloudHarness(opts?: {
    failTableOnce?: { table: string; err: { code?: string; message: string } };
    failBusinessUpsert?: boolean;
  }) {
    const db = createInMemoryTestDb();
    const tables = new Map<string, Map<string, Record<string, unknown>>>();
    const opsLog: string[] = [];
    let failOnceConsumed = false;

    const getTable = (name: string) => {
      let t = tables.get(name);
      if (!t) {
        t = new Map<string, Record<string, unknown>>();
        tables.set(name, t);
      }
      return t;
    };

    const enforceCloudFkRules = (table: string, payload: Record<string, unknown>) => {
      if (table === 'quotations' && payload.converted_sale_id) {
        const saleId = String(payload.converted_sale_id);
        if (!getTable('sales').has(saleId)) {
          return {
            code: '23503',
            message: `insert or update on table "quotations" violates foreign key constraint: sale ${saleId} missing`,
          };
        }
      }
      if (table === 'delivery_orders' && payload.converted_sale_id) {
        const saleId = String(payload.converted_sale_id);
        if (!getTable('sales').has(saleId)) {
          return {
            code: '23503',
            message: `insert or update on table "delivery_orders" violates foreign key constraint: sale ${saleId} missing`,
          };
        }
      }
      if (table === 'sales' && payload.quotation_id) {
        const qId = String(payload.quotation_id);
        if (!getTable('quotations').has(qId)) {
          return {
            code: '23503',
            message: `Cross-tenant/missing parent: quotation_id ${qId} missing`,
          };
        }
      }
      if (table === 'sales' && payload.delivery_order_id) {
        const dId = String(payload.delivery_order_id);
        if (!getTable('delivery_orders').has(dId)) {
          return {
            code: '23503',
            message: `Cross-tenant/missing parent: delivery_order_id ${dId} missing`,
          };
        }
      }
      if (table === 'shops' && payload.business_id) {
        const bId = String(payload.business_id);
        if (!getTable('businesses').has(bId)) {
          return {
            code: '23503',
            message: `shops_business_id_fkey: business ${bId} missing`,
          };
        }
      }
      if (table === 'shop_registrations' && payload.shop_id) {
        const sId = String(payload.shop_id);
        if (!getTable('shops').has(sId)) {
          return {
            code: '23503',
            message: `shop_registrations_shop_id_fkey: shop ${sId} missing`,
          };
        }
      }
      if (table === 'payment_orders' && payload.shop_id) {
        const sId = String(payload.shop_id);
        if (!getTable('shops').has(sId)) {
          return {
            code: '23503',
            message: `payment_orders_shop_id_fkey: shop ${sId} missing`,
          };
        }
      }
      return null;
    };

    const mockSupabase = {
      auth: {
        getSession: async () => ({
          data: { session: { user: { id: 'owner-sync-1' } } },
        }),
      },
      from: (table: string) => {
        if (table === 'pricing_plans') {
          return {
            select: () => ({
              eq: () => ({
                order: async () => ({
                  data: [
                    { id: 'plan_1m', code: '1m', name: '1 Month', duration_days: 30, price_inr: 99, is_active: true, sort_order: 1 },
                    { id: 'plan_1y', code: '1y', name: '1 Year', duration_days: 365, price_inr: 499, is_active: true, sort_order: 4 },
                  ],
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'platform_payment_settings') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { merchant_upi_id: 'karobarx.official@upi', is_active: true },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: (_col: string, val: string) => ({
              maybeSingle: async () => ({
                data: getTable(table).get(val) ?? null,
                error: null,
              }),
              gt: () => ({
                order: () => ({
                  limit: async () => ({ data: [], error: null }),
                }),
              }),
            }),
          }),
          insert: async (payload: Record<string, unknown>) => {
            opsLog.push(`${table}.insert:${String(payload.id)}`);
            const fkErr = enforceCloudFkRules(table, payload);
            if (fkErr) return { error: fkErr };
            getTable(table).set(String(payload.id), { ...payload });
            return { error: null };
          },
          upsert: async (payload: Record<string, unknown>) => {
            const saleTag =
              table === 'quotations' || table === 'delivery_orders'
                ? `:sale=${String(payload.converted_sale_id ?? 'null')}`
                : '';
            opsLog.push(`${table}.upsert:${String(payload.id)}${saleTag}`);

            if (table === 'businesses' && opts?.failBusinessUpsert) {
              return { error: { message: 'Temporary businesses sync outage' } };
            }
            if (
              opts?.failTableOnce &&
              !failOnceConsumed &&
              opts.failTableOnce.table === table
            ) {
              failOnceConsumed = true;
              return { error: opts.failTableOnce.err };
            }

            const fkErr = enforceCloudFkRules(table, payload);
            if (fkErr) return { error: fkErr };
            getTable(table).set(String(payload.id), { ...payload });
            return { error: null };
          },
        };
      },
    };

    let syncEngine!: typeof import('@/services/syncEngine');
    let adminRepo!: typeof import('@/database/repositories/adminRepo');

    jest.isolateModules(() => {
      const isolatedSqlite = require('@/database/sqlite');
      isolatedSqlite.__setTestDatabase(db);
      jest.doMock('expo-network', () => ({
        NetworkStateType: { WIFI: 'WIFI' },
        getNetworkStateAsync: jest.fn(async () => ({
          isConnected: true,
          isInternetReachable: true,
          type: 'WIFI',
        })),
      }));
      jest.doMock('@/services/supabase', () => ({
        isSupabaseConfigured: true,
        getSupabase: () => mockSupabase,
      }));
      syncEngine = require('@/services/syncEngine');
      adminRepo = require('@/database/repositories/adminRepo');
    });

    return {
      db,
      syncEngine,
      adminRepo,
      getTable,
      opsLog,
      setFailBusinessUpsert: (fail: boolean) => {
        if (opts) opts.failBusinessUpsert = fail;
      },
    };
  }

  it('syncs offline quotation converted to sale using two-pass FK-safe order without duplicate pushes', async () => {
    const ctx = setupStrictCloudHarness();
    const { business } = await saveBusinessAndSettings({
      owner_id: 'owner-sync-1',
      name: 'Quote Sync Shop',
      owner_name: 'Owner',
      category: 'Retail',
      phone: '9888877771',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'QS',
      gst_enabled: false,
      default_gst_rate: 0,
      allow_negative_stock: false,
    });
    const product = await saveProduct({
      business_id: business.id,
      category_name: 'General',
      name: 'Sugar 1kg',
      unit: 'kg',
      purchase_price: 40,
      selling_price: 50,
      gst_rate: 0,
      opening_stock: 20,
      min_stock_level: 2,
    });
    const customer = await saveCustomer({
      business_id: business.id,
      name: 'Ramesh',
      phone: '9777766661',
    });

    const q = await createQuotation({
      businessId: business.id,
      customerId: customer.id,
      customerName: customer.name,
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      items: [
        {
          productId: product.id,
          productName: product.name,
          unit: 'kg',
          quantity: 2,
          unitPrice: 50,
          purchaseCost: 40,
          discountAmount: 0,
          taxRate: 0,
        },
      ],
    });

    const saleDetails = await convertQuotationToInvoice({
      businessId: business.id,
      quotationId: q.quotation.id,
      paymentMethod: 'cash',
      paidAmount: 100,
    });

    // Concurrent sync calls coalesce cleanly and strictly enforce Pass 1 (null) -> sale -> Pass 2 (link)
    const [res1, res2] = await Promise.all([
      ctx.syncEngine.syncNow(business.id),
      ctx.syncEngine.syncNow(business.id),
    ]);
    expect(res1.status).toBe('synced');
    expect(res2).toEqual(res1);
    expect(await getPendingOutboxCount(business.id)).toBe(0);

    const cloudQuotation = ctx.getTable('quotations').get(q.quotation.id);
    const cloudSale = ctx.getTable('sales').get(saleDetails.sale.id);
    expect(cloudQuotation?.converted_sale_id).toBe(saleDetails.sale.id);
    expect(cloudSale?.quotation_id).toBe(q.quotation.id);

    const pass1Idx = ctx.opsLog.indexOf(`quotations.upsert:${q.quotation.id}:sale=null`);
    const saleIdx = ctx.opsLog.indexOf(`sales.upsert:${saleDetails.sale.id}`);
    const pass2Idx = ctx.opsLog.indexOf(
      `quotations.upsert:${q.quotation.id}:sale=${saleDetails.sale.id}`,
    );
    expect(pass1Idx).toBeGreaterThan(-1);
    expect(saleIdx).toBeGreaterThan(pass1Idx);
    expect(pass2Idx).toBeGreaterThan(saleIdx);

    // Repeating syncNow prevents duplicate sync operations
    const logLenBefore = ctx.opsLog.length;
    const res3 = await ctx.syncEngine.syncNow(business.id);
    expect(res3.status).toBe('synced');
    expect(res3.pushed).toBe(0);
    expect(ctx.opsLog).toHaveLength(logLenBefore);
  });

  it('syncs offline delivery order converted to sale in two passes without FK failure', async () => {
    const ctx = setupStrictCloudHarness();
    const { business } = await saveBusinessAndSettings({
      owner_id: 'owner-sync-1',
      name: 'Delivery Sync Shop',
      owner_name: 'Owner',
      category: 'Kirana',
      phone: '9888877772',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'DS',
      gst_enabled: false,
      default_gst_rate: 0,
      allow_negative_stock: false,
    });
    const product = await saveProduct({
      business_id: business.id,
      category_name: 'General',
      name: 'Atta 10kg',
      unit: 'bag',
      purchase_price: 320,
      selling_price: 380,
      gst_rate: 0,
      opening_stock: 15,
      min_stock_level: 2,
    });

    const deliv = await createDeliveryOrder({
      businessId: business.id,
      customerName: 'Anita',
      customerPhone: '9666655551',
      deliveryAddress: 'Sector 12 Market',
      deliveryCharge: 20,
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      items: [
        {
          productId: product.id,
          productName: product.name,
          unit: 'bag',
          quantity: 1,
          unitPrice: 380,
          purchaseCost: 320,
          taxRate: 0,
        },
      ],
    });

    const saleDetails = await convertDeliveryOrderToInvoice({
      businessId: business.id,
      orderId: deliv.order.id,
      gstEnabled: false,
      paymentMethod: 'cash',
      paidAmount: 400,
    });

    const res = await ctx.syncEngine.syncNow(business.id);
    expect(res.status).toBe('synced');
    expect(await getPendingOutboxCount(business.id)).toBe(0);

    expect(ctx.getTable('delivery_orders').get(deliv.order.id)?.converted_sale_id).toBe(
      saleDetails.sale.id,
    );
    expect(ctx.getTable('sales').get(saleDetails.sale.id)?.delivery_order_id).toBe(
      deliv.order.id,
    );

    const pass1Idx = ctx.opsLog.indexOf(`delivery_orders.upsert:${deliv.order.id}:sale=null`);
    const saleIdx = ctx.opsLog.indexOf(`sales.upsert:${saleDetails.sale.id}`);
    const pass2Idx = ctx.opsLog.indexOf(
      `delivery_orders.upsert:${deliv.order.id}:sale=${saleDetails.sale.id}`,
    );
    expect(pass1Idx).toBeGreaterThan(-1);
    expect(saleIdx).toBeGreaterThan(pass1Idx);
    expect(pass2Idx).toBeGreaterThan(saleIdx);
  });

  it('preserves deferred conversion outbox entry when sale fails in Pass 1 and completes linking cleanly on retry', async () => {
    const ctx = setupStrictCloudHarness({
      failTableOnce: {
        table: 'sales',
        err: { message: 'Temporary network drop on sale upsert' },
      },
    });
    const { business } = await saveBusinessAndSettings({
      owner_id: 'owner-sync-1',
      name: 'Retry Quote Shop',
      owner_name: 'Owner',
      category: 'Retail',
      phone: '9888877773',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'RQ',
      gst_enabled: false,
      default_gst_rate: 0,
      allow_negative_stock: false,
    });
    const product = await saveProduct({
      business_id: business.id,
      category_name: 'General',
      name: 'Oil 1L',
      unit: 'ltr',
      purchase_price: 120,
      selling_price: 150,
      gst_rate: 0,
      opening_stock: 10,
      min_stock_level: 1,
    });

    const q = await createQuotation({
      businessId: business.id,
      customerName: 'Kiran',
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      items: [
        {
          productId: product.id,
          productName: product.name,
          unit: 'ltr',
          quantity: 1,
          unitPrice: 150,
          purchaseCost: 120,
          discountAmount: 0,
          taxRate: 0,
        },
      ],
    });
    const saleDetails = await convertQuotationToInvoice({
      businessId: business.id,
      quotationId: q.quotation.id,
      paymentMethod: 'cash',
      paidAmount: 150,
    });

    // First sync fails on sales -> Pass 2 MUST keep quotation outbox pending & local converted_sale_id intact
    const attempt1 = await ctx.syncEngine.syncNow(business.id);
    expect(attempt1.status).toBe('partial');
    expect(attempt1.failed).toBeGreaterThanOrEqual(2);
    expect(ctx.getTable('sales').has(saleDetails.sale.id)).toBe(false);

    const localQuoteAfterFail = await (await getDatabase()).getFirstAsync<{
      converted_sale_id: string;
      sync_status: string;
    }>('SELECT converted_sale_id, sync_status FROM quotations WHERE id = ?', q.quotation.id);
    expect(localQuoteAfterFail?.converted_sale_id).toBe(saleDetails.sale.id);
    expect(localQuoteAfterFail?.sync_status).toBe('pending');

    // Retry with forceRetry=true -> sales syncs, Pass 2 links converted_sale_id without clearing it on existing cloud quote
    const attempt2 = await ctx.syncEngine.syncNow(business.id, true);
    expect(attempt2.status).toBe('synced');
    expect(await getPendingOutboxCount(business.id)).toBe(0);
    expect(ctx.getTable('quotations').get(q.quotation.id)?.converted_sale_id).toBe(
      saleDetails.sale.id,
    );
  });

  it('ensures businesses sync before shops, registrations, and payment_orders and preserves local data when business prerequisite fails', async () => {
    const ctx = setupStrictCloudHarness({ failBusinessUpsert: true });
    const { business } = await saveBusinessAndSettings({
      owner_id: 'owner-sync-1',
      name: 'Prereq Business',
      owner_name: 'Vikram',
      category: 'Kirana',
      phone: '9555511111',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'PB',
      gst_enabled: true,
      default_gst_rate: 5,
      allow_negative_stock: false,
    });

    const { shop, registration } = await ctx.adminRepo.submitShopRegistration({
      businessId: business.id,
      ownerUserId: 'owner-sync-1',
      shopName: 'Prereq Shop',
      ownerName: 'Vikram',
      phone: '9555511111',
      registeredById: 'owner-sync-1',
      registeredByRole: 'self',
    });

    const ord = await ctx.adminRepo.createPaymentOrder({
      shopId: shop.id,
      planId: 'plan_1m',
      merchantUpiId: 'karobarx.official@upi',
    });

    // 1. Direct payment sync while business upsert fails -> shops, registrations, and payment_orders all wait safely
    const blockedRes = await ctx.adminRepo.syncPendingPaymentOrders();
    expect(blockedRes.status).toBe('partial');
    expect(blockedRes.synced).toBe(0);
    expect(blockedRes.skipped).toBe(1);
    expect(ctx.getTable('shops').size).toBe(0);
    expect(ctx.getTable('shop_registrations').size).toBe(0);
    expect(ctx.getTable('payment_orders').size).toBe(0);

    // Local payment order & shop remain completely preserved
    const localOrd = await (await getDatabase()).getFirstAsync<{
      order_id: string;
      expected_amount: number;
    }>('SELECT order_id, expected_amount FROM payment_orders WHERE id = ?', ord.id);
    expect(localOrd?.order_id).toBe(ord.order_id);
    expect(localOrd?.expected_amount).toBe(99);

    // 2. Restore business sync and retry -> businesses -> shops -> shop_registrations -> payment_orders strict order
    ctx.setFailBusinessUpsert(false);
    const recoveredRes = await ctx.adminRepo.syncPendingPaymentOrders();
    expect(recoveredRes.status).toBe('synced');
    expect(recoveredRes.synced).toBe(1);

    const bizIdx = ctx.opsLog.indexOf(`businesses.upsert:${business.id}`);
    const shpIdx = ctx.opsLog.indexOf(`shops.insert:${shop.id}`);
    const regIdx = ctx.opsLog.indexOf(`shop_registrations.insert:${registration.id}`);
    const ordIdx = ctx.opsLog.indexOf(`payment_orders.insert:${ord.id}`);
    expect(bizIdx).toBeGreaterThan(-1);
    expect(shpIdx).toBeGreaterThan(bizIdx);
    expect(regIdx).toBeGreaterThan(shpIdx);
    expect(ordIdx).toBeGreaterThan(regIdx);

    // 3. Re-running sync is idempotent (zero duplicate inserts)
    const countBefore = ctx.opsLog.length;
    const secondRun = await ctx.adminRepo.syncPendingPaymentOrders();
    expect(secondRun.status).toBe('synced');
    expect(secondRun.synced).toBe(0);
    expect(ctx.opsLog).toHaveLength(countBefore);
  });
});
