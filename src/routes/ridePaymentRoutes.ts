
import { Router, Response } from 'express';
import axios from 'axios';
import { dispatchPaidRide } from './rideRoutes';
import pool from '../config/database';
import {
  verifyFirebaseToken,
  AuthenticatedRequest,
} from '../middleware/firebaseAdmin';
import {
  generateReference,
  initializeMobileMoneyCharge,
  submitOtp,
  verifyTransaction,
  PaystackProvider,
} from '../services/paystackService';

const router = Router();

/* ==========================================================================
 * TYPES
 * ========================================================================== */

type MobileMoneyMethod =
  | 'mtn_momo'
  | 'telecel_cash'
  | 'airteltigo_money';

type PaymentMethod = MobileMoneyMethod | 'card' | 'cash';

interface PaymentError {
  error: 'NOT_FOUND' | 'FORBIDDEN' | 'RIDE_NOT_COMPLETED' | 'INVALID_FARE';
}

interface OwnedRide {
  ride: any;
}

type OwnedRideResult = PaymentError | OwnedRide;

/* ==========================================================================
 * HELPERS
 * ========================================================================== */

function uidOf(req: AuthenticatedRequest): string | null {
  const uid = req.decodedToken?.uid;

  return typeof uid === 'string' && uid.trim()
    ? uid.trim()
    : null;
}

function secret(): string {
  const value = process.env.PAYSTACK_SECRET_KEY;

  if (!value || !value.trim()) {
    throw new Error('PAYSTACK_SECRET_KEY is not configured.');
  }

  return value.trim();
}

function isMobileMoneyMethod(
  method: string,
): method is MobileMoneyMethod {
  return [
    'mtn_momo',
    'telecel_cash',
    'airteltigo_money',
  ].includes(method);
}

function methodProvider(
  method: string,
): PaystackProvider | null {
  switch (method) {
    case 'mtn_momo':
      return 'mtn';

    case 'telecel_cash':
      return 'vod';

    case 'airteltigo_money':
      return 'atl';

    default:
      return null;
  }
}

/**
 * Paystack may return a generic gateway code for several different causes.
 * Do not translate LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED into
 * an assertion that the passenger has insufficient funds.
 */
function getGatewayFailureCode(raw: unknown): string | null {
  const serialized = JSON.stringify(raw ?? {}).toUpperCase();

  if (serialized.includes('LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED')) {
    return 'LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED';
  }

  return null;
}

function getPaymentFailureMessage(gatewayCode: string | null): string {
  if (gatewayCode === 'LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED') {
    return 'Your Mobile Money provider could not approve this payment. Possible reasons include insufficient wallet balance, a transaction limit, or a provider restriction. Check your wallet and limits, or try another payment method.';
  }

  return 'Your payment was declined by the payment provider. Please try again or choose another payment method.';
}

function sendRideError(
  res: Response,
  error: PaymentError['error'],
) {
  switch (error) {
    case 'NOT_FOUND':
      return res.status(404).json({
        success: false,
        code: 'RIDE_NOT_FOUND',
        message: 'Ride not found.',
      });

    case 'FORBIDDEN':
      return res.status(403).json({
        success: false,
        code: 'RIDE_ACCESS_DENIED',
        message: 'This is not your ride.',
      });

    case 'RIDE_NOT_COMPLETED':
      return res.status(409).json({
        success: false,
        code: 'RIDE_NOT_COMPLETED',
        message: "This payment cannot be processed in the ride's current state.",
      });

    default:
      return res.status(400).json({
        success: false,
        code: 'INVALID_FARE',
        message: 'Invalid ride fare.',
      });
  }
}

/* ==========================================================================
 * LOAD PASSENGER'S RIDE
 * ========================================================================== */

