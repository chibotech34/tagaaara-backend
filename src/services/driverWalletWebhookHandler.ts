import { finalizeDriverWithdrawal } from './driverWalletPayoutService';

/**
 * Call this from the EXISTING /api/webhooks/paystack handler after validating
 * x-paystack-signature. Do not create a second Paystack webhook URL if your
 * existing endpoint also handles passenger and ride payments.
 */
export async function handleDriverWalletTransferWebhook(event: any): Promise<boolean> {
  const eventName = String(event?.event ?? '');
  const reference = String(event?.data?.reference ?? '').trim();
  if (!reference) return false;

  if (eventName === 'transfer.success') {
    await finalizeDriverWithdrawal(reference, 'success', event.data ?? event);
    return true;
  }
  if (eventName === 'transfer.failed' || eventName === 'transfer.reversed') {
    await finalizeDriverWithdrawal(reference, eventName === 'transfer.reversed' ? 'reversed' : 'failed', event.data ?? event);
    return true;
  }
  return false;
}
