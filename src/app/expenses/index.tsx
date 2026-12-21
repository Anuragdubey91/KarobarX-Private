import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { Plus, Trash2, Wallet } from 'lucide-react-native';
import React, { useState } from 'react';
import { FlatList, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Badge, Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { ListSkeleton } from '@/components/ui/Skeleton';
import { DEFAULT_EXPENSE_CATEGORIES } from '@/constants/categories';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  getExpenseSummary,
  listExpenses,
  softDeleteExpense,
} from '@/database/repositories/expenseRepo';
import { formatMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { formatShortDate } from '@/utils/date';

export default function ExpensesListScreen() {
  const { colors } = useAppTheme();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const [category, setCategory] = useState('All');
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'reports',
    title: 'Expenses',
  });

  const { data: summary } = useQuery({
    queryKey: ['expense-summary', business?.id],
    queryFn: () => getExpenseSummary(business!.id),
    enabled: Boolean(business?.id && !routeGuard.blocked),
  });

  const {
    data: expenses = [],
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ['expenses', business?.id, category],
    queryFn: () => listExpenses(business!.id, { category }),
    enabled: Boolean(business?.id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  const handleDelete = async () => {
    if (!business || !deleteId) return;
    setBusy(true);
    try {
      await softDeleteExpense(business.id, deleteId);
      setDeleteId(null);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', 'Expense deleted');
    } catch {
      showToast('error', 'Failed to delete expense');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      title="Expenses"
      showBack
      rightAction={
        <Pressable
          onPress={() => router.push('/expenses/form')}
          style={[styles.addBtn, { backgroundColor: colors.primary }]}
        >
          <Plus size={16} color="#FFFFFF" />
          <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>Add</Text>
        </Pressable>
      }
      keyboardSafe={false}
    >
      {/* Daily & Monthly Summary */}
      <View style={styles.summaryRow}>
        <Card style={{ flex: 1, padding: 12 }}>
          <Text style={{ fontSize: 11, fontWeight: '600', color: colors.textMuted }}>Today</Text>
          <Text style={{ fontSize: 16, fontWeight: '700', color: colors.textPrimary, marginTop: 3 }}>
            {formatMoney(summary?.todayTotal ?? 0, currency)}
          </Text>
        </Card>
        <Card style={{ flex: 1, padding: 12 }}>
          <Text style={{ fontSize: 11, fontWeight: '600', color: colors.textMuted }}>This Month</Text>
          <Text style={{ fontSize: 16, fontWeight: '700', color: colors.warning, marginTop: 3 }}>
            {formatMoney(summary?.monthlyTotal ?? 0, currency)}
          </Text>
        </Card>
      </View>

      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ maxHeight: 46, paddingHorizontal: Spacing.md }}>
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          {['All', ...DEFAULT_EXPENSE_CATEGORIES].map((cat) => {
            const active = category === cat;
            return (
              <Pressable
                key={cat}
                onPress={() => setCategory(cat)}
                style={[
                  styles.chip,
                  {
                    backgroundColor: active ? colors.primary : colors.surface,
                    borderColor: active ? colors.primary : colors.border,
                  },
                ]}
              >
                <Text style={{ fontSize: 12, fontWeight: '600', color: active ? '#FFFFFF' : colors.textSecondary }}>
                  {cat}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </ScrollView>

      {isLoading ? (
        <ListSkeleton />
      ) : (
        <FlatList
          data={expenses}
          keyExtractor={(e) => e.id}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}
          contentContainerStyle={{ padding: Spacing.md, gap: 8, paddingBottom: 32 }}
          ListEmptyComponent={
            <EmptyState
              icon={<Wallet size={26} color={colors.textMuted} />}
              title="No expenses recorded"
              description="Track shop rent, electricity, freight, and daily expenses for accurate net profit reports."
              actionLabel="Add Expense"
              onAction={() => router.push('/expenses/form')}
            />
          }
          renderItem={({ item }) => (
            <Card
              onPress={() => router.push({ pathname: '/expenses/form', params: { id: item.id } })}
              style={{ padding: 13 }}
            >
              <View style={styles.rowBetween}>
                <View style={{ flex: 1 }}>
                  <Text style={[Typography.bodyMedium, { fontWeight: '600', color: colors.textPrimary }]}>
                    {item.description}
                  </Text>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 }}>
                    <Badge label={item.category_name} tone="neutral" />
                    <Text style={{ fontSize: 11, color: colors.textMuted }}>
                      {formatShortDate(item.expense_date)} • {item.payment_method.toUpperCase()}
                    </Text>
                  </View>
                </View>

                <View style={{ alignItems: 'flex-end', gap: 6 }}>
                  <Text style={{ fontSize: 15, fontWeight: '700', color: colors.danger }}>
                    {formatMoney(item.amount, currency)}
                  </Text>
                  <Pressable onPress={() => setDeleteId(item.id)} hitSlop={8}>
                    <Trash2 size={14} color={colors.textMuted} />
                  </Pressable>
                </View>
              </View>
            </Card>
          )}
        />
      )}

      <ConfirmDialog
        visible={Boolean(deleteId)}
        title="Delete Expense?"
        message="This will remove the expense entry from your profit & expense reports."
        confirmLabel="Delete"
        destructive
        loading={busy}
        onConfirm={handleDelete}
        onCancel={() => setDeleteId(null)}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  addBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 11, paddingVertical: 7, borderRadius: Radii.md },
  summaryRow: { flexDirection: 'row', gap: 10, paddingHorizontal: Spacing.md, paddingVertical: Spacing.sm },
  chip: { paddingHorizontal: 11, paddingVertical: 6, borderRadius: Radii.pill, borderWidth: 1 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
});
