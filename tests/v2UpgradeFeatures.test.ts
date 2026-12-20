import { createInMemoryTestDb } from './helpers/sqliteTestDb';
import { __setTestDatabase } from '@/database/sqlite';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import { saveCustomer } from '@/database/repositories/customerRepo';
import {
  convertDeliveryOrderToInvoice,
  createDeliveryOrder,
  getDeliveryOrderDetails,
  updateDeliveryOrderStatus,
} from '@/database/repositories/deliveryRepo';
import { deleteHeldBill, holdBill, listHeldBills } from '@/database/repositories/heldBillsRepo';
import { scanBusinessAlerts } from '@/database/repositories/notificationsRepo';
import {
  getProductById,
  listProducts,
  recordProductLoss,
  saveProduct,
} from '@/database/repositories/productRepo';
import {
  convertQuotationToInvoice,
  createQuotation,
} from '@/database/repositories/quotationRepo';
import { getBusinessReport, getDashboardSummary } from '@/database/repositories/reportsRepo';
import { createSale, editSale, getSaleDetails } from '@/database/repositories/salesRepo';
import {
  authenticateStaffPin,
  getStaffSalesSummary,
  listStaffActivityLogs,
  saveStaffMember,
  toActiveStaffOperator,
} from '@/database/repositories/staffRepo';
import {
  calculateCashChange,
  calculateDenominationTotal,
  calculateSplitPayments,
} from '@/features/pos/calculator';
import { buildInvoiceHtml } from '@/services/pdfService';
import { buildEscPosReceiptBytes } from '@/services/printerService';
import {
  parseVoiceNavigationTarget,
  parseVoiceProductEntry,
  parseVoiceSearchQuery,
} from '@/services/voiceService';
import { DEFAULT_ROLE_PERMISSIONS, useAuthStore } from '@/stores/authStore';

