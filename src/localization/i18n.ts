import { TRANSLATIONS, type TranslationKey } from '@/localization/translations';
import { useSettingsStore } from '@/stores/settingsStore';

export function useTranslation() {
  const language = useSettingsStore((s) => s.language);
  const dict = TRANSLATIONS[language] ?? TRANSLATIONS.en;

  const t = (key: TranslationKey): string => {
    return dict[key] ?? TRANSLATIONS.en[key];
  };

  return { t, language };
}
