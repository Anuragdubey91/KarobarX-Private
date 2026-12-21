import { Platform } from 'react-native';
import * as Print from 'expo-print';
import type { SaleDetails } from '@/database/repositories/salesRepo';
import { formatMoney, splitGst } from '@/features/finance/money';
import type { Business, BusinessSettings } from '@/types/database';
import { formatDateTime } from '@/utils/date';

export interface ThermalPrintResult {
  mode: 'web_bluetooth' | 'os_print';
  printerName?: string;
}

const ESC = 0x1b;
const GS = 0x1d;

function encodeAscii(text: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    // Replace non-ASCII currency symbols cleanly for generic ESC/POS thermal firmware
    if (text[i] === '₹') {
      bytes.push(82, 115, 46); // "Rs."
    } else if (code >= 32 && code <= 126) {
      bytes.push(code);
    } else if (code === 10) {
      bytes.push(10);
    } else {
      bytes.push(32);
    }
  }
  return bytes;
}

function padRightLeft(left: string, right: string, width: number): string {
  const maxLeft = Math.max(1, width - right.length - 1);
  const cleanLeft = left.length > maxLeft ? left.slice(0, maxLeft) : left;
  const spaces = Math.max(1, width - cleanLeft.length - right.length);
  return `${cleanLeft}${' '.repeat(spaces)}${right}`;
}

