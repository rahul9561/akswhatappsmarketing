// GET /api/plans — public pricing catalog for the /pricing page.
// Deliberately unauthenticated (plans_select allows anon + authenticated
// reads of active plans) so a visitor evaluating wacrm can see pricing
// before signing up. Only is_active rows are exposed; is_public
// filtering (hide legacy/grandfathered plans from new signups while
// existing subscribers keep them) happens here in the app layer.

import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export async function GET() {
  // Anon client is enough — plans_select is granted to the `anon`
  // role directly, no session needed. Using the public client (not
  // the service role) keeps this route unable to see anything RLS
  // wouldn't already allow a logged-out visitor to see.
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  );

  const { data, error } = await supabase
    .from('plans')
    .select(
      'id, slug, name, description, price_monthly, price_yearly, currency, features, limits, is_public, sort_order',
    )
    .eq('is_active', true)
    .eq('is_public', true)
    .order('sort_order', { ascending: true });

  if (error) {
    console.error('[GET /api/plans] fetch error:', error);
    return NextResponse.json({ error: 'Failed to load plans' }, { status: 500 });
  }

  return NextResponse.json({ plans: data ?? [] });
}
