import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import pool from '../config/database';
import { firebaseAuth } from '../config/firebase';
import {
    initializeCheckout,
    verifyTransaction,
    verifyTransfer,
    generateReference,
} from '../services/paystackService';
import {
    MINIMUM_WITHDRAWAL_GHS,
    processDriverWithdrawal,
    finalizeDriverWithdrawal,
    getWithdrawalByReference,
} from '../services/driverWalletPayoutService';

const router = Router();
const MINIMUM_TOPUP_GHS = 5;

interface AuthenticatedDriverRequest extends Request {
    driverId?: number;
    firebaseUid?: string;
    decodedToken?: { uid?: string; email?: string };
}

function number(value: unknown): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.round((parsed + Number.EPSILON) * 100) / 100 : 0;
}

function normalizePhone(value: unknown): string | null {
    const phone = String(value ?? '').replace(/[\s-]/g, '');
    if (/^0\d{9}$/.test(phone)) return phone;
    if (/^\+233\d{9}$/.test(phone)) return `0${phone.slice(4)}`;
    if (/^233\d{9}$/.test(phone)) return `0${phone.slice(3)}`;
    return null;
}

function asyncHandler(fn: (req: AuthenticatedDriverRequest, res: Response) => Promise<unknown>) {
    return (req: Request, res: Response, next: NextFunction) => {
        Promise.resolve(fn(req as AuthenticatedDriverRequest, res)).catch(next);
    };
}

async function authenticateDriver(req: AuthenticatedDriverRequest, res: Response, next: NextFunction): Promise<void> {
    try {
        const header = req.headers.authorization;
        if (!header?.startsWith('Bearer ')) {
            res.status(401).json({ success: false, message: 'Authentication token is required.', code: 'TOKEN_MISSING' });
            return;
        }
        const decoded = await firebaseAuth.verifyIdToken(header.slice(7).trim(), true);
        if (!decoded.uid) {
            res.status(401).json({ success: false, message: 'Invalid Firebase token.', code: 'INVALID_TOKEN' });
            return;
        }
        const driver = await pool.query(
            `SELECT id, uid, status, email FROM public.drivers WHERE uid = $1 LIMIT 1`,
            [decoded.uid],
        );
        if (!driver.rows.length) {
            res.status(404).json({ success: false, message: 'Driver account not found.', code: 'DRIVER_NOT_FOUND' });
            return;
        }
        req.driverId = Number(driver.rows[0].id);
        req.firebaseUid = decoded.uid;
        req.decodedToken = decoded;
        next();
    } catch (error: any) {
        const expired = error?.code === 'auth/id-token-expired';
        res.status(401).json({
            success: false,
            message: expired ? 'Your session has expired. Please sign in again.' : 'Authentication failed.',
            code: expired ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN',
        });
    }
}

async function getOrCreateWallet(driverId: number) {
    await pool.query(
        `INSERT INTO public.driver_wallets
       (driver_id, balance, pending_balance, total_earnings, total_withdrawn,
        total_commission_paid, amount_owed, minimum_balance)
     VALUES ($1, 0, 0, 0, 0, 0, 0, 0)
     ON CONFLICT (driver_id) DO UPDATE SET minimum_balance = 0, updated_at = NOW()`,
        [driverId],
    );
    const result = await pool.query(
        `SELECT id, driver_id, balance, pending_balance, total_earnings,
            total_withdrawn, total_commission_paid, amount_owed,
            0::numeric AS minimum_balance, last_transaction_at, created_at, updated_at
       FROM public.driver_wallets WHERE driver_id = $1 LIMIT 1`,
        [driverId],
    );
    if (!result.rows.length) throw new Error('Unable to load driver wallet.');
    return result.rows[0];
}

