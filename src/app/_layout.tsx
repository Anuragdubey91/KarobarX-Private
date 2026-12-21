import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { router, Stack, useGlobalSearchParams, usePathname } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { LogoMark } from '@/components/ui/LogoMark';
import { StaffAccessDeniedScreen } from '@/components/ui/ShopRouteGuard';
import { ToastHost } from '@/components/ui/ToastHost';
import { AppUpdatePromptModal } from '@/components/updates/AppUpdatePromptModal';
import { getDatabase, isOpfsLockError, OpfsMultiTabLockError } from '@/database/sqlite';
import { resolveShopkeeperRouteAccess } from '@/features/auth/authRouting';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useNetworkSync } from '@/hooks/useNetworkSync';
import { loadActiveUserBusinessContext, restoreAuthSession } from '@/services/authService';
import { setupNotificationsAsync } from '@/services/notificationService';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore } from '@/stores/authStore';
import { useSettingsStore } from '@/stores/settingsStore';

SplashScreen.preventAutoHideAsync().catch(() => undefined);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000 * 30,
      retry: 1,
    },
  },
});

function AppShell() {
  const { isDark, colors } = useAppTheme();
  useNetworkSync();

  const pathname = usePathname();
  const searchParams = useGlobalSearchParams<{ mode?: string | string[] }>();
  const settingsHydrated = useSettingsStore((s) => s.hydrated);
  const hasSeenOnboarding = useSettingsStore((s) => s.hasSeenOnboarding);
  const authInitialized = useAuthStore((s) => s.initialized);
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);
  const activeShop = useAuthStore((s) => s.activeShop);
  const entitlement = useAuthStore((s) => s.entitlement);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const isOfflineSession = useAuthStore((s) => s.isOfflineSession);
  const adminInitialized = useAdminStore((s) => s.initialized);
  const adminVerifying = useAdminStore((s) => s.verifying);
  const adminServerVerified = useAdminStore((s) => s.serverVerified);
  const adminSession = useAdminStore((s) => s.session);
  const isAdminSessionExpired = useAdminStore((s) => s.isSessionExpired);

  const routeAccess = resolveShopkeeperRouteAccess({
    pathname,
    searchParams,
    settingsHydrated,
    hasSeenOnboarding,
    authInitialized,
    adminInitialized,
    adminVerifying,
    adminServerVerified,
    adminSession,
    adminSessionExpired: isAdminSessionExpired(),
    user,
    business,
    activeShop,
    entitlement,
    activeStaff,
    isOfflineSession,
  });

  useEffect(() => {
    if (routeAccess.redirectHref) {
      router.replace(routeAccess.redirectHref);
    }
  }, [routeAccess.redirectHref]);

  return (
    <>
      <StatusBar style={isDark ? 'light' : 'dark'} />
      <Stack screenOptions={{ headerShown: false, animation: 'slide_from_right' }} />
      {routeAccess.redirectHref ? (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background, zIndex: 40 }]} />
      ) : routeAccess.deniedPermission ? (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background, zIndex: 40 }]}>
          <StaffAccessDeniedScreen requiredPermission={routeAccess.deniedPermission} />
        </View>
      ) : null}
      <AppUpdatePromptModal />
      <ToastHost />
    </>
  );
}

export default function RootLayout() {
  const [bootReady, setBootReady] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [isOpfsTabLock, setIsOpfsTabLock] = useState(false);
  const [isAuthRedirectLock, setIsAuthRedirectLock] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        await useSettingsStore.getState().hydrate();
        // Process any Supabase email verification / login callback tokens FIRST
        await restoreAuthSession({ skipBusinessLoad: true });
        // Open SQLite / OPFS once safely with Web multi-tab/retry protection
        await getDatabase();
        await loadActiveUserBusinessContext();
        setupNotificationsAsync().catch(() => undefined);
        if (mounted) {
          setBootError(null);
          setIsOpfsTabLock(false);
          setIsAuthRedirectLock(false);
          setBootReady(true);
        }
      } catch (err) {
        if (mounted) {
          const opfsLocked = isOpfsLockError(err);
          setIsOpfsTabLock(opfsLocked);
          setIsAuthRedirectLock(err instanceof OpfsMultiTabLockError && err.isAuthCallback);
          setBootError(err instanceof Error ? err.message : 'Failed to initialize KarobarX');
        }
      } finally {
        SplashScreen.hideAsync().catch(() => undefined);
      }
    })();
    return () => {
      mounted = false;
    };
  }, [attempt]);

  if (bootError) {
    return (
      <View style={styles.center}>
        <LogoMark size={52} />
        <Text style={styles.errTitle}>
          {isOpfsTabLock
            ? isAuthRedirectLock
              ? 'Email Verified — Switch to Your Open Tab'
              : 'KarobarX Is Open in Another Tab'
            : 'Unable to start KarobarX'}
        </Text>
        <Text style={styles.errMsg}>{bootError}</Text>
        <Pressable
          onPress={() => {
            setBootError(null);
            setIsOpfsTabLock(false);
            setIsAuthRedirectLock(false);
            setAttempt((n) => n + 1);
          }}
          style={styles.retryBtn}
        >
          <Text style={styles.retryText}>
            {isOpfsTabLock ? 'Retry Opening Database' : 'Retry'}
          </Text>
        </Pressable>
      </View>
    );
  }

  if (!bootReady) {
    return (
      <View style={styles.center}>
        <LogoMark size={56} />
        <Text style={styles.brand}>KarobarX</Text>
        <ActivityIndicator size="small" color="#1E40AF" style={{ marginTop: 16 }} />
      </View>
    );
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <QueryClientProvider client={queryClient}>
          <AppShell />
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#F8FAFC',
    padding: 24,
  },
  brand: {
    fontSize: 22,
    fontWeight: '700',
    color: '#0F172A',
    marginTop: 12,
  },
  errTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#0F172A',
    marginTop: 14,
  },
  errMsg: {
    fontSize: 13,
    color: '#64748B',
    textAlign: 'center',
    marginTop: 6,
    maxWidth: 340,
  },
  retryBtn: {
    marginTop: 16,
    backgroundColor: '#1E40AF',
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 8,
  },
  retryText: {
    color: '#FFFFFF',
    fontWeight: '600',
    fontSize: 14,
  },
});
