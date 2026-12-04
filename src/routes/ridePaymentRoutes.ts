import { Router, Response } from 'express';
import axios from 'axios';
import crypto from 'crypto';
import pool from '../config/database';
import { verifyFirebaseToken, AuthenticatedRequest } from '../middleware/firebaseAdmin';
import {
  generateReference, initializeMobileMoneyCharge, submitOtp,
  verifyTransaction, PaystackProvider,
} from '../services/paystackService';

const router = Router();
const PAYSTACK_BASE = 'https://api.paystack.co';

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
  if (method === 'mtn_momo') return 'mtn';
  if (method === 'telecel_cash') return 'vod';
  if (method === 'airteltigo_money') return 'atl';
  return null;
}
function publicRidePayment(row: any) {
  return {
    rideId: row.id, fare: Number(row.fare), currency: 'GHS',
    paymentMethod: row.payment_method, paymentStatus: row.payment_status,
    rideStatus: row.status, driverEarnings: Number(row.driver_earnings || 0),
    tegaaraCommission: Number(row.tegaara_commission || 0),
  };
}

async function loadOwnedRide(client: any, rideId: number, uid: string) {
  const q = await client.query(`
    SELECT r.*, p.firebase_uid AS passenger_uid, p.email AS passenger_email,
           p.phone AS passenger_phone
      FROM public.rides r
      JOIN public.passengers p ON p.id = r.passenger_id
     WHERE r.id = $1
     FOR UPDATE OF r
  `, [rideId]);
  const ride = q.rows[0];
  if (!ride) return { error: 'NOT_FOUND' as const };
  if (ride.passenger_uid !== uid) return { error: 'FORBIDDEN' as const };
  if (ride.status !== 'completed') return { error: 'RIDE_NOT_COMPLETED' as const };
  if (ride.payment_status === 'paid') return { ride };
  if (!Number(ride.fare) || Number(ride.fare) <= 0) return { error: 'INVALID_FARE' as const };
  return { ride };
}

// Cash is confirmed by the passenger only after the ride is completed.
// The DB trigger settles the 90/10 split on the pending -> paid transition.
router.post('/rides/:rideId/payment/cash/confirm', verifyFirebaseToken, async (req: AuthenticatedRequest, res: Response) => {
  const uid = uidOf(req); const id = Number(req.params.rideId);
  if (!uid) return res.status(401).json({ success: false, message: 'Unauthenticated' });
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Invalid ride ID' });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const owned = await loadOwnedRide(c, id, uid);
    if (owned.error === 'NOT_FOUND') { await c.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Ride not found' }); }
    if (owned.error === 'FORBIDDEN') { await c.query('ROLLBACK'); return res.status(403).json({ success: false, message: 'Not your ride' }); }
    if (owned.error === 'RIDE_NOT_COMPLETED') { await c.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'Payment is available after ride completion' }); }
    if (owned.ride.payment_status === 'paid') { await c.query('COMMIT'); return res.json({ success: true, alreadyPaid: true, paymentStatus: 'paid' }); }
    if (owned.ride.payment_method !== 'cash') { await c.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'This ride was not booked with cash' }); }
    await c.query(`UPDATE public.rides SET payment_status='paid', paid_at=NOW() WHERE id=$1`, [id]);
    await c.query('COMMIT');
    return res.json({ success: true, ...publicRidePayment({ ...owned.ride, payment_status: 'paid' }) });
  } catch (e) {
    await c.query('ROLLBACK').catch(() => { });
    console.error('Cash confirmation failed', e);
    return res.status(500).json({ success: false, message: 'Could not confirm cash payment' });
  } finally { c.release(); }
});

