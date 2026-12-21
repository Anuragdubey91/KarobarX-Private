export type SyncStatus = 'synced' | 'pending' | 'failed';

export type PaymentMethod = 'cash' | 'upi' | 'card' | 'bank' | 'credit';
export type ExpensePaymentMethod = 'cash' | 'upi' | 'card' | 'bank';
export type PaymentStatus = 'paid' | 'partial' | 'unpaid';
export type TransactionStatus = 'completed' | 'returned' | 'cancelled';

export type InvoiceTemplate = 'classic' | 'modern' | 'bold' | 'minimal';
export type InvoicePaperSize = 'a4' | 'a5' | 'receipt';
export type DefaultUpiOption = 'dynamic_qr' | 'upi_intent' | 'manual_ref';
export type UpiVerificationSource = 'manual_cashier' | 'merchant_gateway';
export type UpiVerificationMethod = 'MANUAL' | 'GATEWAY';

export type InventoryMovementType =
  | 'opening'
  | 'purchase'
  | 'sale'
  | 'sale_return'
  | 'purchase_return'
  | 'adjustment_in'
  | 'adjustment_out'
  | 'damaged'
  | 'expired';

export type LedgerEntryType =
  | 'baaki'
  | 'jama'
  | 'sale'
  | 'purchase'
  | 'payment'
  | 'return'
  | 'adjustment';

export type LedgerDirection = 'debit' | 'credit';

export type NotificationType =
  | 'low_stock'
  | 'out_of_stock'
  | 'customer_due'
  | 'supplier_due'
  | 'backup'
  | 'system'
  | 'expiry';

export type QuotationStatus = 'draft' | 'sent' | 'approved' | 'rejected' | 'expired' | 'converted';

export type DeliveryOrderStatus =
  | 'pending'
  | 'confirmed'
  | 'processing'
  | 'ready'
  | 'dispatched'
  | 'delivered'
  | 'cancelled';

export type StaffRole = 'owner' | 'manager' | 'cashier';

export interface StaffPermissions {
  pos: boolean;
  inventory: boolean;
  purchases: boolean;
  khata: boolean;
  reports: boolean;
  settings: boolean;
  cancel_bill: boolean;
  edit_invoice: boolean;
  discounts: boolean;
  quotations: boolean;
  deliveries: boolean;
}

export interface BaseSyncEntity {
  id: string;
  created_at: string;
  updated_at: string;
  deleted_at?: string | null;
  sync_status: SyncStatus;
}

export interface Profile {
  id: string;
  full_name: string;
  phone: string | null;
  email: string | null;
  avatar_url: string | null;
  created_at: string;
  updated_at: string;
}

export interface Business extends BaseSyncEntity {
  owner_id: string;
  name: string;
  owner_name: string;
  category: string;
  phone: string;
  email: string | null;
  address: string | null;
  gstin: string | null;
  currency: string;
  financial_year: string;
  logo_url?: string | null;
  upi_id?: string | null;
}

