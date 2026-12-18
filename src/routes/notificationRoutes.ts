
import {
    Router,
    Request,
    Response,
    NextFunction,
} from 'express';

import pool from '../config/database';
import { firebaseAuth } from '../config/firebase';

const router = Router();

/* ==========================================================================
 * TYPES
 * ========================================================================== */

interface DecodedFirebaseToken {
    uid: string;
    email?: string;
    name?: string;
}

interface AuthedRequest extends Request {
    decodedToken?: DecodedFirebaseToken;
}

type UserRole = 'driver' | 'passenger';

type NotificationOwner =
    | {
        role: 'driver';
        uid: string;
        id: number;
    }
    | {
        role: 'passenger';
        uid: string;
    };

/* ==========================================================================
 * FIREBASE AUTHENTICATION
 * ========================================================================== */

const verifyFirebaseToken = async (
    req: AuthedRequest,
    res: Response,
    next: NextFunction,
): Promise<void> => {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        res.status(401).json({
            success: false,
            message:
                'Missing or invalid Authorization header. Expected Bearer token.',
            code: 'AUTH_HEADER_MISSING',
        });
        return;
    }

    const token = authHeader.substring('Bearer '.length).trim();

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

        req.decodedToken = {
            uid: decoded.uid,
            email: decoded.email,
            name: decoded.name,
        };

        next();
    } catch (error: unknown) {
        console.error(
            'Notification route token verification failed:',
            error,
        );

        const fbErr = error as { code?: string };

        if (fbErr.code === 'auth/id-token-expired') {
            res.status(401).json({
                success: false,
                message:
                    'Firebase ID token expired. Please refresh authentication and try again.',
                code: 'AUTH_TOKEN_EXPIRED',
            });
            return;
        }

        if (fbErr.code === 'auth/id-token-revoked') {
            res.status(401).json({
                success: false,
                message:
                    'Firebase ID token has been revoked. Please sign in again.',
                code: 'AUTH_TOKEN_REVOKED',
            });
            return;
        }

        res.status(401).json({
            success: false,
            message: 'Firebase authentication failed.',
            code: 'AUTH_TOKEN_INVALID',
        });
    }
};

/* ==========================================================================
 * RESOLVE AUTHENTICATED NOTIFICATION OWNER
 * ========================================================================== */

/**
 * Passenger notifications:
 *   public.alerts.user_id = Firebase UID
 *
 * Driver notifications:
 *   public.driver_notifications.driver_id = public.drivers.id
 *
 * The optional X-User-Role header is only a role selector.
 * It is never trusted without checking database membership.
 *
 * If the UID belongs to only one role, that role is selected
 * automatically. If it belongs to both, the client must send
 * X-User-Role: passenger OR X-User-Role: driver.
 */

const resolveNotificationOwner = async (
    req: AuthedRequest,
    res: Response,
): Promise<NotificationOwner | null> => {
    const uid = req.decodedToken?.uid;

    if (!uid) {
        res.status(401).json({
            success: false,
            message: 'Authenticated user not found.',
            code: 'AUTH_USER_MISSING',
        });
        return null;
    }

    const requestedRoleHeader = req.get('X-User-Role')?.trim().toLowerCase();

    let requestedRole: UserRole | null = null;

    if (requestedRoleHeader) {
        if (
            requestedRoleHeader !== 'driver' &&
            requestedRoleHeader !== 'passenger'
        ) {
            res.status(400).json({
                success: false,
                message: 'X-User-Role must be driver or passenger.',
                code: 'INVALID_USER_ROLE',
            });
            return null;
        }

        requestedRole = requestedRoleHeader as UserRole;
    }

    const [driverResult, passengerResult] = await Promise.all([
        pool.query(
            `
            SELECT id
            FROM public.drivers
            WHERE uid = $1
            LIMIT 1
            `,
            [uid],
        ),
        pool.query(
            `
            SELECT id
            FROM public.passengers
            WHERE firebase_uid = $1
            LIMIT 1
            `,
            [uid],
        ),
    ]);

    const driver = driverResult.rows[0];
    const passenger = passengerResult.rows[0];

    if (requestedRole === 'driver') {
        if (!driver) {
            res.status(404).json({
                success: false,
                message: 'Driver account not found.',
                code: 'DRIVER_NOT_FOUND',
            });
            return null;
        }

        return {
            role: 'driver',
            uid,
            id: Number(driver.id),
        };
    }

    if (requestedRole === 'passenger') {
        if (!passenger) {
            res.status(404).json({
                success: false,
                message: 'Passenger account not found.',
                code: 'PASSENGER_NOT_FOUND',
            });
            return null;
        }

        return {
            role: 'passenger',
            uid,
        };
    }

    if (driver && passenger) {
        res.status(409).json({
            success: false,
            message:
                'This Firebase account belongs to both a driver and passenger. Send X-User-Role to identify the active account.',
            code: 'USER_ROLE_AMBIGUOUS',
        });
        return null;
    }

    if (driver) {
        return {
            role: 'driver',
            uid,
            id: Number(driver.id),
        };
    }

    if (passenger) {
        return {
            role: 'passenger',
            uid,
        };
    }

    res.status(404).json({
        success: false,
        message: 'Passenger or driver account not found.',
        code: 'NOTIFICATION_USER_NOT_FOUND',
    });

    return null;
};

