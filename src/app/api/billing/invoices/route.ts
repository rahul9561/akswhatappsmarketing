// GET /api/billing/invoices — this account's invoices. Same RLS-only
// pattern as /api/billing/payments — invoices_select already scopes
// to is_account_member(account_id).

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    const { data, error } = await ctx.supabase
      .from('invoices')
      .select(
        'id, invoice_number, amount, tax, total, currency, status, invoice_url, invoice_pdf_url, issued_at, created_at',
      )
      .eq('account_id', ctx.accountId)
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) {
      console.error('[GET /api/billing/invoices] fetch error:', error);
      return NextResponse.json({ error: 'Failed to load invoices' }, { status: 500 });
    }

    return NextResponse.json({ invoices: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}
