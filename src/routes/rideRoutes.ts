
import { Router, Request, Response, NextFunction } from 'express';
import pool from '../config/database';
import { firebaseAuth, firebaseMessaging } from '../config/firebase';

const router = Router();

/* ============================================================
   TYPES
============================================================ */

interface DecodedFirebaseToken {
    uid: string;
    email?: string;
    name?: string;
}

interface AuthenticatedRequest extends Request {
    decodedToken?: DecodedFirebaseToken;
}

interface LocationPoint {
    lat: number;
    lng: number;
}

/* ============================================================
   FIREBASE AUTHENTICATION
============================================================ */

const verifyFirebaseToken = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction,
): Promise<void> => {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        res.status(401).json({
            success: false,
            message: 'Missing or invalid Authorization header.',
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

    try {
        const decodedToken = await firebaseAuth.verifyIdToken(token);

        req.decodedToken = {
            uid: decodedToken.uid,
            email: decodedToken.email,
            name: decodedToken.name,
        };

        next();
    } catch (error: unknown) {
        console.error('Firebase token verification failed:', error);

        const firebaseError = error as {
            code?: string;
            message?: string;
        };

        if (firebaseError.code === 'auth/id-token-expired') {
            res.status(401).json({
                success: false,
                message: 'Firebase ID token expired. Refresh authentication.',
                code: 'AUTH_TOKEN_EXPIRED',
            });
            return;
        }

        if (firebaseError.code === 'auth/id-token-revoked') {
            res.status(401).json({
                success: false,
                message: 'Firebase ID token revoked. Sign in again.',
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

/* ============================================================
   HELPERS
============================================================ */

function getAuthenticatedUid(
    req: AuthenticatedRequest,
): string | null {
    return req.decodedToken?.uid ?? null;
}

function isValidLocation(value: unknown): value is LocationPoint {
    if (!value || typeof value !== 'object') {
        return false;
    }

    const location = value as Record<string, unknown>;
    const lat = Number(location.lat);
    const lng = Number(location.lng);

    return (
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        lat >= -90 &&
        lat <= 90 &&
        lng >= -180 &&
        lng <= 180 &&
        !(Math.abs(lat) < 0.000001 && Math.abs(lng) < 0.000001)
    );
}

function toNumber(
    value: unknown,
    fallback: number | null = null,
): number | null {
    if (value === null || value === undefined || value === '') {
        return fallback;
    }

    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function validRideId(value: unknown): number | null {
    const id = Number(value);

    return Number.isInteger(id) && id > 0 ? id : null;
}

/* ============================================================
   GET DRIVER PROFILE
============================================================ */

async function getDriverByUid(uid: string) {
    const result = await pool.query(
        `
        SELECT
            id,
            uid,
            full_name,
            status,
            is_online,
            is_available,
            fcm_token
        FROM public.drivers
        WHERE uid = $1
        LIMIT 1
        `,
        [uid],
    );

    return result.rows[0] ?? null;
}

/* ============================================================
   SEND RIDE NOTIFICATION
============================================================ */

async function sendRideNotificationToDriver(
    driverFcmToken: string,
    rideData: Record<string, string>,
    passengerName: string,
    rideType: string,
): Promise<void> {
    try {
        await firebaseMessaging.send({
            token: driverFcmToken,
            notification: {
                title: 'New Ride Request',
                body: `${passengerName} wants a ride (${rideType})`,
            },
            data: rideData,
            android: {
                priority: 'high',
                notification: {
                    channelId: 'ride_requests',
                },
            },
            apns: {
                payload: {
                    aps: {
                        sound: 'default',
                    },
                },
            },
        });

        console.log(
            `Ride notification sent to driver token ${driverFcmToken.substring(0, 10)}...`,
        );
    } catch (error) {
        console.error('FCM ride notification failed:', error);
    }
}

/* ============================================================
   COMMON FULL RIDE SELECT
============================================================ */

const FULL_RIDE_SELECT = `
    SELECT
        r.id AS id,
        r.id AS "rideId",
        r.passenger_id AS "passengerId",
        r.driver_id AS "driverId",

        r.pickup_address AS "pickupAddress",
        r.destination_address AS "destinationAddress",

        ST_Y(r.pickup) AS "pickupLat",
        ST_X(r.pickup) AS "pickupLng",

        ST_Y(r.destination) AS "destLat",
        ST_X(r.destination) AS "destLng",

        r.distance,
        r.distance AS "distanceKm",

        r.duration,
        r.duration AS "durationMin",

        r.fare,
        r.driver_earnings AS "driverEarnings",
        r.tegaara_commission AS "tegaaraCommission",

        r.payment_method AS "paymentMethod",
        r.payment_status AS "paymentStatus",

        r.status,
        r.ride_type AS "rideType",

        r.requested_at AS "requestedAt",
        r.completed_at AS "completedAt",
        r.paid_at AS "paidAt",

        p.full_name AS "passengerName",
        p.profile_photo_url AS "passengerPhotoUrl",

        5.0 AS "passengerRating",
        0 AS "passengerRides"
`;

/* ============================================================
   1. GET NEARBY DRIVERS
============================================================ */

router.get(
    '/drivers/nearby',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const lat = Number(req.query.lat);
            const lng = Number(req.query.lng);
            let radius = Number(req.query.radius);

            if (
                !Number.isFinite(lat) ||
                !Number.isFinite(lng) ||
                lat < -90 || lat > 90 ||
                lng < -180 || lng > 180
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Valid latitude and longitude are required.',
                });
            }

            if (!Number.isFinite(radius) || radius <= 0) {
                radius = 15000;
            }

            radius = Math.min(radius, 50000);

            const result = await pool.query(
                `
                SELECT
                    d.id,
                    d.uid,
                    d.full_name,
                    d.fcm_token,
                    d.current_latitude,
                    d.current_longitude,
                    d.vehicle_type,
                    d.vehicle_model,
                    d.registration_number,
                    ST_Distance(
                        ST_SetSRID(
                            ST_MakePoint(
                                d.current_longitude::double precision,
                                d.current_latitude::double precision
                            ),
                            4326
                        )::geography,
                        ST_SetSRID(
                            ST_MakePoint($1, $2),
                            4326
                        )::geography
                    ) / 1000.0 AS distance_km
                FROM public.drivers d
                WHERE d.status = 'approved'
                  AND d.is_online = true
                  AND d.is_available = true
                  AND d.current_latitude IS NOT NULL
                  AND d.current_longitude IS NOT NULL
                  AND ST_DWithin(
                        ST_SetSRID(
                            ST_MakePoint(
                                d.current_longitude::double precision,
                                d.current_latitude::double precision
                            ),
                            4326
                        )::geography,
                        ST_SetSRID(
                            ST_MakePoint($1, $2),
                            4326
                        )::geography,
                        $3
                  )
                ORDER BY distance_km ASC
                LIMIT 20
                `,
                [lng, lat, radius],
            );

            return res.status(200).json({
                success: true,
                drivers: result.rows,
            });
        } catch (error) {
            console.error('Nearby drivers error:', error);

            return res.status(500).json({
                success: false,
                message: 'Unable to retrieve nearby drivers.',
            });
        }
    },
);

/* ============================================================
   2. GET /rides/nearby

   Returns requested rides assigned to this authenticated driver.
============================================================ */

router.get(
    '/rides/nearby',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const lat = Number(req.query.lat);
            const lng = Number(req.query.lng);

            if (
                !Number.isFinite(lat) ||
                !Number.isFinite(lng) ||
                lat < -90 || lat > 90 ||
                lng < -180 || lng > 180
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Valid lat and lng are required.',
                });
            }

            let radius = Number(req.query.radius);

            if (!Number.isFinite(radius) || radius <= 0) {
                radius = 5000;
            }

            radius = Math.min(radius, 50000);

            const driver = await getDriverByUid(uid);

            if (!driver) {
                return res.status(404).json({
                    success: false,
                    message: 'Driver profile not found.',
                });
            }

            if (driver.status !== 'approved') {
                return res.status(403).json({
                    success: false,
                    message: 'Driver account is not approved.',
                });
            }

            if (!driver.is_online || !driver.is_available) {
                return res.status(200).json([]);
            }

            const result = await pool.query(
                `
                SELECT
                    r.id,
                    r.passenger_id,
                    r.driver_id,
                    r.pickup_address,
                    r.destination_address,

                    ST_Y(r.pickup) AS pickup_lat,
                    ST_X(r.pickup) AS pickup_lng,

                    ST_Y(r.destination) AS dest_lat,
                    ST_X(r.destination) AS dest_lng,

                    r.distance,
                    r.duration,
                    r.fare,
                    r.payment_method,
                    r.payment_status,
                    r.status,
                    r.ride_type,
                    r.requested_at,

                    p.full_name AS passenger_name,
                    p.profile_photo_url AS passenger_photo_url,

                    5.0 AS passenger_rating,

                    ST_Distance(
                        r.pickup::geography,
                        ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography
                    ) / 1000.0 AS distance_to_pickup

                FROM public.rides r
                INNER JOIN public.passengers p
                    ON p.id = r.passenger_id

                WHERE r.status = 'requested'
                  AND r.driver_id = $4
                  AND ST_DWithin(
                        r.pickup::geography,
                        ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography,
                        $3
                  )

                ORDER BY distance_to_pickup ASC, r.requested_at ASC
                LIMIT 20
                `,
                [lat, lng, radius, String(driver.id)],
            );

            return res.status(200).json(result.rows);
        } catch (error) {
            console.error('Nearby rides error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error while finding nearby rides.',
            });
        }
    },
);

