import {
  AlertCircle,
  Check,
  CheckCircle2,
  Mic,
  RotateCcw,
  Square,
  X,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  getSpeechAvailabilityDetails,
  type ParsedVoiceProduct,
  parseVoiceNavigationTarget,
  parseVoiceProductEntry,
  parseVoiceSearchQuery,
  startVoiceRecognition,
  type VoiceLocale,
  type VoiceNavTarget,
  type VoiceRecognitionHandle,
  type VoiceRecognitionPhase,
} from '@/services/voiceService';
import { useSettingsStore } from '@/stores/settingsStore';

export type VoiceMode = 'search' | 'product' | 'query' | 'navigation';

interface VoiceModalProps {
  visible: boolean;
  mode: VoiceMode;
  title?: string;
  onClose: () => void;
  onConfirm: (result: {
    rawTranscript: string;
    searchText?: string;
    product?: ParsedVoiceProduct;
    navTarget?: VoiceNavTarget | null;
  }) => void;
}

export function VoiceModal({ visible, mode, title, onClose, onConfirm }: VoiceModalProps) {
  const { colors } = useAppTheme();
  const appLang = useSettingsStore((s) => s.language);
  const [locale, setLocale] = useState<VoiceLocale>(appLang === 'hi' ? 'hi-IN' : 'en-IN');
  const [phase, setPhase] = useState<VoiceRecognitionPhase>('idle');
  const [transcript, setTranscript] = useState('');
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const sessionRef = useRef<VoiceRecognitionHandle | null>(null);
  const availability = useMemo(() => getSpeechAvailabilityDetails(), []);

  const isListeningOrStarting = phase === 'requesting_permission' || phase === 'listening';
  const isBusy = isListeningOrStarting || phase === 'processing';

  const abortActiveSession = useCallback(() => {
    if (sessionRef.current) {
      sessionRef.current.abort();
      sessionRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!visible) {
      abortActiveSession();
    }
  }, [abortActiveSession, visible]);

  useEffect(() => {
    return () => {
      abortActiveSession();
    };
  }, [abortActiveSession]);

  useEffect(() => {
    if (!visible) return;
    const sub = AppState.addEventListener('change', (nextState) => {
      if ((nextState === 'background' || nextState === 'inactive') && sessionRef.current) {
        abortActiveSession();
        setPhase('error');
        setStatusNote(
          locale === 'hi-IN'
            ? 'ऐप बैकग्राउंड में जाने के कारण वॉइस कैप्चर रोका गया। जारी रखने के लिए Retry दबाएँ।'
            : 'Microphone paused because the app moved to background. Tap Retry to speak again.',
        );
      }
    });
    return () => {
      sub.remove();
    };
  }, [abortActiveSession, locale, visible]);

  const handleClose = () => {
    abortActiveSession();
    setPhase('idle');
    setStatusNote(null);
    onClose();
  };

  const parsedProduct = useMemo(() => {
    if (mode !== 'product' || !transcript.trim()) return null;
    return parseVoiceProductEntry(transcript);
  }, [mode, transcript]);

  const parsedSearch = useMemo(() => {
    if (mode !== 'search' || !transcript.trim()) return '';
    return parseVoiceSearchQuery(transcript);
  }, [mode, transcript]);

  const parsedNav = useMemo(() => {
    if (mode !== 'navigation' || !transcript.trim()) return null;
    return parseVoiceNavigationTarget(transcript);
  }, [mode, transcript]);

  const startListening = (targetLocale: VoiceLocale = locale) => {
    abortActiveSession();
    setStatusNote(null);
    setPhase('requesting_permission');
    sessionRef.current = startVoiceRecognition({
      locale: targetLocale,
      onStateChange: (nextPhase) => {
        setPhase(nextPhase);
      },
      onTranscript: (text) => {
        setTranscript(text);
      },
      onError: (msg) => {
        setStatusNote(msg);
      },
      onEnd: () => {
        sessionRef.current = null;
      },
    });
  };

  const stopListening = () => {
    if (!sessionRef.current) {
      setPhase('idle');
      return;
    }
    sessionRef.current.stop();
  };

  const toggleListening = () => {
    if (isListeningOrStarting || phase === 'processing') {
      stopListening();
      return;
    }
    startListening(locale);
  };

  const handleSelectLocale = (nextLocale: VoiceLocale) => {
    if (nextLocale === locale) return;
    if (isBusy) {
      abortActiveSession();
      setPhase('idle');
    }
    setStatusNote(null);
    setLocale(nextLocale);
  };

  const handleConfirm = () => {
    if (!transcript.trim()) return;
    if (mode === 'navigation' && !parsedNav) return;

    if (mode === 'product') {
      onConfirm({
        rawTranscript: transcript.trim(),
        product: parsedProduct ?? { name: transcript.trim() },
      });
    } else if (mode === 'search') {
      onConfirm({
        rawTranscript: transcript.trim(),
        searchText: parsedSearch || transcript.trim(),
      });
    } else if (mode === 'navigation') {
      onConfirm({
        rawTranscript: transcript.trim(),
        navTarget: parsedNav,
      });
    } else {
      onConfirm({ rawTranscript: transcript.trim() });
    }
    setTranscript('');
    handleClose();
  };

  const statusMeta = useMemo(() => {
    switch (phase) {
      case 'requesting_permission':
        return {
          label: locale === 'hi-IN' ? 'अनुमति जांच रहे हैं...' : 'Checking Microphone Permission...',
          bg: colors.primarySoft,
          fg: colors.primary,
        };
      case 'listening':
        return {
          label: locale === 'hi-IN' ? 'सुन रहे हैं...' : 'Listening...',
          bg: colors.dangerSoft,
          fg: colors.danger,
        };
      case 'processing':
        return {
          label: locale === 'hi-IN' ? 'प्रोसेस हो रहा है...' : 'Processing Speech...',
          bg: colors.warningSoft,
          fg: colors.warning,
        };
      case 'recognized':
        return {
          label: locale === 'hi-IN' ? 'आवाज़ पहचान ली गई' : 'Recognized',
          bg: colors.primarySoft,
          fg: colors.primary,
        };
      case 'error':
        return {
          label: locale === 'hi-IN' ? 'त्रुटि' : 'Error',
          bg: colors.dangerSoft,
          fg: colors.danger,
        };
      default:
        return {
          label: availability.available
            ? locale === 'hi-IN'
              ? 'बोलने के लिए तैयार'
              : 'Ready to Listen'
            : locale === 'hi-IN'
              ? 'कीबोर्ड माइक फ़ॉलबैक'
              : 'Keyboard Mic Fallback',
          bg: colors.surfaceMuted,
          fg: colors.textSecondary,
        };
    }
  }, [availability.available, colors, locale, phase]);

  return (
    <KeyboardSafeModal visible={visible} variant="center" animationType="fade" onRequestClose={handleClose}>
      <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border, maxHeight: '88%' }]}>
        <KeyboardAwareScrollView>
          <View style={styles.rowBetween}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>
              {title ||
                (mode === 'product'
                  ? 'Voice Product Entry'
                  : mode === 'search'
                    ? 'Voice Search'
                    : mode === 'navigation'
                      ? 'Voice Navigation'
                      : 'Voice Business Query')}
            </Text>
            <Pressable onPress={handleClose} accessibilityLabel="Close voice modal">
              <X size={20} color={colors.textMuted} />
            </Pressable>
          </View>

          <View style={styles.rowBetween}>
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
              {(
                [
                  { code: 'en-IN', label: 'English (IN)' },
                  { code: 'hi-IN', label: 'हिन्दी (Hindi)' },
                ] as const
              ).map((l) => {
                const active = locale === l.code;
                return (
                  <Pressable
                    key={l.code}
                    onPress={() => handleSelectLocale(l.code)}
                    style={[
                      styles.langChip,
                      {
                        backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                        borderColor: active ? colors.primary : colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: '600',
                        color: active ? colors.primary : colors.textSecondary,
                      }}
                    >
                      {l.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={[styles.statusBadge, { backgroundColor: statusMeta.bg, marginTop: 10 }]}>
              {phase === 'processing' || phase === 'requesting_permission' ? (
                <ActivityIndicator size="small" color={statusMeta.fg} />
              ) : phase === 'recognized' ? (
                <CheckCircle2 size={13} color={statusMeta.fg} />
              ) : phase === 'error' ? (
                <AlertCircle size={13} color={statusMeta.fg} />
              ) : null}
              <Text style={{ fontSize: 11, fontWeight: '700', color: statusMeta.fg }}>
                {statusMeta.label}
              </Text>
            </View>
          </View>

          <Pressable
            onPress={toggleListening}
            accessibilityRole="button"
            accessibilityLabel={isListeningOrStarting ? 'Stop Listening' : 'Start Listening'}
            style={[
              styles.micBtn,
              {
                backgroundColor: isBusy ? colors.dangerSoft : colors.primarySoft,
                borderColor: isBusy ? colors.danger : colors.primary,
              },
            ]}
          >
            {phase === 'processing' ? (
              <ActivityIndicator size="small" color={colors.danger} />
            ) : isListeningOrStarting ? (
              <Square size={22} color={colors.danger} />
            ) : (
              <Mic size={22} color={colors.primary} />
            )}
            <Text
              style={{
                fontSize: 13,
                fontWeight: '700',
                color: isBusy ? colors.danger : colors.primary,
              }}
            >
              {phase === 'requesting_permission'
                ? 'Starting Microphone... (Tap to Stop)'
                : phase === 'listening'
                  ? locale === 'hi-IN'
                    ? 'Stop Listening (सुनना बंद करें)'
                    : 'Stop Listening'
                  : phase === 'processing'
                    ? 'Processing... (Tap to Stop)'
                    : availability.available
                      ? locale === 'hi-IN'
                        ? 'बोलने के लिए माइक दबाएँ'
                        : 'Tap to Speak'
                      : 'Tap Mic for Status / Use Keyboard Mic'}
            </Text>
          </Pressable>

          {(isBusy || phase === 'error' || phase === 'recognized') && (
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
              {isBusy ? (
                <Pressable
                  onPress={() => {
                    abortActiveSession();
                    setPhase('idle');
                    setStatusNote(null);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Stop voice capture"
                  style={[
                    styles.actionChip,
                    { backgroundColor: colors.surfaceMuted, borderColor: colors.border },
                  ]}
                >
                  <Square size={14} color={colors.textSecondary} />
                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary }}>
                    Stop Listening
                  </Text>
                </Pressable>
              ) : (
                <Pressable
                  onPress={() => startListening(locale)}
                  accessibilityRole="button"
                  accessibilityLabel="Retry voice capture"
                  style={[
                    styles.actionChip,
                    { backgroundColor: colors.primarySoft, borderColor: colors.primary },
                  ]}
                >
                  <RotateCcw size={14} color={colors.primary} />
                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>
                    Retry
                  </Text>
                </Pressable>
              )}
            </View>
          )}

          {statusNote || (!availability.available && availability.reason) ? (
            <View
              style={[
                styles.noteBox,
                {
                  backgroundColor: phase === 'error' ? colors.dangerSoft : colors.warningSoft,
                  borderColor: phase === 'error' ? colors.danger : colors.warning,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: 11,
                  color: phase === 'error' ? colors.danger : colors.warning,
                  lineHeight: 16,
                }}
              >
                {statusNote ?? availability.reason}
              </Text>
            </View>
          ) : null}

          <Text style={{ fontSize: 11, fontWeight: '600', color: colors.textMuted, marginTop: 12, marginBottom: 4 }}>
            RECOGNIZED SPEECH (REVIEW / EDIT BEFORE APPLYING)
          </Text>
          <Input
            value={transcript}
            onChangeText={(text) => {
              setTranscript(text);
              if (phase === 'error') {
                setPhase(text.trim() ? 'recognized' : 'idle');
                setStatusNote(null);
              }
            }}
            placeholder={
              mode === 'product'
                ? 'e.g. Tata Salt price 28 purchase 22 qty 50 pcs'
                : mode === 'search'
                  ? 'e.g. Search Tata Salt / चाय दिखाओ'
                  : mode === 'navigation'
                    ? 'e.g. Open POS / Open Khata / रिपोर्ट खोलो'
                    : 'e.g. How much did I sell today?'
            }
            multiline
            style={styles.input}
            containerStyle={{ marginBottom: 0 }}
          />

          {mode === 'product' && parsedProduct ? (
            <View style={[styles.previewBox, { backgroundColor: colors.primarySoft, borderColor: colors.primary }]}>
              <Text style={{ fontSize: 11, fontWeight: '700', color: colors.primary, marginBottom: 4 }}>
                PARSED PRODUCT PREVIEW
              </Text>
              <Text style={{ fontSize: 12, color: colors.textPrimary }}>
                Name: <Text style={{ fontWeight: '700' }}>{parsedProduct.name || '-'}</Text>
              </Text>
              <Text style={{ fontSize: 12, color: colors.textSecondary }}>
                Sell: {parsedProduct.sellingPrice ?? '-'} • Buy: {parsedProduct.purchasePrice ?? '-'} • Qty:{' '}
                {parsedProduct.quantity ?? '-'} {parsedProduct.unit ?? ''}
              </Text>
            </View>
          ) : null}

          {mode === 'search' && parsedSearch ? (
            <View style={[styles.previewBox, { backgroundColor: colors.primarySoft, borderColor: colors.primary }]}>
              <Text style={{ fontSize: 12, color: colors.textPrimary }}>
                Search query: <Text style={{ fontWeight: '700' }}>{parsedSearch}</Text>
              </Text>
            </View>
          ) : null}

          {mode === 'navigation' && transcript.trim() ? (
            <View
              style={[
                styles.previewBox,
                {
                  backgroundColor: parsedNav ? colors.primarySoft : colors.warningSoft,
                  borderColor: parsedNav ? colors.primary : colors.warning,
                },
              ]}
            >
              <Text style={{ fontSize: 12, color: colors.textPrimary }}>
                {parsedNav
                  ? `Open screen: ${parsedNav.label}`
                  : 'Uncertain command — edit text or tap Retry (try POS, Inventory, Khata, Quotations, Deliveries, or Reports)'}
              </Text>
            </View>
          ) : null}

          <View style={{ flexDirection: 'row', gap: 8, marginTop: 14 }}>
            <Button title="Cancel" variant="outline" onPress={handleClose} style={{ flex: 1 }} />
            <Button
              title="Confirm & Apply"
              icon={<Check size={15} color="#FFFFFF" />}
              onPress={handleConfirm}
              disabled={!transcript.trim() || isBusy || (mode === 'navigation' && !parsedNav)}
              style={{ flex: 1 }}
            />
          </View>
        </KeyboardAwareScrollView>
      </View>
    </KeyboardSafeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'center', padding: Spacing.lg },
  card: { borderRadius: Radii.xl, borderWidth: 1, padding: Spacing.lg },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 },
  langChip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: Radii.md, borderWidth: 1 },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: Radii.md,
  },
  micBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 14,
    borderRadius: Radii.lg,
    borderWidth: 1,
    marginTop: 12,
  },
  actionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  noteBox: {
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  input: {
    minHeight: 70,
    fontSize: 13,
    textAlignVertical: 'top',
  },
  previewBox: {
    marginTop: 10,
    padding: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
});
