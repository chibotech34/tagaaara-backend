import { Router, Response } from 'express';
import pool from '../config/database';
import { firebaseMessaging } from '../config/firebase';
import {
    verifyFirebaseToken,
    AuthenticatedRequest,
} from '../middleware/firebaseAdmin';

const router = Router();

/* ---------------------------------------------------------------------------
 | Constants
 * ------------------------------------------------------------------------- */

const DEFAULT_COMMISSION_RATE = 0.15;

/* ---------------------------------------------------------------------------
 | Types
 * ------------------------------------------------------------------------- */

interface LocationPoint {
    lat: number;
    lng: number;
}

type ActorRole = 'passenger' | 'driver';

interface Actor {
    role: ActorRole;
    id: number;       // numeric PK in passengers/drivers
    uid: string;      // Firebase UID (matches rides.driver_id)
    fullName: string;
}

/* ---------------------------------------------------------------------------
 | Authentication helpers
 * ------------------------------------------------------------------------- */

function getAuthenticatedUid(req: AuthenticatedRequest): string | null {
    const uid = req.decodedToken?.uid;
    if (!uid || typeof uid !== 'string' || !uid.trim()) return null;
    return uid.trim();
}

/**
 * Resolve the Firebase UID to a passenger OR driver row. Driver wins if
 * both exist (should never happen in practice).
 */
async function resolveActor(uid: string): Promise<Actor | null> {
    const [driverResult, passengerResult] = await Promise.all([
        pool.query(
            `SELECT id, full_name FROM public.drivers
             WHERE uid = $1::text LIMIT 1`,
            [uid]
        ),
        pool.query(
            `SELECT id, full_name FROM public.passengers
             WHERE firebase_uid = $1::text LIMIT 1`,
            [uid]
        ),
    ]);

    if (driverResult.rows.length > 0) {
        return {
            role: 'driver',
            id: Number(driverResult.rows[0].id),
            uid,
            fullName: driverResult.rows[0].full_name || 'Driver',
        };
    }

    if (passengerResult.rows.length > 0) {
        return {
            role: 'passenger',
            id: Number(passengerResult.rows[0].id),
            uid,
            fullName: passengerResult.rows[0].full_name || 'Passenger',
        };
    }

    return null;
}

/* ---------------------------------------------------------------------------
 | Validation helpers
 * ------------------------------------------------------------------------- */

function isValidLocation(value: unknown): value is LocationPoint {
    if (!value || typeof value !== 'object') return false;
    const loc = value as Record<string, unknown>;
    const lat = Number(loc.lat);
    const lng = Number(loc.lng);
    return (
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        lat >= -90 &&
        lat <= 90 &&
        lng >= -180 &&
        lng <= 180
    );
}

