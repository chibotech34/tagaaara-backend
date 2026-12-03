import { Router, Request, Response, NextFunction } from 'express';
import pool from '../config/database';
import { firebaseAuth } from '../config/firebase';

const router = Router();

const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || '';
const PAYSTACK_BASE = 'https://api.paystack.co';

interface AuthedRequest extends Request {
    driverId?: number;
    driverUid?: string;
}

interface PaystackResult {
    ok: boolean;
    status: number;
    data: any;
}

interface PaystackFailure {
    code: string;
    message: string;
    insufficientFunds: boolean;
}

const INSUFFICIENT_FUNDS_MESSAGE =
    'Insufficient amount in your wallet. Please top up and try again.';

const MOMO_LIMIT_MESSAGE =
    'Your Mobile Money transaction limit has been reached. Please contact your network provider or try again later.';

const PAYMENT_FAILED_MESSAGE =
    'Your Mobile Money payment could not be completed. Please check your wallet and try again.';

// ================================================================
// AUTHENTICATION
// ================================================================

const requireDriver = async (
    req: AuthedRequest,
    res: Response,
    next: NextFunction,
): Promise<void> => {
    const header = req.headers.authorization || '';

    if (!header.startsWith('Bearer ')) {
        res.status(401).json({
            success: false,
            message: 'Missing Authorization header.',
            code: 'AUTH_HEADER_MISSING',
        });
        return;
    }

    const token = header.substring(7).trim();

    if (!token) {
        res.status(401).json({
            success: false,
            message: 'Firebase ID token is missing.',
            code: 'AUTH_TOKEN_MISSING',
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
                message: 'Driver not found.',
                code: 'DRIVER_NOT_FOUND',
            });
            return;
        }

        req.driverUid = decoded.uid;
        req.driverId = Number(result.rows[0].id);

        next();
    } catch (err: any) {
        console.error(
            '[DriverSubscription] Authentication:',
            err?.message ?? err,
        );

        res.status(401).json({
            success: false,
            message: 'Firebase authentication failed.',
            code: 'AUTH_TOKEN_INVALID',
        });
    }
};

// ================================================================
// HELPERS
// ================================================================

const firstParam = (
    value: string | string[] | undefined,
): string => {
    if (value === undefined) return '';
    return Array.isArray(value) ? value[0] ?? '' : value;
};

function toPaystackProvider(
    code: string,
): 'mtn' | 'vod' | 'atl' | null {
    const value = String(code || '').toLowerCase().trim();

    if (value.includes('mtn')) return 'mtn';

    if (
        value.includes('vod') ||
        value.includes('telecel') ||
        value.includes('vodafone')
    ) {
        return 'vod';
    }

    if (
        value.includes('atl') ||
        value.includes('airtel') ||
        value.includes('tigo')
    ) {
        return 'atl';
    }

    return null;
}

async function paystackRequest(
    path: string,
    method: 'GET' | 'POST' = 'GET',
    body?: Record<string, unknown>,
): Promise<PaystackResult> {
    if (!PAYSTACK_SECRET) {
        throw new Error('PAYSTACK_SECRET_KEY is not configured.');
    }

    const response = await fetch(`${PAYSTACK_BASE}${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET}`,
            'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
    });

    let data: any = {};

    try {
        data = await response.json();
    } catch {
        data = {};
    }

    return {
        ok: response.ok,
        status: response.status,
        data,
    };
}

// ================================================================
// PAYSTACK ERROR DETECTION
// ================================================================