function walletJson(w: any) {
    return {
        id: w.id,
        driverId: w.driver_id,
        balance: number(w.balance),
        pendingBalance: number(w.pending_balance),
        totalEarnings: number(w.total_earnings),
        totalWithdrawn: number(w.total_withdrawn),
        totalCommissionPaid: number(w.total_commission_paid),
        amountOwed: number(w.amount_owed),
        minimumBalance: 0,
        lastTransactionAt: w.last_transaction_at,
        createdAt: w.created_at,
        updatedAt: w.updated_at,
    };
}

router.get('/wallet', authenticateDriver, asyncHandler(async (req, res) => {
    const wallet = await getOrCreateWallet(req.driverId!);
    return res.json({ success: true, wallet: walletJson(wallet) });
}));

router.post('/wallet', authenticateDriver, asyncHandler(async (req, res) => {
    const wallet = await getOrCreateWallet(req.driverId!);
    return res.status(201).json({ success: true, wallet: walletJson(wallet) });
}));

router.get('/wallet/transactions', authenticateDriver, asyncHandler(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const page = Math.max(Number(req.query.page) || 1, 1);
    const offset = (page - 1) * limit;
    const values: unknown[] = [req.driverId!];
    let where = 'driver_id = $1';
    if (req.query.type) {
        values.push(String(req.query.type));
        where += ` AND type = $${values.length}`;
    }
    if (req.query.status) {
        values.push(String(req.query.status));
        where += ` AND status = $${values.length}`;
    }
    values.push(limit, offset);
    const result = await pool.query(
        `SELECT * FROM public.driver_transactions WHERE ${where}
      ORDER BY created_at DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values,
    );
    return res.json({ success: true, transactions: result.rows });
}));

router.get('/wallet/payment-account', authenticateDriver, asyncHandler(async (req, res) => {
    const result = await pool.query(
        `SELECT id, driver_id, mobile_network, mobile_money_number, account_name,
            is_verified, is_active, created_at, updated_at
       FROM public.driver_payment_accounts
      WHERE driver_id = $1 AND is_active = TRUE LIMIT 1`,
        [req.driverId!],
    );
    return res.json({ success: true, account: result.rows[0] ?? null });
}));

router.post('/wallet/payment-account', authenticateDriver, asyncHandler(async (req, res) => {
    const networkRaw = String(req.body.mobile_network ?? req.body.mobileNetwork ?? '').trim().toLowerCase();
    const networks: Record<string, string> = {
        mtn: 'MTN', telecel: 'Telecel', vodafone: 'Telecel', vod: 'Telecel',
        airteltigo: 'AirtelTigo', 'airtel tigo': 'AirtelTigo', at: 'AirtelTigo', atl: 'AirtelTigo',
    };
    const network = networks[networkRaw];
    const phone = normalizePhone(req.body.mobile_money_number ?? req.body.mobileMoneyNumber ?? req.body.mobileNumber);
    const accountName = String(req.body.account_name ?? req.body.accountName ?? '').trim() || null;
    if (!network || !phone) {
        return res.status(400).json({ success: false, message: 'Choose MTN, Telecel, or AirtelTigo and enter a valid Ghana number.' });
    }
    const result = await pool.query(
        `INSERT INTO public.driver_payment_accounts
       (driver_id, mobile_network, mobile_money_number, account_name, is_verified, is_active, paystack_recipient_code, created_at, updated_at)
     VALUES ($1, $2, $3, $4, FALSE, TRUE, NULL, NOW(), NOW())
     ON CONFLICT (driver_id) DO UPDATE SET
       mobile_network = EXCLUDED.mobile_network,
       mobile_money_number = EXCLUDED.mobile_money_number,
       account_name = EXCLUDED.account_name,
       is_verified = FALSE,
       is_active = TRUE,
       paystack_recipient_code = NULL,
       updated_at = NOW()
     RETURNING *`,
        [req.driverId!, network, phone, accountName],
    );
    return res.json({ success: true, message: 'Mobile Money account saved.', account: result.rows[0] });
}));

router.post('/wallet/topup', authenticateDriver, asyncHandler(async (req, res) => {
    const amount = number(req.body.amount);
    if (amount < MINIMUM_TOPUP_GHS) {
        return res.status(400).json({ success: false, message: `Minimum top-up is GH₵${MINIMUM_TOPUP_GHS.toFixed(2)}.` });
    }
    const wallet = await getOrCreateWallet(req.driverId!);
    const driverResult = await pool.query(`SELECT full_name, email FROM public.drivers WHERE id = $1`, [req.driverId!]);
    const driver = driverResult.rows[0];
    const email = String(req.decodedToken?.email || driver?.email || `driver-${req.driverId}@tegaara.app`);
    const reference = generateReference('topup', String(req.driverId));

    await pool.query(
        `INSERT INTO public.wallet_topups
       (driver_id, wallet_id, reference, provider, amount, currency, status, metadata, created_at, updated_at)
     VALUES ($1, $2, $3, 'paystack', $4, 'GHS', 'pending', $5::jsonb, NOW(), NOW())`,
        [req.driverId!, wallet.id, reference, amount, JSON.stringify({ paymentMethod: req.body.payment_method ?? null, provider: req.body.provider ?? null })],
    );

    try {
        const checkout = await initializeCheckout({
            email,
            amountGHS: amount,
            reference,
            metadata: { purpose: 'driver_wallet_topup', driverId: req.driverId, walletId: wallet.id },
        });
        await pool.query(
            `UPDATE public.wallet_topups SET authorization_url = $2, access_code = $3, updated_at = NOW() WHERE reference = $1`,
            [reference, checkout.authorizationUrl, checkout.accessCode],
        );
        return res.status(201).json({
            success: true,
            reference: checkout.reference,
            authorization_url: checkout.authorizationUrl,
            authorizationUrl: checkout.authorizationUrl,
            topup: { reference: checkout.reference, authorization_url: checkout.authorizationUrl },
        });
    } catch (error) {
        await pool.query(`UPDATE public.wallet_topups SET status = 'failed', metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb, updated_at = NOW() WHERE reference = $1`,
            [reference, JSON.stringify({ initializationError: error instanceof Error ? error.message : String(error) })]);
        throw error;
    }
}));

router.get('/wallet/topup/verify/:reference', authenticateDriver, asyncHandler(async (req, res) => {
    const reference = String(req.params.reference ?? '').trim();
    const topupResult = await pool.query(
        `SELECT * FROM public.wallet_topups WHERE reference = $1 AND driver_id = $2 LIMIT 1`,
        [reference, req.driverId!],
    );
    if (!topupResult.rows.length) return res.status(404).json({ success: false, message: 'Top-up reference not found.' });
    const topup = topupResult.rows[0];
    if (topup.status === 'success' || topup.status === 'completed') {
        const wallet = await getOrCreateWallet(req.driverId!);
        return res.json({ success: true, message: 'Top-up already credited.', reference, walletBalance: number(wallet.balance) });
    }

    const verified = await verifyTransaction(reference);
    if (verified.status !== 'success' || verified.currency !== 'GHS' || verified.amountGHS !== number(topup.amount)) {
        return res.status(409).json({ success: false, message: 'Paystack has not confirmed this payment. Your wallet has not been credited.', paymentStatus: verified.status });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const lockedTopup = await client.query(`SELECT * FROM public.wallet_topups WHERE reference = $1 AND driver_id = $2 FOR UPDATE`, [reference, req.driverId!]);
        if (!lockedTopup.rows.length) throw new Error('Top-up record disappeared.');
        if (['success', 'completed'].includes(String(lockedTopup.rows[0].status))) {
            await client.query('COMMIT');
            const wallet = await getOrCreateWallet(req.driverId!);
            return res.json({ success: true, message: 'Top-up already credited.', reference, walletBalance: number(wallet.balance) });
        }
        const walletResult = await client.query(`SELECT * FROM public.driver_wallets WHERE id = $1 FOR UPDATE`, [topup.wallet_id]);
        if (!walletResult.rows.length) throw new Error('Driver wallet not found.');
        const wallet = walletResult.rows[0];
        const before = number(wallet.balance);
        const after = number(before + number(topup.amount));
        await client.query(`UPDATE public.driver_wallets SET balance = $2, minimum_balance = 0, last_transaction_at = NOW(), updated_at = NOW() WHERE id = $1`, [wallet.id, after]);
        await client.query(
            `INSERT INTO public.driver_transactions
         (driver_id, wallet_id, amount, type, status, payment_method, provider,
          provider_reference, transaction_reference, balance_before, balance_after,
          description, metadata, created_at, updated_at)
       VALUES ($1, $2, $3, 'topup', 'completed', 'paystack_checkout', 'paystack',
               $4, $4, $5, $6, 'Driver wallet top-up', $7::jsonb, NOW(), NOW())
       ON CONFLICT (transaction_reference) DO NOTHING`,
            [req.driverId!, wallet.id, number(topup.amount), reference, before, after, JSON.stringify({ paystack: verified.raw })],
        );
        await client.query(
            `UPDATE public.wallet_topups SET status = 'success', paystack_status = $2,
              paystack_transaction_id = $3, completed_at = NOW(), updated_at = NOW()
        WHERE reference = $1`,
            [reference, verified.status, Number((verified.raw as any)?.data?.id) || null],
        );
        await client.query('COMMIT');
        return res.json({ success: true, message: 'Wallet top-up completed successfully.', reference, amount: number(topup.amount), walletBalance: after });
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch { /* best effort */ }
        throw error;
    } finally {
        client.release();
    }
}));

router.post('/wallet/withdraw', authenticateDriver, asyncHandler(async (req, res) => {
    const amount = number(req.body.amount);
    if (!Number.isFinite(amount) || amount < MINIMUM_WITHDRAWAL_GHS) {
        return res.status(400).json({ success: false, message: `Minimum withdrawal is GH₵${MINIMUM_WITHDRAWAL_GHS.toFixed(2)}.` });
    }
    const result = await processDriverWithdrawal({ driverId: req.driverId!, amount, source: 'manual' });
    if (!result.success) return res.status(400).json({ success: false, message: result.message });
    return res.status(202).json({ success: true, message: result.message, withdrawal: result.withdrawal });
}));

router.get('/wallet/withdrawals', authenticateDriver, asyncHandler(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const result = await pool.query(
        `SELECT * FROM public.driver_withdrawals
      WHERE driver_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [req.driverId!, limit],
    );
    return res.json({ success: true, withdrawals: result.rows });
}));

router.post('/wallet/withdrawals/:reference/verify', authenticateDriver, asyncHandler(async (req, res) => {
    const reference = String(req.params.reference ?? '').trim();
    const withdrawal = await getWithdrawalByReference(reference, req.driverId!);
    if (!withdrawal) return res.status(404).json({ success: false, message: 'Withdrawal not found.' });
    if (['completed', 'failed', 'reversed'].includes(String(withdrawal.status))) {
        return res.json({ success: true, withdrawal });
    }
    const result = await verifyTransfer(reference);
    if (result.status === 'success') await finalizeDriverWithdrawal(reference, 'success', result.raw);
    else if (result.status === 'failed' || result.status === 'reversed') await finalizeDriverWithdrawal(reference, 'failed', result.raw);
    const updated = await getWithdrawalByReference(reference, req.driverId!);
    return res.status(202).json({ success: true, message: `Transfer status: ${result.status}`, withdrawal: updated });
}));

router.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[driverWalletRoutes] request failed:', error);
    return res.status(500).json({ success: false, message: error instanceof Error ? error.message : 'Driver wallet request failed.' });
});

export default router;
