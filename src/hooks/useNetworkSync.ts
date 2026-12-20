import * as Network from 'expo-network';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { refreshSyncCounters, syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';

export function useNetworkSync() {
  const businessId = useAuthStore((s) => s.business?.id);
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!businessId) return;

    let mounted = true;
    const triggerSync = async () => {
      if (!mounted) return;
      const result = await syncNow(businessId);
      if (result.pulled > 0 || result.pushed > 0) {
        queryClient.invalidateQueries();
      }
    };

    refreshSyncCounters(businessId);
    triggerSync();

    const netSub = Network.addNetworkStateListener((state) => {
      if (state.isConnected && state.isInternetReachable !== false) {
        triggerSync();
      } else {
        useAuthStore.getState().setSyncStats({ syncState: 'offline' });
      }
    });

    const appSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        triggerSync();
      }
    });

    return () => {
      mounted = false;
      netSub.remove();
      appSub.remove();
    };
  }, [businessId, queryClient]);
}
