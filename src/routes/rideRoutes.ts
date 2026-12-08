import { Router, Response } from 'express';
import pool from '../config/database';
import { firebaseMessaging } from '../config/firebase';
import {
    generateReference,
    initializeMobileMoneyCharge,
    type PaystackProvider,
} from '../services/paystackService';
import {
    verifyFirebaseToken,
    AuthenticatedRequest,
} from '../middleware/firebaseAdmin';

const router = Router();

/*
|--------------------------------------------------------------------------
| Constants
|--------------------------------------------------------------------------
|
| Commission rate fallback. The DB triggers (enforce_flat_commission,
| settle_paid_ride) currently hard-code 0.10, so this only matters when
| those triggers do NOT run (e.g. fare was written outside the trigger).
|
*/
const DEFAULT_COMMISSION_RATE = 0.15;

/*
|--------------------------------------------------------------------------
| Types
|--------------------------------------------------------------------------
|
| NOTE ON ID CONVENTION
| ---------------------
| The database schema expects rides.driver_id to hold the driver's
| Firebase UID (see triggers: "SELECT id FROM public.drivers
| WHERE uid = NEW.driver_id").  rides.passenger_id, by contrast, holds
| the numeric passengers PK.
|
| Consequently:
|   - every write/read/compare against rides.driver_id must use actor.uid
|   - every write/read/compare against rides.passenger_id uses actor.id
|
*/

interface LocationPoint {
    lat: number;
    lng: number;
}

type ActorRole = 'passenger' | 'driver';

interface Actor {
    role: ActorRole;
    id: number;     // numeric PK (passengers.id / drivers.id)
    uid: string;    // Firebase UID (passengers.firebase_uid / drivers.uid)
    fullName: string;
}

/*
|--------------------------------------------------------------------------
| Authentication Helpers
|--------------------------------------------------------------------------
*/

function getAuthenticatedUid(req: AuthenticatedRequest): string | null {
    const uid = req.decodedToken?.uid;
    if (!uid || typeof uid !== 'string' || !uid.trim()) {
        return null;
    }
    return uid.trim();
}

/**
 * Resolves the Firebase UID to a passenger OR driver row (driver wins
 * if the UID somehow exists in both tables — should never happen in
 * practice, but this prevents ambiguity).
 */
async function resolveActor(uid: string): Promise<Actor | null> {
    const [driverResult, passengerResult] = await Promise.all([
        pool.query(
            `SELECT id, uid, full_name FROM public.drivers
             WHERE uid = $1::text LIMIT 1`,
            [uid]
        ),
        pool.query(
            `SELECT id, firebase_uid, full_name FROM public.passengers
             WHERE firebase_uid = $1::text LIMIT 1`,
            [uid]
        ),
    ]);

    if (driverResult.rows.length > 0) {
        const row = driverResult.rows[0];
        return {
            role: 'driver',
            id: Number(row.id),
            uid: String(row.uid),
            fullName: row.full_name || 'Driver',
        };
    }

    if (passengerResult.rows.length > 0) {
        const row = passengerResult.rows[0];
        return {
            role: 'passenger',
            id: Number(row.id),
            uid: String(row.firebase_uid),
            fullName: row.full_name || 'Passenger',
        };
    }

    return null;
}

/*
|--------------------------------------------------------------------------
| Validation Helpers
|--------------------------------------------------------------------------
*/

function isValidLocation(value: unknown): value is LocationPoint {
    if (!value || typeof value !== 'object') return false;

    const location = value as Record<string, unknown>;
    const lat = Number(location.lat);
    const lng = Number(location.lng);

    return (
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        lat >= -90 &&
        lat <= 90 &&
        lng >= -180 &&
        lng <= 180
    );
}

