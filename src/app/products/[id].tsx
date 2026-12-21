import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { AlertTriangle, ArrowDown, ArrowUp, Edit3, Trash2, X } from 'lucide-react-native';
import React, { useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Skeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  adjustProductStock,
  getProductById,
  listInventoryMovements,
  recordProductLoss,
  softDeleteProduct,
} from '@/database/repositories/productRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { formatDateTime } from '@/utils/date';
import { parseNumericDraft, roundQuantity, sanitizeDecimalInputText } from '@/utils/quantity';

export default function ProductDetailScreen() {
  const { colors } = useAppTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const businessSettings = useAuthStore((s) => s.businessSettings);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canEditInventory = hasPermission('inventory');
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const [adjustModal, setAdjustModal] = useState<'adjustment_in' | 'adjustment_out' | 'damaged' | 'expired' | null>(null);
  const [qtyText, setQtyText] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: ['pos', 'inventory'],
    title: 'Product Details',
  });

  const { data: product, isLoading } = useQuery({
    queryKey: ['product', id],
    queryFn: () => getProductById(id),
    enabled: Boolean(id && !routeGuard.blocked),
  });

  const { data: movements = [] } = useQuery({
    queryKey: ['product-movements', business?.id, id],
    queryFn: () => listInventoryMovements(business!.id, id),
    enabled: Boolean(business?.id && id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  const handleAdjust = async () => {
    if (!business || !product || !adjustModal) return;
    const parsed = parseNumericDraft(qtyText, {
      min: 0.001,
      maxDecimals: 3,
      allowTrailingDot: true,
    });
    if (!parsed.valid || parsed.value === null) {
      showToast('error', 'Enter a valid positive quantity');
      return;
    }
    const qty = roundQuantity(parsed.value);

    setBusy(true);
    try {
      if (adjustModal === 'damaged' || adjustModal === 'expired') {
        await recordProductLoss({
          businessId: business.id,
          productId: product.id,
          type: adjustModal,
          quantity: qty,
          notes,
          allowNegativeStock: businessSettings?.allow_negative_stock ?? false,
        });
      } else {
        await adjustProductStock({
          businessId: business.id,
          productId: product.id,
          type: adjustModal,
          quantity: qty,
          notes,
          allowNegativeStock: businessSettings?.allow_negative_stock ?? false,
        });
      }
      setAdjustModal(null);
      setQtyText('');
      setNotes('');
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', 'Stock updated');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Stock adjustment failed');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!business || !product) return;
    setBusy(true);
    try {
      await softDeleteProduct(business.id, product.id);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      setDeleteConfirm(false);
      showToast('success', 'Product deleted');
      router.back();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Delete failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      title={product?.name || 'Product Details'}
      showBack
      rightAction={
        product && canEditInventory ? (
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Pressable
              onPress={() => router.push({ pathname: '/products/form', params: { id: product.id } })}
              style={[styles.iconBtn, { borderColor: colors.border }]}
            >
              <Edit3 size={16} color={colors.textPrimary} />
            </Pressable>
            <Pressable
              onPress={() => setDeleteConfirm(true)}
              style={[styles.iconBtn, { borderColor: colors.border }]}
            >
              <Trash2 size={16} color={colors.danger} />
            </Pressable>
          </View>
        ) : null
      }
    >
      {isLoading || !product ? (
        <View style={{ padding: Spacing.md, gap: 12 }}>
          <Skeleton height={130} />
          <Skeleton height={180} />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.scroll}>
          <Card style={{ marginBottom: Spacing.md }}>
            {product.image_url ? (
              <Image source={{ uri: product.image_url }} style={styles.prodImage} />
            ) : null}
            <View style={styles.rowBetween}>
              <View style={{ flex: 1 }}>
                <Text style={[Typography.h2, { color: colors.textPrimary }]}>{product.name}</Text>
                <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                  {product.category_name}
                  {product.sku ? ` • SKU: ${product.sku}` : ''}
                  {product.barcode ? ` • Barcode: ${product.barcode}` : ''}
                </Text>
              </View>
              <Badge
                label={
                  product.current_stock <= 0
                    ? 'Out of Stock'
                    : product.current_stock <= product.min_stock_level
                      ? 'Low Stock'
                      : 'In Stock'
                }
                tone={
                  product.current_stock <= 0
                    ? 'danger'
                    : product.current_stock <= product.min_stock_level
                      ? 'warning'
                      : 'success'
                }
              />
            </View>

            <View style={[styles.statGrid, { borderTopColor: colors.border }]}>
              <StatCell label="Current Stock" value={`${product.current_stock} ${product.unit}`} />
              <StatCell label="Purchase Price" value={formatMoney(product.purchase_price, currency)} />
              <StatCell label="Selling Price" value={formatMoney(product.selling_price, currency)} />
              <StatCell label="GST Rate" value={`${product.gst_rate}%`} />
              <StatCell label="Damaged / Loss" value={`${product.damaged_stock ?? 0} ${product.unit}`} />
              <StatCell label="Expiry Date" value={product.expiry_date || 'N/A'} />
            </View>

            {canEditInventory ? (
              <>
                <View style={styles.actionRow}>
                  <Button
                    title="Stock In (+)"
                    variant="secondary"
                    icon={<ArrowUp size={15} color={colors.primary} />}
                    onPress={() => setAdjustModal('adjustment_in')}
                    style={{ flex: 1 }}
                  />
                  <Button
                    title="Stock Out (-)"
                    variant="outline"
                    icon={<ArrowDown size={15} color={colors.danger} />}
                    onPress={() => setAdjustModal('adjustment_out')}
                    style={{ flex: 1 }}
                  />
                </View>
                <View style={[styles.actionRow, { marginTop: 8 }]}>
                  <Button
                    title="Mark Damaged"
                    variant="outline"
                    size="sm"
                    icon={<AlertTriangle size={14} color={colors.warning} />}
                    onPress={() => setAdjustModal('damaged')}
                    style={{ flex: 1 }}
                  />
                  <Button
                    title="Mark Expired"
                    variant="outline"
                    size="sm"
                    icon={<AlertTriangle size={14} color={colors.danger} />}
                    onPress={() => setAdjustModal('expired')}
                    style={{ flex: 1 }}
                  />
                </View>
              </>
            ) : null}
          </Card>

          <Card>
            <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 10 }]}>
              Stock Movement History
            </Text>
            {movements.length === 0 ? (
              <Text style={{ color: colors.textMuted, fontSize: 13 }}>No stock movements yet.</Text>
            ) : (
              movements.map((m, idx) => (
                <View
                  key={m.id}
                  style={[
                    styles.movRow,
                    idx < movements.length - 1
                      ? { borderBottomWidth: 1, borderBottomColor: colors.border }
                      : undefined,
                  ]}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
                      {m.movement_type.replace('_', ' ').toUpperCase()}
                    </Text>
                    <Text style={{ fontSize: 12, color: colors.textMuted }}>
                      {m.notes || '-'} • {formatDateTime(m.created_at)}
                    </Text>
                  </View>
                  <View style={{ alignItems: 'flex-end' }}>
                    <Text
                      style={{
                        fontSize: 14,
                        fontWeight: '700',
                        color: m.quantity_delta >= 0 ? colors.success : colors.danger,
                      }}
                    >
                      {m.quantity_delta >= 0 ? `+${m.quantity_delta}` : m.quantity_delta}{' '}
                      {product.unit}
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.textMuted }}>
                      Bal: {m.stock_after} {product.unit}
                    </Text>
                  </View>
                </View>
              ))
            )}
          </Card>
        </ScrollView>
      )}

      {/* Stock Adjustment Modal */}
      <KeyboardSafeModal
        visible={Boolean(adjustModal)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setAdjustModal(null)}
      >
        <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border, maxHeight: '85%' }]}>
          <KeyboardAwareScrollView>
            <View style={styles.rowBetween}>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                {adjustModal === 'adjustment_in'
                  ? 'Stock In (Add)'
                  : adjustModal === 'damaged'
                    ? 'Record Damaged Stock'
                    : adjustModal === 'expired'
                      ? 'Record Expired Stock'
                      : 'Stock Out (Reduce)'}
              </Text>
              <Pressable onPress={() => setAdjustModal(null)}>
                <X size={20} color={colors.textMuted} />
              </Pressable>
            </View>
            <Input
              label={`Quantity (${product?.unit})`}
              placeholder="0"
              value={qtyText}
              onChangeText={(txt) => setQtyText(sanitizeDecimalInputText(txt, 3))}
              keyboardType="decimal-pad"
              containerStyle={{ marginTop: 12 }}
              autoFocus
            />
            <Input
              label="Reason / Notes"
              placeholder="e.g. Physical count correction / Damaged"
              value={notes}
              onChangeText={setNotes}
            />
            <Button title="Save Adjustment" onPress={handleAdjust} loading={busy} fullWidth />
          </KeyboardAwareScrollView>
        </View>
      </KeyboardSafeModal>

      <ConfirmDialog
        visible={deleteConfirm}
        title="Delete Product?"
        message={`Remove "${product?.name}" from active inventory? Historical bills will remain intact.`}
        confirmLabel="Delete"
        destructive
        loading={busy}
        onConfirm={handleDelete}
        onCancel={() => setDeleteConfirm(false)}
      />
    </Screen>
  );
}

function StatCell({ label, value }: { label: string; value: string }) {
  const { colors } = useAppTheme();
  return (
    <View style={{ width: '48%', paddingVertical: 6 }}>
      <Text style={{ fontSize: 11, color: colors.textMuted, fontWeight: '600' }}>{label}</Text>
      <Text style={{ fontSize: 15, fontWeight: '700', color: colors.textPrimary, marginTop: 2 }}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: Spacing.md,
    paddingBottom: 32,
  },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  prodImage: {
    width: '100%',
    height: 150,
    borderRadius: Radii.md,
    marginBottom: 12,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  statGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    gap: 6,
  },
  actionRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 12,
  },
  movRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    gap: 8,
  },
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    padding: Spacing.lg,
  },
  modalCard: {
    borderRadius: Radii.xl,
    borderWidth: 1,
    padding: Spacing.lg,
  },
});
