import { createClient, type SupabaseClient } from '@supabase/supabase-js'

// Lazy, shared service-role client for billing. Mirrors
// src/lib/flows/admin-client.ts / src/lib/automations/admin-client.ts —
// same shape so anyone reading any of them picks up the convention
// immediately. Used by the checkout route, the payment-provider
// webhook, and admin billing endpoints — every place that writes
// subscriptions/payments/invoices, since those tables have no client
// write RLS policies by design.
let _adminClient: SupabaseClient | null = null

export function supabaseAdmin(): SupabaseClient {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
  }
  return _adminClient
}
