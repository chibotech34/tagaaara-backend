// src/middleware/firebaseAdmin.ts
import { Request, Response, NextFunction } from 'express';
import { firebaseAuth } from '../config/firebase';
import pool from '../config/database';

/* -------------------------------------------------------------------------- */
/*                                 TYPES                                      */
/* -------------------------------------------------------------------------- */

export interface DecodedFirebaseToken {
    uid: string;
    email?: string;
    name?: string;
    // Admin / RBAC claims (set via Firebase Admin SDK custom claims)
    admin?: boolean;
    role?: string;
    roles?: string[];
    [key: string]: unknown;
}

export interface AdminUser {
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
    [key: string]: unknown;
}

/**
 * The passenger row that `verifyFirebaseToken` attaches when the
 * caller is a passenger. Handlers on passenger routes should read from
 * `req.passenger` (NOT `req.adminUser`).
 *
 * `passengers` uses `firebase_uid` + `account_status` (confirmed by the
 * database schema).
 */
export interface PassengerUser {
    id: number;
    firebase_uid: string;
    full_name: string | null;
    phone: string | null;
    email: string | null;
    account_status: string | null;
    mobile_money_number: string | null;
    profile_photo_url: string | null;
    [key: string]: unknown;
}

/**
 * The driver row that `verifyFirebaseToken` attaches when the
 * caller is a driver. Handlers on driver routes should read from
 * `req.driver` (NOT `req.adminUser`).
 *
 * NOTE: `drivers` stores the Firebase identifier in a column named `uid`,
 * NOT `firebase_uid`. `lookupDriver` aliases it to `firebase_uid` so this
 * shape stays uniform across the three roles. `drivers` also has no
 * `account_status` column — approval is gated on `status = 'approved'`
 * (the value written by the `auto_approve_new_driver()` trigger).
 */
export interface DriverUser {
    id: number;
    firebase_uid: string; // aliased from drivers.uid
    full_name: string | null;
    phone: string | null;
    email: string | null;
    status: string | null; // 'pending' | 'approved' | 'rejected' | 'suspended' | 'deactivated'
    is_online: boolean | null;
    is_available: boolean | null;
    registration_number: string | null;
    [key: string]: unknown;
}

/** Which role the middleware resolved for this request. */
export type AuthRole = 'admin' | 'passenger' | 'driver';

export interface AuthenticatedRequest extends Request {
    decodedToken?: DecodedFirebaseToken;
    adminUser?: AdminUser;
    /** Set when the caller is a passenger (on non-admin paths). */
    passenger?: PassengerUser;
    /** Set when the caller is a driver (on non-admin paths). */
    driver?: DriverUser;
    /** Which of the three roles was resolved. */
    authRole?: AuthRole;
}

/* -------------------------------------------------------------------------- */
/*                                Helpers                                     */
/* -------------------------------------------------------------------------- */

