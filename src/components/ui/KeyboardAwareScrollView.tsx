import React, {
  createContext,
  type ComponentRef,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Keyboard,
  type KeyboardEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  ScrollView,
  type ScrollViewProps,
  StyleSheet,
  type View,
} from 'react-native';
import { computeKeyboardOverlap, computeScrollDeltaForInput } from '@/utils/keyboard';

interface MeasurableView {
  measureInWindow?: (
    callback: (x: number, y: number, width: number, height: number) => void,
  ) => void;
}

interface KeyboardMetrics {
  keyboardTopY: number;
  keyboardHeight: number;
}

/**
 * Tracks active keyboard height and top screen coordinate across Android & iOS.
 */
export function useKeyboardMetrics(): KeyboardMetrics {
  const [metrics, setMetrics] = useState<KeyboardMetrics>({ keyboardTopY: 0, keyboardHeight: 0 });

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';

    const onShow = (e: KeyboardEvent) => {
      setMetrics({
        keyboardTopY: e.endCoordinates?.screenY ?? 0,
        keyboardHeight: e.endCoordinates?.height ?? 0,
      });
    };
    const onHide = () => {
      setMetrics({ keyboardTopY: 0, keyboardHeight: 0 });
    };

    const subShow = Keyboard.addListener(showEvent, onShow);
    const subHide = Keyboard.addListener(hideEvent, onHide);
    return () => {
      subShow.remove();
      subHide.remove();
    };
  }, []);

  return metrics;
}

/**
 * Measures overlap between an Android container (e.g. edge-to-edge Screen or Modal dialog)
 * and the visible soft keyboard. Returns 0 when already resized by adjustResize or hidden.
 */
export function useAndroidKeyboardOverlap(
  containerRef: React.RefObject<ComponentRef<typeof View> | null>,
  enabled = true,
): number {
  const { keyboardTopY, keyboardHeight } = useKeyboardMetrics();
  const [overlap, setOverlap] = useState(0);
  const active =
    enabled && Platform.OS === 'android' && keyboardHeight > 0 && keyboardTopY > 0;

  useEffect(() => {
    if (!active) return;

    const measureOverlap = () => {
      const node = containerRef.current as unknown as MeasurableView | null;
      if (!node?.measureInWindow) {
        setOverlap(keyboardHeight);
        return;
      }
      node.measureInWindow((_x, y, _w, height) => {
        if (!Number.isFinite(height) || height <= 0) return;
        setOverlap(
          computeKeyboardOverlap({
            containerTopY: y,
            containerHeight: height,
            keyboardTopY,
          }),
        );
      });
    };

    measureOverlap();
    const timer = setTimeout(measureOverlap, 60);
    return () => clearTimeout(timer);
  }, [active, containerRef, keyboardTopY, keyboardHeight]);

  return active ? overlap : 0;
}

type ScrollViewNode = ComponentRef<typeof ScrollView>;

interface KeyboardCoordinatorValue {
  keyboardTopY: number;
  keyboardHeight: number;
  registerScrollView: (
    ref: React.RefObject<ScrollViewNode | null>,
    getScrollY: () => number,
  ) => () => void;
  notifyInputFocus: (targetRef: React.RefObject<ComponentRef<typeof View> | null>, isMultiline: boolean) => void;
  notifyInputContentSizeChange: (
    targetRef: React.RefObject<ComponentRef<typeof View> | null>,
  ) => void;
  notifyInputBlur: (targetRef: React.RefObject<ComponentRef<typeof View> | null>) => void;
}

const KeyboardCoordinatorContext = createContext<KeyboardCoordinatorValue | null>(null);

export function useKeyboardCoordinator(): KeyboardCoordinatorValue | null {
  return useContext(KeyboardCoordinatorContext);
}

