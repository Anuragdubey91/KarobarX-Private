import { useLocalSearchParams } from 'expo-router';
import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Card } from '@/components/ui/Card';
import { LogoMark } from '@/components/ui/LogoMark';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';

export default function LegalScreen() {
  const { colors } = useAppTheme();
  const { tab = 'about' } = useLocalSearchParams<{ tab?: 'privacy' | 'terms' | 'about' }>();
  const [active, setActive] = useState<'privacy' | 'terms' | 'about'>(tab);
  const routeGuard = useShopRouteGuard({
    allowWithoutBusiness: true,
    allowWhenSuspended: true,
    title: 'Legal & About',
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  return (
    <Screen title="Legal & About" showBack keyboardSafe={false}>
      <View style={[styles.tabs, { backgroundColor: colors.surface, borderBottomColor: colors.border }]}>
        {(
          [
            { key: 'privacy', label: 'Privacy' },
            { key: 'terms', label: 'Terms' },
            { key: 'about', label: 'About' },
          ] as const
        ).map((item) => (
          <Pressable
            key={item.key}
            onPress={() => setActive(item.key)}
            style={[
              styles.tabBtn,
              { backgroundColor: active === item.key ? colors.primarySoft : colors.surfaceMuted },
            ]}
          >
            <Text
              style={{
                fontSize: 12,
                fontWeight: '600',
                color: active === item.key ? colors.primary : colors.textSecondary,
              }}
            >
              {item.label}
            </Text>
          </Pressable>
        ))}
      </View>

      <ScrollView contentContainerStyle={styles.scroll}>
        {active === 'privacy' ? (
          <Card>
            <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
              Privacy Policy
            </Text>
            <Text style={[styles.body, { color: colors.textSecondary }]}>
              KarobarX stores your business records locally on your device using SQLite and synchronizes them securely with your private Supabase PostgreSQL workspace protected by Row Level Security (RLS).{'\n\n'}
              • Your shop data is accessible only to your authenticated account.{'\n'}
              • Authentication tokens are encrypted in hardware-backed SecureStore.{'\n'}
              • No third-party ad trackers are embedded in KarobarX.{'\n'}
              • You can export or permanently delete your account and data at any time from Settings.
            </Text>
          </Card>
        ) : active === 'terms' ? (
          <Card>
            <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
              Terms & Conditions
            </Text>
            <Text style={[styles.body, { color: colors.textSecondary }]}>
              KarobarX is provided to help small business owners manage billing, inventory, purchases, expenses, and digital khata records.{'\n\n'}
              • You retain 100% ownership of your business data.{'\n'}
              • Business owners are responsible for verifying GST rates, tax filings, and invoice compliance applicable to their jurisdiction.{'\n'}
              • Maintain periodic backups of critical records alongside cloud synchronization.
            </Text>
          </Card>
        ) : (
          <Card style={{ alignItems: 'center', paddingVertical: 24 }}>
            <LogoMark size={56} />
            <Text style={[Typography.h2, { color: colors.textPrimary, marginTop: 12 }]}>KarobarX</Text>
            <Text style={{ fontSize: 13, color: colors.textMuted, marginTop: 2 }}>
              Version 1.0.0 • Offline-First Shop OS
            </Text>
            <Text style={[styles.body, { color: colors.textSecondary, textAlign: 'center', marginTop: 14 }]}>
              Built for kirana stores, retailers, wholesalers, garment shops, mobile stores, and growing businesses across India and beyond.
            </Text>
          </Card>
        )}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  tabs: { flexDirection: 'row', gap: 8, padding: Spacing.sm, borderBottomWidth: 1 },
  tabBtn: { flex: 1, alignItems: 'center', paddingVertical: 8, borderRadius: Radii.md },
  scroll: { padding: Spacing.md, paddingBottom: 36 },
  body: { fontSize: 13, lineHeight: 20 },
});