/* ============================================================
   RESERVED WALLET RIDE CREATION

   Both public booking endpoints use this one implementation. A full fare
   reservation is created in the same DB transaction as the ride row.
============================================================ */

function calculateServerFare(distanceKm: number, rideType: string): number {
    const premium = rideType.toLowerCase() === 'premium';
    const base = premium ? 8.0 : 5.0;
    const perKm = premium ? 2.5 : 1.5;
    const subtotal = base + distanceKm * perKm;
    return Math.round((subtotal * 1.10 + Number.EPSILON) * 100) / 100;
}

function haversineKm(a: LocationPoint, b: LocationPoint): number {
    const rad = (v: number) => (v * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const x = Math.sin(dLat / 2) ** 2 +
        Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 6371.0088 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

async function createReservedRide(
    req: AuthenticatedRequest,
    res: Response,
    compatibility = false,
) {
    const body = req.body ?? {};
    const uid = getAuthenticatedUid(req);
    if (!uid) return res.status(401).json({ success: false, message: 'Unauthenticated.' });

    const driverId = Number(body.driver_id);
    if (!compatibility && (!Number.isInteger(Number(body.passenger_id)) || Number(body.passenger_id) <= 0)) {
        return res.status(400).json({ success: false, message: 'A valid passenger_id is required.' });
    }
    if (!Number.isInteger(driverId) || driverId <= 0) {
        return res.status(400).json({ success: false, code: 'DRIVER_NOT_SELECTED', message: 'Please select a valid driver.' });
    }
    if (!isValidLocation(body.pickup) || !isValidLocation(body.destination)) {
        return res.status(400).json({ success: false, message: 'Valid pickup and destination are required.' });
    }

    const pickup: LocationPoint = { lat: Number(body.pickup.lat), lng: Number(body.pickup.lng) };
    const destination: LocationPoint = { lat: Number(body.destination.lat), lng: Number(body.destination.lng) };
    const rideType = String(body.ride_type ?? 'standard').trim().toLowerCase() === 'premium' ? 'premium' : 'standard';
    const distanceKm = haversineKm(pickup, destination);
    if (!Number.isFinite(distanceKm) || distanceKm <= 0 || distanceKm > 250) {
        return res.status(400).json({ success: false, code: 'INVALID_DISTANCE', message: 'The pickup and destination distance is invalid.' });
    }

    // Price is recalculated on the server from the same straight-line distance
    // and pricing constants used by the current Flutter screen. Never trust
    // fare/estimated_fare supplied by the client.
    const fare = calculateServerFare(distanceKm, rideType);
    const paymentMethod = String(body.payment_method ?? body.paymentMethod ?? 'wallet')
        .trim()
        .toLowerCase();
    if (!['wallet', 'cash'].includes(paymentMethod)) {
        return res.status(400).json({
            success: false,
            code: 'INVALID_PAYMENT_METHOD',
            message: 'Payment method must be wallet or cash.',
        });
    }
    const suppliedFare = toNumber(compatibility ? body.estimated_fare : body.fare, null);
    if (suppliedFare !== null && Math.abs(suppliedFare - fare) > 0.10) {
        return res.status(409).json({
            success: false,
            code: 'FARE_RECALCULATED',
            message: 'The fare has changed. Review the updated fare and try again.',
            fare,
            distanceKm: Number(distanceKm.toFixed(2)),
        });
    }

    const client = await pool.connect();
    let ride: any = null;
    let passenger: any = null;
    let driver: any = null;
    try {
        await client.query('BEGIN');

        const passengerQuery = compatibility
            ? await client.query(
                `SELECT id, full_name FROM public.passengers WHERE firebase_uid = $1 LIMIT 1 FOR UPDATE`,
                [uid],
            )
            : await client.query(
                `SELECT id, full_name FROM public.passengers WHERE id = $1 AND firebase_uid = $2 LIMIT 1 FOR UPDATE`,
                [Number(body.passenger_id), uid],
            );
        if (!passengerQuery.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: 'Passenger profile not found.' });
        }
        passenger = passengerQuery.rows[0];

        const active = await client.query(
            `SELECT id, status, fare FROM public.rides
             WHERE passenger_id = $1
               AND (status IN ('requested','accepted','arrived','started')
                    OR (status = 'completed' AND payment_status IS DISTINCT FROM 'paid'))
             ORDER BY requested_at DESC LIMIT 1`,
            [passenger.id],
        );
        if (active.rows.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false, code: 'ACTIVE_RIDE_EXISTS',
                message: active.rows[0].status === 'completed'
                    ? 'Please pay for your completed ride before booking another ride.'
                    : 'You already have an active ride.',
                rideId: active.rows[0].id, rideStatus: active.rows[0].status,
                fare: Number(active.rows[0].fare),
            });
        }

        const driverQuery = await client.query(
            `SELECT id, uid, full_name, fcm_token FROM public.drivers
             WHERE id = $1 AND status = 'approved' AND is_online = TRUE AND is_available = TRUE
             LIMIT 1 FOR UPDATE`,
            [driverId],
        );
        if (!driverQuery.rows.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({ success: false, message: 'Driver is no longer available.' });
        }
        driver = driverQuery.rows[0];

        if (paymentMethod === 'wallet') {
            const walletQuery = await client.query(
                `SELECT id, balance, pending_balance FROM public.wallets
                 WHERE passenger_id = $1 LIMIT 1 FOR UPDATE`,
                [passenger.id],
            );
            if (!walletQuery.rows.length) {
                await client.query('ROLLBACK');
                return res.status(402).json({ success: false, code: 'WALLET_NOT_FOUND', message: 'Create and top up your Tegaara wallet before booking.' });
            }
            const wallet = walletQuery.rows[0];
            const balance = Number(wallet.balance) || 0;
            const reserved = Number(wallet.pending_balance) || 0;
            const available = Math.max(0, balance - reserved);
            if (available + 0.001 < fare) {
                await client.query('ROLLBACK');
                return res.status(402).json({
                    success: false, code: 'INSUFFICIENT_WALLET_BALANCE',
                    message: 'Insufficient wallet balance. Top up the shortfall before booking.',
                    balance, reservedBalance: reserved, availableBalance: available,
                    required: fare, shortfall: Math.round((fare - available) * 100) / 100,
                });
            }

            await client.query(
                `UPDATE public.wallets
                 SET pending_balance = COALESCE(pending_balance, 0) + $1::numeric,
                     updated_at = NOW()
                 WHERE id = $2`,
                [fare, wallet.id],
            );
        }

        const requestedDuration = toNumber(body.duration, null);
        const duration = requestedDuration !== null && requestedDuration > 0
            ? Math.min(Math.round(requestedDuration), 600)
            : Math.max(1, Math.round((distanceKm / 25) * 60));

        const inserted = await client.query(
            `INSERT INTO public.rides (
                passenger_id, driver_id, pickup, destination, distance, duration,
                fare, payment_method, payment_status, status, ride_type,
                pickup_address, destination_address, driver_earnings,
                tegaara_commission, requested_at
             ) VALUES (
                $1, $2, ST_SetSRID(ST_MakePoint($3,$4),4326),
                ST_SetSRID(ST_MakePoint($5,$6),4326), $7, $8,
                $9, $10, 'pending', 'requested', $11, $12, $13,
                NULL, NULL, NOW()
             ) RETURNING *`,
            [passenger.id, String(driverId), pickup.lng, pickup.lat,
            destination.lng, destination.lat, Number(distanceKm.toFixed(3)),
                duration, fare, paymentMethod, rideType, body.pickup_address ?? null,
            body.destination_address ?? null],
        );
        ride = inserted.rows[0];
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }

    if (driver?.fcm_token && ride) {
        await sendRideNotificationToDriver(
            driver.fcm_token,
            {
                rideId: String(ride.id), passengerId: String(passenger.id),
                passengerName: passenger.full_name || 'Passenger',
                pickupAddress: body.pickup_address || 'Pickup location',
                pickupLat: String(pickup.lat), pickupLng: String(pickup.lng),
                destinationAddress: body.destination_address || 'Destination',
                destLat: String(destination.lat), destLng: String(destination.lng),
                rideType, distanceKm: String(Number(distanceKm.toFixed(2))),
                durationMin: String(ride.duration), fare: String(fare),
                driverEarnings: Math.max(0, fare - 2).toFixed(2),
            }, passenger.full_name || 'Passenger', rideType,
        );
    }

    return res.status(201).json({
        success: true, rideId: ride.id, fare,
        ride: {
            ...ride,
            pickup: { lat: pickup.lat, lng: pickup.lng },
            destination: { lat: destination.lat, lng: destination.lng },
        },
        message: paymentMethod === 'wallet'
            ? 'Ride booked successfully. The fare has been reserved and the selected driver has been notified.'
            : 'Cash ride booked successfully. The selected driver has been notified.',
    });
}

