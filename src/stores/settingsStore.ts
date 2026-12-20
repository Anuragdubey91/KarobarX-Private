import * as Localization from 'expo-localization';
import { create } from 'zustand';
import type { ThemeMode } from '@/constants/theme';
import type { AppLanguage } from '@/localization/translations';
import { getSecureItem, setSecureItem } from '@/utils/secureStorage';

const SETTINGS_KEY = 'karobarx_app_prefs_v1';

interface PersistedPrefs {
  themeMode: ThemeMode;
  language: AppLanguage;
  lowStockAlerts: boolean;
  paymentReminders: boolean;
  backupReminders: boolean;
  hasSeenOnboarding: boolean;
}

interface SettingsState extends PersistedPrefs {
  hydrated: boolean;
  hydrate: () => Promise<void>;
  setThemeMode: (mode: ThemeMode) => Promise<void>;
  setLanguage: (lang: AppLanguage) => Promise<void>;
  setAlertPref: (key: 'lowStockAlerts' | 'paymentReminders' | 'backupReminders', value: boolean) => Promise<void>;
  markOnboardingSeen: () => Promise<void>;
}

const defaultLanguage: AppLanguage =
  Localization.getLocales()[0]?.languageCode === 'hi' ? 'hi' : 'en';

async function persistPrefs(state: PersistedPrefs): Promise<void> {
  await setSecureItem(SETTINGS_KEY, JSON.stringify(state));
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  themeMode: 'light',
  language: defaultLanguage,
  lowStockAlerts: true,
  paymentReminders: true,
  backupReminders: true,
  hasSeenOnboarding: false,
  hydrated: false,

  hydrate: async () => {
    try {
      const raw = await getSecureItem(SETTINGS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedPrefs>;
        set({
          themeMode: parsed.themeMode ?? 'light',
          language: parsed.language ?? defaultLanguage,
          lowStockAlerts: parsed.lowStockAlerts ?? true,
          paymentReminders: parsed.paymentReminders ?? true,
          backupReminders: parsed.backupReminders ?? true,
          hasSeenOnboarding: parsed.hasSeenOnboarding ?? false,
          hydrated: true,
        });
        return;
      }
    } catch {
      // Ignore corrupt local pref
    }
    set({ hydrated: true });
  },

  setThemeMode: async (themeMode) => {
    set({ themeMode });
    const s = get();
    await persistPrefs({
      themeMode,
      language: s.language,
      lowStockAlerts: s.lowStockAlerts,
      paymentReminders: s.paymentReminders,
      backupReminders: s.backupReminders,
      hasSeenOnboarding: s.hasSeenOnboarding,
    });
  },

  setLanguage: async (language) => {
    set({ language });
    const s = get();
    await persistPrefs({
      themeMode: s.themeMode,
      language,
      lowStockAlerts: s.lowStockAlerts,
      paymentReminders: s.paymentReminders,
      backupReminders: s.backupReminders,
      hasSeenOnboarding: s.hasSeenOnboarding,
    });
  },

  setAlertPref: async (key, value) => {
    set({ [key]: value } as Partial<SettingsState>);
    const s = get();
    await persistPrefs({
      themeMode: s.themeMode,
      language: s.language,
      lowStockAlerts: key === 'lowStockAlerts' ? value : s.lowStockAlerts,
      paymentReminders: key === 'paymentReminders' ? value : s.paymentReminders,
      backupReminders: key === 'backupReminders' ? value : s.backupReminders,
      hasSeenOnboarding: s.hasSeenOnboarding,
    });
  },

  markOnboardingSeen: async () => {
    set({ hasSeenOnboarding: true });
    const s = get();
    await persistPrefs({
      themeMode: s.themeMode,
      language: s.language,
      lowStockAlerts: s.lowStockAlerts,
      paymentReminders: s.paymentReminders,
      backupReminders: s.backupReminders,
      hasSeenOnboarding: true,
    });
  },
}));