function toNumber(value: unknown, fallback: number | null = null): number | null {
    if (value === null || value === undefined || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function toIntParam(value: unknown): number | null {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
}

/* ---------------------------------------------------------------------------
 | Ride row mapping
 * ------------------------------------------------------------------------- */

const RIDE_SELECT_COLUMNS = `
    r.*,
    ST_Y(r.pickup::geometry)      AS pickup_lat,
    ST_X(r.pickup::geometry)      AS pickup_lng,
    ST_Y(r.destination::geometry) AS destination_lat,
    ST_X(r.destination::geometry) AS destination_lng
`;

const PASSENGER_JOIN_COLUMNS = `
    p.full_name          AS passenger_name,
    p.profile_photo_url  AS passenger_photo_url
`;

function mapRideRow(row: any) {
    if (!row) return null;

    return {
        // Database identity
        id: row.id,
        passengerId: row.passenger_id,
        driverId: row.driver_id,

        // Lifecycle
        status: row.status,
        rideType: row.ride_type,

        // Payment
        paymentMethod: row.payment_method,
        paymentStatus: row.payment_status,

        // Numbers
        distance: row.distance != null ? Number(row.distance) : null,
        duration: row.duration ?? null,
        fare: row.fare != null ? Number(row.fare) : null,
        driverEarnings:
            row.driver_earnings != null ? Number(row.driver_earnings) : null,
        tegaaraCommission:
            row.tegaara_commission != null ? Number(row.tegaara_commission) : null,

        // Addresses
        pickupAddress: row.pickup_address ?? null,
        destinationAddress: row.destination_address ?? null,

        // Coordinates
        pickup:
            row.pickup_lat != null && row.pickup_lng != null
                ? { lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) }
                : null,
        destination:
            row.destination_lat != null && row.destination_lng != null
                ? {
                    lat: Number(row.destination_lat),
                    lng: Number(row.destination_lng),
                }
                : null,

        // Timestamps
        requestedAt: row.requested_at ?? null,
        completedAt: row.completed_at ?? null,
        updatedAt: row.updated_at ?? null,

        // Passenger (joined)
        passengerName: row.passenger_name ?? undefined,
        passengerPhotoUrl: row.passenger_photo_url ?? undefined,
        passengerRating:
            row.passenger_rating != null ? Number(row.passenger_rating) : undefined,
        passengerRides:
            row.passenger_rides != null ? Number(row.passenger_rides) : undefined,

        // Optional computed field
        distanceToPickupKm:
            row.distance_to_pickup_km != null
                ? Number(row.distance_to_pickup_km)
                : undefined,
    };
}

/* ---------------------------------------------------------------------------
 | Driver availability helper
 * ------------------------------------------------------------------------- */

async function restoreDriverAvailability(
    client: { query: typeof pool.query },
    driverUid: string
): Promise<void> {
    await client.query(
        `
        UPDATE public.drivers
        SET
            is_available =
                CASE
                    WHEN status = 'approved' AND is_online = true THEN true
                    ELSE false
                END,
            updated_at = NOW()
        WHERE uid = $1::text
        `,
        [driverUid]
    );
}

/* ---------------------------------------------------------------------------
 | Driver notification persistence
 * ------------------------------------------------------------------------- */

interface DriverNotificationInput {
    driverId: number;
    type: string;
    category:
    | 'ride'
    | 'wallet'
    | 'account'
    | 'security'
    | 'system'
    | 'promotion';
    title: string;
    message: string;
    priority?: 'low' | 'normal' | 'high' | 'urgent';
    rideId?: number | null;
    transactionId?: number | null;
    withdrawalId?: number | null;
    targetScreen?: string | null;
    metadata?: Record<string, unknown>;
}

async function insertDriverNotification(
    db: typeof pool | { query: typeof pool.query },
    params: DriverNotificationInput
): Promise<void> {
    try {
        await db.query(
            `
            INSERT INTO public.driver_notifications (
                driver_id, type, category, title, message, priority,
                ride_id, transaction_id, withdrawal_id,
                target_screen, metadata
            )
            VALUES (
                $1,  $2, $3, $4, $5, $6,
                $7,  $8, $9,
                $10, $11::jsonb
            )
            `,
            [
                params.driverId,
                params.type,
                params.category,
                params.title,
                params.message,
                params.priority ?? 'normal',
                params.rideId ?? null,
                params.transactionId ?? null,
                params.withdrawalId ?? null,
                params.targetScreen ?? null,
                JSON.stringify(params.metadata ?? {}),
            ]
        );
    } catch (err) {
        console.error('❌ insertDriverNotification failed:', err);
    }
}

/* ---------------------------------------------------------------------------
 | FCM
 * ------------------------------------------------------------------------- */

async function sendFcmNotification(
    token: string,
    title: string,
    body: string,
    data: Record<string, string>
): Promise<void> {
    if (!token || !token.trim()) return;

    const enrichedData: Record<string, string> = { ...data, title, body };

    try {
        await firebaseMessaging.send({
            token,
            notification: { title, body },
            data: enrichedData,
            android: {
                priority: 'high',
                ttl: 60 * 1000,
                notification: {
                    channelId: 'tegaara_ride_channel',
                    priority: 'high' as const,
                    defaultSound: true,
                    defaultVibrateTimings: true,
                    defaultLightSettings: true,
                    clickAction: 'FLUTTER_NOTIFICATION_CLICK',
                },
            },
            apns: {
                headers: {
                    'apns-priority': '10',
                    'apns-push-type': 'alert',
                },
                payload: {
                    aps: {
                        alert: { title, body },
                        sound: 'default',
                        badge: 1,
                        contentAvailable: true,
                        mutableContent: true,
                    },
                },
            },
        });
    } catch (error: any) {
        if (
            error?.code === 'messaging/invalid-registration-token' ||
            error?.code === 'messaging/registration-token-not-registered'
        ) {
            try {
                await pool.query(`DELETE FROM public.fcm_tokens WHERE token = $1`, [
                    token,
                ]);
            } catch (deleteError) {
                console.error('❌ Failed deleting invalid FCM token:', deleteError);
            }
        }
        console.error('❌ FCM notification error:', error);
    }
}

/* ---------------------------------------------------------------------------
 | Notify nearby drivers — broadcast (no specific driver)
 * ------------------------------------------------------------------------- */

async function notifyNearbyDrivers(
    rideId: number,
    pickupLat: number,
    pickupLng: number,
    rideData: {
        passenger_name?: string;
        pickup_address?: string;
        destination_address?: string;
        fare?: number;
        ride_type?: string;
    }
): Promise<void> {
    try {
        const radiusMeters = 5000;

        const result = await pool.query(
            `
            SELECT DISTINCT d.id AS driver_pk, d.uid, ft.token
            FROM public.drivers d
            INNER JOIN public.fcm_tokens ft ON ft.user_id = d.uid
            WHERE d.is_online = true
              AND d.is_available = true
              AND d.status = 'approved'
              AND ft.token IS NOT NULL
              AND EXISTS (
                    SELECT 1 FROM public.driver_subscriptions ds
                    WHERE ds.driver_id = d.id
                      AND ds.status IN ('active', 'trial')
                      AND ds.starts_at <= NOW()
                      AND ds.expires_at > NOW()
              )
              AND ST_DWithin(
                    d.location::geography,
                    ST_SetSRID(ST_MakePoint($1::double precision, $2::double precision), 4326)::geography,
                    $3::double precision
              )
            `,
            [pickupLng, pickupLat, radiusMeters]
        );

        const tokens = result.rows
            .map((row) => row.token)
            .filter(
                (t): t is string => typeof t === 'string' && t.trim().length > 0
            );

        if (tokens.length === 0) {
            console.log(`ℹ️ No nearby subscribed drivers for ride ${rideId}`);
            return;
        }

        const notifyMessage =
            `${rideData.passenger_name || 'A passenger'} → ` +
            `${rideData.destination_address || 'destination'}`;

        await Promise.all(
            result.rows.map((row) =>
                insertDriverNotification(pool, {
                    driverId: Number(row.driver_pk),
                    type: 'new_ride_request',
                    category: 'ride',
                    title: 'New Ride Request',
                    message: notifyMessage,
                    priority: 'high',
                    rideId,
                    targetScreen: 'ride_details',
                    metadata: {
                        rideId,
                        passengerName: rideData.passenger_name ?? '',
                        pickupAddress: rideData.pickup_address ?? '',
                        destinationAddress: rideData.destination_address ?? '',
                        fare: rideData.fare ?? 0,
                        rideType: rideData.ride_type ?? 'standard',
                        status: 'requested',
                    },
                })
            )
        );

        const title = 'New Ride Request';
        const body =
            `${rideData.passenger_name || 'A passenger'} needs a ride from ` +
            `${rideData.pickup_address || 'your area'}`;

        const dataPayload = {
            role: 'driver',
            notificationType: 'ride_request',
            targetScreen: 'driver_home',
            rideId: String(rideId),
            passengerName: rideData.passenger_name || 'Passenger',
            pickupLat: String(pickupLat),
            pickupLng: String(pickupLng),
            pickupAddress: rideData.pickup_address || '',
            destinationAddress: rideData.destination_address || '',
            fare: String(rideData.fare ?? 0),
            rideType: rideData.ride_type || 'standard',
            status: 'requested',
        };

        const response = await firebaseMessaging.sendEachForMulticast({
            tokens,
            notification: { title, body },
            data: { ...dataPayload, title, body },
            android: {
                priority: 'high',
                ttl: 60 * 1000,
                notification: {
                    channelId: 'tegaara_ride_channel',
                    priority: 'high',
                    defaultSound: true,
                    defaultVibrateTimings: true,
                    defaultLightSettings: true,
                    clickAction: 'FLUTTER_NOTIFICATION_CLICK',
                },
            },
            apns: {
                headers: {
                    'apns-priority': '10',
                    'apns-push-type': 'alert',
                },
                payload: {
                    aps: {
                        alert: { title, body },
                        sound: 'default',
                        badge: 1,
                        contentAvailable: true,
                        mutableContent: true,
                    },
                },
            },
        });

        console.log(
            `📨 Ride ${rideId}: ${response.successCount} push sent, ` +
            `${response.failureCount} failed`
        );

        if (response.failureCount > 0) {
            for (let i = 0; i < response.responses.length; i++) {
                if (!response.responses[i].success) {
                    const token = tokens[i];
                    const code = response.responses[i].error?.code;
                    if (
                        code === 'messaging/invalid-registration-token' ||
                        code === 'messaging/registration-token-not-registered'
                    ) {
                        await pool.query(
                            `DELETE FROM public.fcm_tokens WHERE token = $1`,
                            [token]
                        );
                    }
                }
            }
        }
    } catch (error) {
        console.error('❌ Error notifying nearby drivers:', error);
    }
}

/* ---------------------------------------------------------------------------
 | Notify a specific driver — FCM push only.
 |
 | The `notify_driver_new_ride_request` trigger already inserts the DB
 | notification when `rides.driver_id` (the Firebase UID) is set on insert.
 | This helper only handles the push, so we don't create a duplicate row.
 * ------------------------------------------------------------------------- */

async function notifySpecificDriverFcm(
    driverId: number,
    rideId: number,
    pickupLat: number,
    pickupLng: number,
    rideData: {
        passenger_name?: string;
        pickup_address?: string;
        destination_address?: string;
        fare?: number;
        ride_type?: string;
    }
): Promise<void> {
    try {
        const result = await pool.query(
            `
            SELECT
                d.id AS driver_pk,
                d.uid,
                (
                    SELECT ft.token FROM public.fcm_tokens ft
                    WHERE ft.user_id = d.uid AND ft.token IS NOT NULL
                    ORDER BY ft.updated_at DESC NULLS LAST
                    LIMIT 1
                ) AS token
            FROM public.drivers d
            WHERE d.id = $1::integer
              AND d.is_online = true
              AND d.is_available = true
              AND d.status = 'approved'
              AND EXISTS (
                    SELECT 1 FROM public.driver_subscriptions ds
                    WHERE ds.driver_id = d.id
                      AND ds.status IN ('active', 'trial')
                      AND ds.starts_at <= NOW()
                      AND ds.expires_at > NOW()
              )
            `,
            [driverId]
        );

        if (result.rows.length === 0) {
            console.log(
                `ℹ️ Driver ${driverId} not eligible for ride ${rideId} push`
            );
            return;
        }

        const token: string | null = result.rows[0].token;
        if (!token) {
            console.log(
                `ℹ️ Driver ${driverId} has no FCM token (ride ${rideId})`
            );
            return;
        }

        const title = 'New Ride Request';
        const body =
            `${rideData.passenger_name || 'A passenger'} needs a ride from ` +
            `${rideData.pickup_address || 'your area'}`;

        await sendFcmNotification(token, title, body, {
            role: 'driver',
            notificationType: 'ride_request',
            targetScreen: 'driver_home',
            rideId: String(rideId),
            passengerName: rideData.passenger_name || 'Passenger',
            pickupLat: String(pickupLat),
            pickupLng: String(pickupLng),
            pickupAddress: rideData.pickup_address || '',
            destinationAddress: rideData.destination_address || '',
            fare: String(rideData.fare ?? 0),
            rideType: rideData.ride_type || 'standard',
            status: 'requested',
            directed: 'true',
        });

        console.log(
            `📨 Ride ${rideId}: directed push sent to driver ${driverId}`
        );
    } catch (error) {
        console.error(
            `❌ Error sending directed push to driver ${driverId}:`,
            error
        );
    }
}

/* ---------------------------------------------------------------------------
 | Generic passenger notification
 * ------------------------------------------------------------------------- */

interface PassengerNotifyInput {
    passengerId: number;
    title: string;
    body: string;
    notificationType: string;
    targetScreen?: string;
    status: string;
    rideId: number;
    extraData?: Record<string, string>;
}

async function notifyPassenger(params: PassengerNotifyInput): Promise<void> {
    try {
        const tokenResult = await pool.query(
            `
            SELECT ft.token FROM public.fcm_tokens ft
            INNER JOIN public.passengers p ON p.firebase_uid = ft.user_id
            WHERE p.id = $1 AND ft.token IS NOT NULL
            ORDER BY ft.updated_at DESC NULLS LAST
            LIMIT 1
            `,
            [params.passengerId]
        );

        const token = tokenResult.rows[0]?.token;
        if (!token) return;

        await sendFcmNotification(token, params.title, params.body, {
            role: 'passenger',
            notificationType: params.notificationType,
            targetScreen: params.targetScreen ?? 'track_ride',
            status: params.status,
            rideId: String(params.rideId),
            ...(params.extraData ?? {}),
        });
    } catch (error) {
        console.error('❌ notifyPassenger failed:', error);
    }
}

/* ===========================================================================
 | POST /rides — Create a ride
 * =========================================================================== */

router.post(
    '/rides',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            if (!req.body || typeof req.body !== 'object') {
                return res.status(400).json({
                    success: false,
                    message: 'Request body is missing or invalid.',
                });
            }

            const uid = getAuthenticatedUid(req);
            if (!uid) {
                return res
                    .status(401)
                    .json({ success: false, message: 'Unauthenticated.' });
            }

            const {
                pickup,
                destination,
                distance,
                duration,
                fare,
                ride_type,
                payment_method,
                pickup_address,
                destination_address,
                driver_id, // optional: numeric drivers.id chosen by passenger
            } = req.body;

            const passengerResult = await pool.query(
                `SELECT id, firebase_uid, full_name, profile_photo_url
                 FROM public.passengers
                 WHERE firebase_uid = $1::text LIMIT 1`,
                [uid]
            );

            if (passengerResult.rows.length === 0) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Passenger profile not found.' });
            }
            const passenger = passengerResult.rows[0];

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

            const pickupLat = Number(pickup.lat);
            const pickupLng = Number(pickup.lng);
            const destinationLat = Number(destination.lat);
            const destinationLng = Number(destination.lng);

            /* -----------------------------------------------------------------
             | Directed-driver validation. IMPORTANT: we store the driver's
             | Firebase UID (drivers.uid) — NOT the numeric drivers.id — in
             | rides.driver_id. All triggers in the schema depend on this.
             * ----------------------------------------------------------------- */
            let requestedDriverUid: string | null = null;
            let requestedDriverPk: number | null = null;

            if (
                driver_id !== null &&
                driver_id !== undefined &&
                driver_id !== ''
            ) {
                const parsedDriverId = Number(driver_id);
                if (!Number.isInteger(parsedDriverId) || parsedDriverId <= 0) {
                    return res.status(400).json({
                        success: false,
                        code: 'INVALID_DRIVER_ID',
                        message: 'The selected driver is invalid.',
                    });
                }

                const driverCheck = await pool.query(
                    `
                    SELECT
                        d.id, d.uid, d.status, d.is_online, d.is_available,
                        EXISTS (
                            SELECT 1 FROM public.driver_subscriptions ds
                            WHERE ds.driver_id = d.id
                              AND ds.status IN ('active', 'trial')
                              AND ds.starts_at <= NOW()
                              AND ds.expires_at > NOW()
                        ) AS has_active_subscription,
                        EXISTS (
                            SELECT 1 FROM public.rides r
                            WHERE r.driver_id = d.uid
                              AND r.status IN ('accepted','arrived','started')
                        ) AS has_active_ride
                    FROM public.drivers d
                    WHERE d.id = $1::integer
                    LIMIT 1
                    `,
                    [parsedDriverId]
                );

                if (driverCheck.rows.length === 0) {
                    return res.status(404).json({
                        success: false,
                        code: 'DRIVER_NOT_FOUND',
                        message: 'The selected driver could not be found.',
                    });
                }

                const targetDriver = driverCheck.rows[0];

                if (targetDriver.status !== 'approved') {
                    return res.status(400).json({
                        success: false,
                        code: 'DRIVER_OFFLINE',
                        message:
                            'The selected driver is not approved yet and cannot accept rides.',
                    });
                }
                if (!targetDriver.is_online) {
                    return res.status(400).json({
                        success: false,
                        code: 'DRIVER_OFFLINE',
                        message:
                            'The selected driver is offline right now. Please choose another driver.',
                    });
                }
                if (!targetDriver.is_available || targetDriver.has_active_ride) {
                    return res.status(400).json({
                        success: false,
                        code: 'DRIVER_BUSY',
                        message:
                            'The selected driver is busy on another ride. Please choose another driver.',
                    });
                }
                if (!targetDriver.has_active_subscription) {
                    return res.status(400).json({
                        success: false,
                        code: 'DRIVER_NO_SUBSCRIPTION',
                        message:
                            'The selected driver cannot accept rides right now. Please choose another driver.',
                    });
                }

                requestedDriverUid = String(targetDriver.uid);
                requestedDriverPk = Number(targetDriver.id);
            }

            // Reject if passenger already has an active ride
            const activeRideResult = await pool.query(
                `
                SELECT id FROM public.rides
                WHERE passenger_id = $1::integer
                  AND status IN ('requested','accepted','arrived','started')
                ORDER BY requested_at DESC LIMIT 1
                `,
                [passenger.id]
            );

            if (activeRideResult.rows.length > 0) {
                return res.status(409).json({
                    success: false,
                    message: 'You already have an active ride.',
                    rideId: activeRideResult.rows[0].id,
                });
            }

            const rideDistance = toNumber(distance, 0) ?? 0;
            const rideDuration = Math.round(toNumber(duration, 0) ?? 0);
            const rideFare = toNumber(fare, 0) ?? 0;

            if (rideDistance < 0 || rideDuration < 0 || rideFare < 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Distance, duration and fare cannot be negative.',
                });
            }

            const rideType =
                typeof ride_type === 'string' && ride_type.trim()
                    ? ride_type.trim()
                    : 'standard';

            const allowedPaymentMethods = [
                'cash',
                'mtn_momo',
                'telecel_cash',
                'airteltigo_money',
                'card',
            ];
            const paymentMethod =
                typeof payment_method === 'string' && payment_method.trim()
                    ? payment_method.trim().toLowerCase()
                    : 'cash';

            if (!allowedPaymentMethods.includes(paymentMethod)) {
                return res.status(400).json({
                    success: false,
                    message: 'Unsupported payment method.',
                    allowedPaymentMethods,
                });
            }

            const insertResult = await pool.query(
                `
                INSERT INTO public.rides (
                    passenger_id, driver_id,
                    pickup, destination,
                    distance, duration, fare,
                    payment_method, payment_status,
                    status, ride_type,
                    pickup_address, destination_address,
                    driver_earnings, tegaara_commission,
                    requested_at
                )
                VALUES (
                    $1::integer,
                    $13::text,

                    ST_SetSRID(ST_MakePoint($2::double precision, $3::double precision), 4326),
                    ST_SetSRID(ST_MakePoint($4::double precision, $5::double precision), 4326),

                    $6::numeric, $7::integer, $8::numeric,
                    $9::varchar, 'pending'::varchar,
                    'requested'::varchar, $10::varchar,
                    $11::text, $12::text,
                    NULL::numeric, NULL::numeric,
                    NOW()
                )
                RETURNING
                    id, passenger_id, driver_id,
                    distance, duration, fare,
                    payment_method, payment_status, status, ride_type,
                    pickup_address, destination_address,
                    driver_earnings, tegaara_commission,
                    requested_at
                `,
                [
                    passenger.id,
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
                    requestedDriverUid, // ← Firebase UID, matches triggers
                ]
            );

            const ride = insertResult.rows[0];

            console.log(
                `✅ Ride ${ride.id} created for ${uid}` +
                (requestedDriverUid ? ` (directed to ${requestedDriverUid})` : ' (broadcast)')
            );

            const notificationPayload = {
                passenger_name: passenger.full_name || 'Passenger',
                pickup_address: pickup_address || '',
                destination_address: destination_address || '',
                fare: rideFare,
                ride_type: rideType,
            };

            if (requestedDriverPk !== null) {
                // DB notification is created by the trigger. Push goes here.
                await notifySpecificDriverFcm(
                    requestedDriverPk,
                    ride.id,
                    pickupLat,
                    pickupLng,
                    notificationPayload
                );
            } else {
                // No row-level driver to attach the notification to → push
                // + DB notifications for every nearby driver.
                await notifyNearbyDrivers(
                    ride.id,
                    pickupLat,
                    pickupLng,
                    notificationPayload
                );
            }

            return res.status(201).json({
                success: true,
                rideId: ride.id,
                ride: {
                    ...ride,
                    pickup: { lat: pickupLat, lng: pickupLng },
                    destination: { lat: destinationLat, lng: destinationLng },
                },
                directedDriverId: requestedDriverPk,
                message:
                    requestedDriverUid !== null
                        ? 'Ride request sent to your selected driver.'
                        : 'Ride request created successfully.',
            });
        } catch (error: unknown) {
            console.error('❌ RIDE CREATION ERROR:', error);
            const dbError = error as {
                code?: string;
                message?: string;
                detail?: string;
                hint?: string;
            };
            return res.status(500).json({
                success: false,
                message: 'Server error while creating ride.',
                code: dbError.code ?? 'RIDE_CREATION_ERROR',
                error: dbError.message ?? 'Unknown database error',
                detail: dbError.detail ?? null,
                hint: dbError.hint ?? null,
            });
        }
    }
);

