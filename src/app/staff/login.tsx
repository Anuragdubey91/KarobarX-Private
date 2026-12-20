import { router } from 'expo-router';
import { KeyRound, ShieldCheck } from 'lucide-react-native';
import React, { useState } from 'react';
import { Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { Screen } from '@/components/ui/Screen';
import { Spacing, Typography } from '@/constants/theme';
import { authenticateStaffPin, toActiveStaffOperator } from '@/database/repositories/staffRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

export default function StaffLoginScreen() {
  const { colors } = useAppTheme();
  const business = useAuthStore((s) => s.business);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const setActiveStaff = useAuthStore((s) => s.setActiveStaff);
  const exitStaffMode = useAuthStore((s) => s.exitStaffMode);
  const showToast = useToastStore((s) => s.show);

  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);

  const handleLogin = async () => {
    if (!business) return;
    setBusy(true);
    try {
      const staff = await authenticateStaffPin(business.id, pin);
      setActiveStaff(toActiveStaffOperator(staff));
      showToast('success', `Signed in as ${staff.name} (${staff.role})`);
      router.replace('/(tabs)/pos');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Invalid PIN');
    } finally {
      setBusy(false);
    }
  };

  return (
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
          <Card>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <ShieldCheck size={20} color={colors.success} />
              <Text style={[Typography.h3, { color: colors.textPrimary }]}>Return to Owner Access</Text>
            </View>
            <Text style={{ fontSize: 12, color: colors.textMuted, marginBottom: 12 }}>
              Exit Cashier/Manager restrictions and restore full Owner permissions.
            </Text>
            <Button
              title="Switch Back to Owner"
              variant="secondary"
              onPress={() => {
                exitStaffMode();
                showToast('success', 'Owner permissions restored');
                router.back();
              }}
              fullWidth
            />
          </Card>
        ) : null}
      </KeyboardAwareScrollView>
    </Screen>
  );
}