export function KeyboardCoordinatorProvider({ children }: { children: React.ReactNode }) {
  const { keyboardTopY, keyboardHeight } = useKeyboardMetrics();
  const scrollEntryRef = useRef<{
    scrollRef: React.RefObject<ScrollViewNode | null>;
    getScrollY: () => number;
  } | null>(null);
  const focusedInputRef = useRef<{
    targetRef: React.RefObject<ComponentRef<typeof View> | null>;
    isMultiline: boolean;
  } | null>(null);

  const performScroll = useCallback(
    (
      targetRef: React.RefObject<ComponentRef<typeof View> | null>,
      isMultiline: boolean,
      topY: number,
    ) => {
      if (topY <= 0) return;
      const entry = scrollEntryRef.current;
      const scrollNode = entry?.scrollRef.current as unknown as (ScrollViewNode & MeasurableView) | null;
      const targetNode = targetRef.current as unknown as MeasurableView | null;
      if (!scrollNode?.measureInWindow || !targetNode?.measureInWindow) return;

      scrollNode.measureInWindow((_sx, scrollTopY) => {
        const currentTarget = targetRef.current as unknown as MeasurableView | null;
        if (!currentTarget?.measureInWindow) return;
        currentTarget.measureInWindow((_ix, inputTopY, _iw, inputHeight) => {
          const currentY = entry?.getScrollY() ?? 0;
          const delta = computeScrollDeltaForInput({
            inputTopY,
            inputHeight,
            keyboardTopY: topY,
            scrollContainerTopY: scrollTopY,
            currentScrollY: currentY,
            extraBottomPadding: isMultiline ? 40 : 30,
          });
          if (Math.abs(delta) >= 2) {
            scrollNode.scrollTo({
              y: Math.max(0, currentY + delta),
              animated: true,
            });
          }
        });
      });
    },
    [],
  );

  useEffect(() => {
    if (keyboardTopY <= 0 || !focusedInputRef.current) return;
    const { targetRef, isMultiline } = focusedInputRef.current;
    const t1 = setTimeout(() => performScroll(targetRef, isMultiline, keyboardTopY), 40);
    const t2 = setTimeout(() => performScroll(targetRef, isMultiline, keyboardTopY), 160);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [keyboardTopY, performScroll]);

  const registerScrollView = useCallback(
    (scrollRef: React.RefObject<ScrollViewNode | null>, getScrollY: () => number) => {
      const token = { scrollRef, getScrollY };
      scrollEntryRef.current = token;
      return () => {
        if (scrollEntryRef.current === token) {
          scrollEntryRef.current = null;
        }
      };
    },
    [],
  );

  const notifyInputFocus = useCallback(
    (targetRef: React.RefObject<ComponentRef<typeof View> | null>, isMultiline: boolean) => {
      focusedInputRef.current = { targetRef, isMultiline };
      if (keyboardTopY > 0) {
        setTimeout(() => performScroll(targetRef, isMultiline, keyboardTopY), 50);
      }
    },
    [keyboardTopY, performScroll],
  );

  const notifyInputContentSizeChange = useCallback(
    (targetRef: React.RefObject<ComponentRef<typeof View> | null>) => {
      if (focusedInputRef.current?.targetRef !== targetRef || keyboardTopY <= 0) return;
      performScroll(targetRef, true, keyboardTopY);
    },
    [keyboardTopY, performScroll],
  );

  const notifyInputBlur = useCallback(
    (targetRef: React.RefObject<ComponentRef<typeof View> | null>) => {
      if (focusedInputRef.current?.targetRef === targetRef) {
        focusedInputRef.current = null;
      }
    },
    [],
  );

  const value = useMemo<KeyboardCoordinatorValue>(
    () => ({
      keyboardTopY,
      keyboardHeight,
      registerScrollView,
      notifyInputFocus,
      notifyInputContentSizeChange,
      notifyInputBlur,
    }),
    [
      keyboardTopY,
      keyboardHeight,
      registerScrollView,
      notifyInputFocus,
      notifyInputContentSizeChange,
      notifyInputBlur,
    ],
  );

  return (
    <KeyboardCoordinatorContext.Provider value={value}>
      {children}
    </KeyboardCoordinatorContext.Provider>
  );
}

/**
 * Drop-in ScrollView replacement that registers with KeyboardCoordinatorProvider
 * so focused single-line and multiline inputs automatically scroll clear of the keyboard.
 */
export function KeyboardAwareScrollView({
  children,
  contentContainerStyle,
  keyboardShouldPersistTaps = 'handled',
  onScroll,
  scrollEventThrottle = 16,
  ...rest
}: ScrollViewProps) {
  const coordinator = useKeyboardCoordinator();
  const scrollRef = useRef<ScrollViewNode | null>(null);
  const scrollYRef = useRef(0);

  useEffect(() => {
    if (!coordinator) return;
    return coordinator.registerScrollView(scrollRef, () => scrollYRef.current);
  }, [coordinator]);

  const handleScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollYRef.current = e.nativeEvent.contentOffset.y;
    onScroll?.(e);
  };

  const extraBottomSpace = (coordinator?.keyboardHeight ?? 0) > 0 ? 36 : 0;

  return (
    <ScrollView
      ref={scrollRef}
      keyboardShouldPersistTaps={keyboardShouldPersistTaps}
      automaticallyAdjustKeyboardInsets={Platform.OS === 'ios'}
      onScroll={handleScroll}
      scrollEventThrottle={scrollEventThrottle}
      contentContainerStyle={[
        contentContainerStyle,
        extraBottomSpace > 0 ? { paddingBottom: resolveBaseBottomPadding(contentContainerStyle) + extraBottomSpace } : undefined,
      ]}
      {...rest}
    >
      {children}
    </ScrollView>
  );
}

function resolveBaseBottomPadding(style: ScrollViewProps['contentContainerStyle']): number {
  const flat = StyleSheet.flatten(style);
  if (!flat) return 0;
  if (typeof flat.paddingBottom === 'number') return flat.paddingBottom;
  if (typeof flat.paddingVertical === 'number') return flat.paddingVertical;
  if (typeof flat.padding === 'number') return flat.padding;
  return 0;
}