export interface BusinessSettings {
  id: string;
  business_id: string;
  invoice_prefix: string;
  next_invoice_number: number;
  gst_enabled: boolean;
  default_gst_rate: number;
  allow_negative_stock: boolean;
  invoice_footer: string;
  terms_and_conditions: string | null;
  invoice_template: InvoiceTemplate;
  invoice_color: string;
  invoice_paper_size: InvoicePaperSize;
  thermal_printer_name: string | null;
  thermal_printer_width: number;
  upi_merchant_name?: string | null;
  preferred_payment_method?: PaymentMethod;
  default_upi_option?: DefaultUpiOption;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface ProductCategory extends BaseSyncEntity {
  business_id: string;
  name: string;
  description: string | null;
}

export interface Product extends BaseSyncEntity {
  business_id: string;
  category_id: string | null;
  category_name: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  image_url: string | null;
  unit: string;
  purchase_price: number;
  selling_price: number;
  gst_rate: number;
  opening_stock: number;
  current_stock: number;
  min_stock_level: number;
  damaged_stock: number;
  expiry_date: string | null;
  description: string | null;
  is_active: boolean;
}

export interface InventoryMovement {
  id: string;
  business_id: string;
  product_id: string;
  movement_type: InventoryMovementType;
  quantity_delta: number;
  stock_after: number;
  unit_cost: number;
  reference_type: string | null;
  reference_id: string | null;
  notes: string | null;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface Customer extends BaseSyncEntity {
  business_id: string;
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  gstin: string | null;
  notes: string | null;
  /** Positive means customer owes money to business (receivable / baaki) */
  current_balance: number;
}

export interface Supplier extends BaseSyncEntity {
  business_id: string;
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  gstin: string | null;
  notes: string | null;
  /** Positive means business owes money to supplier (payable / baaki) */
  current_balance: number;
}

export interface Sale extends BaseSyncEntity {
  business_id: string;
  customer_id: string | null;
  customer_name: string | null;
  invoice_number: string;
  sale_date: string;
  is_gst_invoice: boolean;
  subtotal: number;
  discount_amount: number;
  tax_amount: number;
  total_amount: number;
  paid_amount: number;
  due_amount: number;
  payment_status: PaymentStatus;
  status: TransactionStatus;
  notes: string | null;
  staff_id?: string | null;
  staff_name?: string | null;
  quotation_id?: string | null;
  delivery_order_id?: string | null;
  cash_received?: number | null;
  change_returned?: number | null;
  edited_at?: string | null;
  edit_count?: number;
  idempotency_key: string;
}

export interface SaleItem {
  id: string;
  business_id: string;
  sale_id: string;
  product_id: string | null;
  product_name: string;
  unit: string;
  quantity: number;
  unit_price: number;
  purchase_cost: number;
  discount_amount: number;
  tax_rate: number;
  tax_amount: number;
  line_total: number;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface SalePayment {
  id: string;
  business_id: string;
  sale_id: string;
  customer_id: string | null;
  amount: number;
  payment_method: PaymentMethod;
  reference_no: string | null;
  payment_date: string;
  notes: string | null;
  verification_status?: 'verified' | 'pending';
  verified_at?: string | null;
  upi_vpa?: string | null;
  upi_tr_ref?: string | null;
  verified_by?: UpiVerificationSource | null;
  verification_method?: UpiVerificationMethod | null;
  verified_by_staff_id?: string | null;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface HeldBill extends BaseSyncEntity {
  business_id: string;
  label: string;
  customer_id: string | null;
  customer_name: string | null;
  items_json: string;
  gst_enabled: boolean;
  bill_discount_type: 'flat' | 'percent';
  bill_discount_value: number;
  notes: string | null;
  staff_id: string | null;
  staff_name: string | null;
}

export interface SaleAuditLog {
  id: string;
  business_id: string;
  sale_id: string;
  action: 'created' | 'edited' | 'returned' | 'cancelled' | 'payment_added';
  staff_id: string | null;
  staff_name: string | null;
  previous_total: number | null;
  new_total: number | null;
  summary: string;
  details_json: string | null;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface Quotation extends BaseSyncEntity {
  business_id: string;
  customer_id: string | null;
  customer_name: string | null;
  quotation_number: string;
  quotation_date: string;
  valid_until: string | null;
  is_gst: boolean;
  subtotal: number;
  discount_amount: number;
  tax_amount: number;
  total_amount: number;
  status: QuotationStatus;
  converted_sale_id: string | null;
  notes: string | null;
  staff_id: string | null;
  staff_name: string | null;
  idempotency_key: string;
}

export interface QuotationItem {
  id: string;
  business_id: string;
  quotation_id: string;
  product_id: string | null;
  product_name: string;
  unit: string;
  quantity: number;
  unit_price: number;
  purchase_cost: number;
  discount_amount: number;
  tax_rate: number;
  tax_amount: number;
  line_total: number;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface DeliveryOrder extends BaseSyncEntity {
  business_id: string;
  customer_id: string | null;
  customer_name: string;
  customer_phone: string;
  delivery_address: string;
  order_number: string;
  order_date: string;
  scheduled_date: string | null;
  delivery_charge: number;
  subtotal: number;
  discount_amount: number;
  tax_amount: number;
  total_amount: number;
  status: DeliveryOrderStatus;
  converted_sale_id: string | null;
  notes: string | null;
  staff_id: string | null;
  staff_name: string | null;
  idempotency_key: string;
}

export interface DeliveryOrderItem {
  id: string;
  business_id: string;
  delivery_order_id: string;
  product_id: string | null;
  product_name: string;
  unit: string;
  quantity: number;
  unit_price: number;
  purchase_cost: number;
  tax_rate: number;
  tax_amount: number;
  line_total: number;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface StaffMember extends BaseSyncEntity {
  business_id: string;
  name: string;
  phone: string | null;
  email: string | null;
  role: 'manager' | 'cashier';
  pin_hash: string;
  permissions_json: string;
  is_active: boolean;
}

export interface StaffActivityLog {
  id: string;
  business_id: string;
  staff_id: string | null;
  staff_name: string;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  description: string;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface Purchase extends BaseSyncEntity {
  business_id: string;
  supplier_id: string | null;
  supplier_name: string | null;
  invoice_number: string;
  purchase_date: string;
  subtotal: number;
  additional_costs: number;
  tax_amount: number;
  total_amount: number;
  paid_amount: number;
  due_amount: number;
  payment_status: PaymentStatus;
  status: TransactionStatus;
  notes: string | null;
  idempotency_key: string;
}

export interface PurchaseItem {
  id: string;
  business_id: string;
  purchase_id: string;
  product_id: string | null;
  product_name: string;
  unit: string;
  quantity: number;
  unit_cost: number;
  tax_amount: number;
  line_total: number;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface PurchasePayment {
  id: string;
  business_id: string;
  purchase_id: string;
  supplier_id: string | null;
  amount: number;
  payment_method: PaymentMethod;
  reference_no: string | null;
  payment_date: string;
  notes: string | null;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface ExpenseCategory extends BaseSyncEntity {
  business_id: string;
  name: string;
}

export interface Expense extends BaseSyncEntity {
  business_id: string;
  category_id: string | null;
  category_name: string;
  description: string;
  amount: number;
  payment_method: ExpensePaymentMethod;
  expense_date: string;
  receipt_url: string | null;
  notes: string | null;
  idempotency_key: string;
}

export interface CustomerLedgerEntry {
  id: string;
  business_id: string;
  customer_id: string;
  entry_type: LedgerEntryType;
  direction: LedgerDirection;
  amount: number;
  previous_balance?: number | null;
  balance_after: number;
  payment_method: string | null;
  reference_type: string | null;
  reference_id: string | null;
  reference_no?: string | null;
  upi_vpa?: string | null;
  upi_tr_ref?: string | null;
  verification_status?: 'verified' | 'pending' | null;
  verification_method?: UpiVerificationMethod | null;
  verified_by?: UpiVerificationSource | null;
  verified_by_staff_id?: string | null;
  verified_by_name?: string | null;
  verified_at?: string | null;
  entry_date: string;
  notes: string | null;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface SupplierLedgerEntry {
  id: string;
  business_id: string;
  supplier_id: string;
  entry_type: LedgerEntryType;
  direction: LedgerDirection;
  amount: number;
  previous_balance?: number | null;
  balance_after: number;
  payment_method: string | null;
  reference_type: string | null;
  reference_id: string | null;
  reference_no?: string | null;
  upi_vpa?: string | null;
  upi_tr_ref?: string | null;
  verification_status?: 'verified' | 'pending' | null;
  verification_method?: UpiVerificationMethod | null;
  verified_by?: UpiVerificationSource | null;
  verified_by_staff_id?: string | null;
  verified_by_name?: string | null;
  verified_at?: string | null;
  entry_date: string;
  notes: string | null;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface AppNotification {
  id: string;
  business_id: string;
  type: NotificationType;
  title: string;
  body: string;
  entity_type: string | null;
  entity_id: string | null;
  event_key?: string | null;
  is_read: boolean;
  read_at?: string | null;
  scheduled_for: string | null;
  created_at: string;
  updated_at: string;
  sync_status: SyncStatus;
}

export interface SyncOutboxItem {
  id: string;
  business_id: string;
  table_name: string;
  record_id: string;
  operation: 'upsert' | 'delete';
  payload: string;
  idempotency_key: string;
  attempts: number;
  last_error: string | null;
  next_retry_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DashboardSummary {
  todaySales: number;
  todayInvoices: number;
  todayGrossProfit: number;
  todayProfit: number;
  todayExpenses: number;
  todayCashCollection: number;
  todayUpiCollection: number;
  todayCardCollection: number;
  todayBankCollection: number;
  todayCreditSales: number;
  todayCreditCollected: number;
  totalExpenses: number;
  totalPurchases: number;
  pendingCustomerPayments: number;
  pendingSupplierPayments: number;
  totalProducts: number;
  lowStockProducts: number;
  outOfStockProducts: number;
  expiringProducts: number;
  monthlySales: number;
  monthlyProfit: number;
  monthlyExpenses: number;
  salesSeries: { label: string; date: string; amount: number }[];
  recentTransactions: {
    id: string;
    kind: 'sale' | 'purchase' | 'expense';
    title: string;
    subtitle: string;
    amount: number;
    date: string;
    status: string;
  }[];
}

// ============================================================================
// SUPER ADMIN, LICENSING, PAYMENTS, CENTRALIZED UPDATES & ROLES
// ============================================================================

export type PlatformRole = 'super_admin' | 'salesman' | 'shopkeeper';

export type ShopRegistrationStatus =
  | 'pending'
  | 'info_requested'
  | 'approved'
  | 'rejected';

export type DuplicateCheckStatus = 'clear' | 'possible_match' | 'exact_match';

export type LicenseStatus =
  | 'trial'
  | 'pending_payment'
  | 'active'
  | 'expiring_soon'
  | 'expired'
  | 'suspended'
  | 'rejected';

export type PaymentOrderStatus =
  | 'pending'
  | 'under_review'
  | 'verified'
  | 'rejected'
  | 'info_requested';

export type AppUpdateType = 'optional' | 'mandatory';

export type AppReleaseChannel = 'apk' | 'ota';

export type AppReleaseStatus =
  | 'draft'
  | 'published'
  | 'disabled'
  | 'deprecated'
  | 'rolled_back';

export type SupportTicketStatus = 'pending' | 'replied' | 'resolved';

export interface AdminProfileRecord {
  id: string;
  user_id: string | null;
  email: string;
  full_name: string;
  role: PlatformRole;
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SalesmanRecord {
  id: string;
  user_id: string | null;
  name: string;
  phone: string;
  email: string | null;
  territory: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface PricingPlanRecord {
  id: string;
  code: '1m' | '3m' | '6m' | '1y';
  name: string;
  duration_days: number;
  price_inr: number;
  is_active: boolean;
  sort_order: number;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ShopRecord {
  id: string;
  shop_code: string;
  business_id: string | null;
  owner_user_id: string | null;
  shop_name: string;
  owner_name: string;
  phone: string;
  email: string | null;
  category: string;
  address: string | null;
  gstin: string | null;
  registered_by_id: string | null;
  registered_by_name: string | null;
  registered_by_role: 'self' | 'salesman' | 'super_admin';
  registration_date: string;
  account_status: 'active' | 'suspended';
  login_status: 'active' | 'locked';
  trial_started_at: string | null;
  trial_expires_at: string | null;
  device_fingerprint: string | null;
  sync_status?: SyncStatus;
  sync_error?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ShopRegistrationRecord {
  id: string;
  registration_code: string;
  shop_id: string;
  shop_name: string;
  owner_name: string;
  phone: string;
  email: string | null;
  category: string;
  address: string | null;
  gstin: string | null;
  registered_by_id: string | null;
  registered_by_name: string | null;
  registered_by_role: 'self' | 'salesman' | 'super_admin';
  duplicate_check_status: DuplicateCheckStatus;
  duplicate_match_notes: string | null;
  matched_shop_ids_json: string | null;
  status: ShopRegistrationStatus;
  info_request_message: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  rejection_reason: string | null;
  sync_status?: SyncStatus;
  sync_error?: string | null;
  created_at: string;
  updated_at: string;
}

export interface LicenseRecord {
  id: string;
  license_code: string;
  shop_id: string;
  plan_id: string | null;
  plan_name: string;
  duration_days: number;
  amount_paid: number;
  start_date: string;
  expiry_date: string;
  status: LicenseStatus;
  payment_order_id: string | null;
  payment_reference: string | null;
  activated_by: string | null;
  activated_at: string | null;
  suspended_reason: string | null;
  created_at: string;
  updated_at: string;
}

export type PaymentOrderSyncValidationStatus =
  | 'validated'
  | 'awaiting_server_validation'
  | 'price_mismatch_confirmation_required'
  | 'synced';

export interface PaymentOrderRecord {
  id: string;
  order_id: string;
  shop_id: string;
  shop_name: string;
  customer_name: string;
  phone: string;
  plan_id: string;
  plan_name: string;
  plan_duration_days: number;
  expected_amount: number;
  submitted_amount: number;
  merchant_upi_id: string;
  utr_number: string | null;
  normalized_utr: string | null;
  payment_date: string | null;
  payment_time: string | null;
  payer_details: string | null;
  screenshot_uri: string | null;
  payment_status: PaymentOrderStatus;
  is_renewal: boolean;
  verified_by: string | null;
  verified_at: string | null;
  rejection_reason: string | null;
  info_request_note: string | null;
  sync_validation_status?: PaymentOrderSyncValidationStatus;
  server_expected_amount?: number | null;
  price_change_note?: string | null;
  sync_status?: SyncStatus;
  created_at: string;
  updated_at: string;
}

export interface PaymentVerificationRecord {
  id: string;
  payment_order_id: string;
  order_id: string;
  shop_id: string;
  utr_number: string | null;
  submitted_amount: number;
  expected_amount: number;
  outcome: 'verified' | 'rejected' | 'info_requested' | 'duplicate_blocked';
  notes: string | null;
  admin_id: string;
  created_at: string;
}

export interface LicenseRenewalRecord {
  id: string;
  shop_id: string;
  license_id: string;
  payment_order_id: string | null;
  plan_name: string;
  duration_days: number;
  amount_paid: number;
  previous_expiry_date: string | null;
  new_start_date: string;
  new_expiry_date: string;
  renewal_mode: 'active_stack' | 'expired_restart' | 'manual_extension' | 'initial_activation';
  reason: string | null;
  approved_by: string;
  created_at: string;
}

export interface AppReleaseRecord {
  id: string;
  version: string;
  min_supported_version: string;
  runtime_version: string;
  release_channel: AppReleaseChannel;
  ota_channel: 'development' | 'preview' | 'production' | null;
  update_type: AppUpdateType;
  apk_url: string | null;
  apk_size_label: string | null;
  apk_sha256: string | null;
  requires_native_apk: boolean;
  release_notes: string;
  status: AppReleaseStatus;
  is_current_active: boolean;
  published_by: string;
  published_at: string;
  disabled_at: string | null;
  rolled_back_from_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface SupportTicketRecord {
  id: string;
  ticket_code: string;
  shop_id: string;
  shop_name: string;
  customer_name: string;
  phone: string;
  category: string;
  message: string;
  status: SupportTicketStatus;
  admin_reply: string | null;
  replied_by: string | null;
  replied_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AdminActivityLogRecord {
  id: string;
  action: string;
  admin_id: string;
  admin_label: string;
  target_type: 'shop' | 'registration' | 'payment_order' | 'license' | 'pricing_plan' | 'app_release' | 'support_ticket' | 'auth';
  target_id: string;
  previous_value: string | null;
  new_value: string | null;
  reason: string | null;
  created_at: string;
}