function toNumber(
    value: unknown,
    fallback: number | null = null
): number | null {
    if (value === null || value === undefined || value === '') {
        return fallback;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function toIntParam(value: unknown): number | null {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
}

/*
|--------------------------------------------------------------------------
| Ride row mapping
|--------------------------------------------------------------------------
|
| Driver location lookup joins on d.uid = r.driver_id (UID convention).
|
*/

const RIDE_SELECT_COLUMNS = `
    r.*,
    ST_Y(r.pickup::geometry)      AS pickup_lat,
    ST_X(r.pickup::geometry)      AS pickup_lng,
    ST_Y(r.destination::geometry) AS destination_lat,
    ST_X(r.destination::geometry) AS destination_lng,
    (
        SELECT ST_Y(d.location::geometry)
        FROM public.drivers d
        WHERE d.uid = r.driver_id
        LIMIT 1
    ) AS driver_lat,
    (
        SELECT ST_X(d.location::geometry)
        FROM public.drivers d
        WHERE d.uid = r.driver_id
        LIMIT 1
    ) AS driver_lng
`;

function mapRideRow(row: any) {
    if (!row) return null;

    return {
        // bigint → JSON number so the Dart client never receives a string
        // for a value typed as int.
        id: row.id !== null && row.id !== undefined ? Number(row.id) : null,
        passengerId: row.passenger_id,
        // VARCHAR — the driver's Firebase UID.
        driverId: row.driver_id,
        status: row.status,
        rideType: row.ride_type,
        paymentMethod: row.payment_method,
        paymentStatus: row.payment_status,
        distance:
            row.distance !== null && row.distance !== undefined
                ? Number(row.distance)
                : null,
        duration: row.duration ?? null,
        fare:
            row.fare !== null && row.fare !== undefined
                ? Number(row.fare)
                : null,
        driverEarnings:
            row.driver_earnings !== null && row.driver_earnings !== undefined
                ? Number(row.driver_earnings)
                : null,
        tegaaraCommission:
            row.tegaara_commission !== null &&
                row.tegaara_commission !== undefined
                ? Number(row.tegaara_commission)
                : null,
        pickupAddress: row.pickup_address ?? null,
        destinationAddress: row.destination_address ?? null,
        pickup:
            row.pickup_lat !== null && row.pickup_lng !== null
                ? { lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) }
                : null,
        destination:
            row.destination_lat !== null && row.destination_lng !== null
                ? {
                    lat: Number(row.destination_lat),
                    lng: Number(row.destination_lng),
                }
                : null,
        pickup_lat: row.pickup_lat !== null ? Number(row.pickup_lat) : null,
        pickup_lng: row.pickup_lng !== null ? Number(row.pickup_lng) : null,
        dest_lat: row.destination_lat !== null ? Number(row.destination_lat) : null,
        dest_lng: row.destination_lng !== null ? Number(row.destination_lng) : null,
        driver_lat: row.driver_lat !== null && row.driver_lat !== undefined
            ? Number(row.driver_lat) : null,
        driver_lng: row.driver_lng !== null && row.driver_lng !== undefined
            ? Number(row.driver_lng) : null,
        requestedAt: row.requested_at ?? null,
        completedAt: row.completed_at ?? null,
        updatedAt: row.updated_at ?? null,
    };
}

/*
|--------------------------------------------------------------------------
| DRIVER AVAILABILITY HELPER
|--------------------------------------------------------------------------
*/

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
                    WHEN status = 'approved'
                     AND is_online = true
                    THEN true
                    ELSE false
                END,
            updated_at = NOW()
        WHERE uid = $1::text
        `,
        [driverUid]
    );
}

/*
|--------------------------------------------------------------------------
| DRIVER NOTIFICATION PERSISTENCE
|--------------------------------------------------------------------------
*/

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

/*
|--------------------------------------------------------------------------
| FCM
|--------------------------------------------------------------------------
*/

async function sendFcmNotification(
    token: string,
    title: string,
    body: string,
    data: Record<string, string>
): Promise<void> {
    if (!token || !token.trim()) return;

    const enrichedData: Record<string, string> = {
        ...data,
        title,
        body,
    };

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
                await pool.query(
                    `DELETE FROM public.fcm_tokens WHERE token = $1`,
                    [token]
                );
            } catch (deleteError) {
                console.error(
                    '❌ Failed deleting invalid FCM token:',
                    deleteError
                );
            }
        }
        console.error('❌ FCM notification error:', error);
    }
}

/*
|--------------------------------------------------------------------------
| Notify Nearby Drivers  (broadcast — used when NO specific driver)
|--------------------------------------------------------------------------
*/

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
            SELECT DISTINCT
                d.id      AS driver_pk,
                d.uid,
                ft.token
            FROM public.drivers d
            INNER JOIN public.fcm_tokens ft
                ON ft.user_id = d.uid
            WHERE d.is_online = true
              AND d.is_available = true
              AND d.status = 'approved'
              AND ft.token IS NOT NULL
              AND EXISTS (
                    SELECT 1
                    FROM public.driver_subscriptions ds
                    WHERE ds.driver_id = d.id
                      AND ds.status IN ('active', 'trial')
                      AND ds.starts_at <= NOW()
                      AND ds.expires_at > NOW()
              )
              AND ST_DWithin(
                    d.location::geography,
                    ST_SetSRID(
                        ST_MakePoint(
                            $1::double precision,
                            $2::double precision
                        ),
                        4326
                    )::geography,
                    $3::double precision
              )
            `,
            [pickupLng, pickupLat, radiusMeters]
        );

        const tokens = result.rows
            .map((row) => row.token)
            .filter(
                (token): token is string =>
                    typeof token === 'string' && token.trim().length > 0
            );

        if (tokens.length === 0) {
            console.log(
                `ℹ️ No nearby subscribed drivers with FCM tokens for ride ${rideId}`
            );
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
                        destinationAddress:
                            rideData.destination_address ?? '',
                        fare: rideData.fare ?? 0,
                        rideType: rideData.ride_type ?? 'standard',
                        status: 'requested',
                    },
                })
            )
        );

        const title = 'New Ride Request';

        const body =
            `${rideData.passenger_name || 'A passenger'} ` +
            `needs a ride from ` +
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
            `📨 Ride ${rideId}: ` +
            `${response.successCount} driver notifications sent, ` +
            `${response.failureCount} failed`
        );

        if (response.failureCount > 0) {
            for (let i = 0; i < response.responses.length; i++) {
                const notificationResult = response.responses[i];
                if (!notificationResult.success) {
                    const token = tokens[i];
                    const errorCode = notificationResult.error?.code;
                    if (
                        errorCode ===
                        'messaging/invalid-registration-token' ||
                        errorCode ===
                        'messaging/registration-token-not-registered'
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

/*
|--------------------------------------------------------------------------
| Notify Specific Driver  (targeted — used when passenger tapped a driver)
|--------------------------------------------------------------------------
|
| Accepts the driver's numeric PK for the notification lookup, because
| the caller (POST /rides) already validates the driver by PK.
|
*/
async function notifySpecificDriver(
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
                d.id           AS driver_pk,
                d.uid,
                (
                    SELECT ft.token
                    FROM public.fcm_tokens ft
                    WHERE ft.user_id = d.uid
                      AND ft.token IS NOT NULL
                    ORDER BY ft.updated_at DESC NULLS LAST
                    LIMIT 1
                ) AS token
            FROM public.drivers d
            WHERE d.id = $1::integer
              AND d.is_online = true
              AND d.is_available = true
              AND d.status = 'approved'
              AND EXISTS (
                    SELECT 1
                    FROM public.driver_subscriptions ds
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
                `ℹ️ Specific driver ${driverId} is not eligible right now ` +
                `for ride ${rideId} (state changed after availability check).`
            );
            return;
        }

        const row = result.rows[0];
        const token: string | null = row.token;

        const notifyMessage =
            `${rideData.passenger_name || 'A passenger'} → ` +
            `${rideData.destination_address || 'destination'}`;

        await insertDriverNotification(pool, {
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
                directed: true,
            },
        });

        if (!token) {
            console.log(
                `ℹ️ Driver ${driverId} has no FCM token; ` +
                `notification stored in driver_notifications only ` +
                `(ride ${rideId}).`
            );
            return;
        }

        const title = 'New Ride Request';

        const body =
            `${rideData.passenger_name || 'A passenger'} ` +
            `needs a ride from ` +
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
            `📨 Ride ${rideId}: directed notification sent to driver ${driverId}`
        );
    } catch (error) {
        console.error(
            `❌ Error notifying specific driver ${driverId} for ride ${rideId}:`,
            error
        );
    }
}

