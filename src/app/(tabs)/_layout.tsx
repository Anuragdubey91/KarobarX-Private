import { Redirect, Tabs } from 'expo-router';
import {
  BookOpen,
  LayoutDashboard,
  LayoutGrid,
  Package,
  ReceiptText,
} from 'lucide-react-native';
import React from 'react';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useTranslation } from '@/localization/i18n';
import { useAuthStore } from '@/stores/authStore';

export default function TabsLayout() {
  const { colors } = useAppTheme();
  const { t } = useTranslation();
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);

  if (!user) return <Redirect href="/(auth)/login" />;
  if (!business) return <Redirect href="/business-setup" />;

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
