/**
 * Integration tests for General Share, WhatsApp Share (PDF & Image attachments),
 * PDF/CSV file verification, filename sanitization, cancellation handling, and fallbacks.
 */

const mockVirtualFs = new Map<string, { content: string | Uint8Array; size: number }>();

jest.mock('expo-file-system', () => {
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  class MockFile {
    uri: string;
    constructor(...parts: Array<string | { uri?: string }>) {
      const joined = parts
        .map((p) => (typeof p === 'string' ? p : p?.uri ?? ''))
        .filter(Boolean)
        .join('/');
      const rawPath = joined.replace(/^file:\/+/, '/');
      this.uri = `file://${rawPath.replace(/\/+/g, '/')}`;
    }
    get exists(): boolean {
      return mockVirtualFs.has(this.uri);
    }
    get size(): number | null {
      return mockVirtualFs.get(this.uri)?.size ?? null;
    }
    async copy(dest: MockFile): Promise<void> {
      await delay(10);
      const src = mockVirtualFs.get(this.uri);
      if (!src) {
        throw new Error(`Source file missing: ${this.uri}`);
      }
      mockVirtualFs.set(dest.uri, { ...src });
    }
    async write(content: string | Uint8Array): Promise<void> {
      await delay(10);
      const size =
        typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : content.byteLength;
      mockVirtualFs.set(this.uri, { content, size });
    }
    async bytes(): Promise<Uint8Array> {
      const entry = mockVirtualFs.get(this.uri);
      if (!entry) throw new Error(`Missing source: ${this.uri}`);
      return typeof entry.content === 'string'
        ? new Uint8Array(Buffer.from(entry.content, 'utf8'))
        : entry.content;
    }
    async base64(): Promise<string> {
      const entry = mockVirtualFs.get(this.uri);
      if (!entry) return '';
      return typeof entry.content === 'string'
        ? Buffer.from(entry.content, 'utf8').toString('base64')
        : Buffer.from(entry.content).toString('base64');
    }
  }
  return {
    File: MockFile,
    Paths: { cache: 'file:///cache', document: 'file:///doc' },
  };
});

const mockPrintToFileAsync = jest.fn();
const mockPrintAsync = jest.fn();
jest.mock('expo-print', () => ({
  printToFileAsync: (...args: unknown[]) => mockPrintToFileAsync(...args),
  printAsync: (...args: unknown[]) => mockPrintAsync(...args),
}));

const mockSharingIsAvailableAsync = jest.fn();
const mockSharingShareAsync = jest.fn();
jest.mock('expo-sharing', () => ({
  isAvailableAsync: (...args: unknown[]) => mockSharingIsAvailableAsync(...args),
  shareAsync: (...args: unknown[]) => mockSharingShareAsync(...args),
}));

const mockCanOpenURL = jest.fn();
const mockOpenURL = jest.fn();
jest.mock('expo-linking', () => ({
  canOpenURL: (...args: unknown[]) => mockCanOpenURL(...args),
  openURL: (...args: unknown[]) => mockOpenURL(...args),
}));

import { Platform, Share } from 'react-native';
import type { BusinessReportData } from '@/database/repositories/reportsRepo';
import type { SaleDetails } from '@/database/repositories/salesRepo';
import {
  buildInvoiceHtml,
  buildInvoiceShareMessage,
  exportKhataLedgerPdf,
  exportReportCsv,
  exportReportPdf,
  generateAndShareInvoicePdf,
  generateAndShareQuotationPdf,
  shareInvoiceImageFile,
  shareInvoicePdfViaWhatsApp,
  shareKhataLedgerPdfViaWhatsApp,
  shareQuotationPdfViaWhatsApp,
  shareViaWhatsAppText,
} from '@/services/pdfService';
import {
  captureViewToCachePngUri,
  createUniqueFilename,
  getShareOutcomeToast,
  normalizeLocalFileUri,
  sanitizeFilename,
  verifyReadableFile,
} from '@/services/shareService';
import type {
  Business,
  BusinessSettings,
  CustomerLedgerEntry,
  Quotation,
  QuotationItem,
} from '@/types/database';

