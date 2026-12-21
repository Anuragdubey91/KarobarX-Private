import { Lock, ShieldCheck } from 'lucide-react-native';
import React, { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/useAppTheme';
import { hasOwnerUnlockPin, verifyOwnerAndExitStaffMode } from '@/services/authService';
import { isSupabaseConfigured } from '@/services/supabase';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

interface OwnerUnlockCardProps {
  title?: string;
  description?: string;
  onUnlocked?: () => void;
}

/**
 * Requires genuine Owner authentication (Supabase Owner password or configured
 * Owner Security PIN) before exiting Cashier/Manager restrictions.
 */
export function OwnerUnlockCard({
  title = 'Owner Verification Required',
  description = 'Authenticate with the business Owner password or Owner Security PIN to exit staff restrictions.',
  onUnlocked,
}: OwnerUnlockCardProps) {
  const { colors } = useAppTheme();
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);
  const isOfflineSession = useAuthStore((s) => s.isOfflineSession);
  const showToast = useToastStore((s) => s.show);

  const canUseCloudPassword = Boolean(isSupabaseConfigured && !isOfflineSession && user?.email);
  const [hasOwnerPin, setHasOwnerPin] = useState(false);
  const [method, setMethod] = useState<'password' | 'pin'>(canUseCloudPassword ? 'password' : 'pin');
  const [password, setPassword] = useState('');
  const [ownerPin, setOwnerPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const bizId = business?.id;
    const ownerId = user?.id;
    if (!bizId || !ownerId) {
      return;
    }
    hasOwnerUnlockPin(bizId, ownerId)
      .then((configured) => {
        if (!active) return;
        setHasOwnerPin(configured);
        if (!canUseCloudPassword && configured) {
          setMethod('pin');
        }
      })
      .catch(() => {
        if (active) setHasOwnerPin(false);
      });
    return () => {
      active = false;
    };
  }, [business?.id, canUseCloudPassword, user?.id]);

  const ownerPinConfigured = Boolean(business?.id && user?.id && hasOwnerPin);

  const handleVerify = async () => {
    setErrorMsg(null);
    setBusy(true);
    try {
      await verifyOwnerAndExitStaffMode(
        method === 'pin' ? { ownerPin } : { password },
      );
      setPassword('');
      setOwnerPin('');
      showToast('success', 'Owner permissions verified & restored');
      onUnlocked?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Owner verification failed';
      setErrorMsg(msg);
      showToast('error', msg);
    } finally {
      setBusy(false);
    }
  };

  const canSubmitMethod = method === 'pin' ? ownerPinConfigured : canUseCloudPassword;

  return (
    <Card>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 10 }}>
        <View
          style={{
            width: 38,
            height: 38,
            borderRadius: 10,
            backgroundColor: colors.dangerSoft,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Lock size={19} color={colors.danger} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary }]}>{title}</Text>
          <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>{description}</Text>
        </View>
      </View>

      {canUseCloudPassword && hasOwnerPin ? (
        <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}>
          <Pressable
            onPress={() => {
              setMethod('password');
              setErrorMsg(null);
            }}
            style={{
              flex: 1,
              paddingVertical: 8,
              borderRadius: Radii.md,
              borderWidth: 1,
              borderColor: method === 'password' ? colors.primary : colors.border,
              backgroundColor: method === 'password' ? colors.primarySoft : colors.surface,
              alignItems: 'center',
            }}
          >
            <Text
              style={{
                fontSize: 12,
                fontWeight: '600',
                color: method === 'password' ? colors.primary : colors.textSecondary,
              }}
            >
              Owner Password
            </Text>
          </Pressable>
          <Pressable
            onPress={() => {
              setMethod('pin');
              setErrorMsg(null);
            }}
            style={{
              flex: 1,
              paddingVertical: 8,
              borderRadius: Radii.md,
              borderWidth: 1,
              borderColor: method === 'pin' ? colors.primary : colors.border,
              backgroundColor: method === 'pin' ? colors.primarySoft : colors.surface,
              alignItems: 'center',
            }}
          >
            <Text
              style={{
                fontSize: 12,
                fontWeight: '600',
                color: method === 'pin' ? colors.primary : colors.textSecondary,
              }}
            >
              Owner PIN
            </Text>
          </Pressable>
        </View>
      ) : null}

      {method === 'pin' ? (
        hasOwnerPin ? (
          <Input
            label="Owner Security PIN"
            placeholder="Enter 4–6 digit Owner PIN"
            value={ownerPin}
            onChangeText={setOwnerPin}
            keyboardType="number-pad"
            maxLength={6}
            secureTextEntry
          />
        ) : (
          <Text style={{ fontSize: 12, color: colors.warning, marginBottom: 12 }}>
            No Owner Security PIN has been configured on this device. Connect to the internet and sign in with your Owner account password.
          </Text>
        )
      ) : (
        <Input
          label={`Owner Password (${user?.email ?? ''})`}
          placeholder="Enter Owner account password"
          value={password}
          onChangeText={setPassword}
          secureTextEntry
          autoCapitalize="none"
        />
      )}

      {errorMsg ? (
        <Text style={{ fontSize: 12, color: colors.danger, marginBottom: Spacing.sm }}>
          {errorMsg}
        </Text>
      ) : null}

      <Button
        title="Verify & Switch to Owner"
        icon={<ShieldCheck size={16} color="#FFFFFF" />}
        onPress={handleVerify}
        loading={busy}
        disabled={!canSubmitMethod}
        fullWidth
      />
    </Card>
  );
}
