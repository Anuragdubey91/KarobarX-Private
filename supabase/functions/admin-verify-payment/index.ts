// Supabase Edge Function: admin-verify-payment
// Status: PENDING SUPABASE CONFIGURATION (deploy with `supabase functions deploy admin-verify-payment`)
// Enforces super_admin JWT authorization + server-side rate limiting before atomic PostgreSQL verification RPC.

// @ts-nocheck
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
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
      global: { headers: { Authorization: authHeader } },
    });

    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData?.user) {
      return new Response(JSON.stringify({ error: 'Invalid or expired session.' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Server-side rate limit check via trusted service_role client
    const serviceClient = createClient(supabaseUrl, serviceRoleKey);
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

    const { data: adminProfile } = await userClient
      .from('admin_profiles')
      .select('id, role, is_active')
      .eq('user_id', userData.user.id)
      .eq('role', 'super_admin')
      .eq('is_active', true)
      .maybeSingle();

    if (!adminProfile) {
      return new Response(JSON.stringify({ error: 'Forbidden: Super Admin access required.' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const body = await req.json();
    if (body?.action === 'approve_and_activate' && typeof body?.paymentOrderId === 'string') {
      const { data, error } = await userClient.rpc('approve_payment_order_and_activate_license', {
        p_payment_order_id: body.paymentOrderId,
        p_admin_id: userData.user.id,
      });
      if (error) {
        return new Response(JSON.stringify({ error: error.message }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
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
