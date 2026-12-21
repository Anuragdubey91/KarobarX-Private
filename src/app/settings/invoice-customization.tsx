import { useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { Check, Printer } from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { InvoicePreviewCard } from '@/components/invoices/InvoicePreviewCard';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import type { SaleDetails } from '@/database/repositories/salesRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import { printThermalReceipt } from '@/services/printerService';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { InvoicePaperSize, InvoiceTemplate } from '@/types/database';

const TEMPLATES: { key: InvoiceTemplate; label: string }[] = [
  { key: 'classic', label: 'Classic' },
  { key: 'modern', label: 'Modern' },
  { key: 'bold', label: 'Bold' },
  { key: 'minimal', label: 'Minimal' },
];

const PAPER_SIZES: { key: InvoicePaperSize; label: string }[] = [
  { key: 'a4', label: 'A4 Full' },
  { key: 'a5', label: 'A5 Half' },
  { key: 'receipt', label: 'Thermal Roll' },
];

const ACCENT_COLORS = ['#1E40AF', '#0F766E', '#B45309', '#7C3AED', '#BE123C', '#0F172A'];

export default function InvoiceCustomizationScreen() {
  const { colors } = useAppTheme();
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);
  const settings = useAuthStore((s) => s.businessSettings);
  const setBusinessContext = useAuthStore((s) => s.setBusinessContext);
  const showToast = useToastStore((s) => s.show);

  const [template, setTemplate] = useState<InvoiceTemplate>(settings?.invoice_template ?? 'classic');
  const [accentColor, setAccentColor] = useState<string>(settings?.invoice_color ?? '#1E40AF');
  const [paperSize, setPaperSize] = useState<InvoicePaperSize>(settings?.invoice_paper_size ?? 'a4');
  const [printerName, setPrinterName] = useState(settings?.thermal_printer_name ?? '');
  const [printerWidth, setPrinterWidth] = useState<58 | 80>(
    settings?.thermal_printer_width === 80 ? 80 : 58,
  );
  const [footer, setFooter] = useState(settings?.invoice_footer ?? 'Thank you for your business!');
  const [saving, setSaving] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'settings',
    title: 'Invoice Customization',
  });

  const previewDetails = useMemo<SaleDetails>(() => {
    const now = new Date().toISOString();
    return {
      sale: {
        id: 'preview',
        business_id: business?.id ?? 'preview',
        invoice_number: `${settings?.invoice_prefix ?? 'KX'}-SAMPLE`,
        customer_id: null,
        customer_name: 'Walk-in Customer',
        subtotal: 500,
        discount_amount: 0,
        tax_amount: 90,
        total_amount: 590,
        paid_amount: 590,
        due_amount: 0,
        payment_status: 'paid',
        payment_method: 'upi',
        is_gst_invoice: true,
        sale_date: now,
        status: 'completed',
        notes: null,
        cash_received: 590,
        change_returned: 0,
        staff_id: null,
        staff_name: null,
        quotation_id: null,
        delivery_order_id: null,
        idempotency_key: 'preview',
        created_at: now,
        updated_at: now,
        sync_status: 'synced',
      },
      items: [
        {
          id: 'item-1',
          business_id: business?.id ?? 'preview',
          sale_id: 'preview',
          product_id: 'prod-1',
          product_name: 'Sample Product (Preview)',
          unit: 'pcs',
          quantity: 2,
          unit_price: 250,
          purchase_cost: 180,
          discount_amount: 0,
          tax_rate: 18,
          tax_amount: 90,
          line_total: 590,
          created_at: now,
          updated_at: now,
          sync_status: 'synced',
        },
      ],
      payments: [
        {
          id: 'pay-1',
          business_id: business?.id ?? 'preview',
          sale_id: 'preview',
          customer_id: null,
          amount: 590,
          payment_method: 'upi',
          reference_no: 'UTR482910',
          payment_date: now,
          notes: null,
          verification_status: 'verified',
          verified_at: now,
          upi_vpa: business?.upi_id ?? null,
          idempotency_key: 'preview',
          created_at: now,
          updated_at: now,
          sync_status: 'synced',
        },
      ],
      auditLogs: [],
    };
  }, [business, settings?.invoice_prefix]);

  if (routeGuard.blocked) return routeGuard.fallback;

  const handleSave = async () => {
    if (!user || !business || !settings) return;
    setSaving(true);
    try {
      const updated = await saveBusinessAndSettings({
        id: business.id,
        owner_id: user.id,
        name: business.name,
        owner_name: business.owner_name,
        category: business.category,
        phone: business.phone,
        email: business.email ?? undefined,
        address: business.address ?? undefined,
        gstin: business.gstin ?? undefined,
        currency: business.currency,
        financial_year: business.financial_year,
        logo_url: business.logo_url ?? null,
        upi_id: business.upi_id ?? null,
        invoice_prefix: settings.invoice_prefix,
        gst_enabled: settings.gst_enabled,
        default_gst_rate: settings.default_gst_rate,
        allow_negative_stock: settings.allow_negative_stock,
        invoice_footer: footer,
        invoice_template: template,
        invoice_color: accentColor,
        invoice_paper_size: paperSize,
        thermal_printer_name: printerName.trim() || null,
        thermal_printer_width: printerWidth,
      });
      setBusinessContext(updated.business, updated.settings);
      queryClient.invalidateQueries();
      syncNow(updated.business.id).catch(() => undefined);
      showToast('success', 'Invoice design & printer saved');
      router.back();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleTestThermal = async () => {
    if (!business) return;
    try {
      const res = await printThermalReceipt(business, previewDetails, {
        ...(settings as NonNullable<typeof settings>),
        invoice_template: template,
        invoice_color: accentColor,
        invoice_paper_size: paperSize,
        invoice_footer: footer,
        thermal_printer_name: printerName || null,
        thermal_printer_width: printerWidth,
      });
      showToast('success', `Test receipt sent (${res.printerName || res.mode})`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Thermal test print failed');
    }
  };

  return (
    <Screen title="Invoice & Printer" showBack>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll}>
        <Card style={{ marginBottom: 12 }}>
          <Text style={[styles.label, { color: colors.textSecondary }]}>Template Style</Text>
          <View style={[styles.row, { marginBottom: 14 }]}>
            {TEMPLATES.map((t) => {
              const active = template === t.key;
              return (
                <Pressable
                  key={t.key}
                  onPress={() => setTemplate(t.key)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: active ? colors.primary : colors.textSecondary }}>
                    {t.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Text style={[styles.label, { color: colors.textSecondary }]}>Accent Color</Text>
          <View style={[styles.row, { marginBottom: 14 }]}>
            {ACCENT_COLORS.map((hex) => (
              <Pressable
                key={hex}
                onPress={() => setAccentColor(hex)}
                style={[
                  styles.swatch,
                  { backgroundColor: hex, borderWidth: accentColor === hex ? 3 : 0, borderColor: '#FFFFFF' },
                ]}
              >
                {accentColor === hex ? <Check size={14} color="#FFFFFF" /> : null}
              </Pressable>
            ))}
          </View>

          <Text style={[styles.label, { color: colors.textSecondary }]}>Paper Format</Text>
          <View style={[styles.row, { marginBottom: 12 }]}>
            {PAPER_SIZES.map((p) => {
              const active = paperSize === p.key;
              return (
                <Pressable
                  key={p.key}
                  onPress={() => setPaperSize(p.key)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: active ? colors.primary : colors.textSecondary }}>
                    {p.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Input label="Invoice Footer Message" value={footer} onChangeText={setFooter} />
        </Card>

        <Card style={{ marginBottom: 12 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
            Bluetooth Thermal Printer (ESC/POS)
          </Text>
          <Input
            label="Printer Label / Device Name (Optional)"
            placeholder="e.g. RPP02N / Epson TM-T82"
            value={printerName}
            onChangeText={setPrinterName}
          />
          <Text style={[styles.label, { color: colors.textSecondary }]}>Roll Width</Text>
          <View style={[styles.row, { marginBottom: 12 }]}>
            {([58, 80] as const).map((w) => (
              <Pressable
                key={w}
                onPress={() => setPrinterWidth(w)}
                style={[
                  styles.chip,
                  {
                    backgroundColor: printerWidth === w ? colors.primarySoft : colors.surfaceMuted,
                    borderColor: printerWidth === w ? colors.primary : colors.border,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '600',
                    color: printerWidth === w ? colors.primary : colors.textSecondary,
                  }}
                >
                  {w}mm ({w === 58 ? '32 cols' : '48 cols'})
                </Text>
              </Pressable>
            ))}
          </View>
          <Button
            title="Test Thermal Receipt Print"
            variant="outline"
            icon={<Printer size={15} color={colors.textPrimary} />}
            onPress={handleTestThermal}
          />
        </Card>

        <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>Live Invoice Preview</Text>
        {business ? (
          <View style={{ marginBottom: 16 }}>
            <InvoicePreviewCard
              business={business}
              details={previewDetails}
              settings={settings}
              templateOverride={template}
              colorOverride={accentColor}
              paperOverride={paperSize}
            />
          </View>
        ) : null}

        <Button title="Save Invoice Settings" onPress={handleSave} loading={saving} size="lg" fullWidth />
      </KeyboardAwareScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: Spacing.md, paddingBottom: 40 },
  label: { ...Typography.caption, marginBottom: 6 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: Radii.md, borderWidth: 1 },
  swatch: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
