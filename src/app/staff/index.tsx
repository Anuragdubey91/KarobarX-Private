import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { Activity, KeyRound, Lock, Plus, ShieldCheck, Users } from 'lucide-react-native';
import React from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Switch, Text, View } from 'react-native';
import { OwnerUnlockCard } from '@/components/staff/OwnerUnlockCard';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { PaidModuleGate, useShopEntitlementGuard } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { ShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { ListSkeleton } from '@/components/ui/Skeleton';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  listStaffMembers,
  parseStaffPermissions,
  saveStaffMember,
} from '@/database/repositories/staffRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { StaffMember } from '@/types/database';

export default function StaffListScreen() {
  const { colors } = useAppTheme();
  const { isLocked, isSuspended, canUsePaidModules } = useShopEntitlementGuard();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canManageStaff = hasPermission('settings') && activeStaff === null;
  const showToast = useToastStore((s) => s.show);

  const {
    data: staffList = [],
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ['staff-members', business?.id],
    queryFn: () => listStaffMembers(business!.id),
    enabled: Boolean(business?.id),
  });

  const handleToggleActive = async (member: StaffMember) => {
    if (!business) return;
    try {
      await saveStaffMember({
        id: member.id,
        businessId: business.id,
        name: member.name,
        phone: member.phone,
        email: member.email,
        role: member.role,
        permissions: parseStaffPermissions(member.permissions_json, member.role),
        isActive: !member.is_active,
      });
      queryClient.invalidateQueries({ queryKey: ['staff-members', business.id] });
      syncNow(business.id).catch(() => undefined);
      showToast('success', `${member.name} ${member.is_active ? 'disabled' : 'enabled'}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Update failed');
    }
  };

  if (isLocked || isSuspended || !canUsePaidModules) {
    return (
      <ShopRouteGuard requiredPermission="owner_only" title="Staff & Access">
        <PaidModuleGate moduleTitle="Staff & Access">{null}</PaidModuleGate>
      </ShopRouteGuard>
    );
  }

  if (!canManageStaff && activeStaff) {
    return (
      <ShopRouteGuard title="Staff & Permissions">
        <Screen title="Staff & Permissions" showBack keyboardSafe={false}>
          <View style={{ padding: Spacing.md, gap: 14 }}>
            <EmptyState
              icon={<Lock size={26} color={colors.danger} />}
              title="Owner Access Required"
              description={`Currently signed in as ${activeStaff.name} (${activeStaff.role}). Authenticate as Owner to manage staff & permissions.`}
            />
            <OwnerUnlockCard />
          </View>
        </Screen>
      </ShopRouteGuard>
    );
  }

  return (
    <ShopRouteGuard requiredPermission="owner_only" title="Staff & Access">
      <Screen
      title="Staff & Access"
      subtitle="Roles, PIN login & audit logs"
      showBack
      keyboardSafe={false}
      rightAction={
        <Pressable
          onPress={() => router.push('/staff/form')}
          style={[styles.addBtn, { backgroundColor: colors.primary }]}
        >
          <Plus size={15} color="#FFFFFF" />
          <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>Add Staff</Text>
        </Pressable>
      }
    >
      <View style={{ flexDirection: 'row', gap: 8, paddingHorizontal: Spacing.md, paddingTop: Spacing.sm }}>
        <Button
          title="Staff PIN Switch"
          variant="secondary"
          size="sm"
          icon={<KeyRound size={14} color={colors.primary} />}
          onPress={() => router.push('/staff/login')}
          style={{ flex: 1 }}
        />
        <Button
          title="Activity & Sales"
          variant="outline"
          size="sm"
          icon={<Activity size={14} color={colors.textPrimary} />}
          onPress={() => router.push('/staff/activity')}
          style={{ flex: 1 }}
        />
      </View>

      {isLoading ? (
        <ListSkeleton />
      ) : (
        <FlatList
          data={staffList}
          keyExtractor={(s) => s.id}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}
          contentContainerStyle={{ padding: Spacing.md, gap: 8, paddingBottom: 32 }}
          ListHeaderComponent={
            <Card style={{ marginBottom: 4, backgroundColor: colors.primarySoft, borderColor: colors.primary }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <ShieldCheck size={20} color={colors.primary} />
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                    Owner: {business?.owner_name}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.textSecondary }}>
                    Full unrestricted permissions • Add Cashiers or Managers with PIN access
                  </Text>
                </View>
              </View>
            </Card>
          }
          ListEmptyComponent={
            <EmptyState
              icon={<Users size={26} color={colors.textMuted} />}
              title="No staff added yet"
              description="Create Cashier or Manager profiles with custom permissions and 4–6 digit PIN sign-in."
              actionLabel="Add First Staff Member"
              onAction={() => router.push('/staff/form')}
            />
          }
          renderItem={({ item }) => (
            <Card
              onPress={() => router.push({ pathname: '/staff/form', params: { id: item.id } })}
              style={{ padding: 13 }}
            >
              <View style={styles.rowBetween}>
                <View style={{ flex: 1 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <Text style={[Typography.h3, { color: colors.textPrimary }]}>{item.name}</Text>
                    <Badge
                      label={item.role.toUpperCase()}
                      tone={item.role === 'manager' ? 'primary' : 'neutral'}
                    />
                  </View>
                  <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                    {item.phone || 'No phone'} • {item.is_active ? 'Active' : 'Disabled'}
                  </Text>
                </View>
                <Switch
                  value={item.is_active}
                  onValueChange={() => {
                    void handleToggleActive(item);
                  }}
                />
              </View>
            </Card>
          )}
        />
      )}
      </Screen>
    </ShopRouteGuard>
  );
}

const styles = StyleSheet.create({
  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: Radii.md,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
});
