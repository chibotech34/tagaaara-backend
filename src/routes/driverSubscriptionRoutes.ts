// src/routes/driverSubscriptionRoutes.ts
//
// Driver subscription routes aligned with passengerSubscriptionRoutes:
// - Firebase authentication and ownership checks
// - Paystack /charge initialization with a server-generated reference
// - consistent provider normalization and payment failure classification
// - OTP submission followed by transaction verification
// - idempotent subscription activation in a database transaction
// - consistent /plans, /current, /trial, /initialize, /submit-otp,
//   /verify/:reference and /payments endpoints.
//
// IMPORTANT: This implementation only uses driver table columns already
// present in the previous driver route. It does not assume that the driver
// payment table has passenger-only columns such as failure_reason/paystack_init.

import { randomBytes } from 'crypto';
import {
    Router,
    Request,
    Response,
    NextFunction,
} from 'express';

import pool from '../config/database';
import { firebaseAuth } from '../config/firebase';

const router = Router();

const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY ?? '';
const PAYSTACK_BASE = 'https://api.paystack.co';
const PAYSTACK_TIMEOUT_MS = 20_000;

interface AuthenticatedDriverRequest extends Request {
    driverId?: number;
    driverUid?: string;
}

interface PaystackResponse {
    status?: boolean;
    message?: string;
    data?: Record<string, any>;
}

interface PaystackResult {
    ok: boolean;
    httpStatus: number;
    json: PaystackResponse;
}

interface PaymentRecord {
    id: number;
    driver_id: number;
    plan_id: number;
    reference: string;
    amount: string | number;
    currency: string;
    status: string;
    applied?: boolean;
    provider?: string;
    phone?: string;
}

interface PlanRecord {
    id: number;
    name: string;
    type: string;
    price: string | number;
    currency: string;
    duration_days: number;
}

/* -------------------------------------------------------------------------- */
/* AUTHENTICATION                                                             */
/* -------------------------------------------------------------------------- */

const requireDriver = async (
    req: AuthenticatedDriverRequest,
    res: Response,
    next: NextFunction,
): Promise<void> => {
    const header = req.headers.authorization;

    if (!header?.startsWith('Bearer ')) {
        res.status(401).json({
            success: false,
            code: 'AUTH_HEADER_MISSING',
            message: 'Authentication required.',
        });
        return;
    }

    const token = header.substring(7).trim();

    if (!token) {
        res.status(401).json({
            success: false,
            code: 'AUTH_TOKEN_MISSING',
            message: 'Authentication token is missing.',
        });
        return;
    }

    try {
        const decoded = await firebaseAuth.verifyIdToken(token);

        const result = await pool.query(
            `SELECT id
               FROM public.drivers
              WHERE uid = $1
              LIMIT 1`,
            [decoded.uid],
        );

        if (result.rows.length === 0) {
            res.status(404).json({
                success: false,
                code: 'DRIVER_NOT_FOUND',
                message: 'Driver not found.',
            });
            return;
        }

        req.driverUid = decoded.uid;
        req.driverId = Number(result.rows[0].id);
        next();
    } catch (error) {
        console.error(
            '[driver-sub] Firebase authentication failed:',
            (error as Error).message,
        );

        res.status(401).json({
            success: false,
            code: 'AUTH_TOKEN_INVALID',
            message: 'Authentication failed. Please log in again.',
        });
    }
};

function getDriverId(req: AuthenticatedDriverRequest): number | null {
    return req.driverId ?? null;
}

/* -------------------------------------------------------------------------- */
/* PAYSTACK HELPERS                                                           */
/* -------------------------------------------------------------------------- */

async function paystackRequest(
    path: string,
    method: 'GET' | 'POST',
    body?: unknown,
): Promise<PaystackResult> {
    if (!PAYSTACK_SECRET) {
        throw new Error('PAYSTACK_SECRET_KEY is not configured.');
    }

    const controller = new AbortController();
    const timeout = setTimeout(
        () => controller.abort(),
        PAYSTACK_TIMEOUT_MS,
    );

    try {
        const response = await fetch(`${PAYSTACK_BASE}${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${PAYSTACK_SECRET}`,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            ...(method === 'POST'
                ? { body: JSON.stringify(body ?? {}) }
                : {}),
            signal: controller.signal,
        });

        const raw = await response.text();
        let json: PaystackResponse;

        try {
            json = JSON.parse(raw) as PaystackResponse;
        } catch {
            throw new Error(
                `Paystack returned an unreadable response (HTTP ${response.status}).`,
            );
        }

        return {
            ok: response.ok && json.status === true,
            httpStatus: response.status,
            json,
        };
    } finally {
        clearTimeout(timeout);
    }
}

function paystackPost(
    path: string,
    body: unknown,
): Promise<PaystackResult> {
    return paystackRequest(path, 'POST', body);
}

