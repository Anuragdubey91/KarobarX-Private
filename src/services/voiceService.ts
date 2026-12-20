import Constants from 'expo-constants';
import type {
  ExpoSpeechRecognitionErrorEvent,
  ExpoSpeechRecognitionModule as ExpoSpeechRecognitionModuleValue,
  ExpoSpeechRecognitionResultEvent,
} from 'expo-speech-recognition';
import { Platform } from 'react-native';

type NativeSpeechModuleType = typeof ExpoSpeechRecognitionModuleValue;

export type VoiceLocale = 'en-IN' | 'hi-IN';

export type VoiceRecognitionPhase =
  | 'idle'
  | 'requesting_permission'
  | 'listening'
  | 'processing'
  | 'recognized'
  | 'error';

export interface VoiceAvailabilityDetails {
  available: boolean;
  requiresDevBuild?: boolean;
  reason?: string;
}

export interface VoiceRecognitionHandle {
  (): void;
  stop: () => void;
  abort: () => void;
}

export interface ParsedVoiceProduct {
  name: string;
  sellingPrice?: number;
  purchasePrice?: number;
  quantity?: number;
  unit?: string;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
  message?: string;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  continuous: boolean;
  onstart?: (() => void) | null;
  onspeechend?: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

function getWebSpeechConstructor(): (new () => SpeechRecognitionLike) | null {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function isRunningInExpoGo(): boolean {
  try {
    return (
      Constants?.executionEnvironment === 'storeClient' ||
      (Constants as { appOwnership?: string | null })?.appOwnership === 'expo'
    );
  } catch {
    return false;
  }
}

function getNativeSpeechModule(): NativeSpeechModuleType | null {
  if (Platform.OS === 'web') return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-speech-recognition') as {
      ExpoSpeechRecognitionModule?: NativeSpeechModuleType;
    };
    return mod?.ExpoSpeechRecognitionModule ?? null;
  } catch {
    return null;
  }
}

export function isWebSpeechSupported(): boolean {
  return getWebSpeechConstructor() !== null;
}

export function getSpeechAvailabilityDetails(): VoiceAvailabilityDetails {
  if (Platform.OS === 'web') {
    const ctor = getWebSpeechConstructor();
    if (!ctor) {
      return {
        available: false,
        reason:
          'This browser does not support Web Speech API. Use Chrome/Edge or dictate using your keyboard mic below.',
      };
    }
    if (typeof window !== 'undefined' && window.isSecureContext === false) {
      return {
        available: false,
        reason:
          'Browser microphone capture requires HTTPS or localhost. Use your keyboard mic inside the text box below.',
      };
    }
    return { available: true };
  }

  const nativeMod = getNativeSpeechModule();
  if (!nativeMod) {
    return {
      available: false,
      requiresDevBuild: true,
      reason: isRunningInExpoGo()
        ? 'Direct native microphone is not included in Expo Go. Build a development build (npx expo run:android or eas build --profile development), or use your keyboard mic below.'
        : 'Speech recognition native module is not linked in this build. Rebuild the app or use your keyboard mic below.',
    };
  }

  try {
    if (!nativeMod.isRecognitionAvailable()) {
      return {
        available: false,
        reason:
          'Speech recognition service is unavailable on this device. Ensure Google App / Speech Services is enabled, or use your keyboard mic below.',
      };
    }
  } catch {
    // Proceed cleanly and let start() validate availability if check throws on older OS
  }

  return { available: true };
}

export function isSpeechRecognitionAvailable(): boolean {
  return getSpeechAvailabilityDetails().available;
}

