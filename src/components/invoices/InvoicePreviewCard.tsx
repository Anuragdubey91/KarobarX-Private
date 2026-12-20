import React from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import type { SaleDetails } from '@/database/repositories/salesRepo';
import { formatMoney, splitGst } from '@/features/finance/money';
import type {
  Business,
  BusinessSettings,
  InvoicePaperSize,
  InvoiceTemplate,
} from '@/types/database';
import { formatDateTime } from '@/utils/date';

interface InvoicePreviewCardProps {
  business: Business;
  details: SaleDetails;
  settings?: BusinessSettings | null;
  templateOverride?: InvoiceTemplate;
  colorOverride?: string;
  paperOverride?: InvoicePaperSize;
}

/**
 * Native React Native invoice sheet used both for live visual preview
 * and for `react-native-view-shot` image capture / WhatsApp image sharing.
 */
export function InvoicePreviewCard({
  business,
  details,
  settings,
  templateOverride,
  colorOverride,
  paperOverride,
}: InvoicePreviewCardProps) {
  const { sale, items, payments } = details;
  const currency = business.currency || 'INR';
  const gstSplit = splitGst(sale.tax_amount);
  const template: InvoiceTemplate = templateOverride ?? settings?.invoice_template ?? 'classic';
  const accent = colorOverride ?? settings?.invoice_color ?? '#1E40AF';
  const paper: InvoicePaperSize = paperOverride ?? settings?.invoice_paper_size ?? 'a4';
  const footer = settings?.invoice_footer ?? 'Thank you for your business!';
  const isBold = template === 'bold';
  const isMinimal = template === 'minimal';
  const isModern = template === 'modern';
  const isReceipt = paper === 'receipt';

  return (
    <View
      collapsable={false}
      style={[
        styles.sheet,
        isReceipt ? styles.receiptSheet : undefined,
        {
          borderColor: isMinimal ? '#E2E8F0' : accent,
          borderTopWidth: isModern ? 6 : 1,
        },
      ]}
    >
      {/* Header */}
      <View
        style={[
          styles.header,
          isBold ? { backgroundColor: accent, padding: 12, margin: -16, marginBottom: 12 } : undefined,
          !isBold ? { borderBottomWidth: isMinimal ? 1 : 2, borderBottomColor: isMinimal ? '#CBD5E1' : accent } : undefined,
        ]}
      >
        <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          {business.logo_url ? (
            <Image source={{ uri: business.logo_url }} style={styles.logo} resizeMode="contain" />
          ) : null}
          <View style={{ flex: 1 }}>
            <Text
              style={{
                fontSize: isReceipt ? 15 : 18,
                fontWeight: '800',
                color: isBold ? '#FFFFFF' : isMinimal ? '#0F172A' : accent,
              }}
            >
              {business.name}
            </Text>
            {business.address ? (
              <Text style={[styles.meta, isBold ? { color: '#E2E8F0' } : undefined]}>
                {business.address}
              </Text>
            ) : null}
            <Text style={[styles.meta, isBold ? { color: '#E2E8F0' } : undefined]}>
              Ph: {business.phone}
              {business.gstin ? ` • GSTIN: ${business.gstin}` : ''}
            </Text>
          </View>
        </View>

        <View style={{ alignItems: 'flex-end' }}>
          <View
            style={
              isModern
                ? { backgroundColor: accent, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 }
                : undefined
            }
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: '800',
                color: isBold || isModern ? '#FFFFFF' : '#0F172A',
              }}
            >
              {sale.is_gst_invoice ? 'TAX INVOICE' : 'BILL OF SUPPLY'}
            </Text>
          </View>
          <Text style={[styles.meta, isBold ? { color: '#FFFFFF', fontWeight: '700' } : { fontWeight: '700', color: '#0F172A' }]}>
            {sale.invoice_number}
          </Text>
          <Text style={[styles.meta, isBold ? { color: '#E2E8F0' } : undefined]}>
            {formatDateTime(sale.sale_date)}
          </Text>
        </View>
      </View>

      {/* Customer */}
      <View
        style={[
          styles.billTo,
          isMinimal ? { backgroundColor: 'transparent', borderWidth: 0, paddingHorizontal: 0 } : undefined,
        ]}
      >
        <Text style={{ fontSize: 11, color: '#64748B', fontWeight: '600' }}>BILL TO</Text>
        <Text style={{ fontSize: 13, fontWeight: '700', color: '#0F172A' }}>
          {sale.customer_name || 'Walk-in Customer'}
        </Text>
      </View>

      {/* Table Header */}
      <View
        style={[
          styles.tHead,
          { backgroundColor: isMinimal ? '#FFFFFF' : '#F1F5F9', borderBottomColor: isMinimal ? '#0F172A' : '#CBD5E1' },
        ]}
      >
        <Text style={[styles.th, { flex: 2.2 }]}>Item</Text>
        <Text style={[styles.th, styles.right, { flex: 0.9 }]}>Qty</Text>
        <Text style={[styles.th, styles.right, { flex: 1 }]}>Rate</Text>
        <Text style={[styles.th, styles.right, { flex: 1.1 }]}>Amount</Text>
      </View>

      {items.map((item) => (
        <View key={item.id} style={styles.tRow}>
          <View style={{ flex: 2.2 }}>
            <Text style={{ fontSize: 12, fontWeight: '600', color: '#0F172A' }}>{item.product_name}</Text>
            {sale.is_gst_invoice ? (
              <Text style={{ fontSize: 10, color: '#64748B' }}>GST {item.tax_rate}%</Text>
            ) : null}
          </View>
          <Text style={[styles.td, styles.right, { flex: 0.9 }]}>
            {item.quantity} {item.unit}
          </Text>
          <Text style={[styles.td, styles.right, { flex: 1 }]}>
            {formatMoney(item.unit_price, currency)}
          </Text>
          <Text style={[styles.td, styles.right, { flex: 1.1, fontWeight: '700', color: '#0F172A' }]}>
            {formatMoney(item.line_total, currency)}
          </Text>
        </View>
      ))}

      {/* Totals */}
      <View style={styles.totalsBox}>
        <Row label="Subtotal" val={formatMoney(sale.subtotal, currency)} />
        {sale.discount_amount > 0 ? (
          <Row label="Discount" val={`-${formatMoney(sale.discount_amount, currency)}`} />
        ) : null}
        {sale.is_gst_invoice && sale.tax_amount > 0 ? (
          <>
            <Row label="CGST" val={formatMoney(gstSplit.cgst, currency)} />
            <Row label="SGST" val={formatMoney(gstSplit.sgst, currency)} />
          </>
        ) : null}
        <View style={[styles.grandRow, { borderTopColor: accent }]}>
          <Text style={{ fontSize: 14, fontWeight: '800', color: isMinimal ? '#0F172A' : accent }}>
            Grand Total
          </Text>
          <Text style={{ fontSize: 15, fontWeight: '800', color: isMinimal ? '#0F172A' : accent }}>
            {formatMoney(sale.total_amount, currency)}
          </Text>
        </View>
        <Row label="Paid" val={formatMoney(sale.paid_amount, currency)} />
        <Row label="Balance Due" val={formatMoney(sale.due_amount, currency)} bold />
      </View>

      {payments.length > 0 ? (
        <View style={styles.payStrip}>
          <Text style={{ fontSize: 10, fontWeight: '700', color: '#475569', marginBottom: 2 }}>
            PAYMENTS RECEIVED
          </Text>
          {payments.map((p) => (
            <Text key={p.id} style={{ fontSize: 11, color: '#334155' }}>
              • {p.payment_method.toUpperCase()}: {formatMoney(p.amount, currency)}
              {p.reference_no ? ` (${p.reference_no})` : ''}
            </Text>
          ))}
        </View>
      ) : null}

      <View style={styles.footer}>
        <Text style={{ fontSize: 11, color: '#64748B', textAlign: 'center' }}>
          {footer} • Powered by KarobarX ({template.toUpperCase()} / {paper.toUpperCase()})
        </Text>
      </View>
    </View>
  );
}