function formatAmountAscii(amount: number, currency: string): string {
  if (currency === 'INR') return `Rs.${amount.toFixed(2)}`;
  return formatMoney(amount, currency).replace('₹', 'Rs.');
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

/**
 * Builds an ESC/POS byte buffer compatible with 58mm (32 cols) and 80mm (48 cols) thermal printers.
 */
export function buildEscPosReceiptBytes(
  business: Business,
  details: SaleDetails,
  options?: { widthCols?: 32 | 48; footer?: string },
): Uint8Array {
  const cols = options?.widthCols ?? 32;
  const divider = '-'.repeat(cols);
  const { sale, items, payments } = details;
  const currency = business.currency || 'INR';
  const gstSplit = splitGst(sale.tax_amount);

  const bytes: number[] = [
    ESC, 0x40, // Initialize printer
    ESC, 0x61, 0x01, // Center align
    ESC, 0x45, 0x01, // Bold ON
    GS, 0x21, 0x11, // Double height & width
    ...encodeAscii(`${business.name}\n`),
    GS, 0x21, 0x00, // Normal size
    ESC, 0x45, 0x00, // Bold OFF
  ];

  if (business.address) {
    bytes.push(...encodeAscii(`${business.address}\n`));
  }
  bytes.push(...encodeAscii(`Ph: ${business.phone}\n`));
  if (business.gstin) {
    bytes.push(...encodeAscii(`GSTIN: ${business.gstin}\n`));
  }

  bytes.push(
    ESC, 0x61, 0x00, // Left align
    ...encodeAscii(`${divider}\n`),
    ESC, 0x45, 0x01,
    ...encodeAscii(`${sale.is_gst_invoice ? 'TAX INVOICE' : 'BILL OF SUPPLY'} #${sale.invoice_number}\n`),
    ESC, 0x45, 0x00,
    ...encodeAscii(`Date: ${formatDateTime(sale.sale_date)}\n`),
    ...encodeAscii(`Cust: ${sale.customer_name || 'Walk-in Customer'}\n`),
    ...encodeAscii(`${divider}\n`),
    ESC, 0x45, 0x01,
    ...encodeAscii(padRightLeft('Item x Qty', 'Amount', cols) + '\n'),
    ESC, 0x45, 0x00,
    ...encodeAscii(`${divider}\n`),
  );

  for (const item of items) {
    bytes.push(...encodeAscii(`${item.product_name}\n`));
    const qtyRate = ` ${item.quantity} ${item.unit} x ${item.unit_price.toFixed(2)}`;
    const amt = formatAmountAscii(item.line_total, currency);
    bytes.push(...encodeAscii(padRightLeft(qtyRate, amt, cols) + '\n'));
  }

  bytes.push(...encodeAscii(`${divider}\n`));
  bytes.push(...encodeAscii(padRightLeft('Subtotal', formatAmountAscii(sale.subtotal, currency), cols) + '\n'));
  if (sale.discount_amount > 0) {
    bytes.push(
      ...encodeAscii(
        padRightLeft('Discount', `-${formatAmountAscii(sale.discount_amount, currency)}`, cols) + '\n',
      ),
    );
  }
  if (sale.is_gst_invoice && sale.tax_amount > 0) {
    bytes.push(...encodeAscii(padRightLeft('CGST', formatAmountAscii(gstSplit.cgst, currency), cols) + '\n'));
    bytes.push(...encodeAscii(padRightLeft('SGST', formatAmountAscii(gstSplit.sgst, currency), cols) + '\n'));
  }
  bytes.push(
    ESC, 0x45, 0x01,
    ...encodeAscii(padRightLeft('GRAND TOTAL', formatAmountAscii(sale.total_amount, currency), cols) + '\n'),
    ESC, 0x45, 0x00,
    ...encodeAscii(padRightLeft('Paid', formatAmountAscii(sale.paid_amount, currency), cols) + '\n'),
    ...encodeAscii(padRightLeft('Balance Due', formatAmountAscii(sale.due_amount, currency), cols) + '\n'),
  );

  if (payments.length > 0) {
    bytes.push(...encodeAscii(`${divider}\n`));
    for (const leg of payments) {
      bytes.push(
        ...encodeAscii(
          padRightLeft(
            `${leg.payment_method.toUpperCase()}${leg.reference_no ? ` (${leg.reference_no})` : ''}`,
            formatAmountAscii(leg.amount, currency),
            cols,
          ) + '\n',
        ),
      );
    }
  }

  bytes.push(
    ...encodeAscii(`${divider}\n`),
    ESC, 0x61, 0x01,
    ...encodeAscii(`${options?.footer || 'Thank you for your business!'}\n`),
    ...encodeAscii('Powered by KarobarX\n\n\n'),
    GS, 0x56, 0x00, // Cut paper
  );

  return new Uint8Array(bytes);
}

interface WebBluetoothDeviceLike {
  name?: string;
  gatt?: {
    connect: () => Promise<{
      getPrimaryServices: () => Promise<
        {
          getCharacteristics: () => Promise<
            {
              properties: { write?: boolean; writeWithoutResponse?: boolean };
              writeValue: (value: BufferSource) => Promise<void>;
            }[]
          >;
        }[]
      >;
    }>;
  };
}

export function isWebBluetoothSupported(): boolean {
  if (Platform.OS !== 'web' || typeof navigator === 'undefined') return false;
  return 'bluetooth' in navigator;
}

/**
 * Attempts direct ESC/POS printing over Web Bluetooth GATT if running in a Bluetooth-capable browser,
 * otherwise prints a 58mm/80mm formatted receipt via OS Print dialog (Android/iOS Bluetooth print services).
 */
export async function printThermalReceipt(
  business: Business,
  details: SaleDetails,
  settings?: BusinessSettings | null,
): Promise<ThermalPrintResult> {
  const widthMm = settings?.thermal_printer_width === 80 ? 80 : 58;
  const cols: 32 | 48 = widthMm === 80 ? 48 : 32;
  const footer = settings?.invoice_footer ?? 'Thank you for your business!';

  if (isWebBluetoothSupported()) {
    try {
      const nav = navigator as unknown as {
        bluetooth: {
          requestDevice: (opts: {
            acceptAllDevices?: boolean;
            optionalServices?: string[];
          }) => Promise<WebBluetoothDeviceLike>;
        };
      };
      const device = await nav.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: [
          '000018f0-0000-1000-8000-00805f9b34fb',
          'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
          '49535343-fe7d-4ae5-8fa9-9fafd205e455',
        ],
      });
      const server = await device.gatt?.connect();
      if (server) {
        const services = await server.getPrimaryServices();
        for (const service of services) {
          const chars = await service.getCharacteristics();
          const writable = chars.find((c) => c.properties.write || c.properties.writeWithoutResponse);
          if (writable) {
            const payload = buildEscPosReceiptBytes(business, details, { widthCols: cols, footer });
            const chunkSize = 100;
            for (let i = 0; i < payload.length; i += chunkSize) {
              const chunk = payload.slice(i, i + chunkSize);
              await writable.writeValue(chunk);
            }
            return { mode: 'web_bluetooth', printerName: device.name || 'Bluetooth Printer' };
          }
        }
      }
    } catch {
      // User cancelled Web Bluetooth picker or device lacked GATT serial characteristic -> fall back to OS print
    }
  }

  // Fallback to 58mm/80mm thermal receipt HTML via OS print service (works offline on Android/iOS/Web)
  const { sale, items } = details;
  const currency = business.currency || 'INR';
  const rows = items
    .map(
      (i) =>
        `<div style="display:flex;justify-content:space-between;margin:3px 0;">
           <span>${escapeHtml(i.product_name)}<br/><small>${escapeHtml(String(i.quantity))} ${escapeHtml(i.unit)} x ${escapeHtml(formatMoney(i.unit_price, currency))}</small></span>
           <strong>${escapeHtml(formatMoney(i.line_total, currency))}</strong>
         </div>`,
    )
    .join('');

  const receiptHtml = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8" />
        <style>
          @page { size: ${widthMm}mm auto; margin: 2mm; }
          body { font-family: monospace; width: ${widthMm - 4}mm; font-size: 11px; margin: 0; color: #000; }
          .c { text-align: center; }
          .hr { border-top: 1px dashed #000; margin: 6px 0; }
          .row { display: flex; justify-content: space-between; margin: 2px 0; }
        </style>
      </head>
      <body>
        <div class="c">
          <div style="font-size:14px;font-weight:bold;">${escapeHtml(business.name)}</div>
          ${business.address ? `<div>${escapeHtml(business.address)}</div>` : ''}
          <div>Ph: ${escapeHtml(business.phone)}</div>
          ${business.gstin ? `<div>GSTIN: ${escapeHtml(business.gstin)}</div>` : ''}
        </div>
        <div class="hr"></div>
        <div><strong>${escapeHtml(sale.invoice_number)}</strong> • ${escapeHtml(formatDateTime(sale.sale_date))}</div>
        <div>Cust: ${escapeHtml(sale.customer_name || 'Walk-in')}</div>
        <div class="hr"></div>
        ${rows}
        <div class="hr"></div>
        <div class="row"><span>Subtotal</span><span>${escapeHtml(formatMoney(sale.subtotal, currency))}</span></div>
        ${sale.discount_amount > 0 ? `<div class="row"><span>Discount</span><span>-${escapeHtml(formatMoney(sale.discount_amount, currency))}</span></div>` : ''}
        ${sale.tax_amount > 0 ? `<div class="row"><span>Tax</span><span>${escapeHtml(formatMoney(sale.tax_amount, currency))}</span></div>` : ''}
        <div class="row" style="font-size:13px;font-weight:bold;"><span>TOTAL</span><span>${escapeHtml(formatMoney(sale.total_amount, currency))}</span></div>
        <div class="row"><span>Paid</span><span>${escapeHtml(formatMoney(sale.paid_amount, currency))}</span></div>
        <div class="row"><span>Due</span><span>${escapeHtml(formatMoney(sale.due_amount, currency))}</span></div>
        <div class="hr"></div>
        <div class="c">${escapeHtml(footer)}<br/>Powered by KarobarX</div>
      </body>
    </html>
  `;
  await Print.printAsync({ html: receiptHtml });
  return { mode: 'os_print', printerName: settings?.thermal_printer_name || `${widthMm}mm Thermal` };
}
