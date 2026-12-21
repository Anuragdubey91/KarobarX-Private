import { type Href, Link, router } from 'expo-router';
import { AlertCircle, Eye, EyeOff, Lock, Mail } from 'lucide-react-native';
import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { LogoMark } from '@/components/ui/LogoMark';
import { Screen } from '@/components/ui/Screen';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { loginSchema } from '@/features/validation/schemas';
import { isVerifiedPlatformRoleSession } from '@/features/auth/authRouting';
import { useAppTheme } from '@/hooks/useAppTheme';
import { enterLocalOfflineSession, loginWithEmail } from '@/services/authService';
import { isSupabaseConfigured } from '@/services/supabase';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

export default function LoginScreen() {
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

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [errors, setErrors] = useState<{ email?: string; password?: string }>({});
  const [loading, setLoading] = useState(false);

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

    const activeShop = useAuthStore.getState().activeShop;
    const entitlement = useAuthStore.getState().entitlement;
    if (activeShop?.account_status === 'suspended' || entitlement?.effectiveStatus === 'suspended') {
      router.replace('/subscription');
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

  const navigateAfterAuth = () => {
    const authState = useAuthStore.getState();
    const adminState = useAdminStore.getState();
    if (
      authState.user &&
      isVerifiedPlatformRoleSession({
        adminSession: adminState.session,
        adminServerVerified: adminState.serverVerified,
        adminSessionExpired: adminState.isSessionExpired(),
        userId: authState.user.id,
        isOfflineSession: authState.isOfflineSession,
      })
    ) {
      router.replace('/admin' as Href);
      return;
    }
    if (
      authState.activeShop?.account_status === 'suspended' ||
      authState.entitlement?.effectiveStatus === 'suspended'
    ) {
      router.replace('/subscription');
      return;
    }
    router.replace(authState.business ? '/(tabs)' : '/business-setup');
  };

  const handleLogin = async () => {
    const parsed = loginSchema.safeParse({ email, password });
    if (!parsed.success) {
      const nextErr: { email?: string; password?: string } = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0];
        if (key === 'email' || key === 'password') nextErr[key] = issue.message;
      }
      setErrors(nextErr);
      return;
    }

    setErrors({});
    setLoading(true);
    try {
      await loginWithEmail(parsed.data);
      showToast('success', 'Signed in successfully');
      navigateAfterAuth();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Login failed');
    } finally {
      setLoading(false);
    }
  };

  const handleLocalOffline = async () => {
    setLoading(true);
    try {
      await enterLocalOfflineSession('Shop Owner', email);
      showToast('info', 'Running in local offline mode (SQLite)');
      navigateAfterAuth();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not start offline session');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Screen edges={['top', 'bottom', 'left', 'right']}>
      <KeyboardAwareScrollView
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.header}>
          <LogoMark size={48} />
          <Text style={[styles.title, { color: colors.textPrimary }]}>Welcome to KarobarX</Text>
          <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
            Sign in to manage your shop billing, inventory & khata
          </Text>
        </View>

        {!isSupabaseConfigured ? (
          <Card
            style={{
              backgroundColor: colors.warningSoft,
              borderColor: colors.warning,
              marginBottom: Spacing.md,
            }}
          >
            <View style={styles.warnRow}>
              <AlertCircle size={18} color={colors.warning} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.warnTitle, { color: colors.textPrimary }]}>
                  Supabase Cloud Not Configured
                </Text>
                <Text style={[styles.warnDesc, { color: colors.textSecondary }]}>
                  Set EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_ANON_KEY in .env for cloud login & sync, or continue locally with SQLite below.
                </Text>
              </View>
            </View>
          </Card>
        ) : null}

        <Card style={styles.formCard}>
          <Input
            label="Email Address"
            placeholder="owner@yourshop.com"
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            keyboardType="email-address"
            leftIcon={<Mail size={17} color={colors.textMuted} />}
            error={errors.email}
          />

          <Input
            label="Password"
            placeholder="Enter password"
            value={password}
            onChangeText={setPassword}
            secureTextEntry={!showPass}
            leftIcon={<Lock size={17} color={colors.textMuted} />}
            rightElement={
              <Pressable onPress={() => setShowPass((v) => !v)} hitSlop={8}>
                {showPass ? (
                  <EyeOff size={18} color={colors.textMuted} />
                ) : (
                  <Eye size={18} color={colors.textMuted} />
                )}
              </Pressable>
            }
            error={errors.password}
          />

          <View style={styles.forgotRow}>
            <Link href="/(auth)/forgot-password" asChild>
              <Pressable>
                <Text style={[styles.linkText, { color: colors.primary }]}>Forgot password?</Text>
              </Pressable>
            </Link>
          </View>

          <Button
            title="Sign In"
            onPress={handleLogin}
            loading={loading}
            disabled={!isSupabaseConfigured}
            fullWidth
            size="lg"
          />

          {!isSupabaseConfigured ? (
            <Button
              title="Continue in Local Offline Mode"
              variant="secondary"
              onPress={handleLocalOffline}
              loading={loading}
              fullWidth
              style={{ marginTop: 10 }}
            />
          ) : null}
        </Card>

        <View style={styles.bottomRow}>
          <Text style={{ color: colors.textSecondary, fontSize: 14 }}>New to KarobarX?</Text>
          <Link href="/(auth)/signup" asChild>
            <Pressable>
              <Text style={[styles.linkText, { color: colors.primary, fontSize: 14 }]}>
                Create Account
              </Text>
            </Pressable>
          </Link>
        </View>

        <View style={{ alignItems: 'center', marginTop: 14 }}>
          <Link href={'/admin' as Href} asChild>
            <Pressable>
              <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textMuted }}>
                KarobarX Super Admin / Salesman Portal →
              </Text>
            </Pressable>
          </Link>
        </View>
      </KeyboardAwareScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flexGrow: 1,
    padding: Spacing.lg,
    justifyContent: 'center',
  },
  header: {
    alignItems: 'flex-start',
    marginBottom: Spacing.lg,
  },
  title: {
    ...Typography.h1,
    marginTop: 14,
  },
  subtitle: {
    ...Typography.body,
    marginTop: 4,
  },
  formCard: {
    borderRadius: Radii.xl,
  },
  forgotRow: {
    alignItems: 'flex-end',
    marginBottom: Spacing.md,
  },
  linkText: {
    fontSize: 13,
    fontWeight: '600',
  },
  bottomRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 6,
    marginTop: Spacing.lg,
  },
  warnRow: {
    flexDirection: 'row',
    gap: 10,
    alignItems: 'flex-start',
  },
  warnTitle: {
    fontSize: 13,
    fontWeight: '700',
  },
  warnDesc: {
    fontSize: 12,
    marginTop: 2,
    lineHeight: 17,
  },
});
