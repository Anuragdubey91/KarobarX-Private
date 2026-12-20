import * as FileSystem from 'expo-file-system';
import * as Linking from 'expo-linking';
import * as Sharing from 'expo-sharing';
import { Platform, Share } from 'react-native';

export type ShareOutcomeStatus =
  | 'shared'
  | 'fallback_shared'
  | 'downloaded_web'
  | 'cancelled';

export interface ShareOutcome {
  status: ShareOutcomeStatus;
  uri?: string;
  whatsappInstalled?: boolean;
  message?: string;
}

export interface WhatsAppAvailability {
  installed: boolean;
  scheme: 'whatsapp' | 'whatsapp-business' | null;
}

export interface ShareFileRequest {
  sourceUri: string;
  filenamePrefix: string;
  extension: string;
  mimeType: string;
  uti?: string;
  dialogTitle?: string;
  textMessage?: string;
  subject?: string;
}

export interface ShareWhatsAppFileRequest extends ShareFileRequest {
  phone?: string | null;
  textMessage: string;
}

export interface ViewCaptureOptions {
  format: 'png';
  quality: number;
  result: 'tmpfile' | 'base64' | 'data-uri';
}

export function sanitizeFilename(rawName: string, fallback = 'karobarx_document'): string {
  const cleaned = rawName
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  return cleaned || fallback;
}

export function createUniqueFilename(prefix: string, extension: string): string {
  const safePrefix = sanitizeFilename(prefix);
  const safeExt = extension.replace(/^\.+/, '').toLowerCase() || 'bin';
  const rand = Math.random().toString(36).slice(2, 7);
  return `${safePrefix}_${Date.now()}_${rand}.${safeExt}`;
}

