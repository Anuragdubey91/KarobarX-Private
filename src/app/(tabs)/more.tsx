import { router } from 'expo-router';
import {
  BarChart3,
  Bell,
  ChevronRight,
  FileSpreadsheet,
  KeyRound,
  PackageCheck,
  ReceiptText,
  Settings,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Truck,
  Users,
  Wallet,
} from 'lucide-react-native';
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Badge, Card } from '@/components/ui/Card';
import { Screen } from '@/components/ui/Screen';
import { SyncStatusPill } from '@/components/ui/SyncStatusPill';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useTranslation } from '@/localization/i18n';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { StaffPermissions } from '@/types/database';

export default function MoreHubScreen() {
  const { colors } = useAppTheme();
  const { t } = useTranslation();
  const business = useAuthStore((s) => s.business);
  const user = useAuthStore((s) => s.user);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const showToast = useToastStore((s) => s.show);

  const navigateWithPerm = (route: string, perm?: keyof StaffPermissions) => {
    if (perm && !hasPermission(perm)) {
      showToast('error', `Access restricted for ${activeStaff?.role ?? 'staff'} role`);
      return;
    }
    router.push(route as never);
  };

  const sections: {
    title: string;
    items: {
      label: string;
      sub: string;
      icon: typeof ReceiptText;
      color: string;
      route: string;
      perm?: keyof StaffPermissions;
    }[];
  }[] = [
    {
      title: 'Transactions & Orders',
      items: [
        { label: t('salesHistory'), sub: 'Invoices, edits, returns & cancelled bills', icon: ReceiptText, color: colors.primary, route: '/sales', perm: 'pos' },
        { label: 'Quotations / Estimates', sub: 'Create proposals & convert to invoices', icon: FileSpreadsheet, color: colors.info, route: '/quotations', perm: 'quotations' },
        { label: 'Home Deliveries', sub: 'Track dispatch status & convert orders', icon: PackageCheck, color: colors.success, route: '/deliveries', perm: 'deliveries' },
        { label: t('purchases'), sub: 'Supplier bills & stock inward', icon: ShoppingBag, color: colors.info, route: '/purchases', perm: 'purchases' },
        { label: t('expenses'), sub: 'Daily & monthly shop expenses', icon: Wallet, color: colors.warning, route: '/expenses', perm: 'reports' },
      ],
    },
    {
      title: 'Parties & Team',
      items: [
        { label: t('customers'), sub: 'Customer directory & balances', icon: Users, color: colors.success, route: '/customers', perm: 'khata' },
        { label: t('suppliers'), sub: 'Vendor contacts & payables', icon: Truck, color: colors.textSecondary, route: '/suppliers', perm: 'purchases' },
        { label: 'Staff & Permissions', sub: 'Manage cashiers, managers & activity logs', icon: ShieldCheck, color: colors.primary, route: '/staff', perm: 'settings' },
        { label: 'Switch Operator (PIN)', sub: activeStaff ? `Active: ${activeStaff.name} (${activeStaff.role})` : 'Sign in with staff PIN or return to Owner', icon: KeyRound, color: colors.info, route: '/staff/login' },
      ],
    },
    {
      title: 'Insights & Tools',
      items: [
        { label: t('reports'), sub: 'P&L, collections, staff sales & exports', icon: BarChart3, color: colors.primary, route: '/reports', perm: 'reports' },
        { label: t('businessInsights'), sub: 'Understand your business performance', icon: Sparkles, color: colors.info, route: '/business-insights' },
        { label: t('notifications'), sub: 'Low stock, expiry & payment reminders', icon: Bell, color: colors.warning, route: '/notifications' },
        { label: t('settings'), sub: 'Business profile, invoice design, backup', icon: Settings, color: colors.textSecondary, route: '/settings', perm: 'settings' },
      ],
    },
  ];

  return (
    <Screen title={t('moreTitle')} rightAction={<SyncStatusPill />} keyboardSafe={false}>
      <ScrollView contentContainerStyle={styles.scroll}>
        <Card
          onPress={() => navigateWithPerm('/settings/business-profile', 'settings')}
          style={{ marginBottom: Spacing.md }}
        >
          <View style={styles.profileRow}>
            <View style={[styles.avatar, { backgroundColor: colors.primarySoft }]}>
              <Text style={{ fontSize: 18, fontWeight: '700', color: colors.primary }}>
                {(business?.name || 'K').slice(0, 1).toUpperCase()}
              </Text>
            </View>
            <View style={{ flex: 1 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text style={[Typography.h3, { color: colors.textPrimary }]}>{business?.name}</Text>
                <Badge
                  label={activeStaff ? activeStaff.role.toUpperCase() : 'OWNER'}
                  tone={activeStaff ? 'warning' : 'success'}
                />
              </View>
              <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                {activeStaff ? `Operator: ${activeStaff.name}` : `${business?.owner_name} • ${user?.email}`}
              </Text>
            </View>
            <ChevronRight size={18} color={colors.textMuted} />
          </View>
        </Card>

        {sections.map((section) => (
          <View key={section.title} style={{ marginBottom: Spacing.md }}>
            <Text style={[styles.secTitle, { color: colors.textMuted }]}>{section.title}</Text>
            <Card padded={false}>
              {section.items.map((item, idx) => {
                const Icon = item.icon;
                return (
                  <Pressable
                    key={item.route}
                    onPress={() => navigateWithPerm(item.route, item.perm)}
                    style={({ pressed }) => [
                      styles.menuRow,
                      idx < section.items.length - 1
                        ? { borderBottomWidth: 1, borderBottomColor: colors.border }
                        : undefined,
                      pressed ? { backgroundColor: colors.surfaceMuted } : undefined,
                    ]}
                  >
                    <View style={[styles.iconBox, { backgroundColor: colors.surfaceMuted }]}>
                      <Icon size={18} color={item.color} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={[Typography.bodyMedium, { fontWeight: '600', color: colors.textPrimary }]}>
                        {item.label}
                      </Text>
                      <Text style={{ fontSize: 12, color: colors.textMuted }}>{item.sub}</Text>
                    </View>
                    <ChevronRight size={17} color={colors.textMuted} />
                  </Pressable>
                );
              })}
            </Card>
          </View>
        ))}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: Spacing.md,
    paddingBottom: 32,
  },
  profileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  avatar: {
    width: 44,
    height: 44,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secTitle: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    marginBottom: 8,
    marginLeft: 4,
  },
  menuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 13,
    gap: 12,
  },
  iconBox: {
    width: 36,
    height: 36,
    borderRadius: Radii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
