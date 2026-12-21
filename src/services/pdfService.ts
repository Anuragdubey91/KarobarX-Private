import * as FileSystem from 'expo-file-system';
import * as Print from 'expo-print';
import { Platform } from 'react-native';
import type { SaleDetails } from '@/database/repositories/salesRepo';
import type { BusinessReportData } from '@/database/repositories/reportsRepo';
import { addMoney, formatMoney, splitGst } from '@/features/finance/money';
import {
  createWebBinaryBlobUrl,
  normalizeLocalFileUri,
  prepareNamedCacheFile,
  shareDocumentFile,
  shareFileViaWhatsApp,
  shareTextViaWhatsApp,
  type ShareOutcome,
  writeCacheTextFile,
} from '@/services/shareService';
import {
  generateReportPdfBytes,
  generateSimpleLinesPdfBytes,
} from '@/services/webPdfGenerator';
import type {
  Business,
  BusinessSettings,
  CustomerLedgerEntry,
  InvoicePaperSize,
  InvoiceTemplate,
  Quotation,
  QuotationItem,
  SupplierLedgerEntry,
} from '@/types/database';
import { formatDateTime, formatShortDate } from '@/utils/date';

export interface InvoiceRenderOptions {
  footer?: string;
  template?: InvoiceTemplate;
  accentColor?: string;
  paperSize?: InvoicePaperSize;
  logoDataUri?: string | null;
}

export async function resolveLogoDataUri(logoUrl?: string | null): Promise<string | null> {
  if (!logoUrl) return null;
  if (logoUrl.startsWith('data:') || logoUrl.startsWith('http://') || logoUrl.startsWith('https://')) {
    return logoUrl;
  }
  try {
    const file = new FileSystem.File(normalizeLocalFileUri(logoUrl));
    if (!file.exists) return null;
    const b64 = await file.base64();
    return `data:image/png;base64,${b64}`;
  } catch {
    return null;
  }
}

function escapeHtml(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHexColor(raw: string | null | undefined, fallback = '#1E40AF'): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed) ? trimmed : fallback;
}

function sanitizeLogoSrc(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)
  ) {
    return escapeHtml(trimmed);
  }
  return null;
}