function paystackGet(path: string): Promise<PaystackResult> {
    return paystackRequest(path, 'GET');
}

function getPaystackData(
    response: PaystackResponse,
): Record<string, any> {
    return response.data ?? {};
}

function getPaystackMessage(
    response: PaystackResponse,
    fallback: string,
): string {
    const data = getPaystackData(response);
    const candidates = [
        data.display_text,
        data.gateway_response,
        data.message,
        response.message,
    ];

    for (const candidate of candidates) {
        if (
            typeof candidate === 'string' &&
            candidate.trim().length > 0
        ) {
            return candidate.trim().slice(0, 500);
        }
    }

    return fallback;
}

/* -------------------------------------------------------------------------- */
/* VALIDATION AND PAYMENT FAILURE HANDLING                                   */
/* -------------------------------------------------------------------------- */

function normalizeProvider(
    raw: string,
): 'mtn' | 'vod' | 'atl' | null {
    const value = String(raw ?? '')
        .trim()
        .toLowerCase()
        .replace(/[_\s]/g, '-');

    if (['mtn', 'mtn-gh'].includes(value)) return 'mtn';

    if (
        [
            'vod',
            'vod-gh',
            'telecel',
            'telecel-gh',
            'vodafone',
            'vodafone-gh',
        ].includes(value)
    ) {
        return 'vod';
    }

    if (
        [
            'atl',
            'atl-gh',
            'airteltigo',
            'airteltigo-gh',
            'airtel-tigo',
        ].includes(value)
    ) {
        return 'atl';
    }

    return null;
}

function makeReference(uid: string): string {
    const shortUid = uid
        .substring(0, 10)
        .replace(/[^a-zA-Z0-9]/g, '');

    return [
        'TEG-SUB-DRIVER',
        shortUid,
        Date.now(),
        randomBytes(8).toString('hex'),
    ].join('-');
}

function validReference(reference: string): boolean {
    return /^[A-Za-z0-9_-]{10,120}$/.test(reference);
}

function normalizeCurrency(value: unknown): string {
    return String(value || 'GHS').trim().toUpperCase();
}

function amountInPesewas(value: string | number): number | null {
    const amount = Number(value);

    if (!Number.isFinite(amount) || amount <= 0) return null;

    const pesewas = Math.round(amount * 100);

    if (!Number.isSafeInteger(pesewas) || pesewas <= 0) {
        return null;
    }

    if (Math.abs(amount * 100 - pesewas) > 0.000001) {
        return null;
    }

    return pesewas;
}

function validatePaystackTransaction(
    data: Record<string, any>,
    payment: Pick<PaymentRecord, 'reference' | 'amount' | 'currency'>,
): boolean {
    const expectedAmount = amountInPesewas(payment.amount);
    const receivedAmount = Number(data.amount);

    return (
        String(data.status ?? '').toLowerCase() === 'success' &&
        String(data.reference ?? '') === payment.reference &&
        expectedAmount !== null &&
        Number.isSafeInteger(receivedAmount) &&
        receivedAmount === expectedAmount &&
        String(data.currency ?? '').trim().toUpperCase() ===
        normalizeCurrency(payment.currency)
    );
}

function detectPaymentFailureCode(message: string): string | null {
    const lower = String(message ?? '').toLowerCase();

    if (
        lower.includes('low_balance_or_payee_limit_reached_or_not_allowed') ||
        lower.includes('insufficient_funds') ||
        lower.includes('insufficient') ||
        lower.includes('no fund') ||
        lower.includes('not enough') ||
        lower.includes('low balance') ||
        lower.includes('balance is low') ||
        lower.includes('not sufficient') ||
        lower.includes('cannot perform this transaction') ||
        lower.includes('declined due to insufficient')
    ) {
        return 'INSUFFICIENT_FUNDS';
    }

    if (
        lower.includes('wrong pin') ||
        lower.includes('invalid pin') ||
        lower.includes('incorrect pin')
    ) {
        return 'WRONG_PIN';
    }

    if (lower.includes('timeout') || lower.includes('timed out')) {
        return 'TIMEOUT';
    }

    if (lower.includes('cancel')) return 'CANCELLED';
    if (lower.includes('declined')) return 'DECLINED';

    return null;
}

function paymentFailureResponse(
    response: PaystackResponse,
    fallback: string,
): { code: string; message: string } {
    const data = getPaystackData(response);
    const rawCode = String(data.code ?? '').trim();
    const message = getPaystackMessage(response, fallback);
    const detectedCode = detectPaymentFailureCode(
        `${rawCode} ${message}`,
    );

    if (detectedCode === 'INSUFFICIENT_FUNDS') {
        return {
            code: 'INSUFFICIENT_FUNDS',
            message:
                'Insufficient amount in your wallet. Please top up and try again.',
        };
    }

    return {
        code:
            detectedCode ??
            (rawCode.toUpperCase().replace(/[^A-Z0-9_]+/g, '_') ||
                'CHARGE_FAILED'),
        message: message || fallback,
    };
}

