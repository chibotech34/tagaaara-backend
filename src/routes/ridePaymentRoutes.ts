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

type MobileMoneyMethod =
  | 'mtn_momo'
  | 'telecel_cash'
  | 'airteltigo_money';

function uidOf(req: AuthenticatedRequest): string | null {
  const uid = req.decodedToken?.uid;
  return typeof uid === 'string' && uid.trim() ? uid.trim() : null;
}

function secret(): string {
  const value = process.env.PAYSTACK_SECRET_KEY;
  if (!value) throw new Error('PAYSTACK_SECRET_KEY is not configured');
  return value.trim();
}

function methodProvider(method: string): PaystackProvider | null {
  switch (method) {
    case 'mtn_momo': return 'mtn';
    case 'telecel_cash': return 'vod';
    case 'airteltigo_money': return 'atl';
    default: return null;
  }
}

function isMobileMoneyMethod(method: string): method is MobileMoneyMethod {
  return ['mtn_momo', 'telecel_cash', 'airteltigo_money'].includes(method);
}

async function loadOwnedRide(client: any, rideId: number, uid: string) {
  const q = await client.query(
    `SELECT r.*, p.firebase_uid AS passenger_uid,
            p.email AS passenger_email, p.phone AS passenger_phone
       FROM public.rides r
       JOIN public.passengers p ON p.id = r.passenger_id
      WHERE r.id = $1
      FOR UPDATE OF r`,
    [rideId],
  );

  const ride = q.rows[0];
  if (!ride) return { error: 'NOT_FOUND' as const };
  if (ride.passenger_uid !== uid) return { error: 'FORBIDDEN' as const };
  if (ride.status !== 'completed') return { error: 'RIDE_NOT_COMPLETED' as const };
  if (ride.payment_status === 'paid') return { ride };
  if (!Number(ride.fare) || Number(ride.fare) <= 0) {
    return { error: 'INVALID_FARE' as const };
  }
  return { ride };
}

function sendRideError(res: Response, error: string) {
  switch (error) {
    case 'NOT_FOUND':
      return res.status(404).json({ success: false, message: 'Ride not found' });
    case 'FORBIDDEN':
      return res.status(403).json({ success: false, message: 'Not your ride' });
    case 'RIDE_NOT_COMPLETED':
      return res.status(409).json({
        success: false,
        message: 'Payment is available after ride completion',
      });
    default:
      return res.status(400).json({ success: false, message: 'Invalid ride fare' });
  }
}

// POST /rides/:rideId/payment/cash/confirm
router.post(
  '/rides/:rideId/payment/cash/confirm',
  verifyFirebaseToken,
  async (req: AuthenticatedRequest, res: Response) => {
    const uid = uidOf(req);
    const id = Number(req.params.rideId);
    if (!uid) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid ride ID' });
    }

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const owned = await loadOwnedRide(c, id, uid);
      if (owned.error) {
        await c.query('ROLLBACK');
        return sendRideError(res, owned.error);
      }

      const ride = owned.ride;
      if (ride.payment_status === 'paid') {
        await c.query('COMMIT');
        return res.json({ success: true, alreadyPaid: true, paymentStatus: 'paid' });
      }
      if (ride.payment_method !== 'cash') {
        await c.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'This ride was not booked with cash',
        });
      }

      await c.query(
        `UPDATE public.rides
            SET payment_status = 'paid', paid_at = NOW()
          WHERE id = $1`,
        [id],
      );
      await c.query('COMMIT');
      return res.json({ success: true, rideId: id, paymentStatus: 'paid' });
    } catch (e) {
      await c.query('ROLLBACK').catch(() => { });
      console.error('Cash confirmation failed', e);
      return res.status(500).json({
        success: false,
        message: 'Could not confirm cash payment',
      });
    } finally {
      c.release();
    }
  },
);