function mapSpeechError(code: string | undefined, locale: VoiceLocale, fallbackMessage?: string): string {
  const isHi = locale === 'hi-IN';
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return isHi
        ? 'माइक्रोफ़ोन की अनुमति अस्वीकार की गई। कृपया सेटिंग्स से अनुमति दें या नीचे कीबोर्ड माइक उपयोग करें।'
        : 'Microphone or speech permission was denied. Enable it in device settings or use your keyboard mic below.';
    case 'no-speech':
    case 'speech-timeout':
      return isHi
        ? 'कोई आवाज़ नहीं सुनाई दी। कृपया Retry दबाएँ और माइक के पास बोलें।'
        : 'No speech was detected. Tap Retry and speak clearly into the microphone.';
    case 'network':
      return isHi
        ? 'नेटवर्क समस्या के कारण आवाज़ पहचान नहीं हो सकी। इंटरनेट जांचें या नीचे टाइप करें।'
        : 'Network error during speech recognition. Check your connection and retry, or use your keyboard mic below.';
    case 'audio-capture':
      return isHi
        ? 'माइक्रोफ़ोन ऑडियो कैप्चर नहीं हो सका। जांचें कि कोई अन्य ऐप माइक उपयोग तो नहीं कर रहा।'
        : 'Could not capture audio from the microphone. Ensure no other app is using it and try again.';
    case 'interrupted':
      return isHi
        ? 'कॉल या अन्य ऑडियो के कारण वॉइस कैप्चर रुक गया। फिर से कोशिश करें।'
        : 'Voice capture was interrupted by another audio event. Tap Retry to continue.';
    case 'language-not-supported':
      return isHi
        ? 'इस डिवाइस पर हिन्दी वॉइस मॉडल उपलब्ध नहीं है। English (IN) चुनें या कीबोर्ड माइक उपयोग करें।'
        : 'Selected speech language is not supported on this device. Try switching language or use your keyboard mic below.';
    case 'busy':
    case 'too-many-requests':
      return isHi
        ? 'वॉइस सेवा अभी व्यस्त है। कुछ सेकंड बाद फिर से कोशिश करें।'
        : 'Speech recognizer is busy right now. Please wait a moment and tap Retry.';
    case 'aborted':
      return isHi
        ? 'वॉइस कैप्चर बीच में रुक गया। फिर से कोशिश करें।'
        : 'Voice capture stopped before completion. Tap Retry to try again.';
    default:
      return fallbackMessage || 'Voice recognition failed. Tap Retry or use your keyboard mic below.';
  }
}

function createNoopHandle(): VoiceRecognitionHandle {
  const fn = (() => undefined) as VoiceRecognitionHandle;
  fn.stop = () => undefined;
  fn.abort = () => undefined;
  return fn;
}

export function startVoiceRecognition(params: {
  locale: VoiceLocale;
  onTranscript: (text: string, isFinal: boolean) => void;
  onError: (message: string) => void;
  onEnd: () => void;
  onStateChange?: (phase: VoiceRecognitionPhase) => void;
}): VoiceRecognitionHandle {
  if (Platform.OS === 'web') {
    return startWebVoiceRecognition(params);
  }
  return startNativeVoiceRecognition(params);
}

function startWebVoiceRecognition(params: {
  locale: VoiceLocale;
  onTranscript: (text: string, isFinal: boolean) => void;
  onError: (message: string) => void;
  onEnd: () => void;
  onStateChange?: (phase: VoiceRecognitionPhase) => void;
}): VoiceRecognitionHandle {
  const availability = getSpeechAvailabilityDetails();
  const Ctor = getWebSpeechConstructor();
  if (!availability.available || !Ctor) {
    params.onStateChange?.('error');
    params.onError(
      availability.reason ??
        'Web Speech API is not supported in this browser. Use your keyboard mic inside the text box below.',
    );
    params.onEnd();
    return createNoopHandle();
  }

  let ended = false;
  let abortedManually = false;
  let hadError = false;
  let latestTranscript = '';
  let receivedFinal = false;

  const finalizeEnd = () => {
    if (ended) return;
    ended = true;
    if (!hadError && !abortedManually) {
      if (latestTranscript.trim()) {
        if (!receivedFinal) {
          params.onTranscript(latestTranscript.trim(), true);
          params.onStateChange?.('recognized');
        }
      } else {
        params.onStateChange?.('error');
        params.onError(mapSpeechError('no-speech', params.locale));
      }
    }
    params.onEnd();
  };

  try {
    params.onStateChange?.('requesting_permission');
    const rec = new Ctor();
    rec.lang = params.locale;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.continuous = false;

    rec.onstart = () => {
      if (!ended && !abortedManually) {
        params.onStateChange?.('listening');
      }
    };

    rec.onspeechend = () => {
      if (!ended && !abortedManually && !receivedFinal) {
        params.onStateChange?.('processing');
      }
    };

    rec.onresult = (event) => {
      let full = '';
      let isFinal = false;
      for (let i = 0; i < event.results.length; i += 1) {
        const res = event.results[i];
        full += res[0]?.transcript ?? '';
        if (res.isFinal) isFinal = true;
      }
      const cleaned = full.trim();
      if (cleaned) {
        latestTranscript = cleaned;
        if (isFinal) receivedFinal = true;
        params.onTranscript(cleaned, isFinal);
        if (isFinal) {
          params.onStateChange?.('recognized');
        }
      }
    };

    rec.onerror = (event) => {
      if (abortedManually && event.error === 'aborted') {
        return;
      }
      hadError = true;
      params.onStateChange?.('error');
      params.onError(mapSpeechError(event.error, params.locale, event.message));
    };

    rec.onend = () => {
      finalizeEnd();
    };

    rec.start();

    const stopFn = (() => {
      if (ended) return;
      if (!receivedFinal) {
        params.onStateChange?.('processing');
      }
      try {
        rec.stop();
      } catch {
        finalizeEnd();
      }
    }) as VoiceRecognitionHandle;

    stopFn.stop = stopFn;
    stopFn.abort = () => {
      if (ended) return;
      abortedManually = true;
      try {
        if (rec.abort) {
          rec.abort();
        } else {
          rec.stop();
        }
      } catch {
        // ignore abort error
      }
      ended = true;
      params.onStateChange?.('idle');
      params.onEnd();
    };

    return stopFn;
  } catch (err) {
    params.onStateChange?.('error');
    params.onError(err instanceof Error ? err.message : 'Unable to start web speech recognition.');
    params.onEnd();
    return createNoopHandle();
  }
}

