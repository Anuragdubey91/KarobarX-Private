import { useQueryClient } from '@tanstack/react-query';
import * as ImagePicker from 'expo-image-picker';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { ImagePlus, Mic, ScanBarcode } from 'lucide-react-native';
import React, { useCallback, useEffect, useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { PaidModuleGate, useShopEntitlementGuard } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { VoiceModal } from '@/components/ui/VoiceModal';
import { DEFAULT_PRODUCT_CATEGORIES, GST_RATES, PRODUCT_UNITS } from '@/constants/categories';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { getProductById, saveProduct } from '@/database/repositories/productRepo';
import { productSchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useScannerStore } from '@/stores/scannerStore';
import { useToastStore } from '@/stores/toastStore';
import { parseNumericDraft, sanitizeDecimalInputText } from '@/utils/quantity';

export default function ProductFormScreen() {
  const { colors } = useAppTheme();
  const { isLocked, isSuspended, canUsePaidModules } = useShopEntitlementGuard();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const businessSettings = useAuthStore((s) => s.businessSettings);
  const showToast = useToastStore((s) => s.show);

  const setLastScannedBarcode = useScannerStore((s) => s.setLastScannedBarcode);

  const [name, setName] = useState('');
  const [sku, setSku] = useState('');
  const [barcode, setBarcode] = useState('');
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [categoryName, setCategoryName] = useState<string>(DEFAULT_PRODUCT_CATEGORIES[0]);
  const [unit, setUnit] = useState<string>(PRODUCT_UNITS[0]);
  const [purchasePrice, setPurchasePrice] = useState('');
  const [sellingPrice, setSellingPrice] = useState('');
  const [gstRate, setGstRate] = useState<number>(businessSettings?.default_gst_rate ?? 0);
  const [openingStock, setOpeningStock] = useState('0');
  const [minStockLevel, setMinStockLevel] = useState('5');
  const [expiryDate, setExpiryDate] = useState('');
  const [description, setDescription] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'inventory',
    title: 'Product Management',
  });

  const isEdit = Boolean(id);

  useEffect(() => {
    if (!id) return;
    getProductById(id).then((prod) => {
      if (!prod) return;
      setName(prod.name);
      setSku(prod.sku ?? '');
      setBarcode(prod.barcode ?? '');
      setImageUrl(prod.image_url);
      setCategoryName(prod.category_name);
      setUnit(prod.unit);
      setPurchasePrice(String(prod.purchase_price));
      setSellingPrice(String(prod.selling_price));
      setGstRate(prod.gst_rate);
      setOpeningStock(String(prod.opening_stock));
      setMinStockLevel(String(prod.min_stock_level));
      setExpiryDate(prod.expiry_date ?? '');
      setDescription(prod.description ?? '');
    });
  }, [id]);

  useFocusEffect(
    useCallback(() => {
      const code = useScannerStore.getState().lastScannedBarcode;
      if (code) {
        setBarcode(code);
        setLastScannedBarcode(null);
      }
    }, [setLastScannedBarcode]),
  );

  const pickImage = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: true,
      quality: 0.6,
    });
    if (!res.canceled && res.assets[0]) {
      setImageUrl(res.assets[0].uri);
    }
  };

  const handleSave = async () => {
    if (!business) return;
    const buyParsed = parseNumericDraft(purchasePrice, {
      min: 0,
      maxDecimals: 2,
      allowTrailingDot: true,
    });
    const sellParsed = parseNumericDraft(sellingPrice, {
      min: 0,
      maxDecimals: 2,
      allowTrailingDot: true,
    });
    const openingParsed =
      openingStock.trim() === ''
        ? { valid: true, value: 0 }
        : parseNumericDraft(openingStock, { min: 0, maxDecimals: 3, allowTrailingDot: true });
    const minStockParsed =
      minStockLevel.trim() === ''
        ? { valid: true, value: 0 }
        : parseNumericDraft(minStockLevel, { min: 0, maxDecimals: 3, allowTrailingDot: true });

    const preErrors: Record<string, string> = {};
    if (!buyParsed.valid || buyParsed.value === null) {
      preErrors.purchase_price = 'Enter a valid purchase price';
    }
    if (!sellParsed.valid || sellParsed.value === null) {
      preErrors.selling_price = 'Enter a valid selling price';
    }
    if (!openingParsed.valid || openingParsed.value === null) {
      preErrors.opening_stock = 'Enter a valid opening stock';
    }
    if (!minStockParsed.valid || minStockParsed.value === null) {
      preErrors.min_stock_level = 'Enter a valid low stock level';
    }
    if (Object.keys(preErrors).length > 0) {
      setErrors(preErrors);
      showToast('error', 'Check product fields');
      return;
    }

    const parsed = productSchema.safeParse({
      name,
      sku,
      barcode,
      category_name: categoryName,
      unit,
      purchase_price: buyParsed.value,
      selling_price: sellParsed.value,
      gst_rate: gstRate,
      opening_stock: openingParsed.value,
      min_stock_level: minStockParsed.value,
      expiry_date: expiryDate.trim() || undefined,
      description,
    });

    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const k = String(issue.path[0] ?? '');
        if (k && !next[k]) next[k] = issue.message;
      }
      setErrors(next);
      showToast('error', 'Check product fields');
      return;
    }

    setErrors({});
    setSaving(true);
    try {
      await saveProduct({
        id,
        business_id: business.id,
        image_url: imageUrl,
        ...parsed.data,
      });
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', isEdit ? 'Product updated' : 'Product added');
      router.back();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to save product');
    } finally {
      setSaving(false);
    }
  };

  if (routeGuard.blocked) return routeGuard.fallback;

  if (isLocked || isSuspended || !canUsePaidModules) {
    return <PaidModuleGate moduleTitle="Product Management" requiredPermission="inventory">{null}</PaidModuleGate>;
  }

  return (
    <Screen
      title={isEdit ? 'Edit Product' : 'Add Product'}
      showBack
      rightAction={
        <Pressable
          onPress={() => setVoiceOpen(true)}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
            paddingHorizontal: 9,
            paddingVertical: 6,
            borderRadius: Radii.md,
            backgroundColor: colors.primarySoft,
          }}
        >
          <Mic size={14} color={colors.primary} />
          <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>Voice</Text>
        </Pressable>
      }
    >
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Card style={styles.section}>
          <Pressable
            onPress={pickImage}
            style={[
              styles.imageBox,
              { backgroundColor: colors.surfaceMuted, borderColor: colors.borderStrong },
            ]}
          >
            {imageUrl ? (
              <Image source={{ uri: imageUrl }} style={styles.previewImg} />
            ) : (
              <View style={{ alignItems: 'center', gap: 6 }}>
                <ImagePlus size={22} color={colors.textMuted} />
                <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textMuted }}>
                  Attach Product Image (Optional)
                </Text>
              </View>
            )}
          </Pressable>

          <Input
            label="Product Name *"
            placeholder="e.g. Tata Salt 1kg"
            value={name}
            onChangeText={setName}
            error={errors.name}
          />

          <View style={styles.twoCol}>
            <Input
              label="SKU"
              placeholder="SALT-1KG"
              value={sku}
              onChangeText={setSku}
              containerStyle={{ flex: 1 }}
            />
            <Input
              label="Barcode"
              placeholder="890105..."
              value={barcode}
              onChangeText={setBarcode}
              containerStyle={{ flex: 1.4 }}
              rightElement={
                <Pressable
                  onPress={() =>
                    router.push({ pathname: '/products/scanner', params: { mode: 'fill' } })
                  }
                  hitSlop={8}
                >
                  <ScanBarcode size={18} color={colors.primary} />
                </Pressable>
              }
            />
          </View>

          <Text style={[styles.label, { color: colors.textSecondary }]}>Category</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
            <View style={styles.chipRow}>
              {DEFAULT_PRODUCT_CATEGORIES.map((cat) => {
                const selected = categoryName === cat;
                return (
                  <Pressable
                    key={cat}
                    onPress={() => setCategoryName(cat)}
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

          <Text style={[styles.label, { color: colors.textSecondary }]}>Unit</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
            <View style={styles.chipRow}>
              {PRODUCT_UNITS.map((u) => {
                const selected = unit === u;
                return (
                  <Pressable
                    key={u}
                    onPress={() => setUnit(u)}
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
                      {u}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>
        </Card>

        <Card style={styles.section}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 10 }]}>
            Pricing & Stock
          </Text>
          <View style={styles.twoCol}>
            <Input
              label="Purchase Price *"
              placeholder="0.00"
              value={purchasePrice}
              onChangeText={(txt) => setPurchasePrice(sanitizeDecimalInputText(txt, 2))}
              keyboardType="decimal-pad"
              containerStyle={{ flex: 1 }}
              error={errors.purchase_price}
            />
            <Input
              label="Selling Price *"
              placeholder="0.00"
              value={sellingPrice}
              onChangeText={(txt) => setSellingPrice(sanitizeDecimalInputText(txt, 2))}
              keyboardType="decimal-pad"
              containerStyle={{ flex: 1 }}
              error={errors.selling_price}
            />
          </View>

          <Text style={[styles.label, { color: colors.textSecondary }]}>GST Tax Rate (%)</Text>
          <View style={[styles.chipRow, { marginBottom: 12 }]}>
            {GST_RATES.map((rate) => {
              const selected = gstRate === rate;
              return (
                <Pressable
                  key={rate}
                  onPress={() => setGstRate(rate)}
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

          <View style={styles.twoCol}>
            {!isEdit ? (
              <Input
                label="Opening Stock"
                placeholder="0"
                value={openingStock}
                onChangeText={(txt) => setOpeningStock(sanitizeDecimalInputText(txt, 3))}
                keyboardType="decimal-pad"
                containerStyle={{ flex: 1 }}
                error={errors.opening_stock}
              />
            ) : null}
            <Input
              label="Low Stock Alert Level"
              placeholder="5"
              value={minStockLevel}
              onChangeText={(txt) => setMinStockLevel(sanitizeDecimalInputText(txt, 3))}
              keyboardType="decimal-pad"
              containerStyle={{ flex: 1 }}
              error={errors.min_stock_level}
            />
          </View>

          <Input
            label="Expiry Date (Optional, YYYY-MM-DD)"
            placeholder="e.g. 2027-06-30"
            value={expiryDate}
            onChangeText={setExpiryDate}
            error={errors.expiry_date}
          />

          <Input
            label="Description (Optional)"
            placeholder="Shelf location, brand, notes..."
            value={description}
            onChangeText={setDescription}
            multiline
          />
        </Card>

        <Button
          title={isEdit ? 'Save Changes' : 'Save Product'}
          onPress={handleSave}
          loading={saving}
          size="lg"
          fullWidth
        />
      </KeyboardAwareScrollView>

      <VoiceModal
        visible={voiceOpen}
        mode="product"
        title="Voice Product Entry"
        onClose={() => setVoiceOpen(false)}
        onConfirm={({ product }) => {
          if (!product) return;
          if (product.name) setName(product.name);
          if (product.sellingPrice !== undefined) setSellingPrice(String(product.sellingPrice));
          if (product.purchasePrice !== undefined) setPurchasePrice(String(product.purchasePrice));
          if (product.quantity !== undefined && !isEdit) setOpeningStock(String(product.quantity));
          if (product.unit) setUnit(product.unit);
          showToast('success', 'Voice details populated — review & save');
        }}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: Spacing.md,
    paddingBottom: 40,
  },
  section: {
    marginBottom: Spacing.md,
  },
  imageBox: {
    height: 110,
    borderRadius: Radii.md,
    borderWidth: 1,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: Spacing.md,
    overflow: 'hidden',
  },
  previewImg: {
    width: '100%',
    height: '100%',
    resizeMode: 'cover',
  },
  twoCol: {
    flexDirection: 'row',
    gap: 10,
  },
  label: {
    ...Typography.caption,
    marginBottom: 6,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
});
