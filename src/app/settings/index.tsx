import { useQueryClient } from '@tanstack/react-query';
import { type Href, router } from 'expo-router';
import {
  ArrowLeftRight,
  Building2,
  Check,
  ChevronRight,
  DatabaseBackup,
  FileText,
  Info,
  LogOut,
  Palette,
  Plus,
  QrCode,
  RefreshCw,
  Shield,
  Trash2,
  X,
} from 'lucide-react-native';
import React, { useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Radii, Spacing, Typography, type ThemeMode } from '@/constants/theme';
import { listBusinessesByOwner } from '@/database/repositories/businessRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useTranslation } from '@/localization/i18n';
import {
  deleteAccountAndLocalData,
  logoutUser,
  switchActiveBusiness,
} from '@/services/authService';
import { scheduleLocalAlert } from '@/services/notificationService';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useToastStore } from '@/stores/toastStore';

export default function SettingsScreen() {
  const { colors } = useAppTheme();
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const showToast = useToastStore((s) => s.show);

  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);
  const pendingCount = useAuthStore((s) => s.pendingSyncCount);
  const lastSyncedAt = useAuthStore((s) => s.lastSyncedAt);

  const [switchModal, setSwitchModal] = useState(false);
  const [ownerBusinesses, setOwnerBusinesses] = useState<
    Awaited<ReturnType<typeof listBusinessesByOwner>>
  >([]);

  const language = useSettingsStore((s) => s.language);
  const themeMode = useSettingsStore((s) => s.themeMode);
  const lowStockAlerts = useSettingsStore((s) => s.lowStockAlerts);
  const paymentReminders = useSettingsStore((s) => s.paymentReminders);
  const backupReminders = useSettingsStore((s) => s.backupReminders);
  const setLanguage = useSettingsStore((s) => s.setLanguage);
  const setThemeMode = useSettingsStore((s) => s.setThemeMode);
  const setAlertPref = useSettingsStore((s) => s.setAlertPref);

  const [logoutConfirm, setLogoutConfirm] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'settings',
    title: 'Settings',
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  const handleSync = async () => {
    if (!business) return;
    const res = await syncNow(business.id, true);
    if (res.status === 'synced') {
      queryClient.invalidateQueries();
      showToast('success', `Synced (${res.pushed} sent, ${res.pulled} received)`);
    } else if (res.status === 'unconfigured') {
      showToast('info', 'Cloud sync inactive — configure Supabase credentials in .env');
    } else if (res.status === 'offline') {
      showToast('warning', 'Device is offline');
    } else {
      showToast('error', res.error || 'Sync issue');
    }
  };

  const handleOpenSwitcher = async () => {
    if (!user) return;
    const rows = await listBusinessesByOwner(user.id);
    setOwnerBusinesses(rows);
    setSwitchModal(true);
  };

  const handleSelectBusiness = async (targetId: string) => {
    try {
      await switchActiveBusiness(targetId);
      queryClient.invalidateQueries();
      setSwitchModal(false);
      showToast('success', 'Switched active business & UPI settings');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Switch failed');
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    try {
      await logoutUser();
      setLogoutConfirm(false);
      router.replace('/(auth)/login');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAccount = async () => {
    setBusy(true);
    try {
      await deleteAccountAndLocalData();
      setDeleteConfirm(false);
      showToast('info', 'Account and local business data deleted');
      router.replace('/(auth)/login');
    } catch (err) {
      setDeleteConfirm(false);
      showToast('error', err instanceof Error ? err.message : 'Account deletion failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('settings')} showBack keyboardSafe={false}>
      <ScrollView contentContainerStyle={styles.scroll}>
        {/* Business & Sync */}
        <Card style={styles.section} padded={false}>
          <SettingLink
            icon={<Building2 size={18} color={colors.primary} />}
            title={t('businessProfile')}
            subtitle="Name, GSTIN, currency, invoice & negative stock rules"
            onPress={() => router.push('/settings/business-profile')}
            borderBottom
          />
          <SettingLink
            icon={<QrCode size={18} color={colors.primary} />}
            title="Payment & UPI Settings"
            subtitle={business?.upi_id ? `Merchant VPA: ${business.upi_id}` : 'Configure your own UPI ID & payment defaults'}
            onPress={() => router.push('/settings/payment-settings')}
            borderBottom
          />
          <SettingLink
            icon={<ArrowLeftRight size={18} color={colors.primary} />}
            title="Switch / Add Business"
            subtitle={`Active: ${business?.name ?? 'Shop'} • Isolated UPI & accounts`}
            onPress={() => {
              void handleOpenSwitcher();
            }}
            borderBottom
          />
          <SettingLink
            icon={<Palette size={18} color={colors.primary} />}
            title="Invoice Templates & Printer"
            subtitle="Classic/Modern/Bold/Minimal, A4/A5/Receipt, ESC/POS"
            onPress={() => router.push('/settings/invoice-customization')}
            borderBottom
          />
          <SettingLink
            icon={<DatabaseBackup size={18} color={colors.info} />}
            title={t('backupRestore')}
            subtitle="Export JSON backup, restore snapshot, export data"
            onPress={() => router.push('/settings/backup-export')}
            borderBottom
          />
          <SettingLink
            icon={<RefreshCw size={18} color={colors.success} />}
            title="Cloud Synchronization"
            subtitle={
              pendingCount > 0
                ? `${pendingCount} pending changes • Tap to sync`
                : lastSyncedAt
                  ? `Last synced: ${new Date(lastSyncedAt).toLocaleString()}`
                  : 'Tap to check cloud sync'
            }
            onPress={handleSync}
          />
        </Card>

        {/* Language & Appearance */}
        <Card style={styles.section}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 10 }]}>
            {t('language')}
          </Text>
          <View style={styles.segRow}>
            {(
              [
                { code: 'en', label: 'English' },
                { code: 'hi', label: 'हिन्दी (Hindi)' },
              ] as const
            ).map((l) => {
              const active = language === l.code;
              return (
                <Pressable
                  key={l.code}
                  onPress={() => setLanguage(l.code)}
                  style={[
                    styles.segChip,
                    {
                      backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: '600',
                      color: active ? colors.primary : colors.textSecondary,
                    }}
                  >
                    {l.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Text style={[Typography.h3, { color: colors.textPrimary, marginTop: 16, marginBottom: 10 }]}>
            {t('appearance')}
          </Text>
          <View style={styles.segRow}>
            {(
              [
                { mode: 'light', label: t('lightMode') },
                { mode: 'dark', label: t('darkMode') },
                { mode: 'system', label: t('systemMode') },
              ] as { mode: ThemeMode; label: string }[]
            ).map((m) => {
              const active = themeMode === m.mode;
              return (
                <Pressable
                  key={m.mode}
                  onPress={() => setThemeMode(m.mode)}
                  style={[
                    styles.segChip,
                    {
                      backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: '600',
                      color: active ? colors.primary : colors.textSecondary,
                    }}
                  >
                    {m.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </Card>

        {/* Notifications */}
        <Card style={styles.section}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 6 }]}>
            Notification Preferences
          </Text>
          <ToggleRow
            label="Low & Out-of-Stock Alerts"
            value={lowStockAlerts}
            onValueChange={(v) => setAlertPref('lowStockAlerts', v)}
          />
          <ToggleRow
            label="Customer & Supplier Payment Reminders"
            value={paymentReminders}
            onValueChange={(v) => setAlertPref('paymentReminders', v)}
          />
          <ToggleRow
            label="Weekly Backup Reminder"
            value={backupReminders}
            onValueChange={(v) => {
              setAlertPref('backupReminders', v);
              if (v) {
                scheduleLocalAlert({
                  title: 'KarobarX Backup Reminder',
                  body: 'Keep your shop data safe by syncing or exporting a backup.',
                  delaySeconds: 5,
                }).catch(() => undefined);
              }
            }}
          />
        </Card>

        {/* Legal & About */}
        <Card style={styles.section} padded={false}>
          <SettingLink
            icon={<Shield size={18} color={colors.textSecondary} />}
            title="Privacy Policy"
            onPress={() => router.push({ pathname: '/settings/legal', params: { tab: 'privacy' } })}
            borderBottom
          />
          <SettingLink
            icon={<FileText size={18} color={colors.textSecondary} />}
            title="Terms & Conditions"
            onPress={() => router.push({ pathname: '/settings/legal', params: { tab: 'terms' } })}
            borderBottom
          />
          <SettingLink
            icon={<Info size={18} color={colors.textSecondary} />}
            title="About KarobarX"
            subtitle="Version 1.0.0"
            onPress={() => router.push({ pathname: '/settings/legal', params: { tab: 'about' } })}
            borderBottom
          />
          <SettingLink
            icon={<QrCode size={18} color={colors.primary} />}
            title="Plan, License & App Updates"
            subtitle="7-day trial status, plans, UPI renewal & app updates"
            onPress={() => router.push('/subscription' as Href)}
            borderBottom
          />
          <SettingLink
            icon={<Shield size={18} color={colors.textSecondary} />}
            title="KarobarX Super Admin Portal"
            subtitle="Restricted to authorized Super Admins & Salesmen"
            onPress={() => router.push('/admin' as Href)}
          />
        </Card>

        {/* Account Actions */}
        <Card padded={false} style={{ marginBottom: 24 }}>
          <SettingLink
            icon={<LogOut size={18} color={colors.textPrimary} />}
            title={t('logout')}
            onPress={() => setLogoutConfirm(true)}
            borderBottom
          />
          <SettingLink
            icon={<Trash2 size={18} color={colors.danger} />}
            title={t('deleteAccount')}
            titleColor={colors.danger}
            subtitle="Permanently delete your account and business records"
            onPress={() => setDeleteConfirm(true)}
          />
        </Card>
      </ScrollView>

      <ConfirmDialog
        visible={logoutConfirm}
        title="Log Out?"
        message="Any unsynced local records stay stored in SQLite on this device."
        confirmLabel="Log Out"
        loading={busy}
        onConfirm={handleLogout}
        onCancel={() => setLogoutConfirm(false)}
      />

      <ConfirmDialog
        visible={deleteConfirm}
        title="Delete Account Permanently?"
        message="This removes your user account, cloud business data, and local database records. This cannot be undone."
        confirmLabel="Delete Forever"
        destructive
        loading={busy}
        onConfirm={handleDeleteAccount}
        onCancel={() => setDeleteConfirm(false)}
      />

      <Modal visible={switchModal} transparent animationType="fade" onRequestClose={() => setSwitchModal(false)}>
        <View style={{ flex: 1, justifyContent: 'center', padding: Spacing.lg, backgroundColor: colors.overlay }}>
          <Card>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>Your Businesses</Text>
              <Pressable onPress={() => setSwitchModal(false)}>
                <X size={20} color={colors.textMuted} />
              </Pressable>
            </View>
            <View style={{ gap: 8, marginBottom: 12 }}>
              {ownerBusinesses.map((b) => {
                const isCurrent = b.id === business?.id;
                return (
                  <Pressable
                    key={b.id}
                    onPress={() => {
                      void handleSelectBusiness(b.id);
                    }}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      padding: 11,
                      borderRadius: Radii.md,
                      borderWidth: 1,
                      borderColor: isCurrent ? colors.primary : colors.border,
                      backgroundColor: isCurrent ? colors.primarySoft : colors.surfaceMuted,
                    }}
                  >
                    <View style={{ flex: 1 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                        <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>
                          {b.name}
                        </Text>
                        {isCurrent ? <Badge label="ACTIVE" tone="primary" /> : null}
                      </View>
                      <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                        {b.upi_id ? `UPI: ${b.upi_id}` : 'No UPI configured'} • {b.category}
                      </Text>
                    </View>
                    {isCurrent ? <Check size={16} color={colors.primary} /> : null}
                  </Pressable>
                );
              })}
            </View>
            <Button
              title="Add Another Business"
              icon={<Plus size={15} color="#FFFFFF" />}
              onPress={() => {
                setSwitchModal(false);
                router.push({ pathname: '/business-setup', params: { mode: 'add' } });
              }}
              fullWidth
            />
          </Card>
        </View>
      </Modal>
    </Screen>
  );
}

function SettingLink({
  icon,
  title,
  subtitle,
  titleColor,
  borderBottom,
  onPress,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  titleColor?: string;
  borderBottom?: boolean;
  onPress: () => void;
}) {
  const { colors } = useAppTheme();
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.linkRow,
        borderBottom ? { borderBottomWidth: 1, borderBottomColor: colors.border } : undefined,
        pressed ? { backgroundColor: colors.surfaceMuted } : undefined,
      ]}
    >
      <View style={[styles.iconBox, { backgroundColor: colors.surfaceMuted }]}>{icon}</View>
      <View style={{ flex: 1 }}>
        <Text style={[Typography.bodyMedium, { fontWeight: '600', color: titleColor ?? colors.textPrimary }]}>
          {title}
        </Text>
        {subtitle ? <Text style={{ fontSize: 12, color: colors.textMuted }}>{subtitle}</Text> : null}
      </View>
      <ChevronRight size={17} color={colors.textMuted} />
    </Pressable>
  );
}

function ToggleRow({
  label,
  value,
  onValueChange,
}: {
  label: string;
  value: boolean;
  onValueChange: (val: boolean) => void;
}) {
  const { colors } = useAppTheme();
  return (
    <View style={styles.toggleRow}>
      <Text style={{ flex: 1, fontSize: 13, fontWeight: '500', color: colors.textPrimary }}>{label}</Text>
      <Switch value={value} onValueChange={onValueChange} />
    </View>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: Spacing.md, paddingBottom: 36 },
  section: { marginBottom: Spacing.md },
  linkRow: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 12 },
  iconBox: { width: 34, height: 34, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  segRow: { flexDirection: 'row', gap: 8 },
  segChip: { flex: 1, alignItems: 'center', paddingVertical: 9, borderRadius: Radii.md, borderWidth: 1 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8 },
});
