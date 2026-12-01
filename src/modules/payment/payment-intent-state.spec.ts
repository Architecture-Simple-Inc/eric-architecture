import {
  depositVerificationUrl,
  intentState,
  isClearing,
} from './payment-intent-state';

describe('intentState', () => {
  it('reads a paid intent as succeeded', () => {
    expect(intentState({ id: 'pi_1', status: 'succeeded' })).toBe('succeeded');
  });

  it('reads a bank payment on its way as processing', () => {
    expect(intentState({ id: 'pi_1', status: 'processing' })).toBe(
      'processing',
    );
    expect(isClearing('processing')).toBe(true);
  });

  it('treats typed-in bank details awaiting test deposits as clearing', () => {
    const intent = {
      id: 'pi_1',
      status: 'requires_action',
      next_action: {
        type: 'verify_with_microdeposits',
        verify_with_microdeposits: {
          hosted_verification_url: 'https://pay.stripe.com/v/1',
        },
      },
    };
    expect(intentState(intent)).toBe('verify_deposits');
    expect(isClearing(intentState(intent))).toBe(true);
    expect(depositVerificationUrl(intent)).toBe('https://pay.stripe.com/v/1');
  });

  it('does not treat a card awaiting 3-D Secure as clearing', () => {
    const intent = {
      id: 'pi_1',
      status: 'requires_action',
      next_action: { type: 'use_stripe_sdk' },
    };
    expect(intentState(intent)).toBe('open');
    expect(isClearing(intentState(intent))).toBe(false);
  });

  it('reads a returned bank payment or a cancelled intent as failed', () => {
    expect(
      intentState({
        id: 'pi_1',
        status: 'requires_payment_method',
        last_payment_error: { code: 'x' },
      }),
    ).toBe('failed');
    expect(intentState({ id: 'pi_1', status: 'canceled' })).toBe('failed');
  });

  it('leaves a fresh intent open', () => {
    expect(intentState({ id: 'pi_1', status: 'requires_payment_method' })).toBe(
      'open',
    );
    expect(
      depositVerificationUrl({ id: 'pi_1', status: 'requires_payment_method' }),
    ).toBeNull();
  });
});