// Initialize MoMo or card only after ride completion. Fare and currency are DB sourced.
router.post('/rides/:rideId/payment/initialize', verifyFirebaseToken, async (req: AuthenticatedRequest, res: Response) => {
  const uid = uidOf(req); const id = Number(req.params.rideId);
  if (!uid) return res.status(401).json({ success: false, message: 'Unauthenticated' });
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Invalid ride ID' });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const owned = await loadOwnedRide(c, id, uid);
    if (owned.error === 'NOT_FOUND') { await c.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Ride not found' }); }
    if (owned.error === 'FORBIDDEN') { await c.query('ROLLBACK'); return res.status(403).json({ success: false, message: 'Not your ride' }); }
    if (owned.error === 'RIDE_NOT_COMPLETED') { await c.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'Ride must be completed first' }); }
    const ride = owned.ride;
    if (ride.payment_status === 'paid') { await c.query('COMMIT'); return res.json({ success: true, alreadyPaid: true, paymentStatus: 'paid' }); }
    const method = String(ride.payment_method || '');
    if (!['mtn_momo', 'telecel_cash', 'airteltigo_money', 'card'].includes(method)) {
      await c.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'This ride is not configured for electronic payment' });
    }
    const email = String(ride.passenger_email || '').trim();
    if (!email) { await c.query('ROLLBACK'); return res.status(400).json({ success: false, message: 'Passenger profile needs an email address for Paystack' }); }
    const amount = Number(ride.fare);
    const reference = generateReference('ride', uid);
    let init: any;
    let channel = method === 'card' ? 'card' : 'mobile_money';
    if (method === 'card') {
      const response = await axios.post(`${PAYSTACK_BASE}/transaction/initialize`, {
        email, amount: Math.round(amount * 100), currency: 'GHS', reference,
        channels: ['card'],
        metadata: { purpose: 'ride_payment', ride_id: id, passenger_uid: uid },
      }, { headers: { Authorization: `Bearer ${secret()}`, 'Content-Type': 'application/json' }, timeout: 20000 });
      init = response.data?.data || {};
    } else {
      const provider = methodProvider(method)!;
      const phone = String(req.body?.phone || ride.passenger_phone || '').trim();
      if (!phone) { await c.query('ROLLBACK'); return res.status(400).json({ success: false, message: 'A mobile money phone number is required' }); }
      const charge = await initializeMobileMoneyCharge({
        email, amountGHS: amount, phone, provider, reference,
        metadata: { purpose: 'ride_payment', ride_id: id, passenger_uid: uid },
      });
      init = { reference: charge.reference, status: charge.status, display_text: charge.displayText, raw: charge.raw };
    }
    await c.query(`
      INSERT INTO public.ride_payment_transactions
        (ride_id, passenger_id, reference, channel, payment_method, amount,
         status, authorization_url, access_code, provider_response)
      VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9::jsonb)
    `, [id, ride.passenger_id, reference, channel, method, amount,
      init.authorization_url || null, init.access_code || null, JSON.stringify(init.raw || init)]);
    await c.query('COMMIT');
    return res.json({
      success: true, reference, status: init.status || 'pending',
      displayText: init.display_text || init.displayText || 'Complete the payment prompt',
      authorizationUrl: init.authorization_url || null, accessCode: init.access_code || null,
      amount, currency: 'GHS'
    });
  } catch (e: any) {
    await c.query('ROLLBACK').catch(() => { });
    console.error('Ride payment initialize failed', e?.response?.data || e);
    return res.status(502).json({ success: false, message: e?.message || 'Could not initialize payment' });
  } finally { c.release(); }
});