/* ==========================================================================
 * COMMON HELPERS
 * ========================================================================== */

const normaliseParam = (
    value: string | string[] | undefined,
): string => {
    if (value === undefined) return '';
    return Array.isArray(value) ? value[0] ?? '' : value;
};

const parsePage = (value: unknown): number => {
    return Math.max(parseInt(String(value ?? '1'), 10) || 1, 1);
};

const parseLimit = (value: unknown): number => {
    return Math.min(
        Math.max(parseInt(String(value ?? '20'), 10) || 20, 1),
        100,
    );
};

/* ==========================================================================
 * FCM TOKEN REGISTRATION
 * ==========================================================================
 *
 * Shared by passenger and driver accounts.
 * Tokens remain keyed by Firebase UID in public.fcm_tokens.
 * ========================================================================== */

router.post(
    '/register-token',
    verifyFirebaseToken,
    async (req: AuthedRequest, res: Response) => {
        try {
            const uid = req.decodedToken?.uid;

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Authenticated user not found.',
                    code: 'AUTH_USER_MISSING',
                });
            }

            const token =
                typeof req.body?.token === 'string'
                    ? req.body.token.trim()
                    : '';

            const deviceType =
                typeof req.body?.deviceType === 'string' &&
                    req.body.deviceType.trim()
                    ? req.body.deviceType.trim()
                    : 'mobile';

            const userIdFromBody =
                typeof req.body?.userId === 'string'
                    ? req.body.userId.trim()
                    : '';

            if (userIdFromBody && userIdFromBody !== uid) {
                return res.status(403).json({
                    success: false,
                    message:
                        'userId in body does not match the authenticated user.',
                    code: 'UID_MISMATCH',
                });
            }

            if (!token) {
                return res.status(400).json({
                    success: false,
                    message: 'FCM token is required.',
                    code: 'TOKEN_MISSING',
                });
            }

            await pool.query(
                `
                INSERT INTO public.fcm_tokens (
                    user_id,
                    token,
                    device_type,
                    created_at,
                    updated_at
                )
                VALUES (
                    $1::text,
                    $2::text,
                    $3::varchar,
                    NOW(),
                    NOW()
                )
                ON CONFLICT (token)
                DO UPDATE SET
                    user_id = EXCLUDED.user_id,
                    device_type = EXCLUDED.device_type,
                    updated_at = NOW()
                `,
                [uid, token, deviceType],
            );

            console.log(
                `FCM token registered for ${uid} (${deviceType})`,
            );

            return res.status(200).json({
                success: true,
                message: 'FCM token registered.',
            });
        } catch (error: unknown) {
            console.error(
                'POST /notifications/register-token failed:',
                error,
            );

            const dbError = error as {
                code?: string;
                detail?: string;
            };

            return res.status(500).json({
                success: false,
                message: 'Failed to register FCM token.',
                code: dbError.code ?? 'FCM_REGISTER_FAILED',
                detail: dbError.detail ?? null,
            });
        }
    },
);