function resolvePaystackFailure(
    response: PaystackResult,
): PaystackFailure {
    const root = response?.data ?? {};
    const data = root?.data ?? {};

    // Inspect multiple fields. Paystack may place the useful
    // failure reason in different fields depending on the provider.
    const rawCode = String(
        data.code ??
        root.code ??
        '',
    );

    const rawMessages = [
        data.display_text,
        data.gateway_response,
        data.message,
        root.message,
        root.error,
    ]
        .filter(Boolean)
        .map((value: unknown) => String(value));

    const combined = `${rawCode} ${rawMessages.join(' ')}`
        .toLowerCase()
        .replace(/[_-]+/g, ' ');

    // ------------------------------------------------------------
    // 1. DEFINITE INSUFFICIENT MOBILE MONEY BALANCE
    // ------------------------------------------------------------
    // Paystack's `low_balance_or_payee_limit_reached_or_not_allowed`
    // code is ambiguous, but in practice it almost always means the
    // payer's wallet is short. Treat it the same way the passenger
    // subscription route does, so the driver gets an actionable
    // "top up" message instead of a generic failure.
    const insufficientFunds =
        combined.includes('low balance or payee limit reached') ||
        combined.includes('insufficient funds') ||
        combined.includes('insufficient fund') ||
        combined.includes('insufficient balance') ||
        combined.includes('insufficient amount') ||
        combined.includes('low balance') ||
        combined.includes('balance is low') ||
        combined.includes('balance too low') ||
        combined.includes('not enough funds') ||
        combined.includes('not enough money') ||
        combined.includes('no funds') ||
        combined.includes('not sufficient funds') ||
        combined.includes('declined due to insufficient') ||
        combined.includes('cannot perform this transaction');

    if (insufficientFunds) {
        return {
            code: 'INSUFFICIENT_FUNDS',
            message: INSUFFICIENT_FUNDS_MESSAGE,
            insufficientFunds: true,
        };
    }

    // ------------------------------------------------------------
    // 2. MOBILE MONEY TRANSACTION / PAYER LIMIT
    // ------------------------------------------------------------
    const limitReached =
        combined.includes('payer has reached their limit') ||
        combined.includes('payer has reached the limit') ||
        combined.includes('payer limit reached') ||
        combined.includes('transaction limit reached') ||
        combined.includes('daily limit exceeded') ||
        combined.includes('weekly limit exceeded') ||
        combined.includes('monthly limit exceeded') ||
        combined.includes('limit exceeded') ||
        combined.includes('payee limit reached') ||
        combined.includes('maximum transaction limit') ||
        combined.includes('transaction exceeds limit');

    if (limitReached) {
        return {
            code: 'MOMO_LIMIT_REACHED',
            message: MOMO_LIMIT_MESSAGE,
            insufficientFunds: false,
        };
    }

    // ------------------------------------------------------------
    // 3. OTHER PAYMENT ERRORS
    // ------------------------------------------------------------
    return {
        code:
            rawCode.trim().toUpperCase().replace(/[^A-Z0-9_]+/g, '_') ||
            'PAYMENT_FAILED',
        message: PAYMENT_FAILED_MESSAGE,
        insufficientFunds: false,
    };
}

// ================================================================
// PAYMENT FAILURE HELPERS
// ================================================================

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

function isSuccessfulStatus(status: string): boolean {
    return (
        status === 'success' ||
        status === 'successful' ||
        status === 'completed'
    );
}

function isOtpStatus(status: string): boolean {
    return (
        status === 'send_otp' ||
        status === 'send-otp' ||
        status === 'otp'
    );
}

// ================================================================
// LOAD CURRENT SUBSCRIPTION
// ================================================================

