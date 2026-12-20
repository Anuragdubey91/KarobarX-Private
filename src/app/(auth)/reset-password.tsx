import { router } from 'expo-router';
import { Lock } from 'lucide-react-native';
import React, { useState } from 'react';
import { StyleSheet } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { Screen } from '@/components/ui/Screen';
import { Spacing } from '@/constants/theme';
import { resetPasswordSchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { updateUserPassword } from '@/services/authService';
import { useToastStore } from '@/stores/toastStore';

export default function ResetPasswordScreen() {
  const { colors } = useAppTheme();
  const showToast = useToastStore((s) => s.show);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);

  const handleReset = async () => {
    const parsed = resetPasswordSchema.safeParse({ password, confirmPassword });
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? '');
        if (key && !next[key]) next[key] = issue.message;
      }
      setErrors(next);
      return;
    }
    setErrors({});
    setLoading(true);
    try {
      await updateUserPassword(parsed.data.password);
      showToast('success', 'Password updated! Please sign in.');
      router.replace('/(auth)/login');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Unable to update password');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Screen title="Reset Password" showBack edges={['top', 'bottom', 'left', 'right']}>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Card>
          <Input
            label="New Password"
            placeholder="Minimum 6 characters"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            leftIcon={<Lock size={17} color={colors.textMuted} />}
            error={errors.password}
          />
          <Input
            label="Confirm New Password"
            placeholder="Re-enter password"
            value={confirmPassword}
            onChangeText={setConfirmPassword}
            secureTextEntry
            leftIcon={<Lock size={17} color={colors.textMuted} />}
            error={errors.confirmPassword}
          />
          <Button title="Update Password" onPress={handleReset} loading={loading} fullWidth />
        </Card>
      </KeyboardAwareScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: Spacing.lg,
  },
});