/* ===========================================================================
 | GET /rides/current — caller's active ride
 * =========================================================================== */

router.get(
    '/rides/current',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);
            if (!uid) {
                return res
                    .status(401)
                    .json({ success: false, message: 'Unauthenticated.' });
            }

            const actor = await resolveActor(uid);
            if (!actor) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Profile not found.' });
            }

            let row: any;

            if (actor.role === 'passenger') {
                const r = await pool.query(
                    `
                    SELECT ${RIDE_SELECT_COLUMNS},
                           ${PASSENGER_JOIN_COLUMNS}
                    FROM public.rides r
                    LEFT JOIN public.passengers p ON p.id = r.passenger_id
                    WHERE r.passenger_id = $1::integer
                      AND r.status IN ('requested','accepted','arrived','started')
                    ORDER BY r.requested_at DESC
                    LIMIT 1
                    `,
                    [actor.id]
                );
                row = r.rows[0];
            } else {
                // Drivers: filter by Firebase UID (rides.driver_id)
                const r = await pool.query(
                    `
                    SELECT ${RIDE_SELECT_COLUMNS},
                           ${PASSENGER_JOIN_COLUMNS}
                    FROM public.rides r
                    LEFT JOIN public.passengers p ON p.id = r.passenger_id
                    WHERE r.driver_id = $1::text
                      AND r.status IN ('accepted','arrived','started')
                    ORDER BY r.requested_at DESC
                    LIMIT 1
                    `,
                    [uid]
                );
                row = r.rows[0];
            }

            return res.status(200).json({
                success: true,
                ride: row ? mapRideRow(row) : null,
            });
        } catch (error) {
            console.error('❌ GET /rides/current error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to fetch current ride.' });
        }
    }
);

