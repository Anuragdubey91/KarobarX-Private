import { type Href, router, usePathname } from 'expo-router';
import {
  AlertTriangle,
  ArrowLeft,
  BadgeIndianRupee,
  Building2,
  ClipboardCheck,
  DownloadCloud,
  LayoutDashboard,
  LifeBuoy,
  Lock,
  LogOut,
  ShieldCheck,
  Sparkles,
  UserCheck,
} from 'lucide-react-native';
import React, { useEffect, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button } from '@/components/ui/Button';
import { Card, Badge } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { LogoMark } from '@/components/ui/LogoMark';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { appendAuditLog } from '@/database/repositories/adminRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  enterLocalAdminSandbox,
  isProductionAdminAuthConfigured,
  logoutAdminSession,
  restoreAdminSession,
  signInAdminWithSupabase,
} from '@/services/adminAuthService';
import { useAdminStore } from '@/stores/adminStore';
import { useToastStore } from '@/stores/toastStore';

interface AdminNavItem {
  label: string;
  route:
    | '/admin'
    | '/admin/shops'
    | '/admin/registrations'
    | '/admin/payments'
    | '/admin/licenses'
    | '/admin/updates'
    | '/admin/support';
  icon: typeof LayoutDashboard;
  superAdminOnly?: boolean;
}

const ADMIN_NAV_ITEMS: AdminNavItem[] = [
  { label: 'Dashboard', route: '/admin', icon: LayoutDashboard },
  { label: 'Registrations', route: '/admin/registrations', icon: ClipboardCheck },
  { label: 'Shops', route: '/admin/shops', icon: Building2, superAdminOnly: true },
  { label: 'Payments (UTR)', route: '/admin/payments', icon: BadgeIndianRupee, superAdminOnly: true },
  { label: 'Plans & Licenses', route: '/admin/licenses', icon: ShieldCheck, superAdminOnly: true },
  { label: 'App Updates', route: '/admin/updates', icon: DownloadCloud, superAdminOnly: true },
  { label: 'Support & Logs', route: '/admin/support', icon: LifeBuoy, superAdminOnly: true },
];

