export interface KeyboardOverlapInput {
  containerTopY: number;
  containerHeight: number;
  keyboardTopY: number;
}

/**
 * Computes exact overlap between the bottom of a container (e.g. Screen or Modal)
 * and the top edge of the on-screen keyboard. Returns 0 if the OS (adjustResize)
 * has already resized the container above the keyboard, preventing double-padding.
 */
export function computeKeyboardOverlap({
  containerTopY,
  containerHeight,
  keyboardTopY,
}: KeyboardOverlapInput): number {
  if (!Number.isFinite(keyboardTopY) || keyboardTopY <= 0) return 0;
  if (!Number.isFinite(containerTopY) || !Number.isFinite(containerHeight) || containerHeight <= 0) {
    return 0;
  }
  const containerBottomY = containerTopY + containerHeight;
  return Math.max(0, Math.round(containerBottomY - keyboardTopY));
}

export interface ScrollDeltaInput {
  inputTopY: number;
  inputHeight: number;
  keyboardTopY: number;
  scrollContainerTopY: number;
  currentScrollY: number;
  extraBottomPadding?: number;
}

/**
 * Computes how far a ScrollView should scroll so the focused single-line or
 * multiline TextInput (including bottom border and spacing) stays visible above
 * the keyboard without scrolling the top of the input out of view.
 */
export function computeScrollDeltaForInput({
  inputTopY,
  inputHeight,
  keyboardTopY,
  scrollContainerTopY,
  currentScrollY,
  extraBottomPadding = 32,
}: ScrollDeltaInput): number {
  if (!Number.isFinite(keyboardTopY) || keyboardTopY <= 0) return 0;

  const inputBottomWithPad = inputTopY + inputHeight + extraBottomPadding;
  if (inputBottomWithPad > keyboardTopY) {
    const rawShift = inputBottomWithPad - keyboardTopY;
    // Never push the top of a tall multiline input off the top of the visible ScrollView
    const maxShiftKeepingTopVisible = Math.max(0, inputTopY - (scrollContainerTopY + 12));
    return Math.round(Math.min(rawShift, maxShiftKeepingTopVisible > 0 ? maxShiftKeepingTopVisible : rawShift));
  }

  const minTop = scrollContainerTopY + 10;
  if (inputTopY < minTop && currentScrollY > 0) {
    return Math.round(Math.max(-currentScrollY, inputTopY - minTop));
  }

  return 0;
}
