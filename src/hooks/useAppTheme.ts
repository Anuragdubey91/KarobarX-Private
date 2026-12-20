import { useColorScheme } from 'react-native';
import { DarkColors, LightColors, type AppColors } from '@/constants/theme';
import { useSettingsStore } from '@/stores/settingsStore';

export function useAppTheme(): { colors: AppColors; isDark: boolean } {
  const systemScheme = useColorScheme();
  const mode = useSettingsStore((s) => s.themeMode);
  const isDark = mode === 'dark' || (mode === 'system' && systemScheme === 'dark');
  return {
    colors: isDark ? DarkColors : LightColors,
    isDark,
  };
}
