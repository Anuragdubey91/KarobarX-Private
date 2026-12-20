import { Mic, ScanBarcode, Search, X } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, TextInput, View } from 'react-native';
import { Radii, Spacing } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';

interface SearchBarProps {
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  onScanPress?: () => void;
  onVoicePress?: () => void;
}

export function SearchBar({
  value,
  onChangeText,
  placeholder = 'Search...',
  onScanPress,
  onVoicePress,
}: SearchBarProps) {
  const { colors } = useAppTheme();

  return (
    <View style={styles.row}>
      <View
        style={[
          styles.box,
          { backgroundColor: colors.surface, borderColor: colors.borderStrong },
        ]}
      >
        <Search size={17} color={colors.textMuted} />
        <TextInput
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={colors.textMuted}
          style={[styles.input, { color: colors.textPrimary }]}
          returnKeyType="search"
        />
        {value.length > 0 ? (
          <Pressable onPress={() => onChangeText('')} hitSlop={8}>
            <X size={16} color={colors.textMuted} />
          </Pressable>
        ) : null}
      </View>
      {onVoicePress ? (
        <Pressable
          onPress={onVoicePress}
          style={({ pressed }) => [
            styles.scanBtn,
            {
              backgroundColor: colors.surface,
              borderColor: colors.borderStrong,
              opacity: pressed ? 0.75 : 1,
            },
          ]}
        >
          <Mic size={19} color={colors.primary} />
        </Pressable>
      ) : null}
      {onScanPress ? (
        <Pressable
          onPress={onScanPress}
          style={({ pressed }) => [
            styles.scanBtn,
            {
              backgroundColor: colors.surface,
              borderColor: colors.borderStrong,
              opacity: pressed ? 0.75 : 1,
            },
          ]}
        >
          <ScanBarcode size={19} color={colors.primary} />
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
  },
  box: {
    flex: 1,
    height: 42,
    borderRadius: Radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 11,
    gap: 8,
  },
  input: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 8,
  },
  scanBtn: {
    width: 42,
    height: 42,
    borderRadius: Radii.md,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
