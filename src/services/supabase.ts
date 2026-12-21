import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { Platform } from 'react-native';
import { deleteSecureItem, getSecureItem, setSecureItem } from '@/utils/secureStorage';

const CHUNK_SIZE = 1800;

/**
 * Hardware-backed SecureStore adapter with automatic chunking so Supabase JWT sessions
 * exceeding 2KB save safely on Android, iOS, and Web.
 */
const ChunkedSecureStoreAdapter = {
  async getItem(key: string): Promise<string | null> {
    try {
      const countStr = await getSecureItem(`${key}_chunks`);
      if (!countStr) {
        return await getSecureItem(key);
      }
      const count = Number(countStr);
      if (!Number.isFinite(count) || count <= 0) return null;
      const parts: string[] = [];
      for (let i = 0; i < count; i++) {
        const chunk = await getSecureItem(`${key}_chunk_${i}`);
        if (chunk === null) return null;
        parts.push(chunk);
      }
      return parts.join('');
    } catch {
      return null;
    }
  },

  async setItem(key: string, value: string): Promise<void> {
    try {
      const prevCountStr = await getSecureItem(`${key}_chunks`);
      if (prevCountStr) {
        const prevCount = Number(prevCountStr);
        for (let i = 0; i < prevCount; i++) {
          await deleteSecureItem(`${key}_chunk_${i}`);
        }
        await deleteSecureItem(`${key}_chunks`);
      }

      if (value.length <= CHUNK_SIZE) {
        await setSecureItem(key, value);
        return;
      }

      await deleteSecureItem(key);
      const chunks: string[] = [];
      for (let i = 0; i < value.length; i += CHUNK_SIZE) {
        chunks.push(value.slice(i, i + CHUNK_SIZE));
      }
      await setSecureItem(`${key}_chunks`, String(chunks.length));
      for (let i = 0; i < chunks.length; i++) {
        await setSecureItem(`${key}_chunk_${i}`, chunks[i]);
      }
    } catch {
      // Ignore SecureStore failures in headless test environments
    }
  },

  async removeItem(key: string): Promise<void> {
    try {
      const countStr = await getSecureItem(`${key}_chunks`);
      if (countStr) {
        const count = Number(countStr);
        for (let i = 0; i < count; i++) {
          await deleteSecureItem(`${key}_chunk_${i}`);
        }
        await deleteSecureItem(`${key}_chunks`);
      }
      await deleteSecureItem(key);
    } catch {
      // Ignore
    }
  },
};

export function isValidSupabaseConfig(url: string, anonKey: string): boolean {
  return (
    url.startsWith('https://') &&
    !url.includes('your-project-ref') &&
    anonKey.length > 20 &&
    !anonKey.includes('your-supabase-anon-key')
  );
}

export function getSupabaseProjectRef(url: string = SUPABASE_URL): string | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith('.supabase.co')) return host || null;
    return host.slice(0, -'.supabase.co'.length) || null;
  } catch {
    return null;
  }
}

export const SUPABASE_URL = process.env.EXPO_PUBLIC_SUPABASE_URL?.trim() ?? '';
export const SUPABASE_ANON_KEY = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY?.trim() ?? '';

export const isSupabaseConfigured = isValidSupabaseConfig(SUPABASE_URL, SUPABASE_ANON_KEY);

let client: SupabaseClient | null = null;
let clientConfigKey: string | null = null;

export function resetSupabaseClient(): void {
  client = null;
  clientConfigKey = null;
}

export function getSupabase(): SupabaseClient | null {
  const url = process.env.EXPO_PUBLIC_SUPABASE_URL?.trim() || SUPABASE_URL;
  const anonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY?.trim() || SUPABASE_ANON_KEY;
  if (!isValidSupabaseConfig(url, anonKey)) return null;

  const nextKey = `${url}::${anonKey}`;
  if (!client || clientConfigKey !== nextKey) {
    client = createClient(url, anonKey, {
      db: {
        schema: 'public',
      },
      auth: {
        storage: ChunkedSecureStoreAdapter,
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: Platform.OS === 'web',
      },
    });
    clientConfigKey = nextKey;
  }
  return client;
}