/*
|--------------------------------------------------------------------------
| Notify Passenger (generic helper for ride lifecycle events)
|--------------------------------------------------------------------------
*/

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

async function notifyPassenger(
    params: PassengerNotifyInput
): Promise<void> {
    try {
        const tokenResult = await pool.query(
            `
            SELECT ft.token
            FROM public.fcm_tokens ft
            INNER JOIN public.passengers p
                ON p.firebase_uid = ft.user_id
            WHERE p.id = $1
              AND ft.token IS NOT NULL
            ORDER BY ft.updated_at DESC NULLS LAST
            LIMIT 1
            `,
            [params.passengerId]
        );

        const token = tokenResult.rows[0]?.token;

        if (!token) {
            console.log(
                `ℹ️ No FCM token for passenger ${params.passengerId} ` +
                `(ride ${params.rideId}, status=${params.status})`
            );
            return;
        }

        await sendFcmNotification(
            token,
            params.title,
            params.body,
            {
                role: 'passenger',
                notificationType: params.notificationType,
                targetScreen: params.targetScreen ?? 'track_ride',
                status: params.status,
                rideId: String(params.rideId),
                ...(params.extraData ?? {}),
            }
        );
    } catch (error) {
        console.error('❌ notifyPassenger failed:', error);
    }
}

/*
|--------------------------------------------------------------------------
| Notify a specific driver about a lifecycle change on their ride
|--------------------------------------------------------------------------
|
| Takes the driver's UID (matches rides.driver_id and drivers.uid).
|
*/
async function notifyDriverAboutRide(
    driverUid: string,
    title: string,
    body: string,
    data: Record<string, string>
): Promise<void> {
    try {
        const tokenResult = await pool.query(
            `
            SELECT token
            FROM public.fcm_tokens
            WHERE user_id = $1::text
              AND token IS NOT NULL
            ORDER BY updated_at DESC NULLS LAST
            LIMIT 1
            `,
            [driverUid]
        );

        const token = tokenResult.rows[0]?.token;
        if (!token) return;

        await sendFcmNotification(token, title, body, {
            role: 'driver',
            ...data,
        });
    } catch (error) {
        console.error('❌ notifyDriverAboutRide failed:', error);
    }
}