async function loadOwnedRide(
  client: any,
  rideId: number,
  uid: string,
): Promise<OwnedRideResult> {
  const result = await client.query(
    `SELECT
        r.*,
        p.firebase_uid AS passenger_uid,
        p.email AS passenger_email,
        p.phone AS passenger_phone
     FROM public.rides r
     JOIN public.passengers p
       ON p.id = r.passenger_id
     WHERE r.id = $1
     FOR UPDATE OF r`,
    [rideId],
  );

  const ride = result.rows[0];

  if (!ride) {
    return { error: 'NOT_FOUND' };
  }

  if (ride.passenger_uid !== uid) {
    return { error: 'FORBIDDEN' };
  }

  // Payments may be collected for a newly requested ride (before dispatch)
  // or for a legacy completed ride using the older post-trip payment flow.
  if (!['requested', 'completed'].includes(String(ride.status))) {
    return { error: 'RIDE_NOT_COMPLETED' };
  }

  if (ride.payment_status === 'paid') {
    return { ride };
  }

  const fare = Number(ride.fare);

  if (!Number.isFinite(fare) || fare <= 0) {
    return { error: 'INVALID_FARE' };
  }

  return { ride };
}

/* ==========================================================================
 * CASH PAYMENT CONFIRMATION
 *
 * POST /rides/:rideId/payment/cash/confirm
 * ========================================================================== */

router.post(
  '/rides/:rideId/payment/cash/confirm',
  verifyFirebaseToken,
  async (req: AuthenticatedRequest, res: Response) => {
    const uid = uidOf(req);
    const id = Number(req.params.rideId);

    if (!uid) {
      return res.status(401).json({
        success: false,
        message: 'Unauthenticated.',
      });
    }

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid ride ID.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const owned = await loadOwnedRide(client, id, uid);

      if ('error' in owned) {
        await client.query('ROLLBACK');
        return sendRideError(res, owned.error);
      }

      const ride = owned.ride;

      if (ride.status !== 'completed') {
        await client.query('ROLLBACK');
        return sendRideError(res, 'RIDE_NOT_COMPLETED');
      }

      if (ride.payment_status === 'paid') {
        await client.query('COMMIT');

        return res.json({
          success: true,
          alreadyPaid: true,
          paymentStatus: 'paid',
        });
      }

      if (ride.payment_method !== 'cash') {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          code: 'NOT_CASH_PAYMENT',
          message: 'This ride is not configured for cash payment.',
        });
      }

      // Do not allow cash confirmation if a pending electronic
      // payment transaction exists for this ride.
      const pendingPayment = await client.query(
        `SELECT id
           FROM public.ride_payment_transactions
          WHERE ride_id = $1
            AND status = 'pending'
          LIMIT 1`,
        [id],
      );

      if (pendingPayment.rowCount) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          code: 'PAYMENT_ALREADY_INITIALIZED',
          message: 'An electronic payment is already awaiting confirmation.',
        });
      }

      await client.query(
        `UPDATE public.rides
            SET payment_status = 'paid',
                paid_at = NOW(),
                driver_earnings = COALESCE(driver_earnings, ROUND(fare * 0.85, 2)),
                tegaara_commission = COALESCE(tegaara_commission, ROUND(fare * 0.15, 2))
          WHERE id = $1`,
        [id],
      );

      await client.query('COMMIT');

      return res.json({
        success: true,
        rideId: id,
        paymentStatus: 'paid',
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => { });

      console.error('Cash payment confirmation failed:', error);

      return res.status(500).json({
        success: false,
        message: 'Could not confirm cash payment.',
      });
    } finally {
      client.release();
    }
  },
);

/* ==========================================================================
 * INITIALIZE PAYMENT
 *
 * POST /rides/:rideId/payment/initialize
 *
 * Available only after ride completion. Supports:
 * - MTN MoMo
 * - Telecel Cash
 * - AirtelTigo Money
 * - Card
 * ========================================================================== */