// Emails that are always treated as admins (fallback for accounts that
// don't have Firebase custom claims set yet). Configure via env:
//   ADMIN_EMAILS="boss@example.com,ops@example.com"
const ADMIN_EMAILS: string[] = (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

const ROLES_CACHE = new Set<string>();

const hasAdminClaim = (token: DecodedFirebaseToken): boolean => {
    if (token.admin === true) return true;

    if (typeof token.role === 'string' && token.role.toLowerCase() === 'admin') {
        return true;
    }

    if (Array.isArray(token.roles)) {
        return token.roles.some((r) => String(r).toLowerCase() === 'admin');
    }

    return false;
};

const hasAnyRole = (token: DecodedFirebaseToken, roles: string[]): boolean => {
    if (roles.length === 0) return true;

    const wanted = roles.map((r) => r.toLowerCase());
    const owned: string[] = [];

    if (typeof token.role === 'string') owned.push(token.role.toLowerCase());
    if (Array.isArray(token.roles)) owned.push(...token.roles.map((r) => String(r).toLowerCase()));

    return owned.some((r) => wanted.includes(r));
};

/* -------------------------------------------------------------------------- */
/*                       PATH CLASSIFICATION                                  */
/* -------------------------------------------------------------------------- */
//
// Role classification for the auth middleware.
//
// `verifyFirebaseToken` is mounted in server.ts on several admin-only
// prefixes (/api/admin, /api/stats, /api/finance, /api/settings,
// /api/rickshaws). Passenger and driver routes are handled by their own
// routers BEFORE those mounts and therefore normally never reach this
// middleware.
//
// The classifications below exist for two reasons:
//   1. Defense-in-depth — if a future change accidentally mounts
//      `verifyFirebaseToken` on the bare `/api` prefix again, passenger
//      and driver paths must NOT be treated as admin-only.
//   2. Correctness for any code path that legitimately needs to verify
//      a token on a passenger/driver route and enrich the request with
//      the resolved role (e.g. `req.passenger` / `req.driver`).

const PUBLIC_ADMIN_PATHS = new Set<string>([
    // These are mounted BEFORE adminAuth in server.ts and never reach it,
    // but listed here for completeness / safety.
    '/api/admin/exists',
    '/api/admin/create',
]);

const ADMIN_ONLY_EXACT_PATHS = new Set<string>([
    '/api/stats',
    '/api/finance',
    '/api/settings',
    '/api/rickshaws',
]);

/**
 * Reconstruct the full request path regardless of how the middleware
 * was mounted (app.use('/api', …) vs router-level route middleware).
 * `req.originalUrl` is the only Express property that is never rewritten,
 * so it is the safest source of truth.
 */
const fullPathOf = (req: Request): string => {
    const raw =
        req.originalUrl ||
        `${req.baseUrl ?? ''}${req.path ?? ''}`;

    const withoutQuery = raw.split('?')[0] ?? raw;
    return withoutQuery.replace(/\/{2,}/g, '/');
};

const isAdminOnlyPath = (fullPath: string): boolean => {
    // ────────────────────────────────────────────────────────────────
    // HARD EXCLUSIONS (defense-in-depth)
    //
    // Passenger and driver endpoints are role-scoped, never admin-scoped.
    // By returning false here, we guarantee that even if this middleware
    // is ever (re-)mounted on a broad prefix such as `/api`, passenger
    // wallet creation (POST /api/passengers/wallet), driver routes, and
    // ride actions can never be misclassified as admin-only requests.
    //
    // This prevents regressions of the "ADMIN_NOT_FOUND" bug where a
    // passenger tried to create a wallet and was rejected because no
    // admin row existed for their Firebase UID.
    // ────────────────────────────────────────────────────────────────
    if (fullPath === '/api/passengers' || fullPath.startsWith('/api/passengers/')) {
        return false;
    }
    if (fullPath === '/api/drivers' || fullPath.startsWith('/api/drivers/')) {
        return false;
    }
    if (fullPath === '/api/rides' || fullPath.startsWith('/api/rides/')) {
        return false;
    }

    // ────────────────────────────────────────────────────────────────
    // Public admin bootstrap endpoints — no auth required.
    // ────────────────────────────────────────────────────────────────
    if (PUBLIC_ADMIN_PATHS.has(fullPath)) return false;

    // ────────────────────────────────────────────────────────────────
    // Genuine admin-only paths.
    // ────────────────────────────────────────────────────────────────
    if (ADMIN_ONLY_EXACT_PATHS.has(fullPath)) return true;
    if (fullPath.startsWith('/api/admin/')) return true;

    return false;
};

/* -------------------------------------------------------------------------- */
/*                    Token verification primitive                            */
/* -------------------------------------------------------------------------- */
//
// Extracted so the same primitive can be reused by verifyFirebaseToken
// and any future role-specific middleware without duplicating error
// mapping. Purely internal.

interface VerifyFailure {
    status: number;
    code: string;
    message: string;
}

const verifyFirebaseIdToken = async (
    token: string,
): Promise<
    | { ok: true; decoded: DecodedFirebaseToken }
    | { ok: false; failure: VerifyFailure }
> => {
    try {
        const verified = await firebaseAuth.verifyIdToken(token, true);
        return {
            ok: true,
            decoded: { ...(verified as unknown as DecodedFirebaseToken) },
        };
    } catch (error: unknown) {
        console.error('❌ Firebase token verification failed:', error);

        const fe = error as { code?: string };

        if (fe.code === 'auth/id-token-expired') {
            return {
                ok: false,
                failure: {
                    status: 401,
                    code: 'AUTH_TOKEN_EXPIRED',
                    message: 'Firebase ID token expired.',
                },
            };
        }

        if (fe.code === 'auth/id-token-revoked') {
            return {
                ok: false,
                failure: {
                    status: 401,
                    code: 'AUTH_TOKEN_REVOKED',
                    message: 'Firebase ID token revoked.',
                },
            };
        }

        if (fe.code === 'auth/user-disabled') {
            return {
                ok: false,
                failure: {
                    status: 403,
                    code: 'AUTH_USER_DISABLED',
                    message: 'User account has been disabled.',
                },
            };
        }

        return {
            ok: false,
            failure: {
                status: 401,
                code: 'AUTH_TOKEN_INVALID',
                message: 'Firebase authentication failed.',
            },
        };
    }
};

/* -------------------------------------------------------------------------- */
/*                       Role lookups                                         */
/* -------------------------------------------------------------------------- */

const lookupAdmin = async (uid: string): Promise<AdminUser | null> => {
    const result = await pool.query<AdminUser>(
        `
        SELECT
            id,
            firebase_uid,
            email,
            full_name,
            phone_number,
            username,
            profile_photo_url,
            account_status,
            role,
            created_at
        FROM public.admins
        WHERE firebase_uid = $1
        LIMIT 1
        `,
        [uid],
    );
    return result.rows[0] ?? null;
};

const lookupPassenger = async (uid: string): Promise<PassengerUser | null> => {
    const result = await pool.query<PassengerUser>(
        `
        SELECT
            id,
            firebase_uid,
            full_name,
            phone,
            email,
            account_status,
            mobile_money_number,
            profile_photo_url
        FROM public.passengers
        WHERE firebase_uid = $1
        LIMIT 1
        `,
        [uid],
    );
    return result.rows[0] ?? null;
};

/**
 * `public.drivers` stores the Firebase UID in `uid` (not `firebase_uid`),
 * and approval status in `status` (not `account_status`). The previous
 * version of this function queried `firebase_uid` and the resulting
 * `column does not exist` error was silently swallowed, so every driver
 * request through `verifyFirebaseToken` resolved to USER_NOT_REGISTERED.
 *
 * `uid` is aliased to `firebase_uid` so the returned shape matches the
 * uniform `DriverUser` interface used across the codebase.
 */
const lookupDriver = async (uid: string): Promise<DriverUser | null> => {
    const result = await pool.query<DriverUser>(
        `
        SELECT
            id,
            uid AS firebase_uid,
            full_name,
            phone,
            email,
            status,
            is_online,
            is_available,
            registration_number
        FROM public.drivers
        WHERE uid = $1
        LIMIT 1
        `,
        [uid],
    );
    return result.rows[0] ?? null;
};

/* -------------------------------------------------------------------------- */
/*                          Token verification                                */
/* -------------------------------------------------------------------------- */
//
// Path-aware:
//   • admin-only path   → strict admin enforcement (original behaviour)
//   • any other path    → resolves admin / passenger / driver
//
// All original exports keep the same signature and semantics on admin
// paths, so `app.use('/api/admin', adminAuth)` (and the other admin
// prefix mounts in server.ts) continues to guard every admin endpoint
// without any code change elsewhere.

export const verifyFirebaseToken = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
): Promise<void> => {
    // ---- 1. Extract bearer token ------------------------------------------------
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        res.status(401).json({
            success: false,
            message: 'Missing or invalid Authorization header. Expected Bearer token.',
            code: 'AUTH_HEADER_MISSING',
        });
        return;
    }

    const token = authHeader.substring(7).trim();

    if (!token) {
        res.status(401).json({
            success: false,
            message: 'Firebase ID token is missing.',
            code: 'AUTH_TOKEN_MISSING',
        });
        return;
    }

    // ---- 2. Verify the Firebase ID token ----------------------------------------
    const verified = await verifyFirebaseIdToken(token);

    if (!verified.ok) {
        res.status(verified.failure.status).json({
            success: false,
            message: verified.failure.message,
            code: verified.failure.code,
        });
        return;
    }

    const decodedToken = verified.decoded;
    req.decodedToken = decodedToken;

    const fullPath = fullPathOf(req);
    const adminOnly = isAdminOnlyPath(fullPath);

    // ---- 3. Resolve the caller against PostgreSQL -------------------------------
    try {
        // ============================================================
        // 3a. Admin-only path: preserve the ORIGINAL strict behaviour.
        // ============================================================
        if (adminOnly) {
            const admin = await lookupAdmin(decodedToken.uid);

            if (!admin) {
                res.status(403).json({
                    success: false,
                    message: 'No admin account is associated with this Firebase user.',
                    code: 'ADMIN_NOT_FOUND',
                });
                return;
            }

            if (String(admin.account_status ?? '').toLowerCase() !== 'active') {
                res.status(403).json({
                    success: false,
                    message: 'Your admin account is not active.',
                    code: 'ADMIN_ACCOUNT_INACTIVE',
                });
                return;
            }

            if (String(admin.role ?? '').toLowerCase() !== 'admin') {
                res.status(403).json({
                    success: false,
                    message: 'Admin privileges are required.',
                    code: 'ADMIN_FORBIDDEN',
                });
                return;
            }

            req.adminUser = admin;
            req.authRole = 'admin';
            next();
            return;
        }

        // ============================================================
        // 3b. Any other path (passenger wallet, ride actions, driver
        //     wallet, etc.): resolve whichever role matches.
        //
        //     Parallel lookups keep this cheap — each is a single-row,
        //     indexed query against the Firebase UID column for that
        //     table.
        //
        //     IMPORTANT: do NOT `.catch(() => null)` these lookups.
        //     A `SELECT … LIMIT 1` with no match simply returns
        //     `rows.length === 0` — it never throws. The only thing a
        //     `.catch` swallows is a real error (bad column name,
        //     connection failure), which used to silently downgrade
        //     every caller to USER_NOT_REGISTERED. Let those surface as
        //     AUTH_DATABASE_ERROR instead.
        // ============================================================
        const [admin, passenger, driver] = await Promise.all([
            lookupAdmin(decodedToken.uid),
            lookupPassenger(decodedToken.uid),
            lookupDriver(decodedToken.uid),
        ]);

        // Attach every matching row so route handlers can read the one
        // they care about. `authRole` records the primary role, in
        // priority order: admin → passenger → driver.
        if (admin) req.adminUser = admin;
        if (passenger) req.passenger = passenger;
        if (driver) req.driver = driver;

        if (admin) {
            req.authRole = 'admin';
            next();
            return;
        }

        if (passenger) {
            req.authRole = 'passenger';
            next();
            return;
        }

        if (driver) {
            req.authRole = 'driver';
            next();
            return;
        }

        // ============================================================
        // 3c. Token is valid but the Firebase user is not registered
        //     in any of admins / passengers / drivers.
        // ============================================================
        res.status(403).json({
            success: false,
            message: 'No account is associated with this Firebase user.',
            code: 'USER_NOT_REGISTERED',
            path: fullPath,
        });
    } catch (error: unknown) {
        console.error('❌ Auth database lookup error:', error);

        const dbError = error as { message?: string };

        res.status(500).json({
            success: false,
            message: 'Unable to verify account.',
            error: dbError.message || 'Auth database lookup failed.',
            code: 'AUTH_DATABASE_ERROR',
        });
    }
};

