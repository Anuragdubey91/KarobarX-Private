import { type Href, Redirect, Tabs } from 'expo-router';
import {
  BookOpen,
  LayoutDashboard,
  LayoutGrid,
  Package,
  ReceiptText,
} from 'lucide-react-native';
import React from 'react';
import { isVerifiedPlatformRoleSession } from '@/features/auth/authRouting';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useTranslation } from '@/localization/i18n';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore } from '@/stores/authStore';

export default function TabsLayout() {
  const { colors } = useAppTheme();
  const { t } = useTranslation();
  const authInitialized = useAuthStore((s) => s.initialized);
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);
  const activeShop = useAuthStore((s) => s.activeShop);
  const entitlement = useAuthStore((s) => s.entitlement);
  const isOfflineSession = useAuthStore((s) => s.isOfflineSession);
  const adminInitialized = useAdminStore((s) => s.initialized);
  const adminVerifying = useAdminStore((s) => s.verifying);
  const adminServerVerified = useAdminStore((s) => s.serverVerified);
  const adminSession = useAdminStore((s) => s.session);
  const isAdminSessionExpired = useAdminStore((s) => s.isSessionExpired);

  if (!authInitialized) return null;
  if (!user) return <Redirect href="/(auth)/login" />;
  if (!isOfflineSession && (!adminInitialized || adminVerifying)) return null;

  if (
    isVerifiedPlatformRoleSession({
      adminSession,
      adminServerVerified,
      adminSessionExpired: isAdminSessionExpired(),
      userId: user.id,
      isOfflineSession,
    })
  ) {
    return <Redirect href={'/admin' as Href} />;
  }

  if (!business) return <Redirect href="/business-setup" />;
  if (activeShop?.login_status === 'locked') return <Redirect href="/(auth)/login" />;
  if (activeShop?.account_status === 'suspended' || entitlement?.effectiveStatus === 'suspended') {
    return <Redirect href="/subscription" />;
  }

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.primary,
        tabBarInactiveTintColor: colors.tabInactive,
        tabBarStyle: {
          backgroundColor: colors.tabBar,
          borderTopColor: colors.border,
          borderTopWidth: 1,
          height: 60,
          paddingBottom: 6,
          paddingTop: 6,
        },
        tabBarLabelStyle: {
          fontSize: 11,
          fontWeight: '600',
        },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: t('tabHome'),
          tabBarIcon: ({ color, size }) => <LayoutDashboard size={size - 2} color={color} />,
        }}
      />
      <Tabs.Screen
        name="pos"
        options={{
          title: t('tabPos'),
          tabBarIcon: ({ color, size }) => <ReceiptText size={size - 2} color={color} />,
        }}
      />
      <Tabs.Screen
        name="inventory"
        options={{
          title: t('tabInventory'),
          tabBarIcon: ({ color, size }) => <Package size={size - 2} color={color} />,
        }}
      />
      <Tabs.Screen
        name="khata"
        options={{
          title: t('tabKhata'),
          tabBarIcon: ({ color, size }) => <BookOpen size={size - 2} color={color} />,
        }}
      />
      <Tabs.Screen
        name="more"
        options={{
          title: t('tabMore'),
          tabBarIcon: ({ color, size }) => <LayoutGrid size={size - 2} color={color} />,
        }}
      />
    </Tabs>
  );
}