router.post(
  '/rides/:rideId/payment/initialize',
  verifyFirebaseToken,
  async (req: AuthenticatedRequest, res: Response) => {
    const uid = uidOf(req);
    const id = Number(req.params.rideId);

    if (!uid) {
      return res.status(401).json({
        success: false,
        message: 'Unauthenticated.',
      });
    }

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid ride ID.',
      });
    }

    const requestedMethod = String(
      req.body?.paymentMethod || req.body?.provider || '',
    ).trim();

    const isCard = requestedMethod === 'card';
    const isMomo = isMobileMoneyMethod(requestedMethod);

    if (!isCard && !isMomo) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_PAYMENT_METHOD',
        message: 'Select a valid payment method.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const owned = await loadOwnedRide(client, id, uid);

      if ('error' in owned) {
        await client.query('ROLLBACK');
        return sendRideError(res, owned.error);
      }

      const ride = owned.ride;

      if (ride.payment_status === 'paid') {
        await client.query('COMMIT');

        return res.json({
          success: true,
          alreadyPaid: true,
          paymentStatus: 'paid',
        });
      }

      if (!['requested', 'completed'].includes(String(ride.status))) {
        await client.query('ROLLBACK');
        return sendRideError(res, 'RIDE_NOT_COMPLETED');
      }

      // Prevent duplicate charges, but never silently reuse a reference
      // created for a different payment method. The client must verify the
      // outstanding attempt first; failed attempts are marked failed by the
      // verification endpoint and can then be retried with another provider.
      const existingPayment = await client.query(
        `SELECT reference, channel, payment_method, amount, status, provider_response
           FROM public.ride_payment_transactions
          WHERE ride_id = $1 AND status IN ('pending', 'processing')
          ORDER BY id DESC
          LIMIT 1`,
        [id],
      );

      if (existingPayment.rowCount) {
        const pending = existingPayment.rows[0];

        if (pending.payment_method !== requestedMethod) {
          await client.query('COMMIT');
          return res.status(409).json({
            success: false,
            code: 'PAYMENT_ATTEMPT_PENDING',
            paymentStatus: 'pending',
            reference: pending.reference,
            paymentMethod: pending.payment_method,
            message: 'A previous payment request is still awaiting confirmation. Verify or finish that request before choosing another payment method.',
          });
        }

        await client.query('COMMIT');
        return res.json({
          success: true,
          existingPayment: true,
          reference: pending.reference,
          paymentMethod: pending.payment_method,
          amount: Number(pending.amount),
          status: pending.provider_response?.providerStatus || 'pending',
          paymentStatus: 'pending',
          displayText: pending.provider_response?.data?.display_text ||
            pending.provider_response?.displayText ||
            'A payment request already exists. Approve the prompt on your phone and check its status.',
          authorizationType: pending.provider_response?.data?.authorization?.type || null,
        });
      }

      const fare = Number(ride.fare);

      if (!Number.isFinite(fare) || fare <= 0) {
        await client.query('ROLLBACK');

        return res.status(400).json({
          success: false,
          code: 'INVALID_FARE',
          message: 'Invalid ride fare.',
        });
      }

      const email = String(
        ride.passenger_email || '',
      ).trim();

      if (!email) {
        await client.query('ROLLBACK');

        return res.status(400).json({
          success: false,
          code: 'PASSENGER_EMAIL_REQUIRED',
          message: 'Please add an email address to your passenger profile before making a payment.',
        });
      }

      const reference = generateReference('ride', uid);

      let paymentMethod: PaymentMethod;
      let channel: string;
      let paymentStatus = 'pending';
      let displayText = '';
      let authorizationType: string | null = null;
      let authorizationUrl: string | null = null;
      let accessCode: string | null = null;
      let providerResponse: Record<string, unknown>;

      /* ------------------------------------------------------------------
       * CARD PAYMENT
       * ---------------------------------------------------------------- */

      if (isCard) {
        paymentMethod = 'card';
        channel = 'card';

        const response = await axios.post(
          'https://api.paystack.co/transaction/initialize',
          {
            email,
            amount: Math.round(fare * 100),
            currency: 'GHS',
            reference,
            channels: ['card'],
            metadata: {
              purpose: 'ride_payment',
              ride_id: id,
              passenger_uid: uid,
            },
          },
          {
            headers: {
              Authorization: `Bearer ${secret()}`,
              'Content-Type': 'application/json',
            },
            timeout: 30000,
          },
        );

        if (!response.data?.status) {
          throw new Error(
            response.data?.message ||
            'Paystack could not initialize card payment.',
          );
        }

        const data = response.data?.data || {};

        if (!data.reference) {
          throw new Error(
            'Paystack did not return a card payment reference.',
          );
        }

        paymentStatus = String(data.status || 'pending');
        authorizationUrl = data.authorization_url || null;
        accessCode = data.access_code || null;
        displayText = 'Continue to Paystack to complete your card payment.';

        providerResponse = response.data;
      } else {
        /* ----------------------------------------------------------------
         * MOBILE MONEY PAYMENT
         * ---------------------------------------------------------------- */

        const provider = methodProvider(requestedMethod);

        if (!provider) {
          await client.query('ROLLBACK');

          return res.status(400).json({
            success: false,
            code: 'UNSUPPORTED_PROVIDER',
            message: 'Unsupported Mobile Money provider.',
          });
        }

        const phone = String(
          req.body?.phone || ride.passenger_phone || '',
        ).trim();

        if (!phone) {
          await client.query('ROLLBACK');

          return res.status(400).json({
            success: false,
            code: 'PHONE_REQUIRED',
            message: 'A Mobile Money phone number is required.',
          });
        }

        paymentMethod = requestedMethod;
        channel = 'mobile_money';

        console.log('Initializing Mobile Money payment:', {
          rideId: id,
          provider,
          paymentMethod,
          amount: fare,
          reference,
        });

        const charge = await initializeMobileMoneyCharge({
          email,
          amountGHS: fare,
          phone,
          provider,
          reference,
          metadata: {
            purpose: 'ride_payment',
            ride_id: id,
            passenger_uid: uid,
          },
        });

        paymentStatus = String(charge.status || 'pending');
        displayText =
          charge.displayText ||
          'Please approve the payment prompt on your phone.';
        authorizationType = charge.authorizationType;

        providerResponse = charge.raw;
      }

      /* ------------------------------------------------------------------
       * SAVE PAYMENT TRANSACTION
       * ---------------------------------------------------------------- */

      await client.query(
        `INSERT INTO public.ride_payment_transactions
          (
            ride_id,
            passenger_id,
            reference,
            channel,
            payment_method,
            provider,
            amount,
            currency,
            status,
            authorization_url,
            access_code,
            provider_response
          )
         VALUES
          ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)`,
        [
          id,
          ride.passenger_id,
          reference,
          channel,
          paymentMethod,
          'paystack',
          fare,
          'GHS',
          // A definitive provider decline is terminal. A provider success is
          // still kept pending locally until the verify endpoint validates
          // the exact reference, currency and amount.
          String(paymentStatus).toLowerCase() === 'failed' ||
            String(paymentStatus).toLowerCase() === 'abandoned'
            ? 'failed'
            : 'pending',
          authorizationUrl,
          accessCode,
          JSON.stringify(providerResponse),
        ],
      );

      // Save the newly selected payment method on the ride.
      // This prevents the old cash method from being used after
      // an electronic payment has been initialized.
      await client.query(
        `UPDATE public.rides
            SET payment_method = $2
          WHERE id = $1`,
        [id, paymentMethod],
      );

      await client.query('COMMIT');

      console.log('Ride payment initialized:', {
        rideId: id,
        reference,
        paymentMethod,
        status: paymentStatus,
      });

      return res.status(200).json({
        success: true,
        reference,
        status: paymentStatus,
        displayText,
        authorizationType,
        authorizationUrl,
        accessCode,
        amount: fare,
        currency: 'GHS',
        paymentMethod,
        paymentStatus:
          ['failed', 'abandoned'].includes(String(paymentStatus).toLowerCase())
            ? 'failed'
            : 'pending',
        canRetryWithAnotherMethod:
          ['failed', 'abandoned'].includes(String(paymentStatus).toLowerCase()),
      });
    } catch (error: any) {
      await client.query('ROLLBACK').catch(() => { });

      console.error(
        'Ride payment initialize failed:',
        error?.response?.data || error?.message || error,
      );

      return res.status(502).json({
        success: false,
        code: 'MOMO_INITIALIZATION_FAILED',
        message:
          error?.response?.data?.message ||
          error?.message ||
          'Could not initialize payment.',
      });
    } finally {
      client.release();
    }
  },
);