function Row({ label, val, bold }: { label: string; val: string; bold?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 2 }}>
      <Text style={{ fontSize: 11, color: '#475569', fontWeight: bold ? '700' : '500' }}>{label}</Text>
      <Text style={{ fontSize: 11, color: '#0F172A', fontWeight: bold ? '700' : '600' }}>{val}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderRadius: 10,
    padding: 16,
  },
  receiptSheet: {
    maxWidth: 320,
    alignSelf: 'center',
    width: '100%',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingBottom: 10,
    marginBottom: 10,
    gap: 8,
  },
  logo: {
    width: 40,
    height: 40,
    borderRadius: 6,
  },
  meta: {
    fontSize: 10,
    color: '#475569',
    lineHeight: 14,
  },
  billTo: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 6,
    padding: 8,
    marginBottom: 10,
  },
  tHead: {
    flexDirection: 'row',
    paddingVertical: 6,
    paddingHorizontal: 6,
    borderBottomWidth: 1,
  },
  th: {
    fontSize: 10,
    fontWeight: '700',
    color: '#334155',
    textTransform: 'uppercase',
  },
  tRow: {
    flexDirection: 'row',
    paddingVertical: 7,
    paddingHorizontal: 6,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
    alignItems: 'center',
  },
  td: {
    fontSize: 11,
    color: '#334155',
  },
  right: {
    textAlign: 'right',
  },
  totalsBox: {
    marginTop: 10,
    marginLeft: 'auto',
    width: '68%',
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 6,
    padding: 8,
  },
  grandRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    borderTopWidth: 1,
    paddingTop: 5,
    marginTop: 4,
    marginBottom: 3,
  },
  payStrip: {
    marginTop: 10,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: '#E2E8F0',
  },
  footer: {
    marginTop: 14,
    paddingTop: 8,
    borderTopWidth: 1,
    borderStyle: 'dashed',
    borderTopColor: '#CBD5E1',
  },
});
