import { useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import {
  AlertCircle,
  ArrowLeft,
  BarChart3,
  Calendar,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  ExternalLink,
  Package,
  ReceiptText,
  RefreshCw,
  ShoppingBag,
  TrendingUp,
  Users,
  Wallet,
  WifiOff,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Button } from '@/components/ui/Button';
import { Badge, Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { PaidModuleGate, useShopEntitlementGuard } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Skeleton } from '@/components/ui/Skeleton';
import { SyncStatusPill } from '@/components/ui/SyncStatusPill';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  getBusinessInsightCapabilities,
  getQuestionConfig,
  getTodayInsightsOverview,
  getVisibleInsightQuestions,
  INSIGHT_CATEGORIES,
  INSIGHT_DATE_FILTER_OPTIONS,
  type InsightCategoryId,
  type InsightDatePreset,
  runBusinessInsightQuery,
} from '@/services/insightsEngine';
import { syncNow } from '@/services/syncEngine';
import { OWNER_PERMISSIONS, useAuthStore } from '@/stores/authStore';
import { formatDateTime, toDateInputString } from '@/utils/date';

const CATEGORY_ICONS: Record<InsightCategoryId, typeof TrendingUp> = {
  sales_profit: TrendingUp,
  bills_payments: ReceiptText,
  inventory_products: Package,
  customers_udhaar: Users,
  purchases_suppliers: ShoppingBag,
  expenses: Wallet,
  business_reports: BarChart3,
};

