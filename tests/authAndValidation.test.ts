import {
  businessSetupSchema,
  expenseSchema,
  khataEntrySchema,
  loginSchema,
  partySchema,
  productSchema,
  signupSchema,
} from '@/features/validation/schemas';

describe('Authentication & Input Validation Schemas', () => {
  it('validates login credentials', () => {
    expect(loginSchema.safeParse({ email: 'owner@shop.in', password: 'secret12' }).success).toBe(true);
    expect(loginSchema.safeParse({ email: 'bad-email', password: '123' }).success).toBe(false);
  });

  it('enforces matching password confirmation on signup', () => {
    const mismatch = signupSchema.safeParse({
      fullName: 'Ramesh',
      email: 'ramesh@shop.in',
      password: 'password1',
      confirmPassword: 'password2',
    });
    expect(mismatch.success).toBe(false);

    const valid = signupSchema.safeParse({
      fullName: 'Ramesh',
      email: 'ramesh@shop.in',
      phone: '9876543210',
      password: 'password1',
      confirmPassword: 'password1',
    });
    expect(valid.success).toBe(true);
  });

  it('validates GSTIN format during business setup', () => {
    const badGstin = businessSetupSchema.safeParse({
      name: 'Ramesh Store',
      owner_name: 'Ramesh',
      category: 'Kirana & Grocery',
      phone: '9876543210',
      gstin: 'INVALID123',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'KX',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
    });
    expect(badGstin.success).toBe(false);

    const goodGstin = businessSetupSchema.safeParse({
      name: 'Ramesh Store',
      owner_name: 'Ramesh',
      category: 'Kirana & Grocery',
      phone: '9876543210',
      gstin: '27AAPFU0939F1ZV',
      currency: 'INR',
      financial_year: '2026-2027',
      invoice_prefix: 'KX',
      gst_enabled: true,
      default_gst_rate: 18,
      allow_negative_stock: false,
    });
    expect(goodGstin.success).toBe(true);
  });

  it('rejects negative product prices and invalid expenses/khata amounts', () => {
    expect(
      productSchema.safeParse({
        name: 'Item',
        category_name: 'General',
        unit: 'pcs',
        purchase_price: -10,
        selling_price: 20,
        gst_rate: 5,
        opening_stock: 10,
        min_stock_level: 2,
      }).success,
    ).toBe(false);

    expect(
      expenseSchema.safeParse({
        category_name: 'Rent',
        description: 'Shop Rent',
        amount: 0,
        payment_method: 'cash',
        expense_date: new Date().toISOString(),
      }).success,
    ).toBe(false);

    expect(
      khataEntrySchema.safeParse({
        entry_type: 'jama',
        amount: -50,
        entry_date: new Date().toISOString(),
      }).success,
    ).toBe(false);

    expect(partySchema.safeParse({ name: 'Suresh Traders', phone: '9811223344' }).success).toBe(true);
  });
});