// POST /rides/:rideId/payment/initialize
router.post(
  '/rides/:rideId/payment/initialize',
  verifyFirebaseToken,
  async (req: AuthenticatedRequest, res: Response) => {
    const uid = uidOf(req);
    const id = Number(req.params.rideId);
    if (!uid) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid ride ID' });
    }

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const owned = await loadOwnedRide(c, id, uid);
      if (owned.error) {
        await c.query('ROLLBACK');
        return sendRideError(res, owned.error);
      }

      const ride = owned.ride;
      if (ride.payment_status === 'paid') {
        await c.query('COMMIT');
        return res.json({ success: true, alreadyPaid: true, paymentStatus: 'paid' });
      }

      const originalMethod = String(ride.payment_method || '').trim();
      const email = String(ride.passenger_email || '').trim();
      if (!email) {
        await c.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'Passenger profile needs an email address for Paystack',
        });
      }

      let paymentMethod: string;
      let channel: string;
      let init: any;

      if (originalMethod === 'card') {
        paymentMethod = 'card';
        channel = 'card';
        const reference = generateReference('ride', uid);
        const response = await axios.post(
          'https://api.paystack.co/transaction/initialize',
          {
            email,
            amount: Math.round(Number(ride.fare) * 100),
            currency: 'GHS',
            reference,
            channels: ['card'],
            metadata: { purpose: 'ride_payment', ride_id: id, passenger_uid: uid },
          },
          {
            headers: {
              Authorization: `Bearer ${secret()}`,
              'Content-Type': 'application/json',
            },
            timeout: 20000,
          },
        );
        init = response.data?.data || {};
        if (!init.reference) init.reference = reference;
      } else {
        if (!isMobileMoneyMethod(originalMethod)) {
          await c.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: 'This ride is not configured for Mobile Money payment',
          });
        }

        const selectedProvider = String(req.body?.provider || '').trim();
        if (!isMobileMoneyMethod(selectedProvider)) {
          await c.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            code: 'INVALID_MOBILE_MONEY_PROVIDER',
            message: 'Select a valid Mobile Money provider',
          });
        }

        const provider = methodProvider(selectedProvider);
        if (!provider) {
          await c.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            message: 'Unsupported Mobile Money provider',
          });
        }

        const phone = String(req.body?.phone || ride.passenger_phone || '').trim();
        if (!phone) {
          await c.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            message: 'A Mobile Money phone number is required',
          });
        }

        paymentMethod = selectedProvider;
        channel = 'mobile_money';
        const reference = generateReference('ride', uid);
        const charge = await initializeMobileMoneyCharge({
          email,
          amountGHS: Number(ride.fare),
          phone,
          provider,
          reference,
          metadata: { purpose: 'ride_payment', ride_id: id, passenger_uid: uid },
        });

        init = {
          reference: charge.reference || reference,
          status: charge.status,
          display_text: charge.displayText,
          raw: charge.raw,
        };
      }

      const reference = String(init.reference || '');
      if (!reference) throw new Error('Paystack did not return a payment reference');

      await c.query(
        `INSERT INTO public.ride_payment_transactions
          (ride_id, passenger_id, reference, channel, payment_method,
           amount, status, authorization_url, access_code, provider_response)
         VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, $9::jsonb)`,
        [
          id,
          ride.passenger_id,
          reference,
          channel,
          paymentMethod,
          Number(ride.fare),
          init.authorization_url || null,
          init.access_code || null,
          JSON.stringify(init.raw || init),
        ],
      );

      await c.query('COMMIT');
      return res.json({
        success: true,
        reference,
        status: init.status || 'pending',
        displayText: init.display_text || init.displayText ||
          'Complete the payment prompt on your phone',
        authorizationUrl: init.authorization_url || null,
        accessCode: init.access_code || null,
        amount: Number(ride.fare),
        currency: 'GHS',
        paymentMethod,
      });
    } catch (e: any) {
      await c.query('ROLLBACK').catch(() => { });
      console.error('Ride payment initialize failed', e?.response?.data || e);
      return res.status(502).json({
        success: false,
        message: e?.response?.data?.message || e?.message ||
          'Could not initialize payment',
      });
    } finally {
      c.release();
    }
  },
);

