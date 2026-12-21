// Supabase Edge Function: verify-upi-payment
// Deploy with: supabase functions deploy verify-upi-payment
// Optional server secrets:
//   supabase secrets set MERCHANT_UPI_STATUS_API_URL=https://...
//   supabase secrets set MERCHANT_UPI_API_KEY=...
//   supabase secrets set UPI_GATEWAY_WEBHOOK_SECRET=...
// NEVER store gateway API keys or webhook secrets in the mobile app.

// @ts-nocheck
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  extractTrustedClientIp,
  parseJsonBodyWithLimit,
  verifySignedWebhookRequest,
} from '../_shared/security.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-upi-signature, x-upi-timestamp, x-upi-nonce',
};

interface VerifyRequestBody {
  businessId: string;
  upiVpa: string;
  transactionRef: string;
  amount: number;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 32768;

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed.' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const webhookSecret = Deno.env.get('UPI_GATEWAY_WEBHOOK_SECRET') ?? '';
    const gatewayStatusUrl = Deno.env.get('MERCHANT_UPI_STATUS_API_URL') ?? '';
    const gatewayApiKey = Deno.env.get('MERCHANT_UPI_API_KEY') ?? '';

    if (!supabaseUrl || !supabaseAnonKey || !serviceRoleKey) {
      return new Response(JSON.stringify({ error: 'Service temporarily unavailable.' }), {
        status: 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
      db: { schema: 'public' },
    });
    const callerIp = extractTrustedClientIp(req.headers);

    // 1. Optional signed gateway webhook callback validation (rate-limited + constant-time HMAC + timestamp/nonce replay guard)
    const incomingSig = req.headers.get('x-upi-signature');
    if (incomingSig) {
      if (!webhookSecret) {
        return new Response(JSON.stringify({ error: 'Webhook secret not configured.' }), {
          status: 503,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const { data: whRl, error: whRlErr } = await serviceClient.rpc('check_and_consume_rate_limit', {
        p_action: 'upi_verify',
        p_subject: `webhook:${callerIp}`,
        p_max_attempts: 20,
        p_window_seconds: 300,
        p_block_seconds: 60,
      });
      if (whRlErr) {
        return new Response(JSON.stringify({ error: 'Rate limit service temporarily unavailable.' }), {
          status: 503,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      if (whRl && whRl.allowed === false) {
        return new Response(
          JSON.stringify({ error: `Rate limit exceeded. Retry after ${whRl.retry_after_seconds ?? 60}s.` }),
          {
            status: 429,
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json',
              'Retry-After': String(whRl.retry_after_seconds ?? 60),
            },
          },
        );
      }

      const parsedBody = await parseJsonBodyWithLimit<{ status?: unknown; transactionRef?: unknown; utr?: unknown }>(
        req,
        MAX_BODY_BYTES,
      );
      if (!parsedBody.ok) {
        return new Response(JSON.stringify({ error: parsedBody.error }), {
          status: parsedBody.status,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const sigResult = await verifySignedWebhookRequest({
        secret: webhookSecret,
        rawBody: parsedBody.rawText,
        signatureHex: incomingSig,
        timestampHeader: req.headers.get('x-upi-timestamp'),
        nonceHeader: req.headers.get('x-upi-nonce'),
        maxSkewSeconds: 300,
      });
      if (!sigResult.valid || !sigResult.replaySubject) {
        return new Response(JSON.stringify({ error: 'Invalid or expired webhook signature.' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      const { error: replayErr } = await serviceClient.from('webhook_replay_nonces').insert({
        nonce_key: sigResult.replaySubject,
        expires_at: expiresAt,
      });
      if (replayErr) {
        if (replayErr.code === '23505') {
          return new Response(JSON.stringify({ error: 'Duplicate webhook delivery rejected.' }), {
            status: 409,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: 'Webhook replay verification unavailable.' }), {
          status: 503,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const event = parsedBody.data;
      const utr = typeof event.utr === 'string' ? event.utr.trim() : undefined;
      const statusStr = typeof event.status === 'string' ? event.status : '';
      return new Response(
        JSON.stringify({
          available: true,
          verified: statusStr === 'SUCCESS' && Boolean(utr && utr.length >= 4),
          status: statusStr === 'SUCCESS' ? 'verified' : statusStr === 'FAILED' ? 'failed' : 'pending',
          utr,
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    // 2. Authenticated shopkeeper check
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'Missing Authorization header.' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      db: { schema: 'public' },
      global: { headers: { Authorization: authHeader } },
    });

    const { data: userData, error: userError } = await supabase.auth.getUser();
    if (userError || !userData?.user) {
      return new Response(JSON.stringify({ error: 'Unauthorized.' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { data: rl, error: rlErr } = await serviceClient.rpc('check_and_consume_rate_limit', {
      p_action: 'upi_verify',
      p_subject: userData.user.id,
      p_max_attempts: 20,
      p_window_seconds: 300,
      p_block_seconds: 60,
    });
    if (rlErr) {
      return new Response(JSON.stringify({ error: 'Rate limit service temporarily unavailable.' }), {
        status: 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    if (rl && rl.allowed === false) {
      return new Response(
        JSON.stringify({ error: `Rate limit exceeded. Retry after ${rl.retry_after_seconds ?? 60}s.` }),
        {
          status: 429,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'Retry-After': String(rl.retry_after_seconds ?? 60),
          },
        },
      );
    }

    const parsedReq = await parseJsonBodyWithLimit<VerifyRequestBody>(req, MAX_BODY_BYTES);
    if (!parsedReq.ok) {
      return new Response(JSON.stringify({ error: parsedReq.error }), {
        status: parsedReq.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const body = parsedReq.data;
    if (
      typeof body.businessId !== 'string' ||
      !UUID_REGEX.test(body.businessId.trim()) ||
      typeof body.upiVpa !== 'string' ||
      !body.upiVpa.trim() ||
      typeof body.transactionRef !== 'string' ||
      !body.transactionRef.trim() ||
      typeof body.amount !== 'number' ||
      !Number.isFinite(body.amount) ||
      body.amount <= 0
    ) {
      return new Response(JSON.stringify({ error: 'Invalid or missing payment fields.' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Verify ownership + VPA belongs exclusively to this business
    const { data: biz, error: bizErr } = await supabase
      .from('businesses')
      .select('id, upi_id, owner_id')
      .eq('id', body.businessId.trim())
      .eq('owner_id', userData.user.id)
      .single();

    if (bizErr || !biz) {
      return new Response(JSON.stringify({ error: 'Forbidden business access.' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if ((biz.upi_id ?? '').trim().toLowerCase() !== body.upiVpa.trim().toLowerCase()) {
      return new Response(
        JSON.stringify({
          available: true,
          verified: false,
          status: 'failed',
          message: 'UPI VPA mismatch against registered business UPI ID.',
        }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    if (!gatewayStatusUrl || !gatewayStatusUrl.startsWith('https://') || !gatewayApiKey) {
      return new Response(
        JSON.stringify({
          available: false,
          verified: false,
          status: 'pending',
          message:
            'Automatic merchant UPI verification provider is not configured on the server. Keep payment Pending or reconcile manually with UTR.',
        }),
        { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    const gwRes = await fetch(gatewayStatusUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${gatewayApiKey}`,
      },
      body: JSON.stringify({
        upiVpa: biz.upi_id,
        transactionRef: body.transactionRef.trim(),
        amount: Number(body.amount.toFixed(2)),
      }),
    });

    const gwData = (await gwRes.json().catch(() => ({}))) as {
      paid?: boolean;
      status?: string;
      amount?: number;
      utr?: string;
      message?: string;
    };

    const amountMatches =
      typeof gwData.amount !== 'number' ||
      Math.abs(gwData.amount - Number(body.amount.toFixed(2))) < 0.01;
    const isVerified = Boolean(
      gwRes.ok && gwData.paid === true && amountMatches && gwData.utr && gwData.utr.trim().length >= 4,
    );

    return new Response(
      JSON.stringify({
        available: true,
        verified: isVerified,
        status: isVerified ? 'verified' : gwData.status === 'FAILED' ? 'failed' : 'pending',
        utr: isVerified ? gwData.utr?.trim() : undefined,
        message: gwData.message || (isVerified ? 'Payment verified' : 'Awaiting settlement'),
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  } catch {
    return new Response(
      JSON.stringify({ error: 'Verification error.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }
});
