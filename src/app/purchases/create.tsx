import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { Check, Plus, Trash2, Truck, X } from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { FlatList, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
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
import { listProducts } from '@/database/repositories/productRepo';
import { createPurchase, type PurchaseCartItemInput } from '@/database/repositories/purchaseRepo';
import { listSuppliers } from '@/database/repositories/supplierRepo';
import { addMoney, formatMoney, multiplyMoney, roundMoney, subtractMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { toDateInputString } from '@/utils/date';
import { roundQuantity } from '@/utils/quantity';
import type { PaymentMethod, Product, Supplier } from '@/types/database';

export default function CreatePurchaseScreen() {
  const { colors } = useAppTheme();
  const { isLocked, isSuspended, canUsePaidModules } = useShopEntitlementGuard();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const [supplier, setSupplier] = useState<Supplier | null>(null);
  const [invoiceNumber, setInvoiceNumber] = useState(() => `PUR-${Math.floor(10000 + Math.random() * 90000)}`);
  const [purchaseDate, setPurchaseDate] = useState(toDateInputString());
  const [items, setItems] = useState<PurchaseCartItemInput[]>([]);
  const [additionalCosts, setAdditionalCosts] = useState('0');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash');
  const [paidText, setPaidText] = useState('');
  const [paidEdited, setPaidEdited] = useState(false);
  const [notes, setNotes] = useState('');

  const [supModal, setSupModal] = useState(false);
  const [prodModal, setProdModal] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [saving, setSaving] = useState(false);
  const [invalidQtyIds, setInvalidQtyIds] = useState<Record<string, boolean>>({});
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'purchases',
    title: 'Purchases',
  });

  const { data: suppliers = [] } = useQuery({
    queryKey: ['suppliers', business?.id, searchText],
    queryFn: () => listSuppliers(business!.id, searchText),
    enabled: Boolean(business?.id) && supModal,
  });

  const { data: products = [] } = useQuery({
    queryKey: ['products', business?.id, searchText],
    queryFn: () => listProducts(business!.id, { search: searchText }),
    enabled: Boolean(business?.id) && prodModal,
  });

  const subtotal = useMemo(
    () => items.reduce((sum, i) => addMoney(sum, multiplyMoney(i.unitCost, i.quantity)), 0),
    [items],
  );
  const extraCost = roundMoney(Math.max(0, Number(additionalCosts) || 0));
  const grandTotal = addMoney(subtotal, extraCost);
  const paidAmount =
    paymentMethod === 'credit'
      ? 0
      : paidEdited
        ? Math.min(grandTotal, Math.max(0, roundMoney(Number(paidText) || 0)))
        : grandTotal;
  const dueAmount = subtractMoney(grandTotal, paidAmount);

  const addProductToPurchase = (p: Product) => {
    setItems((prev) => {
      const idx = prev.findIndex((x) => x.productId === p.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], quantity: roundQuantity(next[idx].quantity + 1) };
        return next;
      }
      return [
        ...prev,
        {
          productId: p.id,
          productName: p.name,
          unit: p.unit,
          quantity: 1,
          unitCost: p.purchase_price,
          taxAmount: 0,
        },
      ];
    });
    setProdModal(false);
  };

  const handleSave = async () => {
    if (!business) return;
    if (items.length === 0) {
      showToast('warning', 'Add at least one product');
      return;
    }
    const invalidItem = items.find((i) => i.quantity <= 0 || invalidQtyIds[i.productId]);
    if (invalidItem) {
      showToast('error', `Enter a valid quantity (> 0) for ${invalidItem.productName}`);
      return;
    }
    if (dueAmount > 0 && !supplier) {
      showToast('warning', 'Select a supplier for unpaid/partial purchase');
      setSupModal(true);
      return;
    }

    setSaving(true);
    try {
      const isoDate = new Date(`${purchaseDate}T12:00:00`).toISOString();
      const details = await createPurchase({
        businessId: business.id,
        supplierId: supplier?.id ?? null,
        supplierName: supplier?.name ?? null,
        invoiceNumber,
        purchaseDate: Number.isNaN(Date.parse(isoDate)) ? new Date().toISOString() : isoDate,
        items,
        additionalCosts: extraCost,
        paidAmount,
        paymentMethod,
        notes,
      });
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', 'Purchase saved & inventory updated');
      router.replace(`/purchases/${details.purchase.id}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to save purchase');
    } finally {
      setSaving(false);
    }
  };

  if (routeGuard.blocked) return routeGuard.fallback;

  if (isLocked || isSuspended || !canUsePaidModules) {
    return <PaidModuleGate moduleTitle="Purchases" requiredPermission="purchases">{null}</PaidModuleGate>;
  }

  return (
    <Screen title="New Purchase" showBack>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Card onPress={() => { setSearchText(''); setSupModal(true); }} style={{ marginBottom: 12 }}>
          <View style={styles.rowBetween}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <Truck size={18} color={colors.primary} />
              <View>
                <Text style={{ fontSize: 12, color: colors.textMuted }}>Supplier</Text>
                <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>
                  {supplier ? supplier.name : 'Select Supplier (Optional for cash)'}
                </Text>
              </View>
            </View>
            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>Select</Text>
          </View>
        </Card>

        <Card style={{ marginBottom: 12 }}>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Input
              label="Supplier Invoice #"
              value={invoiceNumber}
              onChangeText={setInvoiceNumber}
              containerStyle={{ flex: 1 }}
            />
            <Input
              label="Date (YYYY-MM-DD)"
              value={purchaseDate}
              onChangeText={setPurchaseDate}
              containerStyle={{ flex: 1 }}
            />
          </View>
        </Card>

        <Card style={{ marginBottom: 12 }}>
          <View style={[styles.rowBetween, { marginBottom: 10 }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>Purchased Items</Text>
            <Button
              title="Add Item"
              size="sm"
              icon={<Plus size={14} color="#FFFFFF" />}
              onPress={() => { setSearchText(''); setProdModal(true); }}
            />
          </View>

          {items.length === 0 ? (
            <Text style={{ fontSize: 13, color: colors.textMuted, paddingVertical: 8 }}>
              Tap &quot;Add Item&quot; to select products you bought.
            </Text>
          ) : (
            items.map((line, idx) => (
              <View
                key={line.productId}
                style={[
                  styles.itemBox,
                  idx < items.length - 1
                    ? { borderBottomWidth: 1, borderBottomColor: colors.border }
                    : undefined,
                ]}
              >
                <View style={styles.rowBetween}>
                  <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>
                    {line.productName} ({line.unit})
                  </Text>
                  <Pressable
                    onPress={() => setItems((prev) => prev.filter((x) => x.productId !== line.productId))}
                  >
                    <Trash2 size={16} color={colors.danger} />
                  </Pressable>
                </View>

                <View style={{ flexDirection: 'row', gap: 8, marginTop: 8, alignItems: 'center' }}>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 11, color: colors.textMuted }}>Qty</Text>
                    <NumericDraftInput
                      value={line.quantity}
                      min={0.001}
                      fallbackValue={1}
                      maxDecimals={3}
                      onValueChange={(nextQty, { isEmptyOrInvalid }) => {
                        setInvalidQtyIds((prev) => ({
                          ...prev,
                          [line.productId]: isEmptyOrInvalid,
                        }));
                        setItems((prev) =>
                          prev.map((x) =>
                            x.productId === line.productId ? { ...x, quantity: nextQty } : x,
                          ),
                        );
                      }}
                      style={[styles.miniInput, { borderColor: colors.borderStrong, color: colors.textPrimary }]}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 11, color: colors.textMuted }}>Unit Cost</Text>
                    <NumericDraftInput
                      value={line.unitCost}
                      min={0}
                      fallbackValue={0}
                      maxDecimals={2}
                      onValueChange={(nextCost) =>
                        setItems((prev) =>
                          prev.map((x) =>
                            x.productId === line.productId ? { ...x, unitCost: nextCost } : x,
                          ),
                        )
                      }
                      style={[styles.miniInput, { borderColor: colors.borderStrong, color: colors.textPrimary }]}
                    />
                  </View>
                  <View style={{ flex: 1, alignItems: 'flex-end' }}>
                    <Text style={{ fontSize: 11, color: colors.textMuted }}>Line Total</Text>
                    <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary, marginTop: 8 }}>
                      {formatMoney(multiplyMoney(line.unitCost, line.quantity), currency)}
                    </Text>
                  </View>
                </View>
              </View>
            ))
          )}
        </Card>

        <Card style={{ marginBottom: 14 }}>
          <Input
            label="Additional Costs (Freight, Loading, etc.)"
            value={additionalCosts}
            onChangeText={setAdditionalCosts}
            keyboardType="decimal-pad"
          />

          <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, marginBottom: 6 }}>
            Payment Method
          </Text>
          <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
            {(['cash', 'upi', 'bank', 'credit'] as const).map((pm) => (
              <Pressable
                key={pm}
                onPress={() => {
                  setPaymentMethod(pm);
                  if (pm === 'credit') { setPaidText('0'); setPaidEdited(true); }
                  else { setPaidEdited(false); }
                }}
                style={[
                  styles.chip,
                  {
                    backgroundColor: paymentMethod === pm ? colors.primarySoft : colors.surfaceMuted,
                    borderColor: paymentMethod === pm ? colors.primary : colors.border,
                  },
                ]}
              >
                <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }}>
                  {pm.toUpperCase()}
                </Text>
              </Pressable>
            ))}
          </View>

          {paymentMethod !== 'credit' ? (
            <Input
              label="Amount Paid Now"
              value={paidEdited ? paidText : String(grandTotal)}
              onChangeText={(txt) => { setPaidText(txt); setPaidEdited(true); }}
              keyboardType="decimal-pad"
            />
          ) : null}

          <Input label="Notes (Optional)" value={notes} onChangeText={setNotes} />

          <View style={[styles.summaryBox, { borderTopColor: colors.border }]}>
            <View style={styles.rowBetween}>
              <Text style={{ color: colors.textSecondary }}>Grand Total</Text>
              <Text style={{ fontSize: 16, fontWeight: '700', color: colors.textPrimary }}>
                {formatMoney(grandTotal, currency)}
              </Text>
            </View>
            <View style={[styles.rowBetween, { marginTop: 4 }]}>
              <Text style={{ color: colors.textSecondary }}>Payable Balance Due</Text>
              <Text style={{ fontSize: 14, fontWeight: '700', color: dueAmount > 0 ? colors.danger : colors.success }}>
                {formatMoney(dueAmount, currency)}
              </Text>
            </View>
          </View>
        </Card>

        <Button title="Save Purchase & Update Stock" onPress={handleSave} loading={saving} size="lg" fullWidth />
      </KeyboardAwareScrollView>

      {/* Supplier Modal */}
      <Modal visible={supModal} animationType="slide" onRequestClose={() => setSupModal(false)}>
        <Screen
          title="Select Supplier"
          rightAction={<Pressable onPress={() => setSupModal(false)}><X size={22} color={colors.textPrimary} /></Pressable>}
          edges={['top', 'bottom', 'left', 'right']}
        >
          <View style={{ padding: Spacing.md }}>
            <SearchBar value={searchText} onChangeText={setSearchText} placeholder="Search suppliers..." />
          </View>
          <FlatList
            data={suppliers}
            keyExtractor={(s) => s.id}
            contentContainerStyle={{ paddingHorizontal: Spacing.md, gap: 8 }}
            renderItem={({ item }) => (
              <Card onPress={() => { setSupplier(item); setSupModal(false); }} style={{ padding: 12 }}>
                <View style={styles.rowBetween}>
                  <View>
                    <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>{item.name}</Text>
                    <Text style={{ fontSize: 12, color: colors.textMuted }}>{item.phone || 'No phone'}</Text>
                  </View>
                  {supplier?.id === item.id ? <Check size={18} color={colors.primary} /> : null}
                </View>
              </Card>
            )}
          />
        </Screen>
      </Modal>

      {/* Product Modal */}
      <Modal visible={prodModal} animationType="slide" onRequestClose={() => setProdModal(false)}>
        <Screen
          title="Add Product to Purchase"
          rightAction={<Pressable onPress={() => setProdModal(false)}><X size={22} color={colors.textPrimary} /></Pressable>}
          edges={['top', 'bottom', 'left', 'right']}
        >
          <View style={{ padding: Spacing.md }}>
            <SearchBar value={searchText} onChangeText={setSearchText} placeholder="Search products..." />
          </View>
          <FlatList
            data={products}
            keyExtractor={(p) => p.id}
            contentContainerStyle={{ paddingHorizontal: Spacing.md, gap: 8 }}
            renderItem={({ item }) => (
              <Card onPress={() => addProductToPurchase(item)} style={{ padding: 12 }}>
                <View style={styles.rowBetween}>
                  <View>
                    <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>{item.name}</Text>
                    <Text style={{ fontSize: 12, color: colors.textMuted }}>
                      Stock: {item.current_stock} {item.unit} • Cost: {formatMoney(item.purchase_price, currency)}
                    </Text>
                  </View>
                  <Plus size={18} color={colors.primary} />
                </View>
              </Card>
            )}
          />
        </Screen>
      </Modal>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: Spacing.md,
    paddingBottom: 40,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  itemBox: {
    paddingVertical: 10,
  },
  miniInput: {
    height: 38,
    borderWidth: 1,
    borderRadius: Radii.sm,
    paddingHorizontal: 10,
    marginTop: 4,
    fontSize: 13,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  summaryBox: {
    borderTopWidth: 1,
    paddingTop: 10,
    marginTop: 4,
  },
});