/* =========================================================================
 * ============================  CREATE RIDE  ==============================
 * =========================================================================
 */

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
                return res.status(401).json({
                    success: false,
                    message: 'Unauthenticated.',
                });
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
                driver_id, // numeric PK of the driver the passenger tapped
            } = req.body;

            console.log('🔥 Creating ride for Firebase UID:', uid);

            const passengerResult = await pool.query(
                `
                SELECT id, firebase_uid, full_name, profile_photo_url
                FROM public.passengers
                WHERE firebase_uid = $1::text
                LIMIT 1
                `,
                [uid]
            );

            if (passengerResult.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Passenger profile not found.',
                });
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

            // =========================================================
            // DRIVER AVAILABILITY CHECK
            // =========================================================
            // requestedDriverId  → numeric PK (used for notifications)
            // requestedDriverUid → Firebase UID (written to rides.driver_id)
            let requestedDriverId: number | null = null;
            let requestedDriverUid: string | null = null;

            if (
                driver_id !== null &&
                driver_id !== undefined &&
                driver_id !== ''
            ) {
                const parsedDriverId = Number(driver_id);

                if (
                    !Number.isInteger(parsedDriverId) ||
                    parsedDriverId <= 0
                ) {
                    return res.status(400).json({
                        success: false,
                        code: 'INVALID_DRIVER_ID',
                        message: 'The selected driver is invalid.',
                    });
                }

                const driverCheck = await pool.query(
                    `
                    SELECT
                        d.id,
                        d.uid,
                        d.status,
                        d.is_online,
                        d.is_available,
                        EXISTS (
                            SELECT 1
                            FROM public.driver_subscriptions ds
                            WHERE ds.driver_id = d.id
                              AND ds.status IN ('active', 'trial')
                              AND ds.starts_at <= NOW()
                              AND ds.expires_at > NOW()
                        ) AS has_active_subscription,
                        EXISTS (
                            SELECT 1
                            FROM public.rides r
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
                        message:
                            'The selected driver could not be found.',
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
                            'The selected driver is offline right now. ' +
                            'Please choose another driver.',
                    });
                }

                if (!targetDriver.is_available || targetDriver.has_active_ride) {
                    return res.status(400).json({
                        success: false,
                        code: 'DRIVER_BUSY',
                        message:
                            'The selected driver is busy on another ride. ' +
                            'Please choose another driver.',
                    });
                }

                if (!targetDriver.has_active_subscription) {
                    return res.status(400).json({
                        success: false,
                        code: 'DRIVER_NO_SUBSCRIPTION',
                        message:
                            'The selected driver cannot accept rides right now. ' +
                            'Please choose another driver.',
                    });
                }

                requestedDriverId = parsedDriverId;
                requestedDriverUid = String(targetDriver.uid);
            }

            const activeRideResult = await pool.query(
                `
                SELECT id
                FROM public.rides
                WHERE passenger_id = $1::integer
                  AND status IN ('requested','accepted','arrived','started')
                ORDER BY requested_at DESC
                LIMIT 1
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

            const outstandingPayment = await pool.query(
                `SELECT id, fare, payment_method
                   FROM public.rides
                  WHERE passenger_id = $1::integer
                    AND status = 'completed'
                    AND payment_status <> 'paid'
                    AND payment_method IN ('mtn_momo', 'telecel_cash', 'airteltigo_money')
                  ORDER BY completed_at DESC NULLS LAST
                  LIMIT 1`,
                [passenger.id]
            );

            if ((outstandingPayment.rowCount ?? 0) > 0) {
                return res.status(402).json({
                    success: false,
                    code: 'OUTSTANDING_RIDE_PAYMENT',
                    message: 'Please settle your previous completed ride payment before requesting another ride.',
                    rideId: outstandingPayment.rows[0].id,
                    amount: Number(outstandingPayment.rows[0].fare),
                });
            }

            const rideDistance = toNumber(distance, 0) ?? 0;
            const rideDuration = Math.round(toNumber(duration, 0) ?? 0);
            const rideFare = toNumber(fare, 0) ?? 0;

            if (rideDistance < 0 || rideDuration < 0 || rideFare < 0) {
                return res.status(400).json({
                    success: false,
                    message:
                        'Distance, duration and fare cannot be negative.',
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
                    $1::integer,
                    $13::text,

                    ST_SetSRID(
                        ST_MakePoint(
                            $2::double precision,
                            $3::double precision
                        ),
                        4326
                    ),

                    ST_SetSRID(
                        ST_MakePoint(
                            $4::double precision,
                            $5::double precision
                        ),
                        4326
                    ),

                    $6::numeric,
                    $7::integer,
                    $8::numeric,
                    $9::varchar,
                    'pending'::varchar,
                    'requested'::varchar,
                    $10::varchar,
                    $11::text,
                    $12::text,
                    NULL::numeric,
                    NULL::numeric,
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
                    // rides.driver_id holds the Firebase UID (see schema)
                    requestedDriverUid,
                ]
            );

            const ride = insertResult.rows[0];

            console.log(
                `✅ Ride ${ride.id} created for passenger UID ${uid}` +
                (requestedDriverId
                    ? ` (directed to driver ${requestedDriverId})`
                    : ' (broadcast)')
            );

            // =========================================================
            // Directed vs broadcast notification
            // =========================================================
            const notificationPayload = {
                passenger_name: passenger.full_name || 'Passenger',
                pickup_address: pickup_address || '',
                destination_address: destination_address || '',
                fare: rideFare,
                ride_type: rideType,
            };

            if (requestedDriverId !== null) {
                await notifySpecificDriver(
                    requestedDriverId,
                    ride.id,
                    pickupLat,
                    pickupLng,
                    notificationPayload
                );
            } else {
                await notifyNearbyDrivers(
                    ride.id,
                    pickupLat,
                    pickupLng,
                    notificationPayload
                );
            }

            return res.status(201).json({
                success: true,
                // bigint → number
                rideId: Number(ride.id),
                ride: {
                    ...ride,
                    id: Number(ride.id),
                    pickup: { lat: pickupLat, lng: pickupLng },
                    destination: {
                        lat: destinationLat,
                        lng: destinationLng,
                    },
                },
                directedDriverId: requestedDriverId,
                paymentRequired: false,
                rideStatus: 'requested',
                message: requestedDriverId !== null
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

/* =========================================================================
 * =========================  GET CURRENT RIDE  ============================
 * =========================================================================
 * Returns the caller's current active ride, or `{ ride: null }` if none.
 * A driver sees only rides already assigned to them (accepted/arrived/
 * started); pending requests are surfaced through driver_notifications
 * and the ride-details endpoint by id.
 */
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

            let rideRow: any;

            if (actor.role === 'passenger') {
                const r = await pool.query(
                    `
                    SELECT ${RIDE_SELECT_COLUMNS}
                    FROM public.rides r
                    WHERE r.passenger_id = $1::integer
                      AND r.status IN ('requested','accepted','arrived','started')
                    ORDER BY r.requested_at DESC
                    LIMIT 1
                    `,
                    [actor.id]
                );
                rideRow = r.rows[0];
            } else {
                const r = await pool.query(
                    `
                    SELECT ${RIDE_SELECT_COLUMNS}
                    FROM public.rides r
                    WHERE r.driver_id = $1::text
                      AND r.status IN ('accepted','arrived','started')
                    ORDER BY r.requested_at DESC
                    LIMIT 1
                    `,
                    [actor.uid]   // driver_id holds the UID
                );
                rideRow = r.rows[0];
            }

            return res.status(200).json({
                success: true,
                ride: rideRow ? mapRideRow(rideRow) : null,
            });
        } catch (error) {
            console.error('❌ GET /rides/current error:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to fetch current ride.',
            });
        }
    }
);

/* =========================================================================
 * =========================  RIDE HISTORY  ================================
 * =========================================================================
 * Paginated ride history for the authenticated user. Includes terminal
 * and in-progress rides.
 */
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

            const page = Math.max(Number(req.query.page) || 1, 1);
            const limit = Math.min(
                Math.max(Number(req.query.limit) || 20, 1),
                100
            );
            const offset = (page - 1) * limit;

            // passengers: passenger_id is an integer (PK)
            // drivers:    driver_id is a varchar holding the Firebase UID
            const filterColumn =
                actor.role === 'passenger' ? 'passenger_id' : 'driver_id';
            const filterValue: number | string =
                actor.role === 'passenger' ? actor.id : actor.uid;

            const countResult = await pool.query(
                `SELECT COUNT(*)::int AS total
                 FROM public.rides
                 WHERE ${filterColumn} = $1`,
                [filterValue]
            );
            const total = countResult.rows[0]?.total ?? 0;

            const dataResult = await pool.query(
                `
                SELECT ${RIDE_SELECT_COLUMNS}
                FROM public.rides r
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
                    page,
                    limit,
                    total,
                    totalPages: Math.ceil(total / limit) || 0,
                },
            });
        } catch (error) {
            console.error('❌ GET /rides/history error:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to fetch ride history.',
            });
        }
    }
);

/* =========================================================================
 * ========================  DRIVER LIVE LOCATION  =========================
 * =========================================================================
 * Driver live-location update. Only the assigned driver may publish a
 * location, and only while the ride is in the started state.
 */
router.post(
    '/rides/:id/location',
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

            const rideId = toIntParam(req.params.id);
            if (rideId === null) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid ride ID.',
                });
            }

            const latitude = toNumber(req.body?.latitude);
            const longitude = toNumber(req.body?.longitude);
            if (
                latitude === null || longitude === null ||
                latitude < -90 || latitude > 90 ||
                longitude < -180 || longitude > 180
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Valid latitude and longitude are required.',
                });
            }

            const actor = await resolveActor(uid);
            if (!actor || actor.role !== 'driver') {
                return res.status(403).json({
                    success: false,
                    message: 'Only the assigned driver can update this location.',
                });
            }

            const rideResult = await pool.query(
                `SELECT id, driver_id, status
                 FROM public.rides
                 WHERE id = $1::integer
                 LIMIT 1`,
                [rideId]
            );
            const ride = rideResult.rows[0];
            if (!ride) {
                return res.status(404).json({
                    success: false,
                    message: 'Ride not found.',
                });
            }

            // driver_id holds the UID — compare against actor.uid
            if (String(ride.driver_id) !== actor.uid) {
                return res.status(403).json({
                    success: false,
                    message: 'You are not assigned to this ride.',
                });
            }

            if (ride.status !== 'started') {
                return res.status(409).json({
                    success: false,
                    message: 'Live location updates are available only after the ride starts.',
                });
            }

            await pool.query(
                `UPDATE public.drivers
                 SET location = ST_SetSRID(
                     ST_MakePoint($1::double precision, $2::double precision),
                     4326
                 )::geography,
                 current_longitude = $1::numeric,
                 current_latitude = $2::numeric,
                 last_location_update = NOW(),
                 updated_at = NOW()
                 WHERE id = $3::bigint`,
                [longitude, latitude, actor.id]
            );

            return res.status(200).json({
                success: true,
                message: 'Driver location updated.',
                driver_lat: latitude,
                driver_lng: longitude,
                updated_at: new Date().toISOString(),
            });
        } catch (error) {
            console.error('❌ POST /rides/:id/location error:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to update driver location.',
            });
        }
    }
);

/* =========================================================================
 * =========================  GET RIDE BY ID  ==============================
 * =========================================================================
 * Only the ride's passenger or assigned driver may read it.
 */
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
                SELECT ${RIDE_SELECT_COLUMNS}
                FROM public.rides r
                WHERE r.id = $1::integer
                LIMIT 1
                `,
                [rideId]
            );

            const rideRow = r.rows[0];
            if (!rideRow) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Ride not found.' });
            }

            const isPassenger =
                actor.role === 'passenger' &&
                Number(rideRow.passenger_id) === actor.id;
            const isAssignedDriver =
                actor.role === 'driver' &&
                rideRow.driver_id !== null &&
                String(rideRow.driver_id) === actor.uid;

            if (!isPassenger && !isAssignedDriver) {
                return res.status(403).json({
                    success: false,
                    message: 'You do not have access to this ride.',
                });
            }

            return res
                .status(200)
                .json({ success: true, ride: mapRideRow(rideRow) });
        } catch (error) {
            console.error('❌ GET /rides/:id error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to fetch ride.' });
        }
    }
);

