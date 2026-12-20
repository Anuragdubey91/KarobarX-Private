const mockReportFs = new Map<string, { content: string | Uint8Array; size: number }>();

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
      return mockReportFs.has(this.uri);
    }
    get size(): number | null {
      return mockReportFs.get(this.uri)?.size ?? null;
    }
    async copy(dest: MockFile): Promise<void> {
      await delay(10);
      const src = mockReportFs.get(this.uri);
      if (!src) throw new Error(`Missing source file ${this.uri}`);
      mockReportFs.set(dest.uri, { ...src });
    }
    async write(content: string | Uint8Array): Promise<void> {
      await delay(10);
      const size =
        typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : content.byteLength;
      mockReportFs.set(this.uri, { content, size });
    }
  }
  return {
    File: MockFile,
    Paths: { cache: 'file:///cache', document: 'file:///doc' },
  };
});

const mockPrintToFile = jest.fn();
jest.mock('expo-print', () => ({
  printToFileAsync: (...args: unknown[]) => mockPrintToFile(...args),
  printAsync: jest.fn(),
}));

const mockSharingAvailable = jest.fn();
const mockSharingShare = jest.fn();
jest.mock('expo-sharing', () => ({
  isAvailableAsync: (...args: unknown[]) => mockSharingAvailable(...args),
  shareAsync: (...args: unknown[]) => mockSharingShare(...args),
}));

import { Platform } from 'react-native';
import type { BusinessReportData } from '@/database/repositories/reportsRepo';
import {
  buildReportCsvContent,
  buildReportHtml,
  exportReportCsv,
  exportReportPdf,
} from '@/services/pdfService';
import { generateReportPdfBytes } from '@/services/webPdfGenerator';
import type { Business } from '@/types/database';

const testBusiness: Business = {
  id: 'biz-rep-1',
  owner_id: 'owner-1',
  name: 'Gupta General Store',
  owner_name: 'Anil Gupta',
  category: 'Retail',
  phone: '9876543210',
  email: 'gupta@store.in',
  address: '45 Station Road, Pune',
  gstin: '27AAAAA0000A1Z5',
  upi_id: 'gupta@okaxis',
  currency: 'INR',
  financial_year: '2026-27',
  logo_url: null,
  sync_status: 'synced',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-18T10:00:00Z',
};

function makeReport(productCount = 3, period: BusinessReportData['period'] = 'monthly'): BusinessReportData {
  return {
    period,
    startIso: '2026-12-01T00:00:00.000Z',
    endIso: '2026-12-18T23:59:59.999Z',
    salesCount: 12,
    salesTotal: 25400,
    taxCollected: 1200,
    discountsGiven: 400,
    cogs: 18000,
    grossProfit: 6200,
    cashCollection: 12000,
    upiCollection: 8400,
    cardCollection: 2000,
    bankCollection: 500,
    creditSales: 2500,
    creditCollected: 1500,
    purchasesCount: 4,
    purchasesTotal: 19500,
    expensesTotal: 1700,
    netProfit: 4500,
    customerReceivable: 3200,
    supplierPayable: 4100,
    inventoryCostValue: 45000,
    inventoryRetailValue: 58500,
    staffSales: [
      { staffName: 'Owner', billCount: 8, salesTotal: 18400 },
      { staffName: 'Ravi, Cashier', billCount: 4, salesTotal: 7000 },
    ],
    bestSellingProducts: Array.from({ length: productCount }, (_, idx) => ({
      productId: `p-${idx + 1}`,
      name: `Basmati Rice, Premium ${idx + 1}`,
      unit: 'kg',
      qtySold: 10 + idx,
      revenue: 1200 + idx * 100,
      profit: 300 + idx * 25,
    })),
    slowMovingProducts: Array.from({ length: productCount }, (_, idx) => ({
      productId: `sp-${idx + 1}`,
      name: `Slow Item ${idx + 1}`,
      unit: 'pcs',
      currentStock: 25,
      qtySold: 0,
      stockValue: 500,
    })),
    topCustomers: [
      {
        customerId: 'c-1',
        name: 'Kiran Stores',
        phone: '9811122233',
        salesTotal: 9500,
        dueBalance: 1200,
      },
    ],
    topSuppliers: [
      {
        supplierId: 's-1',
        name: 'Agro Distributors',
        phone: '9822233344',
        purchasesTotal: 15000,
        payableBalance: 4100,
      },
    ],
    expenseBreakdown: [
      { category: 'Electricity', amount: 1100 },
      { category: 'Packaging', amount: 600 },
    ],
  };
}