async function loadSubscription(
    driverId: number,
): Promise<any | null> {
    // Expire any subscription whose expiry has passed. Do this for both
    // active and trial statuses because either status can grant ride access.
    await pool.query(
        `UPDATE public.driver_subscriptions
            SET status = 'expired',
                updated_at = NOW()
          WHERE driver_id = $1
            AND LOWER(BTRIM(status)) IN ('active', 'trial')
            AND expires_at IS NOT NULL
            AND expires_at <= NOW()`,
        [driverId],
    );

    // IMPORTANT:
    // Do not blindly select the newest row. A driver can have an older
    // still-valid subscription and a newer expired/cancelled/pending row.
    // Prefer a subscription that is valid RIGHT NOW, then fall back to the
    // newest record only when no currently-valid subscription exists.
    const result = await pool.query(
        `SELECT
            ds.id,
            ds.driver_id,
            ds.plan_id,
            LOWER(BTRIM(ds.status)) AS status,
            ds.starts_at,
            ds.expires_at,
            ds.created_at,
            ds.updated_at,
            COALESCE(sp.name, 'Subscription') AS plan_name,
            COALESCE(sp.type, '') AS plan_type,
            sp.price AS plan_price,
            COALESCE(sp.currency, 'GHS') AS plan_currency,
            sp.duration_days AS plan_duration_days,
            COALESCE(d.trial_used, FALSE) AS trial_used
         FROM public.driver_subscriptions ds
         LEFT JOIN public.subscription_plans sp
           ON sp.id = ds.plan_id
         JOIN public.drivers d
           ON d.id = ds.driver_id
         WHERE ds.driver_id = $1
         ORDER BY
            CASE
              WHEN LOWER(BTRIM(ds.status)) IN ('active', 'trial')
               AND (ds.starts_at IS NULL OR ds.starts_at <= NOW())
               AND (ds.expires_at IS NULL OR ds.expires_at > NOW())
              THEN 0
              ELSE 1
            END ASC,
            CASE
              WHEN LOWER(BTRIM(ds.status)) IN ('active', 'trial')
               AND (ds.starts_at IS NULL OR ds.starts_at <= NOW())
               AND (ds.expires_at IS NULL OR ds.expires_at > NOW())
              THEN ds.expires_at
              ELSE NULL
            END DESC NULLS FIRST,
            ds.created_at DESC NULLS LAST,
            ds.id DESC
         LIMIT 1`,
        [driverId],
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];

    return {
        ...row,
        type: row.plan_type,
        trial_used: !!row.trial_used,
        // Explicit flags make the API response easier to inspect from Flutter.
        is_active:
            ['active', 'trial'].includes(String(row.status).toLowerCase()) &&
            (!row.starts_at || new Date(row.starts_at).getTime() <= Date.now()) &&
            (!row.expires_at || new Date(row.expires_at).getTime() > Date.now()),
    };
}

// ================================================================
// GET /plans
// ================================================================

router.get('/plans', async (_req: Request, res: Response) => {
    try {
        const result = await pool.query(
            `SELECT
                id, name, type, price, currency,
                duration_days, is_active, sort_order
             FROM public.subscription_plans
             WHERE is_active = true
             ORDER BY sort_order NULLS LAST, id ASC`,
        );

        return res.status(200).json({
            success: true,
            plans: result.rows,
        });
    } catch (err: any) {
        console.error('[DriverSubscription] /plans:', err?.message ?? err);

        return res.status(500).json({
            success: false,
            message: 'Failed to fetch subscription plans.',
        });
    }
});

// ================================================================
// GET /current
// ================================================================

router.get(
    '/current',
    requireDriver,
    async (req: AuthedRequest, res: Response) => {
        try {
            const subscription = await loadSubscription(req.driverId!);

            const hasActiveSubscription = Boolean(
                subscription?.is_active === true,
            );

            console.info('[DriverSubscription] /current', {
                driverId: req.driverId,
                subscriptionId: subscription?.id ?? null,
                status: subscription?.status ?? null,
                startsAt: subscription?.starts_at ?? null,
                expiresAt: subscription?.expires_at ?? null,
                isActive: hasActiveSubscription,
            });

            return res.status(200).json({
                success: true,
                has_active_subscription: hasActiveSubscription,
                subscription,
            });
        } catch (err: any) {
            console.error(
                '[DriverSubscription] /current:',
                err?.message ?? err,
            );

            return res.status(500).json({
                success: false,
                message: 'Failed to fetch current subscription.',
            });
        }
    },
);

// ================================================================
// POST /trial
// ================================================================

