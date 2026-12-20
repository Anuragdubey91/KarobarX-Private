// Supabase Edge Function: verify-upi-payment
// Deploy with: supabase functions deploy verify-upi-payment
// Optional server secrets:
//   supabase secrets set MERCHANT_UPI_STATUS_API_URL=https://...
//   supabase secrets set MERCHANT_UPI_API_KEY=...
//   supabase secrets set UPI_GATEWAY_WEBHOOK_SECRET=...
// NEVER store gateway API keys or webhook secrets in the mobile app.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-upi-signature',
};

interface VerifyRequestBody {
  businessId: string;
  upiVpa: string;
  transactionRef: string;
  amount: number;
}

async function verifyHmacSignature(
  secret: string,
  payload: string,
  signatureHex: string | null,
): Promise<boolean> {
  if (!signatureHex) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  const computed = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return computed.toLowerCase() === signatureHex.trim().toLowerCase();
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const webhookSecret = Deno.env.get('UPI_GATEWAY_WEBHOOK_SECRET') ?? '';
    const gatewayStatusUrl = Deno.env.get('MERCHANT_UPI_STATUS_API_URL') ?? '';
    const gatewayApiKey = Deno.env.get('MERCHANT_UPI_API_KEY') ?? '';

    // 1. Optional signed gateway webhook callback validation
    const incomingSig = req.headers.get('x-upi-signature');
    if (incomingSig) {
      const rawBody = await req.text();
      if (!webhookSecret) {
        return new Response(JSON.stringify({ error: 'Webhook secret not configured' }), {
          status: 503,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      const valid = await verifyHmacSignature(webhookSecret, rawBody, incomingSig);
      if (!valid) {
        return new Response(JSON.stringify({ error: 'Invalid webhook signature' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      const event = JSON.parse(rawBody) as { status?: string; transactionRef?: string; utr?: string };
      return new Response(
        JSON.stringify({
          available: true,
          verified: event.status === 'SUCCESS' && Boolean(event.utr),
          status: event.status === 'SUCCESS' ? 'verified' : event.status === 'FAILED' ? 'failed' : 'pending',
          utr: event.utr,
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    // 2. Authenticated shopkeeper check
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'Missing Authorization header' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: userData, error: userError } = await supabase.auth.getUser();
    if (userError || !userData?.user) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (!serviceRoleKey) {
      return new Response(JSON.stringify({ error: 'Service temporarily unavailable' }), {
        status: 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const serviceClient = createClient(supabaseUrl, serviceRoleKey);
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

    const body = (await req.json()) as VerifyRequestBody;
    if (!body.businessId || !body.upiVpa || !body.transactionRef || !(body.amount > 0)) {
      return new Response(JSON.stringify({ error: 'Missing required payment fields' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Verify ownership + VPA belongs exclusively to this business
    const { data: biz, error: bizErr } = await supabase
      .from('businesses')
      .select('id, upi_id, owner_id')
      .eq('id', body.businessId)
      .eq('owner_id', userData.user.id)
      .single();

    if (bizErr || !biz) {
      return new Response(JSON.stringify({ error: 'Forbidden business access' }), {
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

    if (!gatewayStatusUrl || !gatewayApiKey) {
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
        transactionRef: body.transactionRef,
        amount: Number(body.amount.toFixed(2)),
      }),
    });

    const gwData = (await gwRes.json()) as {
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
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : 'Verification error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }
});
