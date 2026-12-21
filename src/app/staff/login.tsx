import { router } from 'expo-router';
import { KeyRound, ShieldCheck } from 'lucide-react-native';
import React, { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { OwnerUnlockCard } from '@/components/staff/OwnerUnlockCard';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { Screen } from '@/components/ui/Screen';
import { ShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Spacing, Typography } from '@/constants/theme';
import { authenticateStaffPin, toActiveStaffOperator } from '@/database/repositories/staffRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import { hasOwnerUnlockPin, setOwnerUnlockPin } from '@/services/authService';
import { isSupabaseConfigured } from '@/services/supabase';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

export default function StaffLoginScreen() {
  const { colors } = useAppTheme();
  const user = useAuthStore((s) => s.user);
  const business = useAuthStore((s) => s.business);
  const isOfflineSession = useAuthStore((s) => s.isOfflineSession);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const setActiveStaff = useAuthStore((s) => s.setActiveStaff);
  const showToast = useToastStore((s) => s.show);

  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);

  const [hasOwnerPin, setHasOwnerPin] = useState(false);
  const [ownerPinInput, setOwnerPinInput] = useState('');
  const [savingOwnerPin, setSavingOwnerPin] = useState(false);

  useEffect(() => {
    let mounted = true;
    const bizId = business?.id;
    const ownerId = user?.id;
    if (!bizId || !ownerId) {
      return;
    }
    hasOwnerUnlockPin(bizId, ownerId)
      .then((exists) => {
        if (mounted) setHasOwnerPin(exists);
      })
      .catch(() => {
        if (mounted) setHasOwnerPin(false);
      });
    return () => {
      mounted = false;
    };
  }, [business?.id, user?.id, activeStaff]);

  const ownerPinConfigured = Boolean(business?.id && user?.id && hasOwnerPin);

  const handleLogin = async () => {
    if (!business) return;
    if ((isOfflineSession || !isSupabaseConfigured) && !activeStaff && !ownerPinConfigured) {
      showToast(
        'error',
        'Set your Owner Security PIN below first so you can return from Staff mode offline.',
      );
      return;
    }
    setBusy(true);
    try {
      const staff = await authenticateStaffPin(business.id, pin);
      setActiveStaff(toActiveStaffOperator(staff));
      setPin('');
      showToast('success', `Signed in as ${staff.name} (${staff.role})`);
      router.replace('/(tabs)/pos');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Invalid PIN');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveOwnerPin = async () => {
    setSavingOwnerPin(true);
    try {
      await setOwnerUnlockPin(ownerPinInput);
      setOwnerPinInput('');
      setHasOwnerPin(true);
      showToast('success', 'Owner Security PIN saved on this device');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Unable to save Owner PIN');
    } finally {
      setSavingOwnerPin(false);
    }
  };

  return (
    <ShopRouteGuard title="Staff PIN Switch">
      <Screen title="Staff PIN Switch" subtitle={business?.name} showBack>
        <KeyboardAwareScrollView contentContainerStyle={{ padding: Spacing.md, gap: 14 }}>
          <Card>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 }}>
              <View
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 10,
                  backgroundColor: colors.primarySoft,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <KeyRound size={20} color={colors.primary} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                  {activeStaff ? `Active: ${activeStaff.name}` : `Owner Mode (${business?.owner_name})`}
                </Text>
                <Text style={{ fontSize: 12, color: colors.textMuted }}>
                  Enter a staff 4–6 digit PIN to enforce role permissions on this device.
                </Text>
              </View>
            </View>

            <Input
              label="Staff PIN"
              placeholder="Enter 4–6 digit PIN"
              value={pin}
              onChangeText={setPin}
              keyboardType="number-pad"
              maxLength={6}
              secureTextEntry
              autoFocus
            />

            <Button title="Sign In as Staff" onPress={handleLogin} loading={busy} fullWidth />
          </Card>

          {activeStaff ? (
            <OwnerUnlockCard
              title="Return to Owner Access"
              description="Verify your Owner account password or Owner Security PIN to exit staff restrictions."
              onUnlocked={() => router.back()}
            />
          ) : (
            <Card>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                <ShieldCheck size={20} color={colors.success} />
                <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                  {hasOwnerPin ? 'Update Owner Security PIN' : 'Set Owner Security PIN'}
                </Text>
              </View>
              <Text style={{ fontSize: 12, color: colors.textMuted, marginBottom: 10 }}>
                {hasOwnerPin
                  ? 'Used to verify Owner access offline or quickly switch back from Staff mode.'
                  : 'Required for offline Staff-to-Owner return; optional quick unlock when online.'}
              </Text>
              <Input
                label="Owner Security PIN (4–6 digits)"
                placeholder="Enter 4–6 digit Owner PIN"
                value={ownerPinInput}
                onChangeText={setOwnerPinInput}
                keyboardType="number-pad"
                maxLength={6}
                secureTextEntry
              />
              <Button
                title={hasOwnerPin ? 'Update Owner PIN' : 'Save Owner Security PIN'}
                variant="secondary"
                onPress={handleSaveOwnerPin}
                loading={savingOwnerPin}
                fullWidth
              />
            </Card>
          )}
        </KeyboardAwareScrollView>
      </Screen>
    </ShopRouteGuard>
  );
}
