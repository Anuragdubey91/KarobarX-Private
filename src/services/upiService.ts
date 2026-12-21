import QRCode from 'qrcode';
import { getSupabase } from '@/services/supabase';
import type { Business, BusinessSettings } from '@/types/database';

export const UPI_VERIFY_ENDPOINT = process.env.EXPO_PUBLIC_UPI_VERIFY_ENDPOINT?.trim() || '';

const UPI_VPA_REGEX = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/;

export function isDisallowedCentralUpiId(vpa: string | null | undefined): boolean {
  const clean = (vpa ?? '').trim().toLowerCase();
  if (!clean) return false;
  return clean.startsWith('karobarx@') || clean === 'pay@karobarx';
}

export function isValidUpiVpa(vpa: string | null | undefined): boolean {
  const clean = (vpa ?? '').trim();
  if (!clean || isDisallowedCentralUpiId(clean)) return false;
  return UPI_VPA_REGEX.test(clean);
}

/**
 * Ensures the active business has its own bank-linked UPI ID (never a shared KarobarX VPA).
 */
export function assertMerchantUpiConfigured(business: Business | null | undefined): string {
  if (!business) {
    throw new Error('Select a business before accepting UPI payments.');
  }
  const vpa = business.upi_id?.trim() ?? '';
  if (!vpa) {
    throw new Error(
      `No UPI ID is configured for ${business.name}. Set your own UPI ID under Settings > Payment & UPI Settings.`,
    );
  }
  if (isDisallowedCentralUpiId(vpa)) {
    throw new Error('Central/shared KarobarX UPI IDs are prohibited. Enter your own merchant UPI ID.');
  }
  if (!isValidUpiVpa(vpa)) {
    throw new Error(`Invalid merchant UPI ID "${vpa}". Use format name@bank.`);
  }
  return vpa;
}

/**
 * Generates an NPCI-compatible alphanumeric transaction reference (max 35 chars).
 */
export function generateUpiTransactionRef(invoiceHint?: string | null): string {
  const cleanHint = (invoiceHint || 'INV')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase()
    .slice(0, 14);
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `KX${cleanHint}${stamp}${rand}`.slice(0, 35);
}

export interface BuildUpiUriParams {
  business: Business;
  settings?: BusinessSettings | null;
  amount: number;
  transactionRef: string;
  note?: string;
}

/**
 * Builds an NPCI dynamic-amount UPI payment URI targeting ONLY the selected business's UPI ID.
 * Funds settle directly into the merchant bank account linked to `business.upi_id`.
 */
export function buildMerchantUpiUri(params: BuildUpiUriParams): string {
  const upiId = assertMerchantUpiConfigured(params.business);
  if (!Number.isFinite(params.amount) || params.amount <= 0) {
    throw new Error('UPI QR amount must be greater than zero.');
  }

  const merchantName = (
    params.settings?.upi_merchant_name?.trim() ||
    params.business.name ||
    'Merchant'
  ).slice(0, 50);
  const ref = params.transactionRef.replace(/[^A-Za-z0-9.\-_]/g, '').slice(0, 35);
  const amountStr = params.amount.toFixed(2);
  const currency = params.business.currency || 'INR';
  const note = (params.note?.trim() || `Invoice ${ref}`).slice(0, 50);

  const query = new URLSearchParams({
    pa: upiId,
    pn: merchantName,
    tr: ref,
    tn: note,
    am: amountStr,
    cu: currency,
    mode: '02',
  });

  // Replace '+' with '%20' for strict compatibility across Indian UPI apps (GPay, PhonePe, Paytm, BHIM)
  return `upi://pay?${query.toString().replace(/\+/g, '%20')}`;
}

export interface UpiQrMatrix {
  size: number;
  modules: boolean[];
}

export function buildUpiQrMatrix(upiUri: string): UpiQrMatrix {
  const qr = QRCode.create(upiUri, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const raw = qr.modules.data;
  const modules: boolean[] = new Array(size * size);
  for (let i = 0; i < size * size; i += 1) {
    modules[i] = Boolean(raw[i]);
  }
  return { size, modules };
}

export interface GatewayVerifyResult {
  available: boolean;
  verified: boolean;
  status: 'verified' | 'pending' | 'failed';
  utr?: string;
  message: string;
}

/**
 * Queries an authorized merchant-owned verification endpoint if configured.
 * Never fabricates bank verification when no authorized endpoint is configured.
 */
export function isSafeUpiVerifyEndpoint(rawUrl: string | null | undefined): boolean {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '10.0.2.2';
    if (parsed.protocol === 'https:') {
      return Boolean(host);
    }
    if (parsed.protocol === 'http:' && isLocalHost) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function checkMerchantGatewayVerification(params: {
  businessId: string;
  upiVpa: string;
  transactionRef: string;
  amount: number;
}): Promise<GatewayVerifyResult> {
  if (!UPI_VERIFY_ENDPOINT) {
    return {
      available: false,
      verified: false,
      status: 'pending',
      message:
        'Automatic bank/gateway verification is not configured for this shop. Scanning a standard UPI QR does not confirm payment automatically — keep payment Pending or verify receipt in your bank/UPI app before manual confirmation.',
    };
  }

  if (!isSafeUpiVerifyEndpoint(UPI_VERIFY_ENDPOINT)) {
    return {
      available: false,
      verified: false,
      status: 'pending',
      message:
        'Automatic verification endpoint rejected: HTTPS is required for merchant verification requests.',
    };
  }

  const supabase = getSupabase();
  let token = '';
  if (supabase) {
    const { data } = await supabase.auth.getSession();
    token = data.session?.access_token ?? '';
  }

  if (!token) {
    return {
      available: false,
      verified: false,
      status: 'pending',
      message:
        'Active cloud session required for automatic merchant verification. Keep payment Pending or verify manually from your bank/UPI app.',
    };
  }

  try {
    const res = await fetch(UPI_VERIFY_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        businessId: params.businessId,
        upiVpa: params.upiVpa,
        transactionRef: params.transactionRef,
        amount: Number(params.amount.toFixed(2)),
      }),
    });
    const data = (await res.json()) as Partial<GatewayVerifyResult>;
    if (res.ok && data.verified === true && data.utr && data.utr.trim().length >= 4) {
      return {
        available: true,
        verified: true,
        status: 'verified',
        utr: data.utr.trim(),
        message: data.message || `Verified by merchant gateway (UTR: ${data.utr.trim()})`,
      };
    }
    return {
      available: true,
      verified: false,
      status: data.status === 'failed' ? 'failed' : 'pending',
      message:
        data.message ||
        'Payment is still pending confirmation at your bank. Do not mark paid until settled.',
    };
  } catch {
    return {
      available: false,
      verified: false,
      status: 'pending',
      message:
        'Unable to reach verification gateway offline/currently. Payment remains Pending until verified.',
    };
  }
}