export function normalizeLocalFileUri(uriOrPath: string): string {
  if (!uriOrPath || typeof uriOrPath !== 'string') {
    throw new Error('Invalid file URI.');
  }
  const trimmed = uriOrPath.trim();
  if (!trimmed) {
    throw new Error('Invalid file URI.');
  }
  if (
    trimmed.startsWith('content://') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://')
  ) {
    return trimmed;
  }
  if (trimmed.startsWith('file:')) {
    const rest = trimmed.replace(/^file:\/*/, '');
    return `file:///${rest}`;
  }
  const posix = trimmed.replace(/\\/g, '/').replace(/^\/+/, '');
  return `file:///${posix}`;
}

function decodeBase64ToBytes(base64Str: string): Uint8Array {
  const clean = base64Str.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }
  if (typeof atob === 'function') {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  throw new Error('Base64 decoding is unavailable on this runtime.');
}

function ensureCacheDirectoryExists(): void {
  try {
    const cacheDir = FileSystem.Paths?.cache as unknown as
      | { exists?: boolean; create?: (opts?: { intermediates?: boolean; idempotent?: boolean }) => void }
      | undefined;
    if (cacheDir && typeof cacheDir === 'object' && cacheDir.exists === false && typeof cacheDir.create === 'function') {
      cacheDir.create({ intermediates: true, idempotent: true });
    }
  } catch {
    // Ignore if cache directory already exists or is represented as a plain string in tests
  }
}

export function verifyReadableFile(uri: string): { exists: boolean; size: number | null; uri?: string } {
  const normalizedUri = normalizeLocalFileUri(uri);
  if (
    Platform.OS === 'web' ||
    normalizedUri.startsWith('blob:') ||
    normalizedUri.startsWith('data:')
  ) {
    return { exists: true, size: null, uri: normalizedUri };
  }

  let file: FileSystem.File;
  try {
    file = new FileSystem.File(normalizedUri);
  } catch {
    throw new Error('Generated file URI is invalid or inaccessible.');
  }

  if (!file.exists) {
    throw new Error('Generated file could not be found on device storage.');
  }
  if (typeof file.size === 'number' && file.size <= 0) {
    throw new Error('Generated file is empty.');
  }
  return { exists: true, size: file.size ?? null, uri: file.uri || normalizedUri };
}

function getCacheBaseUri(): string | null {
  const raw = FileSystem.Paths?.cache as unknown as string | { uri?: string } | undefined;
  if (!raw) return null;
  const rawUri = typeof raw === 'string' ? raw : raw.uri;
  if (!rawUri) return null;
  return normalizeLocalFileUri(rawUri).replace(/\/+$/, '');
}

function isAlreadyPreparedCacheFile(
  sourceUri: string,
  filenamePrefix: string,
  extension: string,
): boolean {
  const cacheBase = getCacheBaseUri();
  if (!cacheBase) return false;
  const normalizedSource = normalizeLocalFileUri(sourceUri);
  if (!normalizedSource.startsWith(`${cacheBase}/`)) return false;
  const basename = normalizedSource.slice(cacheBase.length + 1);
  if (basename.includes('/')) return false;
  const safePrefix = sanitizeFilename(filenamePrefix);
  const safeExt = extension.replace(/^\.+/, '').toLowerCase() || 'bin';
  return basename.startsWith(`${safePrefix}_`) && basename.toLowerCase().endsWith(`.${safeExt}`);
}

export function dataUriToWebBlobUrl(dataUri: string, fallbackMime = 'application/octet-stream'): string {
  const match = dataUri.match(/^data:([^;,]+)?(?:;base64)?,(.*)$/);
  const mimeType = match?.[1] || fallbackMime;
  const bytes = decodeBase64ToBytes(dataUri);
  return createWebBinaryBlobUrl(bytes, mimeType);
}

/**
 * Copies a temporary file (e.g. from expo-print or react-native-view-shot) into a
 * uniquely named file inside the app cache directory so FileProvider and share targets
 * receive a valid filename and readable URI without premature cleanup.
 * Awaits the asynchronous Expo FileSystem copy/write operation before verifying disk state.
 */
export async function prepareNamedCacheFile(
  sourceUri: string,
  filenamePrefix: string,
  extension: string,
): Promise<string> {
  if (Platform.OS === 'web') {
    if (!sourceUri) {
      throw new Error('No file generated to share.');
    }
    if (sourceUri.startsWith('data:')) {
      return dataUriToWebBlobUrl(sourceUri);
    }
    return sourceUri;
  }

  const normalizedSourceUri = normalizeLocalFileUri(sourceUri);

  if (isAlreadyPreparedCacheFile(normalizedSourceUri, filenamePrefix, extension)) {
    const verified = verifyReadableFile(normalizedSourceUri);
    return verified.uri ?? normalizedSourceUri;
  }

  const sourceInfo = verifyReadableFile(normalizedSourceUri);
  const readableSourceUri = sourceInfo.uri ?? normalizedSourceUri;

  ensureCacheDirectoryExists();
  const targetName = createUniqueFilename(filenamePrefix, extension);
  const sourceFile = new FileSystem.File(readableSourceUri);
  const targetFile = new FileSystem.File(FileSystem.Paths.cache, targetName);

  try {
    // Wait for native async Dispatchers.IO copy (or sync mock) to finish completely before verifying
    await Promise.resolve(sourceFile.copy(targetFile));
  } catch {
    // Fallback: copy bytes directly if native copy cannot span across storage roots/providers
    if (typeof sourceFile.bytes === 'function') {
      const rawBytes = await Promise.resolve(sourceFile.bytes());
      await Promise.resolve(targetFile.write(rawBytes));
    } else if (typeof sourceFile.base64 === 'function') {
      const b64 = await Promise.resolve(sourceFile.base64());
      await Promise.resolve(targetFile.write(decodeBase64ToBytes(b64)));
    } else {
      throw new Error('Could not copy generated file for sharing.');
    }
  }

  if (!targetFile.exists && typeof sourceFile.bytes === 'function') {
    const rawBytes = await Promise.resolve(sourceFile.bytes());
    await Promise.resolve(targetFile.write(rawBytes));
  }

  const verifiedTarget = verifyReadableFile(targetFile.uri);
  return verifiedTarget.uri ?? targetFile.uri;
}

export async function writeCacheTextFile(
  content: string,
  filenamePrefix: string,
  extension: string,
  mimeType = 'text/plain;charset=utf-8',
): Promise<string> {
  if (Platform.OS === 'web') {
    const blob = new Blob([content], { type: mimeType });
    return URL.createObjectURL(blob);
  }
  ensureCacheDirectoryExists();
  const filename = createUniqueFilename(filenamePrefix, extension);
  const file = new FileSystem.File(FileSystem.Paths.cache, filename);
  await Promise.resolve(file.write(content));
  const verified = verifyReadableFile(file.uri);
  return verified.uri ?? file.uri;
}

export async function writeCacheBinaryFile(
  bytes: Uint8Array,
  filenamePrefix: string,
  extension: string,
  mimeType = 'application/octet-stream',
): Promise<string> {
  if (!bytes || bytes.byteLength === 0) {
    throw new Error('Generated file is empty.');
  }
  if (Platform.OS === 'web') {
    return createWebBinaryBlobUrl(bytes, mimeType);
  }
  ensureCacheDirectoryExists();
  const filename = createUniqueFilename(filenamePrefix, extension);
  const file = new FileSystem.File(FileSystem.Paths.cache, filename);
  await Promise.resolve(file.write(bytes));
  const verified = verifyReadableFile(file.uri);
  return verified.uri ?? file.uri;
}

/**
 * Captures a rendered view into a verified PNG cache file ready for sharing.
 * Tries native tmpfile first, and automatically falls back to base64 -> binary cache file
 * if the temporary capture path resides on an inaccessible Android external cache mount.
 */
export async function captureViewToCachePngUri(
  captureFn: (options: ViewCaptureOptions) => Promise<string>,
  filenamePrefix: string,
): Promise<string> {
  if (Platform.OS === 'web') {
    const dataUri = await captureFn({
      format: 'png',
      quality: 0.95,
      result: 'data-uri',
    });
    if (!dataUri) {
      throw new Error('Could not capture PNG image.');
    }
    return dataUri.startsWith('data:')
      ? dataUriToWebBlobUrl(dataUri, 'image/png')
      : dataUri;
  }

  let tmpError: unknown = null;
  try {
    const tmpUri = await captureFn({
      format: 'png',
      quality: 0.95,
      result: 'tmpfile',
    });
    if (tmpUri) {
      return await prepareNamedCacheFile(tmpUri, filenamePrefix, 'png');
    }
  } catch (err) {
    tmpError = err;
  }

  // Reliable fallback: write base64 PNG bytes directly into app internal cache directory
  try {
    const b64 = await captureFn({
      format: 'png',
      quality: 0.95,
      result: 'base64',
    });
    if (b64) {
      const bytes = decodeBase64ToBytes(b64);
      return await writeCacheBinaryFile(bytes, filenamePrefix, 'png', 'image/png');
    }
  } catch (fallbackErr) {
    throw fallbackErr instanceof Error
      ? fallbackErr
      : new Error('Could not capture image onto device storage.');
  }

  throw tmpError instanceof Error
    ? tmpError
    : new Error('Could not capture image onto device storage.');
}

export function createWebBinaryBlobUrl(bytes: Uint8Array, mimeType: string): string {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: mimeType });
  return URL.createObjectURL(blob);
}

function isUserCancellationError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('cancel') ||
    msg.includes('dismiss') ||
    msg.includes('aborted') ||
    msg.includes('user did not share')
  );
}

