import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, ChevronDown, ChevronUp, UserCheck, UserPlus, X } from 'lucide-react-native';
import React, { useEffect, useRef, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  DuplicateCustomerPhoneError,
  findCustomerByPhone,
  normalizePhoneDigits,
  saveCustomer,
} from '@/database/repositories/customerRepo';
import { formatMoney } from '@/features/finance/money';
import { partySchema } from '@/features/validation/schemas';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useTranslation } from '@/localization/i18n';
import { refreshSyncCounters, syncNow } from '@/services/syncEngine';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import type { Customer } from '@/types/database';

interface QuickAddCustomerModalProps {
  visible: boolean;
  initialSearchText?: string;
  onClose: () => void;
  onCustomerSelected: (customer: Customer) => void;
}

function parseInitialSeed(initialSearchText?: string): { name: string; phone: string } {
  const seed = initialSearchText?.trim() ?? '';
  const digitsOnly = seed.replace(/[^0-9+\-\s]/g, '');
  const isLikelyPhone = Boolean(seed) && digitsOnly.length === seed.length && /[0-9]{3,}/.test(seed);
  return {
    name: isLikelyPhone ? '' : seed,
    phone: isLikelyPhone ? seed : '',
  };
}

export function QuickAddCustomerModal({
  visible,
  initialSearchText,
  onClose,
  onCustomerSelected,
}: QuickAddCustomerModalProps) {
  return (
    <KeyboardSafeModal
      visible={visible}
      variant="sheet"
      animationType="slide"
      onRequestClose={onClose}
    >
      {visible ? (
        <QuickAddCustomerForm
          initialSearchText={initialSearchText}
          onClose={onClose}
          onCustomerSelected={onCustomerSelected}
        />
      ) : null}
    </KeyboardSafeModal>
  );
}