/* ===========================================================================
 | GET /rides/history — paginated
 * =========================================================================== */

router.get(
    '/rides/history',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);
            if (!uid) {
                return res
                    .status(401)
                    .json({ success: false, message: 'Unauthenticated.' });
            }

            const actor = await resolveActor(uid);
            if (!actor) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Profile not found.' });
            }

            // Support both `?limit&offset` (client) and `?page&limit` styles.
            const limit = Math.min(
                Math.max(Number(req.query.limit) || 50, 1),
                100
            );
            const offset =
                req.query.offset !== undefined
                    ? Math.max(Number(req.query.offset) || 0, 0)
                    : (Math.max(Number(req.query.page) || 1, 1) - 1) * limit;

            const filterColumn =
                actor.role === 'passenger' ? 'passenger_id' : 'driver_id';
            const filterValue =
                actor.role === 'passenger' ? actor.id : uid; // ← UID for drivers

            const countResult = await pool.query(
                `SELECT COUNT(*)::int AS total
                 FROM public.rides
                 WHERE ${filterColumn} = $1`,
                [filterValue]
            );
            const total = countResult.rows[0]?.total ?? 0;

            const dataResult = await pool.query(
                `
                SELECT ${RIDE_SELECT_COLUMNS},
                       ${PASSENGER_JOIN_COLUMNS}
                FROM public.rides r
                LEFT JOIN public.passengers p ON p.id = r.passenger_id
                WHERE r.${filterColumn} = $1
                ORDER BY r.requested_at DESC
                LIMIT $2 OFFSET $3
                `,
                [filterValue, limit, offset]
            );

            return res.status(200).json({
                success: true,
                rides: dataResult.rows.map(mapRideRow),
                pagination: {
                    limit,
                    offset,
                    total,
                    totalPages: Math.ceil(total / limit) || 0,
                },
            });
        } catch (error) {
            console.error('❌ GET /rides/history error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to fetch ride history.' });
        }
    }
);