router.post('/rides', verifyFirebaseToken, async (req: AuthenticatedRequest, res: Response) => {
    try {
        return await createReservedRide(req, res, false);
    } catch (error: any) {
        console.error('RIDE CREATION ERROR:', error);
        return res.status(500).json({ success: false, message: 'Server error while creating ride.' });
    }
});

router.post('/rides/request', verifyFirebaseToken, async (req: AuthenticatedRequest, res: Response) => {
    try {
        return await createReservedRide(req, res, true);
    } catch (error: any) {
        console.error('/rides/request error:', error);
        return res.status(500).json({ success: false, message: 'Server error while requesting ride.' });
    }
});

/* ============================================================
   5. DRIVER PENDING RIDES
   GET /rides/pending

   GPS IS OPTIONAL.

   The passenger selected this driver when booking. Therefore,
   the assigned driver must be able to retrieve the request even
   when GPS permission is unavailable or the driver is outside
   the normal search radius.
============================================================ */

router.get(
    '/rides/pending',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                    code: 'UNAUTHENTICATED',
                });
            }

            const requestedDriverId =
                typeof req.query.driverId === 'string'
                    ? req.query.driverId.trim()
                    : '';

            if (requestedDriverId && requestedDriverId !== uid) {
                return res.status(403).json({
                    success: false,
                    message: 'Driver ID does not match authenticated user.',
                    code: 'DRIVER_ID_MISMATCH',
                });
            }

            const driver = await getDriverByUid(uid);

            if (!driver) {
                return res.status(404).json({
                    success: false,
                    message: 'Driver profile not found.',
                    code: 'DRIVER_NOT_FOUND',
                });
            }

            if (driver.status !== 'approved') {
                return res.status(403).json({
                    success: false,
                    message: 'Driver account is not approved.',
                    code: 'DRIVER_NOT_APPROVED',
                });
            }

            if (!driver.is_online || !driver.is_available) {
                return res.status(200).json({
                    success: true,
                    rides: [],
                });
            }

            const latValue = req.query.lat;
            const lngValue = req.query.lng;

            const lat = latValue === undefined ? null : Number(latValue);
            const lng = lngValue === undefined ? null : Number(lngValue);

            const hasCoordinates =
                lat !== null &&
                lng !== null &&
                Number.isFinite(lat) &&
                Number.isFinite(lng) &&
                lat >= -90 &&
                lat <= 90 &&
                lng >= -180 &&
                lng <= 180;

            const result = await pool.query(
                `
                SELECT
                    r.id,
                    r.id AS ride_id,
                    r.passenger_id,
                    r.driver_id,

                    r.pickup_address,
                    r.destination_address,

                    ST_Y(r.pickup) AS pickup_lat,
                    ST_X(r.pickup) AS pickup_lng,

                    ST_Y(r.destination) AS dest_lat,
                    ST_X(r.destination) AS dest_lng,

                    r.distance,
                    r.duration,
                    r.fare,

                    r.driver_earnings,
                    r.tegaara_commission,

                    r.payment_method,
                    r.payment_status,
                    r.status,
                    r.ride_type,
                    r.requested_at,

                    p.full_name AS passenger_name,
                    p.profile_photo_url AS passenger_photo_url,

                    5.0 AS passenger_rating,
                    0 AS passenger_rides,

                    CASE
                        WHEN $2::double precision IS NOT NULL
                         AND $3::double precision IS NOT NULL
                        THEN ST_Distance(
                            r.pickup::geography,
                            ST_SetSRID(
                                ST_MakePoint(
                                    $3::double precision,
                                    $2::double precision
                                ),
                                4326
                            )::geography
                        ) / 1000.0
                        ELSE NULL
                    END AS distance_to_pickup

                FROM public.rides r

                INNER JOIN public.passengers p
                    ON p.id = r.passenger_id

                WHERE r.status = 'requested'
                  AND r.driver_id = $1

                ORDER BY
                    CASE
                        WHEN $2::double precision IS NOT NULL
                         AND $3::double precision IS NOT NULL
                        THEN ST_Distance(
                            r.pickup::geography,
                            ST_SetSRID(
                                ST_MakePoint(
                                    $3::double precision,
                                    $2::double precision
                                ),
                                4326
                            )::geography
                        )
                        ELSE NULL
                    END ASC NULLS LAST,
                    r.requested_at ASC

                LIMIT 50
                `,
                [
                    String(driver.id),
                    hasCoordinates ? lat : null,
                    hasCoordinates ? lng : null,
                ],
            );

            return res.status(200).json({
                success: true,
                rides: result.rows,
            });
        } catch (error) {
            console.error('Pending rides error:', error);

            return res.status(500).json({
                success: false,
                message: 'Unable to retrieve pending rides.',
                code: 'PENDING_RIDES_FETCH_FAILED',
            });
        }
    },
);