export function buildInvoiceHtml(
  business: Business,
  details: SaleDetails,
  footerOrOptions: string | InvoiceRenderOptions = 'Thank you for your business!',
): string {
  const opts: InvoiceRenderOptions =
    typeof footerOrOptions === 'string' ? { footer: footerOrOptions } : footerOrOptions;
  const footer = opts.footer ?? 'Thank you for your business!';
  const template: InvoiceTemplate = opts.template ?? 'classic';
  const accent = sanitizeHexColor(opts.accentColor, '#1E40AF');
  const paper: InvoicePaperSize = opts.paperSize ?? 'a4';
  const logoSrc = sanitizeLogoSrc(
    opts.logoDataUri ??
      (business.logo_url?.startsWith('http') || business.logo_url?.startsWith('data:')
        ? business.logo_url
        : null),
  );

  const { sale, items, payments } = details;
  const currency = business.currency || 'INR';
  const gstSplit = splitGst(sale.tax_amount);

  const pageSizeCss =
    paper === 'receipt'
      ? '@page { size: 80mm auto; margin: 3mm; } body { max-width: 74mm; margin: 0 auto; font-size: 10px; padding: 6px; }'
      : paper === 'a5'
        ? '@page { size: A5; margin: 10mm; } body { font-size: 11px; padding: 10px; }'
        : '@page { size: A4; margin: 14mm; } body { font-size: 12px; padding: 16px; }';

  const headerClass =
    template === 'bold'
      ? `background: ${accent}; color: #FFFFFF; padding: 14px; border-radius: 8px; border-bottom: none;`
      : template === 'minimal'
        ? `border-bottom: 1px solid #CBD5E1; padding-bottom: 10px;`
        : template === 'modern'
          ? `border-top: 5px solid ${accent}; border-bottom: 1px solid #E2E8F0; padding: 12px 0;`
          : `border-bottom: 2px solid ${accent}; padding-bottom: 12px;`;

  const titleColor = template === 'bold' ? '#FFFFFF' : template === 'minimal' ? '#0F172A' : accent;
  const metaColor = template === 'bold' ? '#E2E8F0' : '#475569';

  const rowsHtml = items
    .map(
      (item, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td><strong>${escapeHtml(item.product_name)}</strong></td>
        <td class="num">${item.quantity} ${escapeHtml(item.unit)}</td>
        <td class="num">${formatMoney(item.unit_price, currency)}</td>
        <td class="num">${sale.is_gst_invoice ? `${item.tax_rate}%` : '-'}</td>
        <td class="num"><strong>${formatMoney(item.line_total, currency)}</strong></td>
      </tr>
    `,
    )
    .join('');

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <style>
        ${pageSizeCss}
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0F172A; margin: 0; }
        .header { display: flex; justify-content: space-between; margin-bottom: 14px; ${headerClass} }
        .brand { display: flex; align-items: center; gap: 10px; }
        .logo { width: 44px; height: 44px; object-fit: contain; border-radius: 6px; background: #FFF; }
        .shop-name { font-size: ${paper === 'receipt' ? '15px' : '20px'}; font-weight: 800; color: ${titleColor}; margin: 0 0 4px; }
        .meta { color: ${metaColor}; line-height: 1.45; font-size: ${paper === 'receipt' ? '10px' : '11px'}; }
        .inv-badge { text-align: right; }
        .inv-title { font-size: 14px; font-weight: 800; margin: 0 0 4px; color: ${template === 'bold' ? '#FFFFFF' : '#0F172A'}; }
        .bill-to { background: ${template === 'minimal' ? 'transparent' : '#F8FAFC'}; border: ${template === 'minimal' ? 'none' : '1px solid #E2E8F0'}; border-radius: 6px; padding: ${template === 'minimal' ? '6px 0' : '10px 12px'}; margin-bottom: 14px; }
        table { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
        th { background: ${template === 'minimal' ? '#FFFFFF' : '#F1F5F9'}; color: #334155; text-align: left; padding: 7px 6px; font-size: 10px; text-transform: uppercase; border-bottom: 1px solid ${template === 'minimal' ? '#0F172A' : '#CBD5E1'}; }
        td { padding: 7px 6px; border-bottom: 1px solid #E2E8F0; }
        .num { text-align: right; }
        .totals { width: ${paper === 'receipt' ? '100%' : '260px'}; margin-left: auto; border: 1px solid #E2E8F0; border-radius: 6px; padding: 10px 12px; background: #F8FAFC; }
        .tot-row { display: flex; justify-content: space-between; margin-bottom: 5px; }
        .tot-grand { border-top: 2px solid ${accent}; padding-top: 6px; margin-top: 6px; font-size: 14px; font-weight: 800; color: ${template === 'minimal' ? '#0F172A' : accent}; }
        .payments { margin-top: 10px; font-size: 11px; color: #334155; }
        .footer { margin-top: 20px; text-align: center; color: #64748B; font-size: 11px; border-top: 1px dashed #CBD5E1; padding-top: 10px; }
      </style>
    </head>
    <body>
      <div class="header">
        <div class="brand">
          ${logoSrc ? `<img src="${logoSrc}" class="logo" />` : ''}
          <div>
            <h1 class="shop-name">${escapeHtml(business.name)}</h1>
            <div class="meta">
              ${business.address ? `${escapeHtml(business.address)}<br/>` : ''}
              Phone: ${escapeHtml(business.phone)}
              ${business.gstin ? `<br/>GSTIN: <strong>${escapeHtml(business.gstin)}</strong>` : ''}
            </div>
          </div>
        </div>
        <div class="inv-badge">
          <div class="inv-title">${sale.is_gst_invoice ? 'TAX INVOICE' : 'BILL OF SUPPLY'}</div>
          <div class="meta">
            No: <strong>${escapeHtml(sale.invoice_number)}</strong><br/>
            Date: ${escapeHtml(formatDateTime(sale.sale_date))}<br/>
            Status: <strong>${sale.payment_status.toUpperCase()}</strong>
          </div>
        </div>
      </div>

      <div class="bill-to">
        <strong>Bill To:</strong> ${escapeHtml(sale.customer_name || 'Walk-in Customer')}
      </div>

      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Item</th>
            <th class="num">Qty</th>
            <th class="num">Rate</th>
            <th class="num">GST</th>
            <th class="num">Amount</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>

      <div class="totals">
        <div class="tot-row"><span>Subtotal</span><span>${formatMoney(sale.subtotal, currency)}</span></div>
        ${sale.discount_amount > 0 ? `<div class="tot-row"><span>Discount</span><span>-${formatMoney(sale.discount_amount, currency)}</span></div>` : ''}
        ${
          sale.is_gst_invoice && sale.tax_amount > 0
            ? `<div class="tot-row"><span>CGST</span><span>${formatMoney(gstSplit.cgst, currency)}</span></div>
               <div class="tot-row"><span>SGST</span><span>${formatMoney(gstSplit.sgst, currency)}</span></div>`
            : ''
        }
        <div class="tot-row tot-grand"><span>Grand Total</span><span>${formatMoney(sale.total_amount, currency)}</span></div>
        <div class="tot-row"><span>Paid</span><span>${formatMoney(sale.paid_amount, currency)}</span></div>
        <div class="tot-row"><span>Balance Due</span><span>${formatMoney(sale.due_amount, currency)}</span></div>
      </div>

      ${
        payments.length > 0
          ? `<div class="payments"><strong>Payments:</strong> ${payments
              .map(
                (p) =>
                  `${p.payment_method.toUpperCase()} ${formatMoney(p.amount, currency)}${p.reference_no ? ` (${escapeHtml(p.reference_no)})` : ''}`,
              )
              .join(' • ')}</div>`
          : ''
      }

      <div class="footer">${escapeHtml(footer)} • Powered by KarobarX</div>
    </body>
    </html>
  `;
}

function buildOptionsFromSettings(
  settings?: BusinessSettings | null,
  footer?: string,
  logoDataUri?: string | null,
): InvoiceRenderOptions {
  return {
    footer: settings?.invoice_footer ?? footer ?? 'Thank you for your business!',
    template: settings?.invoice_template ?? 'classic',
    accentColor: settings?.invoice_color ?? '#1E40AF',
    paperSize: settings?.invoice_paper_size ?? 'a4',
    logoDataUri,
  };
}

export function buildInvoiceShareMessage(
  business: Business,
  details: SaleDetails,
): string {
  const { sale, payments } = details;
  const currency = business.currency || 'INR';
  const hasPendingUpi = payments.some(
    (p) => p.payment_method === 'upi' && p.verification_status === 'pending' && p.amount > 0,
  );
  const statusText = hasPendingUpi ? 'PENDING VERIFICATION' : sale.payment_status.toUpperCase();
  const customerLine = sale.customer_name ? `Customer: ${sale.customer_name}\n` : '';
  return `*${business.name}*\nInvoice: *${sale.invoice_number}*\n${customerLine}Date: ${formatDateTime(sale.sale_date)}\nTotal: *${formatMoney(sale.total_amount, currency)}*\nPaid: ${formatMoney(sale.paid_amount, currency)}\nBalance Due: ${formatMoney(sale.due_amount, currency)}\nStatus: ${statusText}\n\nThank you!`;
}

export async function createInvoicePdfFile(
  business: Business,
  details: SaleDetails,
  footerOrSettings?: string | BusinessSettings | null,
): Promise<string> {
  if (Platform.OS === 'web') {
    const currency = business.currency || 'INR';
    const bytes = generateSimpleLinesPdfBytes({
      title: `${business.name} - Invoice ${details.sale.invoice_number}`,
      subtitle: `Date: ${formatDateTime(details.sale.sale_date)} | Customer: ${details.sale.customer_name || 'Walk-in Customer'}`,
      rows: [
        ...details.items.map((i) => ({
          label: `${i.product_name} (${i.quantity} ${i.unit} x ${formatMoney(i.unit_price, currency)})`,
          value: formatMoney(i.line_total, currency),
        })),
        { label: 'Discount', value: formatMoney(details.sale.discount_amount, currency) },
        { label: 'Tax (GST)', value: formatMoney(details.sale.tax_amount, currency) },
        { label: 'Grand Total', value: formatMoney(details.sale.total_amount, currency), bold: true },
        { label: 'Paid', value: formatMoney(details.sale.paid_amount, currency) },
        { label: 'Balance Due', value: formatMoney(details.sale.due_amount, currency), bold: true },
      ],
      footer: `KarobarX Invoice | ${details.sale.invoice_number}`,
    });
    return createWebBinaryBlobUrl(bytes, 'application/pdf');
  }
  const logoDataUri = await resolveLogoDataUri(business.logo_url);
  const opts =
    typeof footerOrSettings === 'string' || !footerOrSettings
      ? { footer: typeof footerOrSettings === 'string' ? footerOrSettings : undefined, logoDataUri }
      : buildOptionsFromSettings(footerOrSettings, undefined, logoDataUri);
  const html = buildInvoiceHtml(business, details, opts);
  const result = await Print.printToFileAsync({ html });
  if (!result?.uri) {
    throw new Error('Could not generate invoice PDF file.');
  }
  return prepareNamedCacheFile(
    result.uri,
    `${business.name}_Invoice_${details.sale.invoice_number}`,
    'pdf',
  );
}

export async function generateAndShareInvoicePdf(
  business: Business,
  details: SaleDetails,
  footerOrSettings?: string | BusinessSettings | null,
): Promise<ShareOutcome> {
  const namedUri = await createInvoicePdfFile(business, details, footerOrSettings);
  return shareDocumentFile({
    sourceUri: namedUri,
    filenamePrefix: `${business.name}_Invoice_${details.sale.invoice_number}`,
    extension: 'pdf',
    mimeType: 'application/pdf',
    uti: 'com.adobe.pdf',
    dialogTitle: `Share Invoice ${details.sale.invoice_number}`,
    textMessage: buildInvoiceShareMessage(business, details),
    subject: `Invoice ${details.sale.invoice_number} - ${business.name}`,
  });
}

export async function shareInvoicePdfViaWhatsApp(
  business: Business,
  details: SaleDetails,
  footerOrSettings?: string | BusinessSettings | null,
  phone?: string | null,
): Promise<ShareOutcome> {
  const namedUri = await createInvoicePdfFile(business, details, footerOrSettings);
  return shareFileViaWhatsApp({
    sourceUri: namedUri,
    filenamePrefix: `${business.name}_Invoice_${details.sale.invoice_number}`,
    extension: 'pdf',
    mimeType: 'application/pdf',
    uti: 'com.adobe.pdf',
    dialogTitle: `Send Invoice ${details.sale.invoice_number} on WhatsApp`,
    phone,
    textMessage: buildInvoiceShareMessage(business, details),
    subject: `Invoice ${details.sale.invoice_number} - ${business.name}`,
  });
}

export async function shareInvoiceImageFile(params: {
  imageUri: string;
  business: Business;
  details: SaleDetails;
  viaWhatsApp?: boolean;
  phone?: string | null;
}): Promise<ShareOutcome> {
  const textMessage = buildInvoiceShareMessage(params.business, params.details);
  if (params.viaWhatsApp) {
    return shareFileViaWhatsApp({
      sourceUri: params.imageUri,
      filenamePrefix: `${params.business.name}_Invoice_${params.details.sale.invoice_number}`,
      extension: 'png',
      mimeType: 'image/png',
      uti: 'public.png',
      dialogTitle: `Send Invoice ${params.details.sale.invoice_number} on WhatsApp`,
      phone: params.phone,
      textMessage,
      subject: `Invoice ${params.details.sale.invoice_number} - ${params.business.name}`,
    });
  }
  return shareDocumentFile({
    sourceUri: params.imageUri,
    filenamePrefix: `${params.business.name}_Invoice_${params.details.sale.invoice_number}`,
    extension: 'png',
    mimeType: 'image/png',
    uti: 'public.png',
    dialogTitle: `Share Invoice ${params.details.sale.invoice_number}`,
    textMessage,
    subject: `Invoice ${params.details.sale.invoice_number} - ${params.business.name}`,
  });
}

export async function printInvoiceHtml(
  business: Business,
  details: SaleDetails,
  footerOrSettings?: string | BusinessSettings | null,
): Promise<void> {
  const logoDataUri = await resolveLogoDataUri(business.logo_url);
  const opts =
    typeof footerOrSettings === 'string' || !footerOrSettings
      ? { footer: typeof footerOrSettings === 'string' ? footerOrSettings : undefined, logoDataUri }
      : buildOptionsFromSettings(footerOrSettings, undefined, logoDataUri);
  const html = buildInvoiceHtml(business, details, opts);
  await Print.printAsync({ html });
}

export function buildQuotationHtml(
  business: Business,
  quotation: Quotation,
  items: QuotationItem[],
  settings?: BusinessSettings | null,
  logoDataUri?: string | null,
): string {
  const currency = business.currency || 'INR';
  const accent = sanitizeHexColor(settings?.invoice_color, '#1E40AF');
  const rows = items
    .map(
      (item, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td><strong>${escapeHtml(item.product_name)}</strong></td>
        <td class="num">${item.quantity} ${escapeHtml(item.unit)}</td>
        <td class="num">${formatMoney(item.unit_price, currency)}</td>
        <td class="num">${item.tax_rate}%</td>
        <td class="num"><strong>${formatMoney(item.line_total, currency)}</strong></td>
      </tr>`,
    )
    .join('');

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0F172A; font-size: 12px; padding: 18px; }
        .header { display: flex; justify-content: space-between; border-bottom: 2px solid ${accent}; padding-bottom: 12px; margin-bottom: 14px; }
        .shop { font-size: 20px; font-weight: 800; color: ${accent}; margin: 0 0 4px; }
        table { width: 100%; border-collapse: collapse; margin-top: 12px; }
        th { background: #F1F5F9; padding: 8px; text-align: left; font-size: 11px; text-transform: uppercase; border-bottom: 1px solid #CBD5E1; }
        td { padding: 8px; border-bottom: 1px solid #E2E8F0; }
        .num { text-align: right; }
        .tot { width: 260px; margin-left: auto; margin-top: 14px; background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 6px; padding: 10px; }
        .row { display: flex; justify-content: space-between; margin-bottom: 4px; }
        .grand { border-top: 2px solid ${accent}; padding-top: 6px; font-weight: 800; color: ${accent}; font-size: 14px; }
      </style>
    </head>
    <body>
      <div class="header">
        <div style="display:flex;align-items:center;gap:10px;">
          ${sanitizeLogoSrc(logoDataUri) ? `<img src="${sanitizeLogoSrc(logoDataUri)}" style="width:42px;height:42px;object-fit:contain;border-radius:6px;" />` : ''}
          <div>
            <h1 class="shop">${escapeHtml(business.name)}</h1>
            <div>Ph: ${escapeHtml(business.phone)}${business.gstin ? ` • GSTIN: ${escapeHtml(business.gstin)}` : ''}</div>
          </div>
        </div>
        <div style="text-align:right;">
          <div style="font-size:15px;font-weight:800;">QUOTATION / ESTIMATE</div>
          <div>No: <strong>${escapeHtml(quotation.quotation_number)}</strong></div>
          <div>Date: ${escapeHtml(formatShortDate(quotation.quotation_date))}</div>
          ${quotation.valid_until ? `<div>Valid Until: ${escapeHtml(quotation.valid_until)}</div>` : ''}
        </div>
      </div>
      <div><strong>Prepared For:</strong> ${escapeHtml(quotation.customer_name || 'Customer')}</div>
      <table>
        <thead><tr><th>#</th><th>Item</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">GST</th><th class="num">Amount</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="tot">
        <div class="row"><span>Subtotal</span><span>${formatMoney(quotation.subtotal, currency)}</span></div>
        ${quotation.discount_amount > 0 ? `<div class="row"><span>Discount</span><span>-${formatMoney(quotation.discount_amount, currency)}</span></div>` : ''}
        ${quotation.tax_amount > 0 ? `<div class="row"><span>Tax</span><span>${formatMoney(quotation.tax_amount, currency)}</span></div>` : ''}
        <div class="row grand"><span>Estimated Total</span><span>${formatMoney(quotation.total_amount, currency)}</span></div>
      </div>
      ${quotation.notes ? `<p style="margin-top:16px;color:#475569;"><strong>Notes:</strong> ${escapeHtml(quotation.notes)}</p>` : ''}
    </body>
    </html>
  `;
}

export async function createQuotationPdfFile(
  business: Business,
  quotation: Quotation,
  items: QuotationItem[],
  settings?: BusinessSettings | null,
): Promise<string> {
  if (Platform.OS === 'web') {
    const currency = business.currency || 'INR';
    const bytes = generateSimpleLinesPdfBytes({
      title: `${business.name} - Quotation ${quotation.quotation_number}`,
      subtitle: `Date: ${formatShortDate(quotation.quotation_date)} | Customer: ${quotation.customer_name || 'Customer'}`,
      rows: [
        ...items.map((i) => ({
          label: `${i.product_name} (${i.quantity} ${i.unit})`,
          value: formatMoney(i.line_total, currency),
        })),
        { label: 'Tax (GST)', value: formatMoney(quotation.tax_amount, currency) },
        { label: 'Total Estimate', value: formatMoney(quotation.total_amount, currency), bold: true },
      ],
      footer: `KarobarX Quotation | ${quotation.quotation_number}`,
    });
    return createWebBinaryBlobUrl(bytes, 'application/pdf');
  }
  const logoDataUri = await resolveLogoDataUri(business.logo_url);
  const html = buildQuotationHtml(business, quotation, items, settings, logoDataUri);
  const result = await Print.printToFileAsync({ html });
  if (!result?.uri) {
    throw new Error('Could not generate quotation PDF file.');
  }
  return prepareNamedCacheFile(
    result.uri,
    `${business.name}_Quotation_${quotation.quotation_number}`,
    'pdf',
  );
}

export async function generateAndShareQuotationPdf(
  business: Business,
  quotation: Quotation,
  items: QuotationItem[],
  settings?: BusinessSettings | null,
): Promise<ShareOutcome> {
  const namedUri = await createQuotationPdfFile(business, quotation, items, settings);
  const currency = business.currency || 'INR';
  const msg = `*${business.name}* — Quotation *${quotation.quotation_number}*\nCustomer: ${quotation.customer_name || 'Customer'}\nTotal Estimate: *${formatMoney(quotation.total_amount, currency)}*\n${quotation.valid_until ? `Valid Until: ${quotation.valid_until}\n` : ''}Thank you!`;
  return shareDocumentFile({
    sourceUri: namedUri,
    filenamePrefix: `${business.name}_Quotation_${quotation.quotation_number}`,
    extension: 'pdf',
    mimeType: 'application/pdf',
    uti: 'com.adobe.pdf',
    dialogTitle: `Share Quotation ${quotation.quotation_number}`,
    textMessage: msg,
    subject: `Quotation ${quotation.quotation_number} - ${business.name}`,
  });
}

export async function shareQuotationPdfViaWhatsApp(
  business: Business,
  quotation: Quotation,
  items: QuotationItem[],
  settings?: BusinessSettings | null,
  phone?: string | null,
): Promise<ShareOutcome> {
  const namedUri = await createQuotationPdfFile(business, quotation, items, settings);
  const currency = business.currency || 'INR';
  const msg = `*${business.name}* — Quotation *${quotation.quotation_number}*\nCustomer: ${quotation.customer_name || 'Customer'}\nTotal Estimate: *${formatMoney(quotation.total_amount, currency)}*\n${quotation.valid_until ? `Valid Until: ${quotation.valid_until}\n` : ''}Thank you!`;
  return shareFileViaWhatsApp({
    sourceUri: namedUri,
    filenamePrefix: `${business.name}_Quotation_${quotation.quotation_number}`,
    extension: 'pdf',
    mimeType: 'application/pdf',
    uti: 'com.adobe.pdf',
    dialogTitle: `Send Quotation ${quotation.quotation_number} on WhatsApp`,
    phone,
    textMessage: msg,
    subject: `Quotation ${quotation.quotation_number} - ${business.name}`,
  });
}

export async function shareViaWhatsAppText(
  phone: string | null | undefined,
  message: string,
): Promise<ShareOutcome> {
  return shareTextViaWhatsApp(phone, message);
}

export async function createKhataLedgerPdfFile(params: {
  business: Business;
  partyType: 'Customer' | 'Supplier';
  partyName: string;
  partyPhone: string | null;
  currentBalance: number;
  entries: (CustomerLedgerEntry | SupplierLedgerEntry)[];
}): Promise<string> {
  const currency = params.business.currency || 'INR';
  const rows = params.entries
    .map(
      (e) => `
      <tr>
        <td>${escapeHtml(formatShortDate(e.entry_date))}</td>
        <td>${escapeHtml(e.entry_type.toUpperCase())}</td>
        <td>${escapeHtml(e.notes || '-')}</td>
        <td class="num" style="color:${e.direction === 'debit' ? '#B91C1C' : '#047857'}">
          ${e.direction === 'debit' ? '+' : '-'}${formatMoney(e.amount, currency)}
        </td>
        <td class="num"><strong>${formatMoney(e.balance_after, currency)}</strong></td>
      </tr>
    `,
    )
    .join('');

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <style>
        body { font-family: -apple-system, sans-serif; color: #0F172A; font-size: 12px; padding: 18px; }
        h1 { color: #1E40AF; margin: 0 0 4px; font-size: 18px; }
        .sub { color: #475569; margin-bottom: 14px; }
        .summary { background: #F8FAFC; border: 1px solid #E2E8F0; padding: 10px 12px; border-radius: 6px; margin-bottom: 14px; }
        table { width: 100%; border-collapse: collapse; }
        th { background: #F1F5F9; text-align: left; padding: 8px; border-bottom: 1px solid #CBD5E1; font-size: 11px; }
        td { padding: 8px; border-bottom: 1px solid #E2E8F0; }
        .num { text-align: right; }
      </style>
    </head>
    <body>
      <h1>${escapeHtml(params.business.name)} — Khata Statement</h1>
      <div class="sub">${params.partyType}: <strong>${escapeHtml(params.partyName)}</strong> ${params.partyPhone ? `(${escapeHtml(params.partyPhone)})` : ''}</div>
      <div class="summary">
        <strong>Current Outstanding Balance:</strong> ${formatMoney(params.currentBalance, currency)}
      </div>
      <table>
        <thead>
          <tr><th>Date</th><th>Type</th><th>Notes</th><th class="num">Amount</th><th class="num">Balance</th></tr>
        </thead>
        <tbody>${rows || '<tr><td colspan="5">No transactions recorded</td></tr>'}</tbody>
      </table>
    </body>
    </html>
  `;

  if (Platform.OS === 'web') {
    const currency = params.business.currency || 'INR';
    const bytes = generateSimpleLinesPdfBytes({
      title: `${params.business.name} - Khata Statement`,
      subtitle: `${params.partyType}: ${params.partyName}${params.partyPhone ? ` (${params.partyPhone})` : ''}`,
      rows: [
        { label: 'Current Outstanding Balance', value: formatMoney(params.currentBalance, currency), bold: true },
        ...params.entries.map((e) => ({
          label: `${formatShortDate(e.entry_date)} | ${e.entry_type.toUpperCase()} (${e.notes || '-'})`,
          value: `${e.direction === 'debit' ? '+' : '-'}${formatMoney(e.amount, currency)} (Bal ${formatMoney(e.balance_after, currency)})`,
        })),
      ],
      footer: `KarobarX Statement | ${params.partyName}`,
    });
    return createWebBinaryBlobUrl(bytes, 'application/pdf');
  }

  const result = await Print.printToFileAsync({ html });
  if (!result?.uri) {
    throw new Error('Could not generate ledger PDF.');
  }
  return prepareNamedCacheFile(
    result.uri,
    `${params.business.name}_${params.partyType}_Statement_${params.partyName}`,
    'pdf',
  );
}

export async function exportKhataLedgerPdf(params: {
  business: Business;
  partyType: 'Customer' | 'Supplier';
  partyName: string;
  partyPhone: string | null;
  currentBalance: number;
  entries: (CustomerLedgerEntry | SupplierLedgerEntry)[];
}): Promise<ShareOutcome> {
  const namedUri = await createKhataLedgerPdfFile(params);
  const currency = params.business.currency || 'INR';
  return shareDocumentFile({
    sourceUri: namedUri,
    filenamePrefix: `${params.business.name}_${params.partyType}_Statement_${params.partyName}`,
    extension: 'pdf',
    mimeType: 'application/pdf',
    uti: 'com.adobe.pdf',
    dialogTitle: `Share ${params.partyName} Statement`,
    textMessage: `${params.business.name} — ${params.partyType} Statement for ${params.partyName}. Balance: ${formatMoney(params.currentBalance, currency)}`,
    subject: `${params.partyType} Statement - ${params.partyName}`,
  });
}

export async function shareKhataLedgerPdfViaWhatsApp(params: {
  business: Business;
  partyType: 'Customer' | 'Supplier';
  partyName: string;
  partyPhone: string | null;
  currentBalance: number;
  entries: (CustomerLedgerEntry | SupplierLedgerEntry)[];
}): Promise<ShareOutcome> {
  const namedUri = await createKhataLedgerPdfFile(params);
  const currency = params.business.currency || 'INR';
  return shareFileViaWhatsApp({
    sourceUri: namedUri,
    filenamePrefix: `${params.business.name}_${params.partyType}_Statement_${params.partyName}`,
    extension: 'pdf',
    mimeType: 'application/pdf',
    uti: 'com.adobe.pdf',
    dialogTitle: `Send ${params.partyName} Statement on WhatsApp`,
    phone: params.partyPhone,
    textMessage: `Namaste ${params.partyName},\nPlease find attached your statement from *${params.business.name}*.\nCurrent Balance: *${formatMoney(params.currentBalance, currency)}*. Thank you!`,
    subject: `${params.partyType} Statement - ${params.partyName}`,
  });
}

export interface UdhaarReceiptPdfParams {
  business: Business;
  customerName: string;
  customerPhone?: string | null;
  entry: CustomerLedgerEntry;
}

export function buildUdhaarReceiptShareMessage(params: UdhaarReceiptPdfParams): string {
  const currency = params.business.currency || 'INR';
  const prevBal =
    typeof params.entry.previous_balance === 'number'
      ? params.entry.previous_balance
      : roundMoneyReceipt(params.entry.balance_after + params.entry.amount);
  const methodLabel = (params.entry.payment_method || 'cash').toUpperCase();
  const isPending = params.entry.verification_status === 'pending';
  const refLine = params.entry.reference_no ? `Ref / UTR: ${params.entry.reference_no}\n` : '';
  return `*${params.business.name}* — Udhaar Payment Receipt\nCustomer: ${params.customerName}\nDate: ${formatDateTime(params.entry.entry_date)}\nAmount ${isPending ? 'Pending' : 'Received'}: *${formatMoney(params.entry.amount, currency)}*\nMethod: ${methodLabel}\nPrevious Outstanding: ${formatMoney(prevBal, currency)}\nRemaining Balance: *${formatMoney(params.entry.balance_after, currency)}*\n${refLine}Status: ${isPending ? 'PENDING VERIFICATION' : params.entry.verification_method === 'MANUAL' ? 'MANUALLY VERIFIED BY SHOPKEEPER' : 'CONFIRMED'}\n\nThank you!`;
}

function roundMoneyReceipt(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export async function createUdhaarReceiptPdfFile(params: UdhaarReceiptPdfParams): Promise<string> {
  const currency = params.business.currency || 'INR';
  const { entry } = params;
  const prevBal =
    typeof entry.previous_balance === 'number'
      ? entry.previous_balance
      : roundMoneyReceipt(entry.balance_after + entry.amount);
  const methodLabel = (entry.payment_method || 'cash').toUpperCase();
  const isPending = entry.verification_status === 'pending';
  const statusText = isPending
    ? 'PENDING VERIFICATION'
    : entry.verified_by === 'merchant_gateway'
      ? 'Gateway Verified'
      : entry.payment_method === 'upi'
        ? 'Manually Verified by Shopkeeper'
        : 'Confirmed';

  if (Platform.OS === 'web') {
    const bytes = generateSimpleLinesPdfBytes({
      title: `${params.business.name} - Udhaar Payment Receipt`,
      subtitle: `Customer: ${params.customerName}${params.customerPhone ? ` (${params.customerPhone})` : ''}`,
      rows: [
        { label: 'Payment Date & Time', value: formatDateTime(entry.entry_date) },
        { label: 'Payment Method', value: methodLabel },
        { label: 'Payment Status', value: statusText },
        { label: 'Previous Outstanding', value: formatMoney(prevBal, currency) },
        { label: isPending ? 'Pending Amount' : 'Amount Received', value: formatMoney(entry.amount, currency), bold: true },
        { label: 'Remaining Outstanding', value: formatMoney(entry.balance_after, currency), bold: true },
        ...(entry.reference_no ? [{ label: 'Transaction Reference / UTR', value: entry.reference_no }] : []),
        ...(entry.verified_by_name ? [{ label: 'Confirmed By', value: entry.verified_by_name }] : []),
      ],
      footer: `KarobarX Udhaar Receipt | ${params.customerName}`,
    });
    return createWebBinaryBlobUrl(bytes, 'application/pdf');
  }

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <style>
        body { font-family: -apple-system, sans-serif; color: #0F172A; font-size: 12px; padding: 20px; }
        .card { border: 1px solid #CBD5E1; border-radius: 10px; padding: 18px; }
        h1 { color: #1E40AF; margin: 0 0 4px; font-size: 18px; }
        .sub { color: #475569; margin-bottom: 14px; }
        .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 700; background: ${isPending ? '#FEF3C7' : '#DCFCE7'}; color: ${isPending ? '#B45309' : '#15803D'}; margin-bottom: 14px; }
        table { width: 100%; border-collapse: collapse; }
        td { padding: 8px 4px; border-bottom: 1px solid #E2E8F0; }
        .val { text-align: right; font-weight: 600; }
        .bold td { font-weight: 800; font-size: 13px; }
        .footer { margin-top: 16px; text-align: center; color: #64748B; font-size: 11px; }
      </style>
    </head>
    <body>
      <div class="card">
        <h1>${escapeHtml(params.business.name)}</h1>
        <div class="sub">Udhaar Jama Payment Receipt ${params.business.phone ? `• ${escapeHtml(params.business.phone)}` : ''}</div>
        <div class="badge">${escapeHtml(statusText)}</div>
        <table>
          <tr><td>Customer</td><td class="val">${escapeHtml(params.customerName)}</td></tr>
          <tr><td>Payment Date</td><td class="val">${escapeHtml(formatDateTime(entry.entry_date))}</td></tr>
          <tr><td>Payment Method</td><td class="val">${escapeHtml(methodLabel)}</td></tr>
          <tr><td>Previous Outstanding</td><td class="val">${formatMoney(prevBal, currency)}</td></tr>
          <tr class="bold"><td>${isPending ? 'Pending Amount' : 'Amount Received'}</td><td class="val">${formatMoney(entry.amount, currency)}</td></tr>
          <tr class="bold"><td>Remaining Balance</td><td class="val">${formatMoney(entry.balance_after, currency)}</td></tr>
          ${entry.reference_no ? `<tr><td>Transaction Reference / UTR</td><td class="val">${escapeHtml(entry.reference_no)}</td></tr>` : ''}
          ${entry.verified_by_name ? `<tr><td>Confirmed By</td><td class="val">${escapeHtml(entry.verified_by_name)}</td></tr>` : ''}
          ${entry.notes ? `<tr><td>Notes</td><td class="val">${escapeHtml(entry.notes)}</td></tr>` : ''}
        </table>
        <div class="footer">Thank you for your payment!</div>
      </div>
    </body>
    </html>
  `;

  const result = await Print.printToFileAsync({ html });
  if (!result?.uri) {
    throw new Error('Could not generate payment receipt PDF.');
  }
  return prepareNamedCacheFile(
    result.uri,
    `${params.business.name}_Udhaar_Receipt_${params.customerName}`,
    'pdf',
  );
}

export async function generateAndShareUdhaarReceiptPdf(
  params: UdhaarReceiptPdfParams,
): Promise<ShareOutcome> {
  const namedUri = await createUdhaarReceiptPdfFile(params);
  return shareDocumentFile({
    sourceUri: namedUri,
    filenamePrefix: `${params.business.name}_Udhaar_Receipt_${params.customerName}`,
    extension: 'pdf',
    mimeType: 'application/pdf',
    uti: 'com.adobe.pdf',
    dialogTitle: `Share Payment Receipt - ${params.customerName}`,
    textMessage: buildUdhaarReceiptShareMessage(params),
    subject: `Udhaar Payment Receipt - ${params.business.name}`,
  });
}

export async function shareUdhaarReceiptViaWhatsApp(
  params: UdhaarReceiptPdfParams,
): Promise<ShareOutcome> {
  const namedUri = await createUdhaarReceiptPdfFile(params);
  return shareFileViaWhatsApp({
    sourceUri: namedUri,
    filenamePrefix: `${params.business.name}_Udhaar_Receipt_${params.customerName}`,
    extension: 'pdf',
    mimeType: 'application/pdf',
    uti: 'com.adobe.pdf',
    dialogTitle: `Send Payment Receipt on WhatsApp - ${params.customerName}`,
    phone: params.customerPhone,
    textMessage: buildUdhaarReceiptShareMessage(params),
    subject: `Udhaar Payment Receipt - ${params.business.name}`,
  });
}

function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '""';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '0';
  }
  const raw = String(value);
  const safe = /^[=+\-@\t\r]/.test(raw.trimStart()) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function buildReportHtml(
  business: Business,
  report: BusinessReportData,
  generatedAt: Date = new Date(),
): string {
  const currency = business.currency || 'INR';
  const totalCollections = addMoney(
    addMoney(report.cashCollection, report.upiCollection),
    addMoney(report.cardCollection, report.bankCollection),
  );

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <style>
        @page { size: A4; margin: 14mm; }
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0F172A; font-size: 11px; margin: 0; padding: 4px; }
        .header { background: #1E40AF; color: #FFFFFF; padding: 14px 16px; border-radius: 8px; margin-bottom: 14px; }
        h1 { margin: 0 0 4px; font-size: 18px; }
        .meta { color: #DBEAFE; font-size: 11px; line-height: 1.4; }
        .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 14px; }
        .box { border: 1px solid #E2E8F0; border-radius: 6px; padding: 9px 10px; background: #F8FAFC; }
        .label { font-size: 10px; color: #64748B; }
        .val { font-size: 14px; font-weight: 700; margin-top: 2px; color: #0F172A; }
        h3 { font-size: 13px; color: #1E40AF; margin: 14px 0 6px; border-bottom: 1px solid #CBD5E1; padding-bottom: 4px; }
        .section { page-break-inside: avoid; margin-bottom: 10px; }
        table { width: 100%; border-collapse: collapse; margin-top: 4px; }
        th { background: #F1F5F9; padding: 6px 8px; text-align: left; border-bottom: 1px solid #CBD5E1; font-size: 10px; text-transform: uppercase; color: #334155; }
        td { padding: 6px 8px; border-bottom: 1px solid #E2E8F0; }
        tr { page-break-inside: avoid; }
        .num { text-align: right; }
        .bold { font-weight: 700; }
        .footer { margin-top: 18px; border-top: 1px dashed #CBD5E1; padding-top: 8px; font-size: 10px; color: #64748B; text-align: center; }
      </style>
    </head>
    <body>
      <div class="header">
        <h1>${escapeHtml(business.name)} — ${escapeHtml(report.period.toUpperCase())} Business Report</h1>
        <div class="meta">
          Period: ${escapeHtml(formatShortDate(report.startIso))} to ${escapeHtml(formatShortDate(report.endIso))}
          • Generated: ${escapeHtml(formatDateTime(generatedAt.toISOString()))}
          ${business.phone ? `<br/>Phone: ${escapeHtml(business.phone)}` : ''}
          ${business.gstin ? ` • GSTIN: ${escapeHtml(business.gstin)}` : ''}
        </div>
      </div>

      <div class="grid">
        <div class="box"><div class="label">Sales (${report.salesCount} bills)</div><div class="val">${formatMoney(report.salesTotal, currency)}</div></div>
        <div class="box"><div class="label">Gross Profit</div><div class="val">${formatMoney(report.grossProfit, currency)}</div></div>
        <div class="box"><div class="label">Net Profit</div><div class="val">${formatMoney(report.netProfit, currency)}</div></div>
        <div class="box"><div class="label">Purchases (${report.purchasesCount})</div><div class="val">${formatMoney(report.purchasesTotal, currency)}</div></div>
        <div class="box"><div class="label">Operating Expenses</div><div class="val">${formatMoney(report.expensesTotal, currency)}</div></div>
        <div class="box"><div class="label">Verified Collections</div><div class="val">${formatMoney(totalCollections, currency)}</div></div>
      </div>

      <div class="section">
        <h3>Profit & Loss Summary</h3>
        <table>
          <tbody>
            <tr><td>Sales Revenue (${report.salesCount} bills)</td><td class="num">${formatMoney(report.salesTotal, currency)}</td></tr>
            <tr><td>GST Collected</td><td class="num">${formatMoney(report.taxCollected, currency)}</td></tr>
            <tr><td>Discounts Given</td><td class="num">${formatMoney(report.discountsGiven, currency)}</td></tr>
            <tr><td>Cost of Goods Sold (COGS)</td><td class="num">${formatMoney(report.cogs, currency)}</td></tr>
            <tr class="bold"><td>Gross Profit</td><td class="num">${formatMoney(report.grossProfit, currency)}</td></tr>
            <tr><td>Operating Expenses</td><td class="num">${formatMoney(report.expensesTotal, currency)}</td></tr>
            <tr class="bold"><td>Net Profit</td><td class="num">${formatMoney(report.netProfit, currency)}</td></tr>
          </tbody>
        </table>
      </div>

      <div class="section">
        <h3>Purchases, Udhaar & Valuation</h3>
        <table>
          <tbody>
            <tr><td>Purchases (${report.purchasesCount} bills)</td><td class="num">${formatMoney(report.purchasesTotal, currency)}</td></tr>
            <tr><td>Customer Receivable (Udhaar)</td><td class="num">${formatMoney(report.customerReceivable, currency)}</td></tr>
            <tr><td>Supplier Payable</td><td class="num">${formatMoney(report.supplierPayable, currency)}</td></tr>
            <tr><td>Inventory Valuation (Cost)</td><td class="num">${formatMoney(report.inventoryCostValue, currency)}</td></tr>
            <tr><td>Inventory Valuation (Retail)</td><td class="num">${formatMoney(report.inventoryRetailValue, currency)}</td></tr>
          </tbody>
        </table>
      </div>

      <div class="section">
        <h3>Payment Collections & Credit Flow</h3>
        <table>
          <tbody>
            <tr><td>Cash Collection</td><td class="num">${formatMoney(report.cashCollection, currency)}</td></tr>
            <tr><td>UPI Collection (Verified)</td><td class="num">${formatMoney(report.upiCollection, currency)}</td></tr>
            <tr><td>Card Collection</td><td class="num">${formatMoney(report.cardCollection, currency)}</td></tr>
            <tr><td>Bank Transfer Collection</td><td class="num">${formatMoney(report.bankCollection, currency)}</td></tr>
            <tr class="bold"><td>Total Verified Collections</td><td class="num">${formatMoney(totalCollections, currency)}</td></tr>
            <tr><td>Credit Sales (Billed on Udhaar)</td><td class="num">${formatMoney(report.creditSales, currency)}</td></tr>
            <tr><td>Credit Collected (Udhaar Jama)</td><td class="num">${formatMoney(report.creditCollected, currency)}</td></tr>
          </tbody>
        </table>
      </div>

      ${report.staffSales.length > 0 ? `
      <div class="section">
        <h3>Staff-Wise Sales</h3>
        <table>
          <thead><tr><th>Staff / Operator</th><th class="num">Bills</th><th class="num">Sales Total</th></tr></thead>
          <tbody>
            ${report.staffSales.map((s) => `<tr><td>${escapeHtml(s.staffName)}</td><td class="num">${s.billCount}</td><td class="num">${formatMoney(s.salesTotal, currency)}</td></tr>`).join('')}
          </tbody>
        </table>
      </div>` : ''}

      <div class="section">
        <h3>Best-Selling Products</h3>
        <table>
          <thead><tr><th>Product</th><th class="num">Qty Sold</th><th class="num">Revenue</th><th class="num">Profit</th></tr></thead>
          <tbody>
            ${report.bestSellingProducts
              .map(
                (p) =>
                  `<tr><td>${escapeHtml(p.name)}</td><td class="num">${p.qtySold} ${escapeHtml(p.unit)}</td><td class="num">${formatMoney(p.revenue, currency)}</td><td class="num">${formatMoney(p.profit, currency)}</td></tr>`,
              )
              .join('') || '<tr><td colspan="4">No sales in this period</td></tr>'}
          </tbody>
        </table>
      </div>

      <div class="section">
        <h3>Slow-Moving Stock</h3>
        <table>
          <thead><tr><th>Product</th><th class="num">In Stock</th><th class="num">Qty Sold</th><th class="num">Stock Value</th></tr></thead>
          <tbody>
            ${report.slowMovingProducts
              .map(
                (p) =>
                  `<tr><td>${escapeHtml(p.name)}</td><td class="num">${p.currentStock} ${escapeHtml(p.unit)}</td><td class="num">${p.qtySold}</td><td class="num">${formatMoney(p.stockValue, currency)}</td></tr>`,
              )
              .join('') || '<tr><td colspan="4">No slow-moving stock in inventory</td></tr>'}
          </tbody>
        </table>
      </div>

      <div class="section">
        <h3>Top Customers</h3>
        <table>
          <thead><tr><th>Customer</th><th>Phone</th><th class="num">Sales Total</th><th class="num">Due Balance</th></tr></thead>
          <tbody>
            ${report.topCustomers
              .map(
                (c) =>
                  `<tr><td>${escapeHtml(c.name)}</td><td>${escapeHtml(c.phone || '-')}</td><td class="num">${formatMoney(c.salesTotal, currency)}</td><td class="num">${formatMoney(c.dueBalance, currency)}</td></tr>`,
              )
              .join('') || '<tr><td colspan="4">No customer records</td></tr>'}
          </tbody>
        </table>
      </div>

      <div class="section">
        <h3>Top Suppliers</h3>
        <table>
          <thead><tr><th>Supplier</th><th>Phone</th><th class="num">Purchases Total</th><th class="num">Payable Balance</th></tr></thead>
          <tbody>
            ${report.topSuppliers
              .map(
                (s) =>
                  `<tr><td>${escapeHtml(s.name)}</td><td>${escapeHtml(s.phone || '-')}</td><td class="num">${formatMoney(s.purchasesTotal, currency)}</td><td class="num">${formatMoney(s.payableBalance, currency)}</td></tr>`,
              )
              .join('') || '<tr><td colspan="4">No supplier records</td></tr>'}
          </tbody>
        </table>
      </div>

      <div class="section">
        <h3>Expense Breakdown</h3>
        <table>
          <thead><tr><th>Category</th><th class="num">Amount</th></tr></thead>
          <tbody>
            ${report.expenseBreakdown
              .map(
                (e) =>
                  `<tr><td>${escapeHtml(e.category)}</td><td class="num">${formatMoney(e.amount, currency)}</td></tr>`,
              )
              .join('') || '<tr><td colspan="2">No expenses in this period</td></tr>'}
          </tbody>
        </table>
      </div>

      <div class="footer">
        KarobarX Business Report • Generated on ${escapeHtml(formatDateTime(generatedAt.toISOString()))}
      </div>
    </body>
    </html>
  `;
}

export async function exportReportPdf(business: Business, report: BusinessReportData): Promise<ShareOutcome> {
  let sourceUri: string;
  if (Platform.OS === 'web') {
    const bytes = generateReportPdfBytes(business, report);
    sourceUri = createWebBinaryBlobUrl(bytes, 'application/pdf');
  } else {
    const html = buildReportHtml(business, report);
    const result = await Print.printToFileAsync({ html });
    if (!result?.uri) {
      throw new Error('Could not generate report PDF.');
    }
    sourceUri = await prepareNamedCacheFile(
      result.uri,
      `${business.name}_Report_${report.period}`,
      'pdf',
    );
  }

  return shareDocumentFile({
    sourceUri,
    filenamePrefix: `${business.name}_Report_${report.period}`,
    extension: 'pdf',
    mimeType: 'application/pdf',
    uti: 'com.adobe.pdf',
    dialogTitle: `Share ${report.period.toUpperCase()} Report`,
    textMessage: `${business.name} — ${report.period.toUpperCase()} Business Report (${formatShortDate(report.startIso)} to ${formatShortDate(report.endIso)})`,
    subject: `${business.name} ${report.period} Report`,
  });
}

export function buildReportCsvContent(
  business: Business,
  report: BusinessReportData,
  generatedAt: Date = new Date(),
): string {
  const currency = business.currency || 'INR';
  const totalCollected = addMoney(
    addMoney(report.cashCollection, report.upiCollection),
    addMoney(report.cardCollection, report.bankCollection),
  );

  const lines: string[] = [
    [csvCell('KarobarX Business Report'), csvCell(business.name)].join(','),
    [csvCell('Period Filter'), csvCell(report.period.toUpperCase())].join(','),
    [csvCell('Start Date'), csvCell(formatShortDate(report.startIso))].join(','),
    [csvCell('End Date'), csvCell(formatShortDate(report.endIso))].join(','),
    [csvCell('Currency'), csvCell(currency)].join(','),
    [csvCell('Generated At'), csvCell(formatDateTime(generatedAt.toISOString()))].join(','),
    '',
    'PROFIT & LOSS SUMMARY',
    'Metric,Value',
    `Sales Count (Completed Bills),${csvCell(report.salesCount)}`,
    `Sales Revenue,${csvCell(report.salesTotal)}`,
    `GST Collected,${csvCell(report.taxCollected)}`,
    `Discounts Given,${csvCell(report.discountsGiven)}`,
    `Cost of Goods Sold (COGS),${csvCell(report.cogs)}`,
    `Gross Profit,${csvCell(report.grossProfit)}`,
    `Operating Expenses,${csvCell(report.expensesTotal)}`,
    `Net Profit,${csvCell(report.netProfit)}`,
    '',
    'PURCHASES UDHAAR & VALUATION',
    'Metric,Value',
    `Purchases Count,${csvCell(report.purchasesCount)}`,
    `Purchases Total,${csvCell(report.purchasesTotal)}`,
    `Customer Receivable (Udhaar),${csvCell(report.customerReceivable)}`,
    `Supplier Payable,${csvCell(report.supplierPayable)}`,
    `Inventory Valuation (Cost),${csvCell(report.inventoryCostValue)}`,
    `Inventory Valuation (Retail),${csvCell(report.inventoryRetailValue)}`,
    '',
    'PAYMENT COLLECTIONS & CREDIT FLOW',
    'Metric,Value',
    `Cash Collection,${csvCell(report.cashCollection)}`,
    `UPI Collection (Verified),${csvCell(report.upiCollection)}`,
    `Card Collection,${csvCell(report.cardCollection)}`,
    `Bank Transfer Collection,${csvCell(report.bankCollection)}`,
    `Total Verified Collections,${csvCell(totalCollected)}`,
    `Credit Sales (Billed on Udhaar),${csvCell(report.creditSales)}`,
    `Credit Collected (Udhaar Jama),${csvCell(report.creditCollected)}`,
    '',
    'STAFF-WISE SALES',
    'Staff Name,Bill Count,Sales Total',
    ...(report.staffSales.length > 0
      ? report.staffSales.map((s) =>
          [csvCell(s.staffName), csvCell(s.billCount), csvCell(s.salesTotal)].join(','),
        )
      : ['No staff sales recorded,0,0']),
    '',
    'BEST-SELLING PRODUCTS',
    'Product,Unit,Qty Sold,Revenue,Profit',
    ...(report.bestSellingProducts.length > 0
      ? report.bestSellingProducts.map((p) =>
          [
            csvCell(p.name),
            csvCell(p.unit),
            csvCell(p.qtySold),
            csvCell(p.revenue),
            csvCell(p.profit),
          ].join(','),
        )
      : ['No product sales in this period,,0,0,0']),
    '',
    'SLOW-MOVING STOCK',
    'Product,Unit,Current Stock,Qty Sold,Stock Value',
    ...(report.slowMovingProducts.length > 0
      ? report.slowMovingProducts.map((p) =>
          [
            csvCell(p.name),
            csvCell(p.unit),
            csvCell(p.currentStock),
            csvCell(p.qtySold),
            csvCell(p.stockValue),
          ].join(','),
        )
      : ['No slow-moving stock in inventory,,0,0,0']),
    '',
    'TOP CUSTOMERS',
    'Customer,Phone,Sales Total,Due Balance',
    ...(report.topCustomers.length > 0
      ? report.topCustomers.map((c) =>
          [
            csvCell(c.name),
            csvCell(c.phone || ''),
            csvCell(c.salesTotal),
            csvCell(c.dueBalance),
          ].join(','),
        )
      : ['No customer records,,0,0']),
    '',
    'TOP SUPPLIERS',
    'Supplier,Phone,Purchases Total,Payable Balance',
    ...(report.topSuppliers.length > 0
      ? report.topSuppliers.map((s) =>
          [
            csvCell(s.name),
            csvCell(s.phone || ''),
            csvCell(s.purchasesTotal),
            csvCell(s.payableBalance),
          ].join(','),
        )
      : ['No supplier records,,0,0']),
    '',
    'EXPENSE BREAKDOWN',
    'Category,Amount',
    ...(report.expenseBreakdown.length > 0
      ? report.expenseBreakdown.map((e) => [csvCell(e.category), csvCell(e.amount)].join(','))
      : ['No expenses in this period,0']),
  ];

  // UTF-8 BOM ensures Excel opens currency symbols & Unicode cleanly without garbled text
  return `\uFEFF${lines.join('\r\n')}`;
}

export async function exportReportCsv(
  business: Business,
  report: BusinessReportData,
): Promise<ShareOutcome> {
  const csvContent = buildReportCsvContent(business, report);
  const fileUri = await writeCacheTextFile(
    csvContent,
    `${business.name}_Report_${report.period}`,
    'csv',
    'text/csv;charset=utf-8;',
  );
  return shareDocumentFile({
    sourceUri: fileUri,
    filenamePrefix: `${business.name}_Report_${report.period}`,
    extension: 'csv',
    mimeType: 'text/csv',
    uti: 'public.comma-separated-values-text',
    dialogTitle: `Export ${report.period.toUpperCase()} Excel/CSV Report`,
    textMessage: `${business.name} — ${report.period.toUpperCase()} Business Report (${formatShortDate(report.startIso)} to ${formatShortDate(report.endIso)})`,
    subject: `${business.name} ${report.period} Report CSV`,
  });
}