/* -------------------------------------------------------------------------- */
/*                            Admin / RBAC                                    */
/* -------------------------------------------------------------------------- */

/**
 * Requires the caller to be an admin.
 *
 * Admin is granted if ANY of the following is true:
 *   1. Firebase custom claim `admin === true`
 *   2. Firebase custom claim `role === 'admin'`
 *   3. Firebase custom claim `roles` contains `'admin'`
 *   4. The token email is listed in the `ADMIN_EMAILS` env var
 *
 * Always mount AFTER `verifyFirebaseToken`, e.g.:
 *   router.get('/admin/users',
 *       verifyFirebaseToken,
 *       requireAdmin,
 *       listUsersHandler);
 */
export const requireAdmin = (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
): void => {
    const token = req.decodedToken;

    if (!token) {
        res.status(401).json({
            success: false,
            message: 'Authentication required before admin authorization.',
            code: 'AUTH_TOKEN_MISSING',
        });
        return;
    }

    const emailIsAdmin =
        !!token.email && ADMIN_EMAILS.includes(token.email.toLowerCase());

    // A matching active admin row in public.admins is also authoritative.
    const databaseAdmin =
        !!req.adminUser &&
        String(req.adminUser.account_status ?? '').toLowerCase() === 'active' &&
        String(req.adminUser.role ?? '').toLowerCase() === 'admin';

    if (databaseAdmin || hasAdminClaim(token) || emailIsAdmin) {
        next();
        return;
    }

    res.status(403).json({
        success: false,
        message: 'Admin privileges are required to access this resource.',
        code: 'ADMIN_FORBIDDEN',
    });
};

