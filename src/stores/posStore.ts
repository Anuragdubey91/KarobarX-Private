import { create } from 'zustand';
import type { SaleDetails } from '@/database/repositories/salesRepo';
import type { PosCartItemInput } from '@/features/pos/calculator';
import type { Customer, HeldBill, PaymentMethod, Product } from '@/types/database';
import { roundQuantity } from '@/utils/quantity';

interface PosState {
  items: PosCartItemInput[];
  selectedCustomer: Customer | null;
  gstEnabled: boolean;
  billDiscountType: 'flat' | 'percent';
  billDiscountValue: number;
  paymentMethod: PaymentMethod;
  paidAmountText: string;
  paidManuallyEdited: boolean;
  notes: string;
  activeHeldBillId: string | null;
  editingSaleId: string | null;
  editingInvoiceNumber: string | null;
  addProduct: (product: Product) => void;
  updateQuantity: (productId: string, quantity: number) => void;
  setLineQuantity: (productId: string, quantity: number) => void;
  setItemPrice: (productId: string, unitPrice: number) => void;
  removeItem: (productId: string) => void;
  setItemDiscount: (productId: string, discountAmount: number) => void;
  setSelectedCustomer: (customer: Customer | null) => void;
  setGstEnabled: (enabled: boolean) => void;
  setBillDiscount: (type: 'flat' | 'percent', value: number) => void;
  setPaymentMethod: (method: PaymentMethod) => void;
  setPaidAmountText: (text: string, manual?: boolean) => void;
  setNotes: (notes: string) => void;
  loadFromHeldBill: (held: HeldBill) => void;
  loadForInvoiceEdit: (details: SaleDetails, customer: Customer | null) => void;
  resetCart: (defaultGstEnabled?: boolean) => void;
}

export const usePosStore = create<PosState>((set) => ({
  items: [],
  selectedCustomer: null,
  gstEnabled: true,
  billDiscountType: 'flat',
  billDiscountValue: 0,
  paymentMethod: 'cash',
  paidAmountText: '',
  paidManuallyEdited: false,
  notes: '',
  activeHeldBillId: null,
  editingSaleId: null,
  editingInvoiceNumber: null,

  addProduct: (product) =>
    set((state) => {
      const idx = state.items.findIndex((i) => i.productId === product.id);
      if (idx >= 0) {
        const next = [...state.items];
        next[idx] = { ...next[idx], quantity: roundQuantity(next[idx].quantity + 1) };
        return { items: next };
      }
      return {
        items: [
          ...state.items,
          {
            productId: product.id,
            productName: product.name,
            unit: product.unit,
            quantity: 1,
            unitPrice: product.selling_price,
            purchaseCost: product.purchase_price,
            discountAmount: 0,
            taxRate: product.gst_rate,
          },
        ],
      };
    }),

  updateQuantity: (productId, quantity) =>
    set((state) => {
      if (quantity <= 0) {
        return { items: state.items.filter((i) => i.productId !== productId) };
      }
      return {
        items: state.items.map((i) =>
          i.productId === productId ? { ...i, quantity: roundQuantity(quantity) } : i,
        ),
      };
    }),

  setLineQuantity: (productId, quantity) =>
    set((state) => ({
      items: state.items.map((i) =>
        i.productId === productId ? { ...i, quantity: Math.max(0, roundQuantity(quantity)) } : i,
      ),
    })),

  removeItem: (productId) =>
    set((state) => ({ items: state.items.filter((i) => i.productId !== productId) })),

  setItemPrice: (productId, unitPrice) =>
    set((state) => ({
      items: state.items.map((i) =>
        i.productId === productId ? { ...i, unitPrice: Math.max(0, unitPrice) } : i,
      ),
    })),

  setItemDiscount: (productId, discountAmount) =>
    set((state) => ({
      items: state.items.map((i) =>
        i.productId === productId ? { ...i, discountAmount: Math.max(0, discountAmount) } : i,
      ),
    })),

  setSelectedCustomer: (selectedCustomer) => set({ selectedCustomer }),
  setGstEnabled: (gstEnabled) => set({ gstEnabled }),
  setBillDiscount: (billDiscountType, billDiscountValue) =>
    set({ billDiscountType, billDiscountValue: Math.max(0, billDiscountValue) }),
  setPaymentMethod: (paymentMethod) => set({ paymentMethod }),
  setPaidAmountText: (paidAmountText, manual = true) =>
    set({ paidAmountText, paidManuallyEdited: manual }),
  setNotes: (notes) => set({ notes }),

  loadFromHeldBill: (held) => {
    let parsedItems: PosCartItemInput[] = [];
    try {
      parsedItems = JSON.parse(held.items_json) as PosCartItemInput[];
    } catch {
      parsedItems = [];
    }
    set({
      items: parsedItems,
      selectedCustomer: held.customer_id
        ? {
            id: held.customer_id,
            business_id: held.business_id,
            name: held.customer_name || 'Customer',
            phone: null,
            email: null,
            address: null,
            gstin: null,
            notes: null,
            current_balance: 0,
            created_at: held.created_at,
            updated_at: held.updated_at,
            sync_status: held.sync_status,
          }
        : null,
      gstEnabled: held.gst_enabled,
      billDiscountType: held.bill_discount_type,
      billDiscountValue: held.bill_discount_value,
      notes: held.notes ?? '',
      activeHeldBillId: held.id,
      editingSaleId: null,
      editingInvoiceNumber: null,
      paidManuallyEdited: false,
      paidAmountText: '',
    });
  },

  loadForInvoiceEdit: (details, customer) =>
    set({
      items: details.items
        .filter((i) => Boolean(i.product_id))
        .map((i) => ({
          productId: i.product_id!,
          productName: i.product_name,
          unit: i.unit,
          quantity: i.quantity,
          unitPrice: i.unit_price,
          purchaseCost: i.purchase_cost,
          discountAmount: i.discount_amount,
          taxRate: i.tax_rate,
        })),
      selectedCustomer: customer,
      gstEnabled: details.sale.is_gst_invoice,
      billDiscountType: 'flat',
      billDiscountValue: Math.max(
        0,
        details.sale.discount_amount -
          details.items.reduce((acc, it) => acc + it.discount_amount, 0),
      ),
      notes: details.sale.notes ?? '',
      activeHeldBillId: null,
      editingSaleId: details.sale.id,
      editingInvoiceNumber: details.sale.invoice_number,
      paidManuallyEdited: false,
      paidAmountText: '',
    }),

  resetCart: (defaultGstEnabled = true) =>
    set({
      items: [],
      selectedCustomer: null,
      gstEnabled: defaultGstEnabled,
      billDiscountType: 'flat',
      billDiscountValue: 0,
      paymentMethod: 'cash',
      paidAmountText: '',
      paidManuallyEdited: false,
      notes: '',
      activeHeldBillId: null,
      editingSaleId: null,
      editingInvoiceNumber: null,
    }),
}));
