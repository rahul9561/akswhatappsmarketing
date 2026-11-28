import type { Metadata } from 'next';
import { redirect } from 'next/navigation';

import { requirePlatformAdmin } from '@/lib/billing/admin';

// Never indexed — this is the SaaS operator's own dashboard, not
// something a search engine (or a curious customer) should find.
export const metadata: Metadata = {
  robots: { index: false, follow: false, nocache: true },
};

export default async function AdminBillingLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Server-side gate — redirects straight to /dashboard rather than
  // showing a 403, so this route's existence isn't confirmed to a
  // signed-in company user probing the URL. Client components under
  // this layout still call platform-admin-gated API routes, which
  // re-check independently (never trust the layout render alone).
  try {
    await requirePlatformAdmin();
  } catch {
    redirect('/dashboard');
  }

  return <div className="mx-auto max-w-6xl px-6 py-8">{children}</div>;
}
