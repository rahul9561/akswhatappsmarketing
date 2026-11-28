// Factory — the only place that picks a concrete provider
// implementation. Routes/UI call getPaymentProvider() and code
// against the PaymentProvider interface only; adding a second
// provider (e.g. Cashfree) means a new provider/cashfree.ts plus one
// more branch here, no other file changes.

import type { PaymentProvider } from './types';
import { razorpayProvider } from './razorpay';

export type { PaymentProvider } from './types';
export * from './types';

export function getPaymentProvider(): PaymentProvider {
  const configured = process.env.BILLING_PROVIDER || 'razorpay';
  switch (configured) {
    case 'razorpay':
      return razorpayProvider;
    default:
      throw new Error(`Unknown BILLING_PROVIDER "${configured}"`);
  }
}
