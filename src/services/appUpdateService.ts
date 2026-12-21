import Constants from 'expo-constants';
import * as Crypto from 'expo-crypto';
import * as FileSystem from 'expo-file-system';
import * as FileSystemLegacy from 'expo-file-system/legacy';
import { Platform } from 'react-native';
import * as Linking from 'expo-linking';
import { getSupabase, isSupabaseConfigured } from '@/services/supabase';
import type { AppReleaseRecord } from '@/types/database';

export interface InstalledAppMetadata {
  version: string;
  runtimeVersion: string;
  otaChannel: string | null;
  otaUpdatesEnabled: boolean;
  isExpoGo: boolean;
}

export interface UpdateEvaluationResult {
  status: 'up_to_date' | 'optional' | 'mandatory' | 'disabled_or_unavailable';
  release: AppReleaseRecord | null;
  installedVersion: string;
  installedRuntimeVersion: string;
  canApplyOta: boolean;
  requiresNativeApk: boolean;
  reason?: string;
}

export interface ApkInstallOutcome {
  status: 'installer_launched' | 'opened_browser_fallback' | 'unsupported_platform';
  localUri?: string;
  message: string;
}

function getExpoUpdatesModule(): {
  isEnabled: boolean;
  channel: string | null;
  runtimeVersion: string | null;
  checkForUpdateAsync: () => Promise<{ isAvailable: boolean }>;
  fetchUpdateAsync: () => Promise<{ isNew: boolean }>;
  reloadAsync: () => Promise<void>;
} | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('expo-updates');
  } catch {
    return null;
  }
}

function getIntentLauncherModule(): {
  startActivityAsync: (
    activityAction: string,
    params?: { data?: string; type?: string; flags?: number },
  ) => Promise<{ resultCode: number }>;
} | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('expo-intent-launcher');
  } catch {
    return null;
  }
}

export function compareSemVer(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((part) => {
        const n = Number.parseInt(part, 10);
        return Number.isFinite(n) && n >= 0 ? n : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

const PRIVATE_HOST_REGEX =
  /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/i;

export function isValidApkDownloadUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (PRIVATE_HOST_REGEX.test(parsed.hostname)) return false;
    return parsed.hostname.includes('.') && parsed.hostname.length >= 4;
  } catch {
    return false;
  }
}

export function isValidSha256Hex(raw: string | null | undefined): boolean {
  if (!raw) return true;
  return /^[a-f0-9]{64}$/i.test(raw.trim());
}

async function computeFileSha256Hex(file: FileSystem.File): Promise<string | null> {
  try {
    if (typeof file.bytes === 'function' && typeof Crypto.digest === 'function') {
      const buf = await file.bytes();
      const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, buf);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .toLowerCase();
    }
    return null;
  } catch {
    return null;
  }
}

export function getInstalledAppMetadata(): InstalledAppMetadata {
  const configVersion = Constants.expoConfig?.version ?? '1.0.0';
  const updates = getExpoUpdatesModule();
  const isExpoGo =
    Constants?.executionEnvironment === 'storeClient' ||
    (Constants as { appOwnership?: string | null })?.appOwnership === 'expo';

  return {
    version: configVersion,
    runtimeVersion: updates?.runtimeVersion || configVersion,
    otaChannel: updates?.channel ?? null,
    otaUpdatesEnabled: Boolean(updates?.isEnabled),
    isExpoGo,
  };
}

export function evaluateReleaseAgainstInstalled(
  release: AppReleaseRecord | null,
  installed: InstalledAppMetadata = getInstalledAppMetadata(),
): UpdateEvaluationResult {
  if (!release || release.status !== 'published' || !release.is_current_active) {
    return {
      status: 'up_to_date',
      release: null,
      installedVersion: installed.version,
      installedRuntimeVersion: installed.runtimeVersion,
      canApplyOta: false,
      requiresNativeApk: false,
      reason: 'No active update release published.',
    };
  }

  const belowMinimum = compareSemVer(installed.version, release.min_supported_version) < 0;
  const hasNewerVersion = compareSemVer(release.version, installed.version) > 0;

  if (!belowMinimum && !hasNewerVersion) {
    return {
      status: 'up_to_date',
      release,
      installedVersion: installed.version,
      installedRuntimeVersion: installed.runtimeVersion,
      canApplyOta: false,
      requiresNativeApk: false,
    };
  }

  const runtimeCompatible =
    !release.requires_native_apk &&
    release.release_channel === 'ota' &&
    release.runtime_version === installed.runtimeVersion &&
    installed.otaUpdatesEnabled;

  const isMandatory = release.update_type === 'mandatory' || belowMinimum;
  const hasValidApkUrl = Boolean(release.apk_url && isValidApkDownloadUrl(release.apk_url));

  return {
    status: isMandatory ? 'mandatory' : 'optional',
    release,
    installedVersion: installed.version,
    installedRuntimeVersion: installed.runtimeVersion,
    canApplyOta: runtimeCompatible,
    requiresNativeApk:
      hasValidApkUrl &&
      (release.requires_native_apk ||
        release.release_channel === 'apk' ||
        release.runtime_version !== installed.runtimeVersion),
    reason: belowMinimum
      ? `Installed version ${installed.version} is below minimum supported version ${release.min_supported_version}.`
      : undefined,
  };
}

