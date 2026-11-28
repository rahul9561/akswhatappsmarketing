import { describe, it, expect } from 'vitest';
import { mapRazorpaySubscriptionStatus } from './sync';

describe('mapRazorpaySubscriptionStatus', () => {
  it('maps every documented Razorpay status to a wacrm SubscriptionStatus', () => {
    expect(mapRazorpaySubscriptionStatus('created')).toBe('incomplete');
    expect(mapRazorpaySubscriptionStatus('authenticated')).toBe('incomplete');
    expect(mapRazorpaySubscriptionStatus('active')).toBe('active');
    expect(mapRazorpaySubscriptionStatus('pending')).toBe('past_due');
    expect(mapRazorpaySubscriptionStatus('halted')).toBe('past_due');
    expect(mapRazorpaySubscriptionStatus('paused')).toBe('paused');
    expect(mapRazorpaySubscriptionStatus('cancelled')).toBe('canceled');
    expect(mapRazorpaySubscriptionStatus('completed')).toBe('expired');
  });

  it('degrades an unknown status to incomplete rather than throwing', () => {
    expect(mapRazorpaySubscriptionStatus('some_future_status_razorpay_adds')).toBe('incomplete');
  });
});