function triggerWebDownload(uri: string, filename: string): ShareOutcome {
  if (typeof document !== 'undefined') {
    const resolvedUri = uri.startsWith('data:') ? dataUriToWebBlobUrl(uri) : uri;
    const link = document.createElement('a');
    link.href = resolvedUri;
    link.download = filename;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    if (resolvedUri.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      const cleanupTimer = setTimeout(() => {
        try {
          URL.revokeObjectURL(resolvedUri);
        } catch {
          // Ignore cleanup errors
        }
      }, 15000);
      if (cleanupTimer && typeof (cleanupTimer as unknown as { unref?: () => void }).unref === 'function') {
        (cleanupTimer as unknown as { unref: () => void }).unref();
      }
    }
    return {
      status: 'downloaded_web',
      uri: resolvedUri,
      message: `Downloaded ${filename}`,
    };
  }
  throw new Error('Downloading files is not supported in this browser environment.');
}

export async function checkWhatsAppInstalled(): Promise<WhatsAppAvailability> {
  if (Platform.OS === 'web') {
    return { installed: false, scheme: null };
  }
  try {
    if (await Linking.canOpenURL('whatsapp://send?text=test')) {
      return { installed: true, scheme: 'whatsapp' };
    }
  } catch {
    // Ignore scheme probe errors on restricted runtimes
  }
  try {
    if (await Linking.canOpenURL('whatsapp-business://send?text=test')) {
      return { installed: true, scheme: 'whatsapp-business' };
    }
  } catch {
    // Ignore scheme probe errors
  }
  return { installed: false, scheme: null };
}