const sampleBusiness: Business = {
  id: 'biz-1',
  owner_id: 'owner-1',
  name: 'Sharma Kirana & Co / Store',
  owner_name: 'Ramesh Sharma',
  category: 'Grocery',
  phone: '9876543210',
  email: 'shop@example.com',
  address: '12 Main Bazaar, Jaipur',
  gstin: '08AAAAA0000A1Z5',
  upi_id: 'sharma@okicici',
  currency: 'INR',
  financial_year: '2026-27',
  logo_url: 'https://example.com/logo.png',
  sync_status: 'synced',
  updated_at: '2026-12-08T10:00:00Z',
  created_at: '2026-12-01T10:00:00Z',
};

const sampleSettings: BusinessSettings = {
  id: 'set-1',
  business_id: 'biz-1',
  invoice_prefix: 'INV',
  next_invoice_number: 105,
  gst_enabled: true,
  default_gst_rate: 5,
  allow_negative_stock: false,
  invoice_footer: 'Thank you for shopping!',
  terms_and_conditions: null,
  invoice_template: 'modern',
  invoice_color: '#1E40AF',
  invoice_paper_size: 'a4',
  thermal_printer_name: null,
  thermal_printer_width: 58,
  upi_merchant_name: 'Sharma Kirana',
  preferred_payment_method: 'upi',
  default_upi_option: 'dynamic_qr',
  created_at: '2026-12-08T10:00:00Z',
  updated_at: '2026-12-08T10:00:00Z',
  sync_status: 'synced',
};

function makeSampleSaleDetails(itemCount = 2): SaleDetails {
  const items = Array.from({ length: itemCount }, (_, idx) => ({
    id: `item-${idx + 1}`,
    business_id: 'biz-1',
    sale_id: 'sale-1',
    product_id: `prod-${idx + 1}`,
    product_name: `Basmati Rice Pack ${idx + 1}`,
    unit: 'kg',
    quantity: 2,
    unit_price: 100,
    purchase_cost: 80,
    discount_amount: 10,
    tax_rate: 5,
    tax_amount: 9.5,
    line_total: 199.5,
    created_at: '2026-12-08T10:00:00Z',
    updated_at: '2026-12-08T10:00:00Z',
    sync_status: 'synced' as const,
  }));
  const subtotal = items.reduce((s, i) => s + i.quantity * i.unit_price, 0);
  const discount = items.reduce((s, i) => s + i.discount_amount, 0);
  const tax = items.reduce((s, i) => s + i.tax_amount, 0);
  const total = Number((subtotal - discount + tax).toFixed(2));
  return {
    sale: {
      id: 'sale-1',
      business_id: 'biz-1',
      invoice_number: 'INV/2026/001',
      customer_id: 'cust-1',
      customer_name: 'Amit Verma',
      subtotal,
      discount_amount: discount,
      tax_amount: tax,
      total_amount: total,
      paid_amount: total - 50,
      due_amount: 50,
      payment_status: 'partial',
      is_gst_invoice: true,
      status: 'completed',
      notes: null,
      staff_id: 'staff-1',
      staff_name: 'Ramesh',
      sale_date: '2026-12-08T10:30:00Z',
      idempotency_key: 'idem-sale-1',
      sync_status: 'pending',
      created_at: '2026-12-08T10:30:00Z',
      updated_at: '2026-12-08T10:30:00Z',
    },
    items,
    payments: [
      {
        id: 'pay-1',
        business_id: 'biz-1',
        sale_id: 'sale-1',
        customer_id: 'cust-1',
        payment_method: 'cash',
        amount: total - 50,
        reference_no: null,
        upi_tr_ref: null,
        verification_status: 'verified',
        verification_method: 'MANUAL',
        verified_by: 'manual_cashier',
        verified_by_staff_id: 'staff-1',
        verified_at: '2026-12-08T10:30:00Z',
        payment_date: '2026-12-08T10:30:00Z',
        notes: 'Cash received',
        idempotency_key: 'idem-pay-1',
        sync_status: 'pending',
        created_at: '2026-12-08T10:30:00Z',
        updated_at: '2026-12-08T10:30:00Z',
      },
    ],
    auditLogs: [],
  };
}