router.post(
    '/trial',
    requireDriver,
    async (req: AuthedRequest, res: Response) => {
        const client = await pool.connect();

        try {
            await client.query('BEGIN');

            const driver = await client.query(
                `SELECT id, trial_used
                   FROM public.drivers
                  WHERE id = $1
                  FOR UPDATE`,
                [req.driverId!],
            );

            if (driver.rows.length === 0) {
                await client.query('ROLLBACK');

                return res.status(404).json({
                    success: false,
                    message: 'Driver not found.',
                });
            }

            if (driver.rows[0].trial_used === true) {
                await client.query('ROLLBACK');

                return res.status(409).json({
                    success: false,
                    message: 'The free trial has already been used.',
                    code: 'TRIAL_ALREADY_USED',
                });
            }

            const active = await client.query(
                `SELECT id
                   FROM public.driver_subscriptions
                  WHERE driver_id = $1
                    AND LOWER(BTRIM(status)) IN ('active', 'trial')
                    AND (starts_at IS NULL OR starts_at <= NOW())
                    AND (expires_at IS NULL OR expires_at > NOW())
                  ORDER BY expires_at DESC NULLS FIRST, created_at DESC
                  LIMIT 1`,
                [req.driverId!],
            );

            if (active.rows.length > 0) {
                await client.query('ROLLBACK');

                return res.status(409).json({
                    success: false,
                    message: 'You already have an active subscription.',
                    code: 'SUBSCRIPTION_ALREADY_ACTIVE',
                });
            }

            const plan = await client.query(
                `SELECT id, duration_days
                   FROM public.subscription_plans
                  WHERE type = 'trial'
                    AND is_active = true
                  ORDER BY sort_order NULLS LAST, id ASC
                  LIMIT 1`,
            );

            if (plan.rows.length === 0) {
                await client.query('ROLLBACK');

                return res.status(503).json({
                    success: false,
                    message: 'Trial plan is not configured.',
                    code: 'TRIAL_PLAN_MISSING',
                });
            }

            const days = Math.max(
                1,
                Number(plan.rows[0].duration_days) || 7,
            );

            await client.query(
                `INSERT INTO public.driver_subscriptions
                    (driver_id, plan_id, status, starts_at, expires_at)
                 VALUES (
                    $1, $2, 'active', NOW(),
                    NOW() + make_interval(days => $3)
                 )`,
                [req.driverId!, plan.rows[0].id, days],
            );

            await client.query(
                `UPDATE public.drivers
                    SET trial_used = true,
                        updated_at = NOW()
                  WHERE id = $1`,
                [req.driverId!],
            );

            await client.query('COMMIT');

            const subscription = await loadSubscription(req.driverId!);

            return res.status(201).json({
                success: true,
                subscription,
            });
        } catch (err: any) {
            await client.query('ROLLBACK');

            console.error(
                '[DriverSubscription] /trial:',
                err?.message ?? err,
            );

            return res.status(500).json({
                success: false,
                message: 'Could not activate free trial.',
                code: 'TRIAL_ACTIVATION_FAILED',
            });
        } finally {
            client.release();
        }
    },
);

// ================================================================
// POST /initialize
// ================================================================

