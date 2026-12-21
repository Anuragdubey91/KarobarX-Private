// Supabase Edge Function: check-app-update
// Status: PENDING SUPABASE CONFIGURATION (deploy with `supabase functions deploy check-app-update`)
// Rate-limited endpoint returning the active published KarobarX release manifest without exposing internal admin UUIDs.

// @ts-nocheck
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { extractTrustedClientIp } from '../_shared/security.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed.' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseAnonKey || !serviceRoleKey) {
      return new Response(JSON.stringify({ error: 'Service temporarily unavailable.' }), {
        status: 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
      db: { schema: 'public' },
    });
    const client = createClient(supabaseUrl, supabaseAnonKey, {
      db: { schema: 'public' },
    });
    const callerIp = extractTrustedClientIp(req.headers);
    const { data: rl, error: rlErr } = await serviceClient.rpc('check_and_consume_rate_limit', {
      p_action: 'app_update_check',
      p_subject: callerIp,
      p_max_attempts: 60,
      p_window_seconds: 600,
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
        JSON.stringify({ error: 'Too many update checks. Please retry shortly.' }),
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

    const { data, error } = await client
      .from('app_releases')
      .select('id, version, min_supported_version, runtime_version, release_channel, ota_channel, update_type, apk_url, apk_size_label, apk_sha256, requires_native_apk, release_notes, status, is_current_active, published_at')
      .eq('status', 'published')
      .eq('is_current_active', true)
      .order('published_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      return new Response(JSON.stringify({ error: 'Unable to query release manifest.' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ release: data ?? null }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch {
    return new Response(JSON.stringify({ error: 'Internal server error.' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
