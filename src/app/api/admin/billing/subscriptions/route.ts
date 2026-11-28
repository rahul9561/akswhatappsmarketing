// GET /api/admin/billing/subscriptions — every company's subscription,
// for the /admin/billing dashboard table. Platform-admin only.

import { NextResponse } from 'next/server';

import { requirePlatformAdmin, toErrorResponse } from '@/lib/billing/admin';
import { supabaseAdmin } from '@/lib/billing/admin-client';

export async function GET() {
  try {
    await requirePlatformAdmin();
    const db = supabaseAdmin();

    const { data: subs, error } = await db
      .from('subscriptions')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(200);

    if (error) {
      console.error('[admin/billing/subscriptions] fetch error:', error);
      return NextResponse.json({ error: 'Failed to load subscriptions' }, { status: 500 });
    }

    const accountIds = [...new Set((subs ?? []).map((s) => s.account_id))];
    const planIds = [...new Set((subs ?? []).map((s) => s.plan_id))];

    const [{ data: accounts }, { data: plans }] = await Promise.all([
      accountIds.length
        ? db.from('accounts').select('id, name').in('id', accountIds)
        : Promise.resolve({ data: [] as { id: string; name: string }[] }),
      planIds.length
        ? db
            .from('plans')
            .select('id, name, slug, price_monthly, price_yearly, currency')
            .in('id', planIds)
        : Promise.resolve({
            data: [] as {
              id: string;
              name: string;
              slug: string;
              price_monthly: number;
              price_yearly: number;
              currency: string;
            }[],
          }),
    ]);

    const accountById = new Map((accounts ?? []).map((a) => [a.id, a]));
    const planById = new Map((plans ?? []).map((p) => [p.id, p]));

    const rows = (subs ?? []).map((s) => ({
      ...s,
      account: accountById.get(s.account_id) ?? null,
      plan: planById.get(s.plan_id) ?? null,
    }));

    return NextResponse.json({ subscriptions: rows });
  } catch (err) {
    return toErrorResponse(err);
  }
}
