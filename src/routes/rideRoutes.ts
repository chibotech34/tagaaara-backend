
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
   3. POST /rides
   Passenger books a selected driver.
============================================================ */

router.post(
    '/rides',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const {
                passenger_id,
                driver_id,
                pickup,
                destination,
                distance,
                duration,
                fare,
                ride_type,
                payment_method,
                pickup_address,
                destination_address,
            } = req.body;

            if (
                driver_id === null ||
                driver_id === undefined ||
                String(driver_id).trim() === ''
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Please select a driver before booking.',
                    code: 'DRIVER_NOT_SELECTED',
                });
            }

            const selectedDriverId = Number(driver_id);

            if (
                !Number.isInteger(selectedDriverId) ||
                selectedDriverId <= 0
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid selected driver.',
                    code: 'INVALID_DRIVER_SELECTION',
                });
            }

            const passengerId = Number(passenger_id);

            if (!Number.isInteger(passengerId) || passengerId <= 0) {
                return res.status(400).json({
                    success: false,
                    message: 'A valid passenger_id is required.',
                });
            }

            if (!isValidLocation(pickup)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid pickup. Expected { lat, lng }.',
                });
            }

            if (!isValidLocation(destination)) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid destination. Expected { lat, lng }.',
                });
            }

            const uid = getAuthenticatedUid(req);

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const passengerResult = await pool.query(
                `
                SELECT id, firebase_uid, full_name
                FROM public.passengers
                WHERE id = $1
                  AND firebase_uid = $2
                LIMIT 1
                `,
                [passengerId, uid],
            );

            if (passengerResult.rows.length === 0) {
                return res.status(403).json({
                    success: false,
                    message: 'Passenger ID does not match authenticated user.',
                });
            }

            const passenger = passengerResult.rows[0];

            const driverResult = await pool.query(
                `
                SELECT id, uid, full_name, fcm_token
                FROM public.drivers
                WHERE id = $1
                  AND status = 'approved'
                  AND is_online = true
                  AND is_available = true
                LIMIT 1
                `,
                [selectedDriverId],
            );

            if (driverResult.rows.length === 0) {
                return res.status(409).json({
                    success: false,
                    message: 'Driver is no longer available.',
                });
            }

            const driver = driverResult.rows[0];

            const activeRideResult = await pool.query(
                `
                SELECT id
                FROM public.rides
                WHERE passenger_id = $1
                  AND status IN ('requested', 'accepted', 'arrived', 'started')
                ORDER BY requested_at DESC
                LIMIT 1
                `,
                [passengerId],
            );

            if (activeRideResult.rows.length > 0) {
                return res.status(409).json({
                    success: false,
                    message: 'You already have an active ride.',
                    rideId: activeRideResult.rows[0].id,
                });
            }

            const rideDistance = toNumber(distance, null);
            const rideDuration = toNumber(duration, null);
            const rideFare = toNumber(fare, 0) ?? 0;

            if (rideFare < 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Fare cannot be negative.',
                });
            }

            const rideType =
                typeof ride_type === 'string' && ride_type.trim()
                    ? ride_type.trim()
                    : 'standard';

            const paymentMethod =
                typeof payment_method === 'string' && payment_method.trim()
                    ? payment_method.trim()
                    : 'cash';

            const pickupLat = Number(pickup.lat);
            const pickupLng = Number(pickup.lng);
            const destinationLat = Number(destination.lat);
            const destinationLng = Number(destination.lng);

            const insertResult = await pool.query(
                `
                INSERT INTO public.rides (
                    passenger_id,
                    driver_id,
                    pickup,
                    destination,
                    distance,
                    duration,
                    fare,
                    payment_method,
                    payment_status,
                    status,
                    ride_type,
                    pickup_address,
                    destination_address,
                    driver_earnings,
                    tegaara_commission,
                    requested_at
                )
                VALUES (
                    $1,
                    $2,
                    ST_SetSRID(ST_MakePoint($3, $4), 4326),
                    ST_SetSRID(ST_MakePoint($5, $6), 4326),
                    $7,
                    $8,
                    $9,
                    $10,
                    'pending',
                    'requested',
                    $11,
                    $12,
                    $13,
                    NULL,
                    NULL,
                    NOW()
                )
                RETURNING *
                `,
                [
                    passengerId,
                    String(selectedDriverId),
                    pickupLng,
                    pickupLat,
                    destinationLng,
                    destinationLat,
                    rideDistance,
                    rideDuration,
                    rideFare,
                    paymentMethod,
                    rideType,
                    pickup_address ?? null,
                    destination_address ?? null,
                ],
            );

            const ride = insertResult.rows[0];

            if (!ride) {
                throw new Error('Ride was not inserted.');
            }

            const rideId = ride.id;

            console.log(`Ride ${rideId} created for driver ${selectedDriverId}.`);

            if (driver.fcm_token) {
                await sendRideNotificationToDriver(
                    driver.fcm_token,
                    {
                        rideId: String(rideId),
                        passengerId: String(passengerId),
                        passengerName: passenger.full_name || 'Passenger',
                        pickupAddress: pickup_address || 'Pickup location',
                        pickupLat: String(pickupLat),
                        pickupLng: String(pickupLng),
                        destinationAddress: destination_address || 'Destination',
                        destLat: String(destinationLat),
                        destLng: String(destinationLng),
                        rideType,
                        distanceKm: String(rideDistance ?? 0),
                        durationMin: String(rideDuration ?? 0),
                        fare: String(rideFare),
                        driverEarnings: (rideFare * 0.90).toFixed(2),
                    },
                    passenger.full_name || 'Passenger',
                    rideType,
                );
            }

            return res.status(201).json({
                success: true,
                rideId,
                ride: {
                    ...ride,
                    pickup: {
                        lat: pickupLat,
                        lng: pickupLng,
                    },
                    destination: {
                        lat: destinationLat,
                        lng: destinationLng,
                    },
                },
                message: 'Ride booked successfully. Selected driver has been notified.',
            });
        } catch (error: unknown) {
            console.error('RIDE CREATION ERROR:', error);

            const dbError = error as {
                code?: string;
                detail?: string;
                hint?: string;
                message?: string;
            };

            console.error('Database code:', dbError.code);
            console.error('Database message:', dbError.message);
            console.error('Database detail:', dbError.detail);
            console.error('Database hint:', dbError.hint);

            return res.status(500).json({
                success: false,
                message: 'Server error while creating ride.',
                error: process.env.NODE_ENV === 'development'
                    ? dbError.message
                    : undefined,
            });
        }
    },
);