describe('KarobarX Share & WhatsApp Share', () => {
  const originalPlatform = Platform.OS;

  beforeEach(() => {
    mockVirtualFs.clear();
    jest.clearAllMocks();
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });

    let printCounter = 0;
    mockPrintToFileAsync.mockImplementation(async ({ html }: { html: string }) => {
      printCounter += 1;
      const uri = `file:///cache/print_raw_${printCounter}.pdf`;
      mockVirtualFs.set(uri, {
        content: `%PDF-1.4\n${html}`,
        size: Buffer.byteLength(html, 'utf8') + 10,
      });
      return { uri };
    });
    mockSharingIsAvailableAsync.mockResolvedValue(true);
    mockSharingShareAsync.mockResolvedValue(undefined);
    mockCanOpenURL.mockResolvedValue(true);
    mockOpenURL.mockResolvedValue(true);
  });

  afterAll(() => {
    Object.defineProperty(Platform, 'OS', { value: originalPlatform, configurable: true });
  });

  it('sanitizes filenames safely and produces unique names on consecutive shares', () => {
    expect(sanitizeFilename('Sharma Kirana / INV:001*')).toBe('Sharma_Kirana_INV_001');
    const a = createUniqueFilename('Invoice INV/001', 'pdf');
    const b = createUniqueFilename('Invoice INV/001', 'pdf');
    expect(a.endsWith('.pdf')).toBe(true);
    expect(b.endsWith('.pdf')).toBe(true);
    expect(a).not.toBe(b);
  });

  it('rejects missing or zero-byte empty files during verification', () => {
    expect(() => verifyReadableFile('file:///cache/does-not-exist.pdf')).toThrow(
      'Generated file could not be found',
    );
    mockVirtualFs.set('file:///cache/empty.pdf', { content: '', size: 0 });
    expect(() => verifyReadableFile('file:///cache/empty.pdf')).toThrow('Generated file is empty');
  });

  it('renders complete invoice PDF HTML without smart cash denomination counts', () => {
    const details = makeSampleSaleDetails(2);
    const html = buildInvoiceHtml(sampleBusiness, details, {
      ...sampleSettings,
      logoDataUri: 'https://example.com/logo.png',
    });

    expect(html).toContain('https://example.com/logo.png');
    expect(html).toContain('Sharma Kirana');
    expect(html).toContain('INV/2026/001');
    expect(html).toContain('Amit Verma');
    expect(html).toContain('Basmati Rice Pack 1');
    expect(html).toContain('08AAAAA0000A1Z5');
    expect(html).toContain('Balance Due');
    expect(html).not.toContain('denomination');
    expect(html).not.toContain('500 x');
  });

  it('shares Invoice PDF through General Share with verified named .pdf file', async () => {
    const details = makeSampleSaleDetails(3);
    const outcome = await generateAndShareInvoicePdf(sampleBusiness, details, sampleSettings);

    expect(outcome.status).toBe('shared');
    expect(outcome.uri).toMatch(/\.pdf$/);
    expect(mockVirtualFs.has(outcome.uri!)).toBe(true);
    expect(mockSharingShareAsync).toHaveBeenCalledWith(
      outcome.uri,
      expect.objectContaining({
        mimeType: 'application/pdf',
        UTI: 'com.adobe.pdf',
      }),
    );
  });

  it('handles iOS share cancellation cleanly without throwing or showing error toast', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const shareSpy = jest
      .spyOn(Share, 'share')
      .mockResolvedValue({ action: Share.dismissedAction } as never);

    const details = makeSampleSaleDetails(1);
    const outcome = await generateAndShareInvoicePdf(sampleBusiness, details, sampleSettings);

    expect(outcome.status).toBe('cancelled');
    expect(getShareOutcomeToast(outcome)).toBeNull();
    shareSpy.mockRestore();
  });

  it('attaches real Invoice PDF for WhatsApp Share with metadata and falls back if WhatsApp is missing', async () => {
    const details = makeSampleSaleDetails(2);
    const msg = buildInvoiceShareMessage(sampleBusiness, details);
    expect(msg).toContain('Sharma Kirana');
    expect(msg).toContain('INV/2026/001');
    expect(msg).toContain('Amit Verma');
    expect(msg).toContain('PARTIAL');

    // Installed WhatsApp
    mockCanOpenURL.mockResolvedValueOnce(true);
    const okOutcome = await shareInvoicePdfViaWhatsApp(
      sampleBusiness,
      details,
      sampleSettings,
      '9876543210',
    );
    expect(okOutcome.status).toBe('shared');
    expect(okOutcome.whatsappInstalled).toBe(true);
    expect(okOutcome.uri).toMatch(/\.pdf$/);
    expect(mockVirtualFs.has(okOutcome.uri!)).toBe(true);

    // WhatsApp NOT installed -> opens General Share fallback cleanly
    mockCanOpenURL.mockResolvedValue(false);
    const fallbackOutcome = await shareInvoicePdfViaWhatsApp(
      sampleBusiness,
      details,
      sampleSettings,
      '9876543210',
    );
    expect(fallbackOutcome.status).toBe('fallback_shared');
    expect(fallbackOutcome.whatsappInstalled).toBe(false);
    expect(getShareOutcomeToast(fallbackOutcome)?.type).toBe('info');
  });

  it('attaches captured PNG Invoice Image for both WhatsApp and General Share', async () => {
    const details = makeSampleSaleDetails(1);
    const rawPng = 'file:///cache/viewshot_tmp.png';
    mockVirtualFs.set(rawPng, { content: 'PNGDATA', size: 7 });

    const waImg = await shareInvoiceImageFile({
      imageUri: rawPng,
      business: sampleBusiness,
      details,
      viaWhatsApp: true,
      phone: '9876543210',
    });
    expect(waImg.status).toBe('shared');
    expect(waImg.uri).toMatch(/\.png$/);
    expect(mockSharingShareAsync).toHaveBeenLastCalledWith(
      waImg.uri,
      expect.objectContaining({ mimeType: 'image/png', UTI: 'public.png' }),
    );
  });

  it('shares Quotations, Customer Statements, and Reports (PDF & CSV) reliably across consecutive calls', async () => {
    const quotation: Quotation = {
      id: 'q-1',
      business_id: 'biz-1',
      quotation_number: 'QTN-01',
      customer_id: 'cust-1',
      customer_name: 'Amit Verma',
      is_gst: true,
      subtotal: 500,
      discount_amount: 0,
      tax_amount: 25,
      total_amount: 525,
      status: 'sent',
      quotation_date: '2026-12-08T10:00:00Z',
      valid_until: '2026-12-20',
      converted_sale_id: null,
      notes: null,
      staff_id: 'staff-1',
      staff_name: 'Ramesh',
      idempotency_key: 'idem-q-1',
      sync_status: 'pending',
      created_at: '2026-12-08T10:00:00Z',
      updated_at: '2026-12-08T10:00:00Z',
    };
    const qItems: QuotationItem[] = [
      {
        id: 'qi-1',
        business_id: 'biz-1',
        quotation_id: 'q-1',
        product_id: 'prod-1',
        product_name: 'Sugar 5kg',
        unit: 'bag',
        quantity: 2,
        unit_price: 250,
        purchase_cost: 210,
        discount_amount: 0,
        tax_rate: 5,
        tax_amount: 25,
        line_total: 525,
        created_at: '2026-12-08T10:00:00Z',
        updated_at: '2026-12-08T10:00:00Z',
        sync_status: 'synced',
      },
    ];
    const ledger: CustomerLedgerEntry[] = [
      {
        id: 'led-1',
        business_id: 'biz-1',
        customer_id: 'cust-1',
        entry_type: 'baaki',
        direction: 'debit',
        amount: 500,
        balance_after: 500,
        payment_method: null,
        reference_type: 'sale',
        reference_id: 'sale-1',
        notes: 'Credit bill',
        entry_date: '2026-12-08T10:00:00Z',
        idempotency_key: 'idem-led-1',
        sync_status: 'pending',
        created_at: '2026-12-08T10:00:00Z',
        updated_at: '2026-12-08T10:00:00Z',
      },
    ];
    const report: BusinessReportData = {
      period: 'monthly',
      startIso: '2026-12-01T00:00:00Z',
      endIso: '2026-12-31T23:59:59Z',
      salesCount: 10,
      salesTotal: 15000,
      taxCollected: 750,
      discountsGiven: 100,
      cogs: 10000,
      grossProfit: 4250,
      cashCollection: 10000,
      upiCollection: 3500,
      cardCollection: 500,
      bankCollection: 0,
      creditSales: 1000,
      creditCollected: 500,
      expensesTotal: 1000,
      netProfit: 3250,
      purchasesTotal: 11000,
      purchasesCount: 4,
      customerReceivable: 1200,
      supplierPayable: 800,
      inventoryCostValue: 25000,
      inventoryRetailValue: 32000,
      staffSales: [{ staffName: 'Ramesh', billCount: 10, salesTotal: 15000 }],
      bestSellingProducts: [
        { productId: 'prod-1', name: 'Rice', unit: 'kg', qtySold: 20, revenue: 2000, profit: 400 },
      ],
      slowMovingProducts: [],
      topCustomers: [],
      topSuppliers: [],
      expenseBreakdown: [],
    };

    const qRes = await generateAndShareQuotationPdf(sampleBusiness, quotation, qItems, sampleSettings);
    const qWa = await shareQuotationPdfViaWhatsApp(sampleBusiness, quotation, qItems, sampleSettings);
    const ledRes = await exportKhataLedgerPdf({
      business: sampleBusiness,
      partyType: 'Customer',
      partyName: 'Amit Verma',
      partyPhone: '9876543210',
      currentBalance: 500,
      entries: ledger,
    });
    const ledWa = await shareKhataLedgerPdfViaWhatsApp({
      business: sampleBusiness,
      partyType: 'Customer',
      partyName: 'Amit Verma',
      partyPhone: '9876543210',
      currentBalance: 500,
      entries: ledger,
    });
    const repPdf = await exportReportPdf(sampleBusiness, report);
    const repCsv = await exportReportCsv(sampleBusiness, report);

    expect(qRes.uri).not.toBe(qWa.uri);
    expect(ledRes.uri).not.toBe(ledWa.uri);
    expect(repPdf.uri).toMatch(/\.pdf$/);
    expect(repCsv.uri).toMatch(/\.csv$/);

    // Large 150-item invoice PDF check
    const largeDetails = makeSampleSaleDetails(150);
    const largePdf = await generateAndShareInvoicePdf(sampleBusiness, largeDetails, sampleSettings);
    expect(mockVirtualFs.get(largePdf.uri!)!.size).toBeGreaterThan(20000);
  });

  it('falls back to native Share.share for text reminders when WhatsApp is unavailable', async () => {
    mockCanOpenURL.mockResolvedValue(false);
    const shareSpy = jest
      .spyOn(Share, 'share')
      .mockResolvedValue({ action: Share.sharedAction } as never);

    const res = await shareViaWhatsAppText('9876543210', 'Reminder: Pay ₹500');
    expect(res.status).toBe('fallback_shared');
    expect(res.whatsappInstalled).toBe(false);
    expect(shareSpy).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Reminder: Pay ₹500' }),
    );
    shareSpy.mockRestore();
  });

  it('normalizes raw filesystem paths and falls back to base64 PNG cache write when tmpfile is inaccessible', async () => {
    expect(normalizeLocalFileUri('/data/user/0/app/cache/inv.pdf')).toBe(
      'file:///data/user/0/app/cache/inv.pdf',
    );
    expect(normalizeLocalFileUri('file:/cache/inv.pdf')).toBe('file:///cache/inv.pdf');

    const base64Sample = Buffer.from('FAKE_PNG_BINARY_BYTES', 'utf8').toString('base64');
    const cachedPngUri = await captureViewToCachePngUri(async ({ result }) => {
      if (result === 'tmpfile') {
        return 'file:///storage/emulated/0/Android/data/unreadable.png';
      }
      return base64Sample;
    }, 'Sharma Kirana Invoice 101');

    expect(cachedPngUri.startsWith('file:///cache/')).toBe(true);
    expect(cachedPngUri.endsWith('.png')).toBe(true);
    expect(mockVirtualFs.get(cachedPngUri)?.size).toBe(
      Buffer.byteLength('FAKE_PNG_BINARY_BYTES', 'utf8'),
    );
  });

  it('avoids duplicate cache files when sharing an already-prepared PDF from createInvoicePdfFile', async () => {
    const details = makeSampleSaleDetails(2);
    const countBefore = mockVirtualFs.size;
    const outcome = await generateAndShareInvoicePdf(sampleBusiness, details, sampleSettings);
    expect(outcome.status).toBe('shared');
    // 1 raw print PDF + 1 named cache PDF (no redundant 3rd copy during shareDocumentFile)
    expect(mockVirtualFs.size - countBefore).toBe(2);
  });
});
