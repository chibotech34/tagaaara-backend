import { Router, Response } from 'express';
import pool from '../config/database';
import { firebaseMessaging } from '../config/firebase';
import {
    verifyFirebaseToken,
    AuthenticatedRequest,
} from '../middleware/firebaseAdmin';

const router = Router();

/*
|--------------------------------------------------------------------------
| Constants
|--------------------------------------------------------------------------
*/

/*
|--------------------------------------------------------------------------
| Types
|--------------------------------------------------------------------------
*/

interface LocationPoint {
    lat: number;
    lng: number;
}

type ActorRole = 'passenger' | 'driver';

interface Actor {
    role: ActorRole;
    id: number;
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
            fullName: driverResult.rows[0].full_name || 'Driver',
        };
    }

    if (passengerResult.rows.length > 0) {
        return {
            role: 'passenger',
            id: Number(passengerResult.rows[0].id),
            fullName: passengerResult.rows[0].full_name || 'Passenger',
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
        WHERE d.id::text = r.driver_id::text
        LIMIT 1
    ) AS driver_lat,
    (
        SELECT ST_X(d.location::geometry)
        FROM public.drivers d
        WHERE d.id::text = r.driver_id::text
        LIMIT 1
    ) AS driver_lng
`;

function mapRideRow(row: any) {
    if (!row) return null;

    return {
        id: row.id,
        passengerId: row.passenger_id,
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
        // Snake-case aliases are consumed by the existing passenger map.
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

export async function notifyNearbyDrivers(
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
                `ℹ️ No nearby eligible drivers with FCM tokens for ride ${rideId}`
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
| Unlike notifyNearbyDrivers(), this does NOT apply a distance filter.
| The passenger explicitly chose this driver, so distance is irrelevant
| (their stored location may be stale, or the driver may have moved
| since the passenger last saw them on the map).
|
| Safety checks are still enforced (approved / online / available /
| eligibility) — defence-in-depth against race conditions where
| the driver toggled state between the pre-insert availability check
| and the notification send.
|
*/
export async function notifySpecificDriver(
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

/**
 * Dispatch a ride only after the payment route has committed payment_status=paid.
 * The existing driver_notifications row is used as an idempotency guard so
 * repeated Paystack verify calls do not repeatedly notify drivers.
 */
export async function dispatchPaidRide(rideId: number): Promise<void> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        // Serialize concurrent verify retries for this ride.
        await client.query('SELECT pg_advisory_xact_lock(812345, $1::integer)', [rideId]);
        const rideResult = await client.query(
            `SELECT r.id, r.driver_id, r.payment_method, r.payment_status,
                    r.status, r.fare, r.ride_type, r.pickup_address,
                    r.destination_address,
                    ST_Y(r.pickup::geometry) AS pickup_lat,
                    ST_X(r.pickup::geometry) AS pickup_lng,
                    p.full_name AS passenger_name
               FROM public.rides r
               JOIN public.passengers p ON p.id = r.passenger_id
              WHERE r.id = $1
              LIMIT 1`,
            [rideId]
        );
        const ride = rideResult.rows[0];
        if (!ride || ride.status !== 'requested' || ride.payment_status !== 'paid') {
            await client.query('COMMIT');
            return;
        }

        const alreadyDispatched = await client.query(
            `SELECT 1 FROM public.driver_notifications
              WHERE ride_id = $1 AND type = 'new_ride_request'
              LIMIT 1`,
            [rideId]
        );
        if (alreadyDispatched.rowCount) {
            await client.query('COMMIT');
            return;
        }

        const rideData = {
            passenger_name: ride.passenger_name || 'Passenger',
            pickup_address: ride.pickup_address || '',
            destination_address: ride.destination_address || '',
            fare: Number(ride.fare),
            ride_type: ride.ride_type || 'standard',
        };

        if (ride.driver_id !== null && ride.driver_id !== undefined && String(ride.driver_id).trim()) {
            const driverResult = await client.query(
                `SELECT id, status, is_online, is_available
                   FROM public.drivers
                  WHERE id::text = $1 OR uid = $1
                  LIMIT 1`,
                [String(ride.driver_id)]
            );
            const selectedDriver = driverResult.rows[0];
            if (selectedDriver && selectedDriver.status === 'approved' &&
                selectedDriver.is_online && selectedDriver.is_available) {
                await notifySpecificDriver(
                    Number(selectedDriver.id), rideId,
                    Number(ride.pickup_lat), Number(ride.pickup_lng), rideData
                );
            } else {
                // A directed driver may go offline while the passenger approves
                // the MoMo prompt. Do not strand a paid ride: release the
                // directed assignment and broadcast to other eligible drivers.
                await client.query(
                    `UPDATE public.rides SET driver_id = NULL
                      WHERE id = $1 AND status = 'requested' AND payment_status = 'paid'`,
                    [rideId]
                );
                await notifyNearbyDrivers(
                    rideId, Number(ride.pickup_lat), Number(ride.pickup_lng), rideData
                );
            }
        } else {
            await notifyNearbyDrivers(
                rideId, Number(ride.pickup_lat), Number(ride.pickup_lng), rideData
            );
        }
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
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
                estimated_fare,
                ride_type,
                payment_method,
                pickup_address,
                destination_address,
                driver_id, // ⬅ optional: driver the passenger tapped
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
            let requestedDriverId: number | null = null;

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
                            FROM public.rides r
                            WHERE r.driver_id = d.id::text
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

                requestedDriverId = parsedDriverId;
            }

            const activeRideResult = await pool.query(
                `
                SELECT id, payment_method, payment_status, status, fare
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
                    code: 'ACTIVE_RIDE_EXISTS',
                    message: 'You already have an active ride.',
                    rideId: activeRideResult.rows[0].id,
                    paymentMethod: activeRideResult.rows[0].payment_method,
                    paymentStatus: activeRideResult.rows[0].payment_status,
                    rideStatus: activeRideResult.rows[0].status,
                    fare: Number(activeRideResult.rows[0].fare),
                });
            }

            const rideDistance = toNumber(distance, 0) ?? 0;
            const rideDuration = Math.round(toNumber(duration, 0) ?? 0);

            // `fare` is the canonical client field. Accept `estimated_fare`
            // as a compatibility fallback for older app builds, but never
            // create a ride with a missing or zero fare.
            const rideFare =
                toNumber(fare, null) ?? toNumber(estimated_fare, 0) ?? 0;

            if (
                !Number.isFinite(rideDistance) ||
                !Number.isFinite(rideDuration) ||
                !Number.isFinite(rideFare) ||
                rideDistance <= 0 ||
                rideDuration <= 0 ||
                rideFare <= 0
            ) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_RIDE_FARE_OR_ROUTE',
                    message:
                        'A valid trip distance, duration and fare greater than zero are required.',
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
                    requestedDriverId !== null
                        ? String(requestedDriverId)
                        : null,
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

            // Cash rides may be dispatched immediately. Card and Mobile Money
            // rides must remain invisible to drivers until Paystack verifies
            // the upfront estimated-fare payment.
            if (paymentMethod === 'cash') {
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
            } else {
                console.log(`⏳ Ride ${ride.id} is held until electronic payment is verified.`);
            }

            return res.status(201).json({
                success: true,
                rideId: ride.id,
                ride: {
                    ...ride,
                    pickup: { lat: pickupLat, lng: pickupLng },
                    destination: {
                        lat: destinationLat,
                        lng: destinationLng,
                    },
                },
                directedDriverId: requestedDriverId,
                message: paymentMethod === 'cash'
                    ? (requestedDriverId !== null
                        ? 'Ride request sent to your selected driver.'
                        : 'Ride request created successfully.')
                    : 'Ride created. Complete Mobile Money or card payment before drivers are notified.',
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
const getCurrentRideHandler = async (
    req: AuthenticatedRequest,
    res: Response
): Promise<Response> => {
    try {
        const uid = getAuthenticatedUid(req);
        if (!uid) {
            return res.status(401).json({
                success: false,
                message: 'Unauthenticated.',
            });
        }

        // Flutter's driver service may call /drivers/:uid/current-request.
        // Never trust the URL UID; it must match the verified Firebase token.
        const requestedUid = req.params.uid;
        if (requestedUid && requestedUid !== uid) {
            return res.status(403).json({
                success: false,
                message: 'You cannot access another user’s current ride.',
            });
        }

        const actor = await resolveActor(uid);
        if (!actor) {
            return res.status(404).json({
                success: false,
                message: 'Profile not found.',
            });
        }

        const result = actor.role === 'passenger'
            ? await pool.query(
                `
                SELECT ${RIDE_SELECT_COLUMNS}
                FROM public.rides r
                WHERE r.passenger_id = $1::integer
                  AND r.status IN ('requested','accepted','arrived','started')
                ORDER BY r.requested_at DESC
                LIMIT 1
                `,
                [actor.id]
            )
            : await pool.query(
                `
                SELECT ${RIDE_SELECT_COLUMNS}
                FROM public.rides r
                WHERE r.driver_id = $1::text
                  AND r.status IN ('accepted','arrived','started')
                ORDER BY r.requested_at DESC
                LIMIT 1
                `,
                [String(actor.id)]
            );

        return res.status(200).json({
            success: true,
            ride: result.rows[0] ? mapRideRow(result.rows[0]) : null,
        });
    } catch (error) {
        console.error('❌ GET current ride error:', error);
        return res.status(500).json({
            success: false,
            code: 'CURRENT_RIDE_FETCH_FAILED',
            message: 'Failed to fetch current ride.',
        });
    }
};

router.get('/rides/current', verifyFirebaseToken, getCurrentRideHandler);
router.get(
    '/drivers/:uid/current-request',
    verifyFirebaseToken,
    getCurrentRideHandler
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

            const filterColumn =
                actor.role === 'passenger' ? 'passenger_id' : 'driver_id';
            const filterValue =
                actor.role === 'passenger' ? actor.id : String(actor.id);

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
 * =========================  GET RIDE BY ID  ==============================
 * =========================================================================
 * Only the ride's passenger or assigned driver may read it.
 */
/**
 * Driver live-location update. Only the assigned driver may publish a
 * location, and only while the ride is in the started state.
 * The coordinates are stored in drivers.location, which is already used
 * by the dispatch queries in this project.
 */
/* =========================================================================
 * =========================  GET PENDING RIDES  ===========================
 * =========================================================================
 * Returns pending ride requests for the authenticated approved driver.
 * Includes broadcast rides and requests directed to this driver.
 * Declare before GET /rides/:id so 'pending' is not parsed as an ID.
 */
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
                });
            }

            const driverResult = await pool.query(
                `SELECT id, uid, status, is_online, is_available
                 FROM public.drivers
                 WHERE uid = $1::text
                 LIMIT 1`,
                [uid]
            );

            if (driverResult.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Driver profile not found.',
                });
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
                    message: 'Go online to receive ride requests.',
                });
            }

            if (!driver.is_available) {
                return res.status(409).json({
                    success: false,
                    code: 'DRIVER_BUSY',
                    message: 'You are currently unavailable for new rides.',
                });
            }

            const latitude = toNumber(req.query.lat);
            const longitude = toNumber(req.query.lng);
            const radiusKm = toNumber(req.query.radiusKm, 10);

            if (
                latitude === null || longitude === null ||
                latitude < -90 || latitude > 90 ||
                longitude < -180 || longitude > 180
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Valid lat and lng query parameters are required.',
                });
            }

            if (radiusKm === null || radiusKm <= 0 || radiusKm > 100) {
                return res.status(400).json({
                    success: false,
                    message: 'radiusKm must be greater than 0 and at most 100.',
                });
            }

            const pendingResult = await pool.query(
                `
                SELECT
                    ${RIDE_SELECT_COLUMNS},
                    p.full_name AS passenger_name,
                    p.profile_photo_url AS passenger_profile_photo
                FROM public.rides r
                INNER JOIN public.passengers p
                    ON p.id = r.passenger_id
                WHERE r.status = 'requested'
                  AND (r.driver_id IS NULL OR r.driver_id = $1::text)
                  AND (r.payment_method = 'cash' OR r.payment_status = 'paid')
                  AND ST_DWithin(
                        r.pickup::geography,
                        ST_SetSRID(
                            ST_MakePoint(
                                $3::double precision,
                                $2::double precision
                            ),
                            4326
                        )::geography,
                        ($4::double precision * 1000)
                  )
                ORDER BY r.requested_at ASC
                LIMIT 50
                `,
                [String(driver.id), latitude, longitude, radiusKm]
            );

            const rides = pendingResult.rows.map((row) => ({
                ...mapRideRow(row),
                passengerName: row.passenger_name || 'Passenger',
                passengerProfilePhoto: row.passenger_profile_photo || null,
            }));

            return res.status(200).json({
                success: true,
                count: rides.length,
                rides,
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

            if (String(ride.driver_id) !== String(actor.id)) {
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

            /*
             * Check passenger and driver ownership independently.
             *
             * Do not use resolveActor() here: that helper prefers a driver
             * profile when the same Firebase UID exists in both tables.
             * A user who is both a passenger and a driver must still be able
             * to read a ride that belongs to their passenger profile.
             */
            const r = await pool.query(
                `
                SELECT
                    ${RIDE_SELECT_COLUMNS},
                    EXISTS (
                        SELECT 1
                        FROM public.passengers p
                        WHERE p.firebase_uid = $2::text
                          AND p.id = r.passenger_id
                    ) AS caller_is_passenger,
                    EXISTS (
                        SELECT 1
                        FROM public.drivers d
                        WHERE d.uid = $2::text
                          AND d.id::text = r.driver_id::text
                    ) AS caller_is_assigned_driver
                FROM public.rides r
                WHERE r.id = $1::integer
                LIMIT 1
                `,
                [rideId, uid]
            );

            const rideRow = r.rows[0];
            if (!rideRow) {
                return res
                    .status(404)
                    .json({ success: false, message: 'Ride not found.' });
            }

            const isPassenger = rideRow.caller_is_passenger === true;
            const isAssignedDriver =
                rideRow.caller_is_assigned_driver === true;

            if (!isPassenger && !isAssignedDriver) {
                return res.status(403).json({
                    success: false,
                    code: 'RIDE_ACCESS_DENIED',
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
                    d.is_online, d.is_available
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

            // Atomic conditional update — only one driver can win.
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
                [String(driver.id), rideId]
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
                    String(row.driver_id) !== String(driver.id)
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

            // Mark driver busy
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
                    driverId: String(driver.id),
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
                [rideId, String(driver.id)]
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

            const driverResult = await pool.query(
                `SELECT id, uid, full_name
                 FROM public.drivers
                 WHERE uid = $1::text
                 LIMIT 1`,
                [uid]
            );

            if (driverResult.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Driver profile not found.',
                });
            }

            const driver = driverResult.rows[0];

            const updateResult = await pool.query(
                `UPDATE public.rides
                 SET status = 'arrived', updated_at = NOW()
                 WHERE id = $1::integer
                   AND status = 'accepted'
                   AND driver_id = $2::text
                 RETURNING id, passenger_id, driver_id, status, pickup_address`,
                [rideId, String(driver.id)]
            );

            let ride = updateResult.rows[0];

            if (!ride) {
                const currentResult = await pool.query(
                    `SELECT id, passenger_id, driver_id, status, pickup_address
                     FROM public.rides
                     WHERE id = $1::integer
                     LIMIT 1`,
                    [rideId]
                );

                if (currentResult.rows.length === 0) {
                    return res.status(404).json({
                        success: false,
                        code: 'RIDE_NOT_FOUND',
                        message: 'Ride not found.',
                    });
                }

                const currentRide = currentResult.rows[0];

                if (String(currentRide.driver_id) !== String(driver.id)) {
                    return res.status(403).json({
                        success: false,
                        code: 'RIDE_NOT_ASSIGNED_TO_YOU',
                        message: 'This ride is not assigned to you.',
                    });
                }

                if (currentRide.status === 'arrived') {
                    return res.status(200).json({
                        success: true,
                        message: 'You have already arrived at the pickup point.',
                        rideId: Number(currentRide.id),
                        status: 'arrived',
                    });
                }

                return res.status(409).json({
                    success: false,
                    code: 'RIDE_NOT_ARRIVABLE',
                    message:
                        `Ride cannot be marked arrived. Current status: ${currentRide.status}. Expected status: accepted.`,
                    currentStatus: currentRide.status,
                    rideId: Number(currentRide.id),
                });
            }

            await notifyPassenger({
                passengerId: Number(ride.passenger_id),
                title: 'Driver has arrived',
                body: `${driver.full_name || 'Your driver'} is waiting at the pickup point.`,
                notificationType: 'ride_arrived',
                targetScreen: 'track_ride',
                status: 'arrived',
                rideId: Number(ride.id),
                extraData: { driverName: driver.full_name || 'Driver' },
            });

            return res.status(200).json({
                success: true,
                message: 'Marked as arrived.',
                rideId: Number(ride.id),
                status: 'arrived',
            });
        } catch (error) {
            console.error('❌ POST /rides/:id/arrive error:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to mark arrived.',
            });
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
                `SELECT id, full_name FROM public.drivers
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
                [rideId, String(driver.id)]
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
 * Marks the ride completed, sets completed_at, computes earnings if
 * not already set, and restores driver availability.
 */
router.post(
    '/rides/:id/complete',
    verifyFirebaseToken,
    async (req: AuthenticatedRequest, res: Response) => {
        let client: any = null;
        let transactionOpen = false;

        try {
            client = await pool.connect();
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

            const driverResult = await client.query(
                `SELECT id, uid, full_name, status, is_online
                 FROM public.drivers
                 WHERE uid = $1::text
                 LIMIT 1`,
                [uid]
            );

            if (driverResult.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Driver profile not found.',
                });
            }

            const driver = driverResult.rows[0];

            await client.query('BEGIN');
            transactionOpen = true;

            // Lock the ride so duplicate completion requests cannot race.
            const rideCheck = await client.query(
                `SELECT id, passenger_id, driver_id, status, fare,
                        payment_method, payment_status
                 FROM public.rides
                 WHERE id = $1::integer
                 FOR UPDATE`,
                [rideId]
            );

            if (rideCheck.rows.length === 0) {
                await client.query('ROLLBACK');
                transactionOpen = false;
                return res.status(404).json({
                    success: false,
                    message: 'Ride not found.',
                });
            }

            const currentRide = rideCheck.rows[0];

            if (String(currentRide.driver_id) !== String(driver.id)) {
                await client.query('ROLLBACK');
                transactionOpen = false;
                return res.status(403).json({
                    success: false,
                    code: 'RIDE_NOT_ASSIGNED_TO_YOU',
                    message: 'You are not assigned to this ride.',
                });
            }

            // Idempotent retry: if the ride was already completed, still
            // ensure the driver is available and return success.
            if (currentRide.status !== 'started' &&
                currentRide.status !== 'completed') {
                await client.query('ROLLBACK');
                transactionOpen = false;
                return res.status(409).json({
                    success: false,
                    code: 'RIDE_NOT_COMPLETABLE',
                    message: `Ride cannot be completed from status '${currentRide.status}'.`,
                });
            }

            if (currentRide.status === 'started') {
                await client.query(
                    `
                    UPDATE public.rides
                    SET
                        status = 'completed',
                        completed_at = COALESCE(completed_at, NOW()),
                        updated_at = NOW(),
                        payment_status = CASE
                            WHEN LOWER(COALESCE(payment_method, '')) = 'cash'
                                THEN 'paid'
                            ELSE payment_status
                        END,
                        paid_at = CASE
                            WHEN LOWER(COALESCE(payment_method, '')) = 'cash'
                                THEN COALESCE(paid_at, NOW())
                            ELSE paid_at
                        END,
                        driver_earnings = COALESCE(driver_earnings, fare, 0),
                        tegaara_commission = 0
                    WHERE id = $1::integer
                    `,
                    [rideId]
                );
            }

            // Restore availability only when the driver is approved and online.
            // This is in the same transaction as ride completion.
            await client.query(
                `
                UPDATE public.drivers
                SET
                    is_available = CASE
                        WHEN status = 'approved' AND is_online = true
                            THEN true
                        ELSE false
                    END,
                    updated_at = NOW()
                WHERE id = $1::integer
                `,
                [driver.id]
            );

            const completedRideResult = await client.query(
                `SELECT ${RIDE_SELECT_COLUMNS}
                 FROM public.rides r
                 WHERE r.id = $1::integer
                 LIMIT 1`,
                [rideId]
            );

            await client.query('COMMIT');
            transactionOpen = false;

            const completedRide = completedRideResult.rows[0];

            // Notifications must not turn a successful DB completion into HTTP 500.
            await notifyPassenger({
                passengerId: Number(completedRide.passenger_id),
                title: 'Ride completed',
                body: `Your ride with ${driver.full_name || 'your driver'} has been completed. Thank you for riding with Tegaara!`,
                notificationType: 'ride_completed',
                targetScreen: 'rate_ride',
                status: 'completed',
                rideId: Number(completedRide.id),
                extraData: {
                    driverId: String(driver.id),
                    fare: String(completedRide.fare ?? 0),
                },
            });

            return res.status(200).json({
                success: true,
                message: 'Ride completed.',
                ride: mapRideRow(completedRide),
                driverAvailable: driver.status === 'approved' && driver.is_online === true,
            });
        } catch (error) {
            if (transactionOpen) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    console.error('❌ Ride completion rollback failed:', rollbackError);
                }
            }

            console.error('❌ POST /rides/:id/complete error:', error);
            return res.status(500).json({
                success: false,
                code: 'RIDE_COMPLETION_FAILED',
                message: 'Failed to complete ride.',
            });
        } finally {
            if (client) client.release();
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
                String(current.driver_id) === String(actor.id);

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

            // Restore driver availability if a driver was attached
            if (cancelled.driver_id !== null) {
                const dr = await pool.query(
                    `SELECT uid FROM public.drivers WHERE id::text = $1 LIMIT 1`,
                    [String(cancelled.driver_id)]
                );
                if (dr.rows.length > 0) {
                    await restoreDriverAvailability(
                        { query: pool.query.bind(pool) },
                        dr.rows[0].uid
                    );
                }
            }

            // Notify the other party
            if (isPassenger) {
                if (cancelled.driver_id !== null) {
                    const dr = await pool.query(
                        `SELECT uid FROM public.drivers WHERE id::text = $1 LIMIT 1`,
                        [String(cancelled.driver_id)]
                    );
                    if (dr.rows.length > 0) {
                        await notifyDriverAboutRide(
                            dr.rows[0].uid,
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