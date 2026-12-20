import React from 'react';
import { AppState, Platform, Text, TextInput } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';

type ListenerFn = (payload: unknown) => void;

const listeners = new Map<string, Set<ListenerFn>>();
let mockRecognitionAvailable = true;
let mockPermissionResponse: { granted: boolean; canAskAgain: boolean } = {
  granted: true,
  canAskAgain: true,
};
let mockNativeModuleThrow = false;

const mockNativeSpeechModule = {
  isRecognitionAvailable: jest.fn(() => mockRecognitionAvailable),
  requestPermissionsAsync: jest.fn(async () => mockPermissionResponse),
  addListener: jest.fn((eventName: string, fn: ListenerFn) => {
    if (!listeners.has(eventName)) listeners.set(eventName, new Set());
    listeners.get(eventName)!.add(fn);
    return {
      remove: () => {
        listeners.get(eventName)?.delete(fn);
      },
    };
  }),
  start: jest.fn(),
  stop: jest.fn(),
  abort: jest.fn(),
};

function emitNative(eventName: string, payload: unknown = null) {
  listeners.get(eventName)?.forEach((fn) => fn(payload));
}

jest.mock('expo-speech-recognition', () => {
  if (mockNativeModuleThrow) {
    throw new Error("Cannot find native module 'ExpoSpeechRecognition'");
  }
  return {
    ExpoSpeechRecognitionModule: mockNativeSpeechModule,
  };
});

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: {
    executionEnvironment: 'bare',
    appOwnership: null,
  },
}));

jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({
    isDark: false,
    colors: {
      background: '#F8FAFC',
      surface: '#FFFFFF',
      surfaceMuted: '#F1F5F9',
      border: '#E2E8F0',
      borderStrong: '#CBD5E1',
      primary: '#2563EB',
      primarySoft: '#EFF6FF',
      textPrimary: '#0F172A',
      textSecondary: '#475569',
      textMuted: '#64748B',
      danger: '#DC2626',
      dangerSoft: '#FEF2F2',
      success: '#16A34A',
      successSoft: '#F0FDF4',
      warning: '#D97706',
      warningSoft: '#FFFBEB',
      overlay: 'rgba(15,23,42,0.45)',
    },
  }),
}));

jest.mock('@/stores/settingsStore', () => ({
  useSettingsStore: (selector: (s: { language: string }) => unknown) =>
    selector({ language: 'en' }),
}));

jest.mock('react-native-safe-area-context', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  return {
    SafeAreaView: ({ children, ...rest }: Record<string, unknown>) =>
      ReactLib.createElement(View, rest, children),
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  };
});

jest.mock('lucide-react-native', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === '__esModule') return true;
        return function MockIcon(props: Record<string, unknown>) {
          return ReactLib.createElement(View, { testID: `icon-${String(prop)}`, ...props });
        };
      },
    },
  );
});