/* ==========================================================================
 * SUBMIT MOBILE MONEY OTP
 *
 * POST /rides/:rideId/payment/otp
 * ========================================================================== */

router.post(
  '/rides/:rideId/payment/otp',
  verifyFirebaseToken,
  async (req: AuthenticatedRequest, res: Response) => {
    const uid = uidOf(req);
    const id = Number(req.params.rideId);
    const reference = String(
      req.body?.reference || '',
    ).trim();
    const otp = String(req.body?.otp || '').trim();

    if (!uid) {
      return res.status(401).json({
        success: false,
        message: 'Unauthenticated.',
      });
    }

    if (!Number.isInteger(id) || id <= 0 || !reference || !otp) {
      return res.status(400).json({
        success: false,
        message: 'Ride ID, payment reference and OTP are required.',
      });
    }

    try {
      const own = await pool.query(
        `SELECT t.reference
           FROM public.ride_payment_transactions t
           JOIN public.rides r
             ON r.id = t.ride_id
           JOIN public.passengers p
             ON p.id = r.passenger_id
          WHERE t.ride_id = $1
            AND t.reference = $2
            AND t.channel = 'mobile_money'
            AND p.firebase_uid = $3`,
        [id, reference, uid],
      );

      if (!own.rowCount) {
        return res.status(404).json({
          success: false,
          code: 'PAYMENT_REFERENCE_NOT_FOUND',
          message: 'Payment reference not found.',
        });
      }

      const result = await submitOtp({
        reference,
        otp,
      });

      await pool.query(
        `UPDATE public.ride_payment_transactions
            SET provider_response = $1::jsonb,
                updated_at = NOW()
          WHERE ride_id = $2
            AND reference = $3`,
        [
          JSON.stringify(result.raw),
          id,
          reference,
        ],
      );

      return res.json({
        success: true,
        reference,
        status: result.status,
        displayText: result.displayText,
      });
    } catch (error: any) {
      console.error(
        'Ride payment OTP failed:',
        error?.response?.data || error?.message || error,
      );

      return res.status(502).json({
        success: false,
        code: 'OTP_SUBMISSION_FAILED',
        message:
          error?.message ||
          'OTP submission failed.',
      });
    }
  },
);