router.post('/rides/:rideId/payment/otp', verifyFirebaseToken, async (req: AuthenticatedRequest, res: Response) => {
  const uid = uidOf(req); const id = Number(req.params.rideId);
  if (!uid) return res.status(401).json({ success: false, message: 'Unauthenticated' });
  const reference = String(req.body?.reference || '').trim();
  const otp = String(req.body?.otp || '').trim();
  if (!reference || !otp) return res.status(400).json({ success: false, message: 'Reference and OTP are required' });
  const own = await pool.query(`
    SELECT t.reference FROM public.ride_payment_transactions t
    JOIN public.rides r ON r.id=t.ride_id
    JOIN public.passengers p ON p.id=r.passenger_id
    WHERE t.ride_id=$1 AND t.reference=$2 AND p.firebase_uid=$3
  `, [id, reference, uid]);
  if (!own.rowCount) return res.status(404).json({ success: false, message: 'Payment reference not found' });
  try {
    const result = await submitOtp({ reference, otp });
    await pool.query(`UPDATE public.ride_payment_transactions SET provider_response=$1::jsonb, updated_at=NOW() WHERE reference=$2`,
      [JSON.stringify(result.raw), reference]);
    return res.json({ success: true, status: result.status, displayText: result.displayText, reference });
  } catch (e: any) {
    return res.status(502).json({ success: false, message: e?.message || 'OTP submission failed' });
  }
});

// Verification is always server-to-server; never accept a client "paid" flag.
router.post('/rides/:rideId/payment/verify', verifyFirebaseToken, async (req: AuthenticatedRequest, res: Response) => {
  const uid = uidOf(req); const id = Number(req.params.rideId);
  const reference = String(req.body?.reference || '').trim();
  if (!uid) return res.status(401).json({ success: false, message: 'Unauthenticated' });
  if (!reference) return res.status(400).json({ success: false, message: 'Reference is required' });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const own = await c.query(`
      SELECT r.*, p.firebase_uid AS passenger_uid, t.amount AS expected_amount,
             t.status AS tx_status, t.payment_method, t.id AS tx_id
      FROM public.rides r JOIN public.passengers p ON p.id=r.passenger_id
      JOIN public.ride_payment_transactions t ON t.ride_id=r.id
      WHERE r.id=$1 AND t.reference=$2 FOR UPDATE OF r,t
    `, [id, reference]);
    const row = own.rows[0];
    if (!row) { await c.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Payment reference not found' }); }
    if (row.passenger_uid !== uid) { await c.query('ROLLBACK'); return res.status(403).json({ success: false, message: 'Not your ride' }); }
    if (row.status !== 'completed') { await c.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'Ride is not completed' }); }
    if (row.payment_status === 'paid') { await c.query('COMMIT'); return res.json({ success: true, paymentStatus: 'paid', alreadyPaid: true }); }
    const verified = await verifyTransaction(reference);
    if (verified.reference !== reference || verified.status !== 'success' ||
      verified.currency !== 'GHS' ||
      Math.round(verified.amountGHS * 100) !== Math.round(Number(row.expected_amount) * 100) ||
      Math.round(Number(row.fare) * 100) !== Math.round(Number(row.expected_amount) * 100)) {
      await c.query(`UPDATE public.ride_payment_transactions SET status='failed', provider_response=$1::jsonb, updated_at=NOW() WHERE id=$2`,
        [JSON.stringify(verified.raw), row.tx_id]);
      await c.query('COMMIT');
      return res.status(402).json({ success: false, paymentStatus: 'pending', message: 'Paystack has not confirmed the exact ride amount' });
    }
    await c.query(`UPDATE public.ride_payment_transactions SET status='success', provider_response=$1::jsonb, paid_at=NOW(), updated_at=NOW() WHERE id=$2`,
      [JSON.stringify(verified.raw), row.tx_id]);
    await c.query(`UPDATE public.rides SET payment_status='paid', paid_at=NOW() WHERE id=$1`, [id]);
    await c.query('COMMIT');
    const split = { fare: Number(row.fare), tegaaraCommission: Math.round(Number(row.fare) * 10) / 100, driverEarnings: Number(row.fare) - Math.round(Number(row.fare) * 10) / 100 };
    return res.json({ success: true, paymentStatus: 'paid', rideId: id, ...split });
  } catch (e: any) {
    await c.query('ROLLBACK').catch(() => { });
    console.error('Ride payment verification failed', e?.response?.data || e);
    return res.status(502).json({ success: false, message: e?.message || 'Could not verify payment' });
  } finally { c.release(); }
});

export default router;
