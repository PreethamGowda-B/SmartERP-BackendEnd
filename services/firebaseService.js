const admin = require('firebase-admin');
const { getMessaging } = require('firebase-admin/messaging');
const { withOutboundOperation } = require('../utils/outboundBandwidth');
const logger = require('../utils/logger');

let firebaseInitialized = false;

// Initialize Firebase Admin — resilient startup
try {
    let serviceAccount;

    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        try {
            let rawData = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
            // Defensive: Strip any wrapping backticks or quotes added during shell paste
            while ((rawData.startsWith('`') && rawData.endsWith('`')) ||
                   (rawData.startsWith("'") && rawData.endsWith("'")) ||
                   (rawData.startsWith('"') && rawData.endsWith('"'))) {
                rawData = rawData.substring(1, rawData.length - 1).trim();
            }
            serviceAccount = JSON.parse(rawData);
        } catch (parseErr) {
            logger.error('Failed to parse FIREBASE_SERVICE_ACCOUNT environment variable', parseErr);
        }
    } else if (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
        try {
            serviceAccount = {
                projectId: process.env.FIREBASE_PROJECT_ID.trim(),
                clientEmail: process.env.FIREBASE_CLIENT_EMAIL.trim(),
                privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n').trim(),
            };
        } catch (fieldErr) {
            logger.error('Failed to construct Firebase service account from individual env vars', fieldErr);
        }
    } else {
        // Development: fallback to local JSON file
        try {
            serviceAccount = require('./firebase-service-account.json');
            logger.debug('Using Firebase credentials from local JSON file', { pid: process.pid });
        } catch (_) {
            logger.debug('firebase-service-account.json not found', { pid: process.pid });
        }
    }

    if (serviceAccount) {
        if (!admin.getApps().length) {
            admin.initializeApp({
                credential: admin.cert(serviceAccount)
            });
            logger.info('Firebase Admin initialized', { pid: process.pid, isFirstApp: true });
        } else {
            logger.debug('Firebase Admin already initialized in app registry', { pid: process.pid });
        }
        firebaseInitialized = true;
    } else {
        logger.warn('No valid Firebase service account found. Push notifications will be disabled.', { pid: process.pid });
    }
} catch (error) {
    logger.error('Critical error initializing Firebase Admin', error, { pid: process.pid });
}

/**
 * Send a push notification to a specific device token.
 * Silently skips if Firebase is not initialized.
 */
async function sendPushNotification(token, title, body, data = {}) {
    if (!token) {
        logger.debug('Push notification skipped — no token provided');
        return;
    }
    if (!firebaseInitialized) {
        logger.debug('Push notification skipped — Firebase not initialized');
        return;
    }

    const message = {
        notification: { title, body },
        data: Object.fromEntries(
            // FCM data payload values must ALL be strings
            Object.entries({ ...data, title, body }).map(([k, v]) => [k, String(v ?? '')])
        ),
        android: {
            priority: 'high',
            notification: {
                sound: 'default',
                channelId: 'fcm_default_channel'
            },
        },
        webpush: {
            headers: {
                Urgency: 'high'
            },
            notification: {
                title,
                body,
                icon: '/icon.png',
                badge: '/icon.png',
                tag: data.notificationId ? 'smarterp-'+String(data.notificationId) : 'smarterp-notification',
                renotify: false,
                requireInteraction: false,
                vibrate: [200, 100, 200]
            }
        },
        apns: {
            headers: { 'apns-priority': '10' },
            payload: { aps: { sound: 'default', 'content-available': 1 } },
        },
        token,
    };

    try {
        const response = await withOutboundOperation('google-firebase', 'single_push', () => getMessaging().send(message), { responsibleModule: 'services/firebaseService' });
        logger.debug('Push notification delivered', { messageId: response });
        logger.business('NOTIFICATION_SENT', { channel: 'fcm_push', count: 1, title });
        return response;
    } catch (error) {
        logger.error('Error sending push notification', error, { title });
        throw error;
    }
}

/**
 * Send a push notification to multiple device tokens.
 */
async function sendMulticastPush(tokens, title, body, data = {}) {
    if (!tokens || tokens.length === 0) return;
    if (!firebaseInitialized) return;

    const payload = {
        notification: { title, body },
        data: Object.fromEntries(
            Object.entries({ ...data, title, body }).map(([k, v]) => [k, String(v ?? '')])
        ),
        android: {
            priority: 'high',
            notification: {
                title,
                body,
                sound: 'default',
                channelId: 'fcm_default_channel',
                icon: 'ic_launcher'
            },
        },
        webpush: {
            headers: {
                Urgency: 'high'
            },
            notification: {
                title,
                body,
                icon: '/icon.png',
                badge: '/icon.png',
                tag: data.notificationId ? 'smarterp-'+String(data.notificationId) : 'smarterp-notification',
                renotify: false,
                requireInteraction: false
            }
        },
        apns: {
            headers: { 
                'apns-priority': '10',
                'apns-push-type': 'alert'
            },
            payload: { 
                aps: { 
                    alert: { title, body },
                    sound: 'default', 
                    'content-available': 1,
                    badge: 1
                } 
            },
        },
        tokens,
    };

    try {
        let totalSuccess = 0;
        let totalFailure = 0;
        const failedTokens = [];

        // FCM sendEachForMulticast supports up to 500 tokens per batch
        for (let i = 0; i < tokens.length; i += 500) {
            const batchTokens = tokens.slice(i, i + 500);
            const batchPayload = { ...payload, tokens: batchTokens };
            const response = await withOutboundOperation(
                'google-firebase',
                'multicast_push',
                () => getMessaging().sendEachForMulticast(batchPayload),
                { responsibleModule: 'services/firebaseService' }
            );
            totalSuccess += response.successCount || 0;
            totalFailure += response.failureCount || 0;
            if (response.failureCount > 0) {
                response.responses.forEach((resp, idx) => {
                    if (!resp.success && ['messaging/registration-token-not-registered','messaging/invalid-registration-token'].includes(resp.error?.code)) {
                        failedTokens.push(batchTokens[idx]);
                    }
                });
            }
        }

        logger.debug('Multicast push delivered', { successCount: totalSuccess, failureCount: totalFailure });
        logger.business('NOTIFICATION_SENT', { channel: 'fcm_multicast', successCount: totalSuccess, failureCount: totalFailure, title });
        return { response: { successCount: totalSuccess, failureCount: totalFailure }, failedTokens };
    } catch (error) {
        logger.error('Error sending multicast notification', error, { title });
        throw error;
    }
}

function isFirebasePushConfigured(){return firebaseInitialized}
module.exports = { sendPushNotification, sendMulticastPush, isFirebasePushConfigured, admin };
