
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
    purpose: 'topup' | 'ride' | 'withdrawal',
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

        const details = [
            payload?.message,
            payload?.code,
            payload?.data?.message,
        ]
            .filter((value) => value != null && String(value).trim())
            .map(String);

        if (details.length) {
            return `Paystack error${axiosError.response?.status ? ` (${axiosError.response.status})` : ''}: ${details.join(' | ')}`;
        }

        return axiosError.message || fallback;
    }

    return error instanceof Error ? error.message : fallback;
}

function chargeResult(
    responseData: any,
    fallbackReference: string,
): PaystackChargeResult {
    const data = responseData?.data ?? {};

    return {
        reference: String(data.reference ?? fallbackReference),
        status: String(data.status ?? 'pending').toLowerCase(),
        displayText: String(
            data.display_text ??
            data.message ??
            'Please approve the payment request on your phone.',
        ),
        raw: responseData,
    };
}

function maskPhone(phone: string): string {
    const normalized = phone.replace(/\s+/g, '');

    if (normalized.length <= 4) {
        return '****';
    }

    return `${normalized.slice(0, 4)}****${normalized.slice(-2)}`;
}

function logChargeResponse(
    responseData: any,
    reference: string,
    provider: PaystackProvider,
    phone: string,
    httpStatus: number,
): void {
    const data = responseData?.data ?? {};

    // Never log the secret key or the complete customer phone number.
    console.info('Paystack Mobile Money charge response:', {
        reference,
        provider,
        phone: maskPhone(phone),
        httpStatus,
        apiStatus: responseData?.status,
        apiMessage: responseData?.message,
        transactionStatus: data?.status,
        transactionMessage: data?.message,
        gatewayResponse: data?.gateway_response,
        transactionReference: data?.reference,
        displayText: data?.display_text,
        authorizationRequired: Boolean(data?.authorization),
    });
}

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

    if (!email?.trim()) {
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

    if (!reference?.trim()) {
        throw new Error('Payment reference is required.');
    }

    const cleanPhone = phone.trim();
    const cleanReference = reference.trim();

    const body = {
        email: email.trim(),
        amount: toPesewas(amountGHS),
        currency: 'GHS',
        reference: cleanReference,
        mobile_money: {
            phone: cleanPhone,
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

        logChargeResponse(
            response.data,
            cleanReference,
            provider,
            cleanPhone,
            response.status,
        );

        if (response.data?.status !== true) {
            throw new Error(
                response.data?.message ||
                'Paystack could not initialize the Mobile Money payment.',
            );
        }

        const result = chargeResult(response.data, cleanReference);

        // A top-level API success does not mean the payment succeeded.
        // Return the actual nested transaction status to the calling route.
        if (result.status === 'failed' || result.status === 'abandoned') {
            console.error('Paystack returned a terminal Mobile Money failure:', {
                reference: result.reference,
                provider,
                status: result.status,
                message: result.displayText,
                gatewayResponse: (response.data as any)?.data?.gateway_response,
            });
        }

        return result;
    } catch (error) {
        const message = getPaystackError(
            error,
            'Failed to initialize Mobile Money payment.',
        );

        console.error('Paystack Mobile Money initialization error:', {
            reference: cleanReference,
            provider,
            phone: maskPhone(cleanPhone),
            message,
            httpStatus: axios.isAxiosError(error)
                ? error.response?.status
                : undefined,
            response: axios.isAxiosError(error)
                ? error.response?.data
                : undefined,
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

    if (!reference?.trim()) {
        throw new Error('Reference is required.');
    }

    if (!value?.trim()) {
        throw new Error(`${type.toUpperCase()} is required.`);
    }

    const endpoint = type === 'pin' ? 'submit_pin' : 'submit_otp';
    const field = type === 'pin' ? 'pin' : 'otp';

    try {
        const response = await axios.post(
            `${PAYSTACK_BASE_URL}/charge/${endpoint}`,
            {
                reference: reference.trim(),
                [field]: value.trim(),
            },
            {
                headers: {
                    Authorization: `Bearer ${getSecretKey()}`,
                    'Content-Type': 'application/json',
                },
                timeout: 30000,
            },
        );

        if (response.data?.status !== true) {
            throw new Error(
                response.data?.message ||
                `Paystack could not process the ${type.toUpperCase()}.`,
            );
        }

        const result = chargeResult(response.data, reference);

        console.info(`Paystack ${type.toUpperCase()} response:`, {
            reference: result.reference,
            status: result.status,
            message: result.displayText,
        });

        return result;
    } catch (error) {
        const message = getPaystackError(
            error,
            `Failed to submit ${type.toUpperCase()}.`,
        );

        console.error(`Paystack ${type.toUpperCase()} error:`, {
            reference,
            message,
            httpStatus: axios.isAxiosError(error)
                ? error.response?.status
                : undefined,
            response: axios.isAxiosError(error)
                ? error.response?.data
                : undefined,
        });

        throw new Error(message);
    }
}

export function submitOtp(params: {
    reference: string;
    otp: string;
}): Promise<PaystackChargeResult> {
    return submitChargeAuthorization({
        reference: params.reference,
        value: params.otp,
        type: 'otp',
    });
}

export function submitPin(params: {
    reference: string;
    pin: string;
}): Promise<PaystackChargeResult> {
    return submitChargeAuthorization({
        reference: params.reference,
        value: params.pin,
        type: 'pin',
    });
}

export async function verifyTransaction(
    reference: string,
): Promise<PaystackVerifyResult> {
    if (!reference?.trim()) {
        throw new Error('Reference is required.');
    }

    try {
        const response = await axios.get(
            `${PAYSTACK_BASE_URL}/transaction/verify/${encodeURIComponent(reference.trim())}`,
            {
                headers: {
                    Authorization: `Bearer ${getSecretKey()}`,
                },
                timeout: 30000,
            },
        );

        if (response.data?.status !== true) {
            throw new Error(
                response.data?.message ||
                'Transaction verification failed.',
            );
        }

        const data = response.data?.data ?? {};
        const amountPesewas = Number(data.amount) || 0;

        const result: PaystackVerifyResult = {
            reference: String(data.reference ?? reference),
            status: String(data.status ?? 'pending').toLowerCase(),
            amountPesewas,
            amountGHS: fromPesewas(amountPesewas),
            currency: String(data.currency ?? 'GHS'),
            channel: String(data.channel ?? ''),
            paidAt: data.paid_at ?? data.paidAt ?? null,
            raw: response.data,
        };

        console.info('Paystack transaction verification response:', {
            reference: result.reference,
            status: result.status,
            amountGHS: result.amountGHS,
            currency: result.currency,
            channel: result.channel,
        });

        return result;
    } catch (error) {
        const message = getPaystackError(
            error,
            'Failed to verify transaction.',
        );

        console.error('Paystack verification error:', {
            reference,
            message,
            httpStatus: axios.isAxiosError(error)
                ? error.response?.status
                : undefined,
            response: axios.isAxiosError(error)
                ? error.response?.data
                : undefined,
        });

        throw new Error(message);
    }
}

export function verifyWebhookSignature(
    rawBody: Buffer | string,
    signature: string | undefined,
): boolean {
    if (!signature) {
        return false;
    }

    const hash = crypto
        .createHmac('sha512', getSecretKey())
        .update(rawBody)
        .digest('hex');

    const a = Buffer.from(hash, 'utf8');
    const b = Buffer.from(signature, 'utf8');

    if (a.length !== b.length) {
        return false;
    }

    return crypto.timingSafeEqual(a, b);
}


// ---------------------------------------------------------------------------
// Driver wallet payouts (Paystack Transfers)
// ---------------------------------------------------------------------------

export class PaystackApiError extends Error {
    constructor(
        message: string,
        public readonly statusCode?: number,
        public readonly responseData?: unknown,
    ) {
        super(message);
        this.name = 'PaystackApiError';
    }
}

function transferHeaders() {
    return {
        Authorization: `Bearer ${getSecretKey()}`,
        'Content-Type': 'application/json',
    };
}

function transferApiError(error: unknown, fallback: string): PaystackApiError {
    if (axios.isAxiosError(error)) {
        const axiosError = error as AxiosError<any>;
        const payload = axiosError.response?.data;
        const message = payload?.message || payload?.data?.message || axiosError.message || fallback;
        return new PaystackApiError(
            String(message),
            axiosError.response?.status,
            payload,
        );
    }
    return new PaystackApiError(error instanceof Error ? error.message : fallback);
}

export async function initializeCheckout(params: {
    email: string;
    amountGHS: number;
    reference: string;
    callbackUrl?: string;
    metadata?: Record<string, unknown>;
}): Promise<{ reference: string; authorizationUrl: string; accessCode: string }> {
    try {
        const response = await axios.post(
            `${PAYSTACK_BASE_URL}/transaction/initialize`,
            {
                email: params.email,
                amount: toPesewas(params.amountGHS),
                currency: 'GHS',
                reference: params.reference,
                callback_url: params.callbackUrl || process.env.PAYSTACK_CALLBACK_URL,
                channels: ['mobile_money', 'card'],
                metadata: params.metadata ?? {},
            },
            { headers: transferHeaders(), timeout: 30000 },
        );
        const data = response.data?.data ?? {};
        if (response.data?.status !== true || !data.authorization_url) {
            throw new Error(response.data?.message || 'Paystack did not return a checkout URL.');
        }
        return {
            reference: String(data.reference ?? params.reference),
            authorizationUrl: String(data.authorization_url),
            accessCode: String(data.access_code ?? ''),
        };
    } catch (error) {
        throw transferApiError(error, 'Failed to initialize Paystack checkout.');
    }
}

export async function createMobileMoneyRecipient(params: {
    name: string;
    accountNumber: string;
    provider: PaystackProvider;
    email?: string;
}): Promise<{ recipientCode: string; raw: Record<string, unknown> }> {
    try {
        const response = await axios.post(
            `${PAYSTACK_BASE_URL}/transferrecipient`,
            {
                type: 'mobile_money',
                name: params.name,
                account_number: params.accountNumber,
                bank_code: params.provider.toUpperCase(),
                currency: 'GHS',
                ...(params.email ? { email: params.email } : {}),
            },
            { headers: transferHeaders(), timeout: 30000 },
        );
        const data = response.data?.data ?? {};
        if (response.data?.status !== true || !data.recipient_code) {
            throw new Error(response.data?.message || 'Paystack did not return a recipient code.');
        }
        return { recipientCode: String(data.recipient_code), raw: response.data };
    } catch (error) {
        throw transferApiError(error, 'Failed to create Paystack Mobile Money recipient.');
    }
}

export async function initiateMobileMoneyTransfer(params: {
    amountGHS: number;
    recipientCode: string;
    reference: string;
    reason: string;
}): Promise<{ status: string; transferCode: string | null; raw: Record<string, unknown> }> {
    try {
        const response = await axios.post(
            `${PAYSTACK_BASE_URL}/transfer`,
            {
                source: 'balance',
                amount: toPesewas(params.amountGHS),
                recipient: params.recipientCode,
                reference: params.reference,
                reason: params.reason.slice(0, 100),
                currency: 'GHS',
            },
            { headers: transferHeaders(), timeout: 45000 },
        );
        const data = response.data?.data ?? {};
        if (response.data?.status !== true) {
            throw new Error(response.data?.message || 'Paystack rejected the transfer request.');
        }
        return {
            status: String(data.status ?? 'pending').toLowerCase(),
            transferCode: data.transfer_code ? String(data.transfer_code) : null,
            raw: response.data,
        };
    } catch (error) {
        throw transferApiError(error, 'Failed to initiate Paystack transfer.');
    }
}

export async function verifyTransfer(reference: string): Promise<{
    status: string;
    transferCode: string | null;
    raw: Record<string, unknown>;
}> {
    try {
        const response = await axios.get(
            `${PAYSTACK_BASE_URL}/transfer/verify/${encodeURIComponent(reference)}`,
            { headers: transferHeaders(), timeout: 30000 },
        );
        if (response.data?.status !== true) {
            throw new Error(response.data?.message || 'Paystack transfer verification failed.');
        }
        const data = response.data?.data ?? {};
        return {
            status: String(data.status ?? 'pending').toLowerCase(),
            transferCode: data.transfer_code ? String(data.transfer_code) : null,
            raw: response.data,
        };
    } catch (error) {
        throw transferApiError(error, 'Failed to verify Paystack transfer.');
    }
}
