import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import Animated, { FadeInUp, FadeOutUp } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Radii, Spacing } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useToastStore } from '@/stores/toastStore';

export function ToastHost() {
  const insets = useSafeAreaInsets();
  const { colors } = useAppTheme();
  const current = useToastStore((s) => s.current);
  const dismiss = useToastStore((s) => s.dismiss);

  if (!current) return null;

  const palette = {
    success: { bg: colors.success, icon: <CheckCircle2 size={17} color="#FFFFFF" /> },
    error: { bg: colors.danger, icon: <XCircle size={17} color="#FFFFFF" /> },
    warning: { bg: colors.warning, icon: <AlertTriangle size={17} color="#FFFFFF" /> },
    info: { bg: colors.textPrimary, icon: <Info size={17} color="#FFFFFF" /> },
  }[current.kind];

  return (
    <Animated.View
      entering={FadeInUp.duration(180)}
      exiting={FadeOutUp.duration(160)}
      style={[
        styles.container,
        {
          top: insets.top + 8,
          backgroundColor: palette.bg,
        },
      ]}
    >
      {palette.icon}
      <Text style={styles.text} numberOfLines={3}>
        {current.message}
      </Text>
      <Pressable onPress={dismiss} hitSlop={8}>
        <X size={16} color="#FFFFFF" />
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'absolute',
    left: Spacing.md,
    right: Spacing.md,
    zIndex: 9999,
    borderRadius: Radii.lg,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    shadowColor: '#000',
    shadowOpacity: 0.16,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  text: {
    flex: 1,
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
    lineHeight: 18,
  },
});