/* -------------------------------------------------------------------------- */
/* DATABASE HELPERS                                                           */
/* -------------------------------------------------------------------------- */

async function getDriverPayment(
    reference: string,
    driverId: number,
): Promise<PaymentRecord | null> {
    const result = await pool.query(
        `SELECT
            id,
            driver_id,
            plan_id,
            reference,
            amount,
            currency,
            status,
            provider,
            phone
         FROM public.driver_subscription_payments
         WHERE reference = $1
           AND driver_id = $2
         LIMIT 1`,
        [reference, driverId],
    );

    return result.rows[0] ?? null;
}

async function markDriverPaymentFailed(
    reference: string,
    driverId: number,
): Promise<void> {
    await pool.query(
        `UPDATE public.driver_subscription_payments
            SET status = 'failed',
                updated_at = NOW()
          WHERE reference = $1
            AND driver_id = $2
            AND status <> 'success'`,
        [reference, driverId],
    );
}

async function loadSubscription(driverId: number): Promise<any | null> {
    const result = await pool.query(
        `SELECT
            ds.id,
            ds.driver_id,
            ds.plan_id,
            ds.status,
            ds.starts_at,
            ds.expires_at,
            ds.created_at,
            ds.updated_at,
            sp.name AS plan_name,
            sp.type AS plan_type,
            sp.price AS plan_price,
            sp.currency AS plan_currency,
            sp.duration_days AS plan_duration_days,
            d.trial_used
         FROM public.driver_subscriptions ds
         JOIN public.subscription_plans sp
           ON sp.id = ds.plan_id
         JOIN public.drivers d
           ON d.id = ds.driver_id
         WHERE ds.driver_id = $1
         ORDER BY ds.created_at DESC, ds.id DESC
         LIMIT 1`,
        [driverId],
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];

    if (
        (row.status === 'active' || row.status === 'trial') &&
        row.expires_at &&
        new Date(row.expires_at).getTime() <= Date.now()
    ) {
        await pool.query(
            `UPDATE public.driver_subscriptions
                SET status = 'expired',
                    updated_at = NOW()
              WHERE id = $1`,
            [row.id],
        );

        row.status = 'expired';
    }

    return {
        id: row.id,
        driver_id: row.driver_id,
        plan_id: row.plan_id,
        plan_name: row.plan_name ?? 'Subscription',
        plan_type: row.plan_type ?? '',
        status: row.status,
        starts_at: row.starts_at,
        expires_at: row.expires_at,
        price: Number(row.plan_price ?? 0),
        currency: row.plan_currency ?? 'GHS',
        duration_days: Number(row.plan_duration_days ?? 0),
        trial_used: row.trial_used === true,
    };
}

/* -------------------------------------------------------------------------- */
/* SUBSCRIPTION ACTIVATION                                                    */
/* -------------------------------------------------------------------------- */

