
// src/routes/driverSubscriptionRoutes.ts

import {
    Router,
    Request,
    Response,
    NextFunction,
} from 'express';

import pool from '../config/database';
import { firebaseAuth } from '../config/firebase';

// ================================================================
// PAYSTACK CONFIGURATION
// ================================================================

const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || '';
const PAYSTACK_BASE = 'https://api.paystack.co';
const PAYSTACK_TIMEOUT_MS = 20000;

const router = Router();

// ================================================================
// AUTHENTICATED DRIVER REQUEST
// ================================================================

interface AuthedRequest extends Request {
    driverId?: number;
    driverUid?: string;
}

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

    const token = header.substring('Bearer '.length).trim();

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

        const driver = await pool.query(
            `SELECT id
             FROM public.drivers
             WHERE uid = $1
             LIMIT 1`,
            [decoded.uid],
        );

        if (driver.rows.length === 0) {
            res.status(404).json({
                success: false,
                message: 'Driver not found.',
                code: 'DRIVER_NOT_FOUND',
            });
            return;
        }

        req.driverUid = decoded.uid;
        req.driverId = driver.rows[0].id;

        next();
    } catch (err: any) {
        console.error(
            'Firebase verification failed:',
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

    return Array.isArray(value)
        ? value[0] ?? ''
        : value;
};

// ================================================================
// NORMALIZE MOBILE MONEY PROVIDER
// ================================================================

function toPaystackProvider(
    code: string,
): 'mtn' | 'vod' | 'atl' | null {
    const lower = String(code || '').toLowerCase();

    if (lower.includes('mtn')) {
        return 'mtn';
    }

    if (
        lower.includes('vod') ||
        lower.includes('telecel')
    ) {
        return 'vod';
    }

    if (
        lower.includes('atl') ||
        lower.includes('airtel') ||
        lower.includes('tigo')
    ) {
        return 'atl';
    }

    return null;
}

// ================================================================
// MOBILE MONEY ERROR CLASSIFICATION
// ================================================================

interface MomoError {
    code: string;
    message: string;
}

function classifyInitialMomoError(
    ...messages: unknown[]
): MomoError | null {
    const raw = messages
        .filter(Boolean)
        .map(value => String(value))
        .join(' ')
        .toLowerCase()
        .replace(/[\s-]+/g, '_');

    // IMPORTANT:
    // Check ambiguous provider messages FIRST.
    // For example:
    // LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED
    // does not prove that the wallet has insufficient funds.

    if (
        raw.includes(
            'low_balance_or_payee_limit_reached_or_not_allowed',
        ) ||
        raw.includes('payee_limit_reached') ||
        raw.includes('payer_limit_reached') ||
        raw.includes('limit_exceeded') ||
        raw.includes('limit_reached') ||
        raw.includes('not_allowed')
    ) {
        return {
            code: 'MOMO_BALANCE_OR_LIMIT',
            message:
                'Your Mobile Money payment could not be approved. ' +
                'Your wallet may have insufficient funds, reached a transaction limit, ' +
                'or have a payment restriction. Please check your wallet balance and limits, ' +
                'then try again.',
        };
    }

    // Explicit insufficient-balance messages.
    if (
        raw.includes('insufficient_funds') ||
        raw.includes('insufficient_balance') ||
        raw.includes('insufficient_amount') ||
        raw.includes('not_enough_money') ||
        raw.includes('low_balance') ||
        raw.includes('balance_is_insufficient') ||
        raw.includes('insufficient_amount_in_wallet')
    ) {
        return {
            code: 'INSUFFICIENT_FUNDS',
            message:
                'Insufficient balance: insufficient amount in your wallet. ' +
                'Please top up and try again later.',
        };
    }

    return null;
}

// ================================================================
// PAYSTACK REQUEST
// ================================================================

async function paystackRequest(
    path: string,
    method: 'GET' | 'POST' = 'GET',
    body?: Record<string, unknown>,
): Promise<{
    ok: boolean;
    status: number;
    data: any;
}> {
    if (!PAYSTACK_SECRET) {
        throw new Error(
            'PAYSTACK_SECRET_KEY is not configured.',
        );
    }

    const response = await fetch(
        `${PAYSTACK_BASE}${path}`,
        {
            method,
            headers: {
                Authorization: `Bearer ${PAYSTACK_SECRET}`,
                'Content-Type': 'application/json',
            },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(PAYSTACK_TIMEOUT_MS),
        },
    );

    let data: any = {};

    try {
        data = await response.json();
    } catch {
        // Ignore invalid JSON.
    }

    return {
        ok: response.ok,
        status: response.status,
        data,
    };
}

// ================================================================
// LOAD CURRENT DRIVER SUBSCRIPTION
// ================================================================

async function loadSubscription(
    driverId: number,
): Promise<any | null> {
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
         ORDER BY ds.created_at DESC
         LIMIT 1`,
        [driverId],
    );

    if (result.rows.length === 0) {
        return null;
    }

    const row = result.rows[0];

    if (
        row.status === 'active' &&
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
        ...row,
        type: row.plan_type,
        trial_used: !!row.trial_used,
    };
}

// ================================================================
// FINALIZE SUCCESSFUL PAYMENT
// ================================================================

async function finalizeSuccessfulCharge(
    reference: string,
    driverId: number,
    res: Response,
    knownPlanId?: number,
): Promise<Response> {
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const pay = await client.query(
            `SELECT
                id,
                plan_id,
                status
             FROM public.driver_subscription_payments
             WHERE reference = $1
               AND driver_id = $2
             FOR UPDATE`,
            [reference, driverId],
        );

        if (pay.rows.length === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                success: false,
                status: 'failed',
                code: 'PAYMENT_NOT_FOUND',
                message: 'Payment record not found.',
            });
        }

        const row = pay.rows[0];

        // Prevent duplicate subscription activation.
        if (row.status === 'success') {
            await client.query('COMMIT');

            const subscription = await loadSubscription(driverId);

            return res.status(200).json({
                success: true,
                status: 'success',
                alreadyApplied: true,
                payment_confirmed: true,
                subscription,
                message: 'Payment has already been completed.',
            });
        }

        const planId = knownPlanId ?? row.plan_id;

        const plan = await client.query(
            `SELECT duration_days
             FROM public.subscription_plans
             WHERE id = $1`,
            [planId],
        );

        if (plan.rows.length === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                success: false,
                status: 'failed',
                code: 'PLAN_NOT_FOUND',
                message: 'Subscription plan not found.',
            });
        }

        const days =
            Number(plan.rows[0].duration_days) || 30;

        // Activate subscription.
        await client.query(
            `INSERT INTO public.driver_subscriptions
                (
                    driver_id,
                    plan_id,
                    status,
                    starts_at,
                    expires_at
                )
             VALUES (
                $1,
                $2,
                'active',
                NOW(),
                NOW() + ($3 || ' days')::interval
             )`,
            [
                driverId,
                planId,
                String(days),
            ],
        );

        // Mark payment successful.
        await client.query(
            `UPDATE public.driver_subscription_payments
             SET status = 'success',
                 paid_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1`,
            [row.id],
        );

        await client.query('COMMIT');

        const subscription = await loadSubscription(driverId);

        return res.status(200).json({
            success: true,
            status: 'success',
            alreadyApplied: false,
            payment_confirmed: true,
            subscription,
            message: 'Payment successful. Subscription activated.',
        });
    } catch (err: any) {
        await client.query('ROLLBACK');

        console.error(
            'finalizeSuccessfulCharge:',
            err?.message ?? err,
        );

        return res.status(503).json({
            success: false,
            status: 'pending',
            payment_confirmed: false,
            code: 'PAYMENT_CREDIT_PENDING',
            message:
                'Payment confirmed. Activating subscription. Please check again shortly.',
        });
    } finally {
        client.release();
    }
}

// ================================================================
// GET /api/drivers/subscription/plans
// ================================================================

router.get(
    '/plans',
    async (_req: Request, res: Response) => {
        try {
            const result = await pool.query(
                `SELECT
                    id,
                    name,
                    type,
                    price,
                    currency,
                    duration_days,
                    is_active,
                    sort_order
                 FROM public.subscription_plans
                 WHERE is_active = true
                 ORDER BY sort_order NULLS LAST, id ASC`,
            );

            return res.status(200).json({
                success: true,
                plans: result.rows,
            });
        } catch (err: any) {
            console.error('/plans:', err?.message ?? err);

            return res.status(500).json({
                success: false,
                message: 'Failed to fetch subscription plans.',
            });
        }
    },
);

// ================================================================
// GET /api/drivers/subscription/current
// ================================================================

router.get(
    '/current',
    requireDriver,
    async (req: AuthedRequest, res: Response) => {
        try {
            const subscription = await loadSubscription(
                req.driverId!,
            );

            return res.status(200).json({
                success: true,
                subscription,
            });
        } catch (err: any) {
            console.error('/current:', err?.message ?? err);

            return res.status(500).json({
                success: false,
                message: 'Failed to fetch current subscription.',
            });
        }
    },
);

// ================================================================
// POST /api/drivers/subscription/trial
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
                   AND status = 'active'
                   AND (
                       expires_at IS NULL
                       OR expires_at > NOW()
                   )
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

            const days =
                Number(plan.rows[0].duration_days) || 7;

            await client.query(
                `INSERT INTO public.driver_subscriptions
                    (driver_id, plan_id, status, starts_at, expires_at)
                 VALUES (
                    $1,
                    $2,
                    'active',
                    NOW(),
                    NOW() + ($3 || ' days')::interval
                 )`,
                [
                    req.driverId!,
                    plan.rows[0].id,
                    String(days),
                ],
            );

            await client.query(
                `UPDATE public.drivers
                 SET trial_used = true,
                     updated_at = NOW()
                 WHERE id = $1`,
                [req.driverId!],
            );

            await client.query('COMMIT');

            const subscription = await loadSubscription(
                req.driverId!,
            );

            return res.status(201).json({
                success: true,
                subscription,
            });
        } catch (err: any) {
            await client.query('ROLLBACK');

            console.error('/trial:', err?.message ?? err);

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
// POST /api/drivers/subscription/initialize
//
// Checks Paystack's initial response BEFORE Flutter receives
// the OTP instruction.
//
// IMPORTANT: Paystack does not expose the customer's actual
// Mobile Money wallet balance through a separate balance API.
// This checks the provider's charge response instead.
// ================================================================

router.post(
    '/initialize',
    requireDriver,
    async (req: AuthedRequest, res: Response) => {
        try {
            const {
                plan_id,
                provider,
                phone,
            } = req.body ?? {};

            if (!plan_id) {
                return res.status(400).json({
                    success: false,
                    message: 'plan_id is required.',
                    code: 'PLAN_ID_MISSING',
                });
            }

            const psProvider = toPaystackProvider(
                String(provider || ''),
            );

            if (!psProvider) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid Mobile Money provider.',
                    code: 'INVALID_PROVIDER',
                });
            }

            const cleanPhone = String(phone || '')
                .replace(/\D/g, '');

            if (cleanPhone.length < 10) {
                return res.status(400).json({
                    success: false,
                    message: 'A valid phone number is required.',
                    code: 'INVALID_PHONE',
                });
            }

            // Get active plan.
            const plan = await pool.query(
                `SELECT id, price, currency
                 FROM public.subscription_plans
                 WHERE id = $1
                   AND is_active = true`,
                [plan_id],
            );

            if (plan.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Plan not found.',
                    code: 'PLAN_NOT_FOUND',
                });
            }

            const p = plan.rows[0];

            const amountPesewas = Math.round(
                Number(p.price) * 100,
            );

            if (
                !Number.isFinite(amountPesewas) ||
                amountPesewas < 100
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Plan amount is invalid.',
                    code: 'INVALID_AMOUNT',
                });
            }

            // Get driver email.
            const driver = await pool.query(
                `SELECT email
                 FROM public.drivers
                 WHERE id = $1`,
                [req.driverId!],
            );

            const email =
                driver.rows[0]?.email ||
                `driver-${req.driverId}@tegaara.app`;

            // ------------------------------------------------
            // INITIAL PAYSTACK CHARGE
            // ------------------------------------------------

            const charge = await paystackRequest(
                '/charge',
                'POST',
                {
                    email,
                    amount: amountPesewas,
                    currency: p.currency || 'GHS',
                    mobile_money: {
                        phone: cleanPhone,
                        provider: psProvider,
                    },
                },
            );

            const data = charge.data?.data ?? {};

            const reference: string =
                data.reference || '';

            const status = String(
                data.status || '',
            ).toLowerCase();

            const providerMessages = [
                charge.data?.message,
                data.message,
                data.gateway_response,
                data.display_text,
            ];

            console.log(
                'Driver subscription initial charge:',
                {
                    driverId: req.driverId,
                    provider: psProvider,
                    amount: p.price,
                    status,
                    reference,
                    httpStatus: charge.status,
                    providerMessages: providerMessages.filter(Boolean),
                },
            );

            // ------------------------------------------------
            // CHECK MOBILE MONEY ERROR BEFORE OTP
            // ------------------------------------------------

            const initialError =
                classifyInitialMomoError(
                    ...providerMessages,
                );

            const providerRejected =
                !charge.ok ||
                charge.data?.status !== true ||
                status === 'failed';

            if (providerRejected) {
                // Save failed attempt if reference exists.
                if (reference) {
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
                         VALUES (
                            $1, $2, $3, $4, $5, $6, $7,
                            'failed', NOW(), NOW()
                         )
                         ON CONFLICT (reference) DO NOTHING`,
                        [
                            req.driverId!,
                            p.id,
                            reference,
                            Number(p.price),
                            p.currency || 'GHS',
                            psProvider,
                            cleanPhone,
                        ],
                    );
                }

                if (initialError) {
                    return res.status(402).json({
                        success: false,
                        status: 'failed',
                        payment_initialized: false,
                        payment_confirmed: false,
                        code: initialError.code,
                        message: initialError.message,
                    });
                }

                return res.status(502).json({
                    success: false,
                    status: 'failed',
                    payment_initialized: false,
                    payment_confirmed: false,
                    code: 'MOMO_INITIALIZATION_FAILED',
                    message:
                        charge.data?.message ||
                        'Your Mobile Money payment could not be initiated. Please try again.',
                });
            }

            if (!reference) {
                return res.status(502).json({
                    success: false,
                    status: 'failed',
                    payment_initialized: false,
                    payment_confirmed: false,
                    code: 'PAYMENT_REFERENCE_MISSING',
                    message:
                        'Payment provider did not return a reference.',
                });
            }

            // ------------------------------------------------
            // SAVE PAYMENT AS PENDING
            // ------------------------------------------------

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
                        created_at
                    )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', NOW())
                 ON CONFLICT (reference) DO NOTHING`,
                [
                    req.driverId!,
                    p.id,
                    reference,
                    Number(p.price),
                    p.currency || 'GHS',
                    psProvider,
                    cleanPhone,
                ],
            );

            // ------------------------------------------------
            // DETERMINE NEXT PAYMENT ACTION
            // ------------------------------------------------

            const needsOtp = [
                'send_otp',
                'send-otp',
                'otp',
            ].includes(status);

            const needsAction =
                status === 'pay_offline';

            // If Paystack confirms payment immediately.
            if (
                status === 'success' ||
                status === 'successful' ||
                status === 'completed'
            ) {
                return await finalizeSuccessfulCharge(
                    reference,
                    req.driverId!,
                    res,
                    p.id,
                );
            }

            return res.status(200).json({
                success: true,
                payment_initialized: true,
                payment_confirmed: false,
                reference,
                status: status || 'pending',
                needs_otp: needsOtp,
                needs_action: needsAction,
                message:
                    data.display_text ||
                    data.message ||
                    charge.data?.message ||
                    'Payment initiated. Please follow the instructions on your Mobile Money phone.',
            });
        } catch (err: any) {
            console.error(
                '/initialize:',
                err?.message ?? err,
            );

            return res.status(500).json({
                success: false,
                status: 'failed',
                payment_initialized: false,
                payment_confirmed: false,
                message: 'Could not start the payment.',
                code: 'PAYMENT_INITIALIZATION_ERROR',
            });
        }
    },
);

// ================================================================
// POST /api/drivers/subscription/submit-otp
// ================================================================

router.post(
    '/submit-otp',
    requireDriver,
    async (req: AuthedRequest, res: Response) => {
        try {
            const {
                reference,
                otp,
            } = req.body ?? {};

            if (!reference || !otp) {
                return res.status(400).json({
                    success: false,
                    status: 'send_otp',
                    code: 'OTP_SUBMISSION_FAILED',
                    message: 'Reference and OTP are required.',
                });
            }

            // Confirm payment belongs to this driver.
            const payment = await pool.query(
                `SELECT id, plan_id, status
                 FROM public.driver_subscription_payments
                 WHERE reference = $1
                   AND driver_id = $2
                 LIMIT 1`,
                [
                    reference,
                    req.driverId!,
                ],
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
                const subscription = await loadSubscription(
                    req.driverId!,
                );

                return res.status(200).json({
                    success: true,
                    status: 'success',
                    alreadyApplied: true,
                    payment_confirmed: true,
                    subscription,
                    message: 'Payment has already been completed.',
                });
            }

            // Submit OTP to Paystack.
            const otpRes = await paystackRequest(
                '/charge/submit_otp',
                'POST',
                {
                    reference: String(reference),
                    otp: String(otp).trim(),
                },
            );

            const data = otpRes.data?.data ?? {};

            const status = String(
                data.status || '',
            ).toLowerCase();

            const providerMessage = [
                otpRes.data?.message,
                data.message,
                data.display_text,
                data.gateway_response,
            ]
                .filter(Boolean)
                .join(' ');

            console.log(
                'Driver subscription OTP response:',
                {
                    reference,
                    httpStatus: otpRes.status,
                    status,
                    message: providerMessage,
                },
            );

            // Check provider-reported balance or limit errors.
            const paymentError =
                classifyInitialMomoError(providerMessage);

            if (paymentError) {
                const isBalanceOrLimit =
                    paymentError.code === 'INSUFFICIENT_FUNDS' ||
                    paymentError.code === 'MOMO_BALANCE_OR_LIMIT';

                if (isBalanceOrLimit) {
                    await pool.query(
                        `UPDATE public.driver_subscription_payments
                         SET status = 'failed',
                             updated_at = NOW()
                         WHERE reference = $1
                           AND driver_id = $2
                           AND status <> 'success'`,
                        [
                            reference,
                            req.driverId!,
                        ],
                    );

                    return res.status(402).json({
                        success: false,
                        status: 'failed',
                        payment_confirmed: false,
                        code: paymentError.code,
                        message: paymentError.message,
                    });
                }
            }

            // Payment confirmed.
            if (
                status === 'success' ||
                status === 'successful' ||
                status === 'completed'
            ) {
                return await finalizeSuccessfulCharge(
                    String(reference),
                    req.driverId!,
                    res,
                    payment.rows[0].plan_id,
                );
            }

            // OTP still required.
            if (
                status === 'send_otp' ||
                status === 'send-otp'
            ) {
                return res.status(400).json({
                    success: false,
                    status: 'send_otp',
                    needs_otp: true,
                    code: 'OTP_SUBMISSION_FAILED',
                    message:
                        providerMessage ||
                        'OTP verification was unsuccessful. Please try again.',
                });
            }

            // Explicit failed payment.
            if (
                status === 'failed' ||
                status === 'reversed' ||
                status === 'timeout' ||
                status === 'abandoned'
            ) {
                await pool.query(
                    `UPDATE public.driver_subscription_payments
                     SET status = $2,
                         updated_at = NOW()
                     WHERE reference = $1
                       AND driver_id = $3
                       AND status <> 'success'`,
                    [
                        reference,
                        status,
                        req.driverId!,
                    ],
                );

                return res.status(402).json({
                    success: false,
                    status: 'failed',
                    payment_confirmed: false,
                    code: 'PAYMENT_FAILED',
                    message:
                        providerMessage ||
                        'Payment could not be completed. Please try again.',
                });
            }

            // Still processing. Do not activate subscription.
            return res.status(200).json({
                success: false,
                status: status || 'pending',
                payment_confirmed: false,
                needs_otp: false,
                reference,
                message:
                    providerMessage ||
                    'Payment is still being processed. Please wait.',
            });
        } catch (err: any) {
            console.error(
                '/submit-otp:',
                err?.message ?? err,
            );

            return res.status(500).json({
                success: false,
                status: 'pending',
                payment_confirmed: false,
                code: 'OTP_PROCESSING_ERROR',
                message:
                    'Could not process payment verification. Please check your payment status.',
            });
        }
    },
);

// ================================================================
// GET /api/drivers/subscription/verify/:reference
// ================================================================

router.get(
    '/verify/:reference',
    requireDriver,
    async (req: AuthedRequest, res: Response) => {
        try {
            const reference = firstParam(
                req.params.reference,
            );

            if (!reference) {
                return res.status(400).json({
                    success: false,
                    status: 'failed',
                    message: 'Missing payment reference.',
                });
            }

            // Check local payment record.
            const payment = await pool.query(
                `SELECT status, plan_id
                 FROM public.driver_subscription_payments
                 WHERE reference = $1
                   AND driver_id = $2
                 LIMIT 1`,
                [
                    reference,
                    req.driverId!,
                ],
            );

            if (payment.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    status: 'failed',
                    message: 'Payment reference not found.',
                });
            }

            // Already successfully applied.
            if (payment.rows[0].status === 'success') {
                const subscription = await loadSubscription(
                    req.driverId!,
                );

                return res.status(200).json({
                    success: true,
                    status: 'success',
                    alreadyApplied: true,
                    payment_confirmed: true,
                    subscription,
                });
            }

            // Verify with Paystack.
            const check = await paystackRequest(
                `/charge/${encodeURIComponent(reference)}`,
                'GET',
            );

            if (
                !check.ok ||
                check.data?.status !== true
            ) {
                console.error(
                    'Paystack verification failed:',
                    {
                        reference,
                        httpStatus: check.status,
                        response: check.data,
                    },
                );

                return res.status(502).json({
                    success: false,
                    status: 'pending',
                    code: 'PAYSTACK_VERIFICATION_UNAVAILABLE',
                    message:
                        check.data?.message ||
                        'Could not check payment status. Please try again.',
                });
            }

            const data = check.data?.data ?? {};

            const status = String(
                data.status || '',
            ).toLowerCase();

            const providerMessage = [
                check.data?.message,
                data.message,
                data.display_text,
                data.gateway_response,
            ]
                .filter(Boolean)
                .join(' ');

            // Successful charge.
            if (
                status === 'success' ||
                status === 'successful' ||
                status === 'completed'
            ) {
                return await finalizeSuccessfulCharge(
                    reference,
                    req.driverId!,
                    res,
                    payment.rows[0].plan_id,
                );
            }

            // Customer must approve payment on their phone.
            if (status === 'pay_offline') {
                return res.status(200).json({
                    success: false,
                    status: 'pay_offline',
                    payment_confirmed: false,
                    needs_action: true,
                    reference,
                    message:
                        data.display_text ||
                        'Please approve the payment request on your Mobile Money phone.',
                });
            }

            // OTP required.
            if (
                status === 'send_otp' ||
                status === 'send-otp'
            ) {
                return res.status(200).json({
                    success: false,
                    status: 'send_otp',
                    needs_otp: true,
                    payment_confirmed: false,
                    reference,
                    message:
                        data.display_text ||
                        'Please enter your OTP.',
                });
            }

            // Explicit failed payment.
            if (
                status === 'failed' ||
                status === 'reversed' ||
                status === 'timeout' ||
                status === 'abandoned'
            ) {
                await pool.query(
                    `UPDATE public.driver_subscription_payments
                     SET status = $2,
                         updated_at = NOW()
                     WHERE reference = $1
                       AND driver_id = $3
                       AND status <> 'success'`,
                    [
                        reference,
                        status,
                        req.driverId!,
                    ],
                );

                const paymentError =
                    classifyInitialMomoError(providerMessage);

                return res.status(200).json({
                    success: false,
                    status,
                    payment_confirmed: false,
                    code:
                        paymentError?.code ||
                        'PAYMENT_FAILED',
                    message:
                        paymentError?.message ||
                        providerMessage ||
                        'Payment failed. Please try again.',
                });
            }

            // Still pending.
            return res.status(200).json({
                success: false,
                status: status || 'pending',
                payment_confirmed: false,
                reference,
                message:
                    providerMessage ||
                    'Payment is still processing. Please wait.',
            });
        } catch (err: any) {
            console.error(
                '/verify:',
                err?.message ?? err,
            );

            return res.status(500).json({
                success: false,
                status: 'pending',
                payment_confirmed: false,
                message: 'Could not verify payment.',
            });
        }
    },
);

// ================================================================
// GET /api/drivers/subscription/payments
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
                [
                    req.driverId!,
                    limit,
                ],
            );

            return res.status(200).json({
                success: true,
                payments: result.rows,
            });
        } catch (err: any) {
            console.error(
                '/payments:',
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