function QuickAddCustomerForm({
  initialSearchText,
  onClose,
  onCustomerSelected,
}: Omit<QuickAddCustomerModalProps, 'visible'>) {
  const { colors } = useAppTheme();
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const syncState = useAuthStore((s) => s.syncState);
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const initialSeed = parseInitialSeed(initialSearchText);
  const [name, setName] = useState(initialSeed.name);
  const [phone, setPhone] = useState(initialSeed.phone);
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  const [notes, setNotes] = useState('');
  const [showOptional, setShowOptional] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [duplicateCustomer, setDuplicateCustomer] = useState<Customer | null>(null);
  const [saving, setSaving] = useState(false);
  const savingLockRef = useRef(false);

  // Proactive duplicate phone check while typing (>= 8 digits)
  useEffect(() => {
    if (!business?.id) return;
    if (normalizePhoneDigits(phone).length < 8) return;

    let cancelled = false;
    const timer = setTimeout(() => {
      findCustomerByPhone(business.id, phone)
        .then((match) => {
          if (!cancelled) {
            setDuplicateCustomer(match);
          }
        })
        .catch(() => {
          if (!cancelled) setDuplicateCustomer(null);
        });
    }, 200);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [business?.id, phone]);

  const handleClose = () => {
    if (savingLockRef.current) return;
    onClose();
  };

  const handleSelectExisting = (existing: Customer) => {
    if (savingLockRef.current) return;
    showToast('info', `Selected existing customer: ${existing.name}`);
    onCustomerSelected(existing);
  };

  const handleSave = async () => {
    if (savingLockRef.current || !business) return;

    const parsed = partySchema.safeParse({
      name,
      phone,
      email,
      address,
      notes,
    });

    if (!parsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? '');
        if (key && !nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      if (nextErrors.email || nextErrors.address || nextErrors.notes) {
        setShowOptional(true);
      }
      setErrors(nextErrors);
      setSubmitError(null);
      return;
    }

    setErrors({});
    setSubmitError(null);
    savingLockRef.current = true;
    setSaving(true);

    try {
      const created = await saveCustomer({
        business_id: business.id,
        name: parsed.data.name,
        phone: parsed.data.phone,
        email: parsed.data.email,
        address: parsed.data.address,
        notes: parsed.data.notes,
      });

      await queryClient.invalidateQueries({ queryKey: ['customers'] });
      await refreshSyncCounters(business.id);
      syncNow(business.id).catch(() => undefined);

      showToast(
        'success',
        syncState === 'offline'
          ? `${created.name} saved offline (pending sync)`
          : `${created.name} added & selected`,
      );
      onCustomerSelected(created);
    } catch (err) {
      if (err instanceof DuplicateCustomerPhoneError) {
        setDuplicateCustomer(err.existingCustomer);
        setSubmitError(err.message);
      } else {
        const message = err instanceof Error ? err.message : 'Failed to save customer locally.';
        setSubmitError(message);
        showToast('error', message);
      }
    } finally {
      savingLockRef.current = false;
      setSaving(false);
    }
  };

  return (
    <View
      style={[
        styles.sheet,
        { backgroundColor: colors.surface, borderColor: colors.border },
      ]}
    >
      <View style={[styles.headerRow, { borderBottomColor: colors.border }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
          <View style={[styles.headerIcon, { backgroundColor: colors.primarySoft }]}>
            <UserPlus size={18} color={colors.primary} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>
              {t('quickAddCustomerTitle')}
            </Text>
            <Text style={{ fontSize: 12, color: colors.textMuted }}>
              {t('quickAddCustomerHint')}
            </Text>
          </View>
        </View>
        <Pressable onPress={handleClose} hitSlop={10} disabled={saving}>
          <X size={20} color={colors.textMuted} />
        </Pressable>
      </View>

      <KeyboardAwareScrollView
        style={{ maxHeight: 420 }}
        contentContainerStyle={styles.body}
      >
        {submitError && !duplicateCustomer ? (
          <View
            style={[
              styles.alertBox,
              { backgroundColor: colors.dangerSoft, borderColor: colors.danger },
            ]}
          >
            <AlertCircle size={16} color={colors.danger} />
            <Text style={{ fontSize: 12, color: colors.danger, flex: 1 }}>{submitError}</Text>
          </View>
        ) : null}

        <Input
          label={t('customerNameLabel')}
          value={name}
          onChangeText={(text) => {
            setName(text);
            if (errors.name) setErrors((prev) => ({ ...prev, name: '' }));
          }}
          placeholder="e.g. Suresh Kirana"
          error={errors.name}
          autoFocus
          returnKeyType="next"
          editable={!saving}
        />

        <Input
          label={t('mobileNumberLabel')}
          value={phone}
          onChangeText={(text) => {
            setPhone(text);
            setSubmitError(null);
            if (normalizePhoneDigits(text).length < 8) {
              setDuplicateCustomer(null);
            }
            if (errors.phone) setErrors((prev) => ({ ...prev, phone: '' }));
          }}
          placeholder="10-digit mobile number"
          keyboardType="phone-pad"
          error={errors.phone}
          editable={!saving}
        />

        {duplicateCustomer ? (
          <View
            style={[
              styles.dupBox,
              { backgroundColor: colors.warningSoft, borderColor: colors.warning },
            ]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 }}>
              <UserCheck size={15} color={colors.warning} />
              <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textPrimary, flex: 1 }}>
                {t('duplicateCustomerWarning')}
              </Text>
            </View>
            <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
              {duplicateCustomer.name} • {duplicateCustomer.phone || '-'}
            </Text>
            <Text style={{ fontSize: 12, color: colors.textSecondary, marginBottom: 8 }}>
              Balance: {formatMoney(duplicateCustomer.current_balance, currency)}
            </Text>
            <Button
              title={t('selectExistingCustomer')}
              variant="secondary"
              size="sm"
              onPress={() => handleSelectExisting(duplicateCustomer)}
              fullWidth
            />
          </View>
        ) : null}

        <Pressable
          onPress={() => setShowOptional((prev) => !prev)}
          style={[
            styles.optionalToggle,
            { borderColor: colors.border, backgroundColor: colors.surfaceMuted },
          ]}
        >
          <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textSecondary }}>
            {t('moreDetailsOptional')}
          </Text>
          {showOptional ? (
            <ChevronUp size={16} color={colors.textMuted} />
          ) : (
            <ChevronDown size={16} color={colors.textMuted} />
          )}
        </Pressable>

        {showOptional ? (
          <View style={{ marginTop: 10 }}>
            <Input
              label={t('addressOptionalLabel')}
              value={address}
              onChangeText={setAddress}
              placeholder="Shop / Street / Area"
              multiline
              editable={!saving}
            />
            <Input
              label={t('emailOptionalLabel')}
              value={email}
              onChangeText={(text) => {
                setEmail(text);
                if (errors.email) setErrors((prev) => ({ ...prev, email: '' }));
              }}
              placeholder="customer@example.com"
              autoCapitalize="none"
              keyboardType="email-address"
              error={errors.email}
              editable={!saving}
            />
            <Input
              label={t('notesOptionalLabel')}
              value={notes}
              onChangeText={setNotes}
              placeholder="Preferred credit terms or landmark"
              multiline
              editable={!saving}
            />
          </View>
        ) : null}
      </KeyboardAwareScrollView>

      <View style={[styles.footerRow, { borderTopColor: colors.border }]}>
        <Button
          title={t('cancel')}
          variant="outline"
          onPress={handleClose}
          disabled={saving}
          style={{ flex: 1 }}
        />
        <Button
          title={t('saveCustomerBtn')}
          onPress={handleSave}
          loading={saving}
          disabled={saving || Boolean(duplicateCustomer)}
          style={{ flex: 1.4 }}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: Radii.xl,
    borderTopRightRadius: Radii.xl,
    borderWidth: 1,
    borderBottomWidth: 0,
    maxHeight: '90%',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm + 4,
    borderBottomWidth: 1,
  },
  headerIcon: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    padding: Spacing.md,
  },
  alertBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
    marginBottom: 12,
  },
  dupBox: {
    padding: 12,
    borderRadius: Radii.md,
    borderWidth: 1,
    marginBottom: 12,
  },
  optionalToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
    padding: Spacing.md,
    borderTopWidth: 1,
  },
});
