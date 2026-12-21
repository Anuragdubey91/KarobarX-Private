import { DownloadCloud, Plus, RefreshCw, RotateCcw } from 'lucide-react-native';
import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { AdminShell } from '@/components/admin/AdminShell';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  getCurrentActiveAppRelease,
  listAppReleases,
  publishAppRelease,
  rollbackToAppRelease,
  updateReleaseStatus,
} from '@/database/repositories/adminRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import { getInstalledAppMetadata, isValidApkDownloadUrl } from '@/services/appUpdateService';
import { useAdminStore } from '@/stores/adminStore';
import { useToastStore } from '@/stores/toastStore';
import type { AppReleaseChannel, AppReleaseRecord, AppUpdateType } from '@/types/database';

export default function AdminAppUpdatesScreen() {
  const { colors } = useAppTheme();
  const session = useAdminStore((s) => s.session);
  const showToast = useToastStore((s) => s.show);
  const installedMeta = getInstalledAppMetadata();

  const [releases, setReleases] = useState<AppReleaseRecord[]>([]);
  const [activeRelease, setActiveRelease] = useState<AppReleaseRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [showPublishModal, setShowPublishModal] = useState(false);

  const [version, setVersion] = useState('1.1.0');
  const [minSupportedVersion, setMinSupportedVersion] = useState('1.0.0');
  const [runtimeVersion, setRuntimeVersion] = useState(installedMeta.runtimeVersion);
  const [releaseChannel, setReleaseChannel] = useState<AppReleaseChannel>('apk');
  const [otaChannel, setOtaChannel] = useState<'development' | 'preview' | 'production'>('production');
  const [updateType, setUpdateType] = useState<AppUpdateType>('optional');
  const [apkUrl, setApkUrl] = useState('');
  const [apkSize, setApkSize] = useState('42 MB');
  const [apkSha256, setApkSha256] = useState('');
  const [releaseNotes, setReleaseNotes] = useState('');
  const [requiresNativeApk, setRequiresNativeApk] = useState(true);
  const [showPreview, setShowPreview] = useState(false);
  const [publishing, setPublishing] = useState(false);

  const [actionTarget, setActionTarget] = useState<{
    release: AppReleaseRecord;
    kind: 'disable' | 'deprecate' | 'rollback';
  } | null>(null);
  const [actionReason, setActionReason] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [all, current] = await Promise.all([listAppReleases(), getCurrentActiveAppRelease()]);
      setReleases(all);
      setActiveRelease(current);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Unable to load releases');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    if (session?.role !== 'super_admin') return;
    let active = true;
    Promise.all([listAppReleases(), getCurrentActiveAppRelease()])
      .then(([all, current]) => {
        if (!active) return;
        setReleases(all);
        setActiveRelease(current);
        setLoading(false);
      })
      .catch((err) => {
        if (active) {
          setLoading(false);
          showToast('error', err instanceof Error ? err.message : 'Unable to load releases');
        }
      });
    return () => {
      active = false;
    };
  }, [session?.role, showToast]);

  const handlePublish = async () => {
    if (!session) return;
    if ((releaseChannel === 'apk' || requiresNativeApk) && !isValidApkDownloadUrl(apkUrl)) {
      showToast('error', 'Provide a valid official HTTPS APK download URL');
      return;
    }
    if ((releaseChannel === 'apk' || requiresNativeApk) && !/^[a-f0-9]{64}$/i.test(apkSha256.trim())) {
      showToast('error', 'Provide a valid 64-character SHA-256 checksum for native APK releases');
      return;
    }
    setPublishing(true);
    try {
      await publishAppRelease({
        actor: { id: session.userId, label: session.fullName, role: session.role },
        version,
        minSupportedVersion,
        runtimeVersion,
        releaseChannel,
        otaChannel: releaseChannel === 'ota' ? otaChannel : null,
        updateType,
        apkUrl,
        apkSizeLabel: apkSize,
        apkSha256: apkSha256 || null,
        releaseNotes,
        requiresNativeApk: releaseChannel === 'apk' ? true : requiresNativeApk,
      });
      setShowPublishModal(false);
      setShowPreview(false);
      setApkSha256('');
      setReleaseNotes('');
      await loadData();
      showToast('success', `Published KarobarX v${version}`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Publish failed');
    } finally {
      setPublishing(false);
    }
  };

  const handleLifecycleAction = async () => {
    if (!actionTarget || !session) return;
    if (!actionReason.trim()) {
      showToast('error', 'Audit reason is required');
      return;
    }
    const actor = { id: session.userId, label: session.fullName, role: session.role };
    try {
      if (actionTarget.kind === 'rollback') {
        await rollbackToAppRelease({
          actor,
          targetReleaseId: actionTarget.release.id,
          reason: actionReason,
        });
        showToast('success', `Rolled back active manifest to v${actionTarget.release.version}`);
      } else {
        await updateReleaseStatus({
          actor,
          releaseId: actionTarget.release.id,
          action: actionTarget.kind,
          reason: actionReason,
        });
        showToast('info', `Release v${actionTarget.release.version} marked ${actionTarget.kind}`);
      }
      setActionTarget(null);
      setActionReason('');
      await loadData();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Operation failed');
    }
  };

  return (
    <AdminShell
      title="App Update Management"
      subtitle="Centralized Android APK & compatible EAS OTA manifest control (no Play Store publishing)"
      headerAction={
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Button
            title="Refresh"
            size="sm"
            variant="outline"
            icon={<RefreshCw size={14} color={colors.textPrimary} />}
            onPress={loadData}
            loading={loading}
          />
          <Button
            title="Publish Update"
            size="sm"
            icon={<Plus size={14} color="#FFFFFF" />}
            onPress={() => {
              setShowPreview(false);
              setShowPublishModal(true);
            }}
          />
        </View>
      }
    >
      <View style={{ gap: Spacing.md }}>
        {/* Active Published Manifest */}
        <Card>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 8 }}>
            <DownloadCloud size={20} color={colors.primary} />
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>
              Current Published Version Manifest
            </Text>
          </View>
          <Text style={{ fontSize: 12, color: colors.textMuted, marginBottom: 8 }}>
            Local Device Runtime: v{installedMeta.version} (runtimeVersion: {installedMeta.runtimeVersion}, EAS channel: {installedMeta.otaChannel ?? 'default/dev'})
          </Text>

          {!activeRelease ? (
            <EmptyState
              icon={<DownloadCloud size={24} color={colors.textMuted} />}
              title="No active release published"
              description="Tap Publish Update to configure the official KarobarX Android APK download URL or compatible EAS OTA update."
            />
          ) : (
            <View style={[styles.manifestBox, { backgroundColor: colors.surfaceMuted, borderColor: colors.border }]}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Text style={[Typography.h2, { color: colors.primary }]}>v{activeRelease.version}</Text>
                <Badge label={activeRelease.update_type.toUpperCase()} tone={activeRelease.update_type === 'mandatory' ? 'danger' : 'primary'} />
                <Badge label={activeRelease.release_channel.toUpperCase()} tone="neutral" />
                <Badge label={activeRelease.status.toUpperCase()} tone="success" />
              </View>
              <Text style={{ fontSize: 12, color: colors.textPrimary, marginTop: 6 }}>
                Min Supported Version: <Text style={{ fontWeight: '700' }}>v{activeRelease.min_supported_version}</Text>
                {' • '}Runtime: <Text style={{ fontWeight: '700' }}>{activeRelease.runtime_version}</Text>
                {activeRelease.apk_size_label ? ` • Size: ${activeRelease.apk_size_label}` : ''}
              </Text>
              <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4 }}>
                APK URL: {activeRelease.apk_url || 'OTA JS bundle only'}
              </Text>
              <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4 }}>
                Release Date: {activeRelease.published_at.slice(0, 10)} • Published By: {activeRelease.published_by}
              </Text>
              <Text style={{ fontSize: 12, color: colors.textPrimary, marginTop: 6 }}>
                Notes: {activeRelease.release_notes}
              </Text>
            </View>
          )}
        </Card>

        {/* Release History & Rollback */}
        <Card>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 10 }]}>
            Update History & Rollback ({releases.length})
          </Text>
          {releases.length === 0 ? (
            <Text style={{ fontSize: 12, color: colors.textMuted }}>No release history recorded yet.</Text>
          ) : (
            releases.map((rel) => (
              <View key={rel.id} style={[styles.relRow, { borderBottomColor: colors.border }]}>
                <View style={{ flex: 1 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                      v{rel.version}
                    </Text>
                    <Badge
                      label={rel.is_current_active ? 'CURRENT ACTIVE' : rel.status.toUpperCase()}
                      tone={
                        rel.is_current_active
                          ? 'success'
                          : rel.status === 'disabled' || rel.status === 'rolled_back'
                            ? 'danger'
                            : 'neutral'
                      }
                    />
                    <Badge label={rel.update_type.toUpperCase()} tone={rel.update_type === 'mandatory' ? 'danger' : 'primary'} />
                    <Badge label={rel.release_channel.toUpperCase()} tone="neutral" />
                  </View>
                  <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 3 }}>
                    Min v{rel.min_supported_version} • Runtime {rel.runtime_version} • {rel.published_at.slice(0, 10)} • By {rel.published_by}
                  </Text>
                  <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 3 }}>
                    {rel.release_notes}
                  </Text>
                </View>

                <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
                  {!rel.is_current_active ? (
                    <Button
                      title="Roll Back Here"
                      size="sm"
                      variant="outline"
                      icon={<RotateCcw size={13} color={colors.textPrimary} />}
                      onPress={() => {
                        setActionReason('');
                        setActionTarget({ release: rel, kind: 'rollback' });
                      }}
                    />
                  ) : null}
                  {rel.status !== 'disabled' ? (
                    <Button
                      title="Disable"
                      size="sm"
                      variant="danger"
                      onPress={() => {
                        setActionReason('');
                        setActionTarget({ release: rel, kind: 'disable' });
                      }}
                    />
                  ) : null}
                  {rel.status !== 'deprecated' && !rel.is_current_active ? (
                    <Button
                      title="Deprecate"
                      size="sm"
                      variant="ghost"
                      onPress={() => {
                        setActionReason('');
                        setActionTarget({ release: rel, kind: 'deprecate' });
                      }}
                    />
                  ) : null}
                </View>
              </View>
            ))
          )}
        </Card>
      </View>

      {/* Publish Update Modal */}
      <KeyboardSafeModal
        visible={showPublishModal}
        variant="center"
        animationType="fade"
        onRequestClose={() => setShowPublishModal(false)}
      >
        <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <KeyboardAwareScrollView>
            <Text style={[Typography.h2, { color: colors.textPrimary, marginBottom: 8 }]}>
              Publish App Update
            </Text>

            <Input label="New App Version *" value={version} onChangeText={setVersion} placeholder="e.g. 1.1.0" />
            <Input label="Minimum Supported Version *" value={minSupportedVersion} onChangeText={setMinSupportedVersion} placeholder="e.g. 1.0.0" />
            <Input label="Compatible Runtime Version *" value={runtimeVersion} onChangeText={setRuntimeVersion} placeholder="1.0.0" />

            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, marginBottom: 6 }}>
              Update Type
            </Text>
            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}>
              {(['optional', 'mandatory'] as const).map((t) => {
                const active = updateType === t;
                return (
                  <Pressable
                    key={t}
                    onPress={() => setUpdateType(t)}
                    style={[
                      styles.choiceChip,
                      {
                        backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                        borderColor: active ? colors.primary : colors.border,
                      },
                    ]}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '700', color: active ? colors.primary : colors.textSecondary }}>
                      {t === 'optional' ? 'Optional Update' : 'Mandatory Update'}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, marginBottom: 6 }}>
              Distribution Channel
            </Text>
            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}>
              {(
                [
                  { id: 'apk', label: 'Android APK Release' },
                  { id: 'ota', label: 'Compatible EAS OTA' },
                ] as const
              ).map((ch) => {
                const active = releaseChannel === ch.id;
                return (
                  <Pressable
                    key={ch.id}
                    onPress={() => {
                      setReleaseChannel(ch.id);
                      if (ch.id === 'apk') setRequiresNativeApk(true);
                    }}
                    style={[
                      styles.choiceChip,
                      {
                        backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                        borderColor: active ? colors.primary : colors.border,
                      },
                    ]}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '700', color: active ? colors.primary : colors.textSecondary }}>
                      {ch.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {releaseChannel === 'ota' ? (
              <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}>
                {(['development', 'preview', 'production'] as const).map((c) => {
                  const active = otaChannel === c;
                  return (
                    <Pressable
                      key={c}
                      onPress={() => setOtaChannel(c)}
                      style={[
                        styles.choiceChip,
                        {
                          backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                          borderColor: active ? colors.primary : colors.border,
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 11, fontWeight: '600', color: active ? colors.primary : colors.textSecondary }}>
                        {c}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
              <Text style={{ fontSize: 12, color: colors.textSecondary, flex: 1 }}>
                Contains native module/permission/SDK changes (blocks unsafe OTA)?
              </Text>
              <Switch
                value={releaseChannel === 'apk' ? true : requiresNativeApk}
                onValueChange={setRequiresNativeApk}
                disabled={releaseChannel === 'apk'}
              />
            </View>

            <Input
              label={releaseChannel === 'apk' ? 'Official HTTPS Android APK URL *' : 'Fallback HTTPS APK URL (Optional)'}
              value={apkUrl}
              onChangeText={setApkUrl}
              autoCapitalize="none"
              placeholder="https://releases.karobarx.in/karobarx-v1.1.0.apk"
            />
            <Input label="APK File Size Label" value={apkSize} onChangeText={setApkSize} placeholder="42 MB" />
            <Input
              label="APK SHA-256 Checksum (Optional, 64 hex chars)"
              value={apkSha256}
              onChangeText={setApkSha256}
              autoCapitalize="none"
              placeholder="Recommended for integrity verification before APK install"
            />
            <Input label="Release Notes *" value={releaseNotes} onChangeText={setReleaseNotes} placeholder="What changed in this release..." multiline />

            {showPreview ? (
              <View style={[styles.previewBox, { backgroundColor: colors.primarySoft, borderColor: colors.primary }]}>
                <Text style={{ fontSize: 12, fontWeight: '700', color: colors.primary }}>PREVIEW UPDATE</Text>
                <Text style={{ fontSize: 12, color: colors.textPrimary, marginTop: 4 }}>
                  v{version} ({updateType.toUpperCase()} • {releaseChannel.toUpperCase()}) • Min: v{minSupportedVersion}
                </Text>
                <Text style={{ fontSize: 11, color: colors.textSecondary, marginTop: 2 }}>
                  {releaseNotes || 'No notes'}
                </Text>
              </View>
            ) : null}

            <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
              <Button title="Cancel" variant="outline" onPress={() => setShowPublishModal(false)} style={{ flex: 1 }} />
              {!showPreview ? (
                <Button title="Preview" variant="outline" onPress={() => setShowPreview(true)} style={{ flex: 1 }} />
              ) : null}
              <Button title="Publish Update" onPress={handlePublish} loading={publishing} style={{ flex: 1 }} />
            </View>
          </KeyboardAwareScrollView>
        </View>
      </KeyboardSafeModal>

      {/* Disable / Deprecate / Rollback Modal */}
      <KeyboardSafeModal
        visible={Boolean(actionTarget)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setActionTarget(null)}
      >
        {actionTarget ? (
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border, maxWidth: 440 }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>
              {actionTarget.kind === 'rollback'
                ? `Roll Back Active Release to v${actionTarget.release.version}`
                : `${actionTarget.kind === 'disable' ? 'Disable' : 'Deprecate'} v${actionTarget.release.version}`}
            </Text>
            <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 4, marginBottom: 10 }}>
              {actionTarget.kind === 'rollback'
                ? 'Stops distributing the faulty release and switches active download manifest to this release. Already-installed APKs are not auto-downgraded.'
                : 'Prevents new customers from downloading this release.'}
            </Text>
            <Input label="Audit Reason *" value={actionReason} onChangeText={setActionReason} placeholder="Enter reason..." multiline />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button title="Cancel" variant="outline" onPress={() => setActionTarget(null)} style={{ flex: 1 }} />
              <Button
                title="Confirm"
                variant={actionTarget.kind === 'disable' ? 'danger' : 'primary'}
                onPress={handleLifecycleAction}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        ) : null}
      </KeyboardSafeModal>
    </AdminShell>
  );
}

const styles = StyleSheet.create({
  manifestBox: {
    padding: 12,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  relRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 10,
    flexWrap: 'wrap',
  },
  modalCard: {
    width: '100%',
    maxWidth: 540,
    maxHeight: '90%',
    alignSelf: 'center',
    borderRadius: Radii.xl,
    borderWidth: 1,
    padding: Spacing.lg,
  },
  choiceChip: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  previewBox: {
    padding: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
    marginBottom: 8,
  },
});