/* ============================================================
   6. DRIVER RIDE HISTORY
   GET /rides/history?limit=50&offset=0

   IMPORTANT: Registered before /rides/:rideId.
============================================================ */

router.get(
    '/rides/history',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const driver = await getDriverByUid(uid);

            if (!driver) {
                return res.status(404).json({
                    success: false,
                    message: 'Driver profile not found.',
                });
            }

            const rawLimit = Number(req.query.limit ?? 50);
            const rawOffset = Number(req.query.offset ?? 0);

            const limit =
                Number.isInteger(rawLimit) && rawLimit > 0
                    ? Math.min(rawLimit, 100)
                    : 50;

            const offset =
                Number.isInteger(rawOffset) && rawOffset >= 0
                    ? rawOffset
                    : 0;

            const result = await pool.query(
                `
                ${FULL_RIDE_SELECT}

                FROM public.rides r

                LEFT JOIN public.passengers p
                    ON p.id = r.passenger_id

                WHERE r.driver_id = $1

                ORDER BY r.requested_at DESC

                LIMIT $2 OFFSET $3
                `,
                [String(driver.id), limit, offset],
            );

            return res.status(200).json({
                success: true,
                rides: result.rows,
                pagination: {
                    limit,
                    offset,
                    count: result.rows.length,
                },
            });
        } catch (error) {
            console.error('Driver ride history error:', error);

            return res.status(500).json({
                success: false,
                message: 'Unable to retrieve driver ride history.',
            });
        }
    },
);

/* ============================================================
   7. DRIVER CURRENT ACTIVE RIDE
   GET /rides/current

   IMPORTANT: Registered before /rides/:rideId.
============================================================ */

router.get(
    '/rides/current',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const driver = await getDriverByUid(uid);

            if (!driver) {
                return res.status(404).json({
                    success: false,
                    message: 'Driver profile not found.',
                });
            }

            const result = await pool.query(
                `
                ${FULL_RIDE_SELECT}

                FROM public.rides r

                LEFT JOIN public.passengers p
                    ON p.id = r.passenger_id

                WHERE r.driver_id = $1
                  AND r.status IN (
                      'accepted',
                      'arrived',
                      'started'
                  )

                ORDER BY r.requested_at DESC

                LIMIT 1
                `,
                [String(driver.id)],
            );

            if (result.rows.length === 0) {
                return res.status(200).json({
                    success: true,
                    ride: null,
                });
            }

            return res.status(200).json({
                success: true,
                ride: result.rows[0],
            });
        } catch (error) {
            console.error('Current active ride error:', error);

            return res.status(500).json({
                success: false,
                message: 'Unable to retrieve current active ride.',
            });
        }
    },
);

/* ============================================================
   8. DRIVER CURRENT REQUEST COMPATIBILITY ROUTE
   GET /drivers/:uid/current-request
============================================================ */

router.get(
    '/drivers/:uid/current-request',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            if (req.params.uid !== uid) {
                return res.status(403).json({
                    success: false,
                    message: 'UID mismatch.',
                });
            }

            const driver = await getDriverByUid(uid);

            if (!driver) {
                return res.status(404).json({
                    success: false,
                    message: 'Driver not found.',
                });
            }

            const result = await pool.query(
                `
                ${FULL_RIDE_SELECT}

                FROM public.rides r

                LEFT JOIN public.passengers p
                    ON p.id = r.passenger_id

                WHERE r.driver_id = $1
                  AND LOWER(TRIM(COALESCE(r.status, ''))) IN (
                      'accepted',
                      'arrived',
                      'started'
                  )

                ORDER BY r.requested_at DESC
                LIMIT 1
                `,
                [String(driver.id)],
            );

            return res.status(200).json({
                success: true,
                ride: result.rows[0] ?? null,
            });
        } catch (error) {
            console.error('Driver current request error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error while fetching current ride.',
            });
        }
    },
);

/* ============================================================
   9. ACCEPT SELECTED DRIVER RIDE
   POST /rides/:rideId/accept

   The driver can only accept a ride assigned to their ID.
============================================================ */