/* ==========================================================================
 * FCM TOKEN UNREGISTRATION
 * ========================================================================== */

router.post(
    '/unregister-token',
    verifyFirebaseToken,
    async (req: AuthedRequest, res: Response) => {
        try {
            const uid = req.decodedToken?.uid;

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Authenticated user not found.',
                    code: 'AUTH_USER_MISSING',
                });
            }

            const token =
                typeof req.body?.token === 'string'
                    ? req.body.token.trim()
                    : '';

            if (token) {
                await pool.query(
                    `
                    DELETE FROM public.fcm_tokens
                    WHERE user_id = $1::text
                      AND token = $2::text
                    `,
                    [uid, token],
                );
            } else {
                await pool.query(
                    `
                    DELETE FROM public.fcm_tokens
                    WHERE user_id = $1::text
                    `,
                    [uid],
                );
            }

            return res.status(200).json({
                success: true,
                message: 'FCM token unregistered.',
            });
        } catch (error: unknown) {
            console.error(
                'POST /notifications/unregister-token failed:',
                error,
            );

            return res.status(500).json({
                success: false,
                message: 'Failed to unregister FCM token.',
            });
        }
    },
);

/* ==========================================================================
 * GET /api/notifications
 * ==========================================================================
 *
 * Supports both:
 *   Passenger -> public.alerts
 *   Driver    -> public.driver_notifications
 *
 * Query parameters:
 *   page
 *   limit
 *   category
 *   unreadOnly
 * ========================================================================== */

router.get(
    '/',
    verifyFirebaseToken,
    async (req: AuthedRequest, res: Response) => {
        try {
            const owner = await resolveNotificationOwner(req, res);
            if (!owner) return;

            const page = parsePage(req.query.page);
            const limit = parseLimit(req.query.limit);
            const offset = (page - 1) * limit;

            const category =
                typeof req.query.category === 'string' &&
                    req.query.category.trim()
                    ? req.query.category.trim()
                    : null;

            const unreadOnly =
                String(req.query.unreadOnly ?? 'false') === 'true';

            const values: unknown[] = [];
            const conditions: string[] = [];
            let index = 1;

            if (owner.role === 'passenger') {
                conditions.push(`user_id = $${index++}`);
                values.push(owner.uid);
            } else {
                conditions.push(`driver_id = $${index++}`);
                values.push(owner.id);
            }

            if (category) {
                conditions.push(`category = $${index++}`);
                values.push(category);
            }

            if (unreadOnly) {
                conditions.push('is_read = FALSE');
            }

            const whereSql = `WHERE ${conditions.join(' AND ')}`;

            const table =
                owner.role === 'passenger'
                    ? 'public.alerts'
                    : 'public.driver_notifications';

            const countResult = await pool.query(
                `
                SELECT
                    COUNT(*)::int AS total,
                    COUNT(*) FILTER (
                        WHERE is_read = FALSE
                    )::int AS unread
                FROM ${table}
                ${whereSql}
                `,
                values,
            );

            const total = Number(countResult.rows[0]?.total ?? 0);
            const unreadCount = Number(
                countResult.rows[0]?.unread ?? 0,
            );

            let dataResult;

            if (owner.role === 'passenger') {
                dataResult = await pool.query(
                    `
                    SELECT
                        id,
                        user_id,
                        title,
                        body,
                        body AS message,
                        category,
                        category AS type,
                        priority,
                        is_read,
                        target_screen,
                        metadata,
                        created_at
                    FROM public.alerts
                    ${whereSql}
                    ORDER BY created_at DESC
                    LIMIT $${index} OFFSET $${index + 1}
                    `,
                    [...values, limit, offset],
                );
            } else {
                dataResult = await pool.query(
                    `
                    SELECT
                        id,
                        driver_id,
                        type,
                        category,
                        title,
                        message,
                        priority,
                        ride_id,
                        transaction_id,
                        withdrawal_id,
                        target_screen,
                        metadata,
                        is_read,
                        read_at,
                        created_at
                    FROM public.driver_notifications
                    ${whereSql}
                    ORDER BY created_at DESC
                    LIMIT $${index} OFFSET $${index + 1}
                    `,
                    [...values, limit, offset],
                );
            }

            return res.status(200).json({
                success: true,
                role: owner.role,
                notifications: dataResult.rows,
                pagination: {
                    page,
                    limit,
                    total,
                    pages: Math.max(1, Math.ceil(total / limit)),
                },
                unreadCount,
            });
        } catch (error: unknown) {
            console.error('GET /notifications failed:', error);

            return res.status(500).json({
                success: false,
                message: 'Failed to load notifications.',
                code: 'NOTIFICATIONS_FETCH_FAILED',
            });
        }
    },
);