/* ===========================================================================
 | GET /rides/pending — driver's available requests
 |
 | A driver's pending list = broadcast rides (driver_id IS NULL) + rides
 | directed specifically to them (driver_id = uid). Distance filtering uses
 | the provided lat/lng from the client, falling back to no filter.
 * =========================================================================== */

router.get(
    '/rides/pending',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);
            if (!uid) {
                return res
                    .status(401)
                    .json({ success: false, message: 'Unauthenticated.' });
            }

            const driverCheck = await pool.query(
                `SELECT id, status, is_online FROM public.drivers
                 WHERE uid = $1::text LIMIT 1`,
                [uid]
            );
            if (driverCheck.rows.length === 0) {
                return res.status(403).json({
                    success: false,
                    message: 'Only drivers can view pending rides.',
                });
            }
            const driver = driverCheck.rows[0];
            if (driver.status !== 'approved' || !driver.is_online) {
                return res.status(200).json({ success: true, rides: [] });
            }

            const lat = toNumber(req.query.lat);
            const lng = toNumber(req.query.lng);
            const radiusKm = toNumber(req.query.radiusKm, 10) ?? 10;
            const hasCoords =
                lat !== null &&
                lng !== null &&
                Number.isFinite(lat) &&
                Number.isFinite(lng);

            const result = await pool.query(
                `
                SELECT r.*,
                       ST_Y(r.pickup::geometry)      AS pickup_lat,
                       ST_X(r.pickup::geometry)      AS pickup_lng,
                       ST_Y(r.destination::geometry) AS destination_lat,
                       ST_X(r.destination::geometry) AS destination_lng,
                       p.full_name          AS passenger_name,
                       p.profile_photo_url  AS passenger_photo_url,
                       CASE
                           WHEN $2::double precision IS NOT NULL
                            AND $3::double precision IS NOT NULL
                           THEN ST_Distance(
                                   r.pickup::geography,
                                   ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography
                               ) / 1000
                           ELSE NULL
                       END AS distance_to_pickup_km
                FROM public.rides r
                INNER JOIN public.passengers p ON p.id = r.passenger_id
                WHERE r.status = 'requested'
                  AND (r.driver_id IS NULL OR r.driver_id = $1::text)
                  AND (
                        $2::double precision IS NULL
                     OR $3::double precision IS NULL
                     OR ST_DWithin(
                            r.pickup::geography,
                            ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography,
                            $4::double precision * 1000
                        )
                  )
                ORDER BY r.requested_at DESC
                LIMIT 20
                `,
                [
                    uid,
                    hasCoords ? lat : null,
                    hasCoords ? lng : null,
                    hasCoords ? radiusKm : 10,
                ]
            );

            return res.status(200).json({
                success: true,
                rides: result.rows.map(mapRideRow),
            });
        } catch (error) {
            console.error('❌ GET /rides/pending error:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to fetch pending rides.',
            });
        }
    }
);