/* =========================================================================
 * =========================  ACCEPT RIDE  =================================
 * =========================================================================
 * Driver accepts a ride. Works for both directed (driver_id pre-set)
 * and broadcast (driver_id NULL) rides. Atomic update prevents two
 * drivers from accepting the same broadcast ride simultaneously.
 */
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

            // Resolve driver
            const driverResult = await pool.query(
                `
                SELECT
                    d.id, d.uid, d.full_name, d.status,
                    d.is_online, d.is_available,
                    EXISTS (
                        SELECT 1
                        FROM public.driver_subscriptions ds
                        WHERE ds.driver_id = d.id
                          AND ds.status IN ('active', 'trial')
                          AND ds.starts_at <= NOW()
                          AND ds.expires_at > NOW()
                    ) AS has_active_subscription
                FROM public.drivers d
                WHERE d.uid = $1::text
                LIMIT 1
                `,
                [uid]
            );

            if (driverResult.rows.length === 0) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Driver profile not found.' });
            }

            const driver = driverResult.rows[0];

            if (driver.status !== 'approved') {
                return res.status(403).json({
                    success: false,
                    code: 'DRIVER_NOT_APPROVED',
                    message: 'Your driver account is not approved.',
                });
            }

            if (!driver.is_online) {
                return res.status(400).json({
                    success: false,
                    code: 'DRIVER_OFFLINE',
                    message: 'Go online before accepting rides.',
                });
            }

            if (!driver.has_active_subscription) {
                return res.status(403).json({
                    success: false,
                    code: 'DRIVER_NO_SUBSCRIPTION',
                    message:
                        'An active subscription is required to accept rides.',
                });
            }

            // Atomic conditional update — only one driver can win.
            // rides.driver_id stores the Firebase UID.
            const updateResult = await pool.query(
                `
                UPDATE public.rides
                SET
                    driver_id = $1::text,
                    status = 'accepted',
                    updated_at = NOW()
                WHERE id = $2::integer
                  AND status = 'requested'
                  AND (
                        driver_id IS NULL
                     OR driver_id = $1::text
                  )
                RETURNING
                    id, passenger_id, driver_id, status,
                    pickup_address, destination_address
                `,
                [driver.uid, rideId]
            );

            if (updateResult.rowCount === 0) {
                // Distinguish "wrong driver" from "already taken".
                const check = await pool.query(
                    `SELECT status, driver_id FROM public.rides WHERE id = $1`,
                    [rideId]
                );

                if (check.rows.length === 0) {
                    return res.status(404).json({
                        success: false,
                        message: 'Ride not found.',
                    });
                }

                const row = check.rows[0];

                if (
                    row.driver_id !== null &&
                    String(row.driver_id) !== driver.uid
                ) {
                    return res.status(403).json({
                        success: false,
                        code: 'RIDE_NOT_ASSIGNED_TO_YOU',
                        message:
                            'This ride was requested for a different driver.',
                    });
                }

                return res.status(409).json({
                    success: false,
                    code: 'RIDE_NOT_AVAILABLE',
                    message: `This ride is no longer available (status=${row.status}).`,
                });
            }

            const ride = updateResult.rows[0];

            // Mark driver busy (uses numeric PK — correct)
            await pool.query(
                `UPDATE public.drivers
                 SET is_available = false, updated_at = NOW()
                 WHERE id = $1::integer`,
                [driver.id]
            );

            // Notify passenger
            await notifyPassenger({
                passengerId: Number(ride.passenger_id),
                title: 'Driver on the way',
                body: `${driver.full_name || 'Your driver'} accepted your ride and is on the way.`,
                notificationType: 'ride_accepted',
                targetScreen: 'track_ride',
                status: 'accepted',
                rideId: Number(ride.id),
                extraData: {
                    driverId: driver.uid,   // UID — matches rides.driver_id
                    driverName: driver.full_name || 'Driver',
                },
            });

            return res.status(200).json({
                success: true,
                message: 'Ride accepted.',
                ride: mapRideRow(updateResult.rows[0]),
            });
        } catch (error) {
            console.error('❌ POST /rides/:id/accept error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to accept ride.' });
        }
    }
);