export default function BusinessInsightsScreen() {
  const { colors } = useAppTheme();
  const { isLocked, isSuspended, canUsePaidModules } = useShopEntitlementGuard();
  const business = useAuthStore((s) => s.business);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const routeGuard = useShopRouteGuard({ title: 'Business Insights' });
  const syncState = useAuthStore((s) => s.syncState);
  const pendingSyncCount = useAuthStore((s) => s.pendingSyncCount);
  const lastSyncedAt = useAuthStore((s) => s.lastSyncedAt);

  const permissions = useMemo(
    () => (activeStaff && activeStaff.role !== 'owner' ? activeStaff.permissions : OWNER_PERMISSIONS),
    [activeStaff],
  );

  const [expandedCat, setExpandedCat] = useState<InsightCategoryId | null>('sales_profit');
  const [selectedQuestionId, setSelectedQuestionId] = useState<string | null>(null);
  const [datePreset, setDatePreset] = useState<InsightDatePreset>('today');
  const [customStartInput, setCustomStartInput] = useState(
    () => `${toDateInputString().slice(0, 8)}01`,
  );
  const [customEndInput, setCustomEndInput] = useState(() => toDateInputString());
  const [appliedCustom, setAppliedCustom] = useState<{ startDate: string; endDate: string }>(() => ({
    startDate: `${toDateInputString().slice(0, 8)}01`,
    endDate: toDateInputString(),
  }));

  const {
    data: capabilities,
    isLoading: loadingCaps,
    refetch: refetchCaps,
  } = useQuery({
    queryKey: ['insights-capabilities', business?.id],
    queryFn: () => getBusinessInsightCapabilities(business!.id),
    enabled: Boolean(business?.id),
  });

  const {
    data: overviewCards = [],
    isLoading: loadingOverview,
    isError: overviewError,
    error: overviewErrObj,
    refetch: refetchOverview,
    isRefetching,
  } = useQuery({
    queryKey: ['insights-overview', business?.id, activeStaff?.id],
    queryFn: () =>
      getTodayInsightsOverview({
        businessId: business!.id,
        activeStaff,
      }),
    enabled: Boolean(business?.id),
  });

  const selectedConfig = useMemo(
    () => (selectedQuestionId ? getQuestionConfig(selectedQuestionId) : undefined),
    [selectedQuestionId],
  );

  const {
    data: answer,
    isLoading: loadingAnswer,
    isError: answerError,
    error: answerErrObj,
    refetch: refetchAnswer,
  } = useQuery({
    queryKey: [
      'insights-answer',
      business?.id,
      activeStaff?.id,
      selectedQuestionId,
      datePreset,
      datePreset === 'custom' ? appliedCustom.startDate : '',
      datePreset === 'custom' ? appliedCustom.endDate : '',
    ],
    queryFn: () =>
      runBusinessInsightQuery({
        businessId: business!.id,
        questionId: selectedQuestionId!,
        datePreset,
        customRange: datePreset === 'custom' ? appliedCustom : undefined,
        activeStaff,
      }),
    enabled: Boolean(business?.id && selectedQuestionId),
  });

  const visibleQuestions = useMemo(() => {
    if (!capabilities) return [];
    return getVisibleInsightQuestions(capabilities, permissions);
  }, [capabilities, permissions]);

  const groupedCategories = useMemo(() => {
    return INSIGHT_CATEGORIES.map((cat) => ({
      ...cat,
      questions: visibleQuestions.filter((q) => q.category === cat.id),
    })).filter((g) => g.questions.length > 0);
  }, [visibleQuestions]);

  const handleSelectQuestion = (questionId: string) => {
    const cfg = getQuestionConfig(questionId);
    setDatePreset(cfg?.defaultDatePreset ?? 'today');
    setSelectedQuestionId(questionId);
  };

  const handleRefreshAll = async () => {
    if (business?.id) {
      await syncNow(business.id).catch(() => undefined);
    }
    await Promise.all([refetchCaps(), refetchOverview()]);
  };

  const resolveToneColor = (tone?: 'primary' | 'success' | 'warning' | 'danger' | 'info' | 'default') => {
    switch (tone) {
      case 'success':
        return colors.success;
      case 'warning':
        return colors.warning;
      case 'danger':
        return colors.danger;
      case 'info':
        return colors.info;
      case 'primary':
        return colors.primary;
      default:
        return colors.textPrimary;
    }
  };

  if (routeGuard.blocked) return routeGuard.fallback;

  if (isLocked || isSuspended || !canUsePaidModules) {
    return <PaidModuleGate moduleTitle="Business Insights">{null}</PaidModuleGate>;
  }

  return (
    <Screen
      title="Business Insights"
      subtitle="Understand your business performance."
      showBack
      rightAction={<SyncStatusPill />}
      keyboardSafe={false}
    >
      <ScrollView
        contentContainerStyle={styles.scroll}
        refreshControl={
          <RefreshControl refreshing={isRefetching} onRefresh={handleRefreshAll} />
        }
      >
        {/* Offline & Sync Status Notice */}
        <Card
          style={{
            marginBottom: Spacing.md,
            backgroundColor: syncState === 'offline' ? colors.warningSoft : colors.surface,
            borderColor: syncState === 'offline' ? colors.warning : colors.border,
          }}
        >
          <View style={styles.statusRow}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
              {syncState === 'offline' ? (
                <WifiOff size={16} color={colors.warning} />
              ) : (
                <Clock size={16} color={colors.primary} />
              )}
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textPrimary }}>
                  {syncState === 'offline'
                    ? 'Offline Mode — Showing Local Business Data'
                    : 'Live Local & Synced Business Data'}
                </Text>
                <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 1 }}>
                  {lastSyncedAt
                    ? `Last synced: ${formatDateTime(lastSyncedAt)}`
                    : 'Not synced with cloud yet'}
                  {pendingSyncCount > 0 ? ` • ${pendingSyncCount} pending upload` : ''}
                </Text>
              </View>
            </View>
            <Badge label="READ-ONLY" tone="neutral" />
          </View>
        </Card>

        {/* Section A: Today's Overview */}
        <View style={styles.sectionHeader}>
          <Text style={[Typography.h3, { color: colors.textPrimary }]}>Today&apos;s Overview</Text>
          <Pressable
            onPress={() => refetchOverview()}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}
          >
            <RefreshCw size={13} color={colors.primary} />
            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>Refresh</Text>
          </Pressable>
        </View>

        {loadingOverview ? (
          <View style={styles.grid}>
            <Skeleton height={86} style={styles.gridSkeleton} />
            <Skeleton height={86} style={styles.gridSkeleton} />
            <Skeleton height={86} style={styles.gridSkeleton} />
            <Skeleton height={86} style={styles.gridSkeleton} />
          </View>
        ) : overviewError ? (
          <Card style={{ marginBottom: Spacing.md, borderColor: colors.danger }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <AlertCircle size={18} color={colors.danger} />
              <Text style={{ fontSize: 13, color: colors.danger, flex: 1 }}>
                {overviewErrObj instanceof Error ? overviewErrObj.message : 'Unable to load overview.'}
              </Text>
            </View>
            <Button title="Retry" size="sm" variant="outline" onPress={() => refetchOverview()} />
          </Card>
        ) : overviewCards.length === 0 ? (
          <Card style={{ marginBottom: Spacing.md }}>
            <Text style={{ fontSize: 13, color: colors.textMuted }}>
              No overview cards are permitted for your current staff role.
            </Text>
          </Card>
        ) : (
          <View style={styles.grid}>
            {overviewCards.map((card) => (
              <Card
                key={card.id}
                onPress={() => handleSelectQuestion(card.questionId)}
                style={styles.overviewCard}
              >
                <Text style={{ fontSize: 11, fontWeight: '600', color: colors.textMuted }} numberOfLines={1}>
                  {card.label}
                </Text>
                <Text
                  style={{
                    fontSize: 17,
                    fontWeight: '800',
                    color: resolveToneColor(card.tone),
                    marginTop: 4,
                  }}
                  numberOfLines={1}
                >
                  {card.value}
                </Text>
                <Text style={{ fontSize: 11, color: colors.textSecondary, marginTop: 3 }} numberOfLines={1}>
                  {card.subtext}
                </Text>
              </Card>
            ))}
          </View>
        )}

        {/* Section B: Quick Questions */}
        <View style={[styles.sectionHeader, { marginTop: Spacing.md }]}>
          <Text style={[Typography.h3, { color: colors.textPrimary }]}>Quick Questions</Text>
          <Text style={{ fontSize: 12, color: colors.textMuted }}>
            {visibleQuestions.length} insights
          </Text>
        </View>

        {loadingCaps ? (
          <View style={{ gap: 10 }}>
            <Skeleton height={64} />
            <Skeleton height={64} />
            <Skeleton height={64} />
          </View>
        ) : groupedCategories.length === 0 ? (
          <EmptyState
            icon={<BarChart3 size={26} color={colors.textMuted} />}
            title="No insights available"
            description="Your current staff permissions restrict financial and operational insight views."
          />
        ) : (
          <View style={{ gap: 10 }}>
            {groupedCategories.map((group) => {
              const IconComp = CATEGORY_ICONS[group.id];
              const isOpen = expandedCat === group.id;
              return (
                <Card key={group.id} padded={false}>
                  <Pressable
                    onPress={() => setExpandedCat(isOpen ? null : group.id)}
                    style={styles.catHeader}
                  >
                    <View style={[styles.catIcon, { backgroundColor: colors.primarySoft }]}>
                      <IconComp size={18} color={colors.primary} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>
                        {group.title}
                      </Text>
                      <Text style={{ fontSize: 11, color: colors.textMuted }}>
                        {group.subtitle} • {group.questions.length} questions
                      </Text>
                    </View>
                    {isOpen ? (
                      <ChevronUp size={18} color={colors.textMuted} />
                    ) : (
                      <ChevronDown size={18} color={colors.textMuted} />
                    )}
                  </Pressable>

                  {isOpen ? (
                    <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
                      {group.questions.map((q, idx) => (
                        <Pressable
                          key={q.id}
                          onPress={() => handleSelectQuestion(q.id)}
                          style={[
                            styles.questionRow,
                            idx < group.questions.length - 1
                              ? { borderBottomWidth: 1, borderBottomColor: colors.border }
                              : undefined,
                          ]}
                        >
                          <Text
                            style={{
                              fontSize: 13,
                              fontWeight: '500',
                              color: colors.textPrimary,
                              flex: 1,
                              paddingRight: 8,
                            }}
                          >
                            {q.title}
                          </Text>
                          <ChevronRight size={16} color={colors.primary} />
                        </Pressable>
                      ))}
                    </View>
                  ) : null}
                </Card>
              );
            })}
          </View>
        )}
      </ScrollView>

      {/* Answer Detail Screen Modal */}
      <Modal
        visible={Boolean(selectedQuestionId)}
        animationType="slide"
        onRequestClose={() => setSelectedQuestionId(null)}
      >
        <Screen
          title="Insight Details"
          subtitle={selectedConfig?.title}
          rightAction={
            <Pressable
              onPress={() => setSelectedQuestionId(null)}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 4 }}
              hitSlop={10}
            >
              <ArrowLeft size={16} color={colors.primary} />
              <Text style={{ fontSize: 13, fontWeight: '600', color: colors.primary }}>Back</Text>
            </Pressable>
          }
          edges={['top', 'bottom', 'left', 'right']}
        >
          <KeyboardAwareScrollView contentContainerStyle={styles.scroll}>
            {/* Date Filter Bar */}
            {selectedConfig && selectedConfig.supportedDateFilters.length > 1 ? (
              <View style={{ marginBottom: Spacing.md }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                  <Calendar size={14} color={colors.textMuted} />
                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary }}>
                    Date Range
                  </Text>
                </View>
                <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    {INSIGHT_DATE_FILTER_OPTIONS.filter((opt) =>
                      selectedConfig.supportedDateFilters.includes(opt.key),
                    ).map((opt) => {
                      const active = datePreset === opt.key;
                      return (
                        <Pressable
                          key={opt.key}
                          onPress={() => setDatePreset(opt.key)}
                          style={[
                            styles.filterChip,
                            {
                              backgroundColor: active ? colors.primary : colors.surface,
                              borderColor: active ? colors.primary : colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: '600',
                              color: active ? '#FFFFFF' : colors.textSecondary,
                            }}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </ScrollView>

                {datePreset === 'custom' ? (
                  <Card style={{ marginTop: 10 }}>
                    <View style={{ flexDirection: 'row', gap: 8 }}>
                      <Input
                        label="From (YYYY-MM-DD)"
                        value={customStartInput}
                        onChangeText={setCustomStartInput}
                        placeholder="2026-12-01"
                        containerStyle={{ flex: 1, marginBottom: 0 }}
                      />
                      <Input
                        label="To (YYYY-MM-DD)"
                        value={customEndInput}
                        onChangeText={setCustomEndInput}
                        placeholder="2026-12-18"
                        containerStyle={{ flex: 1, marginBottom: 0 }}
                      />
                    </View>
                    <Button
                      title="Apply Custom Range"
                      size="sm"
                      variant="secondary"
                      onPress={() =>
                        setAppliedCustom({
                          startDate: customStartInput.trim(),
                          endDate: customEndInput.trim(),
                        })
                      }
                      style={{ marginTop: 10 }}
                      fullWidth
                    />
                  </Card>
                ) : null}
              </View>
            ) : null}

            {loadingAnswer ? (
              <View style={{ gap: 12 }}>
                <Skeleton height={130} />
                <Skeleton height={220} />
              </View>
            ) : answerError ? (
              <Card style={{ borderColor: colors.danger }}>
                <View style={{ flexDirection: 'row', gap: 10, marginBottom: 12 }}>
                  <AlertCircle size={18} color={colors.danger} />
                  <Text style={{ fontSize: 13, color: colors.danger, flex: 1 }}>
                    {answerErrObj instanceof Error ? answerErrObj.message : 'Query failed.'}
                  </Text>
                </View>
                <Button title="Retry Query" variant="outline" size="sm" onPress={() => refetchAnswer()} />
              </Card>
            ) : answer ? (
              <>
                {/* Main Answer Card */}
                <Card style={{ marginBottom: Spacing.md }}>
                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textMuted }}>
                    {answer.primaryLabel}
                  </Text>
                  <Text
                    style={{
                      fontSize: 28,
                      fontWeight: '800',
                      color: colors.primary,
                      marginTop: 4,
                    }}
                  >
                    {answer.primaryValue}
                  </Text>
                  {answer.subtitle ? (
                    <Text style={{ fontSize: 13, color: colors.textSecondary, marginTop: 4 }}>
                      {answer.subtitle}
                    </Text>
                  ) : null}
                  {answer.note ? (
                    <View
                      style={[
                        styles.noteBox,
                        { backgroundColor: colors.surfaceMuted, borderColor: colors.border },
                      ]}
                    >
                      <Text style={{ fontSize: 11, color: colors.textSecondary, lineHeight: 16 }}>
                        {answer.note}
                      </Text>
                    </View>
                  ) : null}

                  <View
                    style={[
                      styles.metaFooter,
                      { borderTopColor: colors.border },
                    ]}
                  >
                    <Text style={{ fontSize: 11, color: colors.textMuted }}>
                      Period: {answer.dateRange.label}
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                      Last updated: {formatDateTime(answer.generatedAt)}
                    </Text>
                  </View>
                </Card>

                {/* Breakdown or Empty State */}
                {!answer.hasData ? (
                  <EmptyState
                    icon={<BarChart3 size={24} color={colors.textMuted} />}
                    title="No records found"
                    description={answer.emptyMessage ?? 'No data available for the selected range.'}
                  />
                ) : answer.breakdown.length > 0 ? (
                  <Card style={{ marginBottom: Spacing.md }}>
                    <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
                      Breakdown
                    </Text>
                    {answer.breakdown.map((row, idx) => (
                      <View
                        key={`${row.label}-${idx}`}
                        style={[
                          styles.breakdownRow,
                          idx < answer.breakdown.length - 1
                            ? { borderBottomWidth: 1, borderBottomColor: colors.border }
                            : undefined,
                        ]}
                      >
                        <View style={{ flex: 1, paddingRight: 10 }}>
                          <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
                            {row.label}
                          </Text>
                          {row.subtitle ? (
                            <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                              {row.subtitle}
                            </Text>
                          ) : null}
                        </View>
                        <Text
                          style={{
                            fontSize: 14,
                            fontWeight: '700',
                            color: resolveToneColor(row.tone),
                          }}
                        >
                          {row.value}
                        </Text>
                      </View>
                    ))}
                  </Card>
                ) : null}

                <View style={{ gap: 8 }}>
                  {answer.detailReportRoute ? (
                    <Button
                      title="Open Detailed Report / Module"
                      variant="secondary"
                      icon={<ExternalLink size={15} color={colors.primary} />}
                      onPress={() => {
                        const route = answer.detailReportRoute;
                        setSelectedQuestionId(null);
                        router.push(route as never);
                      }}
                      fullWidth
                    />
                  ) : null}
                  <Button
                    title="Back to Business Insights"
                    variant="outline"
                    icon={<ArrowLeft size={15} color={colors.textPrimary} />}
                    onPress={() => setSelectedQuestionId(null)}
                    fullWidth
                  />
                </View>
              </>
            ) : null}
          </KeyboardAwareScrollView>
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
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  gridSkeleton: {
    width: '48.5%',
    borderRadius: Radii.lg,
  },
  overviewCard: {
    width: '48.4%',
    paddingVertical: 12,
    paddingHorizontal: 12,
  },
  catHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 13,
    gap: 12,
  },
  catIcon: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  questionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  filterChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: Radii.pill,
    borderWidth: 1,
  },
  noteBox: {
    marginTop: 10,
    padding: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  metaFooter: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
  },
  breakdownRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
  },
});
