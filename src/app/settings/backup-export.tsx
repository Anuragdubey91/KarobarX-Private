import { useQueryClient } from '@tanstack/react-query';
import * as FileSystem from 'expo-file-system';
import { Download, RotateCcw, Share2 } from 'lucide-react-native';
import React, { useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Spacing, Typography } from '@/constants/theme';
import {
  exportBusinessBackup,
  restoreBusinessBackup,
  type KarobarXBackupPayload,
} from '@/database/repositories/backupRepo';
import { getBusinessReport } from '@/database/repositories/reportsRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import { exportReportCsv } from '@/services/pdfService';
import { getShareOutcomeToast, shareDocumentFile, writeCacheTextFile } from '@/services/shareService';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

export default function BackupExportScreen() {
  const { colors } = useAppTheme();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const user = useAuthStore((s) => s.user);
  const showToast = useToastStore((s) => s.show);

  const readSnapshots = (): { name: string; uri: string }[] => {
    if (Platform.OS === 'web') return [];
    try {
      const dir = new FileSystem.Directory(FileSystem.Paths.document, 'karobarx-backups');
      if (!dir.exists) return [];
      const items = dir.list().filter((entry) => entry instanceof FileSystem.File && entry.name.endsWith('.json'));
      return items.map((f) => ({ name: f.name, uri: f.uri })).reverse();
    } catch {
      return [];
    }
  };

  const [snapshots, setSnapshots] = useState<{ name: string; uri: string }[]>(() => readSnapshots());
  const [restoreJson, setRestoreJson] = useState('');
  const [pendingRestore, setPendingRestore] = useState<KarobarXBackupPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: 'owner_only',
    allowWhenSuspended: true,
    title: 'Backup & Export',
  });

  if (routeGuard.blocked) return routeGuard.fallback;

  const loadSnapshots = () => {
    setSnapshots(readSnapshots());
  };

  const handleCreateBackup = async (shareAfter: boolean) => {
    if (!business || busy) return;
    setBusy(true);
    try {
      const payload = await exportBusinessBackup(business.id);
      const serialized = JSON.stringify(payload, null, 2);

      if (Platform.OS === 'web') {
        const webUri = await writeCacheTextFile(
          serialized,
          `${business.name}_Backup`,
          'json',
          'application/json;charset=utf-8;',
        );
        const outcome = await shareDocumentFile({
          sourceUri: webUri,
          filenamePrefix: `${business.name}_Backup`,
          extension: 'json',
          mimeType: 'application/json',
          dialogTitle: 'Download KarobarX Backup',
        });
        const toast = getShareOutcomeToast(outcome, 'Backup downloaded');
        if (toast) showToast(toast.type, toast.text);
        else showToast('success', 'Backup downloaded');
        return;
      }

      const dir = new FileSystem.Directory(FileSystem.Paths.document, 'karobarx-backups');
      if (!dir.exists) dir.create({ intermediates: true });

      const filename = `karobarx_backup_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      const file = new FileSystem.File(dir, filename);
      await Promise.resolve(file.write(serialized));
      loadSnapshots();

      if (shareAfter) {
        const outcome = await shareDocumentFile({
          sourceUri: file.uri,
          filenamePrefix: `${business.name}_Backup`,
          extension: 'json',
          mimeType: 'application/json',
          uti: 'public.json',
          dialogTitle: 'Share KarobarX Backup',
        });
        const toast = getShareOutcomeToast(outcome, 'Backup saved and ready to share');
        if (toast) showToast(toast.type, toast.text);
        else showToast('success', 'Backup saved locally');
      } else {
        showToast('success', 'Backup saved safely');
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Backup failed');
    } finally {
      setBusy(false);
    }
  };

  const handleExportCsv = async () => {
    if (!business || busy) return;
    setBusy(true);
    try {
      const report = await getBusinessReport(business.id, 'yearly');
      const outcome = await exportReportCsv(business, report);
      const toast = getShareOutcomeToast(outcome, 'Yearly CSV exported');
      if (toast) showToast(toast.type, toast.text);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'CSV export failed');
    } finally {
      setBusy(false);
    }
  };

  const triggerRestoreFromSnapshot = async (uri: string) => {
    try {
      const file = new FileSystem.File(uri);
      const text = await file.text();
      const parsed = JSON.parse(text) as KarobarXBackupPayload;
      setPendingRestore(parsed);
    } catch {
      showToast('error', 'Could not read backup file');
    }
  };

  const triggerRestoreFromPaste = () => {
    try {
      const parsed = JSON.parse(restoreJson) as KarobarXBackupPayload;
      setPendingRestore(parsed);
    } catch {
      showToast('error', 'Invalid JSON backup payload');
    }
  };

  const confirmRestore = async () => {
    if (!pendingRestore) return;
    setBusy(true);
    try {
      const rows = await restoreBusinessBackup(pendingRestore, {
        targetBusinessId: business?.id,
        expectedOwnerId: user?.id,
      });
      setPendingRestore(null);
      setRestoreJson('');
      queryClient.invalidateQueries();
      showToast('success', `Restored ${rows} records`);
    } catch (err) {
      setPendingRestore(null);
      showToast('error', err instanceof Error ? err.message : 'Restore failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title="Backup & Export" showBack>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Card style={{ marginBottom: 12 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 6 }]}>
            Create Backup & Export Data
          </Text>
          <Text style={{ fontSize: 13, color: colors.textSecondary, marginBottom: 12 }}>
            Save a complete offline snapshot of products, bills, purchases, expenses, customers, suppliers, and khata ledgers.
          </Text>
          <View style={{ gap: 8 }}>
            <Button
              title="Save Local Backup Snapshot"
              icon={<Download size={15} color="#FFFFFF" />}
              onPress={() => handleCreateBackup(false)}
              loading={busy}
            />
            <Button
              title="Backup & Share JSON File"
              variant="secondary"
              icon={<Share2 size={15} color={colors.primary} />}
              onPress={() => handleCreateBackup(true)}
              loading={busy}
            />
            <Button
              title="Export Yearly Business CSV"
              variant="outline"
              onPress={handleExportCsv}
              loading={busy}
            />
          </View>
        </Card>

        <Card style={{ marginBottom: 12 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
            Saved Local Snapshots ({snapshots.length})
          </Text>
          {snapshots.length === 0 ? (
            <Text style={{ fontSize: 13, color: colors.textMuted }}>
              No local backups created yet.
            </Text>
          ) : (
            snapshots.map((snap) => (
              <View key={snap.uri} style={[styles.snapRow, { borderTopColor: colors.border }]}>
                <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: colors.textPrimary }}>
                  {snap.name}
                </Text>
                <Button
                  title="Restore"
                  size="sm"
                  variant="outline"
                  icon={<RotateCcw size={13} color={colors.primary} />}
                  onPress={() => triggerRestoreFromSnapshot(snap.uri)}
                />
              </View>
            ))
          )}
        </Card>

        <Card>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 6 }]}>
            Restore from Backup JSON
          </Text>
          <Input
            value={restoreJson}
            onChangeText={setRestoreJson}
            placeholder="Paste exported KarobarX backup JSON here..."
            multiline
            style={styles.jsonInput}
            containerStyle={{ marginBottom: 10 }}
          />
          <Button
            title="Restore Pasted Backup"
            variant="outline"
            onPress={triggerRestoreFromPaste}
            disabled={!restoreJson.trim()}
          />
        </Card>
      </KeyboardAwareScrollView>

      <ConfirmDialog
        visible={Boolean(pendingRestore)}
        title="Restore Business Backup?"
        message="Matching records will be restored into your local database. Existing records with the same IDs will be replaced."
        confirmLabel="Restore Now"
        destructive
        loading={busy}
        onConfirm={confirmRestore}
        onCancel={() => setPendingRestore(null)}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: Spacing.md, paddingBottom: 40 },
  snapRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8, borderTopWidth: 1 },
  jsonInput: {
    minHeight: 100,
    fontSize: 12,
    textAlignVertical: 'top',
  },
});
