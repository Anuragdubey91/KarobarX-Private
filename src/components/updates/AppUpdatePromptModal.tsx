import { type Href, router, usePathname } from 'expo-router';
import { AlertTriangle, DownloadCloud, LifeBuoy, RefreshCw, ShieldCheck } from 'lucide-react-native';
import React, { useEffect, useState } from 'react';
import { Modal, StyleSheet, Text, View } from 'react-native';
import { Badge } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { getCurrentActiveAppRelease } from '@/database/repositories/adminRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import {
  applyCompatibleOtaUpdate,
  downloadAndInstallAndroidApk,
  evaluateReleaseAgainstInstalled,
  fetchPublishedReleaseManifest,
  type UpdateEvaluationResult,
} from '@/services/appUpdateService';
import { useToastStore } from '@/stores/toastStore';

export function AppUpdatePromptModal() {
  const { colors } = useAppTheme();
  const pathname = usePathname();
  const showToast = useToastStore((s) => s.show);

  const [evalResult, setEvalResult] = useState<UpdateEvaluationResult | null>(null);
  const [dismissedOptional, setDismissedOptional] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    fetchPublishedReleaseManifest(getCurrentActiveAppRelease)
      .then((release) => {
        if (!active) return;
        const evaluation = evaluateReleaseAgainstInstalled(release);
        if (evaluation.status === 'optional' || evaluation.status === 'mandatory') {
          setEvalResult(evaluation);
        } else {
          setEvalResult(null);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  if (!evalResult || !evalResult.release) return null;
  if (evalResult.status === 'optional' && dismissedOptional) return null;
  // Allow users to reach critical Account & Backup and Support & Plans screens when opened from mandatory modal
  if (pathname === '/settings/backup-export' || pathname === '/subscription') return null;

  const isMandatory = evalResult.status === 'mandatory';
  const rel = evalResult.release;

  const handleInstall = async () => {
    setBusy(true);
    try {
      if (evalResult.canApplyOta) {
        const ota = await applyCompatibleOtaUpdate(rel);
        showToast(ota.applied ? 'success' : 'info', ota.message);
        return;
      }
      const outcome = await downloadAndInstallAndroidApk(rel);
      showToast('success', outcome.message);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Update download failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={() => {
        if (!isMandatory) setDismissedOptional(true);
      }}
    >
      <View style={[styles.backdrop, { backgroundColor: colors.overlay }]}>
        <View style={[styles.dialog, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <View style={styles.headerRow}>
            {isMandatory ? (
              <AlertTriangle size={22} color={colors.danger} />
            ) : (
              <DownloadCloud size={22} color={colors.primary} />
            )}
            <Badge
              label={isMandatory ? 'MANDATORY UPDATE REQUIRED' : 'UPDATE AVAILABLE'}
              tone={isMandatory ? 'danger' : 'primary'}
            />
          </View>

          <Text style={[Typography.h2, { color: colors.textPrimary, marginTop: 10 }]}>
            KarobarX v{rel.version}
          </Text>
          <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
            Installed: v{evalResult.installedVersion} • Min Required: v{rel.min_supported_version}
            {rel.apk_size_label ? ` • Size: ${rel.apk_size_label}` : ''}
          </Text>

          {evalResult.reason ? (
            <Text style={{ fontSize: 12, color: colors.danger, marginTop: 6 }}>{evalResult.reason}</Text>
          ) : null}

          <View style={[styles.notesBox, { backgroundColor: colors.surfaceMuted, borderColor: colors.border }]}>
            <Text style={{ fontSize: 11, fontWeight: '700', color: colors.textMuted, marginBottom: 4 }}>
              RELEASE NOTES
            </Text>
            <Text style={{ fontSize: 12, color: colors.textPrimary, lineHeight: 18 }}>
              {rel.release_notes}
            </Text>
          </View>

          <View style={{ gap: 8, marginTop: 14 }}>
            <Button
              title={
                evalResult.canApplyOta
                  ? 'Apply Compatible OTA Update'
                  : 'Download & Install Update'
              }
              icon={<RefreshCw size={15} color="#FFFFFF" />}
              onPress={handleInstall}
              loading={busy}
              fullWidth
            />

            {!isMandatory ? (
              <Button
                title="Update Later"
                variant="outline"
                onPress={() => setDismissedOptional(true)}
                fullWidth
              />
            ) : (
              <View style={styles.supportRow}>
                <Button
                  title="Account & Backup"
                  variant="outline"
                  size="sm"
                  icon={<ShieldCheck size={14} color={colors.textPrimary} />}
                  onPress={() => {
                    setDismissedOptional(true);
                    router.push('/settings/backup-export');
                  }}
                  style={{ flex: 1 }}
                />
                <Button
                  title="Support & Plans"
                  variant="outline"
                  size="sm"
                  icon={<LifeBuoy size={14} color={colors.textPrimary} />}
                  onPress={() => {
                    setDismissedOptional(true);
                    router.push('/subscription' as Href);
                  }}
                  style={{ flex: 1 }}
                />
              </View>
            )}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: Spacing.lg,
  },
  dialog: {
    width: '100%',
    maxWidth: 420,
    borderRadius: Radii.xl,
    borderWidth: 1,
    padding: Spacing.lg,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  notesBox: {
    marginTop: 12,
    padding: 12,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  supportRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 4,
  },
});
