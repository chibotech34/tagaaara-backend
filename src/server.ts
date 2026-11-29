import dotenv from 'dotenv';

dotenv.config();

import express, {
    Request,
    Response,
    NextFunction,
} from 'express';

import cors from 'cors';

import path from 'path';   // ⭐ CHANGED
import fs from 'fs';       // ⭐ CHANGED

import pool from './config/database';

// Initialize Firebase ONCE.
import './config/firebase';

import {
    verifyFirebaseToken as adminAuth,
} from './middleware/firebaseAdmin';

import passengerRoutes from './routes/passengerRoutes';
import passengerSubscriptionRoutes from './routes/passengerSubscriptionRoutes';
import passengerWalletRoutes from './routes/passengerWalletRoutes';
import driverRoutes from './routes/driverRoutes';
import driverWalletRoutes from './routes/driverWalletRoutes';
import driverSubscriptionRoutes from './routes/driverSubscriptionRoutes';
import rideRoutes from './routes/rideRoutes';
import mapRoutes from './routes/mapRoutes';
import notificationRoutes from './routes/notificationRoutes';
import paystackWebhookRoutes from './routes/paystackWebhookRoutes';

/*
|--------------------------------------------------------------------------
| Types
|--------------------------------------------------------------------------
*/

interface AdminUser {
    id: number;
    firebase_uid: string;
    email: string;
    full_name: string;
    phone_number: string | null;
    username: string | null;
    profile_photo_url: string | null;
    account_status: string;
    role: string;
    created_at: string;
}

interface AuthRequest extends Request {
    adminUser?: AdminUser;
}

/**
 * Audit logging is best-effort because verification_audit_log was not
 * included in the confirmed database schema. Driver status updates must
 * still succeed when that optional table is absent or has a different schema.
 */
async function writeVerificationAudit(
    driverId: number,
    adminId: number,
    action: string,
    previousStatus: string,
    newStatus: string,
    reason?: string,
): Promise<void> {
    try {
        await pool.query(
            `
            INSERT INTO public.verification_audit_log
                (driver_id, admin_id, action, previous_status, new_status, reason)
            VALUES ($1, $2, $3, $4, $5, $6)
            `,
            [driverId, adminId, action, previousStatus, newStatus, reason ?? null],
        );
    } catch (error) {
        console.warn(
            '⚠️ Driver status changed, but optional verification audit could not be saved:',
            (error as any)?.message ?? error,
        );
    }
}

/*
|--------------------------------------------------------------------------
| App
|--------------------------------------------------------------------------
*/

const app = express();

/*
|--------------------------------------------------------------------------
| Environment
|--------------------------------------------------------------------------
*/

const PORT = Number(process.env.PORT) || 5000;

if (!process.env.DATABASE_URL) {
    throw new Error('Missing DATABASE_URL');
}

if (!process.env.FIREBASE_DATABASE_URL) {
    throw new Error('Missing FIREBASE_DATABASE_URL');
}

/*
|--------------------------------------------------------------------------
| Request logging (early)
|--------------------------------------------------------------------------
*/

app.use((req, _res, next) => {
    console.log(
        `[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`,
    );
    next();
});

/*
|--------------------------------------------------------------------------
| CORS
|--------------------------------------------------------------------------
*/

app.use(
    cors({
        origin: true,
        credentials: true,
    }),
);

/*
|--------------------------------------------------------------------------
| BODY PARSERS
|--------------------------------------------------------------------------
*/

app.use(
    express.json({
        limit: '10mb',
        verify: (req: Request, _res: Response, buf: Buffer) => {
            (req as any).rawBody = buf;
        },
    }),
);

app.use(
    express.urlencoded({
        extended: true,
        limit: '10mb',
    }),
);

/*
|--------------------------------------------------------------------------
| Paystack Webhook
|--------------------------------------------------------------------------
| POST /api/webhooks/paystack
*/

app.use(
    '/api',
    paystackWebhookRoutes,
);

/*
|--------------------------------------------------------------------------
| Notification Routes
|--------------------------------------------------------------------------
*/

app.use(
    '/api/notifications',
    notificationRoutes,
);

/*
|--------------------------------------------------------------------------
| Health Check
|--------------------------------------------------------------------------
*/