import { VoiceModal } from '@/components/ui/VoiceModal';
import {
  getSpeechAvailabilityDetails,
  isSpeechRecognitionAvailable,
  parseVoiceNavigationTarget,
  parseVoiceProductEntry,
  parseVoiceSearchQuery,
  startVoiceRecognition,
  type VoiceRecognitionPhase,
} from '@/services/voiceService';

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('KarobarX Voice Recognition Service & Modal', () => {
  const originalPlatformOs = Platform.OS;
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');

  beforeEach(() => {
    jest.clearAllMocks();
    listeners.clear();
    mockRecognitionAvailable = true;
    mockPermissionResponse = { granted: true, canAskAgain: true };
    mockNativeModuleThrow = false;
    Object.defineProperty(Platform, 'OS', { configurable: true, get: () => 'android' });
  });

  afterEach(() => {
    if (originalWindowDescriptor) {
      Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
  });

  afterAll(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, get: () => originalPlatformOs });
  });

  describe('Android native speech recognition', () => {
    it('reports available and runs full listening -> processing -> recognized flow in en-IN', async () => {
      expect(isSpeechRecognitionAvailable()).toBe(true);

      const phases: VoiceRecognitionPhase[] = [];
      const transcripts: Array<{ text: string; isFinal: boolean }> = [];
      const onError = jest.fn();
      const onEnd = jest.fn();

      startVoiceRecognition({
        locale: 'en-IN',
        onStateChange: (p) => phases.push(p),
        onTranscript: (text, isFinal) => transcripts.push({ text, isFinal }),
        onError,
        onEnd,
      });

      expect(phases[0]).toBe('requesting_permission');
      await flushMicrotasks();

      expect(mockNativeSpeechModule.requestPermissionsAsync).toHaveBeenCalledTimes(1);
      expect(mockNativeSpeechModule.start).toHaveBeenCalledWith({
        lang: 'en-IN',
        interimResults: true,
        maxAlternatives: 1,
        continuous: false,
      });

      emitNative('start');
      emitNative('result', { isFinal: false, results: [{ transcript: 'Open' }] });
      emitNative('speechend');
      emitNative('result', { isFinal: true, results: [{ transcript: 'Open POS' }] });
      emitNative('end');

      expect(phases).toEqual([
        'requesting_permission',
        'listening',
        'processing',
        'recognized',
      ]);
      expect(transcripts).toEqual([
        { text: 'Open', isFinal: false },
        { text: 'Open POS', isFinal: true },
      ]);
      expect(onError).not.toHaveBeenCalled();
      expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it('supports Hindi (hi-IN) locale and localized error handling', async () => {
      const phases: VoiceRecognitionPhase[] = [];
      const onError = jest.fn();
      const onEnd = jest.fn();

      startVoiceRecognition({
        locale: 'hi-IN',
        onStateChange: (p) => phases.push(p),
        onTranscript: jest.fn(),
        onError,
        onEnd,
      });

      await flushMicrotasks();
      expect(mockNativeSpeechModule.start).toHaveBeenCalledWith(
        expect.objectContaining({ lang: 'hi-IN' }),
      );

      emitNative('start');
      emitNative('error', { error: 'no-speech', message: 'No speech' });

      expect(phases).toContain('error');
      expect(onError).toHaveBeenCalledWith(
        expect.stringContaining('कोई आवाज़ नहीं सुनाई दी'),
      );
      expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it('handles denied microphone permission gracefully without starting native capture', async () => {
      mockPermissionResponse = { granted: false, canAskAgain: false };
      const phases: VoiceRecognitionPhase[] = [];
      const onError = jest.fn();
      const onEnd = jest.fn();

      startVoiceRecognition({
        locale: 'en-IN',
        onStateChange: (p) => phases.push(p),
        onTranscript: jest.fn(),
        onError,
        onEnd,
      });

      await flushMicrotasks();

      expect(mockNativeSpeechModule.start).not.toHaveBeenCalled();
      expect(phases[phases.length - 1]).toBe('error');
      expect(onError).toHaveBeenCalledWith(expect.stringContaining('permission was denied'));
      expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it('reports unavailable speech recognition service gracefully', () => {
      mockRecognitionAvailable = false;
      const details = getSpeechAvailabilityDetails();
      expect(details.available).toBe(false);
      expect(details.reason).toContain('Speech recognition service is unavailable');
    });

    it('supports Stop Listening and Abort without spurious aborted errors', async () => {
      const onError = jest.fn();
      const onEnd = jest.fn();
      const phases: VoiceRecognitionPhase[] = [];

      const handle = startVoiceRecognition({
        locale: 'en-IN',
        onStateChange: (p) => phases.push(p),
        onTranscript: jest.fn(),
        onError,
        onEnd,
      });

      await flushMicrotasks();
      emitNative('start');

      handle.stop();
      expect(mockNativeSpeechModule.stop).toHaveBeenCalledTimes(1);
      expect(phases).toContain('processing');

      handle.abort();
      emitNative('error', { error: 'aborted', message: 'Aborted' });
      expect(mockNativeSpeechModule.abort).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
      expect(onEnd).toHaveBeenCalledTimes(1);
    });
  });

  describe('Web Speech API support', () => {
    beforeEach(() => {
      Object.defineProperty(Platform, 'OS', { configurable: true, get: () => 'web' });
    });

    it('runs Web Speech API recognition with interim & final results', () => {
      let instance: {
        lang: string;
        interimResults: boolean;
        onstart?: (() => void) | null;
        onspeechend?: (() => void) | null;
        onresult: ((e: unknown) => void) | null;
        onerror: ((e: unknown) => void) | null;
        onend: (() => void) | null;
        start: jest.Mock;
        stop: jest.Mock;
      } | null = null;

      class MockWebSpeech {
        lang = 'en-US';
        interimResults = false;
        maxAlternatives = 1;
        continuous = false;
        onstart: (() => void) | null = null;
        onspeechend: (() => void) | null = null;
        onresult: ((e: unknown) => void) | null = null;
        onerror: ((e: unknown) => void) | null = null;
        onend: (() => void) | null = null;
        start = jest.fn();
        stop = jest.fn();
        constructor() {
          // eslint-disable-next-line @typescript-eslint/no-this-alias
          instance = this;
        }
      }

      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: {
          isSecureContext: true,
          webkitSpeechRecognition: MockWebSpeech,
        },
      });

      expect(isSpeechRecognitionAvailable()).toBe(true);

      const transcripts: string[] = [];
      const phases: VoiceRecognitionPhase[] = [];
      const onEnd = jest.fn();

      startVoiceRecognition({
        locale: 'hi-IN',
        onStateChange: (p) => phases.push(p),
        onTranscript: (t) => transcripts.push(t),
        onError: jest.fn(),
        onEnd,
      });

      expect(instance).not.toBeNull();
      expect(instance!.lang).toBe('hi-IN');
      expect(instance!.start).toHaveBeenCalledTimes(1);

      instance!.onstart?.();
      instance!.onresult?.({
        results: [{ 0: { transcript: 'रिपोर्ट खोलो' }, isFinal: true }],
      });
      instance!.onend?.();

      expect(transcripts).toEqual(['रिपोर्ट खोलो']);
      expect(phases).toContain('listening');
      expect(phases).toContain('recognized');
      expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it('falls back cleanly when Web Speech API is missing in browser', () => {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: { isSecureContext: true },
      });
      const details = getSpeechAvailabilityDetails();
      expect(details.available).toBe(false);
      expect(details.reason).toContain('does not support Web Speech API');
    });
  });

  describe('Voice command parsers & VoiceModal UX controls', () => {
    it('matches Hindi and English navigation & product commands without guessing unknown commands', () => {
      expect(parseVoiceNavigationTarget('Open POS')?.route).toBe('/(tabs)/pos');
      expect(parseVoiceNavigationTarget('रिपोर्ट खोलो')?.route).toBe('/reports');
      expect(parseVoiceNavigationTarget('open unknown random screen')).toBeNull();
      expect(parseVoiceSearchQuery('चाय पत्ती दिखाओ')).toBe('चाय पत्ती');
      expect(parseVoiceProductEntry('Tata Salt price 28 purchase 22 qty 50 pcs')).toEqual({
        name: 'Tata Salt',
        sellingPrice: 28,
        purchasePrice: 22,
        quantity: 50,
        unit: 'pcs',
      });
    });

    it('renders Listening, Processing, Recognized, Error states with Stop Listening, Retry, editable input, and uncertain command guard', async () => {
      const appStateCallbacks = new Map<string, (state: string) => void>();
      const appStateSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation((event, cb) => {
        appStateCallbacks.set(event, cb as (state: string) => void);
        return { remove: jest.fn() };
      });

      const onConfirm = jest.fn();
      const onClose = jest.fn();

      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <VoiceModal
            visible
            mode="navigation"
            title="Voice Navigation"
            onClose={onClose}
            onConfirm={onConfirm}
          />,
        );
      });

      const findText = (txt: string) =>
        tree.root.findAllByType(Text).filter((node) => String(node.props.children) === txt);

      // Start listening via mic button
      const micBtn = tree.root.findByProps({ accessibilityLabel: 'Start Listening' });
      await act(async () => {
        micBtn.props.onPress();
        await flushMicrotasks();
      });

      await act(async () => {
        emitNative('start');
      });
      expect(findText('Listening...').length).toBeGreaterThan(0);
      expect(findText('Stop Listening').length).toBeGreaterThan(0);

      // Processing state when speechend fires
      await act(async () => {
        emitNative('speechend');
      });
      expect(findText('Processing Speech...').length).toBeGreaterThan(0);

      // Error state & Retry button
      await act(async () => {
        emitNative('error', { error: 'network', message: 'Network error' });
      });
      expect(findText('Error').length).toBeGreaterThan(0);
      expect(findText('Retry').length).toBeGreaterThan(0);

      // Retry restarts capture and finishes with uncertain transcript -> Confirm stays disabled
      const retryChip = tree.root.findByProps({ accessibilityLabel: 'Retry voice capture' });
      await act(async () => {
        retryChip.props.onPress();
        await flushMicrotasks();
        emitNative('start');
        emitNative('result', {
          isFinal: true,
          results: [{ transcript: 'play music please' }],
        });
        emitNative('end');
      });

      expect(findText('Recognized').length).toBeGreaterThan(0);
      const confirmBtnBefore = tree.root.findByProps({ title: 'Confirm & Apply' });
      expect(confirmBtnBefore.props.disabled).toBe(true);

      // Editing recognized text manually into a valid command enables Confirm & Apply
      const input = tree.root.findByType(TextInput);
      await act(async () => {
        input.props.onChangeText('Open POS');
      });
      const confirmBtnAfter = tree.root.findByProps({ title: 'Confirm & Apply' });
      expect(confirmBtnAfter.props.disabled).toBe(false);

      // Trigger background interruption check while listening
      await act(async () => {
        tree.root.findByProps({ accessibilityLabel: 'Start Listening' }).props.onPress();
        await flushMicrotasks();
        emitNative('start');
      });
      await act(async () => {
        appStateCallbacks.get('change')?.('background');
      });
      expect(findText('Error').length).toBeGreaterThan(0);

      await act(async () => {
        input.props.onChangeText('Open POS');
      });
      await act(async () => {
        tree.root.findByProps({ title: 'Confirm & Apply' }).props.onPress();
      });

      expect(onConfirm).toHaveBeenCalledWith({
        rawTranscript: 'Open POS',
        navTarget: { route: '/(tabs)/pos', label: 'POS Billing' },
      });
      expect(onClose).toHaveBeenCalled();

      appStateSpy.mockRestore();
      await act(async () => {
        tree.unmount();
      });
    });
  });
});