async function activateFromReference(
    reference: string,
    driverId: number,
): Promise<{ success: boolean; status: string; message: string }> {
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const paymentResult = await client.query(
            `SELECT
                id,
                driver_id,
                plan_id,
                reference,
                amount,
                currency,
                status
             FROM public.driver_subscription_payments
             WHERE reference = $1
               AND driver_id = $2
             LIMIT 1
             FOR UPDATE`,
            [reference, driverId],
        );

        if (paymentResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return {
                success: false,
                status: 'failed',
                message: 'Payment reference not found.',
            };
        }

        const payment = paymentResult.rows[0] as PaymentRecord;

        if (payment.status === 'success') {
            await client.query('COMMIT');
            return {
                success: true,
                status: 'success',
                message: 'Subscription already activated.',
            };
        }

        if (payment.status !== 'pending') {
            await client.query('ROLLBACK');
            return {
                success: false,
                status: String(payment.status),
                message: 'Payment is not eligible for activation.',
            };
        }

        const driverResult = await client.query(
            `SELECT id
               FROM public.drivers
              WHERE id = $1
              FOR UPDATE`,
            [driverId],
        );

        if (driverResult.rows.length === 0) {
            throw new Error('Driver record no longer exists.');
        }

        const planResult = await client.query(
            `SELECT id, name, type, price, currency, duration_days
               FROM public.subscription_plans
              WHERE id = $1
              LIMIT 1`,
            [payment.plan_id],
        );

        if (planResult.rows.length === 0) {
            throw new Error('Subscription plan not found.');
        }

        const plan = planResult.rows[0] as PlanRecord;
        const durationDays = Number(plan.duration_days);

        if (
            String(plan.type).toLowerCase() === 'trial' ||
            !Number.isInteger(durationDays) ||
            durationDays <= 0
        ) {
            throw new Error('Invalid paid subscription plan.');
        }

        if (amountInPesewas(payment.amount) === null) {
            throw new Error('Invalid stored payment amount.');
        }

        const existingResult = await client.query(
            `SELECT id, expires_at
               FROM public.driver_subscriptions
              WHERE driver_id = $1
                AND status IN ('trial', 'active')
                AND (expires_at IS NULL OR expires_at > NOW())
              ORDER BY expires_at DESC NULLS FIRST, created_at DESC
              LIMIT 1
              FOR UPDATE`,
            [driverId],
        );

        const existingExpiry = existingResult.rows[0]?.expires_at;
        const clockResult = await client.query(
            `SELECT NOW() AS now`,
        );

        const databaseNow = new Date(clockResult.rows[0].now);
        const expiryDate = existingExpiry
            ? new Date(existingExpiry)
            : null;

        const startAt =
            expiryDate && expiryDate.getTime() > databaseNow.getTime()
                ? expiryDate
                : databaseNow;

        const expiresAt = new Date(
            startAt.getTime() +
            durationDays * 24 * 60 * 60 * 1000,
        );

        await client.query(
            `UPDATE public.driver_subscriptions
                SET status = 'expired',
                    updated_at = NOW()
              WHERE driver_id = $1
                AND status IN ('trial', 'active')`,
            [driverId],
        );

        await client.query(
            `INSERT INTO public.driver_subscriptions
                (driver_id, plan_id, status, starts_at, expires_at)
             VALUES ($1, $2, 'active', $3, $4)`,
            [
                driverId,
                payment.plan_id,
                startAt.toISOString(),
                expiresAt.toISOString(),
            ],
        );

        await client.query(
            `UPDATE public.driver_subscription_payments
                SET status = 'success',
                    paid_at = NOW(),
                    updated_at = NOW()
              WHERE id = $1`,
            [payment.id],
        );

        await client.query('COMMIT');

        return {
            success: true,
            status: 'success',
            message: 'Subscription activated successfully.',
        };
    } catch (error) {
        try {
            await client.query('ROLLBACK');
        } catch {
            // Preserve the original activation error.
        }

        console.error(
            '[driver-sub] activation failed:',
            (error as Error).message,
        );

        return {
            success: false,
            status: 'failed',
            message: 'Subscription activation failed.',
        };
    } finally {
        client.release();
    }
}

/* -------------------------------------------------------------------------- */
/* GET /plans                                                                 */
/* -------------------------------------------------------------------------- */

router.get('/plans', requireDriver, async (_req, res) => {
    try {
        const result = await pool.query(
            `SELECT
                id,
                name,
                type,
                price,
                currency,
                duration_days,
                description,
                is_active,
                sort_order
             FROM public.subscription_plans
             WHERE is_active = TRUE
             ORDER BY sort_order NULLS LAST, id`,
        );

        return res.status(200).json({
            success: true,
            plans: result.rows,
        });
    } catch (error) {
        console.error(
            '[driver-sub] /plans:',
            (error as Error).message,
        );

        return res.status(500).json({
            success: false,
            code: 'PLANS_FETCH_FAILED',
            message: 'Unable to retrieve subscription plans.',
        });
    }
});

/* -------------------------------------------------------------------------- */
/* GET /current                                                               */
/* -------------------------------------------------------------------------- */

router.get('/current', requireDriver, async (req, res) => {
    try {
        const driverId = getDriverId(req);

        if (!driverId) {
            return res.status(401).json({
                success: false,
                code: 'AUTH_USER_MISSING',
                message: 'Authenticated driver not found.',
            });
        }

        const subscription = await loadSubscription(driverId);

        const trialResult = await pool.query(
            `SELECT trial_used
               FROM public.drivers
              WHERE id = $1
              LIMIT 1`,
            [driverId],
        );

        return res.status(200).json({
            success: true,
            subscription,
            trial_used: trialResult.rows[0]?.trial_used === true,
        });
    } catch (error) {
        console.error(
            '[driver-sub] /current:',
            (error as Error).message,
        );

        return res.status(500).json({
            success: false,
            code: 'SUB_CURRENT_FAILED',
            message: 'Unable to retrieve current subscription.',
        });
    }
});

/* -------------------------------------------------------------------------- */
/* POST /trial                                                                */
/* -------------------------------------------------------------------------- */

