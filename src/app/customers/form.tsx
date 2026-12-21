import { useQueryClient } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import React, { useEffect, useState } from 'react';
import { StyleSheet } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { PaidModuleGate, useShopEntitlementGuard } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { useShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Spacing } from '@/constants/theme';
import { getCustomerById, saveCustomer } from '@/database/repositories/customerRepo';
import { partySchema } from '@/features/validation/schemas';
import { syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';

export default function CustomerFormScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { isLocked, isSuspended, canUsePaidModules } = useShopEntitlementGuard();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const showToast = useToastStore((s) => s.show);

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  const [gstin, setGstin] = useState('');
  const [notes, setNotes] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const routeGuard = useShopRouteGuard({
    requiredPermission: ['khata', 'pos'],
    title: 'Customer Management',
  });

  useEffect(() => {
    if (!id) return;
    getCustomerById(id).then((c) => {
      if (!c) return;
      setName(c.name);
      setPhone(c.phone ?? '');
      setEmail(c.email ?? '');
      setAddress(c.address ?? '');
      setGstin(c.gstin ?? '');
      setNotes(c.notes ?? '');
    });
  }, [id]);

  const handleSave = async () => {
    if (!business) return;
    const parsed = partySchema.safeParse({ name, phone, email, address, gstin, notes });
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const k = String(issue.path[0] ?? '');
        if (k && !next[k]) next[k] = issue.message;
      }
      setErrors(next);
      return;
    }
    setErrors({});
    setSaving(true);
    try {
      await saveCustomer({ id, business_id: business.id, ...parsed.data });
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', id ? 'Customer updated' : 'Customer added');
      router.back();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to save customer');
    } finally {
      setSaving(false);
    }
  };

  if (routeGuard.blocked) return routeGuard.fallback;

  if (isLocked || isSuspended || !canUsePaidModules) {
    return <PaidModuleGate moduleTitle="Customer Management" requiredPermission={['khata', 'pos']}>{null}</PaidModuleGate>;
  }

  return (
    <Screen title={id ? 'Edit Customer' : 'Add Customer'} showBack>
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Card>
          <Input label="Customer Name *" value={name} onChangeText={setName} error={errors.name} />
          <Input
            label="Phone Number"
            value={phone}
            onChangeText={setPhone}
            keyboardType="phone-pad"
            error={errors.phone}
          />
          <Input
            label="Email"
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            keyboardType="email-address"
            error={errors.email}
          />
          <Input label="Address" value={address} onChangeText={setAddress} multiline />
          <Input label="GSTIN (Optional)" value={gstin} onChangeText={setGstin} autoCapitalize="characters" />
          <Input label="Notes" value={notes} onChangeText={setNotes} multiline />
          <Button
            title={id ? 'Update Customer' : 'Save Customer'}
            onPress={handleSave}
            loading={saving}
            size="lg"
            fullWidth
          />
        </Card>
      </KeyboardAwareScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: Spacing.md, paddingBottom: 40 },
});
