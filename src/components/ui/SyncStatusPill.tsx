import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, CloudOff, RefreshCw } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { Radii } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useTranslation } from '@/localization/i18n';
import { isSupabaseConfigured } from '@/services/supabase';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

export function SyncStatusPill() {
  const { colors } = useAppTheme();
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const businessId = useAuthStore((s) => s.business?.id);
  const syncState = useAuthStore((s) => s.syncState);
  const pendingCount = useAuthStore((s) => s.pendingSyncCount);
  const failedCount = useAuthStore((s) => s.failedSyncCount);
  const showToast = useToastStore((s) => s.show);

  const handlePress = async () => {
    if (!businessId) return;
    if (!isSupabaseConfigured) {
      showToast('info', 'Offline local mode active. Configure Supabase in .env for cloud sync.');
      return;
    }
    const res = await syncNow(businessId, true);
    if (res.status === 'synced') {
      showToast('success', `Synced (${res.pushed} sent, ${res.pulled} received)`);
      queryClient.invalidateQueries();
    } else if (res.status === 'offline') {
      showToast('warning', 'Device is offline. Changes are saved safely in SQLite.');
    } else if (res.status === 'unconfigured') {
      showToast('info', 'Sign in with Supabase to sync to the cloud.');
    } else {
      showToast('error', res.error || 'Sync had errors. Will retry automatically.');
    }
  };

  let bg = colors.successSoft;
  let fg = colors.success;
  let label = t('synced');
  let icon = <CheckCircle2 size={13} color={fg} />;

  if (syncState === 'syncing') {
    bg = colors.primarySoft;
    fg = colors.primary;
    label = t('syncing');
    icon = <RefreshCw size={13} color={fg} />;
  } else if (syncState === 'offline') {
    bg = colors.surfaceMuted;
    fg = colors.textSecondary;
    label = pendingCount > 0 ? `${t('offline')} (${pendingCount})` : t('offline');
    icon = <CloudOff size={13} color={fg} />;
  } else if (failedCount > 0 || syncState === 'error') {
    bg = colors.dangerSoft;
    fg = colors.danger;
    label = `${failedCount || pendingCount} ${t('syncFailed')}`;
    icon = <AlertCircle size={13} color={fg} />;
  } else if (pendingCount > 0) {
    bg = colors.warningSoft;
    fg = colors.warning;
    label = `${pendingCount} ${t('pendingSync')}`;
    icon = <RefreshCw size={13} color={fg} />;
  }

  return (
    <Pressable
      onPress={handlePress}
      style={({ pressed }) => [
        styles.pill,
        { backgroundColor: bg, opacity: pressed ? 0.75 : 1 },
      ]}
    >
      {icon}
      <Text style={[styles.label, { color: fg }]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: Radii.pill,
  },
  label: {
    fontSize: 11,
    fontWeight: '600',
  },
});