router.post(
    '/rides/:rideId/accept',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const rideId = validRideId(req.params.rideId);

            if (!rideId) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid ride ID.',
                });
            }

            const uid = getAuthenticatedUid(req);

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const driver = await getDriverByUid(uid);

            if (!driver || driver.status !== 'approved') {
                return res.status(403).json({
                    success: false,
                    message: 'Driver profile not found or not approved.',
                });
            }

            if (!driver.is_online || !driver.is_available) {
                return res.status(409).json({
                    success: false,
                    message: 'You are not currently available to accept rides.',
                });
            }

            const updateResult = await pool.query(
                `
                UPDATE public.rides
                SET status = 'accepted',
                    driver_earnings = NULL,
                    tegaara_commission = NULL
                WHERE id = $1
                  AND status = 'requested'
                  AND driver_id = $2
                RETURNING id
                `,
                [rideId, String(driver.id)],
            );

            if (updateResult.rows.length === 0) {
                return res.status(409).json({
                    success: false,
                    message: 'Ride has already been accepted or is no longer available.',
                });
            }

            await pool.query(
                `
                UPDATE public.drivers
                SET is_available = false
                WHERE id = $1
                `,
                [driver.id],
            );

            const fullRideResult = await pool.query(
                `
                ${FULL_RIDE_SELECT}

                FROM public.rides r

                LEFT JOIN public.passengers p
                    ON p.id = r.passenger_id

                WHERE r.id = $1
                LIMIT 1
                `,
                [rideId],
            );

            const ride = fullRideResult.rows[0];

            if (!ride) {
                throw new Error(`Accepted ride ${rideId} could not be reloaded.`);
            }

            console.log(`Driver ${driver.id} accepted ride ${rideId}.`);

            return res.status(200).json({
                success: true,
                ride,
                message: 'Ride accepted successfully.',
            });
        } catch (error) {
            console.error('Accept ride error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error while accepting ride.',
            });
        }
    },
);

/* ============================================================
   10. COMPATIBILITY ACCEPT ENDPOINT
   POST /driver/accept-ride
============================================================ */

router.post(
    '/driver/accept-ride',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const rideId = validRideId(req.body.rideId);

            if (!rideId) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid rideId.',
                });
            }

            const uid = getAuthenticatedUid(req);

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const driver = await getDriverByUid(uid);

            if (!driver || driver.status !== 'approved') {
                return res.status(403).json({
                    success: false,
                    message: 'Driver profile not found or not approved.',
                });
            }

            if (
                req.body.driverId !== undefined &&
                Number(req.body.driverId) !== Number(driver.id)
            ) {
                return res.status(403).json({
                    success: false,
                    message: 'Driver does not belong to authenticated user.',
                });
            }

            const result = await pool.query(
                `
                UPDATE public.rides
                SET status = 'accepted',
                    driver_earnings = NULL,
                    tegaara_commission = NULL
                WHERE id = $1
                  AND status = 'requested'
                  AND driver_id = $2
                RETURNING id
                `,
                [rideId, String(driver.id)],
            );

            if (result.rows.length === 0) {
                return res.status(409).json({
                    success: false,
                    message: 'Ride already accepted or no longer available.',
                });
            }

            await pool.query(
                `
                UPDATE public.drivers
                SET is_available = false
                WHERE id = $1
                `,
                [driver.id],
            );

            const fullRide = await pool.query(
                `
                ${FULL_RIDE_SELECT}
                FROM public.rides r
                LEFT JOIN public.passengers p ON p.id = r.passenger_id
                WHERE r.id = $1
                LIMIT 1
                `,
                [rideId],
            );

            return res.status(200).json({
                success: true,
                ride: fullRide.rows[0],
                message: 'Ride accepted successfully.',
            });
        } catch (error) {
            console.error('Driver accept error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error while accepting ride.',
            });
        }
    },
);

/* ============================================================
   11. DRIVER DECLINES RIDE
   POST /driver/decline-ride
============================================================ */

router.post(
    '/driver/decline-ride',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const rideId = validRideId(req.body.rideId);

            if (!rideId) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid ride ID.',
                });
            }

            const uid = getAuthenticatedUid(req);

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const driver = await getDriverByUid(uid);

            if (!driver) {
                return res.status(404).json({
                    success: false,
                    message: 'Driver profile not found.',
                });
            }

            // Declining removes this driver's assignment from the request.
            // The ride remains requested and can be reassigned by the passenger.
            const result = await pool.query(
                `
                UPDATE public.rides
                SET driver_id = NULL
                WHERE id = $1
                  AND driver_id = $2
                  AND status = 'requested'
                RETURNING id
                `,
                [rideId, String(driver.id)],
            );

            if (result.rows.length === 0) {
                return res.status(409).json({
                    success: false,
                    message: 'Ride could not be declined. It may no longer be pending.',
                });
            }

            return res.status(200).json({
                success: true,
                message: 'Ride declined successfully.',
            });
        } catch (error) {
            console.error('Driver decline error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error while declining ride.',
            });
        }
    },
);

/* ============================================================
   12. UPDATE DRIVER FCM TOKEN
   POST /driver/update-fcm-token
============================================================ */

router.post(
    '/driver/update-fcm-token',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const fcmToken = req.body.fcmToken;

            if (typeof fcmToken !== 'string' || !fcmToken.trim()) {
                return res.status(400).json({
                    success: false,
                    message: 'Valid fcmToken is required.',
                });
            }

            const uid = getAuthenticatedUid(req);

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const result = await pool.query(
                `
                UPDATE public.drivers
                SET fcm_token = $1
                WHERE uid = $2
                RETURNING id
                `,
                [fcmToken.trim(), uid],
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Driver profile not found.',
                });
            }

            return res.status(200).json({
                success: true,
                message: 'FCM token updated successfully.',
            });
        } catch (error) {
            console.error('FCM token update error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error updating FCM token.',
            });
        }
    },
);

/* ============================================================
   13. GET FULL RIDE DETAILS
   GET /rides/:rideId

   This dynamic route is deliberately below all static routes.
============================================================ */

router.get(
    '/rides/:rideId',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const rideId = validRideId(req.params.rideId);
            const uid = getAuthenticatedUid(req);

            if (!rideId) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid ride ID.',
                });
            }

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const result = await pool.query(
                `
                SELECT
                    r.id AS id,
                    r.id AS "rideId",
                    r.passenger_id AS "passengerId",
                    r.driver_id AS "driverId",

                    r.pickup_address AS "pickupAddress",
                    r.destination_address AS "destinationAddress",

                    ST_Y(r.pickup) AS "pickupLat",
                    ST_X(r.pickup) AS "pickupLng",

                    ST_Y(r.destination) AS "destLat",
                    ST_X(r.destination) AS "destLng",

                    r.distance,
                    r.distance AS "distanceKm",
                    r.duration,
                    r.duration AS "durationMin",

                    r.fare,
                    r.driver_earnings AS "driverEarnings",
                    r.tegaara_commission AS "tegaaraCommission",

                    r.payment_method AS "paymentMethod",
                    r.payment_status AS "paymentStatus",

                    r.status,
                    r.ride_type AS "rideType",

                    r.requested_at AS "requestedAt",
                    r.completed_at AS "completedAt",
                    r.paid_at AS "paidAt",

                    p.full_name AS "passengerName",
                    d.full_name AS "driverName"

                FROM public.rides r

                LEFT JOIN public.passengers p
                    ON p.id = r.passenger_id

                LEFT JOIN public.drivers d
                    ON r.driver_id = d.id::text

                WHERE r.id = $1
                  AND (
                      p.firebase_uid = $2
                      OR d.uid = $2
                  )

                LIMIT 1
                `,
                [rideId, uid],
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Ride not found or access denied.',
                });
            }

            return res.status(200).json({
                success: true,
                ride: result.rows[0],
            });
        } catch (error) {
            console.error('Full ride details error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error while fetching ride details.',
            });
        }
    },
);