/* ============================================================
   4. POST /rides/request
   Compatibility endpoint for older Flutter booking code.
============================================================ */

router.post(
    '/rides/request',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const {
                driver_id,
                pickup,
                destination,
                ride_type,
                estimated_fare,
                pickup_address,
                destination_address,
            } = req.body;

            const selectedDriverId = Number(driver_id);

            if (
                driver_id === null ||
                driver_id === undefined ||
                String(driver_id).trim() === '' ||
                !Number.isInteger(selectedDriverId) ||
                selectedDriverId <= 0
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Please select a valid driver.',
                    code: 'DRIVER_NOT_SELECTED',
                });
            }

            if (!isValidLocation(pickup) || !isValidLocation(destination)) {
                return res.status(400).json({
                    success: false,
                    message: 'Valid pickup and destination are required.',
                });
            }

            const uid = getAuthenticatedUid(req);

            if (!uid) {
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
            }

            const passengerResult = await pool.query(
                `
                SELECT id, full_name
                FROM public.passengers
                WHERE firebase_uid = $1
                LIMIT 1
                `,
                [uid],
            );

            if (passengerResult.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Passenger profile not found.',
                });
            }

            const passenger = passengerResult.rows[0];

            const driverResult = await pool.query(
                `
                SELECT id, uid, full_name, fcm_token
                FROM public.drivers
                WHERE id = $1
                  AND status = 'approved'
                  AND is_online = true
                  AND is_available = true
                LIMIT 1
                `,
                [selectedDriverId],
            );

            if (driverResult.rows.length === 0) {
                return res.status(409).json({
                    success: false,
                    message: 'Driver is no longer available.',
                });
            }

            const driver = driverResult.rows[0];

            const activeRide = await pool.query(
                `
                SELECT id
                FROM public.rides
                WHERE passenger_id = $1
                  AND status IN ('requested', 'accepted', 'arrived', 'started')
                LIMIT 1
                `,
                [passenger.id],
            );

            if (activeRide.rows.length > 0) {
                return res.status(409).json({
                    success: false,
                    message: 'Passenger already has an active ride.',
                    rideId: activeRide.rows[0].id,
                });
            }

            const fare = toNumber(estimated_fare, 0) ?? 0;

            if (fare < 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Fare cannot be negative.',
                });
            }

            const rideType =
                typeof ride_type === 'string' && ride_type.trim()
                    ? ride_type.trim()
                    : 'standard';

            const result = await pool.query(
                `
                INSERT INTO public.rides (
                    passenger_id,
                    driver_id,
                    pickup,
                    destination,
                    distance,
                    duration,
                    fare,
                    payment_method,
                    payment_status,
                    status,
                    ride_type,
                    pickup_address,
                    destination_address,
                    driver_earnings,
                    tegaara_commission,
                    requested_at
                )
                VALUES (
                    $1,
                    $2,
                    ST_SetSRID(ST_MakePoint($3, $4), 4326),
                    ST_SetSRID(ST_MakePoint($5, $6), 4326),
                    NULL,
                    NULL,
                    $7,
                    'cash',
                    'pending',
                    'requested',
                    $8,
                    $9,
                    $10,
                    NULL,
                    NULL,
                    NOW()
                )
                RETURNING id
                `,
                [
                    passenger.id,
                    String(selectedDriverId),
                    pickup.lng,
                    pickup.lat,
                    destination.lng,
                    destination.lat,
                    fare,
                    rideType,
                    pickup_address ?? null,
                    destination_address ?? null,
                ],
            );

            const rideId = result.rows[0].id;

            if (driver.fcm_token) {
                await sendRideNotificationToDriver(
                    driver.fcm_token,
                    {
                        rideId: String(rideId),
                        passengerId: String(passenger.id),
                        passengerName: passenger.full_name || 'Passenger',
                        pickupAddress: pickup_address || 'Pickup location',
                        pickupLat: String(pickup.lat),
                        pickupLng: String(pickup.lng),
                        destinationAddress: destination_address || 'Destination',
                        destLat: String(destination.lat),
                        destLng: String(destination.lng),
                        rideType,
                        distanceKm: '0',
                        durationMin: '0',
                        fare: String(fare),
                        driverEarnings: (fare * 0.90).toFixed(2),
                    },
                    passenger.full_name || 'Passenger',
                    rideType,
                );
            }

            return res.status(201).json({
                success: true,
                rideId,
                message: 'Ride requested successfully.',
            });
        } catch (error) {
            console.error('/rides/request error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error while requesting ride.',
            });
        }
    },
);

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
                  AND r.status IN ('accepted', 'arrived', 'started')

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
                SET
                    status = 'accepted',
                    driver_earnings = ROUND((fare * 0.90)::numeric, 2),
                    tegaara_commission = ROUND((fare * 0.10)::numeric, 2)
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
                SET
                    status = 'accepted',
                    driver_earnings = ROUND((fare * 0.90)::numeric, 2),
                    tegaara_commission = ROUND((fare * 0.10)::numeric, 2)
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

   Driver receives 90%.
   Tegaara commission is 10%.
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
                    driver_earnings = ROUND((r.fare * 0.90)::numeric, 2),
                    tegaara_commission = ROUND((r.fare * 0.10)::numeric, 2)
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
   18. CANCEL RIDE
   POST /rides/:rideId/cancel
