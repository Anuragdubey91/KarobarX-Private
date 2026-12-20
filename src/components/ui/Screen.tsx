import { ArrowLeft } from 'lucide-react-native';
import { router } from 'expo-router';
import React, { type ComponentRef, useRef } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  KeyboardCoordinatorProvider,
  useAndroidKeyboardOverlap,
} from '@/components/ui/KeyboardAwareScrollView';
import { Spacing, Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';

interface ScreenProps {
  title?: string;
  subtitle?: string;
  showBack?: boolean;
  rightAction?: React.ReactNode;
  children: React.ReactNode;
  keyboardSafe?: boolean;
  edges?: ('top' | 'bottom' | 'left' | 'right')[];
}

export function Screen({
  title,
  subtitle,
  showBack = false,
  rightAction,
  children,
  keyboardSafe = true,
  edges = ['top', 'left', 'right'],
}: ScreenProps) {
  const { colors } = useAppTheme();
  const rootRef = useRef<ComponentRef<typeof View> | null>(null);
  const androidOverlap = useAndroidKeyboardOverlap(rootRef, keyboardSafe);

  const inner = (
    <View
      ref={rootRef}
      collapsable={false}
      style={[
        styles.flex,
        keyboardSafe && Platform.OS === 'android' && androidOverlap > 0
          ? { paddingBottom: androidOverlap }
          : undefined,
      ]}
    >
      {title || showBack || rightAction ? (
        <View
          style={[
            styles.header,
            { backgroundColor: colors.surface, borderBottomColor: colors.border },
          ]}
        >
          <View style={styles.headerLeft}>
            {showBack ? (
              <Pressable
                onPress={() => router.back()}
                hitSlop={10}
                style={({ pressed }) => [
                  styles.backBtn,
                  { opacity: pressed ? 0.6 : 1, borderColor: colors.border },
                ]}
              >
                <ArrowLeft size={18} color={colors.textPrimary} />
              </Pressable>
            ) : null}
            <View style={{ flexShrink: 1 }}>
              {title ? (
                <Text numberOfLines={1} style={[styles.title, { color: colors.textPrimary }]}>
                  {title}
                </Text>
              ) : null}
              {subtitle ? (
                <Text numberOfLines={1} style={[styles.subtitle, { color: colors.textMuted }]}>
                  {subtitle}
                </Text>
              ) : null}
            </View>
          </View>
          {rightAction ? <View style={styles.headerRight}>{rightAction}</View> : null}
        </View>
      ) : null}
      <View style={styles.flex}>{children}</View>
    </View>
  );

  return (
    <SafeAreaView edges={edges} style={[styles.flex, { backgroundColor: colors.background }]}>
      {keyboardSafe ? (
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <KeyboardCoordinatorProvider>{inner}</KeyboardCoordinatorProvider>
        </KeyboardAvoidingView>
      ) : (
        inner
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.md,
    paddingVertical: 12,
    borderBottomWidth: 1,
    gap: 10,
  },
  headerLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  backBtn: {
    width: 34,
    height: 34,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    ...Typography.h2,
  },
  subtitle: {
    fontSize: 12,
    marginTop: 1,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
});