/* ============================================================
   14. GET RIDE STATUS
   GET /rides/:rideId/status
============================================================ */

router.get(
    '/rides/:rideId/status',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const rideId = validRideId(req.params.rideId);
            const uid = getAuthenticatedUid(req);

            if (!rideId) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid ride ID.',
                });
            }

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const result = await pool.query(
                `
                SELECT
                    r.id,
                    r.passenger_id,
                    r.driver_id,
                    r.fare,
                    r.payment_method,
                    r.payment_status,
                    r.status,
                    r.ride_type,
                    r.requested_at,
                    r.completed_at
                FROM public.rides r
                LEFT JOIN public.passengers p ON p.id = r.passenger_id
                LEFT JOIN public.drivers d ON r.driver_id = d.id::text
                WHERE r.id = $1
                  AND (p.firebase_uid = $2 OR d.uid = $2)
                LIMIT 1
                `,
                [rideId, uid],
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Ride not found or access denied.',
                });
            }

            return res.status(200).json({
                success: true,
                ride: result.rows[0],
            });
        } catch (error) {
            console.error('Ride status error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error while fetching ride status.',
            });
        }
    },
);

/* ============================================================
   15. MARK DRIVER AS ARRIVED
   POST /rides/:rideId/arrive
============================================================ */

router.post(
    '/rides/:rideId/arrive',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const rideId = validRideId(req.params.rideId);
            const uid = getAuthenticatedUid(req);

            if (!rideId) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid ride ID.',
                });
            }

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const result = await pool.query(
                `
                UPDATE public.rides r
                SET status = 'arrived'
                FROM public.drivers d
                WHERE r.id = $1
                  AND r.driver_id = d.id::text
                  AND d.uid = $2
                  AND r.status = 'accepted'
                RETURNING r.id, r.status
                `,
                [rideId, uid],
            );

            if (result.rows.length === 0) {
                return res.status(409).json({
                    success: false,
                    message: 'Ride not found, not assigned to this driver, or cannot be marked as arrived.',
                });
            }

            return res.status(200).json({
                success: true,
                ride: result.rows[0],
                message: 'Driver arrived at pickup successfully.',
            });
        } catch (error) {
            console.error('Arrive at pickup error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error while updating arrival status.',
            });
        }
    },
);

/* ============================================================
   16. START RIDE
   POST /rides/:rideId/start
============================================================ */

router.post(
    '/rides/:rideId/start',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const rideId = validRideId(req.params.rideId);
            const uid = getAuthenticatedUid(req);

            if (!rideId) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid ride ID.',
                });
            }

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const result = await pool.query(
                `
                UPDATE public.rides r
                SET status = 'started'
                FROM public.drivers d
                WHERE r.id = $1
                  AND r.driver_id = d.id::text
                  AND d.uid = $2
                  AND r.status = 'arrived'
                RETURNING r.id, r.status
                `,
                [rideId, uid],
            );

            if (result.rows.length === 0) {
                return res.status(409).json({
                    success: false,
                    message: 'Ride not found or cannot be started.',
                });
            }

            return res.status(200).json({
                success: true,
                ride: result.rows[0],
                message: 'Ride started successfully.',
            });
        } catch (error) {
            console.error('Start ride error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error while starting ride.',
            });
        }
    },
);

/* ============================================================
   17. COMPLETE RIDE
   POST /rides/:rideId/complete

   Ride completion does not settle payment. Wallet reservations remain
   held until payment or cancellation. Cash rides await driver confirmation.
============================================================ */

router.post(
    '/rides/:rideId/complete',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        const client = await pool.connect();

        try {
            const rideId = validRideId(req.params.rideId);
            const uid = getAuthenticatedUid(req);

            if (!rideId) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid ride ID.',
                });
            }

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            await client.query('BEGIN');

            const result = await client.query(
                `
                UPDATE public.rides r
                SET
                    status = 'completed',
                    completed_at = NOW(),
                    driver_earnings = NULL,
                    tegaara_commission = NULL
                FROM public.drivers d
                WHERE r.id = $1
                  AND r.driver_id = d.id::text
                  AND d.uid = $2
                  AND r.status = 'started'
                RETURNING r.id
                `,
                [rideId, uid],
            );

            if (result.rows.length === 0) {
                await client.query('ROLLBACK');

                return res.status(409).json({
                    success: false,
                    message: 'Ride not found or cannot be completed.',
                });
            }

            await client.query(
                `
                UPDATE public.drivers
                SET is_available = true
                WHERE uid = $1
                `,
                [uid],
            );

            const fullRideResult = await client.query(
                `
                ${FULL_RIDE_SELECT}
                FROM public.rides r
                LEFT JOIN public.passengers p ON p.id = r.passenger_id
                WHERE r.id = $1
                LIMIT 1
                `,
                [rideId],
            );

            await client.query('COMMIT');

            return res.status(200).json({
                success: true,
                ride: fullRideResult.rows[0],
                message: 'Ride completed successfully.',
            });
        } catch (error) {
            await client.query('ROLLBACK');

            console.error('Complete ride error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error while completing ride.',
            });
        } finally {
            client.release();
        }
    },
);

/* ============================================================
   18. CONFIRM CASH PAYMENT

   POST /rides/:rideId/confirm-cash
   Compatibility alias: POST /rides/:rideId/payment/cash/confirm

   The driver confirms that the passenger physically paid cash.
   Digital wallet balance is NOT credited. The driver keeps the cash,
   while the GH₵2 flat commission is recorded as owed to Tegaara.
============================================================ */