/* ==========================================================================
 * GET /api/notifications/unread-count
 * ========================================================================== */

router.get(
    '/unread-count',
    verifyFirebaseToken,
    async (req: AuthedRequest, res: Response) => {
        try {
            const owner = await resolveNotificationOwner(req, res);
            if (!owner) return;

            let result;

            if (owner.role === 'passenger') {
                result = await pool.query(
                    `
                    SELECT COUNT(*)::int AS count
                    FROM public.alerts
                    WHERE user_id = $1
                      AND is_read = FALSE
                    `,
                    [owner.uid],
                );
            } else {
                result = await pool.query(
                    `
                    SELECT COUNT(*)::int AS count
                    FROM public.driver_notifications
                    WHERE driver_id = $1
                      AND is_read = FALSE
                    `,
                    [owner.id],
                );
            }

            return res.status(200).json({
                success: true,
                role: owner.role,
                unreadCount: Number(result.rows[0]?.count ?? 0),
            });
        } catch (error: unknown) {
            console.error(
                'GET /notifications/unread-count failed:',
                error,
            );

            return res.status(500).json({
                success: false,
                message: 'Failed to get unread notification count.',
                code: 'UNREAD_COUNT_FAILED',
            });
        }
    },
);

/* ==========================================================================
 * PATCH /api/notifications/read-all
 * ========================================================================== */

router.patch(
    '/read-all',
    verifyFirebaseToken,
    async (req: AuthedRequest, res: Response) => {
        try {
            const owner = await resolveNotificationOwner(req, res);
            if (!owner) return;

            if (owner.role === 'passenger') {
                await pool.query(
                    `
                    UPDATE public.alerts
                    SET is_read = TRUE
                    WHERE user_id = $1
                      AND is_read = FALSE
                    `,
                    [owner.uid],
                );
            } else {
                await pool.query(
                    `
                    UPDATE public.driver_notifications
                    SET
                        is_read = TRUE,
                        read_at = NOW()
                    WHERE driver_id = $1
                      AND is_read = FALSE
                    `,
                    [owner.id],
                );
            }

            return res.status(200).json({
                success: true,
                message: 'All notifications marked as read.',
            });
        } catch (error: unknown) {
            console.error(
                'PATCH /notifications/read-all failed:',
                error,
            );

            return res.status(500).json({
                success: false,
                message: 'Failed to mark notifications as read.',
                code: 'READ_ALL_FAILED',
            });
        }
    },
);

/* ==========================================================================
 * PATCH /api/notifications/:id/read
 * ========================================================================== */