============================================================ */

router.post(
    '/rides/:rideId/cancel',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const rideId = validRideId(req.params.rideId);
            const uid = getAuthenticatedUid(req);
            const reason = req.body.reason;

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
                SET status = 'cancelled'
                WHERE r.id = $1
                  AND r.status NOT IN ('completed', 'cancelled')
                  AND (
                      r.passenger_id = (
                          SELECT p.id
                          FROM public.passengers p
                          WHERE p.firebase_uid = $2
                          LIMIT 1
                      )
                      OR
                      r.driver_id = (
                          SELECT d.id::text
                          FROM public.drivers d
                          WHERE d.uid = $2
                          LIMIT 1
                      )
                  )
                RETURNING r.id, r.driver_id, r.status
                `,
                [rideId, uid],
            );

            if (result.rows.length === 0) {
                return res.status(403).json({
                    success: false,
                    message: 'Ride not found or cannot be cancelled.',
                });
            }

            const cancelledRide = result.rows[0];

            if (cancelledRide.driver_id) {
                await pool.query(
                    `
                    UPDATE public.drivers
                    SET is_available = true
                    WHERE id = $1
                    `,
                    [cancelledRide.driver_id],
                );
            }

            console.log(
                `Ride ${rideId} cancelled. Reason: ${reason || 'Not specified'}`,
            );

            return res.status(200).json({
                success: true,
                ride: cancelledRide,
                message: 'Ride cancelled successfully.',
            });
        } catch (error) {
            console.error('Cancel ride error:', error);

            return res.status(500).json({
                success: false,
                message: 'Server error while cancelling ride.',
            });
        }
    },
);

export default router;
