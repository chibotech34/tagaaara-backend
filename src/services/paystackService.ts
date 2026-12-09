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

export type PaystackProvider = 'mtn' | 'vod' | 'atl';
export type PaystackAuthorizationType = 'otp' | 'pin';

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
        const axiosError = error as AxiosError<any>;
        const payload = axiosError.response?.data;
        const responseMessage = payload?.message;
        const responseCode = payload?.code;
        const dataMessage = payload?.data?.message;
        const details = [responseMessage, responseCode, dataMessage]
            .filter((value) => value != null && String(value).trim())
            .map(String);
        if (details.length) {
            return `Paystack error${axiosError.response?.status ? ` (${axiosError.response.status})` : ''}: ${details.join(' | ')}`;
        }
        return axiosError.message || fallback;
    }
    if (error instanceof Error) return error.message;
    return fallback;
}

function chargeResult(responseData: any, fallbackReference: string): PaystackChargeResult {
    const data = responseData?.data ?? {};
    return {
        reference: String(data.reference ?? fallbackReference),
        status: String(data.status ?? 'pending').toLowerCase(),
        displayText: String(
            data.display_text ?? data.message ??
            'Please approve the payment prompt on your phone.',
        ),
        raw: responseData,
    };
}

export async function initializeMobileMoneyCharge(params: {
    email: string;
    amountGHS: number;
    phone: string;
    provider: PaystackProvider;
    reference: string;
    metadata?: Record<string, unknown>;
}): Promise<PaystackChargeResult> {
    const { email, amountGHS, phone, provider, reference, metadata } = params;

    if (!email?.trim()) throw new Error('A valid email is required for Paystack charges.');
    if (!Number.isFinite(amountGHS) || amountGHS <= 0) throw new Error('Amount must be a positive number.');
    if (!phone || phone.trim().length < 9) throw new Error('A valid mobile money phone number is required.');
    if (!['mtn', 'vod', 'atl'].includes(provider)) throw new Error('Unsupported mobile money provider.');
    if (!reference?.trim()) throw new Error('Payment reference is required.');

    const body = {
        email: email.trim(),
        amount: toPesewas(amountGHS),
        currency: 'GHS',
        reference: reference.trim(),
        mobile_money: { phone: phone.trim(), provider },
        metadata: metadata ?? {},
    };

    try {
        const response = await axios.post(`${PAYSTACK_BASE_URL}/charge`, body, {
            headers: {
                Authorization: `Bearer ${getSecretKey()}`,
                'Content-Type': 'application/json',
            },
            timeout: 30000,
        });

        if (!response.data?.status) {
            throw new Error(response.data?.message || 'Paystack could not initialize the mobile money payment.');
        }

        return chargeResult(response.data, reference);
    } catch (error) {
        const message = getPaystackError(error, 'Failed to initialize mobile money payment.');
        console.error('Paystack Mobile Money Initialization Error:', {
            message,
            response: axios.isAxiosError(error) ? error.response?.data : undefined,
            status: axios.isAxiosError(error) ? error.response?.status : undefined,
        });
        throw new Error(message);
    }
}

async function submitChargeAuthorization(params: {
    reference: string;
    value: string;
    type: PaystackAuthorizationType;
}): Promise<PaystackChargeResult> {
    const { reference, value, type } = params;
    if (!reference?.trim()) throw new Error('Reference is required.');
    if (!value?.trim()) throw new Error(`${type.toUpperCase()} is required.`);

    const endpoint = type === 'pin' ? 'submit_pin' : 'submit_otp';
    const field = type === 'pin' ? 'pin' : 'otp';

    try {
        const response = await axios.post(
            `${PAYSTACK_BASE_URL}/charge/${endpoint}`,
            { reference: reference.trim(), [field]: value.trim() },
            {
                headers: {
                    Authorization: `Bearer ${getSecretKey()}`,
                    'Content-Type': 'application/json',
                },
                timeout: 30000,
            },
        );

        if (!response.data?.status) {
            throw new Error(response.data?.message || `Paystack could not process the ${type.toUpperCase()}.`);
        }
        return chargeResult(response.data, reference);
    } catch (error) {
        const message = getPaystackError(error, `Failed to submit ${type.toUpperCase()}.`);
        console.error(`Paystack ${type.toUpperCase()} Error:`, {
            message,
            response: axios.isAxiosError(error) ? error.response?.data : undefined,
        });
        throw new Error(message);
    }
}

export function submitOtp(params: { reference: string; otp: string }): Promise<PaystackChargeResult> {
    return submitChargeAuthorization({ reference: params.reference, value: params.otp, type: 'otp' });
}

export function submitPin(params: { reference: string; pin: string }): Promise<PaystackChargeResult> {
    return submitChargeAuthorization({ reference: params.reference, value: params.pin, type: 'pin' });
}

export async function verifyTransaction(reference: string): Promise<PaystackVerifyResult> {
    if (!reference?.trim()) throw new Error('Reference is required.');
    try {
        const response = await axios.get(
            `${PAYSTACK_BASE_URL}/transaction/verify/${encodeURIComponent(reference.trim())}`,
            {
                headers: { Authorization: `Bearer ${getSecretKey()}` },
                timeout: 30000,
            },
        );
        if (!response.data?.status) {
            throw new Error(response.data?.message || 'Transaction verification failed.');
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
        const message = getPaystackError(error, 'Failed to verify transaction.');
        console.error('Paystack Verification Error:', {
            message,
            response: axios.isAxiosError(error) ? error.response?.data : undefined,
        });
        throw new Error(message);
    }
}

export function verifyWebhookSignature(rawBody: Buffer | string, signature: string | undefined): boolean {
    if (!signature) return false;
    const hash = crypto.createHmac('sha512', getSecretKey()).update(rawBody).digest('hex');
    const a = Buffer.from(hash, 'utf8');
    const b = Buffer.from(signature, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}
