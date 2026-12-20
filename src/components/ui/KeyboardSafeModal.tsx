import React, { type ComponentRef, useRef } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  type ModalProps,
  Platform,
  StyleSheet,
  View,
} from 'react-native';
import {
  KeyboardCoordinatorProvider,
  useAndroidKeyboardOverlap,
} from '@/components/ui/KeyboardAwareScrollView';
import { Spacing } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';

interface KeyboardSafeModalProps {
  visible: boolean;
  onRequestClose: () => void;
  variant?: 'center' | 'sheet';
  animationType?: ModalProps['animationType'];
  children: React.ReactNode;
}

/**
 * Wraps centered dialogs and bottom-sheet Modals with iOS padding avoidance,
 * Android edge-to-edge/dialog keyboard overlap measurement, and KeyboardCoordinatorProvider
 * so form fields & action buttons inside Modals never hide behind the keyboard.
 */
export function KeyboardSafeModal({
  visible,
  onRequestClose,
  variant = 'center',
  animationType,
  children,
}: KeyboardSafeModalProps) {
  const { colors } = useAppTheme();
  const backdropRef = useRef<ComponentRef<typeof View> | null>(null);
  const androidOverlap = useAndroidKeyboardOverlap(backdropRef, visible);

  return (
    <Modal
      visible={visible}
      transparent
      animationType={animationType ?? (variant === 'sheet' ? 'slide' : 'fade')}
      onRequestClose={onRequestClose}
    >
      <View
        ref={backdropRef}
        collapsable={false}
        style={[
          styles.backdrop,
          variant === 'sheet' ? styles.sheetAlign : styles.centerAlign,
          {
            backgroundColor: colors.overlay,
            paddingBottom:
              Platform.OS === 'android'
                ? (variant === 'sheet' ? 0 : Spacing.lg) + androidOverlap
                : variant === 'sheet'
                  ? 0
                  : Spacing.lg,
          },
        ]}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={variant === 'sheet' ? styles.sheetKav : styles.centerKav}
        >
          <KeyboardCoordinatorProvider>{children}</KeyboardCoordinatorProvider>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
  },
  centerAlign: {
    justifyContent: 'center',
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.lg,
  },
  sheetAlign: {
    justifyContent: 'flex-end',
  },
  centerKav: {
    width: '100%',
    maxHeight: '92%',
  },
  sheetKav: {
    width: '100%',
    maxHeight: '92%',
  },
});