/**
 * Requires the caller to be an active passenger.
 *
 * Mount AFTER `verifyFirebaseToken`. Passenger routes should use this so
 * that a stray admin call to a passenger-only endpoint fails clearly
 * (or, if you want admins to also be able to call it, omit this guard
 * and read from `req.authRole` / `req.passenger`).
 */
export const requirePassenger = (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
): void => {
    if (!req.passenger) {
        res.status(403).json({
            success: false,
            message: 'A passenger account is required to access this resource.',
            code: 'PASSENGER_REQUIRED',
        });
        return;
    }

    if (String(req.passenger.account_status ?? '').toLowerCase() !== 'active') {
        res.status(403).json({
            success: false,
            message: 'Your passenger account is not active.',
            code: 'PASSENGER_ACCOUNT_INACTIVE',
        });
        return;
    }

    next();
};

/**
 * Requires the caller to be an approved driver.
 *
 * `public.drivers` has no `account_status` column — approval status lives
 * in `status`, whose valid values are ('pending', 'approved', 'rejected',
 * 'suspended', 'deactivated') as written by the `auto_approve_new_driver()`
 * trigger. The previous version of this guard read `account_status`, which
 * is `undefined` on every driver row and therefore silently disabled the
 * check.
 *
 * Note: this is a defence-in-depth guard on top of the wallet /
 * minimum-balance checks already enforced by `enforce_driver_minimum_balance()`.
 * It does NOT inspect wallet balance; that is handled at accept time.
 */