function startNativeVoiceRecognition(params: {
  locale: VoiceLocale;
  onTranscript: (text: string, isFinal: boolean) => void;
  onError: (message: string) => void;
  onEnd: () => void;
  onStateChange?: (phase: VoiceRecognitionPhase) => void;
}): VoiceRecognitionHandle {
  const availability = getSpeechAvailabilityDetails();
  const nativeMod = getNativeSpeechModule();
  if (!availability.available || !nativeMod) {
    params.onStateChange?.('error');
    params.onError(
      availability.reason ??
        'Speech recognition is unavailable on this device. Use your keyboard mic inside the text box below.',
    );
    params.onEnd();
    return createNoopHandle();
  }

  let ended = false;
  let cancelledBeforeStart = false;
  let abortedManually = false;
  let hadError = false;
  let started = false;
  let latestTranscript = '';
  let receivedFinal = false;
  const subscriptions: { remove: () => void }[] = [];

  const cleanupListeners = () => {
    while (subscriptions.length > 0) {
      const sub = subscriptions.pop();
      try {
        sub?.remove();
      } catch {
        // ignore cleanup failure
      }
    }
  };

  const finalizeEnd = (nextPhase?: VoiceRecognitionPhase) => {
    if (ended) return;
    ended = true;
    cleanupListeners();
    if (nextPhase) {
      params.onStateChange?.(nextPhase);
    } else if (!hadError && !abortedManually) {
      if (latestTranscript.trim()) {
        if (!receivedFinal) {
          params.onTranscript(latestTranscript.trim(), true);
          params.onStateChange?.('recognized');
        }
      } else {
        params.onStateChange?.('error');
        params.onError(mapSpeechError('no-speech', params.locale));
      }
    }
    params.onEnd();
  };

  const handle = (() => {
    if (ended) return;
    if (!started) {
      cancelledBeforeStart = true;
      abortedManually = true;
      finalizeEnd('idle');
      return;
    }
    if (!receivedFinal) {
      params.onStateChange?.('processing');
    }
    try {
      nativeMod.stop();
    } catch {
      finalizeEnd();
    }
  }) as VoiceRecognitionHandle;

  handle.stop = handle;
  handle.abort = () => {
    if (ended) return;
    cancelledBeforeStart = true;
    abortedManually = true;
    if (started) {
      try {
        nativeMod.abort();
      } catch {
        // ignore abort error
      }
    }
    finalizeEnd('idle');
  };

  params.onStateChange?.('requesting_permission');

  void (async () => {
    try {
      const perm = await nativeMod.requestPermissionsAsync();
      if (cancelledBeforeStart || ended) return;

      if (!perm.granted) {
        hadError = true;
        params.onStateChange?.('error');
        params.onError(
          perm.canAskAgain === false
            ? mapSpeechError('not-allowed', params.locale)
            : params.locale === 'hi-IN'
              ? 'बोलने के लिए माइक्रोफ़ोन की अनुमति आवश्यक है। कृपया अनुमति दें और Retry दबाएँ।'
              : 'Microphone permission is required for direct speech recognition. Please allow access and tap Retry.',
        );
        finalizeEnd('error');
        return;
      }

      subscriptions.push(
        nativeMod.addListener('start', () => {
          if (ended || abortedManually) return;
          started = true;
          params.onStateChange?.('listening');
        }),
        nativeMod.addListener('speechend', () => {
          if (ended || abortedManually || receivedFinal) return;
          params.onStateChange?.('processing');
        }),
        nativeMod.addListener('result', (event: ExpoSpeechRecognitionResultEvent) => {
          if (ended || abortedManually) return;
          const best = event?.results?.[0]?.transcript?.trim() ?? '';
          if (!best) return;
          latestTranscript = best;
          if (event.isFinal) {
            receivedFinal = true;
            params.onTranscript(best, true);
            params.onStateChange?.('recognized');
          } else {
            params.onTranscript(best, false);
          }
        }),
        nativeMod.addListener('nomatch', () => {
          if (ended || abortedManually) return;
          hadError = true;
          params.onStateChange?.('error');
          params.onError(
            params.locale === 'hi-IN'
              ? 'आवाज़ स्पष्ट समझ नहीं आई। कृपया Retry दबाकर फिर से बोलें।'
              : 'Could not recognize speech clearly. Tap Retry and speak again.',
          );
        }),
        nativeMod.addListener('error', (event: ExpoSpeechRecognitionErrorEvent) => {
          if (ended) return;
          if (abortedManually && event?.error === 'aborted') {
            return;
          }
          hadError = true;
          params.onStateChange?.('error');
          params.onError(mapSpeechError(event?.error, params.locale, event?.message));
          finalizeEnd('error');
        }),
        nativeMod.addListener('end', () => {
          finalizeEnd();
        }),
      );

      if (cancelledBeforeStart || ended) {
        cleanupListeners();
        return;
      }

      started = true;
      nativeMod.start({
        lang: params.locale,
        interimResults: true,
        maxAlternatives: 1,
        continuous: false,
      });
    } catch (err) {
      if (ended || abortedManually) return;
      hadError = true;
      params.onStateChange?.('error');
      params.onError(err instanceof Error ? err.message : 'Unable to start native speech recognition.');
      finalizeEnd('error');
    }
  })();

  return handle;
}