router.post(
    '/initialize',
    requireDriver,
    async (req: AuthedRequest, res: Response) => {
        try {
            const { plan_id, provider, phone } = req.body ?? {};

            if (!plan_id) {
                return res.status(400).json({
                    success: false,
                    message: 'plan_id is required.',
                    code: 'PLAN_ID_MISSING',
                });
            }

            const psProvider = toPaystackProvider(String(provider || ''));

            if (!psProvider) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid Mobile Money provider.',
                    code: 'INVALID_PROVIDER',
                });
            }

            const normalizedPhone = String(phone || '').replace(/\D/g, '');

            if (normalizedPhone.length < 10) {
                return res.status(400).json({
                    success: false,
                    message: 'A valid phone number is required.',
                    code: 'INVALID_PHONE',
                });
            }

            const planResult = await pool.query(
                `SELECT id, price, currency
                   FROM public.subscription_plans
                  WHERE id = $1
                    AND is_active = true
                    AND type <> 'trial'`,
                [plan_id],
            );

            if (planResult.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Paid subscription plan not found.',
                    code: 'PLAN_NOT_FOUND',
                });
            }

            const plan = planResult.rows[0];
            const amountPesewas = Math.round(Number(plan.price) * 100);
            const currency = String(plan.currency || 'GHS').toUpperCase();

            if (!Number.isFinite(amountPesewas) || amountPesewas < 100) {
                return res.status(400).json({
                    success: false,
                    message: 'Plan amount is invalid.',
                    code: 'INVALID_AMOUNT',
                });
            }

            if (currency !== 'GHS') {
                return res.status(400).json({
                    success: false,
                    message: 'Mobile Money subscriptions must be charged in GHS.',
                    code: 'INVALID_CURRENCY',
                });
            }

            const driverResult = await pool.query(
                `SELECT email FROM public.drivers WHERE id = $1`,
                [req.driverId!],
            );

            const email =
                driverResult.rows[0]?.email ||
                `driver-${req.driverId}@tegaara.app`;

            const charge = await paystackRequest('/charge', 'POST', {
                email,
                amount: amountPesewas,
                currency,
                mobile_money: {
                    phone: normalizedPhone,
                    provider: psProvider,
                },
            });

            const data = charge.data?.data ?? {};
            const reference = String(data.reference || '');
            const status = String(data.status || '').toLowerCase();
            const failure = resolvePaystackFailure(charge);

            // A definite failure must not be treated as a pending payment.
            const isDefiniteFailure =
                failure.insufficientFunds ||
                failure.code === 'MOMO_LIMIT_REACHED' ||
                status === 'failed' ||
                status === 'reversed' ||
                (
                    !charge.ok &&
                    charge.status >= 400 &&
                    charge.status < 500
                );

            if (isDefiniteFailure) {
                if (reference) {
                    await pool.query(
                        `INSERT INTO public.driver_subscription_payments
                            (driver_id, plan_id, reference, amount, currency,
                             provider, phone, status, created_at, updated_at)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, 'failed', NOW(), NOW())
                         ON CONFLICT (reference) DO UPDATE
                            SET status = 'failed',
                                updated_at = NOW()
                          WHERE public.driver_subscription_payments.status <> 'success'`,
                        [
                            req.driverId!,
                            plan.id,
                            reference,
                            Number(plan.price),
                            currency,
                            psProvider,
                            normalizedPhone,
                        ],
                    );
                }

                const failureCode = failure.insufficientFunds
                    ? 'INSUFFICIENT_FUNDS'
                    : failure.code === 'MOMO_LIMIT_REACHED'
                        ? 'MOMO_LIMIT_REACHED'
                        : failure.code || 'PAYMENT_FAILED';

                const failureMessage = failure.insufficientFunds
                    ? INSUFFICIENT_FUNDS_MESSAGE
                    : failure.code === 'MOMO_LIMIT_REACHED'
                        ? MOMO_LIMIT_MESSAGE
                        : PAYMENT_FAILED_MESSAGE;

                return res.status(
                    failure.insufficientFunds ? 402 : 400,
                ).json({
                    success: false,
                    status: 'failed',
                    code: failureCode,
                    reference: reference || null,
                    message: failureMessage,
                });
            }

            if (!reference) {
                return res.status(502).json({
                    success: false,
                    status: 'failed',
                    code: 'PAYSTACK_REFERENCE_MISSING',
                    message: PAYMENT_FAILED_MESSAGE,
                });
            }

            // Save pending payment.
            await pool.query(
                `INSERT INTO public.driver_subscription_payments
                    (driver_id, plan_id, reference, amount, currency,
                     provider, phone, status, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', NOW(), NOW())
                 ON CONFLICT (reference) DO NOTHING`,
                [
                    req.driverId!,
                    plan.id,
                    reference,
                    Number(plan.price),
                    currency,
                    psProvider,
                    normalizedPhone,
                ],
            );

            const needsOtp = isOtpStatus(status);

            return res.status(200).json({
                success: true,
                reference,
                status: status || 'pending',
                needs_otp: needsOtp,
                message:
                    data.display_text ||
                    data.gateway_response ||
                    data.message ||
                    charge.data?.message ||
                    '',
                displayText:
                    data.display_text ||
                    data.gateway_response ||
                    data.message ||
                    charge.data?.message ||
                    '',
            });
        } catch (err: any) {
            console.error(
                '[DriverSubscription] /initialize:',
                err?.message ?? err,
            );

            return res.status(500).json({
                success: false,
                status: 'failed',
                code: 'PAYMENT_INITIALIZATION_FAILED',
                message: 'Could not start the payment. Please try again.',
            });
        }
    },
);

