import crypto from 'crypto';
import type { PoolClient } from 'pg';
import pool from '../config/database';
import {
    createMobileMoneyRecipient,
    initiateMobileMoneyTransfer,
    PaystackApiError,
    type PaystackProvider,
} from './paystackService';

export const MINIMUM_WITHDRAWAL_GHS = 10;
export const WALLET_RESERVE_GHS = 0;
export const WITHDRAWAL_FEE_GHS = 0;

type WithdrawalSource = 'manual' | 'daily';

function money(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) / 100 : 0;
}

function reference(driverId: number): string {
    return `TEG-WD-${driverId}-${Date.now()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}

function normalizeGhanaNumber(value: unknown): string | null {
    let phone = String(value ?? '').replace(/[\s-]/g, '');
    if (/^0\d{9}$/.test(phone)) return phone;
    if (/^\+233\d{9}$/.test(phone)) return `0${phone.slice(4)}`;
    if (/^233\d{9}$/.test(phone)) return `0${phone.slice(3)}`;
    return null;
}

function providerFor(network: unknown): PaystackProvider {
    const value = String(network ?? '').trim().toLowerCase();
    if (value === 'mtn') return 'mtn';
    if (value === 'telecel' || value === 'vodafone' || value === 'vod') return 'vod';
    if (value === 'airteltigo' || value === 'airtel tigo' || value === 'at' || value === 'atl') return 'atl';
    throw new Error('Unsupported Mobile Money network. Choose MTN, Telecel, or AirtelTigo.');
}

async function getOrCreateRecipient(driverId: number): Promise<{ recipientCode: string; network: string; phone: string; accountName: string }> {
    const result = await pool.query(
        `SELECT p.id, p.mobile_network, p.mobile_money_number, p.account_name,
            p.paystack_recipient_code, d.full_name, d.email
       FROM public.driver_payment_accounts p
       JOIN public.drivers d ON d.id = p.driver_id
      WHERE p.driver_id = $1 AND p.is_active = TRUE
      LIMIT 1`,
        [driverId],
    );
    if (!result.rows.length) throw new Error('Add an active Mobile Money withdrawal account first.');

    const account = result.rows[0];
    const phone = normalizeGhanaNumber(account.mobile_money_number);
    if (!phone) throw new Error('The saved Mobile Money number is invalid. Update it before withdrawing.');
    const provider = providerFor(account.mobile_network);
    const accountName = String(account.account_name || account.full_name || `Tegaara Driver ${driverId}`).trim();

    let recipientCode = account.paystack_recipient_code ? String(account.paystack_recipient_code) : '';
    if (!recipientCode) {
        const created = await createMobileMoneyRecipient({
            name: accountName,
            accountNumber: phone,
            provider,
            email: account.email ? String(account.email) : undefined,
        });
        recipientCode = created.recipientCode;
        await pool.query(
            `UPDATE public.driver_payment_accounts
          SET paystack_recipient_code = $2, updated_at = NOW()
        WHERE id = $1`,
            [account.id, recipientCode],
        );
    }

    return { recipientCode, network: String(account.mobile_network), phone, accountName };
}

export async function processDriverWithdrawal(params: {
    driverId: number;
    amount?: number;
    source?: WithdrawalSource;
}): Promise<{ success: boolean; skipped?: boolean; message: string; withdrawal?: Record<string, unknown> }> {
    const driverId = params.driverId;
    const source: WithdrawalSource = params.source ?? 'manual';
    const account = await getOrCreateRecipient(driverId);
    const provider = providerFor(account.network);
    const client = await pool.connect();

    let withdrawalId: number | null = null;
    let withdrawalReference = '';
    let reservedAmount = 0;

    try {
        await client.query('BEGIN');

        const walletResult = await client.query(
            `SELECT * FROM public.driver_wallets WHERE driver_id = $1 FOR UPDATE`,
            [driverId],
        );
        if (!walletResult.rows.length) throw new Error('Driver wallet not found.');
        const wallet = walletResult.rows[0];
        const balance = money(wallet.balance);
        const amount = params.amount == null ? balance : money(params.amount);

        if (!Number.isFinite(amount) || amount < MINIMUM_WITHDRAWAL_GHS) {
            await client.query('ROLLBACK');
            return { success: false, skipped: source === 'daily', message: `Minimum withdrawal is GH₵${MINIMUM_WITHDRAWAL_GHS.toFixed(2)}.` };
        }
        if (amount > balance) {
            await client.query('ROLLBACK');
            return { success: false, message: 'Insufficient available wallet balance.' };
        }

        if (source === 'daily') {
            const batch = await client.query(
                `INSERT INTO public.driver_wallet_daily_payouts (driver_id, payout_date, status)
         VALUES ($1, CURRENT_DATE, 'processing')
         ON CONFLICT (driver_id, payout_date) DO NOTHING
         RETURNING driver_id`,
                [driverId],
            );
            if (!batch.rowCount) {
                await client.query('ROLLBACK');
                return { success: true, skipped: true, message: 'Daily payout already attempted today.' };
            }
        }

        reservedAmount = amount;
        withdrawalReference = reference(driverId);
        const balanceAfter = money(balance - amount);

        await client.query(
            `UPDATE public.driver_wallets
          SET balance = $2, minimum_balance = 0,
              last_transaction_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
            [wallet.id, balanceAfter],
        );

        const tx = await client.query(
            `INSERT INTO public.driver_transactions
         (driver_id, wallet_id, amount, type, status, payment_method, provider,
          provider_reference, transaction_reference, balance_before, balance_after,
          description, metadata, created_at, updated_at)
       VALUES ($1, $2, $3, 'withdrawal', 'processing', 'mobile_money', 'paystack',
               $4, $4, $5, $6, $7, $8::jsonb, NOW(), NOW())
       RETURNING id`,
            [
                driverId, wallet.id, amount, withdrawalReference, balance, balanceAfter,
                source === 'daily' ? 'Daily driver wallet payout' : 'Driver wallet withdrawal',
                JSON.stringify({ source, recipientCode: account.recipientCode, mobileNetwork: account.network, mobileMoneyNumber: account.phone }),
            ],
        );

        const wd = await client.query(
            `INSERT INTO public.driver_withdrawals
         (driver_id, wallet_id, amount, fee, net_amount, mobile_network,
          mobile_money_number, status, failure_reason, withdrawal_reference,
          transaction_id, paystack_recipient_code, source, scheduled_for,
          created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'processing', NULL, $8, $9, $10, $11,
               CASE WHEN $11 = 'daily' THEN NOW() ELSE NULL END, NOW(), NOW())
       RETURNING *`,
            [driverId, wallet.id, amount, WITHDRAWAL_FEE_GHS, money(amount - WITHDRAWAL_FEE_GHS), account.network, account.phone, withdrawalReference, tx.rows[0].id, account.recipientCode, source],
        );
        withdrawalId = Number(wd.rows[0].id);

        if (source === 'daily') {
            await client.query(
                `UPDATE public.driver_wallet_daily_payouts
            SET withdrawal_id = $2, updated_at = NOW()
          WHERE driver_id = $1 AND payout_date = CURRENT_DATE`,
                [driverId, withdrawalId],
            );
        }

        await client.query('COMMIT');
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch { /* rollback best effort */ }
        throw error;
    } finally {
        client.release();
    }

    // The money is reserved before calling Paystack. A timeout is an unknown
    // outcome, so funds remain reserved until a webhook or verification settles it.
    try {
        const transfer = await initiateMobileMoneyTransfer({
            amountGHS: money(reservedAmount - WITHDRAWAL_FEE_GHS),
            recipientCode: account.recipientCode,
            reference: withdrawalReference,
            reason: source === 'daily' ? 'Tegaara daily driver payout' : 'Tegaara driver wallet withdrawal',
        });

        await pool.query(
            `UPDATE public.driver_withdrawals
          SET paystack_transfer_code = $2, updated_at = NOW()
        WHERE id = $1`,
            [withdrawalId, transfer.transferCode],
        );

        if (transfer.status === 'success') {
            await finalizeDriverWithdrawal(withdrawalReference, 'success', transfer.raw);
        } else if (transfer.status === 'failed' || transfer.status === 'reversed') {
            await finalizeDriverWithdrawal(withdrawalReference, transfer.status === 'reversed' ? 'reversed' : 'failed', transfer.raw);
        }

        const current = await pool.query(
            `SELECT * FROM public.driver_withdrawals WHERE id = $1`, [withdrawalId],
        );
        return {
            success: true,
            message: transfer.status === 'success' ? 'Transfer completed.' : 'Withdrawal sent to Paystack and is being processed.',
            withdrawal: current.rows[0],
        };
    } catch (error) {
        const payoutError = error instanceof PaystackApiError ? error : null;
        const statusCode = payoutError?.statusCode ?? null;
        const isDefinitiveRejection =
            statusCode !== null &&
            statusCode >= 400 &&
            statusCode < 500 &&
            statusCode !== 408 &&
            statusCode !== 429;

        if (isDefinitiveRejection) {
            const message = payoutError?.message || 'Paystack rejected the transfer.';
            await finalizeDriverWithdrawal(withdrawalReference, 'failed', { message });
            return { success: false, message };
        }

        // Network timeout / 5xx: do not refund or submit another transfer. The
        // original reference remains reserved and must be reconciled first.
        console.error('[DriverWallet] transfer outcome unknown; keeping withdrawal processing', {
            withdrawalReference, error,
        });
        return {
            success: true,
            message: 'Paystack has not confirmed the transfer yet. Your funds remain reserved while the status is checked.',
            withdrawal: { id: withdrawalId, withdrawal_reference: withdrawalReference, status: 'processing' },
        };
    }
}