router.post('/trial', requireDriver, async (req, res) => {
    const driverId = getDriverId(req);

    if (!driverId) {
        return res.status(401).json({
            success: false,
            code: 'AUTH_USER_MISSING',
            message: 'Authenticated driver not found.',
        });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const driverResult = await client.query(
            `SELECT id, trial_used
               FROM public.drivers
              WHERE id = $1
              LIMIT 1
              FOR UPDATE`,
            [driverId],
        );

        if (driverResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                code: 'DRIVER_NOT_FOUND',
                message: 'Driver not found.',
            });
        }

        if (driverResult.rows[0].trial_used === true) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                code: 'TRIAL_ALREADY_USED',
                message: 'Free trial already used.',
            });
        }

        const activeResult = await client.query(
            `SELECT id
               FROM public.driver_subscriptions
              WHERE driver_id = $1
                AND status IN ('trial', 'active')
                AND (expires_at IS NULL OR expires_at > NOW())
              LIMIT 1`,
            [driverId],
        );

        if (activeResult.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                code: 'ALREADY_ACTIVE',
                message: 'A subscription is already active.',
            });
        }

        const planResult = await client.query(
            `SELECT id, duration_days
               FROM public.subscription_plans
              WHERE type = 'trial'
                AND is_active = TRUE
              ORDER BY sort_order NULLS LAST, id
              LIMIT 1`,
        );

        if (planResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(503).json({
                success: false,
                code: 'NO_TRIAL_PLAN',
                message: 'No trial plan configured.',
            });
        }

        const durationDays = Number(planResult.rows[0].duration_days);

        if (!Number.isInteger(durationDays) || durationDays <= 0) {
            throw new Error('Trial plan has an invalid duration.');
        }

        await client.query(
            `INSERT INTO public.driver_subscriptions
                (driver_id, plan_id, status, starts_at, expires_at)
             VALUES (
                $1,
                $2,
                'active',
                NOW(),
                NOW() + ($3 * INTERVAL '1 day')
             )`,
            [driverId, planResult.rows[0].id, durationDays],
        );

        await client.query(
            `UPDATE public.drivers
                SET trial_used = TRUE,
                    updated_at = NOW()
              WHERE id = $1`,
            [driverId],
        );

        await client.query('COMMIT');

        const subscription = await loadSubscription(driverId);

        return res.status(201).json({
            success: true,
            subscription,
            trial_used: true,
        });
    } catch (error) {
        try {
            await client.query('ROLLBACK');
        } catch {
            // Ignore rollback errors.
        }

        console.error(
            '[driver-sub] /trial:',
            (error as Error).message,
        );

        return res.status(500).json({
            success: false,
            code: 'TRIAL_FAILED',
            message: 'Unable to activate free trial.',
        });
    } finally {
        client.release();
    }
});

/* -------------------------------------------------------------------------- */
/* POST /initialize                                                           */
/* -------------------------------------------------------------------------- */

