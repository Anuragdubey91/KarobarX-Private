import { useQueryClient } from '@tanstack/react-query';
import * as ImagePicker from 'expo-image-picker';
import { router, useLocalSearchParams } from 'expo-router';
import { ImagePlus } from 'lucide-react-native';
import React, { useEffect, useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { PaidModuleGate, useShopEntitlementGuard } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { DEFAULT_EXPENSE_CATEGORIES } from '@/constants/categories';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { getExpenseById, saveExpense } from '@/database/repositories/expenseRepo';
import { expenseSchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { ExpensePaymentMethod } from '@/types/database';
import { toDateInputString } from '@/utils/date';

export default function ExpenseFormScreen() {
  const { colors } = useAppTheme();
  const { isLocked, isSuspended, canUsePaidModules } = useShopEntitlementGuard();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const showToast = useToastStore((s) => s.show);

  const [categoryName, setCategoryName] = useState<string>(DEFAULT_EXPENSE_CATEGORIES[0]);
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<ExpensePaymentMethod>('cash');
  const [expenseDate, setExpenseDate] = useState(toDateInputString());
  const [receiptUrl, setReceiptUrl] = useState<string | null>(null);
  const [notes, setNotes] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'reports',
    title: 'Expenses',
  });

  useEffect(() => {
    if (!id) return;
    getExpenseById(id).then((exp) => {
      if (!exp) return;
      setCategoryName(exp.category_name);
      setDescription(exp.description);
      setAmount(String(exp.amount));
      setPaymentMethod(exp.payment_method);
      setExpenseDate(exp.expense_date.slice(0, 10));
      setReceiptUrl(exp.receipt_url);
      setNotes(exp.notes ?? '');
    });
  }, [id]);

  const pickReceipt = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 0.6,
    });
    if (!res.canceled && res.assets[0]) {
      setReceiptUrl(res.assets[0].uri);
    }
  };

  const handleSave = async () => {
    if (!business) return;
    const iso = new Date(`${expenseDate}T12:00:00`).toISOString();
    const validDate = Number.isNaN(Date.parse(iso)) ? new Date().toISOString() : iso;

    const parsed = expenseSchema.safeParse({
      category_name: categoryName,
      description,
      amount: Number(amount),
      payment_method: paymentMethod,
      expense_date: validDate,
      notes,
    });

    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const k = String(issue.path[0] ?? '');
        if (k && !next[k]) next[k] = issue.message;
      }
      setErrors(next);
      return;
    }

    setErrors({});
    setSaving(true);
    try {
      await saveExpense({
        id,
        business_id: business.id,
        receipt_url: receiptUrl,
        ...parsed.data,
      });
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', id ? 'Expense updated' : 'Expense recorded');
      router.back();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to save expense');
    } finally {
      setSaving(false);
    }
  };

  if (routeGuard.blocked) return routeGuard.fallback;

  if (isLocked || isSuspended || !canUsePaidModules) {
    return <PaidModuleGate moduleTitle="Expenses" requiredPermission="reports">{null}</PaidModuleGate>;
  }

  return (
    <Screen title={id ? 'Edit Expense' : 'Add Expense'} showBack>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Card>
          <Text style={[Typography.caption, { color: colors.textSecondary, marginBottom: 6 }]}>
            Category
          </Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {DEFAULT_EXPENSE_CATEGORIES.map((cat) => {
                const active = categoryName === cat;
                return (
                  <Pressable
                    key={cat}
                    onPress={() => setCategoryName(cat)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                        borderColor: active ? colors.primary : colors.border,
                      },
                    ]}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '600', color: active ? colors.primary : colors.textSecondary }}>
                      {cat}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>

          <Input
            label="Description *"
            placeholder="e.g. Monthly shop electricity bill"
            value={description}
            onChangeText={setDescription}
            error={errors.description}
          />
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Input
              label="Amount *"
              placeholder="0.00"
              value={amount}
              onChangeText={setAmount}
              keyboardType="decimal-pad"
              containerStyle={{ flex: 1 }}
              error={errors.amount}
            />
            <Input
              label="Date (YYYY-MM-DD)"
              value={expenseDate}
              onChangeText={setExpenseDate}
              containerStyle={{ flex: 1 }}
            />
          </View>

          <Text style={[Typography.caption, { color: colors.textSecondary, marginBottom: 6 }]}>
            Payment Method
          </Text>
          <View style={{ flexDirection: 'row', gap: 8, marginBottom: 14 }}>
            {(['cash', 'upi', 'card', 'bank'] as const).map((pm) => (
              <Pressable
                key={pm}
                onPress={() => setPaymentMethod(pm)}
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

          <Pressable
            onPress={pickReceipt}
            style={[
              styles.receiptBox,
              { backgroundColor: colors.surfaceMuted, borderColor: colors.borderStrong },
            ]}
          >
            {receiptUrl ? (
              <Image source={{ uri: receiptUrl }} style={styles.receiptImg} />
            ) : (
              <View style={{ alignItems: 'center', gap: 6 }}>
                <ImagePlus size={20} color={colors.textMuted} />
                <Text style={{ fontSize: 12, color: colors.textMuted, fontWeight: '600' }}>
                  Attach Receipt Photo (Optional)
                </Text>
              </View>
            )}
          </Pressable>

          <Input label="Notes" value={notes} onChangeText={setNotes} multiline />

          <Button title={id ? 'Save Changes' : 'Save Expense'} onPress={handleSave} loading={saving} size="lg" fullWidth />
        </Card>
      </KeyboardAwareScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: Spacing.md, paddingBottom: 40 },
  chip: { paddingHorizontal: 11, paddingVertical: 7, borderRadius: Radii.md, borderWidth: 1 },
  receiptBox: {
    height: 100,
    borderRadius: Radii.md,
    borderWidth: 1,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
    overflow: 'hidden',
  },
  receiptImg: { width: '100%', height: '100%', resizeMode: 'cover' },
});