export const requireDriver = (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
): void => {
    if (!req.driver) {
        res.status(403).json({
            success: false,
            message: 'A driver account is required to access this resource.',
            code: 'DRIVER_REQUIRED',
        });
        return;
    }

    const status = String(req.driver.status ?? '').toLowerCase();

    // `status` is nullable in the schema, but the `auto_approve_new_driver`
    // trigger coerces NULL / unknown values to 'approved' on insert, so a
    // normal row will always have a value. If the column happens to be
    // NULL on a legacy row, defer to the route handler (as the old code
    // intended) rather than rejecting.
    if (status && status !== 'approved') {
        res.status(403).json({
            success: false,
            message: `Your driver account is not approved (status: ${status}).`,
            code: 'DRIVER_ACCOUNT_INACTIVE',
            status,
        });
        return;
    }

    next();
};

/**
 * Role-based access control factory.
 *
 * Example:
 *   router.get('/reports',
 *       verifyFirebaseToken,
 *       requireRole('admin', 'analyst'),
 *       reportsHandler);
 */
export const requireRole = (...roles: string[]) => {
    if (roles.length === 0) {
        throw new Error('requireRole() requires at least one role.');
    }

    // Minor cache to avoid re-lowercasing on every request.
    roles.forEach((r) => ROLES_CACHE.add(r.toLowerCase()));

    return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
        const token = req.decodedToken;

        if (!token) {
            res.status(401).json({
                success: false,
                message: 'Authentication required before role authorization.',
                code: 'AUTH_TOKEN_MISSING',
            });
            return;
        }

        if (hasAnyRole(token, roles)) {
            next();
            return;
        }

        res.status(403).json({
            success: false,
            message: `Access denied. Required role(s): ${roles.join(', ')}.`,
            code: 'ROLE_FORBIDDEN',
        });
    };
};

/**
 * Convenience: verify the Firebase token AND require admin in one middleware.
 * Useful for endpoints where you don't need the decoded token elsewhere.
 */
export const verifyFirebaseTokenAndRequireAdmin = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
): Promise<void> => {
    await verifyFirebaseToken(req, res, () => {
        requireAdmin(req, res, next);
    });
};

/**
 * Convenience: verify the Firebase token AND require passenger.
 */
export const verifyFirebaseTokenAndRequirePassenger = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
): Promise<void> => {
    await verifyFirebaseToken(req, res, () => {
        requirePassenger(req, res, next);
    });
};

/**
 * Convenience: verify the Firebase token AND require driver.
 */
export const verifyFirebaseTokenAndRequireDriver = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
): Promise<void> => {
    await verifyFirebaseToken(req, res, () => {
        requireDriver(req, res, next);
    });
};