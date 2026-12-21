import { z } from 'zod';
import { isDisallowedCentralUpiId } from '@/services/upiService';

export const loginSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
});

export const signupSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Enter your full name'),
    email: z.string().trim().email('Enter a valid email address'),
    phone: z
      .string()
      .trim()
      .optional()
      .refine((v) => !v || /^[0-9+\-\s]{8,15}$/.test(v), 'Enter a valid phone number'),
    password: z.string().min(6, 'Password must be at least 6 characters'),
    confirmPassword: z.string(),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  });

export const forgotPasswordSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
});

export const resetPasswordSchema = z
  .object({
    password: z.string().min(6, 'Password must be at least 6 characters'),
    confirmPassword: z.string(),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  });

export const businessSetupSchema = z.object({
  name: z.string().trim().min(2, 'Business name is required'),
  owner_name: z.string().trim().min(2, 'Owner name is required'),
  category: z.string().trim().min(2, 'Select a business category'),
  phone: z
    .string()
    .trim()
    .min(8, 'Valid phone number is required')
    .max(15, 'Phone number is too long'),
  email: z
    .string()
    .trim()
    .optional()
    .refine((v) => !v || z.string().email().safeParse(v).success, 'Enter a valid email'),
  address: z.string().trim().optional(),
  gstin: z
    .string()
    .trim()
    .optional()
    .refine(
      (v) => !v || /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/i.test(v),
      'Invalid GSTIN format (15 characters, e.g. 27AAPFU0939F1ZV)',
    ),
  currency: z.string().min(3),
  financial_year: z.string().min(4),
  invoice_prefix: z.string().trim().min(1, 'Invoice prefix required').max(8),
  gst_enabled: z.boolean(),
  default_gst_rate: z.number().min(0).max(100),
  allow_negative_stock: z.boolean(),
  invoice_footer: z.string().trim().optional(),
  upi_id: z
    .string()
    .trim()
    .optional()
    .refine(
      (v) => !v || /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/.test(v),
      'Enter a valid UPI ID (e.g. shopname@okicici)',
    )
    .refine(
      (v) => !v || !isDisallowedCentralUpiId(v),
      'Shared/central KarobarX UPI IDs are prohibited. Enter your own merchant UPI ID.',
    ),
  invoice_template: z.enum(['classic', 'modern', 'bold', 'minimal']).optional(),
  invoice_color: z.string().trim().optional(),
  invoice_paper_size: z.enum(['a4', 'a5', 'receipt']).optional(),
});

export const productSchema = z.object({
  name: z.string().trim().min(1, 'Product name is required'),
  sku: z.string().trim().optional(),
  barcode: z.string().trim().optional(),
  category_name: z.string().trim().min(1, 'Category is required'),
  unit: z.string().trim().min(1, 'Unit is required'),
  purchase_price: z.number().min(0, 'Purchase price cannot be negative'),
  selling_price: z.number().min(0, 'Selling price cannot be negative'),
  gst_rate: z.number().min(0).max(100),
  opening_stock: z.number().min(0, 'Opening stock cannot be negative'),
  min_stock_level: z.number().min(0, 'Minimum stock level cannot be negative'),
  expiry_date: z
    .string()
    .trim()
    .optional()
    .refine((v) => !v || /^\d{4}-\d{2}-\d{2}$/.test(v), 'Use YYYY-MM-DD expiry date format'),
  description: z.string().trim().optional(),
});

export const partySchema = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  phone: z
    .string()
    .trim()
    .optional()
    .refine((v) => !v || /^[0-9+\-\s]{8,15}$/.test(v), 'Enter a valid phone number'),
  email: z
    .string()
    .trim()
    .optional()
    .refine((v) => !v || z.string().email().safeParse(v).success, 'Enter a valid email'),
  address: z.string().trim().optional(),
  gstin: z.string().trim().optional(),
  notes: z.string().trim().optional(),
});

export const expenseSchema = z.object({
  category_name: z.string().trim().min(1, 'Category is required'),
  description: z.string().trim().min(1, 'Description is required'),
  amount: z.number().positive('Amount must be greater than zero'),
  payment_method: z.enum(['cash', 'upi', 'card', 'bank']),
  expense_date: z.string().min(1),
  notes: z.string().trim().optional(),
});

export const khataEntrySchema = z.object({
  entry_type: z.enum(['baaki', 'jama']),
  amount: z.number().positive('Amount must be greater than zero'),
  payment_method: z.string().optional(),
  entry_date: z.string().min(1),
  notes: z.string().trim().optional(),
});

export const quotationSchema = z.object({
  customer_name: z.string().trim().optional(),
  valid_until: z
    .string()
    .trim()
    .optional()
    .refine((v) => !v || /^\d{4}-\d{2}-\d{2}$/.test(v), 'Use YYYY-MM-DD date format'),
  notes: z.string().trim().optional(),
});

export const deliveryOrderSchema = z.object({
  customer_name: z.string().trim().min(1, 'Customer name is required'),
  customer_phone: z
    .string()
    .trim()
    .min(8, 'Valid phone number is required')
    .max(15, 'Phone number is too long'),
  delivery_address: z.string().trim().min(5, 'Delivery address is required'),
  delivery_charge: z.number().min(0, 'Delivery charge cannot be negative'),
  notes: z.string().trim().optional(),
});

export const staffMemberSchema = z.object({
  name: z.string().trim().min(2, 'Staff name is required'),
  phone: z
    .string()
    .trim()
    .optional()
    .refine((v) => !v || /^[0-9+\-\s]{8,15}$/.test(v), 'Enter a valid phone number'),
  role: z.enum(['manager', 'cashier']),
  pin: z
    .string()
    .trim()
    .regex(/^\d{4,6}$/, 'PIN must be 4 to 6 digits'),
});

export const paymentSettingsSchema = z.object({
  upi_id: z
    .string()
    .trim()
    .optional()
    .refine(
      (v) => !v || /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/.test(v),
      'Enter a valid UPI ID (VPA), e.g. shopname@okicici',
    )
    .refine(
      (v) => !v || !v.toLowerCase().startsWith('karobarx@'),
      'Use your own bank-linked merchant UPI ID, never a central KarobarX VPA.',
    ),
  upi_merchant_name: z.string().trim().min(2, 'Merchant payee name is required'),
  preferred_payment_method: z.enum(['cash', 'upi', 'card', 'bank', 'credit']),
  default_upi_option: z.enum(['dynamic_qr', 'upi_intent', 'manual_ref']),
});
