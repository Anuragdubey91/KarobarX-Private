import { Mail } from 'lucide-react-native';
import React, { useState } from 'react';
import { StyleSheet, Text } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { Screen } from '@/components/ui/Screen';
import { Spacing, Typography } from '@/constants/theme';
import { forgotPasswordSchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { sendPasswordResetEmail } from '@/services/authService';
import { useToastStore } from '@/stores/toastStore';

export default function ForgotPasswordScreen() {
  const { colors } = useAppTheme();
  const showToast = useToastStore((s) => s.show);
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [sent, setSent] = useState(false);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async () => {
    const parsed = forgotPasswordSchema.safeParse({ email });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message);
      return;
    }
    setError(undefined);
    setLoading(true);
    try {
      await sendPasswordResetEmail(parsed.data.email);
      setSent(true);
      showToast('success', 'Password reset email sent');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Unable to send reset email');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Screen title="Forgot Password" showBack edges={['top', 'bottom', 'left', 'right']}>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Text style={[styles.desc, { color: colors.textSecondary }]}>
          Enter your registered email address and we will send a password reset link.
        </Text>
        <Card>
          <Input
            label="Email Address"
            placeholder="owner@yourshop.com"
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            keyboardType="email-address"
            leftIcon={<Mail size={17} color={colors.textMuted} />}
            error={error}
          />
          <Button title="Send Reset Link" onPress={handleSubmit} loading={loading} fullWidth />
          {sent ? (
            <Text style={[styles.sentText, { color: colors.success }]}>
              Reset instructions sent. Open the link from your email on this device to set a new password.
            </Text>
          ) : null}
        </Card>
      </KeyboardAwareScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: Spacing.lg,
  },
  desc: {
    ...Typography.body,
    marginBottom: Spacing.md,
  },
  sentText: {
    fontSize: 13,
    fontWeight: '500',
    marginTop: 12,
    lineHeight: 19,
  },
});
