import type { BusinessReportData } from '@/database/repositories/reportsRepo';
import { addMoney, roundMoney } from '@/features/finance/money';
import type { Business } from '@/types/database';
import { formatDateTime, formatShortDate } from '@/utils/date';

const PAGE_WIDTH = 595.28; // A4 width in pt
const PAGE_HEIGHT = 841.89; // A4 height in pt
const MARGIN_X = 40;
const MARGIN_TOP = 42;
const MARGIN_BOTTOM = 44;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;

function sanitizePdfText(input: string): string {
  const normalized = input
    .replace(/₹/g, 'Rs. ')
    .replace(/[—–]/g, '-')
    .replace(/•/g, '|')
    .replace(/[^\x20-\x7E]/g, ' ');
  return normalized
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function fmtPdfMoney(amount: number, currency: string): string {
  const safe = roundMoney(amount);
  const sign = safe < 0 ? '-' : '';
  const absFormatted = Math.abs(safe).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency === 'INR'
    ? `${sign}Rs. ${absFormatted}`
    : `${sign}${currency} ${absFormatted}`;
}

function approxTextWidth(text: string, fontSize: number, bold = false): number {
  const factor = bold ? 0.54 : 0.5;
  return text.length * fontSize * factor;
}

function truncateToWidth(text: string, maxWidth: number, fontSize: number, bold = false): string {
  const clean = sanitizePdfText(text);
  const maxChars = Math.max(4, Math.floor(maxWidth / (fontSize * (bold ? 0.54 : 0.5))));
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 3)}...`;
}

class PdfDocumentBuilder {
  private pages: string[][] = [];
  private currentOps: string[] = [];
  private cursorY = PAGE_HEIGHT - MARGIN_TOP;
  private title: string;
  private subtitle: string;

  constructor(title: string, subtitle: string) {
    this.title = title;
    this.subtitle = subtitle;
    this.startFirstPage();
  }

  private startFirstPage(): void {
    this.currentOps = [];
    this.pages.push(this.currentOps);

    // Header banner (#1E40AF)
    const bannerHeight = 58;
    const bannerY = PAGE_HEIGHT - MARGIN_TOP - bannerHeight;
    this.currentOps.push(`0.118 0.251 0.686 rg ${MARGIN_X} ${bannerY.toFixed(2)} ${CONTENT_WIDTH.toFixed(2)} ${bannerHeight} re f`);
    this.drawText(this.title, MARGIN_X + 14, PAGE_HEIGHT - MARGIN_TOP - 24, 15, true, [1, 1, 1]);
    this.drawText(this.subtitle, MARGIN_X + 14, PAGE_HEIGHT - MARGIN_TOP - 43, 9.5, false, [0.88, 0.92, 1]);
    this.cursorY = bannerY - 18;
  }

  private startNextPage(): void {
    this.currentOps = [];
    this.pages.push(this.currentOps);
    this.drawText(`${this.title} (cont.)`, MARGIN_X, PAGE_HEIGHT - MARGIN_TOP, 9.5, true, [0.39, 0.45, 0.55]);
    this.drawLine(MARGIN_X, PAGE_HEIGHT - MARGIN_TOP - 6, PAGE_WIDTH - MARGIN_X, PAGE_HEIGHT - MARGIN_TOP - 6, [0.88, 0.91, 0.94]);
    this.cursorY = PAGE_HEIGHT - MARGIN_TOP - 22;
  }

  private ensureSpace(requiredHeight: number): void {
    if (this.cursorY - requiredHeight < MARGIN_BOTTOM) {
      this.startNextPage();
    }
  }

  private drawText(
    text: string,
    x: number,
    y: number,
    size: number,
    bold = false,
    rgb: [number, number, number] = [0.06, 0.09, 0.16],
  ): void {
    const fontKey = bold ? '/F2' : '/F1';
    const safe = sanitizePdfText(text);
    this.currentOps.push(
      `BT ${fontKey} ${size} Tf ${rgb[0]} ${rgb[1]} ${rgb[2]} rg 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${safe}) Tj ET`,
    );
  }

  private drawRightAlignedText(
    text: string,
    rightX: number,
    y: number,
    size: number,
    bold = false,
    rgb: [number, number, number] = [0.06, 0.09, 0.16],
  ): void {
    const safe = sanitizePdfText(text);
    const width = approxTextWidth(safe, size, bold);
    this.drawText(safe, Math.max(MARGIN_X, rightX - width), y, size, bold, rgb);
  }

  private drawLine(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    rgb: [number, number, number] = [0.88, 0.91, 0.94],
  ): void {
    this.currentOps.push(
      `${rgb[0]} ${rgb[1]} ${rgb[2]} RG 0.7 w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`,
    );
  }

  addMetaLine(text: string): void {
    this.ensureSpace(16);
    this.drawText(text, MARGIN_X, this.cursorY, 9.5, false, [0.28, 0.33, 0.41]);
    this.cursorY -= 15;
  }

  addSectionTitle(title: string): void {
    this.ensureSpace(34);
    this.cursorY -= 6;
    this.drawText(title, MARGIN_X, this.cursorY, 11.5, true, [0.12, 0.25, 0.69]);
    this.cursorY -= 6;
    this.drawLine(MARGIN_X, this.cursorY, PAGE_WIDTH - MARGIN_X, this.cursorY, [0.79, 0.84, 0.92]);
    this.cursorY -= 14;
  }

  addKeyValueRow(label: string, value: string, bold = false): void {
    this.ensureSpace(18);
    const lbl = truncateToWidth(label, CONTENT_WIDTH * 0.62, 9.5, bold);
    const val = truncateToWidth(value, CONTENT_WIDTH * 0.35, 9.5, bold);
    this.drawText(lbl, MARGIN_X + 4, this.cursorY, 9.5, bold, [0.12, 0.16, 0.23]);
    this.drawRightAlignedText(val, PAGE_WIDTH - MARGIN_X - 4, this.cursorY, 9.5, bold, [0.06, 0.09, 0.16]);
    this.cursorY -= 15;
    this.drawLine(MARGIN_X, this.cursorY + 3, PAGE_WIDTH - MARGIN_X, this.cursorY + 3, [0.93, 0.95, 0.97]);
  }

  addTable(headers: { label: string; widthFraction: number; align?: 'left' | 'right' }[], rows: string[][], emptyText: string): void {
    this.ensureSpace(38);
    // Header background
    const headerHeight = 19;
    const headerBottom = this.cursorY - 5;
    this.currentOps.push(
      `0.945 0.961 0.976 rg ${MARGIN_X} ${headerBottom.toFixed(2)} ${CONTENT_WIDTH.toFixed(2)} ${headerHeight} re f`,
    );

    let xCursor = MARGIN_X + 4;
    for (const h of headers) {
      const colW = CONTENT_WIDTH * h.widthFraction;
      if (h.align === 'right') {
        this.drawRightAlignedText(h.label, xCursor + colW - 8, this.cursorY, 8.5, true, [0.2, 0.25, 0.33]);
      } else {
        this.drawText(h.label, xCursor, this.cursorY, 8.5, true, [0.2, 0.25, 0.33]);
      }
      xCursor += colW;
    }
    this.cursorY -= 18;

    if (rows.length === 0) {
      this.ensureSpace(18);
      this.drawText(emptyText, MARGIN_X + 4, this.cursorY, 9, false, [0.45, 0.5, 0.58]);
      this.cursorY -= 16;
      return;
    }

    for (const row of rows) {
      this.ensureSpace(18);
      let colX = MARGIN_X + 4;
      headers.forEach((h, idx) => {
        const colW = CONTENT_WIDTH * h.widthFraction;
        const cell = truncateToWidth(row[idx] ?? '', colW - 10, 9, false);
        if (h.align === 'right') {
          this.drawRightAlignedText(cell, colX + colW - 8, this.cursorY, 9, false, [0.06, 0.09, 0.16]);
        } else {
          this.drawText(cell, colX, this.cursorY, 9, false, [0.06, 0.09, 0.16]);
        }
        colX += colW;
      });
      this.cursorY -= 15;
      this.drawLine(MARGIN_X, this.cursorY + 3, PAGE_WIDTH - MARGIN_X, this.cursorY + 3, [0.93, 0.95, 0.97]);
    }
  }

  build(footerLeft: string): Uint8Array {
    const pageCount = this.pages.length;
    const objects: string[] = [];

    // 1: Catalog, 2: Pages, 3: Helvetica (/F1), 4: Helvetica-Bold (/F2)
    const pageObjectIds: number[] = [];
    for (let i = 0; i < pageCount; i++) {
      pageObjectIds.push(5 + i * 2);
    }

    objects.push('<< /Type /Catalog /Pages 2 0 R >>');
    objects.push(`<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`);
    objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

    for (let i = 0; i < pageCount; i++) {
      const pageOps = [...this.pages[i]];
      // Append page footer
      const fy = 22;
      pageOps.push(`0.88 0.91 0.94 RG 0.6 w ${MARGIN_X} ${(fy + 11).toFixed(2)} m ${(PAGE_WIDTH - MARGIN_X).toFixed(2)} ${(fy + 11).toFixed(2)} l S`);
      const leftSafe = sanitizePdfText(footerLeft);
      const rightSafe = sanitizePdfText(`Page ${i + 1} of ${pageCount}`);
      pageOps.push(`BT /F1 8 Tf 0.45 0.5 0.58 rg 1 0 0 1 ${MARGIN_X} ${fy} Tm (${leftSafe}) Tj ET`);
      const rw = approxTextWidth(rightSafe, 8, false);
      pageOps.push(`BT /F1 8 Tf 0.45 0.5 0.58 rg 1 0 0 1 ${(PAGE_WIDTH - MARGIN_X - rw).toFixed(2)} ${fy} Tm (${rightSafe}) Tj ET`);

      const stream = pageOps.join('\n');
      const contentObjId = 5 + i * 2 + 1;
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH.toFixed(2)} ${PAGE_HEIGHT.toFixed(2)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjId} 0 R >>`,
      );
      objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    }

    const parts: string[] = ['%PDF-1.4\n'];
    const offsets: number[] = [0];
    let currentOffset = parts[0].length;

    objects.forEach((body, index) => {
      const objNum = index + 1;
      offsets.push(currentOffset);
      const chunk = `${objNum} 0 obj\n${body}\nendobj\n`;
      parts.push(chunk);
      currentOffset += chunk.length;
    });

    const xrefOffset = currentOffset;
    parts.push(`xref\n0 ${objects.length + 1}\n`);
    parts.push('0000000000 65535 f \n');
    for (let i = 1; i <= objects.length; i++) {
      parts.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
    }
    parts.push(
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
    );

    const pdfString = parts.join('');
    const bytes = new Uint8Array(pdfString.length);
    for (let i = 0; i < pdfString.length; i++) {
      bytes[i] = pdfString.charCodeAt(i) & 0xff;
    }
    return bytes;
  }
}