export function AdminShell({
  title,
  subtitle,
  requireSuperAdmin = true,
  headerAction,
  children,
}: {
  title: string;
  subtitle?: string;
  requireSuperAdmin?: boolean;
  headerAction?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { colors } = useAppTheme();
  const { width } = useWindowDimensions();
  const isDesktop = width >= 900;
  const pathname = usePathname();
  const showToast = useToastStore((s) => s.show);

  const session = useAdminStore((s) => s.session);
  const isSessionExpired = useAdminStore((s) => s.isSessionExpired);
  const touchActivity = useAdminStore((s) => s.touchActivity);

  const [checkingSession, setCheckingSession] = useState(true);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [sandboxName, setSandboxName] = useState('');
  const [sandboxRole, setSandboxRole] = useState<'super_admin' | 'salesman'>('super_admin');
  const [authLoading, setAuthLoading] = useState(false);

  const cloudConfigured = isProductionAdminAuthConfigured();

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        await restoreAdminSession();
      } finally {
        if (mounted) setCheckingSession(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    if (session && isSessionExpired()) {
      void logoutAdminSession();
      showToast('warning', 'Admin session expired. Please sign in again.');
    } else if (session) {
      touchActivity();
    }
  }, [isSessionExpired, pathname, session, showToast, touchActivity]);

  const handleSupabaseLogin = async () => {
    if (!email.trim() || !password) {
      showToast('error', 'Enter Admin email and password');
      return;
    }
    setAuthLoading(true);
    try {
      const signedIn = await signInAdminWithSupabase({ email, password });
      await appendAuditLog({
        action: 'admin_login',
        adminId: signedIn.userId,
        adminLabel: `${signedIn.fullName} (${signedIn.role})`,
        targetType: 'auth',
        targetId: signedIn.email,
      });
      showToast('success', `Signed in as ${signedIn.fullName}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Admin login failed');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleSandboxEnter = async () => {
    setAuthLoading(true);
    try {
      const s = await enterLocalAdminSandbox({
        email: email.trim() || `${sandboxRole}@karobarx.local`,
        fullName: sandboxName.trim() || (sandboxRole === 'super_admin' ? 'Super Admin (Sandbox)' : 'Field Salesman (Sandbox)'),
        role: sandboxRole,
      });
      await appendAuditLog({
        action: 'admin_sandbox_login',
        adminId: s.userId,
        adminLabel: s.fullName,
        targetType: 'auth',
        targetId: s.role,
        reason: 'Local SQLite preview while Supabase credentials are unconfigured',
      });
      showToast('info', `Entered ${s.role === 'super_admin' ? 'Super Admin' : 'Salesman'} local sandbox`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Unable to start local sandbox');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleLogout = async () => {
    await logoutAdminSession();
    showToast('info', 'Signed out of Admin Portal');
  };

  if (checkingSession) {
    return (
      <SafeAreaView style={[styles.centerWrap, { backgroundColor: colors.background }]}>
        <LogoMark size={48} />
        <Text style={[Typography.h3, { color: colors.textPrimary, marginTop: 12 }]}>
          Verifying Admin Session...
        </Text>
      </SafeAreaView>
    );
  }

  // Unauthenticated gate
  if (!session || isSessionExpired()) {
    return (
      <SafeAreaView style={[styles.flex, { backgroundColor: colors.background }]}>
        <KeyboardAwareScrollView contentContainerStyle={styles.loginScroll}>
          <View style={styles.loginContainer}>
            <View style={styles.loginBrandRow}>
              <Pressable
                onPress={() => router.replace('/')}
                style={[styles.backPill, { borderColor: colors.border, backgroundColor: colors.surface }]}
              >
                <ArrowLeft size={16} color={colors.textPrimary} />
                <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }}>Back to App</Text>
              </Pressable>
            </View>

            <Card style={styles.loginCard}>
              <View style={{ alignItems: 'center', marginBottom: Spacing.md }}>
                <LogoMark size={44} />
                <Text style={[Typography.h2, { color: colors.textPrimary, marginTop: 10 }]}>
                  KarobarX Super Admin Portal
                </Text>
                <Text style={[Typography.caption, { color: colors.textMuted, marginTop: 4, textAlign: 'center' }]}>
                  Restricted platform governance for Shop Approvals, Manual UPI Verification & Centralized App Updates
                </Text>
              </View>

              {!cloudConfigured ? (
                <View
                  style={[
                    styles.statusBanner,
                    { backgroundColor: colors.warningSoft, borderColor: colors.warning },
                  ]}
                >
                  <AlertTriangle size={18} color={colors.warning} />
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textPrimary }}>
                      PENDING SUPABASE CONFIGURATION — AUTH NOT CONFIGURED
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.textSecondary, marginTop: 2, lineHeight: 16 }}>
                      Real production Admin authentication requires Supabase Auth + `admin_profiles` RLS in `.env`. No admin passwords are hardcoded. Use Local SQLite Sandbox Preview below only for local development/testing.
                    </Text>
                  </View>
                </View>
              ) : null}

              <Input
                label="Admin / Salesman Email"
                placeholder="admin@karobarx.in"
                value={email}
                onChangeText={setEmail}
                autoCapitalize="none"
                keyboardType="email-address"
              />

              {cloudConfigured ? (
                <>
                  <Input
                    label="Password"
                    placeholder="Enter your Supabase password"
                    value={password}
                    onChangeText={setPassword}
                    secureTextEntry
                    leftIcon={<Lock size={16} color={colors.textMuted} />}
                  />
                  <Button
                    title="Sign In to Admin Portal"
                    onPress={handleSupabaseLogin}
                    loading={authLoading}
                    fullWidth
                  />
                </>
              ) : (
                <>
                  <Input
                    label="Operator Display Name (Local Sandbox)"
                    placeholder="e.g. KarobarX Founder / Rajesh Sales"
                    value={sandboxName}
                    onChangeText={setSandboxName}
                  />

                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, marginBottom: 6 }}>
                    Sandbox Role Preview
                  </Text>
                  <View style={{ flexDirection: 'row', gap: 8, marginBottom: Spacing.md }}>
                    {(
                      [
                        { role: 'super_admin', label: 'Super Admin' },
                        { role: 'salesman', label: 'Salesman' },
                      ] as const
                    ).map((r) => {
                      const active = sandboxRole === r.role;
                      return (
                        <Pressable
                          key={r.role}
                          onPress={() => setSandboxRole(r.role)}
                          style={[
                            styles.roleChip,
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
                            {r.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  <Button
                    title="Open Local Sandbox Preview (SQLite)"
                    icon={<Sparkles size={16} color="#FFFFFF" />}
                    onPress={handleSandboxEnter}
                    loading={authLoading}
                    fullWidth
                  />
                </>
              )}
            </Card>
          </View>
        </KeyboardAwareScrollView>
      </SafeAreaView>
    );
  }

  // Strict authorization guard (Salesman blocked from Super Admin sections, Shopkeeper blocked completely)
  if (session.role === 'shopkeeper' || (requireSuperAdmin && session.role !== 'super_admin')) {
    return (
      <SafeAreaView style={[styles.centerWrap, { backgroundColor: colors.background }]}>
        <Card style={{ maxWidth: 420, width: '100%' }}>
          <View style={{ alignItems: 'center' }}>
            <ShieldCheck size={36} color={colors.danger} />
            <Text style={[Typography.h2, { color: colors.textPrimary, marginTop: 10 }]}>
              Access Denied
            </Text>
            <Text style={[Typography.body, { color: colors.textSecondary, textAlign: 'center', marginTop: 6 }]}>
              Signed in as <Text style={{ fontWeight: '700' }}>{session.role.toUpperCase()}</Text>. This section is restricted to authorized Super Admins only.
            </Text>
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 16, width: '100%' }}>
              <Button
                title="Allowed Dashboard"
                onPress={() => router.replace('/admin' as Href)}
                style={{ flex: 1 }}
              />
              <Button
                title="Sign Out"
                variant="outline"
                onPress={handleLogout}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        </Card>
      </SafeAreaView>
    );
  }

  const visibleNav = ADMIN_NAV_ITEMS.filter(
    (item) => !item.superAdminOnly || session.role === 'super_admin',
  );

  const sidebarContent = (
    <View style={styles.sidebarInner}>
      <View style={styles.brandHeader}>
        <LogoMark size={32} />
        <View style={{ flex: 1 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary }]}>KarobarX</Text>
          <Text style={{ fontSize: 11, color: colors.textMuted }}>
            {session.role === 'super_admin' ? 'Super Admin Panel' : 'Salesman Portal'}
          </Text>
        </View>
      </View>

      {session.isSandboxMode ? (
        <View
          style={[
            styles.sandboxBadge,
            { backgroundColor: colors.warningSoft, borderColor: colors.warning },
          ]}
        >
          <Text style={{ fontSize: 10, fontWeight: '700', color: colors.warning }}>
            LOCAL SANDBOX (NO SUPABASE)
          </Text>
        </View>
      ) : null}

      <View style={{ flex: 1, gap: 4, marginTop: 12 }}>
        {visibleNav.map((item) => {
          const active = pathname === item.route;
          const Icon = item.icon;
          return (
            <Pressable
              key={item.route}
              onPress={() => {
                touchActivity();
                router.push(item.route as Href);
              }}
              style={[
                styles.navItem,
                {
                  backgroundColor: active ? colors.primarySoft : 'transparent',
                },
              ]}
            >
              <Icon size={17} color={active ? colors.primary : colors.textSecondary} />
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: active ? '700' : '500',
                  color: active ? colors.primary : colors.textSecondary,
                }}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View style={[styles.sidebarFooter, { borderTopColor: colors.border }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 10 }}>
          <UserCheck size={16} color={colors.primary} />
          <View style={{ flex: 1 }}>
            <Text numberOfLines={1} style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }}>
              {session.fullName}
            </Text>
            <Text numberOfLines={1} style={{ fontSize: 11, color: colors.textMuted }}>
              {session.role.toUpperCase()}
            </Text>
          </View>
        </View>
        <View style={{ gap: 6 }}>
          {session.isSandboxMode ? (
            <Button
              title="Shop App"
              variant="outline"
              size="sm"
              icon={<ArrowLeft size={14} color={colors.textPrimary} />}
              onPress={() => router.replace('/')}
              fullWidth
            />
          ) : null}
          <Button
            title="Logout"
            variant="ghost"
            size="sm"
            icon={<LogOut size={14} color={colors.danger} />}
            onPress={handleLogout}
            fullWidth
          />
        </View>
      </View>
    </View>
  );

  return (
    <SafeAreaView style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.layoutRow, { flexDirection: isDesktop ? 'row' : 'column' }]}>
        {isDesktop ? (
          <View
            style={[
              styles.sidebar,
              { backgroundColor: colors.surface, borderRightColor: colors.border },
            ]}
          >
            {sidebarContent}
          </View>
        ) : (
          <View
            style={[
              styles.mobileTopBar,
              { backgroundColor: colors.surface, borderBottomColor: colors.border },
            ]}
          >
            <View style={styles.mobileHeaderRow}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <LogoMark size={26} />
                <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                  {session.role === 'super_admin' ? 'Admin' : 'Salesman'}
                </Text>
                <Badge
                  label={session.isSandboxMode ? 'SANDBOX' : session.role.toUpperCase()}
                  tone={session.isSandboxMode ? 'warning' : 'primary'}
                />
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                {session.isSandboxMode ? (
                  <Pressable
                    onPress={() => router.replace('/')}
                    style={[styles.iconChip, { borderColor: colors.border }]}
                  >
                    <ArrowLeft size={15} color={colors.textPrimary} />
                  </Pressable>
                ) : null}
                <Pressable
                  onPress={handleLogout}
                  style={[styles.iconChip, { borderColor: colors.border }]}
                >
                  <LogOut size={15} color={colors.danger} />
                </Pressable>
              </View>
            </View>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.mobileNavScroll}
            >
              {visibleNav.map((item) => {
                const active = pathname === item.route;
                return (
                  <Pressable
                    key={item.route}
                    onPress={() => router.push(item.route as Href)}
                    style={[
                      styles.mobileNavPill,
                      {
                        backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                        borderColor: active ? colors.primary : colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: active ? '700' : '600',
                        color: active ? colors.primary : colors.textSecondary,
                      }}
                    >
                      {item.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        )}

        <View style={styles.mainColumn}>
          <View
            style={[
              styles.pageHeader,
              { backgroundColor: colors.surface, borderBottomColor: colors.border },
            ]}
          >
            <View style={{ flex: 1 }}>
              <Text style={[Typography.h2, { color: colors.textPrimary }]}>{title}</Text>
              {subtitle ? (
                <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>{subtitle}</Text>
              ) : null}
            </View>
            {headerAction}
          </View>

          <ScrollView contentContainerStyle={styles.mainScroll}>
            {session.isSandboxMode ? (
              <View
                style={[
                  styles.sandboxBannerInline,
                  { backgroundColor: colors.warningSoft, borderColor: colors.warning },
                ]}
              >
                <AlertTriangle size={15} color={colors.warning} />
                <Text style={{ flex: 1, fontSize: 11, color: colors.textPrimary }}>
                  <Text style={{ fontWeight: '700' }}>PENDING SUPABASE CONFIGURATION: </Text>
                  Showing real local SQLite records in sandbox mode. Production Admin auth, cloud RLS & server-side UTR verification require Supabase `.env` & migrations.
                </Text>
              </View>
            ) : null}
            {children}
          </ScrollView>
        </View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  centerWrap: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.lg },
  loginScroll: { flexGrow: 1, justifyContent: 'center', padding: Spacing.lg },
  loginContainer: { width: '100%', maxWidth: 460, alignSelf: 'center' },
  loginBrandRow: { flexDirection: 'row', justifyContent: 'flex-start', marginBottom: 12 },
  backPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  loginCard: { padding: Spacing.lg },
  statusBanner: {
    flexDirection: 'row',
    gap: 10,
    padding: 12,
    borderRadius: Radii.md,
    borderWidth: 1,
    marginBottom: Spacing.md,
  },
  roleChip: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  layoutRow: { flex: 1 },
  sidebar: {
    width: 244,
    borderRightWidth: 1,
    padding: Spacing.md,
  },
  sidebarInner: { flex: 1 },
  brandHeader: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingBottom: 12 },
  sandboxBadge: {
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: Radii.sm,
    borderWidth: 1,
    marginBottom: 4,
  },
  navItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: Radii.md,
  },
  sidebarFooter: {
    borderTopWidth: 1,
    paddingTop: 12,
  },
  mobileTopBar: {
    borderBottomWidth: 1,
    paddingTop: 8,
    paddingBottom: 10,
  },
  mobileHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.md,
    marginBottom: 8,
  },
  iconChip: {
    padding: 7,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  mobileNavScroll: {
    paddingHorizontal: Spacing.md,
    gap: 8,
  },
  mobileNavPill: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: Radii.pill,
    borderWidth: 1,
  },
  mainColumn: { flex: 1 },
  pageHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.lg,
    paddingVertical: 14,
    borderBottomWidth: 1,
    gap: 12,
  },
  mainScroll: {
    padding: Spacing.md,
    paddingBottom: 40,
    maxWidth: 1180,
    width: '100%',
    alignSelf: 'center',
  },
  sandboxBannerInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
    marginBottom: Spacing.md,
  },
});
