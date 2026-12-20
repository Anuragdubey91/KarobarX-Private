import { Redirect } from 'expo-router';
import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { LogoMark } from '@/components/ui/LogoMark';
import { Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAuthStore } from '@/stores/authStore';
import { useSettingsStore } from '@/stores/settingsStore';

export default function IndexGateScreen() {
  const { colors } = useAppTheme();
  const hydrated = useSettingsStore((s) => s.hydrated);
  const hasSeenOnboarding = useSettingsStore((s) => s.hasSeenOnboarding);
  const initialized = useAuthStore((s) => s.initialized);
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);

  if (!hydrated || !initialized) {
    return (
      <View style={[styles.container, { backgroundColor: colors.background }]}>
        <LogoMark size={64} />
        <Text style={[styles.brand, { color: colors.textPrimary }]}>KarobarX</Text>
        <Text style={[styles.sub, { color: colors.textMuted }]}>
          Business Billing, Inventory & Khata
        </Text>
        <ActivityIndicator size="small" color={colors.primary} style={{ marginTop: 24 }} />
      </View>
    );
  }

  if (!user) {
    return <Redirect href={hasSeenOnboarding ? '/(auth)/login' : '/onboarding'} />;
  }

  if (!business) {
    return <Redirect href="/business-setup" />;
  }

  return <Redirect href="/(tabs)" />;
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  brand: {
    ...Typography.display,
    marginTop: 14,
  },
  sub: {
    ...Typography.body,
    marginTop: 4,
  },
});
