// Supabase Edge Function: auth-rate-guard
// Status: PENDING SUPABASE CONFIGURATION (deploy with `supabase functions deploy auth-rate-guard`)
// Server-side rate limiting & abuse guard for login, OTP/signup, password reset, registration, and UTR submission.

// @ts-nocheck
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const ACTION_LIMITS: Record<string, { maxAttempts: number; windowSeconds: number; blockSeconds: number }> = {
  auth_login: { maxAttempts: 6, windowSeconds: 600, blockSeconds: 180 },
  otp_request: { maxAttempts: 4, windowSeconds: 900, blockSeconds: 300 },
  password_reset: { maxAttempts: 4, windowSeconds: 900, blockSeconds: 300 },
  admin_login: { maxAttempts: 5, windowSeconds: 600, blockSeconds: 300 },
  registration: { maxAttempts: 5, windowSeconds: 1800, blockSeconds: 300 },
  payment_order: { maxAttempts: 10, windowSeconds: 600, blockSeconds: 60 },
  utr_submission: { maxAttempts: 6, windowSeconds: 600, blockSeconds: 120 },
};

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
    if (!supabaseUrl || !supabaseAnonKey) {
      return new Response(JSON.stringify({ error: 'Service temporarily unavailable.' }), {
        status: 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const body = await req.json();
    const action = typeof body?.action === 'string' ? body.action.trim() : '';
    const policy = ACTION_LIMITS[action];
    if (!policy) {
      return new Response(JSON.stringify({ error: 'Unsupported action.' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const callerIp = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    const rawSubject = typeof body?.subject === 'string' ? body.subject.trim() : callerIp;
    const subject = `${rawSubject}:${callerIp}`.slice(0, 120);

    const authHeader = req.headers.get('Authorization');
    const client = createClient(
      supabaseUrl,
      supabaseAnonKey,
      authHeader ? { global: { headers: { Authorization: authHeader } } } : undefined,
    );

    const { data, error } = await client.rpc('check_and_consume_rate_limit', {
      p_action: action,
      p_subject: subject,
      p_max_attempts: policy.maxAttempts,
      p_window_seconds: policy.windowSeconds,
      p_block_seconds: policy.blockSeconds,
    });

    if (error) {
      return new Response(JSON.stringify({ error: 'Unable to validate request rate limit.' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (data?.allowed === false) {
      return new Response(
        JSON.stringify({
          allowed: false,
          retryAfterSeconds: data.retry_after_seconds,
          error: `Too many requests. Please try again in ${data.retry_after_seconds} seconds.`,
        }),
        {
          status: 429,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'Retry-After': String(data.retry_after_seconds ?? policy.blockSeconds),
          },
        },
      );
    }

    return new Response(JSON.stringify({ allowed: true, remaining: data?.remaining ?? 0 }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid request.' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