describe('KarobarX Reports PDF & Excel/CSV Export', () => {
  const origOs = Platform.OS;

  beforeEach(() => {
    mockReportFs.clear();
    jest.clearAllMocks();
    mockSharingAvailable.mockResolvedValue(true);
    mockSharingShare.mockResolvedValue(undefined);
    mockPrintToFile.mockImplementation(async ({ html }: { html: string }) => {
      const uri = 'file:///cache/native_report.pdf';
      mockReportFs.set(uri, { content: html, size: Buffer.byteLength(html, 'utf8') });
      return { uri };
    });
  });

  afterAll(() => {
    Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
  });

  it('generates genuine multi-page PDF 1.4 bytes without external libraries or invalid links', () => {
    const report = makeReport(60, 'custom');
    const bytes = generateReportPdfBytes(testBusiness, report, new Date('2026-12-18T10:00:00Z'));
    const text = Buffer.from(bytes).toString('latin1');

    expect(text.startsWith('%PDF-1.4\n')).toBe(true);
    expect(text).toContain('/Type /Catalog');
    expect(text).toContain('/Type /Pages');
    expect(text).toContain('/Type /Font /Subtype /Type1 /BaseFont /Helvetica');
    expect(text).toContain('xref');
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);

    // Must paginate cleanly onto 2+ pages for 120 product rows
    expect(text).toContain('Page 1 of ');
    expect(text).toContain('Page 2 of ');

    // Must contain real business & calculation totals
    expect(text).toContain('Gupta General Store - CUSTOM Business Report');
    expect(text).toContain('Profit & Loss Summary');
    expect(text).toContain('Payment Collections & Credit Flow');
    expect(text).toContain('Rs. 25,400.00');
    expect(text).toContain('Rs. 4,500.00');
  });

  it('downloads PDF and CSV on Web via valid Blob URLs without calling navigator.share / Sharing.shareAsync', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });

    const createdLinks: { href: string; download: string; clicked: boolean }[] = [];
    const mockCreateObjectURL = jest.fn(() => 'blob:http://localhost:8081/test-blob-123');
    const mockRevokeObjectURL = jest.fn();

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origDoc = (globalThis as Record<string, unknown>).document;

    URL.createObjectURL = mockCreateObjectURL;
    URL.revokeObjectURL = mockRevokeObjectURL;
    (globalThis as Record<string, unknown>).document = {
      createElement: () => {
        const el = {
          href: '',
          download: '',
          rel: '',
          click: () => {
            el.clicked = true;
            createdLinks.push({ href: el.href, download: el.download, clicked: true });
          },
          clicked: false,
        };
        return el;
      },
      body: {
        appendChild: jest.fn(),
        removeChild: jest.fn(),
      },
    };

    try {
      const report = makeReport(4, 'weekly');
      const pdfOutcome = await exportReportPdf(testBusiness, report);
      const csvOutcome = await exportReportCsv(testBusiness, report);

      expect(pdfOutcome.status).toBe('downloaded_web');
      expect(csvOutcome.status).toBe('downloaded_web');
      expect(createdLinks).toHaveLength(2);
      expect(createdLinks[0].href).toBe('blob:http://localhost:8081/test-blob-123');
      expect(createdLinks[0].download).toMatch(/Gupta_General_Store_Report_weekly.*\.pdf$/);
      expect(createdLinks[1].download).toMatch(/Gupta_General_Store_Report_weekly.*\.csv$/);

      // Must NEVER invoke native/Web Share API with blob: URLs
      expect(mockSharingShare).not.toHaveBeenCalled();
      expect(mockPrintToFile).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      (globalThis as Record<string, unknown>).document = origDoc;
    }
  });

  it('builds complete Excel-compatible UTF-8 BOM CSV with all sections and exact numbers', () => {
    const report = makeReport(2, 'daily');
    const csv = buildReportCsvContent(testBusiness, report, new Date('2026-12-18T10:00:00Z'));

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('"KarobarX Business Report","Gupta General Store"');
    expect(csv).toContain('"Period Filter","DAILY"');
    expect(csv).toContain('PROFIT & LOSS SUMMARY');
    expect(csv).toContain('Sales Revenue,25400');
    expect(csv).toContain('Net Profit,4500');
    expect(csv).toContain('PURCHASES UDHAAR & VALUATION');
    expect(csv).toContain('PAYMENT COLLECTIONS & CREDIT FLOW');
    expect(csv).toContain('Total Verified Collections,22900');
    expect(csv).toContain('STAFF-WISE SALES');
    expect(csv).toContain('"Ravi, Cashier",4,7000');
    expect(csv).toContain('BEST-SELLING PRODUCTS');
    expect(csv).toContain('"Basmati Rice, Premium 1","kg",10,1200,300');
    expect(csv).toContain('SLOW-MOVING STOCK');
    expect(csv).toContain('TOP CUSTOMERS');
    expect(csv).toContain('TOP SUPPLIERS');
    expect(csv).toContain('EXPENSE BREAKDOWN');
  });

  it('exports full HTML PDF and CSV on Android native via Sharing.shareAsync', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const report = makeReport(3, 'yearly');
    const html = buildReportHtml(testBusiness, report);
    expect(html).toContain('Profit & Loss Summary');
    expect(html).toContain('Payment Collections & Credit Flow');
    expect(html).toContain('Top Suppliers');
    expect(html).toContain('Expense Breakdown');

    const pdfOutcome = await exportReportPdf(testBusiness, report);
    const csvOutcome = await exportReportCsv(testBusiness, report);

    expect(pdfOutcome.status).toBe('shared');
    expect(pdfOutcome.uri).toMatch(/\.pdf$/);
    expect(csvOutcome.status).toBe('shared');
    expect(csvOutcome.uri).toMatch(/\.csv$/);
    expect(mockSharingShare).toHaveBeenCalledTimes(2);
  });

  it('handles empty reports cleanly without crashing on PDF and CSV exports', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const emptyReport: BusinessReportData = {
      period: 'daily',
      startIso: '2026-12-18T00:00:00.000Z',
      endIso: '2026-12-18T23:59:59.999Z',
      salesCount: 0,
      salesTotal: 0,
      taxCollected: 0,
      discountsGiven: 0,
      cogs: 0,
      grossProfit: 0,
      cashCollection: 0,
      upiCollection: 0,
      cardCollection: 0,
      bankCollection: 0,
      creditSales: 0,
      creditCollected: 0,
      purchasesCount: 0,
      purchasesTotal: 0,
      expensesTotal: 0,
      netProfit: 0,
      customerReceivable: 0,
      supplierPayable: 0,
      inventoryCostValue: 0,
      inventoryRetailValue: 0,
      staffSales: [],
      bestSellingProducts: [],
      slowMovingProducts: [],
      topCustomers: [],
      topSuppliers: [],
      expenseBreakdown: [],
    };

    const webPdf = generateReportPdfBytes(testBusiness, emptyReport);
    expect(Buffer.from(webPdf).toString('latin1')).toContain('%%EOF');

    const csv = buildReportCsvContent(testBusiness, emptyReport);
    expect(csv).toContain('No product sales in this period');

    const pdfRes = await exportReportPdf(testBusiness, emptyReport);
    const csvRes = await exportReportCsv(testBusiness, emptyReport);
    expect(pdfRes.status).toBe('shared');
    expect(csvRes.status).toBe('shared');
  });
});
