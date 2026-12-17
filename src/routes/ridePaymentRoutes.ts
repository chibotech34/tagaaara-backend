
import { Router, Response } from 'express';
import axios from 'axios';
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

function paystackFailureMessage(error: any): {
  code: string;
  message: string;
  status: number;
} {
  const raw = [
    error?.response?.data?.message,
    error?.response?.data?.data?.message,
    error?.message,
    JSON.stringify(error?.response?.data || {}),
  ].filter(Boolean).join(' ').toLowerCase();

  if (
    /low_balance|insufficient|payee_limit|limit_reached|not_allowed/.test(raw)
  ) {
    return {
      code: 'INSUFFICIENT_BALANCE_OR_LIMIT',
      message: 'Payment could not be completed. Please check your Mobile Money balance and transaction limit, then try again.',
      status: 402,
    };
  }

  return {
    code: 'PAYMENT_INITIALIZATION_FAILED',
    message: error?.response?.data?.message || error?.message || 'Could not initialize payment.',
    status: 502,
  };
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
        message: 'Payment is available after ride completion.',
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

  if (ride.status !== 'completed') {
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

      if (ride.payment_status === 'paid') {
        await client.query('COMMIT');

        return res.json({
          success: true,
          alreadyPaid: true,
          paymentStatus: 'paid',
        });
      }

      if (ride.payment_method && !['cash', 'wallet'].includes(String(ride.payment_method))) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          code: 'NOT_CASH_PAYMENT',
          message: 'This ride is not configured for cash payment.',
        });
      }

      // Cash must not be confirmed while an electronic payment is
      // pending or after one has already succeeded.
      const electronicPayment = await client.query(
        `SELECT id, status
           FROM public.ride_payment_transactions
          WHERE ride_id = $1
            AND status IN ('pending', 'success')
          LIMIT 1`,
        [id],
      );

      if (electronicPayment.rowCount) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          code: 'PAYMENT_ALREADY_INITIALIZED',
          message: 'An electronic payment has already been started or completed for this ride. Please verify it instead of confirming cash.',
        });
      }

      await client.query(
        `UPDATE public.rides
            SET payment_method = 'cash',
                payment_status = 'paid',
                paid_at = NOW()
          WHERE id = $1`,
        [id],
      );
      // Cash rides never reserve wallet funds. Only release the reservation
      // for a legacy wallet-backed ride confirmed through this endpoint.
      if (String(ride.payment_method) === 'wallet') {
        await client.query(
          `UPDATE public.wallets
              SET pending_balance = GREATEST(COALESCE(pending_balance,0) - $1::numeric, 0),
                  updated_at = NOW()
            WHERE passenger_id = $2`,
          [Number(ride.fare) || 0, ride.passenger_id],
        );
      }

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
 * Supports:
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
    let paymentReference: string | null = null;
    let attemptedMethod: string | null = null;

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

      const existingElectronic = await client.query(
        `SELECT id, reference, status, payment_method
           FROM public.ride_payment_transactions
          WHERE ride_id = $1
            AND status IN ('pending', 'success')
          ORDER BY created_at DESC
          LIMIT 1`,
        [id],
      );

      if (existingElectronic.rowCount) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          code: 'PAYMENT_ALREADY_INITIALIZED',
          message: 'A payment attempt is already pending or completed. Verify the existing payment before starting another.',
          reference: existingElectronic.rows[0].reference,
          paymentStatus: existingElectronic.rows[0].status,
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
      paymentReference = reference;
      attemptedMethod = requestedMethod;

      let paymentMethod: PaymentMethod;
      let channel: string;
      let paymentStatus = 'pending';
      let displayText = '';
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
            amount,
            status,
            authorization_url,
            access_code,
            provider_response
          )
         VALUES
          ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
        [
          id,
          ride.passenger_id,
          reference,
          channel,
          paymentMethod,
          fare,
          ['failed', 'abandoned', 'reversed'].includes(String(paymentStatus).toLowerCase())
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

      if (['failed', 'abandoned', 'reversed'].includes(String(paymentStatus).toLowerCase())) {
        const failure = paystackFailureMessage({
          message: displayText || 'The payment provider declined the transaction.',
          response: { data: providerResponse },
        });
        return res.status(failure.status).json({
          success: false,
          code: failure.code,
          message: failure.message,
          reference,
          paymentStatus: 'failed',
          displayText,
        });
      }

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
        authorizationUrl,
        accessCode,
        amount: fare,
        currency: 'GHS',
        paymentMethod,
        paymentStatus: 'pending',
      });
    } catch (error: any) {
      await client.query('ROLLBACK').catch(() => { });

      console.error(
        'Ride payment initialize failed:',
        error?.response?.data || error?.message || error,
      );

      const failure = paystackFailureMessage(error);

      // Record a failed attempt (not pending) so the passenger can safely retry.
      if (paymentReference && attemptedMethod) {
        try {
          const failedChannel = attemptedMethod === 'card' ? 'card' : 'mobile_money';
          const failedProvider = error?.response?.data || {
            message: error?.message || 'Payment initialization failed.',
          };
          await pool.query(
            `INSERT INTO public.ride_payment_transactions
              (ride_id, passenger_id, reference, channel, payment_method,
               amount, status, provider_response, created_at, updated_at)
             SELECT $1, r.passenger_id, $2, $3, $4, r.fare, 'failed', $5::jsonb, NOW(), NOW()
               FROM public.rides r
              WHERE r.id = $1`,
            [id, paymentReference, failedChannel, attemptedMethod, JSON.stringify(failedProvider)],
          );
        } catch (recordError) {
          console.error('Could not record failed ride payment attempt:', recordError);
        }
      }

      return res.status(failure.status).json({
        success: false,
        code: failure.code,
        message: failure.message,
        paymentStatus: 'failed',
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
            AND t.status = 'pending'
            AND r.status = 'completed'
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

      if (row.status !== 'completed') {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message: 'Ride is not completed.',
        });
      }

      if (row.payment_status === 'paid') {
        await client.query('COMMIT');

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
        verified.status === 'success' &&
        verified.currency === 'GHS' &&
        Math.round(Number(verified.amountGHS) * 100) ===
        Math.round(expectedAmount * 100) &&
        Math.round(rideFare * 100) ===
        Math.round(expectedAmount * 100);

      if (!valid) {
        const providerStatus = String(verified.status || '').toLowerCase();
        const failed = ['failed', 'abandoned', 'reversed'].includes(providerStatus);
        const transactionStatus = failed ? 'failed' : 'pending';

        await client.query(
          `UPDATE public.ride_payment_transactions
              SET status = $1,
                  provider_response = $2::jsonb,
                  updated_at = NOW()
            WHERE id = $3`,
          [transactionStatus, JSON.stringify(verified.raw), row.tx_id],
        );

        await client.query('COMMIT');

        return res.status(402).json({
          success: false,
          paymentStatus: transactionStatus,
          code: failed ? 'PAYMENT_FAILED' : 'PAYMENT_NOT_CONFIRMED',
          message: failed
            ? 'The payment was declined. Please check your Mobile Money balance or card details and try again.'
            : 'Paystack has not confirmed the exact ride payment amount yet.',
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

      const commission = Math.min(2.0, rideFare);
      const driverEarnings = Math.max(0, rideFare - commission);
      const driverResult = await client.query(
        `SELECT id FROM public.drivers WHERE id = $1::bigint LIMIT 1`,
        [row.driver_id],
      );
      if (!driverResult.rows.length) {
        await client.query('ROLLBACK');
        return res.status(503).json({
          success: false,
          code: 'DRIVER_ACCOUNT_NOT_FOUND',
          paymentStatus: 'pending',
          message: 'Payment was verified, but the driver account could not be located. Please contact support before retrying payment.',
        });
      }
      const driverId = driverResult.rows[0].id;
      const driverWalletResult = await client.query(
        `SELECT id, balance FROM public.driver_wallets
         WHERE driver_id = $1::bigint LIMIT 1 FOR UPDATE`,
        [driverId],
      );
      if (!driverWalletResult.rows.length) {
        await client.query('ROLLBACK');
        return res.status(503).json({
          success: false,
          code: 'DRIVER_WALLET_NOT_FOUND',
          paymentStatus: 'pending',
          message: 'Payment was verified, but the driver wallet is not ready. Please contact support; do not pay again.',
        });
      }
      const driverWallet = driverWalletResult.rows[0];
      const driverBalanceBefore = Number(driverWallet.balance) || 0;
      const driverBalanceAfter = Math.round((driverBalanceBefore + driverEarnings) * 100) / 100;
      await client.query(
        `UPDATE public.driver_wallets
            SET balance = $1::numeric,
                last_transaction_at = NOW(),
                updated_at = NOW()
          WHERE id = $2::bigint`,
        [driverBalanceAfter, driverWallet.id],
      );
      await client.query(
        `INSERT INTO public.driver_transactions (
            driver_id, wallet_id, ride_id, amount, type, status,
            balance_before, balance_after, transaction_reference,
            description, metadata, created_at, updated_at
         ) VALUES (
            $1::bigint, $2::bigint, $3::integer, $4::numeric,
            'ride_earning', 'completed', $5::numeric, $6::numeric,
            $7::varchar, $8::text, $9::jsonb, NOW(), NOW()
         )`,
        [driverId, driverWallet.id, id, driverEarnings,
          driverBalanceBefore, driverBalanceAfter, `RIDE-PAY-${reference}`,
          `Earnings from ride #${id}`,
          JSON.stringify({ ride_id: id, passenger_id: row.passenger_id, source: 'paystack_ride_payment', reference })],
      );

      await client.query(
        `UPDATE public.rides
            SET payment_status = 'paid',
                driver_earnings = $2::numeric,
                tegaara_commission = $3::numeric,
                paid_at = NOW()
          WHERE id = $1`,
        [id, driverEarnings, commission],
      );
      await client.query(
        `UPDATE public.wallets
            SET pending_balance = GREATEST(COALESCE(pending_balance,0) - $1::numeric, 0),
                updated_at = NOW()
          WHERE passenger_id = $2`,
        [rideFare, row.passenger_id],
      );

      await client.query('COMMIT');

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
        driverEarnings,
        tegaaraCommission: commission,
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
