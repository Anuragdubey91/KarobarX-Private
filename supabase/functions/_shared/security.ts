// Shared Edge Function Security Primitives (Deno & Jest-compatible Web Crypto APIs)

const IP_TOKEN_REGEX = /^(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3}|[0-9a-fA-F:]{2,45})$/;
const HEX_REGEX = /^[0-9a-f]+$/;

function sanitizeIpCandidate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || !IP_TOKEN_REGEX.test(trimmed)) return null;
  return trimmed.slice(0, 64);
}

/**
 * Extracts caller IP using verified gateway headers first, never trusting the
 * client-spoofable leftmost X-Forwarded-For entry.
 */
export function extractTrustedClientIp(headers: Pick<Headers, 'get'>): string {
  const cfIp = sanitizeIpCandidate(headers.get('cf-connecting-ip'));
  if (cfIp) return cfIp;

  const realIp = sanitizeIpCandidate(headers.get('x-real-ip'));
  if (realIp) return realIp;

  const envoyIp = sanitizeIpCandidate(headers.get('x-envoy-external-address'));
  if (envoyIp) return envoyIp;

  const xff = headers.get('x-forwarded-for');
  if (xff) {
    const parts = xff
      .split(',')
      .map((p) => sanitizeIpCandidate(p))
      .filter((p): p is string => Boolean(p));
    if (parts.length > 0) {
      // Rightmost entry is appended by the immediate reverse proxy rather than client headers
      return parts[parts.length - 1];
    }
  }

  return 'unknown';
}

export async function parseJsonBodyWithLimit<T extends Record<string, unknown>>(
  req: Pick<Request, 'headers' | 'text'>,
  maxBytes = 32768,
): Promise<{ ok: true; data: T; rawText: string } | { ok: false; status: number; error: string }> {
  const clHeader = req.headers.get('content-length');
  if (clHeader) {
    const parsedLen = Number(clHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return { ok: false, status: 413, error: 'Request payload too large.' };
    }
  }

  let rawText = '';
  try {
    rawText = await req.text();
  } catch {
    return { ok: false, status: 400, error: 'Unable to read request body.' };
  }

  const byteLen = new TextEncoder().encode(rawText).length;
  if (byteLen > maxBytes) {
    return { ok: false, status: 413, error: 'Request payload exceeds allowed size limit.' };
  }
  if (!rawText.trim()) {
    return { ok: false, status: 400, error: 'Request body must not be empty.' };
  }

  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
    }
    return { ok: true, data: parsed as T, rawText };
  } catch {
    return { ok: false, status: 400, error: 'Malformed JSON body.' };
  }
}

export function constantTimeEqualHex(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (!HEX_REGEX.test(normA) || !HEX_REGEX.test(normB)) return false;
  if (normA.length === 0 || normA.length % 2 !== 0 || normA.length !== normB.length) {
    return false;
  }

  let diff = 0;
  for (let i = 0; i < normA.length; i += 1) {
    diff |= normA.charCodeAt(i) ^ normB.charCodeAt(i);
  }
  return diff === 0;
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function computeHmacSha256Hex(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export interface SignedWebhookCheckResult {
  valid: boolean;
  reason?: string;
  replaySubject?: string;
  timestampMs?: number;
}

export function parseWebhookTimestampMs(rawTimestamp: string | null): number | null {
  if (!rawTimestamp) return null;
  const trimmed = rawTimestamp.trim();
  if (!trimmed) return null;
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    return trimmed.length <= 10 ? num * 1000 : num;
  }
  const isoMs = Date.parse(trimmed);
  return Number.isFinite(isoMs) ? isoMs : null;
}

export async function verifySignedWebhookRequest(params: {
  secret: string;
  rawBody: string;
  signatureHex: string | null;
  timestampHeader: string | null;
  nonceHeader?: string | null;
  maxSkewSeconds?: number;
  nowMs?: number;
}): Promise<SignedWebhookCheckResult> {
  const {
    secret,
    rawBody,
    signatureHex,
    timestampHeader,
    nonceHeader = null,
    maxSkewSeconds = 300,
    nowMs = Date.now(),
  } = params;

  if (!secret || !signatureHex) {
    return { valid: false, reason: 'Missing webhook signature or server secret.' };
  }

  const timestampMs = parseWebhookTimestampMs(timestampHeader);
  if (timestampMs === null) {
    return { valid: false, reason: 'Missing or invalid webhook timestamp.' };
  }

  const skewMs = Math.abs(nowMs - timestampMs);
  if (skewMs > maxSkewSeconds * 1000) {
    return { valid: false, reason: 'Webhook timestamp expired or outside allowed skew window.' };
  }

  const cleanNonce = nonceHeader?.trim() ?? '';
  if (!cleanNonce || !/^[A-Za-z0-9._:-]{8,128}$/.test(cleanNonce)) {
    return { valid: false, reason: 'Missing or invalid webhook nonce.' };
  }

  const signedPayload = `${timestampHeader?.trim()}.${cleanNonce}.${rawBody}`;
  const computedHex = await computeHmacSha256Hex(secret, signedPayload);
  if (!constantTimeEqualHex(computedHex, signatureHex)) {
    return { valid: false, reason: 'Invalid webhook signature.' };
  }

  const bodyDigest = await sha256Hex(rawBody);
  const replaySubject = `${cleanNonce}:${bodyDigest.slice(0, 24)}`.toLowerCase();
  return {
    valid: true,
    timestampMs,
    replaySubject,
  };
}
