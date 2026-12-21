import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { ArrowDownLeft, ArrowUpRight, BookOpen, MessageCircle, Plus, X } from 'lucide-react-native';
import React, { useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { UdhaarJamaModal } from '@/components/khata/UdhaarJamaModal';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { SubscriptionStatusBanner } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { SearchBar } from '@/components/ui/SearchBar';
import { StaffAccessDeniedScreen } from '@/components/ui/ShopRouteGuard';
import { ListSkeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { listCustomers } from '@/database/repositories/customerRepo';
import {
  addCustomerKhataEntry,
  addSupplierKhataEntry,
  getKhataTotals,
} from '@/database/repositories/khataRepo';
import { listSuppliers } from '@/database/repositories/supplierRepo';
import { formatMoney } from '@/features/finance/money';
import { khataEntrySchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useDebounce } from '@/hooks/useDebounce';
import { useTranslation } from '@/localization/i18n';
import { shareViaWhatsAppText } from '@/services/pdfService';
import { getShareOutcomeToast } from '@/services/shareService';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

type KhataTab = 'customers' | 'suppliers';

export default function KhataScreen() {
  const { colors } = useAppTheme();
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canAccessKhata = hasPermission('khata');
  const canManageSuppliers = hasPermission('purchases');
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const [tab, setTab] = useState<KhataTab>('customers');
  const activeTab: KhataTab = tab === 'suppliers' && !canManageSuppliers ? 'customers' : tab;
  const [search, setSearch] = useState('');
  const debounced = useDebounce(search, 160);

  const [entryModal, setEntryModal] = useState<{
    partyId: string;
    partyName: string;
    entryType: 'jama' | 'baaki';
  } | null>(null);
  const [jamaCustomer, setJamaCustomer] = useState<{
    id: string;
    name: string;
    phone: string | null;
    current_balance: number;
  } | null>(null);
  const [amountText, setAmountText] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [reminding, setReminding] = useState(false);

  const { data: totals } = useQuery({
    queryKey: ['khata-totals', business?.id],
    queryFn: () => getKhataTotals(business!.id),
    enabled: Boolean(business?.id),
  });

  const {
    data: customers = [],
    isLoading: loadingCust,
    refetch: refetchCust,
    isRefetching: refetchingCust,
  } = useQuery({
    queryKey: ['customers', business?.id, debounced],
    queryFn: () => listCustomers(business!.id, debounced),
    enabled: Boolean(business?.id) && tab === 'customers',
  });

  const {
    data: suppliers = [],
    isLoading: loadingSup,
    refetch: refetchSup,
    isRefetching: refetchingSup,
  } = useQuery({
    queryKey: ['suppliers', business?.id, debounced],
    queryFn: () => listSuppliers(business!.id, debounced),
    enabled: Boolean(business?.id) && activeTab === 'suppliers' && canManageSuppliers,
  });

  if (!canAccessKhata) {
    return <StaffAccessDeniedScreen requiredPermission="khata" title={t('khataTitle')} />;
  }

  const handleSaveEntry = async () => {
    if (!business || !entryModal) return;
    const parsed = khataEntrySchema.safeParse({
      entry_type: entryModal.entryType,
      amount: Number(amountText),
      entry_date: new Date().toISOString(),
      notes,
    });
    if (!parsed.success) {
      showToast('error', parsed.error.issues[0]?.message || 'Enter a valid amount');
      return;
    }

    setSaving(true);
    try {
      if (tab === 'customers') {
        await addCustomerKhataEntry({
          businessId: business.id,
          customerId: entryModal.partyId,
          entryType: parsed.data.entry_type,
          amount: parsed.data.amount,
          paymentMethod: 'cash',
          notes: parsed.data.notes,
        });
      } else {
        await addSupplierKhataEntry({
          businessId: business.id,
          supplierId: entryModal.partyId,
          entryType: parsed.data.entry_type,
          amount: parsed.data.amount,
          paymentMethod: 'cash',
          notes: parsed.data.notes,
        });
      }
      setEntryModal(null);
      setAmountText('');
      setNotes('');
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', 'Khata entry recorded');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to save entry');
    } finally {
      setSaving(false);
    }
  };

  const handleRemind = async (name: string, phone: string | null, balance: number) => {
    if (balance <= 0 || !business || reminding) return;
    setReminding(true);
    const msg = `Namaste ${name},\nReminder from *${business.name}*: your pending udhaar balance is *${formatMoney(balance, currency)}*. Please clear it at your convenience. Thank you!`;
    try {
      const outcome = await shareViaWhatsAppText(phone, msg);
      const toast = getShareOutcomeToast(outcome, 'Opened WhatsApp chat');
      if (toast) showToast(toast.type, toast.text);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not open WhatsApp');
    } finally {
      setReminding(false);
    }
  };

  const listData = activeTab === 'customers' ? customers : suppliers;
  const isLoading = activeTab === 'customers' ? loadingCust : loadingSup;

  return (
    <Screen
      title={t('khataTitle')}
      rightAction={
        activeTab === 'customers' || canManageSuppliers ? (
          <Pressable
            onPress={() => router.push(activeTab === 'customers' ? '/customers/form' : '/suppliers/form')}
            style={[styles.addBtn, { backgroundColor: colors.primary }]}
          >
            <Plus size={16} color="#FFFFFF" />
            <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>
              {activeTab === 'customers' ? 'Customer' : 'Supplier'}
            </Text>
          </Pressable>
        ) : undefined
      }
      keyboardSafe={false}
    >
      <View style={{ paddingHorizontal: Spacing.md, paddingTop: Spacing.sm }}>
        <SubscriptionStatusBanner />
      </View>
      {/* Summary Cards */}
      <View style={styles.summaryRow}>
        <Card style={{ flex: 1, padding: 12 }}>
          <View style={styles.sumHead}>
            <Text style={{ fontSize: 11, fontWeight: '600', color: colors.textMuted }}>
              {t('youWillGet')}
            </Text>
            <ArrowDownLeft size={14} color={colors.success} />
          </View>
          <Text style={[styles.sumVal, { color: colors.success }]}>
            {formatMoney(totals?.totalCustomerReceivable ?? 0, currency)}
          </Text>
        </Card>
        <Card style={{ flex: 1, padding: 12 }}>
          <View style={styles.sumHead}>
            <Text style={{ fontSize: 11, fontWeight: '600', color: colors.textMuted }}>
              {t('youWillGive')}
            </Text>
            <ArrowUpRight size={14} color={colors.danger} />
          </View>
          <Text style={[styles.sumVal, { color: canManageSuppliers ? colors.danger : colors.textMuted }]}>
            {canManageSuppliers ? formatMoney(totals?.totalSupplierPayable ?? 0, currency) : 'Restricted'}
          </Text>
        </Card>
      </View>

      {/* Segmented Switch */}
      <View style={styles.controls}>
        <View style={[styles.segBox, { backgroundColor: colors.surfaceMuted, borderColor: colors.border }]}>
          <Pressable
            onPress={() => setTab('customers')}
            style={[
              styles.segBtn,
              activeTab === 'customers' ? { backgroundColor: colors.surface } : undefined,
            ]}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: '600',
                color: activeTab === 'customers' ? colors.primary : colors.textSecondary,
              }}
            >
              {t('customersTab')}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => {
              if (!canManageSuppliers) {
                showToast('error', `Access restricted for ${activeStaff?.role ?? 'staff'} role`);
                return;
              }
              setTab('suppliers');
            }}
            style={[
              styles.segBtn,
              activeTab === 'suppliers' ? { backgroundColor: colors.surface } : undefined,
            ]}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: '600',
                color: activeTab === 'suppliers' ? colors.primary : colors.textSecondary,
              }}
            >
              {t('suppliersTab')}
            </Text>
          </Pressable>
        </View>

        <SearchBar
          value={search}
          onChangeText={setSearch}
          placeholder={`Search ${tab}...`}
        />
      </View>

      {isLoading ? (
        <ListSkeleton />
      ) : (
        <FlatList
          data={listData}
          keyExtractor={(item) => item.id}
          refreshControl={
            <RefreshControl
              refreshing={tab === 'customers' ? refetchingCust : refetchingSup}
              onRefresh={() => {
                if (tab === 'customers') void refetchCust();
                else void refetchSup();
              }}
            />
          }
          contentContainerStyle={{ padding: Spacing.md, gap: 8, paddingBottom: 30 }}
          ListEmptyComponent={
            <EmptyState
              icon={<BookOpen size={26} color={colors.textMuted} />}
              title={`No ${tab} yet`}
              description={`Add ${tab} to manage udhaar (jama/baaki) entries and automatic ledger balances.`}
              actionLabel={`Add ${tab === 'customers' ? 'Customer' : 'Supplier'}`}
              onAction={() =>
                router.push(tab === 'customers' ? '/customers/form' : '/suppliers/form')
              }
            />
          }
          renderItem={({ item }) => {
            const isCustomer = tab === 'customers';
            const balance = item.current_balance;
            const balColor =
              balance === 0
                ? colors.textMuted
                : isCustomer
                  ? balance > 0
                    ? colors.success
                    : colors.info
                  : balance > 0
                    ? colors.danger
                    : colors.success;

            return (
              <Card
                onPress={() =>
                  router.push(isCustomer ? `/customers/${item.id}` : `/suppliers/${item.id}`)
                }
                style={{ padding: 13 }}
              >
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <Text style={[Typography.bodyMedium, { fontWeight: '600', color: colors.textPrimary }]}>
                      {item.name}
                    </Text>
                    <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                      {item.phone || 'No phone number'}
                    </Text>
                  </View>
                  <View style={{ alignItems: 'flex-end' }}>
                    <Text style={{ fontSize: 15, fontWeight: '700', color: balColor }}>
                      {formatMoney(Math.abs(balance), currency)}
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.textMuted }}>
                      {balance === 0
                        ? t('settled')
                        : isCustomer
                          ? balance > 0
                            ? 'Due'
                            : 'Advance'
                          : balance > 0
                            ? 'Payable'
                            : 'Advance'}
                    </Text>
                  </View>
                </View>

                <View style={[styles.actionStrip, { borderTopColor: colors.border }]}>
                  <Pressable
                    onPress={() => {
                      if (isCustomer) {
                        setJamaCustomer({
                          id: item.id,
                          name: item.name,
                          phone: item.phone,
                          current_balance: balance,
                        });
                      } else {
                        setAmountText('');
                        setNotes('');
                        setEntryModal({ partyId: item.id, partyName: item.name, entryType: 'jama' });
                      }
                    }}
                    style={[styles.miniBtn, { backgroundColor: colors.successSoft }]}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '600', color: colors.success }}>
                      + {t('jama')}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      setAmountText('');
                      setNotes('');
                      setEntryModal({ partyId: item.id, partyName: item.name, entryType: 'baaki' });
                    }}
                    style={[styles.miniBtn, { backgroundColor: colors.dangerSoft }]}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '600', color: colors.danger }}>
                      + {t('baaki')}
                    </Text>
                  </Pressable>
                  {isCustomer && balance > 0 ? (
                    <Pressable
                      onPress={() => handleRemind(item.name, item.phone, balance)}
                      style={[styles.miniBtn, { backgroundColor: colors.primarySoft }]}
                    >
                      <MessageCircle size={13} color={colors.primary} />
                      <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>
                        {t('sendReminder')}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </Card>
            );
          }}
        />
      )}

      <KeyboardSafeModal
        visible={Boolean(entryModal)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setEntryModal(null)}
      >
        <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border, maxHeight: '85%' }]}>
          <KeyboardAwareScrollView>
            <View style={styles.rowBetween}>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                {entryModal?.entryType === 'jama' ? 'Record Jama (Payment)' : 'Record Baaki (Credit)'}
              </Text>
              <Pressable onPress={() => setEntryModal(null)} hitSlop={8}>
                <X size={20} color={colors.textMuted} />
              </Pressable>
            </View>
            <Text style={{ fontSize: 13, color: colors.textSecondary, marginTop: 4, marginBottom: 14 }}>
              {entryModal?.partyName}
            </Text>

            <Input
              label="Amount *"
              placeholder="0.00"
              value={amountText}
              onChangeText={setAmountText}
              keyboardType="decimal-pad"
              autoFocus
            />
            <Input
              label="Notes (Optional)"
              placeholder="e.g. Cash received / Goods on credit"
              value={notes}
              onChangeText={setNotes}
            />
            <Button
              title={entryModal?.entryType === 'jama' ? 'Save Jama Entry' : 'Save Baaki Entry'}
              onPress={handleSaveEntry}
              loading={saving}
              fullWidth
            />
          </KeyboardAwareScrollView>
        </View>
      </KeyboardSafeModal>

      <UdhaarJamaModal
        visible={Boolean(jamaCustomer)}
        customer={jamaCustomer}
        onClose={() => setJamaCustomer(null)}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: Radii.md,
  },
  summaryRow: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: Spacing.md,
    paddingTop: Spacing.sm,
  },
  sumHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sumVal: {
    fontSize: 17,
    fontWeight: '700',
    marginTop: 4,
  },
  controls: {
    paddingHorizontal: Spacing.md,
    paddingTop: Spacing.sm,
    gap: 10,
  },
  segBox: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  segBtn: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 7,
    borderRadius: 7,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  actionStrip: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 10,
    paddingTop: 10,
    borderTopWidth: 1,
  },
  miniBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: Radii.sm,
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