router.post('/initialize', requireDriver, async (req: AuthenticatedDriverRequest, res: Response) => {
    let reference: string | null = null;
    let paymentCreated = false;

    try {
        const driverId = getDriverId(req);
        const uid = req.driverUid;

        if (!driverId || !uid) {
            return res.status(401).json({
                success: false,
                code: 'AUTH_USER_MISSING',
                message: 'Authenticated driver not found.',
            });
        }

        if (!PAYSTACK_SECRET) {
            return res.status(503).json({
                success: false,
                code: 'PAYSTACK_NOT_CONFIGURED',
                message: 'Payment service is not configured.',
            });
        }

        const planId = Number(req.body?.plan_id);
        const provider = normalizeProvider(
            String(req.body?.provider ?? ''),
        );

        const driverResult = await pool.query(
            `SELECT email
               FROM public.drivers
              WHERE id = $1
              LIMIT 1`,
            [driverId],
        );

        const driver = driverResult.rows[0];

        if (!driver) {
            return res.status(404).json({
                success: false,
                code: 'DRIVER_NOT_FOUND',
                message: 'Driver not found.',
            });
        }

        const phone = String(req.body?.phone ?? '').trim();

        const phoneDigits = phone.replace(/\D/g, '');

        if (!Number.isSafeInteger(planId) || planId <= 0) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_PLAN',
                message: 'A valid plan_id is required.',
            });
        }

        if (!provider) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_PROVIDER',
                message: 'Unsupported mobile money provider.',
            });
        }

        if (phoneDigits.length < 10 || phoneDigits.length > 15) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_PHONE',
                message: 'Please provide a valid mobile money number.',
            });
        }

        const planResult = await pool.query(
            `SELECT id, name, type, price, currency, duration_days
               FROM public.subscription_plans
              WHERE id = $1
                AND is_active = TRUE
              LIMIT 1`,
            [planId],
        );

        if (planResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                code: 'PLAN_NOT_FOUND',
                message: 'Subscription plan not found.',
            });
        }

        const plan = planResult.rows[0] as PlanRecord;

        if (String(plan.type).toLowerCase() === 'trial') {
            return res.status(400).json({
                success: false,
                code: 'INVALID_PAID_PLAN',
                message: 'Free trial plans cannot be purchased.',
            });
        }

        const currency = normalizeCurrency(plan.currency);
        const amount = Number(plan.price);
        const amountPesewas = amountInPesewas(amount);

        if (currency !== 'GHS') {
            return res.status(400).json({
                success: false,
                code: 'UNSUPPORTED_CURRENCY',
                message: 'Mobile Money subscriptions currently support GHS only.',
            });
        }

        if (amountPesewas === null) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_PLAN_PRICE',
                message: 'Subscription plan has an invalid price.',
            });
        }

        const email =
            String(driver.email ?? '').trim() ||
            `driver_${driverId}@tegaara.app`;

        reference = makeReference(uid);

        // Save the attempt before contacting Paystack, as the passenger flow
        // does. This gives OTP/verification requests an owned DB record.
        await pool.query(
            `INSERT INTO public.driver_subscription_payments
                (
                    driver_id,
                    plan_id,
                    reference,
                    amount,
                    currency,
                    provider,
                    phone,
                    status,
                    created_at,
                    updated_at
                )
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', NOW(), NOW())`,
            [
                driverId,
                planId,
                reference,
                amount,
                currency,
                provider,
                phoneDigits,
            ],
        );

        paymentCreated = true;

        console.log('[driver-sub] Initializing payment:', {
            reference,
            driverId,
            planId,
            provider,
            currency,
            amountPesewas,
        });

        const charge = await paystackPost('/charge', {
            email,
            amount: amountPesewas,
            currency,
            reference,
            mobile_money: {
                phone: phoneDigits,
                provider,
            },
        });

        const chargeData = getPaystackData(charge.json);
        const chargeStatus = String(
            chargeData.status ?? '',
        ).toLowerCase();

        const chargeMessage = getPaystackMessage(
            charge.json,
            'Payment request submitted.',
        );

        if (!charge.ok || chargeStatus === 'failed' || chargeStatus === 'reversed') {
            const failure = paymentFailureResponse(
                charge.json,
                'Paystack could not initialize this payment.',
            );

            await markDriverPaymentFailed(reference, driverId);

            return res.status(
                failure.code === 'INSUFFICIENT_FUNDS' ? 402 : 400,
            ).json({
                success: false,
                code: failure.code,
                reference,
                status: 'failed',
                needs_otp: false,
                message: failure.message,
            });
        }

        if (
            chargeStatus === 'success' ||
            chargeStatus === 'successful' ||
            chargeStatus === 'completed'
        ) {
            const verification = await paystackGet(
                `/transaction/verify/${encodeURIComponent(reference)}`,
            );

            const verifiedData = getPaystackData(verification.json);

            if (
                verification.ok &&
                validatePaystackTransaction(verifiedData, {
                    reference,
                    amount,
                    currency,
                })
            ) {
                const activated = await activateFromReference(
                    reference,
                    driverId,
                );

                const subscription = activated.success
                    ? await loadSubscription(driverId)
                    : null;

                return res.status(200).json({
                    success: activated.success,
                    reference,
                    needs_otp: false,
                    status: activated.status,
                    message: activated.message,
                    subscription,
                });
            }

            return res.status(200).json({
                success: true,
                reference,
                needs_otp: false,
                status: 'pending',
                message: 'Payment is awaiting final verification.',
            });
        }

        if (
            chargeStatus === 'send_otp' ||
            chargeStatus === 'send-otp' ||
            chargeStatus === 'otp'
        ) {
            return res.status(200).json({
                success: true,
                reference,
                needs_otp: true,
                status: 'pending',
                message:
                    chargeMessage ||
                    'Enter the OTP sent to your phone.',
            });
        }

        if (
            chargeStatus === 'pay_offline' ||
            chargeStatus === 'pending' ||
            chargeStatus === ''
        ) {
            return res.status(200).json({
                success: true,
                reference,
                needs_otp: false,
                status: 'pending',
                message:
                    chargeMessage ||
                    'Authorize the payment on your phone.',
            });
        }

        return res.status(200).json({
            success: true,
            reference,
            needs_otp: false,
            status: 'pending',
            message: chargeMessage,
        });
    } catch (error) {
        console.error(
            '[driver-sub] /initialize:',
            (error as Error).message,
        );

        // If a payment row was already created, do not tell the app to start
        // another charge automatically. Let it verify the same reference.
        if (paymentCreated && reference) {
            return res.status(202).json({
                success: true,
                reference,
                needs_otp: false,
                status: 'pending',
                message:
                    'Payment status is being checked. Please do not start another payment yet.',
            });
        }

        return res.status(502).json({
            success: false,
            code: 'INITIALIZE_FAILED',
            status: 'failed',
            message: 'Unable to initialize payment. Please try again.',
        });
    }
});

/* -------------------------------------------------------------------------- */
/* POST /submit-otp                                                           */
/* -------------------------------------------------------------------------- */