/* =========================================================================
 * ========================  DECLINE RIDE  =================================
 * =========================================================================
 * Only the directed driver (rides.driver_id = me) may decline a ride
 * they were specifically offered. Broadcast rides are declined by
 * simply not accepting them (they time out naturally).
 */
router.post(
    '/rides/:id/decline',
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
                `SELECT id, uid, full_name FROM public.drivers
                 WHERE uid = $1::text LIMIT 1`,
                [uid]
            );

            if (driverResult.rows.length === 0) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Driver profile not found.' });
            }

            const driver = driverResult.rows[0];

            const updateResult = await pool.query(
                `
                UPDATE public.rides
                SET
                    status = 'cancelled',
                    updated_at = NOW()
                WHERE id = $1::integer
                  AND status = 'requested'
                  AND driver_id = $2::text
                RETURNING
                    id, passenger_id, pickup_address, destination_address
                `,
                [rideId, driver.uid]
            );

            if (updateResult.rowCount === 0) {
                return res.status(409).json({
                    success: false,
                    code: 'RIDE_NOT_DECLINABLE',
                    message:
                        'This ride is no longer available for you to decline.',
                });
            }

            const ride = updateResult.rows[0];

            await notifyPassenger({
                passengerId: Number(ride.passenger_id),
                title: 'Driver unavailable',
                body: `${driver.full_name || 'The driver'} is unable to take your ride right now. Please choose another driver.`,
                notificationType: 'ride_declined',
                targetScreen: 'book_ride',
                status: 'cancelled',
                rideId: Number(ride.id),
            });

            return res.status(200).json({
                success: true,
                message: 'Ride declined.',
            });
        } catch (error) {
            console.error('❌ POST /rides/:id/decline error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to decline ride.' });
        }
    }
);

/* =========================================================================
 * ========================  ARRIVED AT PICKUP  ============================
 * =========================================================================
 * Driver signals they arrived at the pickup point.
 */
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

            const driverResult = await pool.query(
                `SELECT id, uid, full_name FROM public.drivers
                 WHERE uid = $1::text LIMIT 1`,
                [uid]
            );

            if (driverResult.rows.length === 0) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Driver profile not found.' });
            }

            const driver = driverResult.rows[0];

            const updateResult = await pool.query(
                `
                UPDATE public.rides
                SET status = 'arrived', updated_at = NOW()
                WHERE id = $1::integer
                  AND status = 'accepted'
                  AND driver_id = $2::text
                RETURNING id, passenger_id, pickup_address
                `,
                [rideId, driver.uid]
            );

            if (updateResult.rowCount === 0) {
                return res.status(409).json({
                    success: false,
                    code: 'RIDE_NOT_ARRIVABLE',
                    message:
                        'Ride is not in "accepted" state, or not assigned to you.',
                });
            }

            const ride = updateResult.rows[0];

            await notifyPassenger({
                passengerId: Number(ride.passenger_id),
                title: 'Driver has arrived',
                body: `${driver.full_name || 'Your driver'} is waiting at the pickup point.`,
                notificationType: 'ride_arrived',
                targetScreen: 'track_ride',
                status: 'arrived',
                rideId: Number(ride.id),
                extraData: {
                    driverName: driver.full_name || 'Driver',
                },
            });

            return res.status(200).json({
                success: true,
                message: 'Marked as arrived.',
            });
        } catch (error) {
            console.error('❌ POST /rides/:id/arrive error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to mark arrived.' });
        }
    }
);

/* =========================================================================
 * ========================  START RIDE  ===================================
 * =========================================================================
 */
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

            const driverResult = await pool.query(
                `SELECT id, uid, full_name FROM public.drivers
                 WHERE uid = $1::text LIMIT 1`,
                [uid]
            );

            if (driverResult.rows.length === 0) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Driver profile not found.' });
            }

            const driver = driverResult.rows[0];

            const updateResult = await pool.query(
                `
                UPDATE public.rides
                SET status = 'started', updated_at = NOW()
                WHERE id = $1::integer
                  AND status = 'arrived'
                  AND driver_id = $2::text
                RETURNING id, passenger_id
                `,
                [rideId, driver.uid]
            );

            if (updateResult.rowCount === 0) {
                return res.status(409).json({
                    success: false,
                    code: 'RIDE_NOT_STARTABLE',
                    message:
                        'Ride is not in "arrived" state, or not assigned to you.',
                });
            }

            const ride = updateResult.rows[0];

            await notifyPassenger({
                passengerId: Number(ride.passenger_id),
                title: 'Ride started',
                body: 'Your ride has started. Enjoy the trip!',
                notificationType: 'ride_started',
                targetScreen: 'track_ride',
                status: 'started',
                rideId: Number(ride.id),
            });

            return res.status(200).json({
                success: true,
                message: 'Ride started.',
            });
        } catch (error) {
            console.error('❌ POST /rides/:id/start error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to start ride.' });
        }
    }
);

