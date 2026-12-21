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
import { createDeliveryOrder } from '@/database/repositories/deliveryRepo';
import { listProducts } from '@/database/repositories/productRepo';
import { addMoney, formatMoney } from '@/features/finance/money';
import { calculatePosTotals, type PosCartItemInput } from '@/features/pos/calculator';
import { deliveryOrderSchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { Customer, Product } from '@/types/database';
import { roundQuantity } from '@/utils/quantity';

export default function CreateDeliveryOrderScreen() {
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
  const [customerPhone, setCustomerPhone] = useState('');
  const [deliveryAddress, setDeliveryAddress] = useState('');
  const [deliveryChargeText, setDeliveryChargeText] = useState('0');
  const [discountText, setDiscountText] = useState('0');
  const [gstEnabled, setGstEnabled] = useState(settings?.gst_enabled ?? true);
  const [notes, setNotes] = useState('');
  const [custModal, setCustModal] = useState(false);
  const [saving, setSaving] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'deliveries',
    title: 'Delivery Orders',
  });

  const { data: products = [] } = useQuery({
    queryKey: ['products-delivery', business?.id, search],
    queryFn: () => listProducts(business!.id, { search }),
    enabled: Boolean(business?.id && !routeGuard.blocked),
  });

  const { data: customers = [] } = useQuery({
    queryKey: ['customers-delivery', business?.id],
    queryFn: () => listCustomers(business!.id),
    enabled: Boolean(business?.id && !routeGuard.blocked),
  });

  const deliveryCharge = Math.max(0, Number(deliveryChargeText) || 0);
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
  const finalTotal = addMoney(totals.totalAmount, deliveryCharge);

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

  const handleSave = async () => {
    if (!business) return;
    if (items.length === 0) {
      showToast('error', 'Add at least one item to the delivery order');
      return;
    }
    const invalidItem = items.find((i) => i.quantity <= 0);
    if (invalidItem) {
      showToast('error', `Enter a valid quantity (> 0) for ${invalidItem.productName}`);
      return;
    }
    const parsed = deliveryOrderSchema.safeParse({
      customer_name: customerName,
      customer_phone: customerPhone,
      delivery_address: deliveryAddress,
      delivery_charge: deliveryCharge,
      notes,
    });
    if (!parsed.success) {
      showToast('error', parsed.error.issues[0]?.message || 'Check delivery details');
      return;
    }

    setSaving(true);
    try {
      const res = await createDeliveryOrder({
        businessId: business.id,
        customerId: customer?.id ?? null,
        customerName: parsed.data.customer_name,
        customerPhone: parsed.data.customer_phone,
        deliveryAddress: parsed.data.delivery_address,
        deliveryCharge: parsed.data.delivery_charge,
        items,
        gstEnabled,
        billDiscountType: 'flat',
        billDiscountValue: Number(discountText) || 0,
        notes,
        staffId: activeStaff?.id ?? null,
        staffName: activeStaff?.name ?? business.owner_name,
      });
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', `Order ${res.order.order_number} created`);
      router.replace(`/deliveries/${res.order.id}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to save order');
    } finally {
      setSaving(false);
    }
  };

  if (routeGuard.blocked) return routeGuard.fallback;

  if (isLocked || isSuspended || !canUsePaidModules) {
    return <PaidModuleGate moduleTitle="Delivery Orders" requiredPermission="deliveries">{null}</PaidModuleGate>;
  }

  return (
    <Screen title="New Delivery Order" showBack>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Card style={{ marginBottom: 12 }}>
          <Pressable
            onPress={() => setCustModal(true)}
            style={[styles.custBtn, { borderColor: colors.border, backgroundColor: colors.surfaceMuted }]}
          >
            <User size={16} color={colors.primary} />
            <Text style={{ flex: 1, fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
              {customer ? `${customer.name}` : 'Autofill from Saved Customer (Optional)'}
            </Text>
          </Pressable>
          <Input
            label="Customer Name *"
            value={customerName}
            onChangeText={setCustomerName}
            containerStyle={{ marginTop: 10 }}
          />
          <Input
            label="Phone Number *"
            value={customerPhone}
            onChangeText={setCustomerPhone}
            keyboardType="phone-pad"
          />
          <Input
            label="Delivery Address *"
            placeholder="House no, Street, Landmark..."
            value={deliveryAddress}
            onChangeText={setDeliveryAddress}
            multiline
          />
          <Input
            label="Delivery Charge"
            value={deliveryChargeText}
            onChangeText={setDeliveryChargeText}
            keyboardType="decimal-pad"
          />
        </Card>

        <Card style={{ marginBottom: 12 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>Order Items</Text>
          <SearchBar value={search} onChangeText={setSearch} placeholder="Search products..." />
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
                    {formatMoney(p.selling_price, currency)} / {p.unit}
                  </Text>
                </View>
                <Plus size={18} color={colors.primary} />
              </Pressable>
            ))}
          </View>
        </Card>

        {items.length > 0 ? (
          <Card style={{ marginBottom: 12 }}>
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
                  <Pressable onPress={() => updateQty(item.productId, roundQuantity(item.quantity - 1))} style={{ padding: 5 }}>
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
                  <Pressable onPress={() => updateQty(item.productId, roundQuantity(item.quantity + 1))} style={{ padding: 5 }}>
                    <Plus size={14} color={colors.textPrimary} />
                  </Pressable>
                  <Pressable onPress={() => updateQty(item.productId, 0)} style={{ marginLeft: 4 }}>
                    <Trash2 size={15} color={colors.danger} />
                  </Pressable>
                </View>
              </View>
            ))}
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 10 }}>
              <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>Apply GST</Text>
              <Switch value={gstEnabled} onValueChange={setGstEnabled} />
            </View>
            <Input label="Discount" value={discountText} onChangeText={setDiscountText} keyboardType="decimal-pad" containerStyle={{ marginTop: 10 }} />
            <Input label="Delivery Instructions" value={notes} onChangeText={setNotes} />
            <View style={{ paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.border, alignItems: 'flex-end' }}>
              <Text style={{ fontSize: 14, fontWeight: '800', color: colors.primary }}>
                Order Total: {formatMoney(finalTotal, currency)}
              </Text>
            </View>
          </Card>
        ) : null}

        <Button title="Create Delivery Order" onPress={handleSave} loading={saving} size="lg" fullWidth />
      </KeyboardAwareScrollView>

      <Modal visible={custModal} animationType="slide" onRequestClose={() => setCustModal(false)}>
        <Screen title="Pick Customer" showBack={false}>
          <KeyboardAwareScrollView contentContainerStyle={{ padding: Spacing.md, gap: 8 }}>
            <Button title="Close" variant="outline" onPress={() => setCustModal(false)} />
            {customers.map((c) => (
              <Card
                key={c.id}
                onPress={() => {
                  setCustomer(c);
                  setCustomerName(c.name);
                  setCustomerPhone(c.phone ?? '');
                  setDeliveryAddress(c.address ?? '');
                  setCustModal(false);
                }}
              >
                <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>{c.name}</Text>
                <Text style={{ fontSize: 12, color: colors.textMuted }}>
                  {c.phone || '-'} • {c.address || 'No address saved'}
                </Text>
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
  custBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 11, borderRadius: Radii.md, borderWidth: 1 },
  prodRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 8, borderBottomWidth: 1 },
  cartRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8, borderBottomWidth: 1 },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 6 },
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
});
