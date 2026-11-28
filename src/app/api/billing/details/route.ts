// GET/PUT /api/billing/details — company billing/tax info (name,
// billing email, address, GSTIN). Separate from the personal profile
// on purpose (Phase 12). GET is any member; PUT is admin+, enforced
// both here and by the billing_details_update RLS policy.

import { NextResponse } from 'next/server';

import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const MAX_LEN = 500;

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    const { data, error } = await ctx.supabase
      .from('billing_details')
      .select('*')
      .eq('account_id', ctx.accountId)
      .maybeSingle();

    if (error) {
      console.error('[GET /api/billing/details] fetch error:', error);
      return NextResponse.json({ error: 'Failed to load billing details' }, { status: 500 });
    }

    return NextResponse.json({ details: data ?? null });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');

    const limit = checkRateLimit(`billing:details:${ctx.accountId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      companyName?: unknown;
      billingEmail?: unknown;
      billingAddress?: unknown;
      gstin?: unknown;
      taxId?: unknown;
    } | null;
    if (!body) {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const clean = (v: unknown): string | null => {
      if (typeof v !== 'string') return null;
      const trimmed = v.trim().slice(0, MAX_LEN);
      return trimmed || null;
    };

    const { error } = await ctx.supabase.from('billing_details').upsert(
      {
        account_id: ctx.accountId,
        company_name: clean(body.companyName),
        billing_email: clean(body.billingEmail),
        billing_address: clean(body.billingAddress),
        gstin: clean(body.gstin),
        tax_id: clean(body.taxId),
      },
      { onConflict: 'account_id' },
    );

    if (error) {
      console.error('[PUT /api/billing/details] upsert error:', error);
      return NextResponse.json({ error: 'Failed to save billing details' }, { status: 500 });
    }

    return NextResponse.json({ status: 'ok' });
  } catch (err) {
    return toErrorResponse(err);
  }
}