export function formatWhatsAppPhone(phone: string | null | undefined): string {
  const cleaned = phone ? phone.replace(/[^0-9]/g, '') : '';
  if (!cleaned) return '';
  return cleaned.length === 10 ? `91${cleaned}` : cleaned;
}

export function getShareOutcomeToast(
  outcome: ShareOutcome,
  defaultSuccessMessage = 'Share sheet opened',
): { type: 'success' | 'info'; text: string } | null {
  if (outcome.status === 'cancelled') {
    return null;
  }
  if (outcome.status === 'fallback_shared') {
    return {
      type: 'info',
      text: outcome.message ?? 'WhatsApp is not installed. Opened general Share sheet instead.',
    };
  }
  if (outcome.status === 'downloaded_web') {
    return {
      type: 'success',
      text: outcome.message ?? 'File downloaded.',
    };
  }
  return {
    type: 'success',
    text: outcome.message ?? defaultSuccessMessage,
  };
}

/**
 * Shares an actual verified PDF, PNG, CSV, or JSON file via the native OS share sheet
 * (or browser download fallback on Web). Cancellation resolves cleanly without throwing.
 */
export async function shareDocumentFile(req: ShareFileRequest): Promise<ShareOutcome> {
  const preparedUri = await prepareNamedCacheFile(
    req.sourceUri,
    req.filenamePrefix,
    req.extension,
  );
  const downloadName = createUniqueFilename(req.filenamePrefix, req.extension);

  if (Platform.OS === 'web') {
    // Never pass blob: or local URIs to navigator.share({ url }), which throws Invalid URL.
    return triggerWebDownload(preparedUri, downloadName);
  }

  // Re-verify prepared file exists & has non-zero bytes immediately before invoking native share sheet
  const verified = verifyReadableFile(preparedUri);
  const shareUri = verified.uri ?? preparedUri;

  // On iOS, React Native's Share.share supports both file URL and text message AND reports cancellation explicitly.
  if (Platform.OS === 'ios' && req.textMessage) {
    try {
      const result = await Share.share(
        {
          url: shareUri,
          message: req.textMessage,
          title: req.dialogTitle,
        },
        {
          subject: req.subject ?? req.dialogTitle,
        },
      );
      if (result.action === Share.dismissedAction) {
        return { status: 'cancelled', uri: shareUri };
      }
      return { status: 'shared', uri: shareUri };
    } catch (err) {
      if (isUserCancellationError(err)) {
        return { status: 'cancelled', uri: shareUri };
      }
      // Fall through to Expo Sharing if RN Share fails on iOS
    }
  }

  const available = await Sharing.isAvailableAsync();
  if (!available) {
    throw new Error('Native share sheet is unavailable on this device.');
  }

  try {
    await Sharing.shareAsync(shareUri, {
      mimeType: req.mimeType,
      dialogTitle: req.dialogTitle,
      UTI: req.uti,
    });
    return { status: 'shared', uri: shareUri };
  } catch (err) {
    if (isUserCancellationError(err)) {
      return { status: 'cancelled', uri: shareUri };
    }
    throw err;
  }
}