/* ===========================================================================
 | GET /rides/:id — owner-accessible ride details
 * =========================================================================== */

router.get(
    '/rides/:id',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);
            if (!uid) {
                return res
                    .status(401)
                    .json({ success: false, message: 'Unauthenticated.' });
            }

            const rideId = toIntParam(req.params.id);
            if (rideId === null) {
                return res
                    .status(400)
                    .json({ success: false, message: 'Invalid ride ID.' });
            }

            const actor = await resolveActor(uid);
            if (!actor) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Profile not found.' });
            }

            const r = await pool.query(
                `
                SELECT ${RIDE_SELECT_COLUMNS},
                       ${PASSENGER_JOIN_COLUMNS}
                FROM public.rides r
                LEFT JOIN public.passengers p ON p.id = r.passenger_id
                WHERE r.id = $1::integer LIMIT 1
                `,
                [rideId]
            );

            const row = r.rows[0];
            if (!row) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Ride not found.' });
            }

            const isPassenger =
                actor.role === 'passenger' &&
                Number(row.passenger_id) === actor.id;
            const isAssignedDriver =
                actor.role === 'driver' &&
                row.driver_id !== null &&
                String(row.driver_id) === uid; // UID comparison

            if (!isPassenger && !isAssignedDriver) {
                return res.status(403).json({
                    success: false,
                    message: 'You do not have access to this ride.',
                });
            }

            return res
                .status(200)
                .json({ success: true, ride: mapRideRow(row) });
        } catch (error) {
            console.error('❌ GET /rides/:id error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to fetch ride.' });
        }
    }
);

/* ===========================================================================
 | GET /rides/:id/status — lightweight status poll
 * =========================================================================== */

router.get(
    '/rides/:id/status',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);
            if (!uid) {
                return res
                    .status(401)
                    .json({ success: false, message: 'Unauthenticated.' });
            }

            const rideId = toIntParam(req.params.id);
            if (rideId === null) {
                return res
                    .status(400)
                    .json({ success: false, message: 'Invalid ride ID.' });
            }

            const actor = await resolveActor(uid);
            if (!actor) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Profile not found.' });
            }

            const r = await pool.query(
                `
                SELECT ${RIDE_SELECT_COLUMNS},
                       ${PASSENGER_JOIN_COLUMNS}
                FROM public.rides r
                LEFT JOIN public.passengers p ON p.id = r.passenger_id
                WHERE r.id = $1::integer LIMIT 1
                `,
                [rideId]
            );

            const row = r.rows[0];
            if (!row) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Ride not found.' });
            }

            const isPassenger =
                actor.role === 'passenger' &&
                Number(row.passenger_id) === actor.id;
            const isAssignedDriver =
                actor.role === 'driver' &&
                row.driver_id !== null &&
                String(row.driver_id) === uid;

            if (!isPassenger && !isAssignedDriver) {
                return res.status(403).json({
                    success: false,
                    message: 'You do not have access to this ride.',
                });
            }

            return res
                .status(200)
                .json({ success: true, ride: mapRideRow(row) });
        } catch (error) {
            console.error('❌ GET /rides/:id/status error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to fetch ride status.' });
        }
    }
);

/* ===========================================================================
 | POST /rides/:id/accept — driver accepts a ride
 |
 | Stores driver_id = Firebase UID so trigger `enforce_driver_minimum_balance`
 | and `notify_passenger_ride_accepted` fire correctly. Wallet failures are
 | returned as 402.
 * =========================================================================== */

router.post(
    '/rides/:id/accept',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);
            if (!uid) {
                return res
                    .status(401)
                    .json({ success: false, message: 'Unauthenticated.' });
            }

            const rideId = toIntParam(req.params.id);
            if (rideId === null) {
                return res
                    .status(400)
                    .json({ success: false, message: 'Invalid ride ID.' });
            }

            const driverResult = await pool.query(
                `SELECT id, uid, full_name, status, is_online, is_available
                 FROM public.drivers WHERE uid = $1::text LIMIT 1`,
                [uid]
            );

            if (driverResult.rows.length === 0) {
                return res.status(403).json({
                    success: false,
                    message: 'Only drivers can accept rides.',
                });
            }

            const driver = driverResult.rows[0];

            if (driver.status !== 'approved') {
                return res.status(403).json({
                    success: false,
                    message: 'Your driver account is not approved.',
                });
            }
            if (!driver.is_online) {
                return res
                    .status(403)
                    .json({ success: false, message: 'You are offline.' });
            }

            // Atomic claim: only succeeds if ride is still 'requested' and
            // either broadcast (driver_id NULL) or directed to this driver.
            let updateResult;
            try {
                updateResult = await pool.query(
                    `
                    UPDATE public.rides
                    SET driver_id = $1::text,
                        status = 'accepted',
                        updated_at = NOW()
                    WHERE id = $2::integer
                      AND status = 'requested'
                      AND (driver_id IS NULL OR driver_id = $1::text)
                    RETURNING *
                    `,
                    [uid, rideId]
                );
            } catch (triggerError: any) {
                // `enforce_driver_minimum_balance` raises SQLSTATE 23514.
                if (triggerError?.code === '23514') {
                    return res.status(402).json({
                        success: false,
                        code: 'INSUFFICIENT_BALANCE',
                        message:
                            triggerError?.message ??
                            'Insufficient wallet balance to accept rides.',
                    });
                }
                throw triggerError;
            }

            if (updateResult.rows.length === 0) {
                const existing = await pool.query(
                    `SELECT id, driver_id, status FROM public.rides
                     WHERE id = $1::integer`,
                    [rideId]
                );
                if (existing.rows.length === 0) {
                    return res.status(404).json({
                        success: false,
                        message: 'Ride not found.',
                    });
                }
                const ride = existing.rows[0];
                if (ride.driver_id !== null && String(ride.driver_id) !== uid) {
                    return res.status(409).json({
                        success: false,
                        code: 'RIDE_ALREADY_TAKEN',
                        message: 'This ride has already been accepted by another driver.',
                    });
                }
                if (ride.status !== 'requested') {
                    return res.status(409).json({
                        success: false,
                        code: 'RIDE_NOT_AVAILABLE',
                        status: ride.status,
                        message: `This ride is no longer available (status: ${ride.status}).`,
                    });
                }
                return res.status(409).json({
                    success: false,
                    message: 'Unable to accept this ride.',
                });
            }

            const acceptedRow = updateResult.rows[0];

            // Re-fetch with joins for the response.
            const fullResult = await pool.query(
                `
                SELECT ${RIDE_SELECT_COLUMNS},
                       ${PASSENGER_JOIN_COLUMNS}
                FROM public.rides r
                LEFT JOIN public.passengers p ON p.id = r.passenger_id
                WHERE r.id = $1::integer LIMIT 1
                `,
                [rideId]
            );

            return res.status(200).json({
                success: true,
                message: 'Ride accepted.',
                ride: mapRideRow(fullResult.rows[0] ?? acceptedRow),
            });
        } catch (error) {
            console.error('❌ POST /rides/:id/accept error:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to accept ride.',
            });
        }
    }
);