export async function fetchPublishedReleaseManifest(
  localFallbackLoader?: () => Promise<AppReleaseRecord | null>,
): Promise<AppReleaseRecord | null> {
  if (isSupabaseConfigured) {
    const supabase = getSupabase();
    if (supabase) {
      try {
        const { data, error } = await supabase
          .from('app_releases')
          .select('*')
          .eq('status', 'published')
          .eq('is_current_active', true)
          .order('published_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (!error && data) {
          return {
            ...(data as AppReleaseRecord),
            requires_native_apk: Boolean((data as { requires_native_apk?: boolean }).requires_native_apk),
            is_current_active: Boolean((data as { is_current_active?: boolean }).is_current_active),
          };
        }
      } catch {
        // Fall through to local manifest if offline
      }
    }
  }

  if (localFallbackLoader) {
    return localFallbackLoader();
  }
  return null;
}

export async function applyCompatibleOtaUpdate(release: AppReleaseRecord): Promise<{
  applied: boolean;
  message: string;
}> {
  const installed = getInstalledAppMetadata();
  if (release.requires_native_apk || release.release_channel === 'apk') {
    return {
      applied: false,
      message: 'This update includes native changes and requires downloading the Android APK.',
    };
  }
  if (release.runtime_version !== installed.runtimeVersion) {
    return {
      applied: false,
      message: `Incompatible runtime version (device: ${installed.runtimeVersion}, release: ${release.runtime_version}). Download the matching APK instead.`,
    };
  }
  const updates = getExpoUpdatesModule();
  if (!updates || !updates.isEnabled) {
    return {
      applied: false,
      message: 'EAS OTA updates are inactive in this build/development mode.',
    };
  }

  const check = await updates.checkForUpdateAsync();
  if (!check.isAvailable) {
    return {
      applied: false,
      message: 'No compatible OTA bundle available on this release channel.',
    };
  }

  await updates.fetchUpdateAsync();
  await updates.reloadAsync();
  return { applied: true, message: 'OTA update downloaded and applied.' };
}

export async function downloadAndInstallAndroidApk(release: AppReleaseRecord): Promise<ApkInstallOutcome> {
  if (!release.apk_url || !isValidApkDownloadUrl(release.apk_url)) {
    throw new Error('Official HTTPS APK URL is missing or invalid.');
  }

  if (Platform.OS === 'web') {
    await Linking.openURL(release.apk_url);
    return {
      status: 'opened_browser_fallback',
      message: 'Opened APK download link in browser.',
    };
  }

  if (Platform.OS !== 'android') {
    return {
      status: 'unsupported_platform',
      message: 'Android APK installer is only supported on Android devices.',
    };
  }

  const installed = getInstalledAppMetadata();
  if (installed.isExpoGo) {
    await Linking.openURL(release.apk_url);
    return {
      status: 'opened_browser_fallback',
      message: 'Opened APK download in browser (Expo Go cannot invoke package installer directly).',
    };
  }

  const safeVer = release.version.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const destFile = new FileSystem.File(FileSystem.Paths.cache, `karobarx_${safeVer}.apk`);
  const downloaded = await FileSystem.File.downloadFileAsync(release.apk_url, destFile, {
    idempotent: true,
  });

  if (!downloaded.exists || (typeof downloaded.size === 'number' && downloaded.size <= 0)) {
    throw new Error('Downloaded APK file is empty or missing on device storage.');
  }

  const expectedSha = release.apk_sha256?.trim().toLowerCase() ?? '';
  if (!expectedSha || !isValidSha256Hex(expectedSha)) {
    try {
      downloaded.delete();
    } catch {
      // Ignore cleanup failure
    }
    throw new Error(
      'APK integrity digest (SHA-256) is missing or invalid for this release. Installation blocked for security.',
    );
  }

  const actual = await computeFileSha256Hex(downloaded);
  if (!actual || actual !== expectedSha) {
    try {
      downloaded.delete();
    } catch {
      // Ignore cleanup failure
    }
    throw new Error(
      'APK integrity check failed (SHA-256 mismatch). Installation blocked for security.',
    );
  }

  const intentLauncher = getIntentLauncherModule();
  if (!intentLauncher) {
    await Linking.openURL(release.apk_url);
    return {
      status: 'opened_browser_fallback',
      localUri: downloaded.uri,
      message: 'APK downloaded; opened URL fallback because IntentLauncher module is unavailable in this binary.',
    };
  }

  const contentUri =
    downloaded.contentUri || (await FileSystemLegacy.getContentUriAsync(downloaded.uri));

  await intentLauncher.startActivityAsync('android.intent.action.VIEW', {
    data: contentUri,
    type: 'application/vnd.android.package-archive',
    flags: 1, // Intent.FLAG_GRANT_READ_URI_PERMISSION
  });

  return {
    status: 'installer_launched',
    localUri: downloaded.uri,
    message: 'Opened Android system installer. Confirm installation on the system prompt.',
  };
}
