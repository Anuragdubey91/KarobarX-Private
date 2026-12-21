import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import {
  Check,
  CheckCircle2,
  Clock,
  Minus,
  PackagePlus,
  PauseCircle,
  Plus,
  ReceiptText,
  ShieldCheck,
  ShoppingCart,
  Split,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react-native';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { UpiQrCard } from '@/components/payments/UpiQrCard';
import { QuickAddCustomerModal } from '@/components/pos/QuickAddCustomerModal';
import { QuickAddProductModal } from '@/components/pos/QuickAddProductModal';
import { Button } from '@/components/ui/Button';
import { Badge, Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { KeyboardAwareScrollView } from '@/components/ui/KeyboardAwareScrollView';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { NumericDraftInput } from '@/components/ui/NumericDraftInput';
import { PaidModuleGate, useShopEntitlementGuard } from '@/components/ui/PaidModuleGate';
import { Screen } from '@/components/ui/Screen';
import { SearchBar } from '@/components/ui/SearchBar';
import { StaffAccessDeniedScreen } from '@/components/ui/ShopRouteGuard';
import { VoiceModal } from '@/components/ui/VoiceModal';
import { Radii, Spacing, Typography } from '@/constants/theme';
import { listCustomers } from '@/database/repositories/customerRepo';
import { deleteHeldBill, holdBill, listHeldBills } from '@/database/repositories/heldBillsRepo';
import { listProducts } from '@/database/repositories/productRepo';
import { createSale, editSale } from '@/database/repositories/salesRepo';
import { formatMoney, roundMoney } from '@/features/finance/money';
import {
  buildCheckoutSnapshotSignature,
  buildPaymentVerificationSignature,
  CASH_DENOMINATIONS,
  type CashDenominationCounts,
  type CashDenominationValue,
  calculateCashChange,
  calculateDenominationTotal,
  calculatePosTotals,
  calculateSplitPayments,
  type PaymentAllocation,
} from '@/features/pos/calculator';
import { generateId } from '@/utils/id';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useDebounce } from '@/hooks/useDebounce';
import { useTranslation } from '@/localization/i18n';
import { syncNow } from '@/services/syncEngine';
import { generateUpiTransactionRef, isValidUpiVpa } from '@/services/upiService';
import { useAuthStore } from '@/stores/authStore';
import { usePosStore } from '@/stores/posStore';
import { useToastStore } from '@/stores/toastStore';
import { formatDateTime } from '@/utils/date';
import { roundQuantity } from '@/utils/quantity';
import type { PaymentMethod, Product, UpiVerificationSource } from '@/types/database';

type CheckoutPayMode = PaymentMethod | 'split';

const PAYMENT_MODES: { key: CheckoutPayMode; label: string }[] = [
  { key: 'cash', label: 'Cash' },
  { key: 'upi', label: 'UPI' },
  { key: 'card', label: 'Card' },
  { key: 'bank', label: 'Bank' },
  { key: 'credit', label: 'Udhaar' },
  { key: 'split', label: 'Split' },
];

const QUICK_CASH_NOTES = CASH_DENOMINATIONS;

export default function PosScreen() {
  const { colors } = useAppTheme();
  const { t } = useTranslation();
  const { isLocked, isSuspended, canUsePaidModules } = useShopEntitlementGuard();
  const queryClient = useQueryClient();
  const business = useAuthStore((s) => s.business);
  const businessSettings = useAuthStore((s) => s.businessSettings);
  const activeStaff = useAuthStore((s) => s.activeStaff);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canUsePos = hasPermission('pos');
  const canAddInventory = hasPermission('inventory');
  const showToast = useToastStore((s) => s.show);
  const currency = business?.currency ?? 'INR';

  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounce(search, 160);
  const [selectedCategory, setSelectedCategory] = useState('All');
  const [invalidCartQtyIds, setInvalidCartQtyIds] = useState<Record<string, boolean>>({});
  const [cartModalVisible, setCartModalVisible] = useState(false);
  const [customerModalVisible, setCustomerModalVisible] = useState(false);
  const [quickAddVisible, setQuickAddVisible] = useState(false);
  const [quickAddProductVisible, setQuickAddProductVisible] = useState(false);
  const [reopenPickerOnCancel, setReopenPickerOnCancel] = useState(false);
  const [heldModalVisible, setHeldModalVisible] = useState(false);
  const [holdLabelModal, setHoldLabelModal] = useState(false);
  const [holdLabel, setHoldLabel] = useState('');
  const [customerSearch, setCustomerSearch] = useState('');
  const debouncedCustomerSearch = useDebounce(customerSearch, 150);
  const [submitting, setSubmitting] = useState(false);

  // Payment Mode, Split Payment, Digital Verification & Cash Change Calculator state
  const [payMode, setPayMode] = useState<CheckoutPayMode>(
    businessSettings?.preferred_payment_method ?? 'cash',
  );
  const [splitCash, setSplitCash] = useState('');
  const [splitUpi, setSplitUpi] = useState('');
  const [splitCard, setSplitCard] = useState('');
  const [splitBank, setSplitBank] = useState('');
  const [cashReceivedText, setCashReceivedText] = useState('');
  const [denomCounts, setDenomCounts] = useState<CashDenominationCounts>({});
  const [upiRef, setUpiRef] = useState('');
  const [upiTrRef, setUpiTrRef] = useState(() =>
    generateUpiTransactionRef(businessSettings?.invoice_prefix),
  );
  const [upiConfirmed, setUpiConfirmed] = useState(false);
  const [upiVerifiedBy, setUpiVerifiedBy] = useState<UpiVerificationSource | null>(null);
  const [cardRef, setCardRef] = useState('');
  const [cardConfirmed, setCardConfirmed] = useState(false);
  const [bankRef, setBankRef] = useState('');
  const [editReason, setEditReason] = useState('Customer requested modification');
  const [voiceOpen, setVoiceOpen] = useState(false);
  const checkoutLockRef = useRef(false);
  const lastPaymentSigRef = useRef('');
  const lastSnapshotSigRef = useRef('');
  const checkoutIdempotencyKeyRef = useRef(`pos-sale:${generateId()}`);

  const items = usePosStore((s) => s.items);
  const selectedCustomer = usePosStore((s) => s.selectedCustomer);
  const gstEnabled = usePosStore((s) => s.gstEnabled);
  const billDiscountType = usePosStore((s) => s.billDiscountType);
  const billDiscountValue = usePosStore((s) => s.billDiscountValue);
  const paidAmountText = usePosStore((s) => s.paidAmountText);
  const paidManuallyEdited = usePosStore((s) => s.paidManuallyEdited);
  const activeHeldBillId = usePosStore((s) => s.activeHeldBillId);
  const editingSaleId = usePosStore((s) => s.editingSaleId);
  const editingInvoiceNumber = usePosStore((s) => s.editingInvoiceNumber);

  const addProduct = usePosStore((s) => s.addProduct);
  const updateQuantity = usePosStore((s) => s.updateQuantity);
  const setLineQuantity = usePosStore((s) => s.setLineQuantity);
  const setItemPrice = usePosStore((s) => s.setItemPrice);
  const setItemDiscount = usePosStore((s) => s.setItemDiscount);
  const removeItem = usePosStore((s) => s.removeItem);
  const setSelectedCustomer = usePosStore((s) => s.setSelectedCustomer);
  const setGstEnabled = usePosStore((s) => s.setGstEnabled);
  const setBillDiscount = usePosStore((s) => s.setBillDiscount);
  const setPaymentMethod = usePosStore((s) => s.setPaymentMethod);
  const setPaidAmountText = usePosStore((s) => s.setPaidAmountText);
  const loadFromHeldBill = usePosStore((s) => s.loadFromHeldBill);
  const resetCart = usePosStore((s) => s.resetCart);

  const { data: products = [] } = useQuery({
    queryKey: ['products', business?.id, debouncedSearch, selectedCategory],
    queryFn: () =>
      listProducts(business!.id, {
        search: debouncedSearch,
        category: selectedCategory,
      }),
    enabled: Boolean(business?.id),
  });

  const { data: allProducts = [] } = useQuery({
    queryKey: ['products', business?.id, '', 'All'],
    queryFn: () => listProducts(business!.id),
    enabled: Boolean(business?.id) && cartModalVisible,
  });

  const stockByProductId = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of allProducts.length > 0 ? allProducts : products) {
      map.set(p.id, p.current_stock);
    }
    return map;
  }, [allProducts, products]);

  const { data: heldBills = [] } = useQuery({
    queryKey: ['held-bills', business?.id],
    queryFn: () => listHeldBills(business!.id),
    enabled: Boolean(business?.id),
  });

  const { data: customers = [] } = useQuery({
    queryKey: ['customers', business?.id, debouncedCustomerSearch],
    queryFn: () => listCustomers(business!.id, debouncedCustomerSearch),
    enabled: Boolean(business?.id) && customerModalVisible,
  });

  const openQuickAddFromPicker = () => {
    setReopenPickerOnCancel(true);
    setCustomerModalVisible(false);
    setQuickAddVisible(true);
  };

  const openQuickAddDirectly = () => {
    if (editingSaleId) return;
    setReopenPickerOnCancel(false);
    setQuickAddVisible(true);
  };

  const categories = useMemo(() => {
    const set = new Set<string>(['All']);
    products.forEach((p) => set.add(p.category_name));
    return Array.from(set);
  }, [products]);

  const rawTotals = useMemo(
    () =>
      calculatePosTotals({
        items,
        gstEnabled,
        billDiscountType,
        billDiscountValue,
        paidAmount: 0,
      }),
    [items, gstEnabled, billDiscountType, billDiscountValue],
  );

  // Build split allocations when in split mode
  const splitAllocations = useMemo<PaymentAllocation[]>(() => {
    if (payMode !== 'split') return [];
    const list: PaymentAllocation[] = [];
    const c = roundMoney(Number(splitCash) || 0);
    const u = roundMoney(Number(splitUpi) || 0);
    const cd = roundMoney(Number(splitCard) || 0);
    const b = roundMoney(Number(splitBank) || 0);
    if (c > 0) list.push({ method: 'cash', amount: c, verificationStatus: 'verified' });
    if (u > 0) {
      list.push({
        method: 'upi',
        amount: u,
        referenceNo: upiRef.trim() || null,
        verificationStatus: upiConfirmed ? 'verified' : 'pending',
        upiVpa: business?.upi_id ?? null,
        upiTrRef,
        verifiedBy: upiConfirmed ? upiVerifiedBy ?? 'manual_cashier' : null,
        verificationMethod: upiConfirmed
          ? upiVerifiedBy === 'merchant_gateway'
            ? 'GATEWAY'
            : 'MANUAL'
          : null,
        verifiedByStaffId: upiConfirmed ? activeStaff?.id ?? business?.owner_id ?? null : null,
      });
    }
    if (cd > 0) {
      list.push({
        method: 'card',
        amount: cd,
        referenceNo: cardRef.trim(),
        verificationStatus: cardConfirmed ? 'verified' : 'pending',
      });
    }
    if (b > 0) {
      list.push({
        method: 'bank',
        amount: b,
        referenceNo: bankRef.trim() || null,
        verificationStatus: 'verified',
      });
    }
    return list;
  }, [
    payMode,
    splitCash,
    splitUpi,
    splitCard,
    splitBank,
    upiRef,
    upiTrRef,
    upiConfirmed,
    upiVerifiedBy,
    activeStaff?.id,
    business?.owner_id,
    cardRef,
    cardConfirmed,
    bankRef,
    business?.upi_id,
  ]);

  const splitResult = useMemo(() => {
    if (payMode !== 'split') return null;
    try {
      return {
        ok: true as const,
        data: calculateSplitPayments(rawTotals.totalAmount, splitAllocations),
      };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : 'Invalid split amounts',
      };
    }
  }, [payMode, rawTotals.totalAmount, splitAllocations]);

  const effectivePaidAmount = useMemo(() => {
    if (payMode === 'credit') return 0;
    if (payMode === 'split') {
      return splitResult?.ok ? splitResult.data.paidAmount : 0;
    }
    if (!paidManuallyEdited) return rawTotals.totalAmount;
    const parsed = Number(paidAmountText);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }, [payMode, splitResult, paidManuallyEdited, paidAmountText, rawTotals.totalAmount]);

  const totals = useMemo(
    () =>
      calculatePosTotals({
        items,
        gstEnabled,
        billDiscountType,
        billDiscountValue,
        paidAmount: effectivePaidAmount,
      }),
    [items, gstEnabled, billDiscountType, billDiscountValue, effectivePaidAmount],
  );

  // Reset stale UPI/Card confirmation and regenerate transaction ref whenever cart/payment amounts change
  const paymentVerificationSig = useMemo(
    () =>
      buildPaymentVerificationSignature({
        payMode,
        totalAmount: totals.totalAmount,
        paidAmount: totals.paidAmount,
        splitCash,
        splitUpi,
        splitCard,
        splitBank,
        upiVpa: business?.upi_id ?? '',
      }),
    [payMode, totals.totalAmount, totals.paidAmount, splitCash, splitUpi, splitCard, splitBank, business?.upi_id],
  );

  useEffect(() => {
    if (lastPaymentSigRef.current && lastPaymentSigRef.current !== paymentVerificationSig) {
      setUpiConfirmed(false);
      setUpiVerifiedBy(null);
      setCardConfirmed(false);
      setUpiTrRef(generateUpiTransactionRef(businessSettings?.invoice_prefix));
    }
    lastPaymentSigRef.current = paymentVerificationSig;
  }, [paymentVerificationSig, businessSettings?.invoice_prefix]);

  const checkoutSnapshotSig = useMemo(
    () =>
      buildCheckoutSnapshotSignature({
        businessId: business?.id ?? '',
        customerId: selectedCustomer?.id ?? null,
        items,
        gstEnabled,
        billDiscountType,
        billDiscountValue,
        payMode,
        paidAmount: totals.paidAmount,
        splitCash,
        splitUpi,
        splitCard,
        splitBank,
      }),
    [
      business?.id,
      selectedCustomer?.id,
      items,
      gstEnabled,
      billDiscountType,
      billDiscountValue,
      payMode,
      totals.paidAmount,
      splitCash,
      splitUpi,
      splitCard,
      splitBank,
    ],
  );

  useEffect(() => {
    if (lastSnapshotSigRef.current !== checkoutSnapshotSig) {
      lastSnapshotSigRef.current = checkoutSnapshotSig;
      checkoutIdempotencyKeyRef.current = `pos-sale:${generateId()}`;
    }
  }, [checkoutSnapshotSig]);

  // Cash payable component for the Cash Change Calculator
  const cashPayable = useMemo(() => {
    if (payMode === 'cash') return totals.paidAmount;
    if (payMode === 'split') return Math.max(0, roundMoney(Number(splitCash) || 0));
    return 0;
  }, [payMode, totals.paidAmount, splitCash]);

  const cashChange = useMemo(() => {
    const received = Number(cashReceivedText);
    return calculateCashChange(
      cashPayable,
      cashReceivedText.trim() === '' ? cashPayable : Number.isFinite(received) ? received : 0,
    );
  }, [cashPayable, cashReceivedText]);

  const needsUpiVerification =
    (payMode === 'upi' && totals.paidAmount > 0) ||
    (payMode === 'split' && (Number(splitUpi) || 0) > 0);
  const upiQrAmount =
    payMode === 'split' ? roundMoney(Number(splitUpi) || 0) : totals.paidAmount;
  const needsCardVerification =
    (payMode === 'card' && totals.paidAmount > 0) ||
    (payMode === 'split' && (Number(splitCard) || 0) > 0);

  const totalQtyInCart = useMemo(
    () => roundQuantity(items.reduce((acc, i) => acc + i.quantity, 0)),
    [items],
  );

  const resetCheckoutExtras = () => {
    setPayMode(businessSettings?.preferred_payment_method ?? 'cash');
    setSplitCash('');
    setSplitUpi('');
    setSplitCard('');
    setSplitBank('');
    setCashReceivedText('');
    setDenomCounts({});
    setUpiRef('');
    setUpiTrRef(generateUpiTransactionRef(businessSettings?.invoice_prefix));
    setUpiConfirmed(false);
    setUpiVerifiedBy(null);
    setCardRef('');
    setCardConfirmed(false);
    setBankRef('');
    checkoutIdempotencyKeyRef.current = `pos-sale:${generateId()}`;
  };

  const handleTapProduct = (product: Product) => {
    const allowNeg = businessSettings?.allow_negative_stock ?? false;
    const currentInCart = items
      .filter((i) => i.productId === product.id)
      .reduce((sum, i) => sum + i.quantity, 0);
    const nextQty = roundQuantity(currentInCart + 1);
    if (!allowNeg && nextQty > product.current_stock) {
      showToast('warning', `Only ${product.current_stock} ${product.unit} in stock`);
      return;
    }
    setInvalidCartQtyIds((prev) => ({ ...prev, [product.id]: false }));
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    addProduct(product);
  };

  const validateCartQuantities = (): boolean => {
    const invalidLine = items.find((i) => i.quantity <= 0 || invalidCartQtyIds[i.productId]);
    if (invalidLine) {
      showToast('error', `Enter a valid quantity (> 0) for ${invalidLine.productName}`);
      return false;
    }
    return true;
  };

  const openCheckoutModal = () => {
    if (!validateCartQuantities()) return;
    setCartModalVisible(true);
  };

  const handleHoldCurrentBill = async () => {
    if (!business) return;
    if (items.length === 0) {
      showToast('warning', 'Cart is empty');
      return;
    }
    const invalidLine = items.find((i) => i.quantity <= 0 || invalidCartQtyIds[i.productId]);
    if (invalidLine) {
      showToast('error', `Enter a valid quantity (> 0) for ${invalidLine.productName}`);
      return;
    }
    try {
      await holdBill({
        id: activeHeldBillId ?? undefined,
        businessId: business.id,
        label: holdLabel.trim() || selectedCustomer?.name || `Bill (${items.length} items)`,
        customerId: selectedCustomer?.id ?? null,
        customerName: selectedCustomer?.name ?? null,
        items,
        gstEnabled,
        billDiscountType,
        billDiscountValue,
      });
      setHoldLabelModal(false);
      setHoldLabel('');
      resetCart(businessSettings?.gst_enabled ?? true);
      resetCheckoutExtras();
      queryClient.invalidateQueries({ queryKey: ['held-bills'] });
      showToast('success', 'Bill placed on hold');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to hold bill');
    }
  };

  const handleCheckout = async () => {
    if (!business) return;
    if (submitting || checkoutLockRef.current) return;
    if (items.length === 0) {
      showToast('warning', 'Add items to cart first');
      return;
    }
    const invalidQtyLine = items.find((i) => i.quantity <= 0 || invalidCartQtyIds[i.productId]);
    if (invalidQtyLine) {
      showToast('error', `Enter a valid quantity (> 0) for ${invalidQtyLine.productName}`);
      return;
    }

    if (editingSaleId) {
      if (!hasPermission('edit_invoice')) {
        showToast('error', 'Staff permission required to edit invoices');
        return;
      }
      setSubmitting(true);
      try {
        const updated = await editSale({
          businessId: business.id,
          saleId: editingSaleId,
          items,
          gstEnabled,
          billDiscountType,
          billDiscountValue,
          editReason: editReason.trim() || 'Invoice updated in POS',
          staffId: activeStaff?.id ?? null,
          staffName: activeStaff?.name ?? business.owner_name,
        });
        resetCart(businessSettings?.gst_enabled ?? true);
        resetCheckoutExtras();
        setCartModalVisible(false);
        queryClient.invalidateQueries();
        syncNow(business.id).catch(() => undefined);
        showToast('success', `Invoice ${updated.sale.invoice_number} updated!`);
        router.push(`/sales/${updated.sale.id}`);
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : 'Failed to edit invoice');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (payMode === 'split' && splitResult && !splitResult.ok) {
      showToast('error', splitResult.error);
      return;
    }

    if (totals.dueAmount > 0 && !selectedCustomer) {
      showToast('warning', 'Please select a customer for Udhaar / partial payment');
      setCustomerModalVisible(true);
      return;
    }

    if (needsUpiVerification && !isValidUpiVpa(business.upi_id)) {
      showToast('error', `Configure a valid merchant UPI ID for ${business.name} in Payment Settings first.`);
      return;
    }

    if (needsUpiVerification && upiConfirmed && upiRef.trim().length > 0 && upiRef.trim().length < 4) {
      showToast('error', 'Entered UPI UTR / Reference ID must be at least 4 characters (or leave blank).');
      return;
    }

    if (needsCardVerification && (!cardConfirmed || cardRef.trim().length < 4)) {
      showToast('error', 'Confirm Card payment with the last 4 digits / Auth code.');
      return;
    }

    if (cashPayable > 0 && cashReceivedText.trim() !== '' && cashChange.shortAmount > 0) {
      showToast('error', `Cash received is short by ${formatMoney(cashChange.shortAmount, currency)}`);
      return;
    }

    checkoutLockRef.current = true;
    setSubmitting(true);
    try {
      const details = await createSale({
        businessId: business.id,
        idempotencyKey: checkoutIdempotencyKeyRef.current,
        customerId: selectedCustomer?.id ?? null,
        customerName: selectedCustomer?.name ?? null,
        items,
        gstEnabled,
        billDiscountType,
        billDiscountValue,
        paidAmount: totals.paidAmount,
        paymentMethod: payMode === 'split' ? 'cash' : payMode,
        payments: payMode === 'split' ? splitAllocations : undefined,
        cashReceived: cashPayable > 0 ? cashChange.cashReceived : null,
        changeReturned: cashPayable > 0 ? cashChange.changeToReturn : null,
        referenceNo:
          payMode === 'upi'
            ? upiRef.trim() || null
            : payMode === 'card'
              ? cardRef.trim()
              : payMode === 'bank'
                ? bankRef.trim() || null
                : null,
        upiVpa: payMode === 'upi' ? business.upi_id ?? null : null,
        upiTrRef: payMode === 'upi' ? upiTrRef : null,
        verifiedBy: payMode === 'upi' && upiConfirmed ? upiVerifiedBy ?? 'manual_cashier' : null,
        verificationMethod:
          payMode === 'upi' && upiConfirmed
            ? upiVerifiedBy === 'merchant_gateway'
              ? 'GATEWAY'
              : 'MANUAL'
            : null,
        verifiedByStaffId:
          payMode === 'upi' && upiConfirmed ? activeStaff?.id ?? business.owner_id : null,
        paymentVerificationStatus:
          payMode === 'upi'
            ? upiConfirmed
              ? 'verified'
              : 'pending'
            : payMode === 'card'
              ? cardConfirmed
                ? 'verified'
                : 'pending'
              : 'verified',
        staffId: activeStaff?.id ?? null,
        staffName: activeStaff?.name ?? business.owner_name,
      });

      if (activeHeldBillId) {
        await deleteHeldBill(business.id, activeHeldBillId).catch(() => undefined);
      }

      resetCart(businessSettings?.gst_enabled ?? true);
      resetCheckoutExtras();
      setCartModalVisible(false);
      queryClient.invalidateQueries();
      syncNow(business.id).catch(() => undefined);
      showToast('success', `Bill ${details.sale.invoice_number} saved!`);
      router.push({ pathname: '/sales/receipt', params: { id: details.sale.id } });
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Failed to create bill');
    } finally {
      checkoutLockRef.current = false;
      setSubmitting(false);
    }
  };

  if (isLocked || isSuspended || !canUsePaidModules) {
    return <PaidModuleGate moduleTitle="POS Billing">{null}</PaidModuleGate>;
  }

  if (!canUsePos) {
    return <StaffAccessDeniedScreen requiredPermission="pos" title={t('posTitle')} />;
  }

  return (
    <Screen
      title={t('posTitle')}
      rightAction={
        <View style={{ flexDirection: 'row', gap: 6 }}>
          {heldBills.length > 0 ? (
            <Pressable
              onPress={() => setHeldModalVisible(true)}
              style={[styles.historyBtn, { borderColor: colors.warning, backgroundColor: colors.warningSoft }]}
            >
              <Clock size={14} color={colors.warning} />
              <Text style={{ fontSize: 12, fontWeight: '700', color: colors.warning }}>
                Held ({heldBills.length})
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={() => router.push('/sales')}
            style={[styles.historyBtn, { borderColor: colors.border, backgroundColor: colors.surface }]}
          >
            <ReceiptText size={15} color={colors.primary} />
            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>History</Text>
          </Pressable>
        </View>
      }
    >
      {editingInvoiceNumber ? (
        <View style={[styles.editBanner, { backgroundColor: colors.warningSoft, borderBottomColor: colors.warning }]}>
          <Text style={{ fontSize: 12, fontWeight: '700', color: colors.warning }}>
            Editing Invoice {editingInvoiceNumber}
          </Text>
          <Pressable
            onPress={() => {
              resetCart(businessSettings?.gst_enabled ?? true);
              resetCheckoutExtras();
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: '700', color: colors.danger }}>Cancel Edit</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={styles.searchSection}>
        <SearchBar
          value={search}
          onChangeText={setSearch}
          placeholder={t('searchProducts')}
          onVoicePress={() => setVoiceOpen(true)}
          onScanPress={() => router.push({ pathname: '/products/scanner', params: { mode: 'pos' } })}
        />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 10 }}>
          <View style={styles.catRow}>
            {categories.map((cat) => {
              const active = selectedCategory === cat;
              return (
                <Pressable
                  key={cat}
                  onPress={() => setSelectedCategory(cat)}
                  style={[
                    styles.catChip,
                    {
                      backgroundColor: active ? colors.primary : colors.surface,
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '600',
                      color: active ? '#FFFFFF' : colors.textSecondary,
                    }}
                  >
                    {cat}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>

        <View
          style={[
            styles.posCustomerBar,
            { backgroundColor: colors.surface, borderColor: colors.border },
          ]}
        >
          <Pressable
            onPress={() => {
              if (!editingSaleId) setCustomerModalVisible(true);
            }}
            disabled={Boolean(editingSaleId)}
            style={styles.posCustomerInfo}
          >
            <UserPlus size={15} color={colors.primary} />
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }} numberOfLines={1}>
                {selectedCustomer
                  ? `${selectedCustomer.name}${selectedCustomer.phone ? ` • ${selectedCustomer.phone}` : ''}`
                  : t('selectCustomer')}
              </Text>
            </View>
          </Pressable>
          {!editingSaleId ? (
            <Pressable
              onPress={openQuickAddDirectly}
              style={[styles.quickAddChip, { backgroundColor: colors.primarySoft }]}
            >
              <Plus size={13} color={colors.primary} />
              <Text style={{ fontSize: 11, fontWeight: '700', color: colors.primary }}>
                {t('add')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      <FlatList
        data={products}
        keyExtractor={(item) => item.id}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ padding: Spacing.md, paddingBottom: 110, gap: 8 }}
        ListEmptyComponent={
          <EmptyState
            icon={<ShoppingCart size={26} color={colors.textMuted} />}
            title={
              search.trim().length > 0
                ? `No product matching "${search.trim()}"`
                : 'No products to bill'
            }
            description={
              search.trim().length > 0
                ? canAddInventory
                  ? 'Quickly create this product here and add it directly to your current bill.'
                  : 'Ask your Manager or Owner to add new inventory items.'
                : canAddInventory
                  ? 'Add your first product right here and start billing immediately.'
                  : 'Ask your Manager or Owner to add inventory items.'
            }
            actionLabel={canAddInventory ? t('addNewProduct') : undefined}
            onAction={canAddInventory ? () => setQuickAddProductVisible(true) : undefined}
          />
        }
        ListFooterComponent={
          canAddInventory && products.length > 0 && debouncedSearch.trim().length > 0 ? (
            <Button
              title={`${t('addNewProduct')} "${debouncedSearch.trim()}"`}
              variant="outline"
              size="sm"
              icon={<PackagePlus size={15} color={colors.primary} />}
              onPress={() => setQuickAddProductVisible(true)}
              style={{ marginTop: 6 }}
              fullWidth
            />
          ) : undefined
        }
        renderItem={({ item }) => {
          const inCart = items.find((c) => c.productId === item.id);
          const outOfStock = item.current_stock <= 0 && !(businessSettings?.allow_negative_stock ?? false);
          return (
            <Card
              onPress={() => handleTapProduct(item)}
              style={{
                padding: 12,
                borderColor: inCart ? colors.primary : colors.border,
                opacity: outOfStock ? 0.55 : 1,
              }}
            >
              <View style={styles.productRow}>
                <View style={{ flex: 1 }}>
                  <Text numberOfLines={1} style={[styles.prodName, { color: colors.textPrimary }]}>
                    {item.name}
                  </Text>
                  <Text style={[styles.prodMeta, { color: colors.textMuted }]}>
                    Stock: {item.current_stock} {item.unit}
                    {item.gst_rate > 0 ? ` • GST ${item.gst_rate}%` : ''}
                  </Text>
                </View>

                <View style={{ alignItems: 'flex-end', gap: 6 }}>
                  <Text style={[styles.prodPrice, { color: colors.textPrimary }]}>
                    {formatMoney(item.selling_price, currency)}
                  </Text>
                  {inCart ? (
                    <View
                      style={[styles.qtyStepper, { backgroundColor: colors.primarySoft }]}
                      onStartShouldSetResponder={() => true}
                    >
                      <Pressable
                        onPress={() => {
                          setInvalidCartQtyIds((prev) => ({ ...prev, [item.id]: false }));
                          updateQuantity(item.id, roundQuantity(inCart.quantity - 1));
                        }}
                        style={styles.stepBtn}
                        hitSlop={6}
                      >
                        <Minus size={14} color={colors.primary} />
                      </Pressable>
                      <NumericDraftInput
                        value={inCart.quantity}
                        min={0.001}
                        max={
                          businessSettings?.allow_negative_stock || editingSaleId
                            ? undefined
                            : item.current_stock
                        }
                        fallbackValue={1}
                        maxDecimals={3}
                        onExceedMax={(maxStock) =>
                          showToast('warning', `Only ${maxStock} ${item.unit} in stock`)
                        }
                        onValueChange={(nextQty, { isEmptyOrInvalid }) => {
                          setInvalidCartQtyIds((prev) => ({
                            ...prev,
                            [item.id]: isEmptyOrInvalid,
                          }));
                          setLineQuantity(item.id, nextQty);
                        }}
                        style={[
                          styles.catalogQtyInput,
                          {
                            color: colors.primary,
                            borderColor: colors.primary,
                            backgroundColor: colors.surface,
                          },
                        ]}
                      />
                      <Pressable
                        onPress={() => handleTapProduct(item)}
                        style={styles.stepBtn}
                        hitSlop={6}
                      >
                        <Plus size={14} color={colors.primary} />
                      </Pressable>
                    </View>
                  ) : (
                    <Badge
                      label={outOfStock ? 'Out of Stock' : '+ Add'}
                      tone={outOfStock ? 'danger' : 'primary'}
                    />
                  )}
                </View>
              </View>
            </Card>
          );
        }}
      />

      {/* Sticky Bottom Cart Bar */}
      {items.length > 0 ? (
        <View style={[styles.cartBar, { backgroundColor: colors.primary }]}>
          <View style={styles.cartBarInner}>
            <Pressable onPress={openCheckoutModal} style={{ flex: 1 }}>
              <Text style={styles.cartBarCount}>
                {totalQtyInCart} item{totalQtyInCart === 1 ? '' : 's'}
                {editingInvoiceNumber ? ` • Editing ${editingInvoiceNumber}` : ''}
              </Text>
              <Text style={styles.cartBarTotal}>{formatMoney(totals.totalAmount, currency)}</Text>
            </Pressable>

            <View style={{ flexDirection: 'row', gap: 8 }}>
              {!editingSaleId ? (
                <Pressable
                  onPress={() => {
                    if (!validateCartQuantities()) return;
                    setHoldLabelModal(true);
                  }}
                  style={[styles.holdIconBtn]}
                >
                  <PauseCircle size={17} color="#FFFFFF" />
                  <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>Hold</Text>
                </Pressable>
              ) : null}
              <Pressable onPress={openCheckoutModal} style={styles.cartBarAction}>
                <Text style={styles.cartBarBtnText}>
                  {editingSaleId ? 'Save Edit' : 'Review & Bill'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}

      {/* Checkout & Cart Modal */}
      <Modal
        visible={cartModalVisible}
        animationType="slide"
        onRequestClose={() => setCartModalVisible(false)}
      >
        <Screen
          title={editingInvoiceNumber ? `Edit ${editingInvoiceNumber}` : 'Checkout Bill'}
          rightAction={
            <Pressable onPress={() => setCartModalVisible(false)} hitSlop={10}>
              <X size={22} color={colors.textPrimary} />
            </Pressable>
          }
          edges={['top', 'bottom', 'left', 'right']}
        >
          <KeyboardAwareScrollView
            contentContainerStyle={{ padding: Spacing.md, paddingBottom: 40 }}
          >
            {/* Customer selector */}
            <Card
              onPress={() => {
                if (!editingSaleId) setCustomerModalVisible(true);
              }}
              style={{ marginBottom: 12 }}
            >
              <View style={styles.rowBetween}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <UserPlus size={18} color={colors.primary} />
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 12, color: colors.textMuted }}>Customer</Text>
                    <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>
                      {selectedCustomer ? selectedCustomer.name : t('selectCustomer')}
                    </Text>
                    {selectedCustomer?.phone ? (
                      <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 1 }}>
                        {selectedCustomer.phone}
                      </Text>
                    ) : null}
                  </View>
                </View>
                {!editingSaleId ? (
                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>Change</Text>
                ) : null}
              </View>
            </Card>

            {/* Cart Items */}
            <Card style={{ marginBottom: 12 }}>
              <View style={[styles.rowBetween, { marginBottom: 8 }]}>
                <Text style={[Typography.h3, { color: colors.textPrimary }]}>Items ({items.length})</Text>
                <Pressable
                  onPress={() => {
                    resetCart(businessSettings?.gst_enabled ?? true);
                    resetCheckoutExtras();
                    setCartModalVisible(false);
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.danger }}>Clear Cart</Text>
                </Pressable>
              </View>

              {totals.lines.map((line, idx) => (
                <View
                  key={line.productId}
                  style={[
                    styles.cartLine,
                    idx < totals.lines.length - 1
                      ? { borderBottomWidth: 1, borderBottomColor: colors.border }
                      : undefined,
                  ]}
                >
                  <View style={styles.cartLineTop}>
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>
                        {line.productName}
                      </Text>
                      <Text style={{ fontSize: 12, color: colors.textMuted }}>
                        {formatMoney(line.unitPrice, currency)} × {line.quantity} {line.unit}
                        {gstEnabled && line.taxAmount > 0
                          ? ` (+${formatMoney(line.taxAmount, currency)} GST)`
                          : ''}
                      </Text>
                    </View>

                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <View style={[styles.qtyStepper, { backgroundColor: colors.surfaceMuted }]}>
                        <Pressable
                          onPress={() => {
                            setInvalidCartQtyIds((prev) => ({ ...prev, [line.productId]: false }));
                            updateQuantity(line.productId, roundQuantity(line.quantity - 1));
                          }}
                          style={styles.stepBtn}
                        >
                          <Minus size={14} color={colors.textPrimary} />
                        </Pressable>
                        <NumericDraftInput
                          value={line.quantity}
                          min={0.001}
                          max={
                            businessSettings?.allow_negative_stock || editingSaleId
                              ? undefined
                              : stockByProductId.get(line.productId)
                          }
                          fallbackValue={1}
                          maxDecimals={3}
                          onExceedMax={(maxStock) =>
                            showToast('warning', `Only ${maxStock} ${line.unit} in stock`)
                          }
                          onValueChange={(nextQty, { isEmptyOrInvalid }) => {
                            setInvalidCartQtyIds((prev) => ({
                              ...prev,
                              [line.productId]: isEmptyOrInvalid,
                            }));
                            setLineQuantity(line.productId, nextQty);
                          }}
                          style={[styles.stepQtyInput, { color: colors.textPrimary, borderColor: colors.borderStrong, backgroundColor: colors.surface }]}
                        />
                        <Pressable
                          onPress={() => {
                            const allowNeg = businessSettings?.allow_negative_stock ?? false;
                            const stockLimit = stockByProductId.get(line.productId);
                            const nextQty = roundQuantity(line.quantity + 1);
                            if (!allowNeg && !editingSaleId && typeof stockLimit === 'number' && nextQty > stockLimit) {
                              showToast('warning', `Only ${stockLimit} ${line.unit} in stock`);
                              return;
                            }
                            setInvalidCartQtyIds((prev) => ({ ...prev, [line.productId]: false }));
                            updateQuantity(line.productId, nextQty);
                          }}
                          style={styles.stepBtn}
                        >
                          <Plus size={14} color={colors.textPrimary} />
                        </Pressable>
                      </View>
                      <Text style={{ minWidth: 68, textAlign: 'right', fontWeight: '700', color: colors.textPrimary }}>
                        {formatMoney(line.lineTotal, currency)}
                      </Text>
                      <Pressable onPress={() => removeItem(line.productId)} hitSlop={8}>
                        <Trash2 size={15} color={colors.danger} />
                      </Pressable>
                    </View>
                  </View>

                  <View style={styles.cartLineControls}>
                    <View style={styles.lineInlineField}>
                      <Text style={{ fontSize: 11, color: colors.textMuted }}>Price</Text>
                      <NumericDraftInput
                        value={line.unitPrice}
                        min={0}
                        fallbackValue={0}
                        maxDecimals={2}
                        onValueChange={(nextPrice) => setItemPrice(line.productId, nextPrice)}
                        style={[
                          styles.lineMiniInput,
                          {
                            borderColor: colors.borderStrong,
                            color: colors.textPrimary,
                            backgroundColor: colors.surfaceMuted,
                          },
                        ]}
                      />
                    </View>
                    {hasPermission('discounts') ? (
                      <View style={styles.lineInlineField}>
                        <Text style={{ fontSize: 11, color: colors.textMuted }}>Item Disc</Text>
                        <NumericDraftInput
                          value={line.discountAmount}
                          min={0}
                          max={line.grossAmount}
                          fallbackValue={0}
                          emptyWhenZero
                          maxDecimals={2}
                          onValueChange={(nextDisc) => setItemDiscount(line.productId, nextDisc)}
                          placeholder="0"
                          style={[
                            styles.lineMiniInput,
                            {
                              borderColor: colors.borderStrong,
                              color: colors.textPrimary,
                              backgroundColor: colors.surfaceMuted,
                            },
                          ]}
                        />
                      </View>
                    ) : null}
                  </View>
                </View>
              ))}
            </Card>

            {/* GST & Discount Controls */}
            <Card style={{ marginBottom: 12 }}>
              <View style={[styles.rowBetween, { marginBottom: 12 }]}>
                <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>
                  {t('gstBill')}
                </Text>
                <Switch value={gstEnabled} onValueChange={setGstEnabled} />
              </View>

              {hasPermission('discounts') ? (
                <>
                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, marginBottom: 6 }}>
                    Bill Discount
                  </Text>
                  <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                    <Pressable
                      onPress={() => setBillDiscount('flat', billDiscountValue)}
                      style={[
                        styles.modeChip,
                        {
                          backgroundColor: billDiscountType === 'flat' ? colors.primarySoft : colors.surfaceMuted,
                          borderColor: billDiscountType === 'flat' ? colors.primary : colors.border,
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }}>Flat</Text>
                    </Pressable>
                    <Pressable
                      onPress={() => setBillDiscount('percent', billDiscountValue)}
                      style={[
                        styles.modeChip,
                        {
                          backgroundColor: billDiscountType === 'percent' ? colors.primarySoft : colors.surfaceMuted,
                          borderColor: billDiscountType === 'percent' ? colors.primary : colors.border,
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }}>%</Text>
                    </Pressable>
                    <NumericDraftInput
                      value={billDiscountValue}
                      min={0}
                      fallbackValue={0}
                      emptyWhenZero
                      maxDecimals={2}
                      onValueChange={(nextVal) => setBillDiscount(billDiscountType, nextVal)}
                      placeholder="0"
                      style={[
                        styles.inlineInput,
                        { borderColor: colors.borderStrong, color: colors.textPrimary, backgroundColor: colors.surface },
                      ]}
                    />
                  </View>
                </>
              ) : null}
            </Card>

            {editingSaleId ? (
              <Card style={{ marginBottom: 12 }}>
                <Input
                  label="Reason for Invoice Edit *"
                  value={editReason}
                  onChangeText={setEditReason}
                  placeholder="e.g. Quantity corrected / item added"
                />
              </Card>
            ) : (
              <>
                {/* Payment Method & Split Payment */}
                <Card style={{ marginBottom: 12 }}>
                  <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, marginBottom: 8 }}>
                    Payment Method
                  </Text>
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                    {PAYMENT_MODES.map((pm) => {
                      const active = payMode === pm.key;
                      return (
                        <Pressable
                          key={pm.key}
                          onPress={() => {
                            setPayMode(pm.key);
                            if (pm.key !== 'split') {
                              setPaymentMethod(pm.key);
                            }
                            if (pm.key === 'credit') {
                              setPaidAmountText('0', true);
                            } else {
                              setPaidAmountText('', false);
                            }
                            setUpiConfirmed(false);
                            setUpiVerifiedBy(null);
                            if (pm.key === 'upi' || pm.key === 'split') {
                              setUpiTrRef(generateUpiTransactionRef(businessSettings?.invoice_prefix));
                            }
                            setCardConfirmed(false);
                          }}
                          style={[
                            styles.modeChip,
                            {
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 4,
                              backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                              borderColor: active ? colors.primary : colors.border,
                            },
                          ]}
                        >
                          {pm.key === 'split' ? <Split size={12} color={active ? colors.primary : colors.textSecondary} /> : null}
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: '600',
                              color: active ? colors.primary : colors.textSecondary,
                            }}
                          >
                            {pm.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  {payMode === 'split' ? (
                    <View style={{ gap: 8 }}>
                      <Text style={{ fontSize: 12, color: colors.textMuted }}>
                        Allocate payments across methods. Any remaining amount goes to Customer Udhaar.
                      </Text>
                      <View style={styles.splitGrid}>
                        <Input
                          label="Cash"
                          value={splitCash}
                          onChangeText={setSplitCash}
                          keyboardType="decimal-pad"
                          placeholder="0"
                          containerStyle={{ width: '48%', marginBottom: 6 }}
                        />
                        <Input
                          label="UPI"
                          value={splitUpi}
                          onChangeText={(t) => {
                            setSplitUpi(t);
                            setUpiConfirmed(false);
                          }}
                          keyboardType="decimal-pad"
                          placeholder="0"
                          containerStyle={{ width: '48%', marginBottom: 6 }}
                        />
                        <Input
                          label="Card"
                          value={splitCard}
                          onChangeText={(t) => {
                            setSplitCard(t);
                            setCardConfirmed(false);
                          }}
                          keyboardType="decimal-pad"
                          placeholder="0"
                          containerStyle={{ width: '48%', marginBottom: 6 }}
                        />
                        <Input
                          label="Bank Transfer"
                          value={splitBank}
                          onChangeText={setSplitBank}
                          keyboardType="decimal-pad"
                          placeholder="0"
                          containerStyle={{ width: '48%', marginBottom: 6 }}
                        />
                      </View>
                      {splitResult && !splitResult.ok ? (
                        <Text style={{ fontSize: 12, color: colors.danger, fontWeight: '600' }}>
                          {splitResult.error}
                        </Text>
                      ) : (
                        <Text style={{ fontSize: 12, color: colors.textSecondary, fontWeight: '600' }}>
                          Split Paid: {formatMoney(totals.paidAmount, currency)} • Remaining Udhaar:{' '}
                          {formatMoney(totals.dueAmount, currency)}
                        </Text>
                      )}
                    </View>
                  ) : payMode !== 'credit' ? (
                    <View>
                      <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, marginBottom: 6 }}>
                        {t('paidAmount')} (full or partial)
                      </Text>
                      <TextInput
                        value={paidManuallyEdited ? paidAmountText : String(totals.totalAmount)}
                        onChangeText={(txt) => setPaidAmountText(txt, true)}
                        keyboardType="decimal-pad"
                        style={[
                          styles.inlineInput,
                          { borderColor: colors.borderStrong, color: colors.textPrimary, backgroundColor: colors.surface },
                        ]}
                      />
                    </View>
                  ) : null}

                  {payMode === 'bank' || (payMode === 'split' && (Number(splitBank) || 0) > 0) ? (
                    <Input
                      label="Bank Transaction Reference (Optional)"
                      value={bankRef}
                      onChangeText={setBankRef}
                      placeholder="NEFT / IMPS Reference"
                      containerStyle={{ marginTop: 10 }}
                    />
                  ) : null}
                </Card>

                {/* Dynamic Merchant UPI QR & Verification Box */}
                {needsUpiVerification ? (
                  <UpiQrCard
                    business={business}
                    settings={businessSettings}
                    amount={upiQrAmount}
                    transactionRef={upiTrRef}
                    invoiceNote={`Bill ${businessSettings?.invoice_prefix ?? 'KX'}`}
                    utrRef={upiRef}
                    onChangeUtrRef={setUpiRef}
                    verificationState={upiConfirmed ? 'verified' : 'pending'}
                    verifiedBy={upiVerifiedBy}
                    onVerificationChange={(state, source, utr) => {
                      setUpiConfirmed(state === 'verified');
                      setUpiVerifiedBy(source);
                      if (utr) setUpiRef(utr);
                    }}
                  />
                ) : null}

                {/* Card Payment Verification Box */}
                {needsCardVerification ? (
                  <Card
                    style={{
                      marginBottom: 12,
                      borderColor: cardConfirmed ? colors.success : colors.warning,
                      backgroundColor: cardConfirmed ? colors.successSoft : colors.warningSoft,
                    }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                      <ShieldCheck size={17} color={cardConfirmed ? colors.success : colors.warning} />
                      <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                        Card POS Verification Required
                      </Text>
                    </View>
                    <Input
                      label="Card Auth Code / Last 4 Digits *"
                      value={cardRef}
                      onChangeText={(txt) => {
                        setCardRef(txt);
                        setCardConfirmed(false);
                      }}
                      placeholder="e.g. AUTH-9012"
                    />
                    <Button
                      title={cardConfirmed ? 'Card Payment Confirmed' : 'Confirm Card Approved'}
                      variant={cardConfirmed ? 'secondary' : 'primary'}
                      size="sm"
                      icon={<CheckCircle2 size={14} color={cardConfirmed ? colors.primary : '#FFFFFF'} />}
                      onPress={() => {
                        if (cardRef.trim().length < 4) {
                          showToast('error', 'Enter Card Auth Code / Reference first');
                          return;
                        }
                        setCardConfirmed(true);
                      }}
                    />
                  </Card>
                ) : null}

                {/* Smart Cash Denomination Calculator (temporary payment-time only, never saved to bill) */}
                {cashPayable > 0 ? (
                  <Card style={{ marginBottom: 12 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                      <Text style={[Typography.h3, { color: colors.textPrimary }]}>
                        Smart Cash Calculator
                      </Text>
                      <Pressable
                        onPress={() => {
                          setDenomCounts({});
                          setCashReceivedText('');
                        }}
                      >
                        <Text style={{ fontSize: 12, fontWeight: '600', color: colors.primary }}>Reset</Text>
                      </Pressable>
                    </View>
                    <Text style={{ fontSize: 12, color: colors.textMuted, marginBottom: 8 }}>
                      Cash Payable: {formatMoney(cashPayable, currency)}
                    </Text>

                    {/* Note Count Steppers (₹500 .. ₹10) */}
                    <View style={{ gap: 6, marginBottom: 10 }}>
                      {CASH_DENOMINATIONS.map((denom: CashDenominationValue) => {
                        const count = denomCounts[denom] ?? 0;
                        const updateDenomCount = (nextVal: number) => {
                          const clean = Math.max(0, Math.floor(Number.isFinite(nextVal) ? nextVal : 0));
                          const nextCounts: CashDenominationCounts = { ...denomCounts, [denom]: clean };
                          setDenomCounts(nextCounts);
                          const sum = calculateDenominationTotal(nextCounts);
                          setCashReceivedText(sum > 0 ? String(sum) : '');
                        };
                        return (
                          <View
                            key={denom}
                            style={{
                              flexDirection: 'row',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              paddingVertical: 5,
                              paddingHorizontal: 8,
                              borderRadius: Radii.md,
                              backgroundColor: colors.surfaceMuted,
                            }}
                          >
                            <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary, width: 58 }}>
                              ₹{denom}
                            </Text>
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                              <Pressable
                                onPress={() => updateDenomCount(count - 1)}
                                style={[styles.stepBtn, { backgroundColor: colors.surface, borderRadius: Radii.sm, borderWidth: 1, borderColor: colors.border }]}
                              >
                                <Minus size={13} color={colors.textPrimary} />
                              </Pressable>
                              <TextInput
                                value={count > 0 ? String(count) : ''}
                                placeholder="0"
                                placeholderTextColor={colors.textMuted}
                                keyboardType="number-pad"
                                onChangeText={(txt) => updateDenomCount(Number(txt.replace(/[^0-9]/g, '') || 0))}
                                style={{
                                  width: 42,
                                  height: 28,
                                  textAlign: 'center',
                                  fontSize: 13,
                                  fontWeight: '700',
                                  color: colors.textPrimary,
                                  backgroundColor: colors.surface,
                                  borderWidth: 1,
                                  borderColor: colors.borderStrong,
                                  borderRadius: Radii.sm,
                                  padding: 0,
                                }}
                              />
                              <Pressable
                                onPress={() => updateDenomCount(count + 1)}
                                style={[styles.stepBtn, { backgroundColor: colors.primarySoft, borderRadius: Radii.sm }]}
                              >
                                <Plus size={13} color={colors.primary} />
                              </Pressable>
                            </View>
                            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, width: 72, textAlign: 'right' }}>
                              {formatMoney(denom * count, currency)}
                            </Text>
                          </View>
                        );
                      })}
                    </View>

                    <Input
                      label="Total Cash Received (or Manual Entry)"
                      value={cashReceivedText}
                      onChangeText={(txt) => {
                        setCashReceivedText(txt);
                        if (txt.trim() === '') setDenomCounts({});
                      }}
                      placeholder={String(cashPayable)}
                      keyboardType="decimal-pad"
                    />
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 10 }}>
                      <View style={{ flexDirection: 'row', gap: 6 }}>
                        <Pressable
                          onPress={() => {
                            setDenomCounts({});
                            setCashReceivedText(String(cashPayable));
                          }}
                          style={[styles.denomChip, { borderColor: colors.primary, backgroundColor: colors.primarySoft }]}
                        >
                          <Text style={{ fontSize: 12, fontWeight: '700', color: colors.primary }}>Exact</Text>
                        </Pressable>
                        {QUICK_CASH_NOTES.map((note) => (
                          <Pressable
                            key={note}
                            onPress={() => {
                              const nextCount = (denomCounts[note] ?? 0) + 1;
                              const nextCounts: CashDenominationCounts = { ...denomCounts, [note]: nextCount };
                              setDenomCounts(nextCounts);
                              const sum = calculateDenominationTotal(nextCounts);
                              const manualBase = Number(cashReceivedText) || 0;
                              setCashReceivedText(String(sum >= manualBase ? sum : manualBase + note));
                            }}
                            style={[styles.denomChip, { borderColor: colors.borderStrong, backgroundColor: colors.surfaceMuted }]}
                          >
                            <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textPrimary }}>
                              +₹{note}
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    </ScrollView>

                    <View
                      style={[
                        styles.changeBox,
                        {
                          backgroundColor:
                            cashChange.shortAmount > 0 ? colors.dangerSoft : colors.successSoft,
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 13, fontWeight: '600', color: colors.textPrimary }}>
                        {cashChange.shortAmount > 0 ? 'Short Amount' : 'Change to Return'}
                      </Text>
                      <Text
                        style={{
                          fontSize: 17,
                          fontWeight: '700',
                          color: cashChange.shortAmount > 0 ? colors.danger : colors.success,
                        }}
                      >
                        {formatMoney(
                          cashChange.shortAmount > 0 ? cashChange.shortAmount : cashChange.changeToReturn,
                          currency,
                        )}
                      </Text>
                    </View>
                  </Card>
                ) : null}
              </>
            )}

            {/* Totals Summary */}
            <Card style={{ marginBottom: 16 }}>
              <SummaryRow label={t('subtotal')} value={formatMoney(totals.subtotal, currency)} />
              {totals.totalDiscount > 0 ? (
                <SummaryRow
                  label={t('discount')}
                  value={`-${formatMoney(totals.totalDiscount, currency)}`}
                  valueColor={colors.success}
                />
              ) : null}
              {gstEnabled ? (
                <SummaryRow label={t('tax')} value={formatMoney(totals.taxAmount, currency)} />
              ) : null}
              <View style={[styles.divider, { backgroundColor: colors.border }]} />
              <SummaryRow
                label={t('grandTotal')}
                value={formatMoney(totals.totalAmount, currency)}
                bold
              />
              {!editingSaleId ? (
                <>
                  <SummaryRow label={t('paidAmount')} value={formatMoney(totals.paidAmount, currency)} />
                  {totals.dueAmount > 0 ? (
                    <SummaryRow
                      label={t('dueAmount')}
                      value={formatMoney(totals.dueAmount, currency)}
                      valueColor={colors.danger}
                      bold
                    />
                  ) : null}
                </>
              ) : null}
            </Card>

            <Button
              title={
                editingSaleId
                  ? 'Save Invoice Changes'
                  : needsUpiVerification && !upiConfirmed
                    ? 'Save Bill (Pending UPI Verification)'
                    : t('completeBill')
              }
              onPress={handleCheckout}
              loading={submitting}
              size="lg"
              fullWidth
            />
          </KeyboardAwareScrollView>
        </Screen>
      </Modal>

      {/* Customer Picker Modal */}
      <Modal
        visible={customerModalVisible}
        animationType="slide"
        onRequestClose={() => setCustomerModalVisible(false)}
      >
        <Screen
          title={t('selectCustomerTitle')}
          rightAction={
            <Pressable onPress={() => setCustomerModalVisible(false)} hitSlop={10}>
              <X size={22} color={colors.textPrimary} />
            </Pressable>
          }
          edges={['top', 'bottom', 'left', 'right']}
        >
          <View style={{ padding: Spacing.md, gap: 10 }}>
            <SearchBar
              value={customerSearch}
              onChangeText={setCustomerSearch}
              placeholder={t('searchCustomersPlaceholder')}
            />
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Button
                title={t('addNewCustomer')}
                icon={<UserPlus size={14} color="#FFFFFF" />}
                onPress={openQuickAddFromPicker}
                size="sm"
                style={{ flex: 1 }}
              />
              <Button
                title={t('selectCustomer')}
                variant="outline"
                size="sm"
                onPress={() => {
                  setSelectedCustomer(null);
                  setCustomerModalVisible(false);
                }}
                style={{ flex: 1 }}
              />
            </View>
          </View>
          <FlatList
            data={customers}
            keyExtractor={(c) => c.id}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ paddingHorizontal: Spacing.md, paddingBottom: 24, gap: 8 }}
            ListEmptyComponent={
              <EmptyState
                icon={<UserPlus size={24} color={colors.textMuted} />}
                title="No customers found"
                description="Add a customer right here or continue billing as Walk-in Customer."
                actionLabel={t('addNewCustomer')}
                onAction={openQuickAddFromPicker}
              />
            }
            renderItem={({ item }) => (
              <Card
                onPress={() => {
                  setSelectedCustomer(item);
                  setCustomerModalVisible(false);
                }}
                style={{ padding: 12 }}
              >
                <View style={styles.rowBetween}>
                  <View>
                    <Text style={{ fontSize: 14, fontWeight: '600', color: colors.textPrimary }}>
                      {item.name}
                    </Text>
                    <Text style={{ fontSize: 12, color: colors.textMuted }}>
                      {item.phone || 'No phone'} • Balance: {formatMoney(item.current_balance, currency)}
                    </Text>
                  </View>
                  {selectedCustomer?.id === item.id ? (
                    <Check size={18} color={colors.primary} />
                  ) : null}
                </View>
              </Card>
            )}
          />
        </Screen>
      </Modal>

      <QuickAddCustomerModal
        visible={quickAddVisible}
        initialSearchText={customerSearch}
        onClose={() => {
          setQuickAddVisible(false);
          if (reopenPickerOnCancel) {
            setReopenPickerOnCancel(false);
            setCustomerModalVisible(true);
          }
        }}
        onCustomerSelected={(customer) => {
          setSelectedCustomer(customer);
          setQuickAddVisible(false);
          setReopenPickerOnCancel(false);
          setCustomerModalVisible(false);
          setCustomerSearch('');
        }}
      />

      {canAddInventory ? (
        <QuickAddProductModal
          visible={quickAddProductVisible}
          initialSearchText={search}
          existingCategories={categories}
          onClose={() => setQuickAddProductVisible(false)}
          onProductReady={(product) => {
            setQuickAddProductVisible(false);
            setSearch('');
            setSelectedCategory('All');
            handleTapProduct(product);
          }}
        />
      ) : null}

      {/* Hold Label Modal */}
      <KeyboardSafeModal
        visible={holdLabelModal}
        variant="center"
        animationType="fade"
        onRequestClose={() => setHoldLabelModal(false)}
      >
        <View style={[styles.dialogCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <View style={styles.rowBetween}>
            <Text style={[Typography.h3, { color: colors.textPrimary }]}>Put Bill on Hold</Text>
            <Pressable onPress={() => setHoldLabelModal(false)}>
              <X size={20} color={colors.textMuted} />
            </Pressable>
          </View>
          <Input
            label="Hold Reference / Customer Label"
            value={holdLabel}
            onChangeText={setHoldLabel}
            placeholder={selectedCustomer?.name || 'e.g. Counter 2 / Ramesh'}
            containerStyle={{ marginTop: 12 }}
            autoFocus
          />
          <Button title="Hold Bill" onPress={handleHoldCurrentBill} fullWidth />
        </View>
      </KeyboardSafeModal>

      {/* Held Bills List Modal */}
      <Modal
        visible={heldModalVisible}
        animationType="slide"
        onRequestClose={() => setHeldModalVisible(false)}
      >
        <Screen
          title="Held Bills"
          rightAction={
            <Pressable onPress={() => setHeldModalVisible(false)} hitSlop={10}>
              <X size={22} color={colors.textPrimary} />
            </Pressable>
          }
          edges={['top', 'bottom', 'left', 'right']}
        >
          <FlatList
            data={heldBills}
            keyExtractor={(h) => h.id}
            contentContainerStyle={{ padding: Spacing.md, gap: 8 }}
            ListEmptyComponent={
              <EmptyState
                icon={<Clock size={24} color={colors.textMuted} />}
                title="No held bills"
                description="Put an active POS cart on hold to serve another customer first."
              />
            }
            renderItem={({ item }) => {
              let count = 0;
              try {
                count = (JSON.parse(item.items_json) as unknown[]).length;
              } catch {
                count = 0;
              }
              return (
                <Card style={{ padding: 13 }}>
                  <View style={styles.rowBetween}>
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 14, fontWeight: '700', color: colors.textPrimary }}>
                        {item.label}
                      </Text>
                      <Text style={{ fontSize: 12, color: colors.textMuted, marginTop: 2 }}>
                        {count} items • {formatDateTime(item.updated_at)}
                      </Text>
                    </View>
                    <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                      <Button
                        title="Resume"
                        size="sm"
                        onPress={() => {
                          loadFromHeldBill(item);
                          setHeldModalVisible(false);
                          showToast('info', `Resumed "${item.label}"`);
                        }}
                      />
                      <Pressable
                        onPress={async () => {
                          if (!business) return;
                          await deleteHeldBill(business.id, item.id);
                          queryClient.invalidateQueries({ queryKey: ['held-bills'] });
                        }}
                        hitSlop={8}
                      >
                        <Trash2 size={16} color={colors.danger} />
                      </Pressable>
                    </View>
                  </View>
                </Card>
              );
            }}
          />
        </Screen>
      </Modal>

      <VoiceModal
        visible={voiceOpen}
        mode="search"
        title="Voice Billing Search"
        onClose={() => setVoiceOpen(false)}
        onConfirm={({ searchText }) => {
          if (searchText) setSearch(searchText);
        }}
      />
    </Screen>
  );
}

