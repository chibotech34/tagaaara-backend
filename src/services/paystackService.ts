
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

/**
 * Paystack HTTP/API error. A null status means the request outcome is unknown
 * (for example, a network timeout), so callers must not assume the transfer
 * was rejected or refund reserved wallet funds.
 */
export class PaystackApiError extends Error {
    readonly statusCode: number | null;

    constructor(message: string, statusCode: number | null = null) {
        super(message);
        this.name = 'PaystackApiError';
        this.statusCode = statusCode;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

function asPaystackApiError(error: unknown, fallback: string): PaystackApiError {
    if (error instanceof PaystackApiError) return error;
    const statusCode = axios.isAxiosError(error)
        ? (error.response?.status ?? null)
        : null;
    return new PaystackApiError(getPaystackError(error, fallback), statusCode);
}

export interface PaystackChargeResult {
    reference: string;
    status: string;
    displayText: string;
    authorizationType: PaystackAuthorizationType | null;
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
        authorizationType: (() => {
            const type = String(data.authorization?.type ?? data.authorization?.mode ?? '').toLowerCase();
            const status = String(data.status ?? '').toLowerCase();
            if (type === 'otp' || status === 'send_otp') return 'otp';
            // A PIN is never collected by Tegaara. The provider must handle it
            // in its secure network prompt/USSD flow.
            return type === 'pin' || status === 'send_pin' ? 'pin' : null;
        })(),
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


/**
 * Browser checkout initialization used by the driver's wallet top-up flow.
 * This is intentionally separate from /charge, which is used by the
 * Mobile Money ride-payment flow.
 */
export interface PaystackCheckoutResult {
    reference: string;
    authorizationUrl: string;
    accessCode: string;
    raw: Record<string, unknown>;
}

export async function initializeCheckout(params: {
    email: string;
    amountGHS: number;
    reference: string;
    metadata?: Record<string, unknown>;
}): Promise<PaystackCheckoutResult> {
    const { email, amountGHS, reference, metadata } = params;

    if (!email?.trim()) {
        throw new Error('A valid email is required to initialize Paystack checkout.');
    }
    if (!Number.isFinite(amountGHS) || amountGHS <= 0) {
        throw new Error('Amount must be a positive number.');
    }
    if (!reference?.trim()) {
        throw new Error('Payment reference is required.');
    }

    try {
        const response = await axios.post(
            `${PAYSTACK_BASE_URL}/transaction/initialize`,
            {
                email: email.trim(),
                amount: toPesewas(amountGHS),
                currency: 'GHS',
                reference: reference.trim(),
                metadata: metadata ?? {},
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
            throw new Error(response.data?.message || 'Paystack checkout initialization failed.');
        }

        const data = response.data?.data ?? {};
        const authorizationUrl = String(data.authorization_url ?? '').trim();
        const accessCode = String(data.access_code ?? '').trim();
        const returnedReference = String(data.reference ?? reference).trim();

        if (!authorizationUrl || !accessCode || !returnedReference) {
            throw new Error('Paystack returned an incomplete checkout response.');
        }

        return {
            reference: returnedReference,
            authorizationUrl,
            accessCode,
            raw: response.data,
        };
    } catch (error) {
        const message = getPaystackError(error, 'Failed to initialize Paystack checkout.');
        console.error('Paystack checkout initialization error:', {
            reference,
            message,
            httpStatus: axios.isAxiosError(error) ? error.response?.status : undefined,
            response: axios.isAxiosError(error) ? error.response?.data : undefined,
        });
        throw new Error(message);
    }
}

/** Result of verifying a Paystack transfer. */
export interface PaystackTransferVerifyResult {
    reference: string;
    status: string;
    raw: Record<string, unknown>;
}

/**
 * Verify a previously initiated Paystack transfer by its transfer reference.
 * This is separate from verifyTransaction(), which verifies customer charges.
 */
export async function verifyTransfer(
    reference: string,
): Promise<PaystackTransferVerifyResult> {
    const cleanReference = String(reference ?? '').trim();
    if (!cleanReference) {
        throw new Error('Transfer reference is required.');
    }

    try {
        const response = await axios.get(
            `${PAYSTACK_BASE_URL}/transfer/verify/${encodeURIComponent(cleanReference)}`,
            {
                headers: {
                    Authorization: `Bearer ${getSecretKey()}`,
                    'Content-Type': 'application/json',
                },
                timeout: 30000,
            },
        );

        if (response.data?.status !== true) {
            throw new Error(response.data?.message || 'Paystack transfer verification failed.');
        }

        const data = response.data?.data ?? {};
        const result: PaystackTransferVerifyResult = {
            reference: String(data.reference ?? cleanReference),
            status: String(data.status ?? 'pending').toLowerCase(),
            raw: response.data,
        };

        console.info('Paystack transfer verification response:', {
            reference: result.reference,
            status: result.status,
        });

        return result;
    } catch (error) {
        const message = getPaystackError(error, 'Failed to verify Paystack transfer.');
        console.error('Paystack transfer verification error:', {
            reference: cleanReference,
            message,
            httpStatus: axios.isAxiosError(error) ? error.response?.status : undefined,
            response: axios.isAxiosError(error) ? error.response?.data : undefined,
        });
        throw new Error(message);
    }
}

/**
 * Create or retrieve a Paystack transfer recipient for a Ghana Mobile Money
 * account. Paystack expects provider bank codes MTN, VOD, or ATL.
 */
export async function createMobileMoneyRecipient(params: {
    name: string;
    accountNumber: string;
    provider: PaystackProvider;
    email?: string;
}): Promise<{ recipientCode: string; raw: Record<string, unknown> }> {
    const name = String(params.name ?? '').trim();
    const accountNumber = String(params.accountNumber ?? '').replace(/[\\s-]/g, '');
    const provider = params.provider;

    if (!name) throw new Error('Recipient account name is required.');
    if (!/^0\\d{9}$/.test(accountNumber)) {
        throw new Error('A valid Ghana Mobile Money number is required.');
    }

    const bankCode: Record<PaystackProvider, string> = {
        mtn: 'MTN',
        vod: 'VOD',
        atl: 'ATL',
    };

    try {
        const response = await axios.post(
            `${PAYSTACK_BASE_URL}/transferrecipient`,
            {
                type: 'mobile_money',
                name,
                account_number: accountNumber,
                bank_code: bankCode[provider],
                currency: 'GHS',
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
            throw new Error(response.data?.message || 'Paystack could not create the Mobile Money recipient.');
        }

        const data = response.data?.data ?? {};
        const recipientCode = String(data.recipient_code ?? '').trim();
        if (!recipientCode) {
            throw new Error('Paystack did not return a recipient code.');
        }

        return { recipientCode, raw: response.data };
    } catch (error) {
        throw asPaystackApiError(error, 'Failed to create Paystack Mobile Money recipient.');
    }
}

/**
 * Initiate a GHS payout from the merchant's Paystack balance to a previously
 * created Mobile Money recipient. A successful API response can still have
 * transfer status "pending"; callers must verify/finalize asynchronously.
 */
export async function initiateMobileMoneyTransfer(params: {
    amountGHS: number;
    recipientCode: string;
    reference: string;
    reason: string;
}): Promise<{
    reference: string;
    transferCode: string;
    status: string;
    raw: Record<string, unknown>;
}> {
    const amountGHS = Number(params.amountGHS);
    const recipientCode = String(params.recipientCode ?? '').trim();
    const reference = String(params.reference ?? '').trim();
    const reason = String(params.reason ?? '').trim();

    if (!Number.isFinite(amountGHS) || amountGHS <= 0) {
        throw new Error('Transfer amount must be a positive number.');
    }
    if (!recipientCode) throw new Error('Paystack recipient code is required.');
    if (!reference) throw new Error('Transfer reference is required.');

    try {
        const response = await axios.post(
            `${PAYSTACK_BASE_URL}/transfer`,
            {
                source: 'balance',
                amount: toPesewas(amountGHS),
                currency: 'GHS',
                reference,
                recipient: recipientCode,
                reason: reason || 'Tegaara driver wallet withdrawal',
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
            throw new Error(response.data?.message || 'Paystack could not initiate the Mobile Money transfer.');
        }

        const data = response.data?.data ?? {};
        const returnedReference = String(data.reference ?? reference).trim();
        const status = String(data.status ?? 'pending').toLowerCase();

        if (!returnedReference) {
            throw new Error('Paystack did not return a transfer reference.');
        }

        return {
            reference: returnedReference,
            transferCode: String(data.transfer_code ?? ''),
            status,
            raw: response.data,
        };
    } catch (error) {
        throw asPaystackApiError(error, 'Failed to initiate Paystack Mobile Money transfer.');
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
