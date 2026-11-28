// GET /api/billing/payments — this account's payment history.
// RLS (payments_select) already scopes rows to is_account_member, so
// this is a plain read through the RLS-scoped client — no service
// role needed, no risk of leaking another company's payments.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    const { data, error } = await ctx.supabase
      .from('payments')
      .select('id, amount, currency, status, method, paid_at, created_at, provider_payment_id')
      .eq('account_id', ctx.accountId)
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) {
      console.error('[GET /api/billing/payments] fetch error:', error);
      return NextResponse.json({ error: 'Failed to load payments' }, { status: 500 });
    }

    return NextResponse.json({ payments: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}