// ================================================================
// POST /submit-otp
// ================================================================

router.post(
    '/submit-otp',
    requireDriver,
    async (req: AuthedRequest, res: Response) => {
        try {
            const { reference, otp } = req.body ?? {};

            if (!reference || !otp) {
                return res.status(400).json({
                    success: false,
                    status: 'send_otp',
                    code: 'OTP_SUBMISSION_FAILED',
                    message: 'Reference and verification code are required.',
                });
            }

            const payment = await pool.query(
                `SELECT id, status, plan_id
                   FROM public.driver_subscription_payments
                  WHERE reference = $1 AND driver_id = $2
                  LIMIT 1`,
                [reference, req.driverId!],
            );

            if (payment.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    status: 'failed',
                    code: 'PAYMENT_NOT_FOUND',
                    message: 'Payment reference not found.',
                });
            }

            if (payment.rows[0].status === 'success') {
                return res.status(200).json({
                    success: true,
                    status: 'success',
                    alreadyApplied: true,
                    subscription: await loadSubscription(req.driverId!),
                });
            }

            if (payment.rows[0].status === 'failed') {
                return res.status(400).json({
                    success: false,
                    status: 'failed',
                    code: 'PAYMENT_FAILED',
                    message: 'This payment attempt has failed. Start a new payment.',
                });
            }

            const otpRes = await paystackRequest(
                '/charge/submit_otp',
                'POST',
                { reference, otp: String(otp).trim() },
            );

            const data = otpRes.data?.data ?? {};
            const status = String(data.status || '').toLowerCase();
            const failure = resolvePaystackFailure(otpRes);

            if (failure.insufficientFunds) {
                await markDriverPaymentFailed(reference, req.driverId!);

                return res.status(402).json({
                    success: false,
                    status: 'failed',
                    code: 'INSUFFICIENT_FUNDS',
                    reference,
                    message: INSUFFICIENT_FUNDS_MESSAGE,
                });
            }

            if (failure.code === 'MOMO_LIMIT_REACHED') {
                await markDriverPaymentFailed(reference, req.driverId!);

                return res.status(400).json({
                    success: false,
                    status: 'failed',
                    code: 'MOMO_LIMIT_REACHED',
                    reference,
                    message: MOMO_LIMIT_MESSAGE,
                });
            }

            // An incorrect OTP should allow the user to try again.
            if (
                isOtpStatus(status) ||
                (!otpRes.ok && otpRes.status === 400)
            ) {
                return res.status(400).json({
                    success: false,
                    status: 'send_otp',
                    code: 'OTP_SUBMISSION_FAILED',
                    reference,
                    message:
                        'The verification code could not be accepted. Please check it and try again.',
                });
            }

            if (status === 'failed' || status === 'reversed') {
                await markDriverPaymentFailed(reference, req.driverId!);

                return res.status(400).json({
                    success: false,
                    status: 'failed',
                    code: failure.code,
                    reference,
                    message: failure.message,
                });
            }

            if (isSuccessfulStatus(status)) {
                return finalizeSuccessfulCharge(
                    reference,
                    req.driverId!,
                    res,
                );
            }

            return res.status(200).json({
                success: false,
                status: status || 'pending',
                needs_otp: false,
                reference,
                message:
                    'Your payment is being processed. Please wait and check your payment history.',
            });
        } catch (err: any) {
            console.error(
                '[DriverSubscription] /submit-otp:',
                err?.message ?? err,
            );

            return res.status(500).json({
                success: false,
                status: 'pending',
                code: 'OTP_SUBMISSION_ERROR',
                message: 'Could not submit verification code. Please try again.',
            });
        }
    },
);