/**
 * Normalizes a spoken product search command in English or Hindi.
 * Examples:
 * - "Search Tata Salt" -> "Tata Salt"
 * - "चाय पत्ती दिखाओ" -> "चाय पत्ती"
 */
export function parseVoiceSearchQuery(transcript: string): string {
  return transcript
    .replace(
      /\b(search|find|show|product|item|bill|add|look up|khata|dikhao|dhoondo|search karo)\b/gi,
      ' ',
    )
    .replace(/(दिखाओ|ढूंढो|खोजो|सर्च करो|बिल करो)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts structured product entry fields from English or Hindi speech.
 * Always meant to be reviewed in UI before saving.
 *
 * Examples:
 * - "Add Tata Salt price 28 purchase 22 qty 50 pcs"
 * - "Parle G 10 rupees 24 pcs"
 */
export function parseVoiceProductEntry(transcript: string): ParsedVoiceProduct {
  const clean = transcript.replace(/\s+/g, ' ').trim();
  if (!clean) return { name: '' };

  let purchasePrice: number | undefined;
  let sellingPrice: number | undefined;
  let quantity: number | undefined;
  let unit: string | undefined;

  const purchaseMatch = clean.match(/(?:purchase|buy|cost|खरीद)\s*(?:price|rate)?\s*[:=]?\s*(\d+(?:\.\d+)?)/i);
  if (purchaseMatch) {
    purchasePrice = Number(purchaseMatch[1]);
  }

  const sellMatch = clean.match(
    /(?:sell(?:ing)?|price|rate|mrp|rs|rupees|रुपये|कीमत|दाम)\s*[:=]?\s*(\d+(?:\.\d+)?)/i,
  );
  if (sellMatch) {
    sellingPrice = Number(sellMatch[1]);
  } else {
    const trailingRs = clean.match(/(\d+(?:\.\d+)?)\s*(?:rs|rupees|inr|रुपये)/i);
    if (trailingRs) sellingPrice = Number(trailingRs[1]);
  }

  const qtyMatch = clean.match(
    /(?:qty|quantity|stock|opening|मात्रा|स्टॉक)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(pcs|kg|g|ltr|ml|pack|box|dozen|पीस|किलो)?/i,
  );
  if (qtyMatch) {
    quantity = Number(qtyMatch[1]);
    if (qtyMatch[2]) unit = normalizeUnit(qtyMatch[2]);
  } else {
    const unitMatch = clean.match(/(\d+(?:\.\d+)?)\s*(pcs|kg|g|ltr|ml|pack|box|dozen|पीस|किलो)\b/i);
    if (unitMatch) {
      quantity = Number(unitMatch[1]);
      unit = normalizeUnit(unitMatch[2]);
    }
  }

  // Fallback: if single price number was spoken after name without keyword
  if (sellingPrice === undefined && purchasePrice === undefined) {
    const bareNumber = clean.match(/\b(\d+(?:\.\d+)?)\b/);
    if (bareNumber && Number(bareNumber[1]) !== quantity) {
      sellingPrice = Number(bareNumber[1]);
    }
  }

  let name = clean
    .replace(
      /(?:purchase|buy|cost|sell(?:ing)?|price|rate|mrp|qty|quantity|stock|opening)\s*(?:price|rate)?\s*[:=]?\s*\d+(?:\.\d+)?(?:\s*(?:rs|rupees|inr|pcs|kg|g|ltr|ml|pack|box|dozen)\b)?/gi,
      ' ',
    )
    .replace(/\b\d+(?:\.\d+)?\s*(?:rs|rupees|inr|pcs|kg|g|ltr|ml|pack|box|dozen)\b/gi, ' ')
    .replace(/(?:रुपये|कीमत|दाम|मात्रा|स्टॉक|खरीद|पीस|किलो)/g, ' ')
    .replace(/\b(add|create|new|product|item|नया|जोड़ो|बनाओ)\b/gi, ' ')
    .replace(/\b\d+(?:\.\d+)?\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!name) name = clean;

  return {
    name,
    sellingPrice,
    purchasePrice,
    quantity,
    unit,
  };
}

function normalizeUnit(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower === 'पीस') return 'pcs';
  if (lower === 'किलो') return 'kg';
  return lower;
}

export interface VoiceNavTarget {
  route:
    | '/(tabs)/pos'
    | '/(tabs)/inventory'
    | '/(tabs)/khata'
    | '/reports'
    | '/quotations'
    | '/deliveries'
    | '/products/form'
    | '/business-insights'
    | '/settings';
  label: string;
}

/**
 * Matches spoken navigation commands in English and Hindi so shopkeepers can jump directly to modules.
 */
export function parseVoiceNavigationTarget(transcript: string): VoiceNavTarget | null {
  const text = transcript.toLowerCase().trim();
  if (!text) return null;
  if (/(pos|bill|billing|invoice|बिल|बिलिंग)/i.test(text)) {
    return { route: '/(tabs)/pos', label: 'POS Billing' };
  }
  if (/(add product|new product|उत्पाद जोड़|नया सामान)/i.test(text)) {
    return { route: '/products/form', label: 'Add Product' };
  }
  if (/(inventory|stock|product|स्टॉक|उत्पाद)/i.test(text)) {
    return { route: '/(tabs)/inventory', label: 'Inventory' };
  }
  if (/(khata|udhaar|credit|customer|खाता|उधार)/i.test(text)) {
    return { route: '/(tabs)/khata', label: 'Udhaar / Khata' };
  }
  if (/(quotation|estimate|कोटेशन|अनुमान)/i.test(text)) {
    return { route: '/quotations', label: 'Quotations' };
  }
  if (/(delivery|order|डिलीवरी|ऑर्डर)/i.test(text)) {
    return { route: '/deliveries', label: 'Home Deliveries' };
  }
  if (/(report|profit|analytics|रिपोर्ट|मुनाफ़ा|मुनाफा)/i.test(text)) {
    return { route: '/reports', label: 'Reports & Profit' };
  }
  if (/(insight|business insight|advisor|assistant|सलाह|इनसाइट)/i.test(text)) {
    return { route: '/business-insights', label: 'Business Insights' };
  }
  if (/(setting|upi|सेटिंग|यूपीआई)/i.test(text)) {
    return { route: '/settings', label: 'Settings' };
  }
  return null;
}