app.get(
    '/api/health',
    async (_req: Request, res: Response) => {
        try {
            await pool.query('SELECT 1');

            return res.status(200).json({
                success: true,
                message: 'Tegaara backend is running',
                database: 'connected',
                firebase: 'configured',
                timestamp: new Date().toISOString(),
            });
        } catch (error: unknown) {
            console.error('❌ Health check database error:', error);

            const dbError = error as { message?: string };

            return res.status(500).json({
                success: false,
                message: 'Database connection failed',
                database: 'disconnected',
                firebase: 'configured',
                error: dbError.message,
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| Database Connection Test
|--------------------------------------------------------------------------
*/

pool.query('SELECT NOW()')
    .then((result) => {
        console.log('✅ PostgreSQL connected successfully');
        console.log('   Server time:', result.rows[0].now);
    })
    .catch((error) => {
        console.error('❌ PostgreSQL connection failed:', error);
    });

/*
|--------------------------------------------------------------------------
| RIDE ROUTES
|--------------------------------------------------------------------------
*/

app.use('/api', rideRoutes);

/*
|--------------------------------------------------------------------------
| Passenger Wallet Routes  (Paystack + wallet ledger)
|--------------------------------------------------------------------------
*/

app.use('/api', passengerWalletRoutes);

/*
|--------------------------------------------------------------------------
| Passenger Routes
|--------------------------------------------------------------------------
*/

app.use('/api/passengers', passengerRoutes);

/*
|--------------------------------------------------------------------------
| Passenger Subscription Routes
|--------------------------------------------------------------------------
| Plans, current subscription, free trial, payment initialization,
| OTP submission and payment verification.
*/

app.use(
    '/api/passengers/subscription',
    passengerSubscriptionRoutes,
);

/*
|--------------------------------------------------------------------------
| Driver Routes
|--------------------------------------------------------------------------
*/

app.use('/api/drivers', driverRoutes);

/*
|--------------------------------------------------------------------------
| Driver Wallet Routes
|--------------------------------------------------------------------------
*/

app.use('/api/drivers', driverWalletRoutes);

/*
|--------------------------------------------------------------------------
| Driver Subscription Routes
|--------------------------------------------------------------------------
| Plans, current subscription, trial activation, payments and verification.
*/

app.use('/api/drivers/subscription', driverSubscriptionRoutes);

/*
|--------------------------------------------------------------------------
| Map Routes
|--------------------------------------------------------------------------
*/

app.use('/api/maps', mapRoutes);

/*
|--------------------------------------------------------------------------
| PUBLIC ADMIN ROUTES
|--------------------------------------------------------------------------
*/

app.get(
    '/api/admin/exists',
    async (_req: Request, res: Response) => {
        try {
            const result = await pool.query(
                `SELECT id FROM public.admins LIMIT 1`,
            );

            return res.status(200).json({
                exists: result.rows.length > 0,
            });
        } catch (error: unknown) {
            console.error('❌ Error checking admin existence:', error);

            return res.status(500).json({
                success: false,
                error: 'Database error',
            });
        }
    },
);

app.post(
    '/api/admin/create',
    async (req: Request, res: Response) => {
        const {
            email,
            password,
            fullName,
            phoneNumber,
            username,
            profilePhoto,
            accountStatus,
        } = req.body ?? {};

        if (!email || !password || !fullName) {
            return res.status(400).json({
                success: false,
                error: 'Email, password and full name are required',
            });
        }

        try {
            const { firebaseAuth, realtimeDb } = await import(
                './config/firebase'
            );

            const normalizedEmail = String(email).trim().toLowerCase();

            const existingAdmin = await pool.query(
                `
                SELECT id
                FROM public.admins
                WHERE LOWER(email) = $1
                LIMIT 1
                `,
                [normalizedEmail],
            );

            if (existingAdmin.rows.length > 0) {
                return res.status(409).json({
                    success: false,
                    error: 'An admin with this email already exists',
                });
            }

            try {
                const existingFirebaseUser =
                    await firebaseAuth.getUserByEmail(normalizedEmail);

                if (existingFirebaseUser) {
                    return res.status(409).json({
                        success: false,
                        error: 'A Firebase user with this email already exists',
                    });
                }
            } catch (firebaseError: any) {
                if (firebaseError.code !== 'auth/user-not-found') {
                    throw firebaseError;
                }
            }

            const userRecord = await firebaseAuth.createUser({
                email: normalizedEmail,
                password,
                displayName: fullName,
            });

            const firebaseUid = userRecord.uid;

            console.log('✅ Created Firebase admin UID:', firebaseUid);

            const result = await pool.query(
                `
                INSERT INTO public.admins
                (
                    firebase_uid,
                    email,
                    full_name,
                    phone_number,
                    username,
                    profile_photo_url,
                    account_status,
                    role
                )
                VALUES
                (
                    $1, $2, $3, $4, $5, $6, $7, $8
                )
                RETURNING *
                `,
                [
                    firebaseUid,
                    normalizedEmail,
                    fullName,
                    phoneNumber || null,
                    username || null,
                    profilePhoto || null,
                    accountStatus || 'active',
                    'admin',
                ],
            );

            await realtimeDb.ref(`admins/${firebaseUid}`).set({
                firebaseUid,
                email: normalizedEmail,
                fullName,
                phoneNumber: phoneNumber || '',
                username: username || '',
                profilePhoto: profilePhoto || '',
                accountStatus: accountStatus || 'active',
                role: 'admin',
                createdAt: new Date().toISOString(),
            });

            const admin = result.rows[0];

            return res.status(201).json({
                success: true,
                message: 'Admin created successfully',
                uid: firebaseUid,
                adminId: admin.id,
                admin: {
                    id: admin.id,
                    firebaseUid: admin.firebase_uid,
                    email: admin.email,
                    fullName: admin.full_name,
                    phoneNumber: admin.phone_number,
                    username: admin.username,
                    profilePhoto: admin.profile_photo_url,
                    accountStatus: admin.account_status,
                    role: admin.role,
                    createdAt: admin.created_at,
                },
            });
        } catch (error: unknown) {
            console.error('❌ Error creating admin:', error);

            const firebaseError = error as {
                code?: string;
                message?: string;
            };

            return res.status(500).json({
                success: false,
                error:
                    firebaseError.message || 'Failed to create admin',
                code: firebaseError.code || 'ADMIN_CREATE_FAILED',
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| ADMIN AUTHENTICATION
|--------------------------------------------------------------------------
| ⭐ CHANGED (2024): adminAuth is NO LONGER mounted on the /api catch-all
| prefix. It is scoped only to genuine admin-only route groups.
|
| Rationale:
|   Previously, `app.use('/api', adminAuth)` forced every request that
|   did not match a route above it to be evaluated as an admin request.
|   Passenger wallet creation (POST /api/passengers/wallet) was therefore
|   rejected with 403 { code: "ADMIN_NOT_FOUND" } because the caller had
|   no row in public.admins.
|
| Now each admin-only route group is explicitly protected:
|   • /api/admin/*      (public bootstrap routes above are excluded)
|   • /api/stats
|   • /api/finance
|   • /api/settings
|   • /api/rickshaws
|
| Everything else (passengers, drivers, rides, notifications, maps, …)
| is handled by its own router BEFORE this point and never reaches
| adminAuth. If a passenger/driver route is ever missing, the request
| falls through to the JSON 404 handler instead of being misclassified
| as an admin call.
*/

// Protect the remaining /api/admin/* routes (public bootstrap routes
// /api/admin/exists and /api/admin/create are already registered above
// and are therefore not affected by this mount).
app.use('/api/admin', adminAuth);

// Protect a small allow-list of admin-only top-level resources.
app.use('/api/stats', adminAuth);
app.use('/api/finance', adminAuth);
app.use('/api/settings', adminAuth);
app.use('/api/rickshaws', adminAuth);

/*
|--------------------------------------------------------------------------
| Admin Profile
|--------------------------------------------------------------------------
*/

app.get(
    '/api/admin/me',
    (req: AuthRequest, res: Response) => {
        if (!req.adminUser) {
            return res.status(404).json({
                success: false,
                error: 'Admin not found',
            });
        }

        const admin = req.adminUser;

        return res.status(200).json({
            success: true,
            admin: {
                id: admin.id,
                firebaseUid: admin.firebase_uid,
                email: admin.email,
                fullName: admin.full_name,
                phoneNumber: admin.phone_number,
                username: admin.username,
                profilePhoto: admin.profile_photo_url,
                accountStatus: admin.account_status,
                role: admin.role || 'admin',
                createdAt: admin.created_at,
            },
        });
    },
);

/*
|--------------------------------------------------------------------------
| Dashboard Statistics  (extended)
|--------------------------------------------------------------------------
*/

app.get(
    '/api/stats',
    async (_req: AuthRequest, res: Response) => {
        const safeCount = async (
            label: string,
            sql: string,
            params: any[] = [],
        ): Promise<number> => {
            try {
                const r = await pool.query(sql, params);
                return Number(r.rows[0]?.v ?? 0);
            } catch (err) {
                console.warn(`⚠️  Stats sub-query failed [${label}]:`, err);
                return 0;
            }
        };

        try {
            const [
                totalPassengers,
                activeDrivers,
                activeRides,
                todaysRevenue,
                averageDriverRating,
                cancelledCount,
                totalRidesForRate,
            ] = await Promise.all([
                safeCount(
                    'totalPassengers',
                    `SELECT COUNT(*)::int AS v FROM public.passengers`,
                ),
                safeCount(
                    'activeDrivers',
                    `SELECT COUNT(*)::int AS v FROM public.drivers WHERE is_online = true`,
                ),
                safeCount(
                    'activeRides',
                    `
                    SELECT COUNT(*)::int AS v FROM public.rides
                    WHERE status IN
                        ('pending','accepted','in_progress','ongoing','started')
                    `,
                ),
                safeCount(
                    'todaysRevenue',
                    `
                    SELECT COALESCE(SUM(fare), 0)::float AS v
                    FROM public.rides
                    WHERE status = 'completed'
                      AND DATE(COALESCE(paid_at, completed_at, updated_at, requested_at))
                          = CURRENT_DATE
                    `,
                ),
                safeCount(
                    'averageDriverRating',
                    `
                    SELECT COALESCE(AVG(rating), 0)::float AS v
                    FROM public.drivers
                    WHERE rating IS NOT NULL
                    `,
                ),
                safeCount(
                    'cancelledCount',
                    `
                    SELECT COUNT(*)::int AS v FROM public.rides
                    WHERE status = 'cancelled'
                    `,
                ),
                safeCount(
                    'totalRidesForRate',
                    `SELECT COUNT(*)::int AS v FROM public.rides`,
                ),
            ]);

            const cancellationRate =
                totalRidesForRate === 0
                    ? 0
                    : Math.round(
                        (cancelledCount / totalRidesForRate) * 1000,
                    ) / 10;

            return res.status(200).json({
                totalPassengers,
                activeDrivers,
                activeRides,
                todaysRevenue,
                averageDriverRating,
                cancellationRate,
            });
        } catch (error: unknown) {
            console.error('❌ Stats error:', error);

            return res.status(200).json({
                totalPassengers: 0,
                activeDrivers: 0,
                activeRides: 0,
                todaysRevenue: 0,
                averageDriverRating: 0,
                cancellationRate: 0,
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| Admin Drivers
|--------------------------------------------------------------------------
*/

app.get(
    '/api/admin/drivers',
    async (_req: AuthRequest, res: Response) => {
        try {
            let result;

            try {
                result = await pool.query(`
                    SELECT
                        d.*,
                        d.full_name AS name,
                        (SELECT COUNT(*)::int
                         FROM public.rides r
                         WHERE r.driver_id = d.id::text) AS "rideCount"
                    FROM public.drivers d
                    ORDER BY d.created_at DESC
                `);
            } catch (innerErr) {
                console.warn(
                    '⚠️  drivers rideCount sub-query failed, falling back to 0:',
                    innerErr,
                );
                result = await pool.query(`
                    SELECT
                        d.*,
                        d.full_name AS name,
                        0::int AS "rideCount"
                    FROM public.drivers d
                    ORDER BY d.created_at DESC
                `);
            }

            return res.status(200).json({
                success: true,
                drivers: result.rows,
            });
        } catch (error: unknown) {
            console.error('❌ Error fetching drivers:', error);

            return res.status(500).json({
                success: false,
                error: 'Failed to fetch drivers',
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| Admin Passengers  (list)
|--------------------------------------------------------------------------
*/

app.get(
    '/api/admin/passengers',
    async (_req: AuthRequest, res: Response) => {
        try {
            const result = await pool.query(`
                SELECT
                    p.id,
                    p.firebase_uid AS "firebaseUid",
                    p.full_name AS name,
                    p.phone,
                    p.email,
                    p.region,
                    p.district,
                    p.town_city AS "townCity",
                    p.account_status AS status,
                    p.profile_photo_url AS "profilePhotoUrl",
                    p.created_at AS "createdAt",
                    COALESCE(ride_counts.total_rides, 0)::int AS "totalRides"
                FROM public.passengers p
                LEFT JOIN (
                    SELECT passenger_id, COUNT(*)::int AS total_rides
                    FROM public.rides
                    GROUP BY passenger_id
                ) ride_counts
                    ON ride_counts.passenger_id = p.id
                ORDER BY p.created_at DESC NULLS LAST
            `);

            return res.status(200).json({
                success: true,
                passengers: result.rows,
            });
        } catch (error: unknown) {
            console.error('❌ Admin passengers error:', error);

            const dbError = error as { message?: string };
            return res.status(500).json({
                success: false,
                error: dbError.message || 'Failed to fetch passengers',
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| Rickshaws
|--------------------------------------------------------------------------
*/

app.get(
    '/api/rickshaws',
    async (_req: AuthRequest, res: Response) => {
        try {
            const result = await pool.query(`
                SELECT
                    d.id,
                    d.registration_number AS "registrationNumber",
                    d.full_name AS driver,
                    CASE
                        WHEN d.is_available = true THEN 'active'
                        ELSE 'inactive'
                    END AS status,
                    d.status AS "verificationStatus",
                    d.vehicle_type AS "vehicleType",
                    d.vehicle_model AS "vehicleModel",
                    d.vehicle_color AS "vehicleColor",
                    d.vehicle_year AS "vehicleYear",
                    d.vehicle_photo_url AS "vehiclePhotoUrl",
                    d.region,
                    d.district,
                    d.town_city AS "townCity"
                FROM public.drivers d
                WHERE NULLIF(TRIM(d.registration_number), '') IS NOT NULL
                ORDER BY d.created_at DESC NULLS LAST
            `);

            return res.status(200).json({
                success: true,
                rickshaws: result.rows,
            });
        } catch (error: unknown) {
            console.error('❌ Rickshaws error:', error);

            const dbError = error as { message?: string };
            return res.status(500).json({
                success: false,
                error: dbError.message || 'Failed to fetch rickshaws',
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| Finance  (transaction ledger)
|--------------------------------------------------------------------------
*/

app.get(
    '/api/finance',
    async (_req: AuthRequest, res: Response) => {
        try {
            const result = await pool.query(`
                SELECT *
                FROM (
                    SELECT
                        t.id::text AS id,
                        t.ride_id AS "rideId",
                        p.full_name AS passenger,
                        d.full_name AS driver,
                        t.amount::float AS amount,
                        t.status,
                        t.type AS "transactionType",
                        t.payment_method AS "paymentMethod",
                        t.provider,
                        t.transaction_reference AS reference,
                        t.created_at AS "createdAt",
                        'driver_transaction'::text AS source
                    FROM public.driver_transactions t
                    LEFT JOIN public.rides r
                        ON r.id = t.ride_id
                    LEFT JOIN public.passengers p
                        ON p.id = r.passenger_id
                    LEFT JOIN public.drivers d
                        ON d.id = t.driver_id

                    UNION ALL

                    SELECT
                        wt.id::text AS id,
                        NULL::integer AS "rideId",
                        NULL::varchar AS passenger,
                        d.full_name AS driver,
                        wt.amount::float AS amount,
                        wt.status,
                        wt.transaction_type AS "transactionType",
                        NULL::varchar AS "paymentMethod",
                        NULL::varchar AS provider,
                        wt.reference AS reference,
                        wt.created_at AS "createdAt",
                        'driver_wallet_transaction'::text AS source
                    FROM public.driver_wallet_transactions wt
                    LEFT JOIN public.drivers d
                        ON d.id = wt.driver_id

                    UNION ALL

                    SELECT
                        sp.id::text AS id,
                        NULL::integer AS "rideId",
                        NULL::varchar AS passenger,
                        d.full_name AS driver,
                        sp.amount::float AS amount,
                        sp.status,
                        'subscription_payment'::varchar AS "transactionType",
                        NULL::varchar AS "paymentMethod",
                        sp.provider,
                        sp.reference AS reference,
                        COALESCE(sp.paid_at, sp.created_at) AS "createdAt",
                        'driver_subscription_payment'::text AS source
                    FROM public.driver_subscription_payments sp
                    LEFT JOIN public.drivers d
                        ON d.id = sp.driver_id
                ) AS ledger
                ORDER BY "createdAt" DESC NULLS LAST
                LIMIT 200
            `);

            return res.status(200).json({
                success: true,
                finance: result.rows,
            });
        } catch (error: unknown) {
            console.error('❌ Finance error:', error);

            const dbError = error as { message?: string };
            return res.status(500).json({
                success: false,
                error: dbError.message || 'Failed to fetch finance records',
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| Settings  (system configuration)
|--------------------------------------------------------------------------
*/

app.get(
    '/api/settings',
    async (_req: AuthRequest, res: Response) => {
        const defaults = {
            name: 'Tegaara',
            supportEmail: 'support@tegaara.app',
            driverSearchRadius: '5 km',
            sessionTimeout: '30 min',
            notificationEnabled: true,
        };

        try {
            const result = await pool.query(`
                SELECT *
                FROM public.system_settings
                LIMIT 1
            `);

            const s = result.rows[0] ?? {};

            return res.status(200).json({
                name: s.name ?? defaults.name,
                supportEmail:
                    s.support_email ?? defaults.supportEmail,
                driverSearchRadius:
                    s.driver_search_radius ??
                    defaults.driverSearchRadius,
                sessionTimeout:
                    s.session_timeout ?? defaults.sessionTimeout,
                notificationEnabled:
                    s.notification_enabled ??
                    defaults.notificationEnabled,
            });
        } catch (err) {
            console.warn(
                '⚠️  public.system_settings unavailable, using defaults:',
                (err as any)?.message ?? err,
            );

            return res.status(200).json(defaults);
        }
    },
);

/*
|--------------------------------------------------------------------------
| Pending Drivers
|--------------------------------------------------------------------------
*/

app.get(
    '/api/admin/pending-drivers',
    async (req: AuthRequest, res: Response) => {
        try {
            const page = Math.max(Number(req.query.page) || 1, 1);

            const limit = Math.min(
                Math.max(Number(req.query.limit) || 10, 1),
                100,
            );

            const offset = (page - 1) * limit;

            const search = String(req.query.search || '').trim();
            const status = String(req.query.status || 'pending').trim();

            const params: any[] = [status];

            let whereClause = `WHERE d.status = $1`;
            let parameterIndex = 2;

            if (search) {
                whereClause += `
                    AND (
                        d.full_name ILIKE $${parameterIndex}
                        OR d.phone ILIKE $${parameterIndex}
                        OR d.email ILIKE $${parameterIndex}
                        OR d.registration_number ILIKE $${parameterIndex}
                    )
                `;

                params.push(`%${search}%`);
                parameterIndex++;
            }

            const countResult = await pool.query(
                `
                SELECT COUNT(*)::int AS total
                FROM public.drivers d
                ${whereClause}
                `,
                params,
            );

            const total = countResult.rows[0]?.total || 0;

            const dataParams = [...params, limit, offset];

            const dataResult = await pool.query(
                `
                SELECT
                    d.*,
                    a.full_name AS reviewer_name,
                    a.id AS reviewer_id
                FROM public.drivers d
                LEFT JOIN public.admins a
                    ON d.reviewer_id = a.id
                ${whereClause}
                ORDER BY d.created_at DESC
                LIMIT $${parameterIndex}
                OFFSET $${parameterIndex + 1}
                `,
                dataParams,
            );

            return res.status(200).json({
                success: true,
                drivers: dataResult.rows,
                pagination: {
                    page,
                    limit,
                    total,
                    totalPages: Math.ceil(total / limit),
                },
            });
        } catch (error: unknown) {
            console.error('❌ Pending drivers error:', error);

            const dbError = error as { message?: string };

            return res.status(500).json({
                success: false,
                error:
                    dbError.message || 'Failed to fetch pending drivers',
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| Get Driver
|--------------------------------------------------------------------------
*/

app.get(
    '/api/admin/drivers/:id',
    async (req: AuthRequest, res: Response) => {
        const driverId = Number(req.params.id);

        if (!Number.isInteger(driverId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid driver ID',
            });
        }

        try {
            const result = await pool.query(
                `
                SELECT
                    d.*,
                    a.full_name AS reviewer_name
                FROM public.drivers d
                LEFT JOIN public.admins a
                    ON d.reviewer_id = a.id
                WHERE d.id = $1
                `,
                [driverId],
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Driver not found',
                });
            }

            return res.status(200).json({
                success: true,
                driver: result.rows[0],
            });
        } catch (error: unknown) {
            console.error('❌ Driver details error:', error);

            return res.status(500).json({
                success: false,
                error: 'Failed to fetch driver',
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| Approve Driver
|--------------------------------------------------------------------------
*/

app.post(
    '/api/admin/drivers/:id/approve',
    async (req: AuthRequest, res: Response) => {
        const driverId = Number(req.params.id);

        if (!Number.isInteger(driverId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid driver ID',
            });
        }

        if (!req.adminUser) {
            return res.status(403).json({
                success: false,
                error: 'Admin authentication required',
            });
        }

        try {
            const check = await pool.query(
                `SELECT status FROM public.drivers WHERE id = $1`,
                [driverId],
            );

            if (check.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Driver not found',
                });
            }

            const currentStatus = check.rows[0].status;

            if (['approved', 'rejected'].includes(currentStatus)) {
                return res.status(400).json({
                    success: false,
                    error: `Cannot approve driver with status '${currentStatus}'`,
                });
            }

            await pool.query(
                `
                UPDATE public.drivers
                SET
                    status = 'approved',
                    updated_at = CURRENT_TIMESTAMP,
                    verification_checked_at = CURRENT_TIMESTAMP,
                    verification_checked_by = $1
                WHERE id = $2
                `,
                [req.adminUser.id, driverId],
            );

            await writeVerificationAudit(
                driverId,
                req.adminUser.id,
                'approve',
                currentStatus,
                'approved',
            );

            return res.status(200).json({
                success: true,
                message: 'Driver approved successfully',
            });
        } catch (error: unknown) {
            console.error('❌ Approve driver error:', error);

            return res.status(500).json({
                success: false,
                error: 'Failed to approve driver',
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| Reject Driver
|--------------------------------------------------------------------------
*/

app.post(
    '/api/admin/drivers/:id/reject',
    async (req: AuthRequest, res: Response) => {
        const driverId = Number(req.params.id);

        const reason = String(req.body?.reason || '').trim();

        if (!Number.isInteger(driverId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid driver ID',
            });
        }

        if (!reason) {
            return res.status(400).json({
                success: false,
                error: 'Rejection reason is required',
            });
        }

        if (!req.adminUser) {
            return res.status(403).json({
                success: false,
                error: 'Admin authentication required',
            });
        }

        try {
            const check = await pool.query(
                `SELECT status FROM public.drivers WHERE id = $1`,
                [driverId],
            );

            if (check.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Driver not found',
                });
            }

            const currentStatus = check.rows[0].status;

            if (['approved', 'rejected'].includes(currentStatus)) {
                return res.status(400).json({
                    success: false,
                    error: `Cannot reject driver with status '${currentStatus}'`,
                });
            }

            await pool.query(
                `
                UPDATE public.drivers
                SET
                    status = 'rejected',
                    updated_at = CURRENT_TIMESTAMP,
                    verification_checked_at = CURRENT_TIMESTAMP,
                    verification_checked_by = $1,
                    reviewer_comment = $2
                WHERE id = $3
                `,
                [req.adminUser.id, reason, driverId],
            );

            await writeVerificationAudit(
                driverId,
                req.adminUser.id,
                'reject',
                currentStatus,
                'rejected',
                reason,
            );

            return res.status(200).json({
                success: true,
                message: 'Driver rejected successfully',
            });
        } catch (error: unknown) {
            console.error('❌ Reject driver error:', error);

            return res.status(500).json({
                success: false,
                error: 'Failed to reject driver',
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| Request Driver Correction
|--------------------------------------------------------------------------
*/

app.post(
    '/api/admin/drivers/:id/request-correction',
    async (req: AuthRequest, res: Response) => {
        const driverId = Number(req.params.id);

        const message = String(req.body?.message || '').trim();

        if (!Number.isInteger(driverId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid driver ID',
            });
        }

        if (!message) {
            return res.status(400).json({
                success: false,
                error: 'Correction message is required',
            });
        }

        if (!req.adminUser) {
            return res.status(403).json({
                success: false,
                error: 'Admin authentication required',
            });
        }

        try {
            const check = await pool.query(
                `SELECT status FROM public.drivers WHERE id = $1`,
                [driverId],
            );

            if (check.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Driver not found',
                });
            }

            const currentStatus = check.rows[0].status;

            if (['approved', 'rejected'].includes(currentStatus)) {
                return res.status(400).json({
                    success: false,
                    error: `Cannot request correction for driver with status '${currentStatus}'`,
                });
            }

            await pool.query(
                `
                UPDATE public.drivers
                SET
                    status = 'action_required',
                    updated_at = CURRENT_TIMESTAMP,
                    correction_message = $1,
                    correction_requested_at = CURRENT_TIMESTAMP,
                    reviewer_id = $2
                WHERE id = $3
                `,
                [message, req.adminUser.id, driverId],
            );

            await writeVerificationAudit(
                driverId,
                req.adminUser.id,
                'request_correction',
                currentStatus,
                'action_required',
                message,
            );

            return res.status(200).json({
                success: true,
                message: 'Correction requested successfully',
            });
        } catch (error: unknown) {
            console.error('❌ Correction request error:', error);

            return res.status(500).json({
                success: false,
                error: 'Failed to request correction',
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| Driver Audit Log
|--------------------------------------------------------------------------
*/

app.get(
    '/api/admin/drivers/:id/audit',
    async (req: AuthRequest, res: Response) => {
        const driverId = Number(req.params.id);

        if (!Number.isInteger(driverId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid driver ID',
            });
        }

        try {
            const result = await pool.query(
                `
                SELECT
                    l.*,
                    a.full_name AS admin_name
                FROM public.verification_audit_log l
                JOIN public.admins a
                    ON l.admin_id = a.id
                WHERE l.driver_id = $1
                ORDER BY l.created_at DESC
                `,
                [driverId],
            );

            return res.status(200).json({
                success: true,
                audit: result.rows,
            });
        } catch (error: unknown) {
            console.warn('⚠️ Driver audit log is unavailable:', error);

            return res.status(200).json({
                success: true,
                audit: [],
                warning: 'Audit history is not configured in the database.',
            });
        }
    },
);

/*
|--------------------------------------------------------------------------
| 404 (API only)
|--------------------------------------------------------------------------
| ⭐ CHANGED: non-API requests fall through to the SPA fallback below.
*/

app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api')) {
        return res.status(404).json({
            success: false,
            error: 'Route not found',
        });
    }
    next();
});

/*
|--------------------------------------------------------------------------
| Serve Frontend (Vite build output → backend/public)
|--------------------------------------------------------------------------
| ⭐ NEW: serves the React SPA from the same Express server.
*/

const clientDist = path.resolve(__dirname, '../public');

if (fs.existsSync(clientDist)) {
    console.log(`📦 Serving frontend from ${clientDist}`);

    // 1) Static assets (Vite emits hashed filenames → safe to cache).
    app.use(
        express.static(clientDist, {
            index: false,
            maxAge: '1y',
            immutable: true,
            setHeaders(res, filePath) {
                if (filePath.endsWith('index.html')) {
                    res.setHeader('Cache-Control', 'no-cache');
                }
            },
        }),
    );

    // 2) SPA fallback — any GET/HEAD without an extension renders index.html
    app.use((req: Request, res: Response, next: NextFunction) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            return next();
        }
        if (path.extname(req.path)) {
            // Missing asset → let it fall through to the JSON 404 below.
            return next();
        }
        return res.sendFile(path.join(clientDist, 'index.html'));
    });
} else {
    console.warn(`⚠️  Frontend build not found at ${clientDist}`);
    console.warn(
        '   Run `npm run build:all` to build both backend and frontend.',
    );
}

/*
|--------------------------------------------------------------------------
| Final 404 (non-API only: e.g. POST /, or missing assets)
|--------------------------------------------------------------------------
*/

app.use((req: Request, res: Response) => {
    if (req.path.startsWith('/api')) {
        return res.status(404).json({
            success: false,
            error: 'Route not found',
        });
    }
    return res.status(404).send('Not found');
});

/*
|--------------------------------------------------------------------------
| Global Error Handler
|--------------------------------------------------------------------------
*/

app.use(
    (
        error: unknown,
        _req: Request,
        res: Response,
        _next: NextFunction,
    ) => {
        console.error('❌ Unhandled server error:', error);

        const serverError = error as { message?: string };

        return res.status(500).json({
            success: false,
            error:
                serverError.message || 'Internal server error',
        });
    },
);

/*
|--------------------------------------------------------------------------
| Start Server
|--------------------------------------------------------------------------
*/

app.listen(PORT, '0.0.0.0', () => {
    console.log('======================================');
    console.log(`🚀 Tegaara Backend running on port ${PORT}`);
    console.log(`   http://localhost:${PORT}`);
    console.log('======================================');
});