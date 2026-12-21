import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { LogoMark } from '@/components/ui/LogoMark';
import { Spacing, Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';

interface AccountVerificationViewProps {
  title?: string;
  subtitle?: string;
  showLogo?: boolean;
  error: string | null;
  retrying?: boolean;
  onRetry: () => void;
  onSignOut: () => void;
}

export function AccountVerificationView({
  title = 'Verifying account access...',
  subtitle,
  showLogo = false,
  error,
  retrying = false,
  onRetry,
  onSignOut,
}: AccountVerificationViewProps) {
  const { colors } = useAppTheme();

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      {showLogo ? <LogoMark size={64} /> : null}
      {error ? (
        <>
          <Text style={[styles.errTitle, { color: colors.textPrimary }]}>
            Unable to Verify Account Access
          </Text>
          <Text style={[styles.errMsg, { color: colors.textSecondary }]}>{error}</Text>
          <View style={styles.actions}>
            <Button
              title="Retry Verification"
              onPress={onRetry}
              loading={retrying}
              fullWidth
            />
            <Button
              title="Sign Out"
              variant="secondary"
              onPress={onSignOut}
              disabled={retrying}
              fullWidth
            />
          </View>
        </>
      ) : (
        <>
          {showLogo ? (
            <Text style={[styles.brand, { color: colors.textPrimary }]}>{title}</Text>
          ) : (
            <Text style={[styles.statusText, { color: colors.textMuted }]}>{title}</Text>
          )}
          {subtitle ? (
            <Text style={[styles.sub, { color: colors.textMuted }]}>{subtitle}</Text>
          ) : null}
          <ActivityIndicator size="small" color={colors.primary} style={{ marginTop: 20 }} />
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: Spacing.lg,
  },
  brand: {
    ...Typography.display,
    marginTop: 14,
  },
  sub: {
    ...Typography.body,
    marginTop: 4,
    textAlign: 'center',
  },
  statusText: {
    marginTop: 12,
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
  errTitle: {
    ...Typography.h2,
    marginTop: 16,
    textAlign: 'center',
  },
  errMsg: {
    ...Typography.body,
    marginTop: 8,
    textAlign: 'center',
    maxWidth: 340,
    lineHeight: 20,
  },
  actions: {
    marginTop: 20,
    width: '100%',
    maxWidth: 280,
    gap: 10,
  },
});