const confirmCashPaymentHandler = async (
    req: AuthenticatedRequest,
    res: Response,
) => {
    const client = await pool.connect();

    try {
        const rideId = validRideId(req.params.rideId);
        const uid = getAuthenticatedUid(req);

        if (!rideId) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_RIDE_ID',
                message: 'Invalid ride ID.',
            });
        }

        if (!uid) {
            return res.status(401).json({
                success: false,
                code: 'UNAUTHENTICATED',
                message: 'Unauthenticated.',
            });
        }

        await client.query('BEGIN');

        // Lock the ride row so two simultaneous confirmations cannot
        // credit the driver ledger or increase commission owed twice.
        const rideResult = await client.query(
            `
            SELECT
                r.id,
                r.driver_id,
                r.passenger_id,
                r.fare,
                r.status,
                r.payment_method,
                r.payment_status,
                d.id AS numeric_driver_id,
                d.uid AS driver_uid
            FROM public.rides r
            INNER JOIN public.drivers d
                ON r.driver_id = d.id::text
            WHERE r.id = $1
              AND d.uid = $2
            LIMIT 1
            FOR UPDATE OF r
            `,
            [rideId, uid],
        );

        if (!rideResult.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({
                success: false,
                code: 'RIDE_NOT_FOUND',
                message: 'Ride not found or it is not assigned to this driver.',
            });
        }

        const ride = rideResult.rows[0];

        if (ride.status !== 'completed') {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                code: 'RIDE_NOT_COMPLETED',
                message: 'The ride must be completed before cash can be confirmed.',
            });
        }

        if (ride.payment_status === 'paid') {
            await client.query('COMMIT');
            return res.status(200).json({
                success: true,
                alreadyPaid: true,
                rideId,
                paymentStatus: 'paid',
                message: 'This ride has already been settled.',
            });
        }

        if (String(ride.payment_method).toLowerCase() !== 'cash') {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                code: 'NOT_CASH_RIDE',
                message: 'This ride was not booked with cash payment.',
            });
        }

        const fare = Number(ride.fare);
        const commission = 2.00;
        if (!Number.isFinite(fare) || fare <= commission) {
            await client.query('ROLLBACK');
            return res.status(409).json({
                success: false,
                code: 'INVALID_RIDE_FARE',
                message: 'The ride fare is invalid for cash settlement.',
            });
        }

        const driverId = Number(ride.numeric_driver_id);
        const driverEarnings = Math.round((fare - commission + Number.EPSILON) * 100) / 100;

        // Ensure the driver wallet exists. Cash earnings are tracked in
        // total_earnings and commission debt, not in withdrawable balance.
        await client.query(
            `
            INSERT INTO public.driver_wallets (
                driver_id,
                balance,
                pending_balance,
                total_earnings,
                total_withdrawn,
                total_commission_paid,
                amount_owed,
                minimum_balance,
                last_transaction_at,
                created_at,
                updated_at
            )
            VALUES ($1, 0, 0, 0, 0, 0, 0, 100.00, NULL, NOW(), NOW())
            ON CONFLICT (driver_id) DO NOTHING
            `,
            [driverId],
        );

        const walletResult = await client.query(
            `
            SELECT
                id,
                balance,
                total_earnings,
                amount_owed
            FROM public.driver_wallets
            WHERE driver_id = $1
            LIMIT 1
            FOR UPDATE
            `,
            [driverId],
        );

        if (!walletResult.rows.length) {
            throw new Error(`Driver wallet could not be created for driver ${driverId}.`);
        }

        const driverWallet = walletResult.rows[0];
        const digitalBalance = Number(driverWallet.balance) || 0;

        // Insert both ledger records before changing totals. The unique
        // (ride_id, type) index plus the ride row lock makes this idempotent.
        const earningTransaction = await client.query(
            `
            INSERT INTO public.driver_transactions (
                driver_id,
                wallet_id,
                ride_id,
                amount,
                type,
                status,
                payment_method,
                provider,
                provider_reference,
                transaction_reference,
                balance_before,
                balance_after,
                description,
                metadata,
                created_at,
                updated_at
            )
            VALUES (
                $1, $2, $3, $4,
                'ride_earning', 'completed',
                'cash', NULL, NULL, $5,
                $6, $6,
                $7,
                $8::jsonb,
                NOW(), NOW()
            )
            ON CONFLICT (ride_id, type) DO NOTHING
            RETURNING id
            `,
            [
                driverId,
                driverWallet.id,
                rideId,
                driverEarnings,
                `TEG-CASH-RIDE-${rideId}-EARNING`,
                digitalBalance,
                `Cash ride earning for ride #${rideId}. Driver received cash directly; no digital balance was credited.`,
                JSON.stringify({
                    payment_method: 'cash',
                    settlement: 'driver_confirmed_cash',
                    fare,
                    driver_earnings: driverEarnings,
                    tegaara_commission: commission,
                }),
            ],
        );

        if (earningTransaction.rows.length !== 1) {
            throw new Error(`A ride_earning ledger entry already exists for ride ${rideId} while the ride is still unpaid.`);
        }

        const commissionTransaction = await client.query(
            `
            INSERT INTO public.driver_transactions (
                driver_id,
                wallet_id,
                ride_id,
                amount,
                type,
                status,
                payment_method,
                provider,
                provider_reference,
                transaction_reference,
                balance_before,
                balance_after,
                description,
                metadata,
                created_at,
                updated_at
            )
            VALUES (
                $1, $2, $3, $4,
                'commission', 'pending',
                'cash', NULL, NULL, $5,
                $6, $6,
                $7,
                $8::jsonb,
                NOW(), NOW()
            )
            ON CONFLICT (ride_id, type) DO NOTHING
            RETURNING id
            `,
            [
                driverId,
                driverWallet.id,
                rideId,
                commission,
                `TEG-CASH-RIDE-${rideId}-COMMISSION`,
                digitalBalance,
                `Tegaara flat commission owed for cash ride #${rideId}.`,
                JSON.stringify({
                    payment_method: 'cash',
                    settlement: 'commission_owed',
                    fare,
                    driver_earnings: driverEarnings,
                    commission,
                }),
            ],
        );

        if (commissionTransaction.rows.length !== 1) {
            throw new Error(`A commission ledger entry already exists for ride ${rideId} while the ride is still unpaid.`);
        }

        await client.query(
            `
            UPDATE public.driver_wallets
            SET total_earnings = COALESCE(total_earnings, 0) + $1::numeric,
                amount_owed = COALESCE(amount_owed, 0) + $2::numeric,
                last_transaction_at = NOW(),
                updated_at = NOW()
            WHERE id = $3
            `,
            [driverEarnings, commission, driverWallet.id],
        );

        const settledRide = await client.query(
            `
            UPDATE public.rides
            SET payment_status = 'paid',
                paid_at = NOW(),
                driver_earnings = $2,
                tegaara_commission = $3
            WHERE id = $1
              AND payment_status IS DISTINCT FROM 'paid'
            RETURNING id, fare, payment_method, payment_status,
                      driver_earnings, tegaara_commission, paid_at
            `,
            [rideId, driverEarnings, commission],
        );

        if (!settledRide.rows.length) {
            throw new Error(`Ride ${rideId} could not be marked paid during cash settlement.`);
        }

        await client.query('COMMIT');

        return res.status(200).json({
            success: true,
            ride: settledRide.rows[0],
            driverEarnings,
            commissionOwed: commission,
            digitalBalanceCredited: 0,
            message: 'Cash payment confirmed. Driver earnings and commission owed have been recorded.',
        });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        console.error('Cash payment confirmation error:', error);

        return res.status(500).json({
            success: false,
            code: 'CASH_SETTLEMENT_FAILED',
            message: 'Server error while confirming cash payment.',
        });
    } finally {
        client.release();
    }
};