/* ===========================================================================
 | POST /rides/:id/arrive — driver marks arrival at pickup
 * =========================================================================== */

router.post(
    '/rides/:id/arrive',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);
            if (!uid) {
                return res
                    .status(401)
                    .json({ success: false, message: 'Unauthenticated.' });
            }

            const rideId = toIntParam(req.params.id);
            if (rideId === null) {
                return res
                    .status(400)
                    .json({ success: false, message: 'Invalid ride ID.' });
            }

            const driverCheck = await pool.query(
                `SELECT id FROM public.drivers WHERE uid = $1::text LIMIT 1`,
                [uid]
            );
            if (driverCheck.rows.length === 0) {
                return res.status(403).json({
                    success: false,
                    message: 'Only the assigned driver can mark arrival.',
                });
            }

            // Idempotent: accepted → arrived; arrived → arrived.
            const updateResult = await pool.query(
                `
                UPDATE public.rides
                   SET status = 'arrived',
                       updated_at = NOW()
                 WHERE id = $1::integer
                   AND driver_id = $2::text
                   AND status IN ('accepted', 'arrived')
                 RETURNING *
                `,
                [rideId, uid]
            );

            if (updateResult.rows.length === 0) {
                const existing = await pool.query(
                    `SELECT id, driver_id, status FROM public.rides
                     WHERE id = $1::integer`,
                    [rideId]
                );
                if (existing.rows.length === 0) {
                    return res
                        .status(404)
                        .json({ success: false, message: 'Ride not found.' });
                }
                const ride = existing.rows[0];
                if (String(ride.driver_id) !== uid) {
                    return res.status(403).json({
                        success: false,
                        message: 'This ride is not assigned to you.',
                    });
                }
                return res.status(409).json({
                    success: false,
                    code: 'INVALID_RIDE_STATUS',
                    status: ride.status,
                    message: `Cannot mark ride as arrived from status "${ride.status}".`,
                });
            }

            const updated = updateResult.rows[0];

            // Notify passenger (no DB trigger for this transition).
            if (updated.passenger_id) {
                await notifyPassenger({
                    passengerId: Number(updated.passenger_id),
                    title: 'Driver Arrived',
                    body: 'Your driver has arrived at the pickup point.',
                    notificationType: 'driver_arrived',
                    status: 'arrived',
                    rideId,
                    extraData: { driverId: uid },
                });
            }

            const fullResult = await pool.query(
                `
                SELECT ${RIDE_SELECT_COLUMNS},
                       ${PASSENGER_JOIN_COLUMNS}
                FROM public.rides r
                LEFT JOIN public.passengers p ON p.id = r.passenger_id
                WHERE r.id = $1::integer LIMIT 1
                `,
                [rideId]
            );

            return res.status(200).json({
                success: true,
                message: 'Ride marked as arrived.',
                ride: mapRideRow(fullResult.rows[0] ?? updated),
            });
        } catch (error) {
            console.error('❌ POST /rides/:id/arrive error:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to mark ride as arrived.',
            });
        }
    }
);

/* ===========================================================================
 | POST /rides/:id/start — driver starts the ride
 * =========================================================================== */

router.post(
    '/rides/:id/start',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);
            if (!uid) {
                return res
                    .status(401)
                    .json({ success: false, message: 'Unauthenticated.' });
            }

            const rideId = toIntParam(req.params.id);
            if (rideId === null) {
                return res
                    .status(400)
                    .json({ success: false, message: 'Invalid ride ID.' });
            }

            const driverCheck = await pool.query(
                `SELECT id FROM public.drivers WHERE uid = $1::text LIMIT 1`,
                [uid]
            );
            if (driverCheck.rows.length === 0) {
                return res.status(403).json({
                    success: false,
                    message: 'Only the assigned driver can start the ride.',
                });
            }

            const updateResult = await pool.query(
                `
                UPDATE public.rides
                   SET status = 'started',
                       updated_at = NOW()
                 WHERE id = $1::integer
                   AND driver_id = $2::text
                   AND status IN ('arrived', 'started')
                 RETURNING *
                `,
                [rideId, uid]
            );

            if (updateResult.rows.length === 0) {
                const existing = await pool.query(
                    `SELECT id, driver_id, status FROM public.rides
                     WHERE id = $1::integer`,
                    [rideId]
                );
                if (existing.rows.length === 0) {
                    return res
                        .status(404)
                        .json({ success: false, message: 'Ride not found.' });
                }
                const ride = existing.rows[0];
                if (String(ride.driver_id) !== uid) {
                    return res.status(403).json({
                        success: false,
                        message: 'This ride is not assigned to you.',
                    });
                }
                return res.status(409).json({
                    success: false,
                    code: 'INVALID_RIDE_STATUS',
                    status: ride.status,
                    message: `Cannot start ride from status "${ride.status}".`,
                });
            }

            const updated = updateResult.rows[0];

            if (updated.passenger_id) {
                await notifyPassenger({
                    passengerId: Number(updated.passenger_id),
                    title: 'Ride Started',
                    body: 'Your ride has started. Enjoy your trip!',
                    notificationType: 'ride_started',
                    status: 'started',
                    rideId,
                    extraData: { driverId: uid },
                });
            }

            const fullResult = await pool.query(
                `
                SELECT ${RIDE_SELECT_COLUMNS},
                       ${PASSENGER_JOIN_COLUMNS}
                FROM public.rides r
                LEFT JOIN public.passengers p ON p.id = r.passenger_id
                WHERE r.id = $1::integer LIMIT 1
                `,
                [rideId]
            );

            return res.status(200).json({
                success: true,
                message: 'Ride started.',
                ride: mapRideRow(fullResult.rows[0] ?? updated),
            });
        } catch (error) {
            console.error('❌ POST /rides/:id/start error:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to start ride.',
            });
        }
    }
);