function SummaryRow({
  label,
  value,
  bold,
  valueColor,
}: {
  label: string;
  value: string;
  bold?: boolean;
  valueColor?: string;
}) {
  const { colors } = useAppTheme();
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 }}>
      <Text
        style={{
          fontSize: bold ? 15 : 13,
          fontWeight: bold ? '700' : '500',
          color: bold ? colors.textPrimary : colors.textSecondary,
        }}
      >
        {label}
      </Text>
      <Text
        style={{
          fontSize: bold ? 16 : 13,
          fontWeight: bold ? '700' : '600',
          color: valueColor ?? colors.textPrimary,
        }}
      >
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  historyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  editBanner: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: Spacing.md,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  searchSection: {
    paddingHorizontal: Spacing.md,
    paddingTop: Spacing.sm,
    paddingBottom: 6,
  },
  catRow: {
    flexDirection: 'row',
    gap: 8,
  },
  catChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: Radii.pill,
    borderWidth: 1,
  },
  posCustomerBar: {
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: Radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  posCustomerInfo: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  quickAddChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: Radii.pill,
  },
  productRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  prodName: {
    ...Typography.bodyMedium,
    fontWeight: '600',
  },
  prodMeta: {
    fontSize: 12,
    marginTop: 2,
  },
  prodPrice: {
    fontSize: 15,
    fontWeight: '700',
  },
  qtyStepper: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: Radii.md,
    paddingHorizontal: 4,
    paddingVertical: 2,
    gap: 6,
  },
  stepBtn: {
    padding: 5,
  },
  stepQty: {
    fontSize: 13,
    fontWeight: '700',
    minWidth: 18,
    textAlign: 'center',
  },
  stepQtyInput: {
    fontSize: 13,
    fontWeight: '700',
    minWidth: 42,
    height: 28,
    borderWidth: 1,
    borderRadius: Radii.sm,
    paddingHorizontal: 5,
    paddingVertical: 0,
    textAlign: 'center',
  },
  catalogQtyInput: {
    fontSize: 13,
    fontWeight: '700',
    minWidth: 44,
    height: 28,
    borderWidth: 1,
    borderRadius: Radii.sm,
    paddingHorizontal: 5,
    paddingVertical: 0,
    textAlign: 'center',
  },
  cartBar: {
    position: 'absolute',
    bottom: 12,
    left: Spacing.md,
    right: Spacing.md,
    borderRadius: Radii.lg,
    shadowOpacity: 0.2,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 5,
  },
  cartBarInner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 11,
    gap: 10,
  },
  cartBarCount: {
    color: '#DBEAFE',
    fontSize: 11,
    fontWeight: '600',
  },
  cartBarTotal: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '700',
  },
  holdIconBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.45)',
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: Radii.md,
  },
  cartBarAction: {
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 13,
    paddingVertical: 8,
    borderRadius: Radii.md,
  },
  cartBarBtnText: {
    color: '#1E40AF',
    fontSize: 13,
    fontWeight: '700',
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  cartLine: {
    paddingVertical: 10,
    gap: 8,
  },
  cartLineTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  cartLineControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  lineInlineField: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  lineMiniInput: {
    minWidth: 64,
    height: 28,
    borderWidth: 1,
    borderRadius: Radii.sm,
    paddingHorizontal: 8,
    paddingVertical: 0,
    fontSize: 12,
    fontWeight: '600',
    textAlign: 'right',
  },
  modeChip: {
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  splitGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
  },
  denomChip: {
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  changeBox: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 10,
    borderRadius: Radii.md,
  },
  inlineInput: {
    flex: 1,
    height: 40,
    borderWidth: 1,
    borderRadius: Radii.md,
    paddingHorizontal: 12,
    fontSize: 14,
  },
  divider: {
    height: 1,
    marginVertical: 8,
  },
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    padding: Spacing.lg,
  },
  dialogCard: {
    borderRadius: Radii.xl,
    borderWidth: 1,
    padding: Spacing.lg,
  },
});