router.post(
    '/rides/:rideId/confirm-cash',
    verifyFirebaseToken,
    confirmCashPaymentHandler,
);

// Backwards-compatible alias for Flutter clients using the payment sub-route.
router.post(
    '/rides/:rideId/payment/cash/confirm',
    verifyFirebaseToken,
    confirmCashPaymentHandler,
);

/* ============================================================
   19. CANCEL RIDE
   POST /rides/:rideId/cancel

   Supports:
   - Passenger cancellation
   - Assigned driver cancellation
   - Firebase UID ownership verification
   - Wallet reservation release
   - Driver availability restoration
   - Transaction-safe cancellation
============================================================ */


/* ============================================================
   CANCEL RIDE
   POST /rides/:rideId/cancel

   Both passengers and assigned drivers can cancel their rides.
============================================================ */

router.post(
    '/rides/:rideId/cancel',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        const client = await pool.connect();

        try {
            const rideId = validRideId(req.params.rideId);
            const uid = getAuthenticatedUid(req)?.trim();

            if (!rideId) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_RIDE_ID',
                    message: 'Invalid ride ID.',
                });
            }

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    code: 'UNAUTHENTICATED',
                    message: 'Please log in to cancel this ride.',
                });
            }

            await client.query('BEGIN');

            /*
             * Find the passenger and driver associated with this ride.
             *
             * driver_id may contain either:
             * 1. The numeric drivers.id
             * 2. The Firebase drivers.uid
             */
            const rideResult = await client.query(
                `
                SELECT
                    r.id,
                    r.passenger_id,
                    r.driver_id,
                    r.fare,
                    r.status,
                    r.payment_method,
                    r.payment_status,

                    p.firebase_uid AS passenger_uid,

                    d.id AS numeric_driver_id,
                    d.uid AS driver_uid

                FROM public.rides r

                LEFT JOIN public.passengers p
                    ON p.id = r.passenger_id

                LEFT JOIN public.drivers d
                    ON (
                        r.driver_id = d.id::text
                        OR r.driver_id = d.uid
                    )

                WHERE r.id = $1

                LIMIT 1

                FOR UPDATE OF r
                `,
                [rideId],
            );

            if (rideResult.rows.length === 0) {
                await client.query('ROLLBACK');

                return res.status(404).json({
                    success: false,
                    code: 'RIDE_NOT_FOUND',
                    message: 'Ride not found.',
                });
            }

            const ride = rideResult.rows[0];

            /*
             * Check whether the logged-in user is:
             * - The passenger who booked the ride, OR
             * - The driver assigned to the ride.
             */
            const isPassenger =
                String(ride.passenger_uid ?? '').trim() === uid;

            const isDriver =
                String(ride.driver_uid ?? '').trim() === uid;

            if (!isPassenger && !isDriver) {
                await client.query('ROLLBACK');

                console.warn('Ride cancellation access denied:', {
                    rideId,
                    authenticatedUid: uid,
                    passengerUid: ride.passenger_uid,
                    driverUid: ride.driver_uid,
                });

                return res.status(403).json({
                    success: false,
                    code: 'RIDE_ACCESS_DENIED',
                    message:
                        'You can only cancel a ride that belongs to you or is assigned to you.',
                });
            }

            /*
             * Do not allow cancellation of completed or
             * previously cancelled rides.
             */
            if (
                ['completed', 'cancelled', 'canceled'].includes(
                    String(ride.status ?? '').trim().toLowerCase(),
                )
            ) {
                await client.query('ROLLBACK');

                return res.status(409).json({
                    success: false,
                    code: 'RIDE_CANNOT_BE_CANCELLED',
                    message:
                        'This ride is already completed or cancelled.',
                    status: ride.status,
                });
            }

            /*
             * Cancel the ride.
             */
            const updateResult = await client.query(
                `
                UPDATE public.rides
                SET status = 'cancelled'
                WHERE id = $1
                  AND LOWER(TRIM(COALESCE(status, ''))) NOT IN (
                      'completed',
                      'cancelled',
                      'canceled'
                  )
                RETURNING id, status
                `,
                [rideId],
            );

            if (updateResult.rows.length === 0) {
                await client.query('ROLLBACK');

                return res.status(409).json({
                    success: false,
                    code: 'RIDE_CANCELLATION_FAILED',
                    message: 'The ride could not be cancelled.',
                });
            }

            /*
             * Release reserved passenger wallet funds
             * when an unpaid wallet ride is cancelled.
             */
            const isWalletRide =
                String(ride.payment_method ?? '').toLowerCase() ===
                'wallet';

            const isUnpaid = ride.payment_status !== 'paid';

            if (isWalletRide && isUnpaid) {
                await client.query(
                    `
                    UPDATE public.wallets
                    SET
                        pending_balance = GREATEST(
                            COALESCE(pending_balance, 0) - $1::numeric,
                            0
                        ),
                        updated_at = NOW()
                    WHERE passenger_id = $2
                    `,
                    [
                        Number(ride.fare) || 0,
                        ride.passenger_id,
                    ],
                );
            }

            /*
             * Restore the assigned driver's availability.
             */
            if (ride.numeric_driver_id) {
                await client.query(
                    `
                    UPDATE public.drivers
                    SET is_available = TRUE
                    WHERE id = $1
                      AND status = 'approved'
                      AND is_online = TRUE
                    `,
                    [ride.numeric_driver_id],
                );
            }

            await client.query('COMMIT');

            const cancelledBy = isPassenger
                ? 'passenger'
                : 'driver';

            const reason =
                typeof req.body?.reason === 'string'
                    ? req.body.reason.trim()
                    : 'Not specified';

            console.log('Ride cancelled successfully:', {
                rideId,
                cancelledBy,
                uid,
                reason,
            });

            return res.status(200).json({
                success: true,
                ride: {
                    id: rideId,
                    passenger_id: ride.passenger_id,
                    driver_id: ride.driver_id,
                    status: 'cancelled',
                },
                cancelledBy,
                walletFundsReleased: isWalletRide && isUnpaid,
                message: isWalletRide && isUnpaid
                    ? 'Ride cancelled and reserved wallet funds released successfully.'
                    : 'Ride cancelled successfully.',
            });

        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);

            console.error('Cancel ride error:', error);

            return res.status(500).json({
                success: false,
                code: 'CANCEL_RIDE_SERVER_ERROR',
                message: 'Server error while cancelling ride.',
            });

        } finally {
            client.release();
        }
    },
);

export default router;
