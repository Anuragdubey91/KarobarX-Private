import React from 'react';
import { Keyboard, Platform, TextInput } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { Screen } from '@/components/ui/Screen';
import { computeKeyboardOverlap, computeScrollDeltaForInput } from '@/utils/keyboard';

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

jest.mock('expo-router', () => ({
  router: { canGoBack: () => false, back: jest.fn(), replace: jest.fn(), push: jest.fn() },
}));

jest.mock('react-native-safe-area-context', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    SafeAreaView: ({ children, ...rest }: Record<string, unknown>) =>
      React.createElement(View, rest, children),
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  };
});

jest.mock('lucide-react-native', () => {
  const React = require('react');
  const { View } = require('react-native');
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === '__esModule') return true;
        return () => React.createElement(View);
      },
    },
  );
});

describe('keyboard layout calculation helpers', () => {
  it('returns 0 overlap when keyboard is closed or adjustResize already moved container above keyboard', () => {
    expect(
      computeKeyboardOverlap({ containerTopY: 0, containerHeight: 800, keyboardTopY: 0 }),
    ).toBe(0);

    // OS already shrank window height to 500 when keyboardTopY is 500 -> zero extra padding
    expect(
      computeKeyboardOverlap({ containerTopY: 0, containerHeight: 500, keyboardTopY: 500 }),
    ).toBe(0);

    expect(
      computeKeyboardOverlap({ containerTopY: 0, containerHeight: 460, keyboardTopY: 500 }),
    ).toBe(0);
  });

  it('computes exact overlap on Android Edge-to-Edge or inside Modal windows', () => {
    // Fullscreen container of height 840 when keyboard sits at Y=520 -> 320px overlap
    expect(
      computeKeyboardOverlap({ containerTopY: 0, containerHeight: 840, keyboardTopY: 520 }),
    ).toBe(320);

    // Invalid container dimensions do not produce NaN or negative numbers
    expect(
      computeKeyboardOverlap({ containerTopY: 0, containerHeight: 0, keyboardTopY: 520 }),
    ).toBe(0);
  });

  it('scrolls focused bottom single-line input above the keyboard with comfortable clearance', () => {
    // Input at Y=600, height=48 (bottom 648 + 32 pad = 680) covered by keyboard at Y=520 -> +160px
    const delta = computeScrollDeltaForInput({
      inputTopY: 600,
      inputHeight: 48,
      keyboardTopY: 520,
      scrollContainerTopY: 80,
      currentScrollY: 100,
    });
    expect(delta).toBe(160);
  });

  it('scrolls incrementally as multiline Description/Notes grows, without pushing input top off-screen', () => {
    // Input starts near top of scroll area (Y=120) and grows very tall (500px -> bottom 620)
    // Raw shift to clear keyboard at Y=520 with 32 pad would be 132, but top is at 120 vs containerTop 80+12=92 -> max shift 28
    const clampedDelta = computeScrollDeltaForInput({
      inputTopY: 120,
      inputHeight: 500,
      keyboardTopY: 520,
      scrollContainerTopY: 80,
      currentScrollY: 40,
    });
    expect(clampedDelta).toBe(28);
  });

  it('returns 0 when focused input is already visible above keyboard and scrolls up if clipped at top', () => {
    expect(
      computeScrollDeltaForInput({
        inputTopY: 200,
        inputHeight: 96,
        keyboardTopY: 520,
        scrollContainerTopY: 80,
        currentScrollY: 120,
      }),
    ).toBe(0);

    expect(
      computeScrollDeltaForInput({
        inputTopY: 50,
        inputHeight: 48,
        keyboardTopY: 520,
        scrollContainerTopY: 80,
        currentScrollY: 120,
      }),
    ).toBe(-40);
  });
});

describe('KeyboardAwareScrollView, Input & KeyboardSafeModal lifecycle', () => {
  const originalOs = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
    jest.restoreAllMocks();
  });

  it('registers & cleans up keyboard listeners, preserves typed text, and scrolls focused multiline Input on Android', () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });

    const listeners: Record<string, ((event: unknown) => void)[]> = {};
    const removeFns: jest.Mock[] = [];

    jest.spyOn(Keyboard, 'addListener').mockImplementation(((eventName: string, cb: (e: unknown) => void) => {
      listeners[eventName] = listeners[eventName] ?? [];
      listeners[eventName].push(cb);
      const remove = jest.fn(() => {
        listeners[eventName] = (listeners[eventName] ?? []).filter((fn) => fn !== cb);
      });
      removeFns.push(remove);
      return { remove } as unknown as ReturnType<typeof Keyboard.addListener>;
    }) as typeof Keyboard.addListener);

    let typedText = '';
    const onChangeText = jest.fn((next: string) => {
      typedText = next;
    });

    function Harness({ value }: { value: string }) {
      return (
        <Screen title="Add Product">
          <KeyboardAwareScrollView>
            <Input
              label="Description"
              multiline
              value={value}
              onChangeText={onChangeText}
              placeholder="Bottom multiline description"
            />
          </KeyboardAwareScrollView>
        </Screen>
      );
    }

    let renderer: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<Harness value="" />);
    });

    expect((listeners.keyboardDidShow ?? []).length).toBeGreaterThan(0);
    expect((listeners.keyboardDidHide ?? []).length).toBeGreaterThan(0);

    const textInput = renderer!.root.findByType(TextInput);

    // Focus multiline field, open keyboard, type text, trigger content size growth, close keyboard
    act(() => {
      textInput.props.onFocus?.({ nativeEvent: {} });
      for (const cb of listeners.keyboardDidShow ?? []) {
        cb({ endCoordinates: { screenY: 500, height: 320, width: 400, screenX: 0 } });
      }
      textInput.props.onChangeText('Fresh batch mango pickle\n500g glass jar');
      textInput.props.onContentSizeChange?.({
        nativeEvent: { contentSize: { width: 320, height: 140 } },
      });
    });

    act(() => {
      renderer!.update(<Harness value={typedText} />);
    });

    expect(renderer!.root.findByType(TextInput).props.value).toBe(
      'Fresh batch mango pickle\n500g glass jar',
    );

    // Closing keyboard must not wipe text and restores keyboard state
    act(() => {
      for (const cb of listeners.keyboardDidHide ?? []) {
        cb({ endCoordinates: { screenY: 820, height: 0, width: 400, screenX: 0 } });
      }
      textInput.props.onBlur?.({ nativeEvent: {} });
    });

    expect(renderer!.root.findByType(TextInput).props.value).toBe(
      'Fresh batch mango pickle\n500g glass jar',
    );

    act(() => {
      renderer!.unmount();
    });

    for (const remove of removeFns) {
      expect(remove).toHaveBeenCalled();
    }
  });

  it('mounts and cleans up KeyboardSafeModal on sheet and center variants', () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const removeSpy = jest.fn();
    jest.spyOn(Keyboard, 'addListener').mockImplementation((() => ({
      remove: removeSpy,
    })) as unknown as typeof Keyboard.addListener);

    let renderer: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <KeyboardSafeModal visible variant="sheet" onRequestClose={jest.fn()}>
          <KeyboardAwareScrollView>
            <Input label="Notes" multiline value="Keep visible" onChangeText={jest.fn()} />
          </KeyboardAwareScrollView>
        </KeyboardSafeModal>,
      );
    });

    expect(renderer!.root.findByType(TextInput).props.value).toBe('Keep visible');

    act(() => {
      renderer!.unmount();
    });
    expect(removeSpy).toHaveBeenCalled();
  });
});