describe('KarobarX v2 Upgrade Feature Integration Suite', () => {
  beforeEach(() => {
    createInMemoryTestDb();
  });

  afterEach(() => {
    useAuthStore.getState().exitStaffMode();
    __setTestDatabase(null);
  });

  async function seedShop() {
    const { business, settings } = await saveBusinessAndSettings({
      id: '11111111-1111-4111-8111-111111111111',
      owner_id: '22222222-2222-4222-8222-222222222222',
      name: 'Sharma Kirana Mart',
      owner_name: 'Ramesh Sharma',
      category: 'Kirana / Grocery Store',
      phone: '9876543210',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'SKM',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
      invoice_template: 'modern',
      invoice_color: '#0F766E',
      invoice_paper_size: 'a4',
      upi_id: 'sharma@okicici',
    });

    const salt = await saveProduct({
      business_id: business.id,
      category_name: 'Grocery',
      name: 'Tata Salt 1kg',
      unit: 'pcs',
      purchase_price: 20,
      selling_price: 30,
      gst_rate: 0,
      opening_stock: 50,
      min_stock_level: 10,
      expiry_date: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
    });

    const tea = await saveProduct({
      business_id: business.id,
      category_name: 'Beverages',
      name: 'Red Label Tea 500g',
      unit: 'pcs',
      purchase_price: 180,
      selling_price: 231,
      gst_rate: 0,
      opening_stock: 30,
      min_stock_level: 5,
    });

    const customer = await saveCustomer({
      business_id: business.id,
      name: 'Amit Verma',
      phone: '9123456789',
      address: '14 MG Road',
    });

    return { business, settings, salt, tea, customer };
  }

  it('computes cash change, denomination totals, and split payments accurately', () => {
    const denomTotal = calculateDenominationTotal({ 500: 1, 200: 0, 100: 1, 50: 0, 20: 1, 10: 0 });
    expect(denomTotal).toBe(620);

    const change = calculateCashChange(367, calculateDenominationTotal({ 500: 1 }));
    expect(change.cashReceived).toBe(500);
    expect(change.changeToReturn).toBe(133);
    expect(change.shortAmount).toBe(0);

    const split = calculateSplitPayments(461, [
      { method: 'cash', amount: 300 },
      { method: 'upi', amount: 100, referenceNo: 'UTR4501', verificationStatus: 'verified' },
    ]);
    expect(split.paidAmount).toBe(400);
    expect(split.creditAmount).toBe(61);
    expect(split.dueAmount).toBe(61);
    expect(split.paymentStatus).toBe('partial');
  });

  it('enforces UPI/Card verification, supports split payment + held bills, and edits invoices with audit logs', async () => {
    const { business, salt, tea, customer } = await seedShop();

    // Claiming verified UPI with invalid/short UTR must be rejected
    await expect(
      createSale({
        businessId: business.id,
        customerId: customer.id,
        customerName: customer.name,
        items: [
          {
            productId: salt.id,
            productName: salt.name,
            unit: salt.unit,
            quantity: 2,
            unitPrice: 30,
            purchaseCost: 20,
            taxRate: 0,
          },
        ],
        gstEnabled: false,
        billDiscountType: 'flat',
        billDiscountValue: 0,
        paidAmount: 60,
        paymentMethod: 'upi',
        upiVpa: business.upi_id,
        referenceNo: '12',
        paymentVerificationStatus: 'verified',
      }),
    ).rejects.toThrow();

    // Hold a bill and resume it
    const held = await holdBill({
      businessId: business.id,
      label: 'Counter 1',
      customerId: customer.id,
      customerName: customer.name,
      items: [
        {
          productId: tea.id,
          productName: tea.name,
          unit: tea.unit,
          quantity: 2,
          unitPrice: 230.5,
          purchaseCost: 180,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
    });
    expect((await listHeldBills(business.id)).length).toBe(1);
    await deleteHeldBill(business.id, held.id);
    expect((await listHeldBills(business.id)).length).toBe(0);

    // Verified Split Payment: Total = 461 (2 x 230.5 -> 461) => Cash 300, UPI 100, Udhaar 61
    const saleRes = await createSale({
      businessId: business.id,
      customerId: customer.id,
      customerName: customer.name,
      items: [
        {
          productId: tea.id,
          productName: tea.name,
          unit: tea.unit,
          quantity: 2,
          unitPrice: 230.5,
          purchaseCost: 180,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 400,
      paymentMethod: 'cash',
      payments: [
        { method: 'cash', amount: 300 },
        { method: 'upi', amount: 100, referenceNo: 'UTR992104', verificationStatus: 'verified' },
      ],
      cashReceived: 500,
      changeReturned: 200,
      staffName: 'Ramesh Sharma',
    });

    expect(saleRes.sale.total_amount).toBe(461);
    expect(saleRes.sale.paid_amount).toBe(400);
    expect(saleRes.sale.due_amount).toBe(61);
    expect(saleRes.payments.length).toBe(2);
    expect((await getProductById(tea.id))?.current_stock).toBe(28);

    // Edit Invoice to 3 units -> stock drops from 28 to 27, total = 691.5, due = 291.5
    const edited = await editSale({
      businessId: business.id,
      saleId: saleRes.sale.id,
      items: [
        {
          productId: tea.id,
          productName: tea.name,
          unit: tea.unit,
          quantity: 3,
          unitPrice: 230.5,
          purchaseCost: 180,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      editReason: 'Added 1 more pack',
      staffName: 'Ramesh Sharma',
    });

    expect(edited.sale.total_amount).toBe(691.5);
    expect(edited.sale.due_amount).toBe(291.5);
    expect((await getProductById(tea.id))?.current_stock).toBe(27);
    const fetched = await getSaleDetails(saleRes.sale.id);
    expect(fetched?.auditLogs.some((l) => l.action === 'edited')).toBe(true);
  });

  it('tracks damaged/expired stock loss and scans expiry alerts', async () => {
    const { business, salt } = await seedShop();
    const expiring = await listProducts(business.id, { stockFilter: 'expiring' });
    expect(expiring.some((p) => p.id === salt.id)).toBe(true);

    const alerts = await scanBusinessAlerts(business.id);
    expect(alerts.some((a) => a.type === 'expiry' && a.entity_id === salt.id)).toBe(true);

    const updated = await recordProductLoss({
      businessId: business.id,
      productId: salt.id,
      type: 'damaged',
      quantity: 3,
      notes: 'Torn pouch',
      allowNegativeStock: false,
    });
    expect(updated.current_stock).toBe(47);
    expect(updated.damaged_stock).toBe(3);
  });

  it('creates quotations and delivery orders without duplicate invoice conversion', async () => {
    const { business, salt, customer } = await seedShop();

    // Quotation does NOT deduct stock
    const quote = await createQuotation({
      businessId: business.id,
      customerId: customer.id,
      customerName: customer.name,
      items: [
        {
          productId: salt.id,
          productName: salt.name,
          unit: salt.unit,
          quantity: 5,
          unitPrice: 30,
          purchaseCost: 20,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      validUntil: '2026-12-31',
    });
    expect((await getProductById(salt.id))?.current_stock).toBe(50);

    // Convert Quotation once
    const qSale = await convertQuotationToInvoice({
      businessId: business.id,
      quotationId: quote.quotation.id,
      paymentMethod: 'cash',
      paidAmount: 150,
    });
    expect(qSale.sale.total_amount).toBe(150);
    expect((await getProductById(salt.id))?.current_stock).toBe(45);

    // Second conversion must fail
    await expect(
      convertQuotationToInvoice({
        businessId: business.id,
        quotationId: quote.quotation.id,
        paymentMethod: 'cash',
        paidAmount: 150,
      }),
    ).rejects.toThrow();

    // Home Delivery Order
    const delivery = await createDeliveryOrder({
      businessId: business.id,
      customerId: customer.id,
      customerName: customer.name,
      customerPhone: '9123456789',
      deliveryAddress: '14 MG Road, Flat 2B',
      deliveryCharge: 40,
      items: [
        {
          productId: salt.id,
          productName: salt.name,
          unit: salt.unit,
          quantity: 2,
          unitPrice: 30,
          purchaseCost: 20,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
    });
    expect(delivery.order.total_amount).toBe(100);
    await updateDeliveryOrderStatus(business.id, delivery.order.id, 'dispatched');
    expect((await getDeliveryOrderDetails(delivery.order.id))?.order.status).toBe('dispatched');

    const dSale = await convertDeliveryOrderToInvoice({
      businessId: business.id,
      orderId: delivery.order.id,
      gstEnabled: false,
      paymentMethod: 'cash',
      paidAmount: 100,
    });
    expect(dSale.sale.total_amount).toBe(100);
    expect((await getProductById(salt.id))?.current_stock).toBe(43);

    // Duplicate delivery conversion must fail
    await expect(
      convertDeliveryOrderToInvoice({
        businessId: business.id,
        orderId: delivery.order.id,
        gstEnabled: false,
        paymentMethod: 'cash',
        paidAmount: 100,
      }),
    ).rejects.toThrow();
  });

  it('manages staff PIN auth, permissions, collections reports, thermal ESC/POS, and voice parsing', async () => {
    const { business, settings, salt } = await seedShop();

    const cashier = await saveStaffMember({
      businessId: business.id,
      name: 'Karan Cashier',
      role: 'cashier',
      pin: '4821',
      permissions: DEFAULT_ROLE_PERMISSIONS.cashier,
    });
    expect(cashier.pin_hash).not.toBe('4821');

    const authed = await authenticateStaffPin(business.id, '4821');
    expect(authed.id).toBe(cashier.id);

    useAuthStore.getState().setActiveStaff(toActiveStaffOperator(authed));
    expect(useAuthStore.getState().hasPermission('pos')).toBe(true);
    expect(useAuthStore.getState().hasPermission('reports')).toBe(false);
    expect(useAuthStore.getState().hasPermission('settings')).toBe(false);

    await expect(authenticateStaffPin(business.id, '9999')).rejects.toThrow();

    const saleDetails = await createSale({
      businessId: business.id,
      items: [
        {
          productId: salt.id,
          productName: salt.name,
          unit: salt.unit,
          quantity: 1,
          unitPrice: 30,
          purchaseCost: 20,
          taxRate: 0,
        },
      ],
      gstEnabled: false,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paidAmount: 30,
      paymentMethod: 'cash',
      staffId: authed.id,
      staffName: authed.name,
    });

    const dash = await getDashboardSummary(business.id);
    expect(dash.todayInvoices).toBe(1);
    expect(dash.todayCashCollection).toBe(30);

    const report = await getBusinessReport(business.id, 'daily');
    expect(report.cashCollection).toBe(30);
    expect(report.staffSales.some((s) => s.staffName === 'Karan Cashier')).toBe(true);
    expect((await getStaffSalesSummary(business.id)).length).toBeGreaterThanOrEqual(1);
    expect((await listStaffActivityLogs(business.id)).length).toBeGreaterThanOrEqual(1);

    // Thermal ESC/POS + HTML Templates
    const escPos = buildEscPosReceiptBytes(business, saleDetails, { widthCols: 32 });
    expect(escPos[0]).toBe(0x1b);
    expect(escPos[1]).toBe(0x40);
    const boldHtml = buildInvoiceHtml(business, saleDetails, {
      template: 'bold',
      accentColor: '#0F766E',
      paperSize: 'receipt',
    });
    expect(boldHtml).toContain('#0F766E');
    expect(boldHtml).toContain('80mm auto');

    // Voice parsers
    expect(parseVoiceSearchQuery('Search Tata Salt dikhao')).toBe('Tata Salt');
    const parsedProd = parseVoiceProductEntry('Add Parle G Biscuits selling 10 purchase 8 qty 25 pcs');
    expect(parsedProd.name).toBe('Parle G Biscuits');
    expect(parsedProd.sellingPrice).toBe(10);
    expect(parsedProd.purchasePrice).toBe(8);
    expect(parsedProd.quantity).toBe(25);
    expect(parsedProd.unit).toBe('pcs');

    expect(parseVoiceNavigationTarget('Open POS')?.route).toBe('/(tabs)/pos');
    expect(parseVoiceNavigationTarget('खाता खोलो')?.route).toBe('/(tabs)/khata');
    expect(parseVoiceNavigationTarget('Show monthly profit reports')?.route).toBe('/reports');

    expect(settings.invoice_template).toBe('modern');
  });
});