/* ===========================================================================
 | POST /rides/:id/complete — driver marks the ride completed
 |
 | The `charge_driver_commission`, `notify_driver_ride_completed` and
 | `notify_passenger_ride_finished` triggers handle the wallet credit and
 | notifications. This handler only flips the status and frees the driver.
 * =========================================================================== */

router.post(
    '/rides/:id/complete',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);
            if (!uid) {
                return res
                    .status(401)
                    .json({ success: false, message: 'Unauthenticated.' });
            }

            const rideId = toIntParam(req.params.id);
            if (rideId === null) {
                return res
                    .status(400)
                    .json({ success: false, message: 'Invalid ride ID.' });
            }

            const driverCheck = await pool.query(
                `SELECT id FROM public.drivers WHERE uid = $1::text LIMIT 1`,
                [uid]
            );
            if (driverCheck.rows.length === 0) {
                return res.status(403).json({
                    success: false,
                    message: 'Only the assigned driver can complete the ride.',
                });
            }

            const updateResult = await pool.query(
                `
                UPDATE public.rides
                   SET status = 'completed',
                       completed_at = COALESCE(completed_at, NOW()),
                       updated_at = NOW()
                 WHERE id = $1::integer
                   AND driver_id = $2::text
                   AND status IN ('started', 'arrived')
                 RETURNING *
                `,
                [rideId, uid]
            );

            if (updateResult.rows.length === 0) {
                const existing = await pool.query(
                    `SELECT id, driver_id, status FROM public.rides
                     WHERE id = $1::integer`,
                    [rideId]
                );
                if (existing.rows.length === 0) {
                    return res
                        .status(404)
                        .json({ success: false, message: 'Ride not found.' });
                }
                const ride = existing.rows[0];
                if (String(ride.driver_id) !== uid) {
                    return res.status(403).json({
                        success: false,
                        message: 'This ride is not assigned to you.',
                    });
                }
                return res.status(409).json({
                    success: false,
                    code: 'INVALID_RIDE_STATUS',
                    status: ride.status,
                    message: `Cannot complete ride from status "${ride.status}".`,
                });
            }

            const updated = updateResult.rows[0];

            // Make the driver available again.
            await restoreDriverAvailability(pool, uid);

            const fullResult = await pool.query(
                `
                SELECT ${RIDE_SELECT_COLUMNS},
                       ${PASSENGER_JOIN_COLUMNS}
                FROM public.rides r
                LEFT JOIN public.passengers p ON p.id = r.passenger_id
                WHERE r.id = $1::integer LIMIT 1
                `,
                [rideId]
            );

            return res.status(200).json({
                success: true,
                message: 'Ride completed.',
                ride: mapRideRow(fullResult.rows[0] ?? updated),
            });
        } catch (error) {
            console.error('❌ POST /rides/:id/complete error:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to complete ride.',
            });
        }
    }
);

/* ===========================================================================
 | POST /rides/:id/cancel — driver (or passenger) cancels the ride
 * =========================================================================== */

router.post(
    '/rides/:id/cancel',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);
            if (!uid) {
                return res
                    .status(401)
                    .json({ success: false, message: 'Unauthenticated.' });
            }

            const rideId = toIntParam(req.params.id);
            if (rideId === null) {
                return res
                    .status(400)
                    .json({ success: false, message: 'Invalid ride ID.' });
            }

            const actor = await resolveActor(uid);
            if (!actor) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Profile not found.' });
            }

            const existing = await pool.query(
                `SELECT id, passenger_id, driver_id, status
                 FROM public.rides WHERE id = $1::integer`,
                [rideId]
            );
            if (existing.rows.length === 0) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Ride not found.' });
            }

            const ride = existing.rows[0];

            const isPassenger =
                actor.role === 'passenger' &&
                Number(ride.passenger_id) === actor.id;
            const isAssignedDriver =
                actor.role === 'driver' &&
                ride.driver_id !== null &&
                String(ride.driver_id) === uid;

            if (!isPassenger && !isAssignedDriver) {
                return res.status(403).json({
                    success: false,
                    message: 'You do not have permission to cancel this ride.',
                });
            }

            if (!['requested', 'accepted', 'arrived', 'started'].includes(ride.status)) {
                return res.status(409).json({
                    success: false,
                    code: 'INVALID_RIDE_STATUS',
                    status: ride.status,
                    message: `Cannot cancel ride from status "${ride.status}".`,
                });
            }

            await pool.query(
                `UPDATE public.rides
                    SET status = 'cancelled',
                        updated_at = NOW()
                  WHERE id = $1::integer`,
                [rideId]
            );

            // If a driver was assigned, free them up again.
            if (ride.driver_id) {
                await restoreDriverAvailability(pool, String(ride.driver_id));
            }

            return res.status(200).json({ success: true, message: 'Ride cancelled.' });
        } catch (error) {
            console.error('❌ POST /rides/:id/cancel error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to cancel ride.' });
        }
    }
);

/* ===========================================================================
 | POST /driver/decline-ride — remove a request from this driver's list
 |
 | The current schema has no persistent per-driver decline table, so this
 | is a no-op on the server. The client removes the ride locally; the ride
 | remains visible to other drivers and will eventually expire or be taken.
 * =========================================================================== */

router.post(
    '/driver/decline-ride',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        try {
            const uid = getAuthenticatedUid(req);
            if (!uid) {
                return res
                    .status(401)
                    .json({ success: false, message: 'Unauthenticated.' });
            }

            const rideId = toIntParam(req.body?.rideId);
            if (rideId === null) {
                return res
                    .status(400)
                    .json({ success: false, message: 'Invalid ride ID.' });
            }

            return res
                .status(200)
                .json({ success: true, message: 'Ride removed from your list.' });
        } catch (error) {
            console.error('❌ POST /driver/decline-ride error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to decline ride.' });
        }
    }
);

export default router;