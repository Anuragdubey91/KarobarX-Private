import { useQueryClient } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { Trash2 } from 'lucide-react-native';
import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { PaidModuleGate, useShopEntitlementGuard } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { ShopRouteGuard } from '@/components/ui/ShopRouteGuard';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  getStaffMemberById,
  parseStaffPermissions,
  saveStaffMember,
  softDeleteStaffMember,
} from '@/database/repositories/staffRepo';
import { staffMemberSchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { syncNow } from '@/services/syncEngine';
import { DEFAULT_ROLE_PERMISSIONS, useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { StaffPermissions } from '@/types/database';

const PERMISSION_LABELS: { key: keyof StaffPermissions; label: string }[] = [
  { key: 'pos', label: 'POS Billing' },
  { key: 'inventory', label: 'Inventory & Stock Edit' },
  { key: 'purchases', label: 'Purchases & Suppliers' },
  { key: 'khata', label: 'Udhaar / Khata Ledger' },
  { key: 'quotations', label: 'Quotations / Estimates' },
  { key: 'deliveries', label: 'Home Delivery Orders' },
  { key: 'discounts', label: 'Apply Discounts' },
  { key: 'edit_invoice', label: 'Edit Invoices' },
  { key: 'cancel_bill', label: 'Cancel Bills / Returns' },
  { key: 'reports', label: 'Profit & Financial Reports' },
  { key: 'settings', label: 'Business Settings' },
];

export default function StaffFormScreen() {
  const { colors } = useAppTheme();
  const { isLocked, isSuspended, canUsePaidModules } = useShopEntitlementGuard();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const showToast = useToastStore((s) => s.show);
  const isEdit = Boolean(id);

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [role, setRole] = useState<'manager' | 'cashier'>('cashier');
  const [pin, setPin] = useState('');
  const [permissions, setPermissions] = useState<StaffPermissions>({
    ...DEFAULT_ROLE_PERMISSIONS.cashier,
  });
  const [isActive, setIsActive] = useState(true);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!id) return;
    getStaffMemberById(id).then((staff) => {
      if (!staff) return;
      setName(staff.name);
      setPhone(staff.phone ?? '');
      setRole(staff.role);
      setPermissions(parseStaffPermissions(staff.permissions_json, staff.role));
      setIsActive(staff.is_active);
    });
  }, [id]);

  const handleRoleSwitch = (nextRole: 'manager' | 'cashier') => {
    setRole(nextRole);
    setPermissions({ ...DEFAULT_ROLE_PERMISSIONS[nextRole] });
  };

  const handleSave = async () => {
    if (!business) return;
    const pinForCheck = isEdit && !pin.trim() ? '0000' : pin;
    const parsed = staffMemberSchema.safeParse({
      name,
      phone: phone || undefined,
      role,
      pin: pinForCheck,
    });
    if (!parsed.success) {
      showToast('error', parsed.error.issues[0]?.message || 'Check staff details');
      return;
    }

    setSaving(true);
    try {
      await saveStaffMember({
        id,
        businessId: business.id,
        name: parsed.data.name,
        phone: parsed.data.phone ?? null,
        role,
        pin: pin.trim() ? pin.trim() : undefined,
        permissions,
        isActive,
      });
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', isEdit ? 'Staff profile updated' : 'Staff member added');
      router.back();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!business || !id) return;
    setSaving(true);
    try {
      await softDeleteStaffMember(business.id, id);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      setConfirmDelete(false);
      showToast('success', 'Staff member removed');
      router.back();
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Delete failed');
    } finally {
      setSaving(false);
    }
  };

  if (isLocked || isSuspended || !canUsePaidModules) {
    return (
      <ShopRouteGuard requiredPermission="owner_only" title="Staff & Access">
        <PaidModuleGate moduleTitle="Staff & Access">{null}</PaidModuleGate>
      </ShopRouteGuard>
    );
  }

  return (
    <ShopRouteGuard requiredPermission="owner_only" title="Staff & Access">
      <Screen
      title={isEdit ? 'Edit Staff Member' : 'Add Staff Member'}
      showBack
      rightAction={
        isEdit ? (
          <Pressable onPress={() => setConfirmDelete(true)} style={{ padding: 6 }}>
            <Trash2 size={18} color={colors.danger} />
          </Pressable>
        ) : null
      }
    >
      <KeyboardAwareScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Card style={{ marginBottom: 12 }}>
          <Input label="Staff Name *" placeholder="e.g. Rajesh Kumar" value={name} onChangeText={setName} />
          <Input label="Phone Number" placeholder="Optional" value={phone} onChangeText={setPhone} keyboardType="phone-pad" />

          <Text style={[styles.label, { color: colors.textSecondary }]}>Role Preset</Text>
          <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}>
            {(['cashier', 'manager'] as const).map((r) => {
              const active = role === r;
              return (
                <Pressable
                  key={r}
                  onPress={() => handleRoleSwitch(r)}
                  style={[
                    styles.chip,
                    {
                      flex: 1,
                      alignItems: 'center',
                      backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: '700',
                      color: active ? colors.primary : colors.textSecondary,
                      textTransform: 'capitalize',
                    }}
                  >
                    {r}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Input
            label={isEdit ? 'New 4–6 Digit PIN (leave blank to keep existing)' : 'Login PIN (4–6 digits) *'}
            placeholder="e.g. 1234"
            value={pin}
            onChangeText={setPin}
            keyboardType="number-pad"
            maxLength={6}
            secureTextEntry
          />
        </Card>

        <Card style={{ marginBottom: 14 }}>
          <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
            Module Permissions
          </Text>
          {PERMISSION_LABELS.map((item, idx) => (
            <View
              key={item.key}
              style={[
                styles.permRow,
                idx < PERMISSION_LABELS.length - 1
                  ? { borderBottomWidth: 1, borderBottomColor: colors.border }
                  : undefined,
              ]}
            >
              <Text style={{ fontSize: 13, fontWeight: '500', color: colors.textPrimary }}>{item.label}</Text>
              <Switch
                value={permissions[item.key]}
                onValueChange={(v) => setPermissions((prev) => ({ ...prev, [item.key]: v }))}
              />
            </View>
          ))}
        </Card>

        <Button
          title={isEdit ? 'Save Staff Changes' : 'Create Staff Profile'}
          onPress={handleSave}
          loading={saving}
          size="lg"
          fullWidth
        />
      </KeyboardAwareScrollView>

      <ConfirmDialog
        visible={confirmDelete}
        title="Remove Staff Member?"
        message="This disables their PIN access immediately while keeping historical bills and audit logs intact."
        confirmLabel="Remove"
        destructive
        loading={saving}
        onConfirm={handleDelete}
        onCancel={() => setConfirmDelete(false)}
      />
      </Screen>
    </ShopRouteGuard>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: Spacing.md, paddingBottom: 40 },
  label: { ...Typography.caption, marginBottom: 6 },
  chip: { paddingVertical: 9, borderRadius: Radii.md, borderWidth: 1 },
  permRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 9,
  },
});