router.post('/submit-otp', requireDriver, async (req, res) => {
    try {
        const driverId = getDriverId(req);

        if (!driverId) {
            return res.status(401).json({
                success: false,
                code: 'AUTH_USER_MISSING',
                message: 'Authenticated driver not found.',
            });
        }

        const reference = String(req.body?.reference ?? '').trim();
        const otp = String(req.body?.otp ?? '').trim();

        if (!validReference(reference) || !/^\d{4,8}$/.test(otp)) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_FIELDS',
                message: 'A valid payment reference and OTP are required.',
            });
        }

        if (!PAYSTACK_SECRET) {
            return res.status(503).json({
                success: false,
                code: 'PAYSTACK_NOT_CONFIGURED',
                message: 'Payment service is not configured.',
            });
        }

        const payment = await getDriverPayment(reference, driverId);

        if (!payment) {
            return res.status(404).json({
                success: false,
                code: 'TX_NOT_FOUND',
                message: 'Payment not found.',
            });
        }

        if (payment.status === 'success') {
            return res.status(200).json({
                success: true,
                status: 'success',
                message: 'Subscription already activated.',
                subscription: await loadSubscription(driverId),
            });
        }

        if (payment.status !== 'pending') {
            return res.status(409).json({
                success: false,
                code: 'PAYMENT_NOT_PENDING',
                status: payment.status,
                message: 'This payment cannot accept an OTP.',
            });
        }

        const submit = await paystackPost(
            '/charge/submit_otp',
            { otp, reference },
        );

        const submitData = getPaystackData(submit.json);
        const submitStatus = String(
            submitData.status ?? '',
        ).toLowerCase();

        const submitMessage = getPaystackMessage(
            submit.json,
            'OTP verification failed.',
        );

        if (!submit.ok) {
            const failure = paymentFailureResponse(
                submit.json,
                submitMessage,
            );

            if (failure.code === 'INSUFFICIENT_FUNDS') {
                await markDriverPaymentFailed(reference, driverId);

                return res.status(402).json({
                    success: false,
                    status: 'failed',
                    code: failure.code,
                    reference,
                    message: failure.message,
                });
            }

            if (
                submitStatus === 'failed' ||
                submitStatus === 'reversed'
            ) {
                await markDriverPaymentFailed(reference, driverId);

                return res.status(400).json({
                    success: false,
                    status: 'failed',
                    code: failure.code,
                    reference,
                    message: failure.message,
                });
            }

            return res.status(400).json({
                success: false,
                status: 'pending',
                code: failure.code,
                reference,
                message: failure.message,
            });
        }

        if (
            submitStatus === 'send_otp' ||
            submitStatus === 'send-otp' ||
            submitStatus === 'otp' ||
            submitStatus === 'pending' ||
            submitStatus === ''
        ) {
            return res.status(200).json({
                success: false,
                status: 'pending',
                code: 'OTP_REQUIRED',
                reference,
                message:
                    submitMessage ||
                    'OTP verification is still pending. Check the code and try again.',
            });
        }

        if (submitStatus === 'failed' || submitStatus === 'reversed') {
            const failure = paymentFailureResponse(
                submit.json,
                submitMessage,
            );

            await markDriverPaymentFailed(reference, driverId);

            return res.status(
                failure.code === 'INSUFFICIENT_FUNDS' ? 402 : 400,
            ).json({
                success: false,
                status: 'failed',
                code: failure.code,
                reference,
                message: failure.message,
            });
        }

        const verification = await paystackGet(
            `/transaction/verify/${encodeURIComponent(reference)}`,
        );

        const verifiedData = getPaystackData(verification.json);

        if (
            !verification.ok ||
            !validatePaystackTransaction(verifiedData, payment)
        ) {
            return res.status(200).json({
                success: false,
                status: 'pending',
                reference,
                message: 'Payment is awaiting final verification.',
            });
        }

        const activated = await activateFromReference(
            reference,
            driverId,
        );

        return res.status(200).json({
            success: activated.success,
            status: activated.status,
            reference,
            message: activated.message,
            subscription: activated.success
                ? await loadSubscription(driverId)
                : null,
        });
    } catch (error) {
        console.error(
            '[driver-sub] /submit-otp:',
            (error as Error).message,
        );

        return res.status(502).json({
            success: false,
            code: 'OTP_SUBMIT_FAILED',
            status: 'failed',
            message: 'Unable to process OTP with the payment provider.',
        });
    }
});

/* -------------------------------------------------------------------------- */
/* GET & POST /verify/:reference                                              */
/* -------------------------------------------------------------------------- */