// POST /rides/:rideId/payment/otp
router.post(
  '/rides/:rideId/payment/otp',
  verifyFirebaseToken,
  async (req: AuthenticatedRequest, res: Response) => {
    const uid = uidOf(req);
    const id = Number(req.params.rideId);
    const reference = String(req.body?.reference || '').trim();
    const otp = String(req.body?.otp || '').trim();

    if (!uid) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!Number.isInteger(id) || id <= 0 || !reference || !otp) {
      return res.status(400).json({
        success: false,
        message: 'Ride ID, reference and OTP are required',
      });
    }

    const own = await pool.query(
      `SELECT t.reference
         FROM public.ride_payment_transactions t
         JOIN public.rides r ON r.id = t.ride_id
         JOIN public.passengers p ON p.id = r.passenger_id
        WHERE t.ride_id = $1 AND t.reference = $2
          AND p.firebase_uid = $3`,
      [id, reference, uid],
    );

    if (!own.rowCount) {
      return res.status(404).json({ success: false, message: 'Payment reference not found' });
    }

    try {
      const result = await submitOtp({ reference, otp });
      await pool.query(
        `UPDATE public.ride_payment_transactions
            SET provider_response = $1::jsonb, updated_at = NOW()
          WHERE reference = $2`,
        [JSON.stringify(result.raw), reference],
      );
      return res.json({
        success: true,
        status: result.status,
        displayText: result.displayText,
        reference,
      });
    } catch (e: any) {
      console.error('Ride payment OTP failed', e);
      return res.status(502).json({
        success: false,
        message: e?.message || 'OTP submission failed',
      });
    }
  },
);

// POST /rides/:rideId/payment/verify
router.post(
  '/rides/:rideId/payment/verify',
  verifyFirebaseToken,
  async (req: AuthenticatedRequest, res: Response) => {
    const uid = uidOf(req);
    const id = Number(req.params.rideId);
    const reference = String(req.body?.reference || '').trim();

    if (!uid) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!Number.isInteger(id) || id <= 0 || !reference) {
      return res.status(400).json({
        success: false,
        message: 'Valid ride ID and payment reference are required',
      });
    }

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const own = await c.query(
        `SELECT r.*, p.firebase_uid AS passenger_uid,
                t.amount AS expected_amount, t.id AS tx_id
           FROM public.rides r
           JOIN public.passengers p ON p.id = r.passenger_id
           JOIN public.ride_payment_transactions t ON t.ride_id = r.id
          WHERE r.id = $1 AND t.reference = $2
          FOR UPDATE OF r, t`,
        [id, reference],
      );

      const row = own.rows[0];
      if (!row) {
        await c.query('ROLLBACK');
        return res.status(404).json({ success: false, message: 'Payment reference not found' });
      }
      if (row.passenger_uid !== uid) {
        await c.query('ROLLBACK');
        return res.status(403).json({ success: false, message: 'Not your ride' });
      }
      if (row.status !== 'completed') {
        await c.query('ROLLBACK');
        return res.status(409).json({ success: false, message: 'Ride is not completed' });
      }
      if (row.payment_status === 'paid') {
        await c.query('COMMIT');
        return res.json({ success: true, paymentStatus: 'paid', alreadyPaid: true });
      }

      // Verify with Paystack before changing the ride's payment status.
      const verified = await verifyTransaction(reference);
      const expectedAmount = Number(row.expected_amount);
      const valid =
        verified.reference === reference &&
        verified.status === 'success' &&
        verified.currency === 'GHS' &&
        Math.round(Number(verified.amountGHS) * 100) === Math.round(expectedAmount * 100) &&
        Math.round(Number(row.fare) * 100) === Math.round(expectedAmount * 100);

      if (!valid) {
        await c.query(
          `UPDATE public.ride_payment_transactions
              SET status = 'pending', provider_response = $1::jsonb,
                  updated_at = NOW()
            WHERE id = $2`,
          [JSON.stringify(verified.raw), row.tx_id],
        );
        await c.query('COMMIT');
        return res.status(402).json({
          success: false,
          paymentStatus: 'pending',
          message: 'Paystack has not confirmed the exact ride amount',
        });
      }

      await c.query(
        `UPDATE public.ride_payment_transactions
            SET status = 'success', provider_response = $1::jsonb,
                paid_at = NOW(), updated_at = NOW()
          WHERE id = $2`,
        [JSON.stringify(verified.raw), row.tx_id],
      );
      await c.query(
        `UPDATE public.rides
            SET payment_status = 'paid', paid_at = NOW()
          WHERE id = $1`,
        [id],
      );
      await c.query('COMMIT');

      return res.json({
        success: true,
        paymentStatus: 'paid',
        rideId: id,
        fare: Number(row.fare),
      });
    } catch (e: any) {
      await c.query('ROLLBACK').catch(() => { });
      console.error('Ride payment verification failed', e?.response?.data || e);
      return res.status(502).json({
        success: false,
        message: e?.message || 'Could not verify payment',
      });
    } finally {
      c.release();
    }
  },
);

export default router;
