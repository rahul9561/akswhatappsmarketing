// GET /api/admin/billing/payments — every company's payments, for the
// /admin/billing dashboard table. Platform-admin only.

import { NextResponse } from 'next/server';

import { requirePlatformAdmin, toErrorResponse } from '@/lib/billing/admin';
import { supabaseAdmin } from '@/lib/billing/admin-client';

export async function GET() {
  try {
    await requirePlatformAdmin();
    const db = supabaseAdmin();

    const { data: payments, error } = await db
      .from('payments')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(200);

    if (error) {
      console.error('[admin/billing/payments] fetch error:', error);
      return NextResponse.json({ error: 'Failed to load payments' }, { status: 500 });
    }

    const accountIds = [...new Set((payments ?? []).map((p) => p.account_id))];
    const { data: accounts } = accountIds.length
      ? await db.from('accounts').select('id, name').in('id', accountIds)
      : { data: [] as { id: string; name: string }[] };
    const accountById = new Map((accounts ?? []).map((a) => [a.id, a]));

    const rows = (payments ?? []).map((p) => ({ ...p, account: accountById.get(p.account_id) ?? null }));

    return NextResponse.json({ payments: rows });
  } catch (err) {
    return toErrorResponse(err);
  }
}