export async function sharePlainText(params: {
  title?: string;
  message: string;
}): Promise<ShareOutcome> {
  try {
    const res = await Share.share({
      title: params.title,
      message: params.message,
    });
    if (res.action === Share.dismissedAction) {
      return { status: 'cancelled' };
    }
    return { status: 'shared' };
  } catch (err) {
    if (isUserCancellationError(err)) {
      return { status: 'cancelled' };
    }
    throw err;
  }
}

/**
 * Shares an actual verified PDF or Image attachment intended for WhatsApp.
 * Standard wa.me URL links cannot attach binary PDF/PNG files, so this uses the native
 * file share sheet after verifying the file exists and checking WhatsApp availability.
 * If WhatsApp is not installed, cleanly falls back to general Share with an explanatory status.
 */
export async function shareFileViaWhatsApp(
  req: ShareWhatsAppFileRequest,
): Promise<ShareOutcome> {
  const availability = await checkWhatsAppInstalled();
  const outcome = await shareDocumentFile({
    ...req,
    dialogTitle: req.dialogTitle ?? 'Share via WhatsApp',
  });

  if (outcome.status === 'cancelled') {
    return { ...outcome, whatsappInstalled: availability.installed };
  }

  if (outcome.status === 'downloaded_web') {
    return {
      ...outcome,
      whatsappInstalled: false,
      message: 'File downloaded. Attach it in WhatsApp Web to send.',
    };
  }

  if (!availability.installed) {
    return {
      status: 'fallback_shared',
      uri: outcome.uri,
      whatsappInstalled: false,
      message: 'WhatsApp is not installed. Opened general Share sheet instead.',
    };
  }

  return {
    status: 'shared',
    uri: outcome.uri,
    whatsappInstalled: true,
    message: 'Select WhatsApp and choose a contact to send the attached file.',
  };
}

/**
 * Opens a pre-filled WhatsApp chat message when no file attachment is requested
 * (e.g., quick Udhaar payment reminder), falling back to general Share sheet if
 * WhatsApp is not installed on the device.
 */
export async function shareTextViaWhatsApp(
  phone: string | null | undefined,
  message: string,
  title = 'Send via WhatsApp',
): Promise<ShareOutcome> {
  const cleanedPhone = formatWhatsAppPhone(phone);
  const encoded = encodeURIComponent(message);

  if (Platform.OS === 'web') {
    const webUrl = cleanedPhone
      ? `https://wa.me/${cleanedPhone}?text=${encoded}`
      : `https://wa.me/?text=${encoded}`;
    await Linking.openURL(webUrl);
    return { status: 'shared', whatsappInstalled: false };
  }

  const availability = await checkWhatsAppInstalled();
  if (availability.installed && availability.scheme) {
    const query = cleanedPhone ? `phone=${cleanedPhone}&text=${encoded}` : `text=${encoded}`;
    const directUrl = `${availability.scheme}://send?${query}`;
    try {
      await Linking.openURL(directUrl);
      return { status: 'shared', whatsappInstalled: true };
    } catch {
      // Fall back to general share below if OS rejects deep link
    }
  }

  // Fallback to native general share sheet if WhatsApp isn't installed
  const fallback = await sharePlainText({ title, message });
  if (fallback.status === 'cancelled') {
    return { status: 'cancelled', whatsappInstalled: false };
  }
  return {
    status: 'fallback_shared',
    whatsappInstalled: false,
    message: 'WhatsApp is not installed. Opened general Share sheet instead.',
  };
}