export function generateReportPdfBytes(
  business: Business,
  report: BusinessReportData,
  generatedAt: Date = new Date(),
): Uint8Array {
  const currency = business.currency || 'INR';
  const doc = new PdfDocumentBuilder(
    `${business.name} - ${report.period.toUpperCase()} Business Report`,
    `Period: ${formatShortDate(report.startIso)} to ${formatShortDate(report.endIso)}`,
  );

  doc.addMetaLine(`Generated on: ${formatDateTime(generatedAt.toISOString())} | Currency: ${currency}`);
  if (business.phone || business.gstin) {
    doc.addMetaLine(
      [
        business.phone ? `Phone: ${business.phone}` : '',
        business.gstin ? `GSTIN: ${business.gstin}` : '',
      ]
        .filter(Boolean)
        .join(' | '),
    );
  }

  doc.addSectionTitle('1. Profit & Loss Summary');
  doc.addKeyValueRow(`Sales Revenue (${report.salesCount} completed bills)`, fmtPdfMoney(report.salesTotal, currency));
  doc.addKeyValueRow('GST / Tax Collected', fmtPdfMoney(report.taxCollected, currency));
  doc.addKeyValueRow('Discounts Given', fmtPdfMoney(report.discountsGiven, currency));
  doc.addKeyValueRow('Cost of Goods Sold (COGS)', fmtPdfMoney(report.cogs, currency));
  doc.addKeyValueRow('Gross Profit', fmtPdfMoney(report.grossProfit, currency), true);
  doc.addKeyValueRow('Operating Expenses', fmtPdfMoney(report.expensesTotal, currency));
  doc.addKeyValueRow('Net Profit', fmtPdfMoney(report.netProfit, currency), true);

  doc.addSectionTitle('2. Purchases, Udhaar & Valuation');
  doc.addKeyValueRow(`Purchases (${report.purchasesCount} bills)`, fmtPdfMoney(report.purchasesTotal, currency));
  doc.addKeyValueRow('Customer Receivable (Udhaar)', fmtPdfMoney(report.customerReceivable, currency));
  doc.addKeyValueRow('Supplier Payable', fmtPdfMoney(report.supplierPayable, currency));
  doc.addKeyValueRow('Inventory Valuation (Cost)', fmtPdfMoney(report.inventoryCostValue, currency));
  doc.addKeyValueRow('Inventory Valuation (Retail)', fmtPdfMoney(report.inventoryRetailValue, currency));

  doc.addSectionTitle('3. Payment Collections & Credit Flow');
  const totalCollected = addMoney(
    addMoney(report.cashCollection, report.upiCollection),
    addMoney(report.cardCollection, report.bankCollection),
  );
  doc.addKeyValueRow('Cash Collection', fmtPdfMoney(report.cashCollection, currency));
  doc.addKeyValueRow('UPI Collection (Verified)', fmtPdfMoney(report.upiCollection, currency));
  doc.addKeyValueRow('Card Collection', fmtPdfMoney(report.cardCollection, currency));
  doc.addKeyValueRow('Bank Transfer Collection', fmtPdfMoney(report.bankCollection, currency));
  doc.addKeyValueRow('Total Verified Collections', fmtPdfMoney(totalCollected, currency), true);
  doc.addKeyValueRow('Credit Sales (Billed on Udhaar)', fmtPdfMoney(report.creditSales, currency));
  doc.addKeyValueRow('Credit Collected (Udhaar Jama)', fmtPdfMoney(report.creditCollected, currency));

  if (report.staffSales.length > 0) {
    doc.addSectionTitle('4. Staff-Wise Sales');
    doc.addTable(
      [
        { label: 'Staff / Operator', widthFraction: 0.5 },
        { label: 'Bills', widthFraction: 0.2, align: 'right' },
        { label: 'Sales Total', widthFraction: 0.3, align: 'right' },
      ],
      report.staffSales.map((s) => [s.staffName, String(s.billCount), fmtPdfMoney(s.salesTotal, currency)]),
      'No staff sales recorded.',
    );
  }

  doc.addSectionTitle('5. Best-Selling Products');
  doc.addTable(
    [
      { label: 'Product', widthFraction: 0.44 },
      { label: 'Qty Sold', widthFraction: 0.18, align: 'right' },
      { label: 'Revenue', widthFraction: 0.19, align: 'right' },
      { label: 'Profit', widthFraction: 0.19, align: 'right' },
    ],
    report.bestSellingProducts.map((p) => [
      p.name,
      `${p.qtySold} ${p.unit}`,
      fmtPdfMoney(p.revenue, currency),
      fmtPdfMoney(p.profit, currency),
    ]),
    'No product sales recorded in this period.',
  );

  doc.addSectionTitle('6. Slow-Moving Stock');
  doc.addTable(
    [
      { label: 'Product', widthFraction: 0.46 },
      { label: 'In Stock', widthFraction: 0.18, align: 'right' },
      { label: 'Qty Sold', widthFraction: 0.16, align: 'right' },
      { label: 'Stock Value', widthFraction: 0.2, align: 'right' },
    ],
    report.slowMovingProducts.map((p) => [
      p.name,
      `${p.currentStock} ${p.unit}`,
      String(p.qtySold),
      fmtPdfMoney(p.stockValue, currency),
    ]),
    'No slow-moving stock found.',
  );

  doc.addSectionTitle('7. Top Customers');
  doc.addTable(
    [
      { label: 'Customer', widthFraction: 0.46 },
      { label: 'Sales Total', widthFraction: 0.27, align: 'right' },
      { label: 'Due Balance', widthFraction: 0.27, align: 'right' },
    ],
    report.topCustomers.map((c) => [
      c.name,
      fmtPdfMoney(c.salesTotal, currency),
      fmtPdfMoney(c.dueBalance, currency),
    ]),
    'No customer sales in this period.',
  );

  doc.addSectionTitle('8. Expense Breakdown');
  doc.addTable(
    [
      { label: 'Category', widthFraction: 0.65 },
      { label: 'Amount', widthFraction: 0.35, align: 'right' },
    ],
    report.expenseBreakdown.map((e) => [e.category, fmtPdfMoney(e.amount, currency)]),
    'No expenses recorded in this period.',
  );

  return doc.build(`KarobarX Business Report | ${business.name}`);
}

export function generateSimpleLinesPdfBytes(params: {
  title: string;
  subtitle: string;
  rows: { label: string; value: string; bold?: boolean }[];
  footer: string;
}): Uint8Array {
  const doc = new PdfDocumentBuilder(params.title, params.subtitle);
  doc.addMetaLine(`Generated on: ${formatDateTime(new Date().toISOString())}`);
  doc.addSectionTitle('Summary Details');
  for (const row of params.rows) {
    doc.addKeyValueRow(row.label, row.value, row.bold);
  }
  return doc.build(params.footer);
}
