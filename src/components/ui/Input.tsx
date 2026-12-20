import React, { type ComponentRef, useRef } from 'react';
import {
  StyleSheet,
  Text,
  TextInput,
  View,
  type KeyboardTypeOptions,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';
import { useKeyboardCoordinator } from '@/components/ui/KeyboardAwareScrollView';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';

interface InputProps extends TextInputProps {
  label?: string;
  error?: string;
  helper?: string;
  leftIcon?: React.ReactNode;
  rightElement?: React.ReactNode;
  containerStyle?: ViewStyle;
  keyboardType?: KeyboardTypeOptions;
}

export function Input({
  label,
  error,
  helper,
  leftIcon,
  rightElement,
  containerStyle,
  style,
  onFocus,
  onBlur,
  onContentSizeChange,
  ...rest
}: InputProps) {
  const { colors } = useAppTheme();
  const coordinator = useKeyboardCoordinator();
  const wrapperRef = useRef<ComponentRef<typeof View> | null>(null);

  return (
    <View ref={wrapperRef} collapsable={false} style={[styles.wrapper, containerStyle]}>
      {label ? (
        <Text style={[styles.label, { color: colors.textSecondary }]}>{label}</Text>
      ) : null}
      <View
        style={[
          styles.inputBox,
          {
            backgroundColor: colors.surface,
            borderColor: error ? colors.danger : colors.borderStrong,
          },
        ]}
      >
        {leftIcon ? <View style={styles.left}>{leftIcon}</View> : null}
        <TextInput
          placeholderTextColor={colors.textMuted}
          style={[
            styles.input,
            { color: colors.textPrimary },
            rest.multiline ? styles.multiline : undefined,
            style,
          ]}
          onFocus={(e) => {
            coordinator?.notifyInputFocus(wrapperRef, Boolean(rest.multiline));
            onFocus?.(e);
          }}
          onBlur={(e) => {
            coordinator?.notifyInputBlur(wrapperRef);
            onBlur?.(e);
          }}
          onContentSizeChange={(e) => {
            if (rest.multiline) {
              coordinator?.notifyInputContentSizeChange(wrapperRef);
            }
            onContentSizeChange?.(e);
          }}
          {...rest}
        />
        {rightElement ? <View style={styles.right}>{rightElement}</View> : null}
      </View>
      {error ? (
        <Text style={[styles.error, { color: colors.danger }]}>{error}</Text>
      ) : helper ? (
        <Text style={[styles.helper, { color: colors.textMuted }]}>{helper}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    marginBottom: Spacing.sm,
  },
  label: {
    ...Typography.caption,
    marginBottom: 5,
  },
  inputBox: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: Radii.md,
    minHeight: 44,
    paddingHorizontal: 12,
  },
  left: {
    marginRight: 8,
  },
  right: {
    marginLeft: 8,
  },
  input: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 10,
  },
  multiline: {
    minHeight: 76,
    textAlignVertical: 'top',
  },
  error: {
    fontSize: 12,
    marginTop: 4,
    fontWeight: '500',
  },
  helper: {
    fontSize: 12,
    marginTop: 4,
  },
});
