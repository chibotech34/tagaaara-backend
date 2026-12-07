
// src/services/paystackService.ts

import axios, { AxiosError } from 'axios';
import crypto from 'crypto';

const PAYSTACK_BASE_URL = 'https://api.paystack.co';

function getSecretKey(): string {
    const key = process.env.PAYSTACK_SECRET_KEY;

    if (!key || !key.trim()) {
        throw new Error('PAYSTACK_SECRET_KEY is not configured.');
    }

    return key.trim();
}

/* ==========================================================================
 * TYPES
 * ========================================================================== */

export type PaystackProvider = 'mtn' | 'vod' | 'atl';

export interface PaystackChargeResult {
    reference: string;
    status: string;
    displayText: string;
    raw: Record<string, unknown>;
}

export interface PaystackVerifyResult {
    reference: string;
    status: string;
    amountPesewas: number;
    amountGHS: number;
    currency: string;
    channel: string;
    paidAt: string | null;
    raw: Record<string, unknown>;
}

/* ==========================================================================
 * HELPERS
 * ========================================================================== */

export function generateReference(
    purpose: 'topup' | 'ride',
    userId: string,
): string {
    const suffix = crypto.randomBytes(6).toString('hex');
    const userPart = userId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 10);

    return `TEG-${purpose.toUpperCase()}-${userPart}-${Date.now()}-${suffix}`;
}

export function toPesewas(amountGHS: number): number {
    return Math.round(Number(amountGHS) * 100);
}

export function fromPesewas(pesewas: number): number {
    return Math.round(Number(pesewas)) / 100;
}

function getPaystackError(error: unknown, fallback: string): string {
    if (axios.isAxiosError(error)) {
        const axiosError = error as AxiosError<{
            message?: string;
            code?: string;
        }>;

        const responseMessage = axiosError.response?.data?.message;
        const statusCode = axiosError.response?.status;

        if (responseMessage) {
            return `Paystack error${statusCode ? ` (${statusCode})` : ''}: ${responseMessage}`;
        }

        return axiosError.message || fallback;
    }

    if (error instanceof Error) {
        return error.message;
    }

    return fallback;
}

/* ==========================================================================
 * INITIALIZE MOBILE MONEY CHARGE
 * ========================================================================== */

export async function initializeMobileMoneyCharge(params: {
    email: string;
    amountGHS: number;
    phone: string;
    provider: PaystackProvider;
    reference: string;
    metadata?: Record<string, unknown>;
}): Promise<PaystackChargeResult> {
    const {
        email,
        amountGHS,
        phone,
        provider,
        reference,
        metadata,
    } = params;

    if (!email || !email.trim()) {
        throw new Error('A valid email is required for Paystack charges.');
    }

    if (!Number.isFinite(amountGHS) || amountGHS <= 0) {
        throw new Error('Amount must be a positive number.');
    }

    if (!phone || phone.trim().length < 9) {
        throw new Error('A valid mobile money phone number is required.');
    }

    if (!['mtn', 'vod', 'atl'].includes(provider)) {
        throw new Error('Unsupported mobile money provider.');
    }

    if (!reference || !reference.trim()) {
        throw new Error('Payment reference is required.');
    }

    const amountPesewas = toPesewas(amountGHS);

    // Paystack expects the amount in pesewas for GHS transactions.
    // Do not include a channels field in this charge request.
    const body = {
        email: email.trim(),
        amount: amountPesewas,
        currency: 'GHS',
        reference: reference.trim(),
        mobile_money: {
            phone: phone.trim(),
            provider,
        },
        metadata: metadata ?? {},
    };

    try {
        const response = await axios.post(
            `${PAYSTACK_BASE_URL}/charge`,
            body,
            {
                headers: {
                    Authorization: `Bearer ${getSecretKey()}`,
                    'Content-Type': 'application/json',
                },
                timeout: 30000,
            },
        );

        if (!response.data?.status) {
            throw new Error(
                response.data?.message ||
                'Paystack could not initialize the mobile money payment.',
            );
        }

        const data = response.data?.data ?? {};

        return {
            reference: String(data.reference ?? reference),
            status: String(data.status ?? 'pending'),
            displayText: String(
                data.display_text ??
                'Please approve the payment prompt on your phone.',
            ),
            raw: response.data,
        };
    } catch (error) {
        const message = getPaystackError(
            error,
            'Failed to initialize mobile money payment.',
        );

        console.error('Paystack Mobile Money Initialization Error:', {
            message,
            response: axios.isAxiosError(error)
                ? error.response?.data
                : undefined,
            status: axios.isAxiosError(error)
                ? error.response?.status
                : undefined,
        });

        throw new Error(message);
    }
}