/* =========================================================================
 * ========================  COMPLETE RIDE  ================================
 * =========================================================================
 * Marks the ride completed and restores driver availability. Cash earnings
 * are calculated immediately; electronic earnings wait for verified payment.
 */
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

            const driverResult = await pool.query(
                `SELECT id, uid, full_name FROM public.drivers
                 WHERE uid = $1::text LIMIT 1`,
                [uid]
            );

            if (driverResult.rows.length === 0) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Driver profile not found.' });
            }

            const driver = driverResult.rows[0];

            const updateResult = await pool.query(
                `
                UPDATE public.rides
                SET
                    status = 'completed',
                    completed_at = NOW(),
                    updated_at = NOW(),
                    payment_status =
                        CASE
                            WHEN payment_method = 'cash' THEN 'paid'
                            ELSE payment_status
                        END,
                    paid_at =
                        CASE
                            WHEN payment_method = 'cash' THEN NOW()
                            ELSE paid_at
                        END,
                    driver_earnings = CASE
                        WHEN payment_method = 'cash' THEN COALESCE(
                            driver_earnings,
                            CASE WHEN fare IS NOT NULL
                                THEN ROUND(fare * (1 - $3::numeric), 2)
                                ELSE NULL END
                        )
                        ELSE driver_earnings
                    END,
                    tegaara_commission = CASE
                        WHEN payment_method = 'cash' THEN COALESCE(
                            tegaara_commission,
                            CASE WHEN fare IS NOT NULL
                                THEN ROUND(fare * $3::numeric, 2)
                                ELSE NULL END
                        )
                        ELSE tegaara_commission
                    END
                WHERE id = $1::integer
                  AND status = 'started'
                  AND driver_id = $2::text
                RETURNING
                    id, passenger_id, driver_id, fare,
                    driver_earnings, tegaara_commission,
                    payment_method, payment_status, status,
                    completed_at, requested_at, updated_at
                `,
                [rideId, driver.uid, DEFAULT_COMMISSION_RATE]
            );

            if (updateResult.rowCount === 0) {
                return res.status(409).json({
                    success: false,
                    code: 'RIDE_NOT_COMPLETABLE',
                    message:
                        'Ride is not in "started" state, or not assigned to you.',
                });
            }

            const ride = updateResult.rows[0];

            // Start the Mobile Money authorization request only now that the
            // driver has completed the ride. The passenger approves it through
            // the network's secure prompt; Tegaara never collects the MoMo PIN.
            const momoProviders: Record<string, PaystackProvider> = {
                mtn_momo: 'mtn',
                telecel_cash: 'vod',
                airteltigo_money: 'atl',
            };
            const provider = momoProviders[String(ride.payment_method || '')];

            if (provider) {
                const paymentClient = await pool.connect();
                let newPayment: {
                    reference: string;
                    transactionId: number;
                    email: string;
                    phone: string;
                    passengerUid: string;
                    amount: number;
                } | null = null;

                try {
                    await paymentClient.query('BEGIN');
                    // Serialize this setup against the passenger's initialize
                    // endpoint, which also locks the same ride row.
                    const lockedRideResult = await paymentClient.query(
                        `SELECT r.id, r.passenger_id, r.fare, r.payment_method,
                                p.firebase_uid, p.email, p.phone
                           FROM public.rides r
                           JOIN public.passengers p ON p.id = r.passenger_id
                          WHERE r.id = $1::integer
                          FOR UPDATE OF r`,
                        [ride.id]
                    );
                    const lockedRide = lockedRideResult.rows[0];
                    const existing = await paymentClient.query(
                        `SELECT id
                           FROM public.ride_payment_transactions
                          WHERE ride_id = $1
                            AND status IN ('pending', 'processing')
                          ORDER BY id DESC
                          LIMIT 1`,
                        [ride.id]
                    );

                    if (lockedRide && !existing.rowCount) {
                        const email = String(lockedRide.email || '').trim();
                        const phone = String(lockedRide.phone || '').trim();
                        const passengerUid = String(lockedRide.firebase_uid || '').trim();
                        const amount = Number(lockedRide.fare);

                        if (email && phone && passengerUid && Number.isFinite(amount) && amount > 0) {
                            const reference = generateReference('ride', passengerUid);
                            const txResult = await paymentClient.query(
                                `INSERT INTO public.ride_payment_transactions
                                    (ride_id, passenger_id, reference, channel,
                                     payment_method, amount, status, provider_response)
                                 VALUES ($1, $2, $3, 'mobile_money', $4, $5,
                                         'pending', '{}'::jsonb)
                                 RETURNING id`,
                                [lockedRide.id, lockedRide.passenger_id, reference,
                                lockedRide.payment_method, amount]
                            );
                            newPayment = {
                                reference,
                                transactionId: Number(txResult.rows[0].id),
                                email,
                                phone,
                                passengerUid,
                                amount,
                            };
                        }
                    }
                    await paymentClient.query('COMMIT');
                } catch (paymentSetupError) {
                    await paymentClient.query('ROLLBACK').catch(() => { });
                    console.error('Could not prepare post-ride Mobile Money payment:', paymentSetupError);
                } finally {
                    paymentClient.release();
                }

                if (newPayment) {
                    try {
                        const charge = await initializeMobileMoneyCharge({
                            email: newPayment.email,
                            amountGHS: newPayment.amount,
                            phone: newPayment.phone,
                            provider,
                            reference: newPayment.reference,
                            metadata: {
                                purpose: 'ride_payment',
                                ride_id: ride.id,
                                passenger_uid: newPayment.passengerUid,
                            },
                        });

                        await pool.query(
                            `UPDATE public.ride_payment_transactions
                                SET provider_response = $1::jsonb,
                                    updated_at = NOW()
                              WHERE id = $2`,
                            [JSON.stringify({
                                providerStatus: charge.status,
                                displayText: charge.displayText,
                                raw: charge.raw,
                            }), newPayment.transactionId]
                        );
                    } catch (chargeError: any) {
                        // If Paystack returned a definite rejection, mark this
                        // attempt failed so the passenger can safely retry. For
                        // a timeout with no provider response, keep it pending
                        // to avoid accidentally creating a duplicate charge.
                        const definitelyRejected = Boolean(chargeError?.response?.data);
                        await pool.query(
                            `UPDATE public.ride_payment_transactions
                                SET status = CASE WHEN $1 THEN 'failed' ELSE status END,
                                    provider_response = $2::jsonb,
                                    updated_at = NOW()
                              WHERE id = $3`,
                            [
                                definitelyRejected,
                                JSON.stringify({
                                    initializationError: chargeError?.response?.data ||
                                        chargeError?.message || 'Provider initialization failed',
                                }),
                                newPayment.transactionId,
                            ]
                        );
                        console.error('Mobile Money prompt initialization failed after ride completion:', chargeError?.response?.data || chargeError?.message || chargeError);
                    }
                }
            }

            await restoreDriverAvailability(
                { query: pool.query.bind(pool) },
                driver.uid
            );

            await notifyPassenger({
                passengerId: Number(ride.passenger_id),
                title: 'Ride completed',
                body: `Your ride with ${driver.full_name || 'your driver'} has been completed. Thank you for riding with Tegaara!`,
                notificationType: 'ride_completed',
                targetScreen: 'rate_ride',
                status: 'completed',
                rideId: Number(ride.id),
                extraData: {
                    driverId: driver.uid,    // UID
                    fare: String(ride.fare ?? 0),
                },
            });

            return res.status(200).json({
                success: true,
                message: 'Ride completed.',
                ride: mapRideRow(ride),
            });
        } catch (error) {
            console.error('❌ POST /rides/:id/complete error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to complete ride.' });
        }
    }
);