const verifyHandler = async (
    req: AuthenticatedDriverRequest,
    res: Response,
) => {
    try {
        const driverId = getDriverId(req);
        const reference = String(req.params.reference ?? '').trim();

        if (!driverId) {
            return res.status(401).json({
                success: false,
                code: 'AUTH_USER_MISSING',
                message: 'Authenticated driver not found.',
            });
        }

        if (!validReference(reference)) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_REFERENCE',
                message: 'Invalid payment reference.',
            });
        }

        if (!PAYSTACK_SECRET) {
            return res.status(503).json({
                success: false,
                code: 'PAYSTACK_NOT_CONFIGURED',
                message: 'Payment service is not configured.',
            });
        }

        const payment = await getDriverPayment(reference, driverId);

        if (!payment) {
            return res.status(404).json({
                success: false,
                code: 'TX_NOT_FOUND',
                message: 'Payment not found.',
            });
        }

        if (payment.status === 'success') {
            return res.status(200).json({
                success: true,
                status: 'success',
                message: 'Subscription already activated.',
                subscription: await loadSubscription(driverId),
            });
        }

        if (payment.status !== 'pending') {
            return res.status(200).json({
                success: false,
                status: payment.status,
                code:
                    payment.status === 'failed'
                        ? 'PAYMENT_FAILED'
                        : 'PAYMENT_NOT_PENDING',
                reference,
                message:
                    'This payment attempt is no longer pending. Please start a new payment if you still need a subscription.',
            });
        }

        const verification = await paystackGet(
            `/transaction/verify/${encodeURIComponent(reference)}`,
        );

        const data = getPaystackData(verification.json);
        const status = String(data.status ?? '').toLowerCase();
        const message = getPaystackMessage(
            verification.json,
            'Payment is still processing.',
        );

        if (!verification.ok) {
            return res.status(200).json({
                success: true,
                status: 'pending',
                reference,
                message:
                    'Payment verification is temporarily unavailable. Please wait.',
            });
        }

        if (
            status === 'success' ||
            status === 'successful' ||
            status === 'completed'
        ) {
            if (!validatePaystackTransaction(data, payment)) {
                return res.status(409).json({
                    success: false,
                    code: 'PAYMENT_VALIDATION_FAILED',
                    status: 'pending',
                    reference,
                    message: 'Payment details could not be verified.',
                });
            }

            const activated = await activateFromReference(
                reference,
                driverId,
            );

            return res.status(200).json({
                success: activated.success,
                status: activated.status,
                reference,
                message: activated.message,
                subscription: activated.success
                    ? await loadSubscription(driverId)
                    : null,
            });
        }

        if (
            status === 'send_otp' ||
            status === 'send-otp' ||
            status === 'otp'
        ) {
            return res.status(200).json({
                success: true,
                status: 'send_otp',
                needs_otp: true,
                reference,
                message:
                    message || 'Enter the OTP sent to your phone.',
            });
        }

        if (status === 'failed' || status === 'reversed') {
            const failure = paymentFailureResponse(
                verification.json,
                message,
            );

            await markDriverPaymentFailed(reference, driverId);

            return res.status(200).json({
                success: false,
                status: 'failed',
                code: failure.code,
                reference,
                message: failure.message,
            });
        }

        return res.status(200).json({
            success: true,
            status: 'pending',
            reference,
            message: message || 'Payment is still processing.',
        });
    } catch (error) {
        console.error(
            '[driver-sub] /verify:',
            (error as Error).message,
        );

        return res.status(502).json({
            success: false,
            code: 'VERIFY_FAILED',
            message: 'Unable to verify payment status.',
        });
    }
};

router.get('/verify/:reference', requireDriver, verifyHandler);
router.post('/verify/:reference', requireDriver, verifyHandler);

/* -------------------------------------------------------------------------- */
/* GET /payments                                                              */
/* -------------------------------------------------------------------------- */

router.get('/payments', requireDriver, async (req, res) => {
    try {
        const driverId = getDriverId(req);

        if (!driverId) {
            return res.status(401).json({
                success: false,
                code: 'AUTH_USER_MISSING',
                message: 'Authenticated driver not found.',
            });
        }

        const limit = Math.min(
            Math.max(Number(req.query.limit) || 50, 1),
            200,
        );

        const result = await pool.query(
            `SELECT
                dsp.id,
                dsp.reference,
                dsp.amount,
                dsp.currency,
                dsp.provider,
                dsp.status,
                dsp.paid_at,
                dsp.created_at,
                sp.name AS plan_name
             FROM public.driver_subscription_payments dsp
             LEFT JOIN public.subscription_plans sp
               ON sp.id = dsp.plan_id
             WHERE dsp.driver_id = $1
             ORDER BY dsp.created_at DESC, dsp.id DESC
             LIMIT $2`,
            [driverId, limit],
        );

        return res.status(200).json({
            success: true,
            payments: result.rows,
        });
    } catch (error) {
        console.error(
            '[driver-sub] /payments:',
            (error as Error).message,
        );

        return res.status(500).json({
            success: false,
            code: 'PAYMENT_HISTORY_FAILED',
            message: 'Unable to retrieve payment history.',
        });
    }
});

export default router;