/* ==========================================================================
 * SUBMIT OTP
 * ========================================================================== */

export async function submitOtp(params: {
    reference: string;
    otp: string;
}): Promise<PaystackChargeResult> {
    const { reference, otp } = params;

    if (!reference || !reference.trim()) {
        throw new Error('Reference is required.');
    }

    if (!otp || !otp.trim()) {
        throw new Error('OTP is required.');
    }

    try {
        const response = await axios.post(
            `${PAYSTACK_BASE_URL}/charge/submit_otp`,
            {
                reference: reference.trim(),
                otp: otp.trim(),
            },
            {
                headers: {
                    Authorization: `Bearer ${getSecretKey()}`,
                    'Content-Type': 'application/json',
                },
                timeout: 30000,
            },
        );

        if (!response.data?.status) {
            throw new Error(
                response.data?.message || 'Paystack could not process the OTP.',
            );
        }

        const data = response.data?.data ?? {};

        return {
            reference: String(data.reference ?? reference),
            status: String(data.status ?? 'pending'),
            displayText: String(
                data.display_text ??
                'OTP submitted. Waiting for confirmation.',
            ),
            raw: response.data,
        };
    } catch (error) {
        const message = getPaystackError(
            error,
            'Failed to submit OTP.',
        );

        console.error('Paystack OTP Error:', {
            message,
            response: axios.isAxiosError(error)
                ? axiosErrorResponse(error)
                : undefined,
        });

        throw new Error(message);
    }
}

function axiosErrorResponse(error: unknown): unknown {
    if (axios.isAxiosError(error)) {
        return error.response?.data;
    }

    return undefined;
}

/* ==========================================================================
 * VERIFY TRANSACTION
 * ========================================================================== */

export async function verifyTransaction(
    reference: string,
): Promise<PaystackVerifyResult> {
    if (!reference || !reference.trim()) {
        throw new Error('Reference is required.');
    }

    try {
        const response = await axios.get(
            `${PAYSTACK_BASE_URL}/transaction/verify/${encodeURIComponent(
                reference.trim(),
            )}`,
            {
                headers: {
                    Authorization: `Bearer ${getSecretKey()}`,
                },
                timeout: 30000,
            },
        );

        if (!response.data?.status) {
            throw new Error(
                response.data?.message || 'Transaction verification failed.',
            );
        }

        const data = response.data?.data ?? {};
        const amountPesewas = Number(data.amount) || 0;

        return {
            reference: String(data.reference ?? reference),
            status: String(data.status ?? 'pending'),
            amountPesewas,
            amountGHS: fromPesewas(amountPesewas),
            currency: String(data.currency ?? 'GHS'),
            channel: String(data.channel ?? ''),
            paidAt: data.paid_at ?? data.paidAt ?? null,
            raw: response.data,
        };
    } catch (error) {
        const message = getPaystackError(
            error,
            'Failed to verify transaction.',
        );

        console.error('Paystack Verification Error:', {
            message,
            response: axiosErrorResponse(error),
        });

        throw new Error(message);
    }
}

/* ==========================================================================
 * WEBHOOK SIGNATURE VERIFICATION
 * ========================================================================== */

export function verifyWebhookSignature(
    rawBody: Buffer | string,
    signature: string | undefined,
): boolean {
    if (!signature) return false;

    const hash = crypto
        .createHmac('sha512', getSecretKey())
        .update(rawBody)
        .digest('hex');

    const a = Buffer.from(hash, 'utf8');
    const b = Buffer.from(signature, 'utf8');

    if (a.length !== b.length) return false;

    return crypto.timingSafeEqual(a, b);
}