/* =========================================================================
 * ========================  CANCEL RIDE  ==================================
 * =========================================================================
 * Either the passenger or the assigned driver may cancel a non-terminal
 * ride. If the ride was never assigned, no availability restore is
 * performed. If it was assigned, the driver is restored to available
 * and the other party is notified.
 */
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

            // Fetch current ride state before cancelling so we can:
            //   1. verify authorization
            //   2. pick the correct notification recipient
            const preCheck = await pool.query(
                `
                SELECT id, passenger_id, driver_id, status,
                       pickup_address, destination_address
                FROM public.rides
                WHERE id = $1::integer
                LIMIT 1
                `,
                [rideId]
            );

            if (preCheck.rows.length === 0) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Ride not found.' });
            }

            const current = preCheck.rows[0];

            if (['completed', 'cancelled'].includes(current.status)) {
                return res.status(409).json({
                    success: false,
                    code: 'RIDE_ALREADY_TERMINAL',
                    message: `Ride is already ${current.status}.`,
                });
            }

            const isPassenger =
                actor.role === 'passenger' &&
                Number(current.passenger_id) === actor.id;
            const isDriver =
                actor.role === 'driver' &&
                current.driver_id !== null &&
                String(current.driver_id) === actor.uid;

            if (!isPassenger && !isDriver) {
                return res.status(403).json({
                    success: false,
                    message:
                        'You do not have permission to cancel this ride.',
                });
            }

            const updateResult = await pool.query(
                `
                UPDATE public.rides
                SET status = 'cancelled', updated_at = NOW()
                WHERE id = $1::integer
                  AND status NOT IN ('completed', 'cancelled')
                RETURNING id, passenger_id, driver_id, status
                `,
                [rideId]
            );

            if (updateResult.rowCount === 0) {
                return res.status(409).json({
                    success: false,
                    code: 'RIDE_ALREADY_TERMINAL',
                    message: 'Ride was already terminal before cancellation.',
                });
            }

            const cancelled = updateResult.rows[0];
            // cancelled.driver_id is already the UID — use it directly.
            const cancelledDriverUid: string | null =
                cancelled.driver_id !== null
                    ? String(cancelled.driver_id)
                    : null;

            // Restore driver availability if a driver was attached
            if (cancelledDriverUid) {
                await restoreDriverAvailability(
                    { query: pool.query.bind(pool) },
                    cancelledDriverUid
                );
            }

            // Notify the other party
            if (isPassenger) {
                if (cancelledDriverUid) {
                    await notifyDriverAboutRide(
                        cancelledDriverUid,
                        'Ride cancelled',
                        'The passenger cancelled this ride.',
                        {
                            notificationType: 'ride_cancelled',
                            targetScreen: 'driver_home',
                            status: 'cancelled',
                            rideId: String(cancelled.id),
                        }
                    );
                }
            } else {
                await notifyPassenger({
                    passengerId: Number(cancelled.passenger_id),
                    title: 'Ride cancelled by driver',
                    body:
                        'Your driver cancelled the ride. ' +
                        'Please choose another driver.',
                    notificationType: 'ride_cancelled',
                    targetScreen: 'book_ride',
                    status: 'cancelled',
                    rideId: Number(cancelled.id),
                });
            }

            return res.status(200).json({
                success: true,
                message: 'Ride cancelled.',
            });
        } catch (error) {
            console.error('❌ POST /rides/:id/cancel error:', error);
            return res
                .status(500)
                .json({ success: false, message: 'Failed to cancel ride.' });
        }
    }
);

/* =========================================================================
 * ============================  EXPORTS  ==================================
 * =========================================================================
 */

export default router;