// ================================================================
// FINALIZE SUCCESSFUL PAYMENT
// Only called after Paystack reports success.
// ================================================================

async function finalizeSuccessfulCharge(
    reference: string,
    driverId: number,
    res: Response,
): Promise<Response> {
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const paymentResult = await client.query(
            `SELECT id, plan_id, status
               FROM public.driver_subscription_payments
              WHERE reference = $1 AND driver_id = $2
              FOR UPDATE`,
            [reference, driverId],
        );

        if (paymentResult.rows.length === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                success: false,
                status: 'failed',
                message: 'Payment record not found.',
            });
        }

        const payment = paymentResult.rows[0];

        if (payment.status === 'success') {
            await client.query('COMMIT');

            return res.status(200).json({
                success: true,
                status: 'success',
                alreadyApplied: true,
                subscription: await loadSubscription(driverId),
            });
        }

        if (payment.status === 'failed') {
            await client.query('ROLLBACK');

            return res.status(409).json({
                success: false,
                status: 'failed',
                code: 'PAYMENT_ALREADY_FAILED',
                message: 'This payment attempt has already failed.',
            });
        }

        const planResult = await client.query(
            `SELECT duration_days
               FROM public.subscription_plans
              WHERE id = $1 AND is_active = true`,
            [payment.plan_id],
        );

        if (planResult.rows.length === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                success: false,
                status: 'pending',
                code: 'SUBSCRIPTION_PLAN_NOT_FOUND',
                message: 'The subscription plan could not be found.',
            });
        }

        const days = Math.max(
            1,
            Number(planResult.rows[0].duration_days) || 30,
        );

        // Lock driver row to serialize subscription renewals.
        await client.query(
            `SELECT id
               FROM public.drivers
              WHERE id = $1
              FOR UPDATE`,
            [driverId],
        );

        const expiryResult = await client.query(
            `SELECT MAX(expires_at) AS latest_expiry
               FROM public.driver_subscriptions
              WHERE driver_id = $1
                AND status = 'active'
                AND expires_at > NOW()`,
            [driverId],
        );

        const latestExpiry = expiryResult.rows[0]?.latest_expiry ?? null;

        await client.query(
            `INSERT INTO public.driver_subscriptions
                (driver_id, plan_id, status, starts_at, expires_at)
             VALUES (
                $1,
                $2,
                'active',
                GREATEST(COALESCE($3::timestamptz, NOW()), NOW()),
                GREATEST(COALESCE($3::timestamptz, NOW()), NOW())
                    + make_interval(days => $4)
             )`,
            [driverId, payment.plan_id, latestExpiry, days],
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

        return res.status(200).json({
            success: true,
            status: 'success',
            alreadyApplied: false,
            subscription: await loadSubscription(driverId),
        });
    } catch (err: any) {
        await client.query('ROLLBACK');

        console.error(
            '[DriverSubscription] finalizeSuccessfulCharge:',
            err?.message ?? err,
        );

        return res.status(503).json({
            success: false,
            status: 'pending',
            code: 'PAYMENT_CREDIT_PENDING',
            message:
                'Payment confirmed. Your subscription is being activated. Please check again shortly.',
        });
    } finally {
        client.release();
    }
}

// ================================================================
// PAYMENT VERIFICATION
// ================================================================