export async function finalizeDriverWithdrawal(
    withdrawalReference: string,
    result: 'success' | 'failed' | 'reversed',
    providerPayload: unknown = {},
): Promise<void> {
    const client: PoolClient = await pool.connect();
    try {
        await client.query('BEGIN');
        const found = await client.query(
            `SELECT * FROM public.driver_withdrawals WHERE withdrawal_reference = $1 FOR UPDATE`,
            [withdrawalReference],
        );
        if (!found.rows.length) {
            await client.query('ROLLBACK');
            return;
        }
        const withdrawal = found.rows[0];
        const currentStatus = String(withdrawal.status);
        if (currentStatus === 'failed' || currentStatus === 'reversed' || (currentStatus === 'completed' && result === 'success')) {
            await client.query('COMMIT');
            return;
        }

        const walletResult = await client.query(
            `SELECT * FROM public.driver_wallets WHERE id = $1 FOR UPDATE`,
            [withdrawal.wallet_id],
        );
        if (!walletResult.rows.length) throw new Error('Wallet for withdrawal was not found.');
        const wallet = walletResult.rows[0];
        const txId = withdrawal.transaction_id;

        if (result === 'success') {
            await client.query(
                `UPDATE public.driver_wallets
            SET total_withdrawn = total_withdrawn + $2,
                last_transaction_at = NOW(), updated_at = NOW()
          WHERE id = $1`,
                [withdrawal.wallet_id, money(withdrawal.net_amount)],
            );
            await client.query(
                `UPDATE public.driver_withdrawals
            SET status = 'completed', failure_reason = NULL, processed_at = NOW(), updated_at = NOW()
          WHERE id = $1`,
                [withdrawal.id],
            );
            if (txId) {
                await client.query(
                    `UPDATE public.driver_transactions
              SET status = 'completed', metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb, updated_at = NOW()
            WHERE id = $1`,
                    [txId, JSON.stringify({ paystackResult: providerPayload })],
                );
            }
        } else {
            const before = money(wallet.balance);
            const after = money(before + Number(withdrawal.amount));
            // A transfer that was previously marked completed but later reversed
            // must also undo total_withdrawn. A processing transfer only needs its
            // reserved balance returned.
            if (currentStatus === 'completed') {
                await client.query(
                    `UPDATE public.driver_wallets
              SET balance = $2,
                  total_withdrawn = GREATEST(0, total_withdrawn - $3),
                  last_transaction_at = NOW(), updated_at = NOW()
            WHERE id = $1`,
                    [withdrawal.wallet_id, after, money(withdrawal.net_amount)],
                );
            } else {
                await client.query(
                    `UPDATE public.driver_wallets
              SET balance = $2, last_transaction_at = NOW(), updated_at = NOW()
            WHERE id = $1`,
                    [withdrawal.wallet_id, after],
                );
            }
            const finalStatus = result === 'reversed' ? 'reversed' : 'failed';
            await client.query(
                `UPDATE public.driver_withdrawals
            SET status = $2, failure_reason = $3, processed_at = NOW(), updated_at = NOW()
          WHERE id = $1`,
                [withdrawal.id, finalStatus, JSON.stringify(providerPayload).slice(0, 2000)],
            );
            if (txId) {
                await client.query(
                    `UPDATE public.driver_transactions
              SET status = $2, metadata = COALESCE(metadata, '{}'::jsonb) || $3::jsonb, updated_at = NOW()
            WHERE id = $1`,
                    [txId, finalStatus, JSON.stringify({ paystackResult: providerPayload })],
                );
            }
            const reversalRef = `${withdrawalReference}-REV`;
            await client.query(
                `INSERT INTO public.driver_transactions
           (driver_id, wallet_id, amount, type, status, payment_method, provider,
            provider_reference, transaction_reference, balance_before, balance_after,
            description, metadata, created_at, updated_at)
         VALUES ($1, $2, $3, 'reversal', 'completed', 'wallet', 'internal',
                 $4, $4, $5, $6, 'Refund of failed or reversed Mobile Money withdrawal', $7::jsonb, NOW(), NOW())
         ON CONFLICT (transaction_reference) DO NOTHING`,
                [withdrawal.driver_id, withdrawal.wallet_id, withdrawal.amount, reversalRef, before, after,
                JSON.stringify({ withdrawalReference, reason: `Paystack transfer ${finalStatus}` })],
            );
        }

        if (withdrawal.source === 'daily') {
            await client.query(
                `UPDATE public.driver_wallet_daily_payouts
            SET status = $2, updated_at = NOW()
          WHERE withdrawal_id = $1`,
                [withdrawal.id, result === 'success' ? 'completed' : 'failed'],
            );
        }

        await client.query('COMMIT');
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch { /* best effort */ }
        throw error;
    } finally {
        client.release();
    }
}

export async function getWithdrawalByReference(referenceValue: string, driverId?: number) {
    const result = await pool.query(
        `SELECT * FROM public.driver_withdrawals
      WHERE withdrawal_reference = $1 AND ($2::bigint IS NULL OR driver_id = $2)
      LIMIT 1`,
        [referenceValue, driverId ?? null],
    );
    return result.rows[0] ?? null;
}
