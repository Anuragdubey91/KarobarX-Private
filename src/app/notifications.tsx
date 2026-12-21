import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { AlertTriangle, Bell, CheckCheck, IndianRupee } from 'lucide-react-native';
import React, { useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { ListSkeleton } from '@/components/ui/Skeleton';
import { Spacing, Typography } from '@/constants/theme';
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '@/database/repositories/notificationsRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import { refreshSyncCounters, syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { AppNotification } from '@/types/database';
import { formatDateTime } from '@/utils/date';

export default function NotificationsScreen() {
  const { colors } = useAppTheme();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const showToast = useToastStore((s) => s.show);
  const [markingAll, setMarkingAll] = useState(false);
  const routeGuard = useShopRouteGuard({ title: 'Notifications' });

  const {
    data: notifications = [],
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ['notifications', business?.id],
    queryFn: () => listNotifications(business!.id),
    enabled: Boolean(business?.id && !routeGuard.blocked),
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  const handleMarkSingleRead = async (item: AppNotification) => {
    if (!business || item.is_read) return;
    const changed = await markNotificationRead(item.id, business.id);
    if (!changed) return;
    queryClient.setQueryData<AppNotification[]>(
      ['notifications', business.id],
      (prev) => prev?.map((n) => (n.id === item.id ? { ...n, is_read: true } : n)) ?? [],
    );
    queryClient.setQueryData<number>(['notifications-unread', business.id], (prev) =>
      Math.max(0, (prev ?? 1) - 1),
    );
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['notifications', business.id] }),
      queryClient.invalidateQueries({ queryKey: ['notifications-unread', business.id] }),
      refreshSyncCounters(business.id),
    ]);
    syncNow(business.id).catch(() => undefined);
  };

  const handleMarkAll = async () => {
    if (!business || markingAll) return;
    setMarkingAll(true);
    try {
      const updatedCount = await markAllNotificationsRead(business.id);
      queryClient.setQueryData<AppNotification[]>(
        ['notifications', business.id],
        (prev) => prev?.map((n) => ({ ...n, is_read: true })) ?? [],
      );
      queryClient.setQueryData<number>(['notifications-unread', business.id], 0);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['notifications', business.id] }),
        queryClient.invalidateQueries({ queryKey: ['notifications-unread', business.id] }),
        refreshSyncCounters(business.id),
      ]);
      syncNow(business.id).catch(() => undefined);
      if (updatedCount > 0) {
        showToast('success', 'All notifications marked as read');
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to mark notifications as read');
    } finally {
      setMarkingAll(false);
    }
  };

  const handleRefresh = async () => {
    if (business?.id) {
      await syncNow(business.id).catch(() => undefined);
    }
    await refetch();
  };

  return (
    <Screen
      title="Alerts & Reminders"
      showBack
      rightAction={
        notifications.some((n) => !n.is_read) ? (
          <Pressable
            onPress={() => {
              void handleMarkAll();
            }}
            disabled={markingAll}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 4, opacity: markingAll ? 0.5 : 1 }}
          >
            <CheckCheck size={16} color={colors.primary} />
            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>Mark all read</Text>
          </Pressable>
        ) : null
      }
      keyboardSafe={false}
    >
      {isLoading ? (
        <ListSkeleton />
      ) : (
        <FlatList
          data={notifications}
          keyExtractor={(n) => n.id}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void handleRefresh(); }} />}
          contentContainerStyle={{ padding: Spacing.md, gap: 8, paddingBottom: 32 }}
          ListEmptyComponent={
            <EmptyState
              icon={<Bell size={26} color={colors.textMuted} />}
              title="All caught up"
              description="Low-stock warnings, out-of-stock alerts, and payment reminders will appear here."
            />
          }
          renderItem={({ item }) => {
            const isStock = item.type === 'low_stock' || item.type === 'out_of_stock';
            return (
              <Card
                onPress={async () => {
                  await handleMarkSingleRead(item);
                  if (item.entity_type === 'product' && item.entity_id) {
                    router.push(`/products/${item.entity_id}`);
                  } else if (item.entity_type === 'customer' && item.entity_id) {
                    router.push(`/customers/${item.entity_id}`);
                  }
                }}
                style={{
                  padding: 13,
                  borderColor: item.is_read ? colors.border : colors.primary,
                }}
              >
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  <View
                    style={[
                      styles.iconWrap,
                      { backgroundColor: isStock ? colors.warningSoft : colors.primarySoft },
                    ]}
                  >
                    {isStock ? (
                      <AlertTriangle size={16} color={colors.warning} />
                    ) : (
                      <IndianRupee size={16} color={colors.primary} />
                    )}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[Typography.bodyMedium, { fontWeight: item.is_read ? '500' : '700', color: colors.textPrimary }]}>
                      {item.title}
                    </Text>
                    <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 2 }}>
                      {item.body}
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 4 }}>
                      {formatDateTime(item.created_at)}
                    </Text>
                  </View>
                </View>
              </Card>
            );
          }}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  iconWrap: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
