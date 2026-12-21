import { type Href, Redirect, router } from 'expo-router';
import { BookOpenCheck, CloudCog, ReceiptText } from 'lucide-react-native';
import React, { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button } from '@/components/ui/Button';
import { LogoMark } from '@/components/ui/LogoMark';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { isVerifiedPlatformRoleSession } from '@/features/auth/authRouting';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAdminStore } from '@/stores/adminStore';
import { useAuthStore } from '@/stores/authStore';
import { useSettingsStore } from '@/stores/settingsStore';

const SLIDES = [
  {
    key: 'billing',
    titleEn: 'Fast GST & Non-GST Billing',
    titleHi: 'तेज़ GST और सामान्य बिलिंग',
    descEn:
      'Create bills in seconds with barcode scanning, automatic tax calculation, partial payments, and instant WhatsApp PDF invoices.',
    descHi:
      'बारकोड स्कैन, ऑटोमैटिक टैक्स, आंशिक भुगतान और WhatsApp PDF बिल के साथ सेकंडों में बिल बनाएं।',
    icon: ReceiptText,
  },
  {
    key: 'khata',
    titleEn: 'Smart Udhaar & Inventory',
    titleHi: 'आसान उधार खाता और स्टॉक',
    descEn:
      'Track every customer and supplier jama/baaki entry with verified ledger balances, stock movement history, and low-stock alerts.',
    descHi:
      'ग्राहक और सप्लायर के हर जमा/बाकी का सटीक हिसाब, स्टॉक मूवमेंट और कम स्टॉक अलर्ट पाएं।',
    icon: BookOpenCheck,
  },
  {
    key: 'offline',
    titleEn: 'Built Offline-First',
    titleHi: 'बिना इंटरनेट भी 100% काम करे',
    descEn:
      'Bill customers and manage stock even with zero network. All records sync safely to the cloud as soon as you reconnect.',
    descHi:
      'बिना इंटरनेट के भी बिल बनाएं और स्टॉक संभालें। नेटवर्क आने पर डेटा अपने आप क्लाउड में सिंक हो जाएगा।',
    icon: CloudCog,
  },
];

export default function OnboardingScreen() {
  const { colors } = useAppTheme();
  const language = useSettingsStore((s) => s.language);
  const setLanguage = useSettingsStore((s) => s.setLanguage);
  const markOnboardingSeen = useSettingsStore((s) => s.markOnboardingSeen);
  const user = useAuthStore((s) => s.user);
  const isOfflineSession = useAuthStore((s) => s.isOfflineSession);
  const adminInitialized = useAdminStore((s) => s.initialized);
  const adminVerifying = useAdminStore((s) => s.verifying);
  const adminServerVerified = useAdminStore((s) => s.serverVerified);
  const adminSession = useAdminStore((s) => s.session);
  const isAdminSessionExpired = useAdminStore((s) => s.isSessionExpired);
  const [step, setStep] = useState(0);

  if (user && !isOfflineSession && (!adminInitialized || adminVerifying)) {
    return (
      <SafeAreaView style={[styles.container, { backgroundColor: colors.background, justifyContent: 'center', alignItems: 'center' }]}>
        <ActivityIndicator size="small" color={colors.primary} />
      </SafeAreaView>
    );
  }

  if (
    user &&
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

  const slide = SLIDES[step];
  const Icon = slide.icon;

  const finish = async () => {
    await markOnboardingSeen();
    router.replace('/(auth)/login');
  };

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: colors.background }]}>
      <View style={styles.topBar}>
        <View style={styles.brandRow}>
          <LogoMark size={30} />
          <Text style={[styles.brandName, { color: colors.textPrimary }]}>KarobarX</Text>
        </View>
        <View style={[styles.langSwitch, { backgroundColor: colors.surfaceMuted, borderColor: colors.border }]}>
          <Pressable
            onPress={() => setLanguage('en')}
            style={[
              styles.langBtn,
              language === 'en' ? { backgroundColor: colors.surface } : undefined,
            ]}
          >
            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }}>EN</Text>
          </Pressable>
          <Pressable
            onPress={() => setLanguage('hi')}
            style={[
              styles.langBtn,
              language === 'hi' ? { backgroundColor: colors.surface } : undefined,
            ]}
          >
            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }}>हिन्दी</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.centerContent}>
        <View
          style={[
            styles.iconCard,
            { backgroundColor: colors.primarySoft, borderColor: colors.border },
          ]}
        >
          <Icon size={44} color={colors.primary} strokeWidth={1.8} />
        </View>

        <Text style={[styles.title, { color: colors.textPrimary }]}>
          {language === 'hi' ? slide.titleHi : slide.titleEn}
        </Text>
        <Text style={[styles.desc, { color: colors.textSecondary }]}>
          {language === 'hi' ? slide.descHi : slide.descEn}
        </Text>

        <View style={styles.dots}>
          {SLIDES.map((s, idx) => (
            <View
              key={s.key}
              style={[
                styles.dot,
                {
                  width: idx === step ? 24 : 8,
                  backgroundColor: idx === step ? colors.primary : colors.borderStrong,
                },
              ]}
            />
          ))}
        </View>
      </View>

      <View style={styles.footer}>
        {step < SLIDES.length - 1 ? (
          <View style={styles.btnRow}>
            <Button
              title={language === 'hi' ? 'छोड़ें' : 'Skip'}
              variant="ghost"
              onPress={finish}
              style={{ flex: 1 }}
            />
            <Button
              title={language === 'hi' ? 'आगे बढ़ें' : 'Continue'}
              onPress={() => setStep((s) => s + 1)}
              style={{ flex: 2 }}
            />
          </View>
        ) : (
          <Button
            title={language === 'hi' ? 'शुरू करें' : 'Get Started'}
            onPress={finish}
            size="lg"
            fullWidth
          />
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    padding: Spacing.lg,
    justifyContent: 'space-between',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  brandName: {
    ...Typography.h2,
  },
  langSwitch: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  langBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 7,
  },
  centerContent: {
    alignItems: 'center',
    paddingHorizontal: Spacing.sm,
  },
  iconCard: {
    width: 96,
    height: 96,
    borderRadius: 24,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 28,
  },
  title: {
    ...Typography.h1,
    textAlign: 'center',
    marginBottom: 12,
  },
  desc: {
    ...Typography.body,
    textAlign: 'center',
    lineHeight: 22,
    maxWidth: 330,
  },
  dots: {
    flexDirection: 'row',
    gap: 6,
    marginTop: 28,
  },
  dot: {
    height: 8,
    borderRadius: 4,
  },
  footer: {
    paddingBottom: Spacing.sm,
  },
  btnRow: {
    flexDirection: 'row',
    gap: 10,
  },
});
