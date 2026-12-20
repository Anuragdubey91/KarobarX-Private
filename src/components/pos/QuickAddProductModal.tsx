import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  PackagePlus,
  X,
} from 'lucide-react-native';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import {
  DEFAULT_PRODUCT_CATEGORIES,
  GST_RATES,
  PRODUCT_UNITS,
} from '@/constants/categories';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  DuplicateProductError,
  findDuplicateProduct,
  saveProduct,
} from '@/database/repositories/productRepo';
import { formatMoney } from '@/features/finance/money';
import { productSchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useTranslation } from '@/localization/i18n';
import { refreshSyncCounters, syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { Product } from '@/types/database';
import { parseNumericDraft, sanitizeDecimalInputText } from '@/utils/quantity';

interface QuickAddProductModalProps {
  visible: boolean;
  initialSearchText?: string;
  existingCategories?: string[];
  onClose: () => void;
  onProductReady: (product: Product) => void;
}

function parseInitialProductSeed(initialSearchText?: string): {
  name: string;
  barcode: string;
} {
  const seed = initialSearchText?.trim() ?? '';
  if (!seed) return { name: '', barcode: '' };
  const isLikelyBarcode = /^[0-9]{5,}$/.test(seed);
  return {
    name: isLikelyBarcode ? '' : seed,
    barcode: isLikelyBarcode ? seed : '',
  };
}

export function QuickAddProductModal({
  visible,
  initialSearchText,
  existingCategories,
  onClose,
  onProductReady,
}: QuickAddProductModalProps) {
  return (
    <KeyboardSafeModal
      visible={visible}
      variant="sheet"
      animationType="slide"
      onRequestClose={onClose}
    >
      {visible ? (
        <QuickAddProductForm
          initialSearchText={initialSearchText}
          existingCategories={existingCategories}
          onClose={onClose}
          onProductReady={onProductReady}
        />
      ) : null}
    </KeyboardSafeModal>
  );
}

function QuickAddProductForm({
  initialSearchText,
  existingCategories,
  onClose,
  onProductReady,
}: Omit<QuickAddProductModalProps, 'visible'>) {
  const { colors } = useAppTheme();
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const businessSettings = useAuthStore((s) => s.businessSettings);
  const syncState = useAuthStore((s) => s.syncState);
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const seed = parseInitialProductSeed(initialSearchText);
  const categoryOptions = useMemo(() => {
    const set = new Set<string>(DEFAULT_PRODUCT_CATEGORIES);
    for (const c of existingCategories ?? []) {
      const trimmed = c.trim();
      if (trimmed && trimmed !== 'All') set.add(trimmed);
    }
    return Array.from(set);
  }, [existingCategories]);

  const [name, setName] = useState(seed.name);
  const [sellingPrice, setSellingPrice] = useState('');
  const [purchasePrice, setPurchasePrice] = useState('');
  const [categoryName, setCategoryName] = useState<string>(categoryOptions[0] ?? 'General');
  const [unit, setUnit] = useState<string>(PRODUCT_UNITS[0]);
  const [openingStock, setOpeningStock] = useState('1');
  const [minStockLevel, setMinStockLevel] = useState('5');
  const [barcode, setBarcode] = useState(seed.barcode);
  const [sku, setSku] = useState('');
  const [gstRate, setGstRate] = useState<number>(businessSettings?.default_gst_rate ?? 0);
  const [showMore, setShowMore] = useState(Boolean(seed.barcode));

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [duplicateMatch, setDuplicateMatch] = useState<{
    product: Product;
    field: 'barcode' | 'name';
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const savingLockRef = useRef(false);

  const cleanQueryName = name.trim();
  const cleanQueryBarcode = barcode.trim();
  const hasDuplicateQuery = Boolean(cleanQueryName || cleanQueryBarcode);

  useEffect(() => {
    if (!business?.id || !hasDuplicateQuery) return;

    let cancelled = false;
    const timer = setTimeout(() => {
      findDuplicateProduct({
        businessId: business.id,
        name: cleanQueryName,
        barcode: cleanQueryBarcode || null,
      })
        .then((match) => {
          if (!cancelled) setDuplicateMatch(match);
        })
        .catch(() => {
          if (!cancelled) setDuplicateMatch(null);
        });
    }, 200);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [business?.id, hasDuplicateQuery, cleanQueryName, cleanQueryBarcode]);

  const activeDuplicateMatch = hasDuplicateQuery ? duplicateMatch : null;

  const handleClose = () => {
    if (savingLockRef.current) return;
    onClose();
  };

  const handleSelectExisting = (existing: Product) => {
    if (savingLockRef.current) return;
    onProductReady(existing);
  };

  const handleSave = async () => {
    if (savingLockRef.current || !business) return;

    const sellParsed = parseNumericDraft(sellingPrice, {
      min: 0,
      maxDecimals: 2,
      allowTrailingDot: true,
    });
    const buyParsed =
      purchasePrice.trim() === ''
        ? { valid: true, value: 0 }
        : parseNumericDraft(purchasePrice, {
            min: 0,
            maxDecimals: 2,
            allowTrailingDot: true,
          });
    const openingParsed =
      openingStock.trim() === ''
        ? { valid: true, value: 0 }
        : parseNumericDraft(openingStock, {
            min: 0,
            maxDecimals: 3,
            allowTrailingDot: true,
          });
    const minStockParsed =
      minStockLevel.trim() === ''
        ? { valid: true, value: 0 }
        : parseNumericDraft(minStockLevel, {
            min: 0,
            maxDecimals: 3,
            allowTrailingDot: true,
          });

    const preErrors: Record<string, string> = {};
    if (!sellParsed.valid || sellParsed.value === null) {
      preErrors.selling_price = 'Enter a valid selling price';
    }
    if (!buyParsed.valid || buyParsed.value === null) {
      preErrors.purchase_price = 'Enter a valid purchase price';
    }
    if (!openingParsed.valid || openingParsed.value === null) {
      preErrors.opening_stock = 'Enter a valid opening stock';
    }
    if (!minStockParsed.valid || minStockParsed.value === null) {
      preErrors.min_stock_level = 'Enter a valid low stock alert level';
    }

    const parsed = productSchema.safeParse({
      name,
      sku,
      barcode,
      category_name: categoryName,
      unit,
      purchase_price: buyParsed.value ?? 0,
      selling_price: sellParsed.value ?? 0,
      gst_rate: gstRate,
      opening_stock: openingParsed.value ?? 0,
      min_stock_level: minStockParsed.value ?? 0,
    });

    if (!parsed.success || Object.keys(preErrors).length > 0) {
      const nextErrors: Record<string, string> = { ...preErrors };
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const key = String(issue.path[0] ?? '');
          if (key && !nextErrors[key]) {
            nextErrors[key] = issue.message;
          }
        }
      }
      if (nextErrors.barcode || nextErrors.sku || nextErrors.min_stock_level) {
        setShowMore(true);
      }
      setErrors(nextErrors);
      setSubmitError(null);
      return;
    }

    setErrors({});
    setSubmitError(null);
    savingLockRef.current = true;
    setSaving(true);

    try {
      const created = await saveProduct({
        business_id: business.id,
        ...parsed.data,
      });

      await queryClient.invalidateQueries({ queryKey: ['products'] });
      await queryClient.invalidateQueries({ queryKey: ['inventory-valuation'] });
      await refreshSyncCounters(business.id);
      syncNow(business.id).catch(() => undefined);

      showToast(
        'success',
        syncState === 'offline'
          ? `${created.name} saved offline (pending sync)`
          : `${created.name} added to catalog`,
      );
      onProductReady(created);
    } catch (err) {
      if (err instanceof DuplicateProductError) {
        setDuplicateMatch({ product: err.existingProduct, field: err.field });
        setSubmitError(err.message);
      } else {
        const message = err instanceof Error ? err.message : 'Failed to save product locally.';
        setSubmitError(message);
        showToast('error', message);
      }
    } finally {
      savingLockRef.current = false;
      setSaving(false);
    }
  };

  return (
    <View
      style={[
        styles.sheet,
        { backgroundColor: colors.surface, borderColor: colors.border },
      ]}
    >
      <View style={[styles.headerRow, { borderBottomColor: colors.border }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
          <View style={[styles.headerIcon, { backgroundColor: colors.primarySoft }]}>
            <PackagePlus size={18} color={colors.primary} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>
              {t('quickAddProductTitle')}
            </Text>
            <Text style={{ fontSize: 12, color: colors.textMuted }}>
              {t('quickAddProductHint')}
            </Text>
          </View>
        </View>
        <Pressable onPress={handleClose} hitSlop={10} disabled={saving}>
          <X size={20} color={colors.textMuted} />
        </Pressable>
      </View>

      <KeyboardAwareScrollView
        style={{ maxHeight: 480 }}
        contentContainerStyle={styles.body}
      >
        {submitError && !activeDuplicateMatch ? (
          <View
            style={[
              styles.alertBox,
              { backgroundColor: colors.dangerSoft, borderColor: colors.danger },
            ]}
          >
            <AlertCircle size={16} color={colors.danger} />
            <Text style={{ fontSize: 12, color: colors.danger, flex: 1 }}>{submitError}</Text>
          </View>
        ) : null}

        <Input
          label={t('productNameLabel')}
          placeholder="e.g. Tata Salt 1kg"
          value={name}
          onChangeText={(text) => {
            setName(text);
            if (errors.name) setErrors((prev) => ({ ...prev, name: '' }));
          }}
          error={errors.name}
          autoFocus={!seed.name}
          editable={!saving}
        />

        {activeDuplicateMatch ? (
          <View
            style={[
              styles.dupBox,
              { backgroundColor: colors.warningSoft, borderColor: colors.warning },
            ]}
          >
            <Text style={{ fontSize: 12, fontWeight: '700', color: colors.warning, marginBottom: 4 }}>
              {t('duplicateProductWarning')}
            </Text>
            <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>
              {activeDuplicateMatch.product.name}
            </Text>
            <Text style={{ fontSize: 12, color: colors.textSecondary, marginBottom: 8 }}>
              {formatMoney(activeDuplicateMatch.product.selling_price, currency)} / {activeDuplicateMatch.product.unit} • Stock:{' '}
              {activeDuplicateMatch.product.current_stock}
            </Text>
            <Button
              title={t('selectExistingProduct')}
              size="sm"
              variant="secondary"
              icon={<Check size={14} color={colors.primary} />}
              onPress={() => handleSelectExisting(activeDuplicateMatch.product)}
              disabled={saving}
            />
          </View>
        ) : null}

        <View style={styles.twoCol}>
          <Input
            label={t('sellingPriceLabel')}
            placeholder="0.00"
            value={sellingPrice}
            onChangeText={(txt) => {
              setSellingPrice(sanitizeDecimalInputText(txt, 2));
              if (errors.selling_price) setErrors((prev) => ({ ...prev, selling_price: '' }));
            }}
            keyboardType="decimal-pad"
            containerStyle={{ flex: 1 }}
            error={errors.selling_price}
            editable={!saving}
          />
          <Input
            label={t('purchasePriceLabel')}
            placeholder="0.00"
            value={purchasePrice}
            onChangeText={(txt) => setPurchasePrice(sanitizeDecimalInputText(txt, 2))}
            keyboardType="decimal-pad"
            containerStyle={{ flex: 1 }}
            error={errors.purchase_price}
            editable={!saving}
          />
        </View>

        <Input
          label={t('openingStockLabel')}
          placeholder="0"
          value={openingStock}
          onChangeText={(txt) => {
            setOpeningStock(sanitizeDecimalInputText(txt, 3));
            if (errors.opening_stock) setErrors((prev) => ({ ...prev, opening_stock: '' }));
          }}
          helper="Default 1 lets you bill immediately; set 0 if out of stock."
          keyboardType="decimal-pad"
          error={errors.opening_stock}
          editable={!saving}
        />

        <Text style={[styles.label, { color: colors.textSecondary }]}>Unit</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
          <View style={styles.chipRow}>
            {PRODUCT_UNITS.map((u) => {
              const selected = unit === u;
              return (
                <Pressable
                  key={u}
                  onPress={() => setUnit(u)}
                  disabled={saving}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: selected ? colors.primary : colors.surfaceMuted,
                      borderColor: selected ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '600',
                      color: selected ? '#FFFFFF' : colors.textSecondary,
                    }}
                  >
                    {u}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>

        <Text style={[styles.label, { color: colors.textSecondary }]}>Category</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
          <View style={styles.chipRow}>
            {categoryOptions.map((cat) => {
              const selected = categoryName === cat;
              return (
                <Pressable
                  key={cat}
                  onPress={() => setCategoryName(cat)}
                  disabled={saving}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: selected ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: selected ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '600',
                      color: selected ? colors.primary : colors.textSecondary,
                    }}
                  >
                    {cat}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>

        <Pressable
          onPress={() => setShowMore((prev) => !prev)}
          style={[
            styles.optionalToggle,
            { borderColor: colors.border, backgroundColor: colors.surfaceMuted },
          ]}
        >
          <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textSecondary }}>
            Barcode, GST & Low Stock Alert (Optional)
          </Text>
          {showMore ? (
            <ChevronUp size={16} color={colors.textMuted} />
          ) : (
            <ChevronDown size={16} color={colors.textMuted} />
          )}
        </Pressable>

        {showMore ? (
          <View style={{ marginTop: 12 }}>
            <View style={styles.twoCol}>
              <Input
                label="Barcode"
                placeholder="Scan or enter barcode"
                value={barcode}
                onChangeText={setBarcode}
                containerStyle={{ flex: 1 }}
                editable={!saving}
              />
              <Input
                label="Low Stock Alert"
                placeholder="5"
                value={minStockLevel}
                onChangeText={(txt) => setMinStockLevel(sanitizeDecimalInputText(txt, 3))}
                keyboardType="decimal-pad"
                containerStyle={{ flex: 1 }}
                error={errors.min_stock_level}
                editable={!saving}
              />
            </View>
            <Input
              label="SKU (Optional)"
              placeholder="e.g. SALT-1KG"
              value={sku}
              onChangeText={setSku}
              editable={!saving}
            />
            <Text style={[styles.label, { color: colors.textSecondary }]}>GST Rate (%)</Text>
            <View style={[styles.chipRow, { flexWrap: 'wrap' }]}>
              {GST_RATES.map((rate) => {
                const selected = gstRate === rate;
                return (
                  <Pressable
                    key={rate}
                    onPress={() => setGstRate(rate)}
                    disabled={saving}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: selected ? colors.primarySoft : colors.surfaceMuted,
                        borderColor: selected ? colors.primary : colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: '600',
                        color: selected ? colors.primary : colors.textSecondary,
                      }}
                    >
                      {rate}%
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}
      </KeyboardAwareScrollView>

      <View style={[styles.footerRow, { borderTopColor: colors.border }]}>
        <Button
          title={t('cancel')}
          variant="outline"
          onPress={handleClose}
          disabled={saving}
          style={{ flex: 1 }}
        />
        <Button
          title={t('saveAndAddToBill')}
          onPress={handleSave}
          loading={saving}
          disabled={saving || Boolean(activeDuplicateMatch)}
          style={{ flex: 1.5 }}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: {
    borderTopLeftRadius: Radii.xl,
    borderTopRightRadius: Radii.xl,
    borderWidth: 1,
    borderBottomWidth: 0,
    maxHeight: '92%',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm + 4,
    borderBottomWidth: 1,
  },
  headerIcon: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    padding: Spacing.md,
  },
  twoCol: {
    flexDirection: 'row',
    gap: 10,
  },
  label: {
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 6,
  },
  chipRow: {
    flexDirection: 'row',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: Radii.pill,
    borderWidth: 1,
  },
  alertBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
    marginBottom: 12,
  },
  dupBox: {
    padding: 12,
    borderRadius: Radii.md,
    borderWidth: 1,
    marginBottom: 12,
  },
  optionalToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
    padding: Spacing.md,
    borderTopWidth: 1,
  },
});
