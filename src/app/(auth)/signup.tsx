import { type Href, Link, router } from 'expo-router';
import { Lock, Mail, Phone, User } from 'lucide-react-native';
import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { Screen } from '@/components/ui/Screen';
import { Spacing, Typography } from '@/constants/theme';
import { isVerifiedPlatformRoleSession } from '@/features/auth/authRouting';
import { signupSchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { signUpWithEmail } from '@/services/authService';
import { isSupabaseConfigured } from '@/services/supabase';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

export default function SignupScreen() {
  const { colors } = useAppTheme();
  const showToast = useToastStore((s) => s.show);
  const initialized = useAuthStore((s) => s.initialized);
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);
  const isOfflineSession = useAuthStore((s) => s.isOfflineSession);
  const adminInitialized = useAdminStore((s) => s.initialized);
  const adminVerifying = useAdminStore((s) => s.verifying);
  const adminServerVerified = useAdminStore((s) => s.serverVerified);
  const adminSession = useAdminStore((s) => s.session);
  const isAdminSessionExpired = useAdminStore((s) => s.isSessionExpired);

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [verifyMessage, setVerifyMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!initialized || !user?.emailConfirmed) return;
    if (!isOfflineSession && (!adminInitialized || adminVerifying)) return;

    if (
      isVerifiedPlatformRoleSession({
        adminSession,
        adminServerVerified,
        adminSessionExpired: isAdminSessionExpired(),
        userId: user.id,
        isOfflineSession,
      })
    ) {
      router.replace('/admin' as Href);
      return;
    }

    router.replace(business ? '/(tabs)' : '/business-setup');
  }, [
    adminInitialized,
    adminServerVerified,
    adminSession,
    adminVerifying,
    business,
    initialized,
    isAdminSessionExpired,
    isOfflineSession,
    user,
  ]);

  const handleSignup = async () => {
    const parsed = signupSchema.safeParse({ fullName, email, phone, password, confirmPassword });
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
      const res = await signUpWithEmail(parsed.data);
      if (res.needsEmailVerification) {
        setVerifyMessage(
          `Verification link sent to ${parsed.data.email}. Open the email on this device and tap the link to launch KarobarX, or sign in after confirming.`,
        );
        showToast('success', 'Verification email sent');
      } else {
        showToast('success', 'Account created! Let us set up your shop.');
        router.replace('/business-setup');
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Signup failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Screen title="Create Account" showBack edges={['top', 'bottom', 'left', 'right']}>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Text style={[styles.heading, { color: colors.textPrimary }]}>
          Start managing your business
        </Text>
        <Text style={[styles.sub, { color: colors.textSecondary }]}>
          Your data stays safe locally and syncs with your cloud account
        </Text>

        {verifyMessage ? (
          <Card style={{ backgroundColor: colors.successSoft, borderColor: colors.success, marginBottom: Spacing.md }}>
            <Text style={{ color: colors.textPrimary, fontWeight: '600', fontSize: 14 }}>
              Check your inbox
            </Text>
            <Text style={{ color: colors.textSecondary, fontSize: 13, marginTop: 4 }}>
              {verifyMessage}
            </Text>
            <Button
              title="Back to Sign In"
              size="sm"
              onPress={() => router.replace('/(auth)/login')}
              style={{ marginTop: 12 }}
            />
          </Card>
        ) : null}

        <Card>
          <Input
            label="Full Name"
            placeholder="Ramesh Sharma"
            value={fullName}
            onChangeText={setFullName}
            leftIcon={<User size={17} color={colors.textMuted} />}
            error={errors.fullName}
          />
          <Input
            label="Email Address"
            placeholder="ramesh@store.com"
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            keyboardType="email-address"
            leftIcon={<Mail size={17} color={colors.textMuted} />}
            error={errors.email}
          />
          <Input
            label="Phone Number (Optional)"
            placeholder="9876543210"
            value={phone}
            onChangeText={setPhone}
            keyboardType="phone-pad"
            leftIcon={<Phone size={17} color={colors.textMuted} />}
            error={errors.phone}
          />
          <Input
            label="Password"
            placeholder="Minimum 6 characters"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            leftIcon={<Lock size={17} color={colors.textMuted} />}
            error={errors.password}
          />
          <Input
            label="Confirm Password"
            placeholder="Re-enter password"
            value={confirmPassword}
            onChangeText={setConfirmPassword}
            secureTextEntry
            leftIcon={<Lock size={17} color={colors.textMuted} />}
            error={errors.confirmPassword}
          />

          <Button
            title="Create Account"
            onPress={handleSignup}
            loading={loading}
            disabled={!isSupabaseConfigured}
            size="lg"
            fullWidth
            style={{ marginTop: 6 }}
          />
          {!isSupabaseConfigured ? (
            <Text style={{ color: colors.textMuted, fontSize: 12, marginTop: 10, textAlign: 'center' }}>
              Cloud signup requires Supabase keys in .env. Use Local Offline Mode from the login screen to test locally.
            </Text>
          ) : null}
        </Card>

        <View style={styles.footerRow}>
          <Text style={{ color: colors.textSecondary, fontSize: 14 }}>Already have an account?</Text>
          <Link href="/(auth)/login" asChild>
            <Pressable>
              <Text style={{ color: colors.primary, fontWeight: '600', fontSize: 14 }}>Sign In</Text>
            </Pressable>
          </Link>
        </View>
      </KeyboardAwareScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: {
    padding: Spacing.lg,
  },
  heading: {
    ...Typography.h1,
    marginBottom: 4,
  },
  sub: {
    ...Typography.body,
    marginBottom: Spacing.md,
  },
  footerRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 6,
    marginTop: Spacing.lg,
  },
});
