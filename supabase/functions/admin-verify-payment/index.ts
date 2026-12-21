// Supabase Edge Function: admin-verify-payment
// Status: PENDING SUPABASE CONFIGURATION (deploy with `supabase functions deploy admin-verify-payment`)
// Enforces super_admin JWT authorization BEFORE rate limiting and atomic PostgreSQL verification RPC.

// @ts-nocheck
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { parseJsonBodyWithLimit } from '../_shared/security.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const authHeader = req.headers.get('Authorization');

    if (!supabaseUrl || !supabaseAnonKey || !serviceRoleKey || !authHeader) {
      return new Response(
        JSON.stringify({ error: 'Unauthorized or Supabase environment missing.' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      );
    }

    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      db: { schema: 'public' },
      global: { headers: { Authorization: authHeader } },
    });

    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData?.user) {
      return new Response(JSON.stringify({ error: 'Invalid or expired session.' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Verify Super Admin role BEFORE consuming admin rate-limit bucket (SEC-L3)
    const { data: adminProfile, error: profileErr } = await userClient
      .from('admin_profiles')
      .select('id, role, is_active')
      .eq('user_id', userData.user.id)
      .eq('role', 'super_admin')
      .eq('is_active', true)
      .maybeSingle();

    if (profileErr || !adminProfile) {
      return new Response(JSON.stringify({ error: 'Forbidden: Super Admin access required.' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
      db: { schema: 'public' },
    });
    const { data: rl, error: rlErr } = await serviceClient.rpc('check_and_consume_rate_limit', {
      p_action: 'license_activation',
      p_subject: userData.user.id,
      p_max_attempts: 15,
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
        JSON.stringify({
          error: `Rate limit exceeded. Try again in ${rl.retry_after_seconds ?? 60} seconds.`,
        }),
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

    const bodyCheck = await parseJsonBodyWithLimit<{ action?: unknown; paymentOrderId?: unknown }>(req, 16384);
    if (!bodyCheck.ok) {
      return new Response(JSON.stringify({ error: bodyCheck.error }), {
        status: bodyCheck.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const body = bodyCheck.data;
    if (
      body.action === 'approve_and_activate' &&
      typeof body.paymentOrderId === 'string' &&
      UUID_REGEX.test(body.paymentOrderId.trim())
    ) {
      const { data, error } = await userClient.rpc('approve_payment_order_and_activate_license', {
        p_payment_order_id: body.paymentOrderId.trim(),
        p_admin_id: userData.user.id,
      });
      if (error) {
        return new Response(
          JSON.stringify({ error: 'Payment approval failed validation checks.' }),
          {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: data }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: 'Invalid request payload.' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch {
    return new Response(JSON.stringify({ error: 'Internal verification error.' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