router.patch(
    '/:id/read',
    verifyFirebaseToken,
    async (req: AuthedRequest, res: Response) => {
        try {
            const owner = await resolveNotificationOwner(req, res);
            if (!owner) return;

            const id = normaliseParam(req.params.id);

            if (!/^\d+$/.test(id)) {
                return res.status(400).json({
                    success: false,
                    message: 'Notification id must be numeric.',
                    code: 'INVALID_NOTIFICATION_ID',
                });
            }

            let result;

            if (owner.role === 'passenger') {
                result = await pool.query(
                    `
                    UPDATE public.alerts
                    SET is_read = TRUE
                    WHERE id = $1
                      AND user_id = $2
                    RETURNING id
                    `,
                    [id, owner.uid],
                );
            } else {
                result = await pool.query(
                    `
                    UPDATE public.driver_notifications
                    SET
                        is_read = TRUE,
                        read_at = NOW()
                    WHERE id = $1
                      AND driver_id = $2
                    RETURNING id
                    `,
                    [id, owner.id],
                );
            }

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Notification not found.',
                    code: 'NOTIFICATION_NOT_FOUND',
                });
            }

            return res.status(200).json({
                success: true,
                message: 'Notification marked as read.',
            });
        } catch (error: unknown) {
            console.error(
                'PATCH /notifications/:id/read failed:',
                error,
            );

            return res.status(500).json({
                success: false,
                message: 'Failed to mark notification as read.',
                code: 'MARK_READ_FAILED',
            });
        }
    },
);

/* ==========================================================================
 * DELETE /api/notifications/:id
 * ==========================================================================
 *
 * Passenger:
 *   DELETE FROM public.alerts
 *   WHERE id = $1 AND user_id = Firebase UID
 *
 * Driver:
 *   DELETE FROM public.driver_notifications
 *   WHERE id = $1 AND driver_id = numeric driver ID
 *
 * A user cannot delete another user's notification.
 * ========================================================================== */

router.delete(
    '/:id',
    verifyFirebaseToken,
    async (req: AuthedRequest, res: Response) => {
        try {
            const owner = await resolveNotificationOwner(req, res);
            if (!owner) return;

            const id = normaliseParam(req.params.id);

            if (!/^\d+$/.test(id)) {
                return res.status(400).json({
                    success: false,
                    message: 'Notification id must be numeric.',
                    code: 'INVALID_NOTIFICATION_ID',
                });
            }

            let result;

            if (owner.role === 'passenger') {
                result = await pool.query(
                    `
                    DELETE FROM public.alerts
                    WHERE id = $1
                      AND user_id = $2
                    RETURNING id
                    `,
                    [id, owner.uid],
                );
            } else {
                result = await pool.query(
                    `
                    DELETE FROM public.driver_notifications
                    WHERE id = $1
                      AND driver_id = $2
                    RETURNING id
                    `,
                    [id, owner.id],
                );
            }

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Notification not found.',
                    code: 'NOTIFICATION_NOT_FOUND',
                });
            }

            return res.status(200).json({
                success: true,
                message: 'Notification deleted.',
                deletedId: result.rows[0].id,
            });
        } catch (error: unknown) {
            console.error(
                'DELETE /notifications/:id failed:',
                error,
            );

            return res.status(500).json({
                success: false,
                message: 'Failed to delete notification.',
                code: 'DELETE_NOTIFICATION_FAILED',
            });
        }
    },
);

/* ==========================================================================
 * DELETE /api/notifications
 * ==========================================================================
 *
 * Clears only the authenticated user's notifications.
 * ========================================================================== */

router.delete(
    '/',
    verifyFirebaseToken,
    async (req: AuthedRequest, res: Response) => {
        try {
            const owner = await resolveNotificationOwner(req, res);
            if (!owner) return;

            let result;

            if (owner.role === 'passenger') {
                result = await pool.query(
                    `
                    DELETE FROM public.alerts
                    WHERE user_id = $1
                    RETURNING id
                    `,
                    [owner.uid],
                );
            } else {
                result = await pool.query(
                    `
                    DELETE FROM public.driver_notifications
                    WHERE driver_id = $1
                    RETURNING id
                    `,
                    [owner.id],
                );
            }

            return res.status(200).json({
                success: true,
                message: 'All notifications cleared.',
                deletedCount: result.rowCount ?? result.rows.length,
            });
        } catch (error: unknown) {
            console.error(
                'DELETE /notifications failed:',
                error,
            );

            return res.status(500).json({
                success: false,
                message: 'Failed to clear notifications.',
                code: 'CLEAR_NOTIFICATIONS_FAILED',
            });
        }
    },
);

export default router;
