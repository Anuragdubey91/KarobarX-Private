import { create } from 'zustand';
import type { PlatformRole } from '@/types/database';

export const ADMIN_SESSION_TIMEOUT_MS = 1000 * 60 * 60 * 4; // 4 hours inactivity/session cap

export interface AdminSession {
  userId: string;
  email: string;
  fullName: string;
  role: PlatformRole;
  isSandboxMode: boolean;
  issuedAt: string;
  expiresAt: string;
}

interface AdminStoreState {
  session: AdminSession | null;
  initialized: boolean;
  verifying: boolean;
  serverVerified: boolean;
  verificationError: string | null;
  lastActivityAt: number;
  setInitialized: (initialized: boolean) => void;
  setVerifying: (verifying: boolean) => void;
  setVerificationError: (error: string | null) => void;
  setSession: (session: AdminSession | null, options?: { serverVerified?: boolean }) => void;
  touchActivity: () => void;
  isSessionExpired: (nowMs?: number) => boolean;
  clearAdminSession: () => void;
}

export const useAdminStore = create<AdminStoreState>((set, get) => ({
  session: null,
  initialized: false,
  verifying: false,
  serverVerified: false,
  verificationError: null,
  lastActivityAt: 0,

  setInitialized: (initialized) => set({ initialized }),

  setVerifying: (verifying) => set({ verifying }),

  setVerificationError: (verificationError) => set({ verificationError }),

  setSession: (session, options) =>
    set({
      session,
      lastActivityAt: session ? Date.now() : 0,
      serverVerified: Boolean(session && !session.isSandboxMode && options?.serverVerified),
      ...(session ? { verificationError: null } : {}),
    }),

  touchActivity: () => {
    const current = get().session;
    if (!current) return;
    set({ lastActivityAt: Date.now() });
  },

  isSessionExpired: (nowMs = Date.now()) => {
    const { session, lastActivityAt } = get();
    if (!session) return true;
    const expiresMs = Date.parse(session.expiresAt);
    if (Number.isFinite(expiresMs) && nowMs >= expiresMs) return true;
    if (lastActivityAt > 0 && nowMs - lastActivityAt > ADMIN_SESSION_TIMEOUT_MS) return true;
    return false;
  },

  clearAdminSession: () => set({ session: null, lastActivityAt: 0, serverVerified: false }),
}));