/* ==========================================================================
 * VERIFY PAYMENT
 *
 * POST /rides/:rideId/payment/verify
 * ========================================================================== */

router.post(
  '/rides/:rideId/payment/verify',
  verifyFirebaseToken,
  async (req: AuthenticatedRequest, res: Response) => {
    const uid = uidOf(req);
    const id = Number(req.params.rideId);
    const reference = String(
      req.body?.reference || '',
    ).trim();

    if (!uid) {
      return res.status(401).json({
        success: false,
        message: 'Unauthenticated.',
      });
    }

    if (!Number.isInteger(id) || id <= 0 || !reference) {
      return res.status(400).json({
        success: false,
        message: 'Valid ride ID and payment reference are required.',
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const result = await client.query(
        `SELECT
            r.*,
            p.firebase_uid AS passenger_uid,
            t.amount AS expected_amount,
            t.id AS tx_id,
            t.status AS transaction_status,
            t.channel AS transaction_channel
         FROM public.rides r
         JOIN public.passengers p
           ON p.id = r.passenger_id
         JOIN public.ride_payment_transactions t
           ON t.ride_id = r.id
         WHERE r.id = $1
           AND t.reference = $2
         FOR UPDATE OF r, t`,
        [id, reference],
      );

      const row = result.rows[0];

      if (!row) {
        await client.query('ROLLBACK');

        return res.status(404).json({
          success: false,
          code: 'PAYMENT_REFERENCE_NOT_FOUND',
          message: 'Payment reference not found.',
        });
      }

      if (row.passenger_uid !== uid) {
        await client.query('ROLLBACK');

        return res.status(403).json({
          success: false,
          message: 'This payment does not belong to you.',
        });
      }

      if (!['requested', 'completed'].includes(String(row.status))) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          code: 'RIDE_NOT_PAYABLE',
          message: 'This ride cannot be paid in its current state.',
        });
      }

      if (row.payment_status === 'paid') {
        await client.query('COMMIT');
        if (String(row.status) === 'requested') {
          await dispatchPaidRide(id).catch((dispatchError) =>
            console.error('Retrying paid ride dispatch failed:', dispatchError)
          );
        }

        return res.json({
          success: true,
          paymentStatus: 'paid',
          alreadyPaid: true,
          rideId: id,
          fare: Number(row.fare),
        });
      }

      if (!['mobile_money', 'card'].includes(row.transaction_channel)) {
        await client.query('ROLLBACK');

        return res.status(400).json({
          success: false,
          message: 'Unsupported payment channel.',
        });
      }

      // Always verify the transaction directly with Paystack.
      const verified = await verifyTransaction(reference);

      const expectedAmount = Number(row.expected_amount);
      const rideFare = Number(row.fare);

      const valid =
        verified.reference === reference &&
        String(verified.status || '').toLowerCase() === 'success' &&
        String(verified.currency || '').toUpperCase() === 'GHS' &&
        Math.round(Number(verified.amountGHS) * 100) ===
        Math.round(expectedAmount * 100) &&
        Math.round(rideFare * 100) ===
        Math.round(expectedAmount * 100);

      if (!valid) {
        // Only Paystack's explicit transaction status determines whether an
        // attempt is terminal. A generic gateway code is useful for the
        // passenger-facing explanation, but is not proof of insufficient funds.
        const normalizedStatus = String(verified.status || '').toLowerCase();
        const gatewayFailureCode = getGatewayFailureCode(verified.raw);
        const providerFailed =
          normalizedStatus === 'failed' ||
          normalizedStatus === 'abandoned';

        await client.query(
          `UPDATE public.ride_payment_transactions
              SET status = $1,
                  provider_response = $2::jsonb,
                  updated_at = NOW()
            WHERE id = $3`,
          [
            providerFailed ? 'failed' : 'pending',
            JSON.stringify(verified.raw),
            row.tx_id,
          ],
        );

        await client.query('COMMIT');

        return res.status(402).json({
          success: false,
          paymentStatus: providerFailed ? 'failed' : 'pending',
          code: providerFailed
            ? gatewayFailureCode
              ? 'MOMO_PAYMENT_DECLINED'
              : 'PAYMENT_FAILED'
            : 'PAYMENT_NOT_CONFIRMED',
          message: providerFailed
            ? getPaymentFailureMessage(gatewayFailureCode)
            : 'Paystack has not confirmed the payment yet. Wait briefly and check again; do not start another charge while this one is pending.',
          canRetryWithAnotherMethod: providerFailed,
        });
      }

      // Update the transaction only after successful Paystack verification.
      await client.query(
        `UPDATE public.ride_payment_transactions
            SET status = 'success',
                provider_response = $1::jsonb,
                paid_at = NOW(),
                updated_at = NOW()
          WHERE id = $2`,
        [
          JSON.stringify(verified.raw),
          row.tx_id,
        ],
      );

      await client.query(
        `UPDATE public.rides
            SET payment_status = 'paid',
                paid_at = NOW(),
                driver_earnings = COALESCE(driver_earnings, ROUND(fare * 0.85, 2)),
                tegaara_commission = COALESCE(tegaara_commission, ROUND(fare * 0.15, 2))
          WHERE id = $1`,
        [id],
      );

      await client.query('COMMIT');

      if (String(row.status) === 'requested') {
        await dispatchPaidRide(id).catch((dispatchError) =>
          console.error('Paid ride dispatch failed; driver polling can still recover:', dispatchError)
        );
      }

      console.log('Ride payment verified successfully:', {
        rideId: id,
        reference,
        amount: verified.amountGHS,
        channel: verified.channel,
      });

      return res.json({
        success: true,
        paymentStatus: 'paid',
        rideId: id,
        fare: rideFare,
        reference,
      });
    } catch (error: any) {
      await client.query('ROLLBACK').catch(() => { });

      console.error(
        'Ride payment verification failed:',
        error?.response?.data || error?.message || error,
      );

      return res.status(502).json({
        success: false,
        code: 'PAYMENT_VERIFICATION_FAILED',
        message:
          error?.message ||
          'Could not verify payment.',
      });
    } finally {
      client.release();
    }
  },
);

export default router;
