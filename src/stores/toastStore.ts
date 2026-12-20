import { create } from 'zustand';

export type ToastKind = 'success' | 'error' | 'info' | 'warning';

export interface ToastMessage {
  id: string;
  kind: ToastKind;
  message: string;
}

interface ToastState {
  current: ToastMessage | null;
  show: (kind: ToastKind, message: string, durationMs?: number) => void;
  dismiss: () => void;
}

let timer: ReturnType<typeof setTimeout> | null = null;

export const useToastStore = create<ToastState>((set) => ({
  current: null,

  show: (kind, message, durationMs = 3200) => {
    if (timer) clearTimeout(timer);
    const id = `${Date.now()}-${Math.random()}`;
    set({ current: { id, kind, message } });
    timer = setTimeout(() => {
      set((s) => (s.current?.id === id ? { current: null } : s));
    }, durationMs);
  },

  dismiss: () => {
    if (timer) clearTimeout(timer);
    set({ current: null });
  },
}));
