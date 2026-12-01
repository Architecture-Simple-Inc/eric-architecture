/**
 * The parts of a Stripe PaymentIntent this app reads. Stripe's own
 * `PaymentIntent` type fits it, and so does a webhook event's payload.
 */
export interface IntentLike {
  id: string;
  status?: string;
  amount?: number;
  amount_received?: number;
  currency?: string;
  metadata?: Record<string, string>;
  next_action?: {
    type?: string;
    verify_with_microdeposits?: {
      hosted_verification_url?: string | null;
    } | null;
  } | null;
  last_payment_error?: unknown;
}

/**
 * Where a PaymentIntent stands, in the terms the rest of the app cares about.
 *
 *   succeeded        the money is in.
 *   processing       a bank (ACH) payment is on its way; it takes a few
 *                    business days to clear.
 *   verify_deposits  bank details were typed in by hand, so Stripe has sent two
 *                    small test deposits that the customer must confirm before
 *                    the payment can start. Treated like `processing`: the
 *                    customer has done their part at checkout.
 *   failed           a bank payment that had started came back, or the intent
 *                    was cancelled.
 *   open             nothing has happened yet, or a card was declined and the
 *                    customer can simply try again.
 */
export type IntentState =
  | 'succeeded'
  | 'processing'
  | 'verify_deposits'
  | 'failed'
  | 'open';

export function intentState(
  intent: IntentLike | null | undefined,
): IntentState {
  switch (intent?.status) {
    case 'succeeded':
      return 'succeeded';
    case 'processing':
      return 'processing';
    case 'requires_action':
      return intent?.next_action?.type === 'verify_with_microdeposits'
        ? 'verify_deposits'
        : 'open';
    case 'canceled':
      return 'failed';
    case 'requires_payment_method':
      // A bank payment that was processing and then failed lands back here
      // with the error attached. A card decline at checkout does too, but
      // those never reached `processing`, so callers only treat this as a
      // failure for something they had already marked as processing.
      return intent?.last_payment_error ? 'failed' : 'open';
    default:
      return 'open';
  }
}

/** On its way: the customer has paid by bank and is waiting for it to clear. */
export const isClearing = (state: IntentState) =>
  state === 'processing' || state === 'verify_deposits';

/** The page Stripe hosts for confirming the test deposits, when there is one. */
export const depositVerificationUrl = (
  intent: IntentLike | null | undefined,
): string | null =>
  intent?.next_action?.verify_with_microdeposits?.hosted_verification_url ??
  null;
