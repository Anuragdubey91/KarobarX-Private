import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { Minus, Plus, Trash2, User } from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { Modal, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { NumericDraftInput } from '@/components/ui/NumericDraftInput';
import { PaidModuleGate, useShopEntitlementGuard } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { SearchBar } from '@/components/ui/SearchBar';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { listCustomers } from '@/database/repositories/customerRepo';
import { listProducts } from '@/database/repositories/productRepo';
import { createQuotation } from '@/database/repositories/quotationRepo';
import { formatMoney } from '@/features/finance/money';
import { calculatePosTotals, type PosCartItemInput } from '@/features/pos/calculator';
import { quotationSchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { Customer, Product } from '@/types/database';
import { roundQuantity } from '@/utils/quantity';

export default function CreateQuotationScreen() {
  const { colors } = useAppTheme();
  const { isLocked, isSuspended, canUsePaidModules } = useShopEntitlementGuard();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const settings = useAuthStore((s) => s.businessSettings);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const [search, setSearch] = useState('');
  const [items, setItems] = useState<PosCartItemInput[]>([]);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [customerName, setCustomerName] = useState('');
  const [custModal, setCustModal] = useState(false);
  const [gstEnabled, setGstEnabled] = useState(settings?.gst_enabled ?? true);
  const [discountText, setDiscountText] = useState('0');
  const [validUntil, setValidUntil] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'quotations',
    title: 'Quotations',
  });

  const { data: products = [] } = useQuery({
    queryKey: ['products-quote', business?.id, search],
    queryFn: () => listProducts(business!.id, { search }),
    enabled: Boolean(business?.id && !routeGuard.blocked),
  });

  const { data: customers = [] } = useQuery({
    queryKey: ['customers-quote', business?.id],
    queryFn: () => listCustomers(business!.id),
    enabled: Boolean(business?.id && !routeGuard.blocked),
  });

  const totals = useMemo(
    () =>
      calculatePosTotals({
        items,
        gstEnabled,
        billDiscountType: 'flat',
        billDiscountValue: Number(discountText) || 0,
        paidAmount: 0,
      }),
    [items, gstEnabled, discountText],
  );

  const addItem = (prod: Product) => {
    setItems((prev) => {
      const idx = prev.findIndex((i) => i.productId === prod.id);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = { ...copy[idx], quantity: roundQuantity(copy[idx].quantity + 1) };
        return copy;
      }
      return [
        ...prev,
        {
          productId: prod.id,
          productName: prod.name,
          unit: prod.unit,
          quantity: 1,
          unitPrice: prod.selling_price,
          purchaseCost: prod.purchase_price,
          discountAmount: 0,
          taxRate: prod.gst_rate,
        },
      ];
    });
  };

  const updateQty = (productId: string, qty: number) => {
    setItems((prev) =>
      qty <= 0
        ? prev.filter((i) => i.productId !== productId)
        : prev.map((i) => (i.productId === productId ? { ...i, quantity: roundQuantity(qty) } : i)),
    );
  };

  const setDraftLineQty = (productId: string, qty: number) => {
    setItems((prev) =>
      prev.map((i) => (i.productId === productId ? { ...i, quantity: Math.max(0, roundQuantity(qty)) } : i)),
    );
  };

  const handleCreate = async () => {
    if (!business) return;
    if (items.length === 0) {
      showToast('error', 'Add at least one item to create a quotation');
      return;
    }
    const invalidItem = items.find((i) => i.quantity <= 0);
    if (invalidItem) {
      showToast('error', `Enter a valid quantity (> 0) for ${invalidItem.productName}`);
      return;
    }
    const parsed = quotationSchema.safeParse({
      customer_name: customer?.name || customerName,
      valid_until: validUntil || undefined,
      notes,
    });
    if (!parsed.success) {
      showToast('error', parsed.error.issues[0]?.message || 'Check quotation fields');
      return;
    }

    setSaving(true);
    try {
      const res = await createQuotation({
        businessId: business.id,
        customerId: customer?.id ?? null,
        customerName: customer?.name || customerName || 'Walk-in Customer',
        items,
        gstEnabled,
        billDiscountType: 'flat',
        billDiscountValue: Number(discountText) || 0,
        validUntil: validUntil.trim() || null,
        notes,
        staffId: activeStaff?.id ?? null,
        staffName: activeStaff?.name ?? business.owner_name,
      });
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', `Quotation ${res.quotation.quotation_number} created`);
      router.replace(`/quotations/${res.quotation.id}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to create quotation');
    } finally {
      setSaving(false);
    }
  };

  if (routeGuard.blocked) return routeGuard.fallback;

  if (isLocked || isSuspended || !canUsePaidModules) {
    return <PaidModuleGate moduleTitle="Quotations" requiredPermission="quotations">{null}</PaidModuleGate>;
  }

  return (
    <Screen title="New Quotation" showBack>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Card style={{ marginBottom: 12 }}>
          <Pressable
            onPress={() => setCustModal(true)}
            style={[styles.custBtn, { borderColor: colors.border, backgroundColor: colors.surfaceMuted }]}
          >
            <User size={16} color={colors.primary} />
            <Text style={{ flex: 1, fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
              {customer ? `${customer.name} (${customer.phone || 'No Phone'})` : 'Select Existing Customer (Optional)'}
            </Text>
          </Pressable>
          {!customer ? (
            <Input
              label="Or Walk-in / Prospect Name"
              placeholder="e.g. Sharma Hardware"
              value={customerName}
              onChangeText={setCustomerName}
              containerStyle={{ marginTop: 10 }}
            />
          ) : null}
          <Input
            label="Valid Until (YYYY-MM-DD, Optional)"
            placeholder="e.g. 2026-12-31"
            value={validUntil}
            onChangeText={setValidUntil}
          />
        </Card>

        <Card style={{ marginBottom: 12 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>Add Items</Text>
          <SearchBar value={search} onChangeText={setSearch} placeholder="Search catalog..." />
          <View style={{ marginTop: 8, gap: 6 }}>
            {products.slice(0, 6).map((p) => (
              <Pressable
                key={p.id}
                onPress={() => addItem(p)}
                style={[styles.prodRow, { borderBottomColor: colors.border }]}
              >
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>{p.name}</Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>
                    {formatMoney(p.selling_price, currency)} / {p.unit} • Stock {p.current_stock}
                  </Text>
                </View>
                <Plus size={18} color={colors.primary} />
              </Pressable>
            ))}
          </View>
        </Card>

        {items.length > 0 ? (
          <Card style={{ marginBottom: 12 }}>
            <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
              Quoted Items ({items.length})
            </Text>
            {items.map((item) => (
              <View key={item.productId} style={[styles.cartRow, { borderBottomColor: colors.border }]}>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
                    {item.productName}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.textMuted }}>
                    {formatMoney(item.unitPrice, currency)} × {item.quantity}
                  </Text>
                </View>
                <View style={styles.stepper}>
                  <Pressable onPress={() => updateQty(item.productId, roundQuantity(item.quantity - 1))} style={styles.stepBtn}>
                    <Minus size={14} color={colors.textPrimary} />
                  </Pressable>
                  <NumericDraftInput
                    value={item.quantity}
                    min={0.001}
                    fallbackValue={1}
                    maxDecimals={3}
                    onValueChange={(nextQty) => setDraftLineQty(item.productId, nextQty)}
                    style={[
                      styles.qtyInput,
                      {
                        borderColor: colors.borderStrong,
                        color: colors.textPrimary,
                        backgroundColor: colors.surfaceMuted,
                      },
                    ]}
                  />
                  <Pressable onPress={() => updateQty(item.productId, roundQuantity(item.quantity + 1))} style={styles.stepBtn}>
                    <Plus size={14} color={colors.textPrimary} />
                  </Pressable>
                  <Pressable onPress={() => updateQty(item.productId, 0)} style={{ marginLeft: 4 }}>
                    <Trash2 size={15} color={colors.danger} />
                  </Pressable>
                </View>
              </View>
            ))}

            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 10 }}>
              <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>Include GST</Text>
              <Switch value={gstEnabled} onValueChange={setGstEnabled} />
            </View>
            <Input
              label="Flat Discount"
              value={discountText}
              onChangeText={setDiscountText}
              keyboardType="decimal-pad"
              containerStyle={{ marginTop: 10 }}
            />
            <Input label="Notes / Terms" value={notes} onChangeText={setNotes} />

            <View style={[styles.totBox, { borderTopColor: colors.border }]}>
              <Text style={{ fontSize: 13, color: colors.textSecondary }}>
                Estimated Total: <Text style={{ fontWeight: '800', color: colors.primary }}>{formatMoney(totals.totalAmount, currency)}</Text>
              </Text>
            </View>
          </Card>
        ) : null}

        <Button title="Save Quotation (No Stock Deduction)" onPress={handleCreate} loading={saving} size="lg" fullWidth />
      </KeyboardAwareScrollView>

      <Modal visible={custModal} animationType="slide" onRequestClose={() => setCustModal(false)}>
        <Screen title="Select Customer" showBack={false}>
          <KeyboardAwareScrollView contentContainerStyle={{ padding: Spacing.md, gap: 8 }}>
            <Button
              title="Clear Selection (Walk-in)"
              variant="outline"
              onPress={() => {
                setCustomer(null);
                setCustModal(false);
              }}
            />
            {customers.map((c) => (
              <Card
                key={c.id}
                onPress={() => {
                  setCustomer(c);
                  setCustomerName(c.name);
                  setCustModal(false);
                }}
              >
                <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>{c.name}</Text>
                <Text style={{ fontSize: 12, color: colors.textMuted }}>{c.phone || 'No phone'}</Text>
              </Card>
            ))}
          </KeyboardAwareScrollView>
        </Screen>
      </Modal>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: Spacing.md, paddingBottom: 40 },
  custBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 11,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  prodRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  cartRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  stepBtn: { padding: 5 },
  qtyInput: {
    minWidth: 46,
    height: 30,
    borderWidth: 1,
    borderRadius: Radii.sm,
    paddingHorizontal: 6,
    paddingVertical: 0,
    fontSize: 13,
    fontWeight: '700',
    textAlign: 'center',
  },
  totBox: { paddingTop: 10, borderTopWidth: 1, alignItems: 'flex-end' },
});