const verifyHandler = async (
    req: AuthedRequest,
    res: Response,
): Promise<Response | void> => {
    try {
        const reference = firstParam(req.params.reference);

        if (!reference) {
            return res.status(400).json({
                success: false,
                status: 'failed',
                message: 'Missing payment reference.',
            });
        }

        const paymentResult = await pool.query(
            `SELECT status, plan_id
               FROM public.driver_subscription_payments
              WHERE reference = $1 AND driver_id = $2
              LIMIT 1`,
            [reference, req.driverId!],
        );

        if (paymentResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                status: 'failed',
                message: 'Payment reference not found.',
            });
        }

        const payment = paymentResult.rows[0];

        if (payment.status === 'success') {
            return res.status(200).json({
                success: true,
                status: 'success',
                alreadyApplied: true,
                subscription: await loadSubscription(req.driverId!),
            });
        }

        if (payment.status === 'failed') {
            return res.status(200).json({
                success: false,
                status: 'failed',
                code: 'PAYMENT_FAILED',
                reference,
                message:
                    'This payment attempt failed. Please start a new payment.',
            });
        }

        const check = await paystackRequest(
            `/charge/${encodeURIComponent(reference)}`,
            'GET',
        );

        const data = check.data?.data ?? {};
        const status = String(data.status || '').toLowerCase();
        const failure = resolvePaystackFailure(check);

        if (failure.insufficientFunds) {
            await markDriverPaymentFailed(reference, req.driverId!);

            return res.status(402).json({
                success: false,
                status: 'failed',
                code: 'INSUFFICIENT_FUNDS',
                reference,
                message: INSUFFICIENT_FUNDS_MESSAGE,
            });
        }

        if (failure.code === 'MOMO_LIMIT_REACHED') {
            await markDriverPaymentFailed(reference, req.driverId!);

            return res.status(200).json({
                success: false,
                status: 'failed',
                code: 'MOMO_LIMIT_REACHED',
                reference,
                message: MOMO_LIMIT_MESSAGE,
            });
        }

        // Verification API errors do not automatically mean payment failed.
        if (!check.ok) {
            return res.status(200).json({
                success: false,
                status: 'pending',
                code: 'PAYMENT_VERIFICATION_PENDING',
                reference,
                message:
                    'We could not confirm your payment yet. Please wait and check your payment history.',
            });
        }

        if (isSuccessfulStatus(status)) {
            return finalizeSuccessfulCharge(
                reference,
                req.driverId!,
                res,
            );
        }

        if (isOtpStatus(status)) {
            return res.status(200).json({
                success: false,
                status: 'send_otp',
                needs_otp: true,
                reference,
                message:
                    'Enter the verification code sent to your phone.',
            });
        }

        if (status === 'failed' || status === 'reversed') {
            await markDriverPaymentFailed(reference, req.driverId!);

            return res.status(200).json({
                success: false,
                status: 'failed',
                code: failure.code,
                reference,
                message: failure.message,
            });
        }

        return res.status(200).json({
            success: false,
            status: status || 'pending',
            reference,
            message:
                'Your payment is still being processed. Please wait and check your payment history.',
        });
    } catch (err: any) {
        console.error(
            '[DriverSubscription] /verify:',
            err?.message ?? err,
        );

        return res.status(500).json({
            success: false,
            status: 'pending',
            code: 'PAYMENT_VERIFICATION_ERROR',
            message: 'Could not verify payment. Please try again.',
        });
    }
};

router.get('/verify/:reference', requireDriver, verifyHandler);
router.post('/verify/:reference', requireDriver, verifyHandler);

// ================================================================
// GET /payments
// ================================================================

router.get(
    '/payments',
    requireDriver,
    async (req: AuthedRequest, res: Response) => {
        try {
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
                 ORDER BY dsp.created_at DESC
                 LIMIT $2`,
                [req.driverId!, limit],
            );

            return res.status(200).json({
                success: true,
                payments: result.rows,
            });
        } catch (err: any) {
            console.error(
                '[DriverSubscription] /payments:',
                err?.message ?? err,
            );

            return res.status(500).json({
                success: false,
                message: 'Failed to fetch payment history.',
            });
        }
    },
);

export default router;