import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { AppState, Platform } from 'react-native';
import { apiRequest } from '../api/client';
import { getSession } from '../api/session';
import { getDeviceId } from '../utils/deviceIdentity';

const PUSH_TOKEN_KEY = 'qot.expoPushToken';
const CHANNEL_ID = 'qot-updates';
export const PUSH_REGISTRATION_REFRESH_MS = 15 * 60 * 1000;
const AUTO_CHECK_INTERVAL_MS = 30 * 1000;
const RETRY_DELAYS_MS = [5000, 30000, 120000];
const REQUEST_TIMEOUT_MS = 15000;
let registrationGeneration = 0;
let registrationUserId = '';
let registrationPromise = null;
let lastRegistration = null;
let logoutUserId = '';
let automaticPromptRequested = false;
let deviceMutation = Promise.resolve();

Notifications.setNotificationHandler({
    handleNotification: async () => ({
        shouldPlaySound: true,
        shouldSetBadge: true,
        shouldShowBanner: true,
        shouldShowList: true,
    }),
});

const setAndroidChannel = async () => {
    if (Platform.OS !== 'android') return null;
    await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
        name: 'QOT updates',
        description: 'Messages, ad updates, saved searches and account alerts.',
        importance: Notifications.AndroidImportance.HIGH,
        vibrationPattern: [0, 250, 200, 250],
        lightColor: '#F97316',
        sound: 'default',
    });
    // Android preserves user changes to an existing channel. Read the actual
    // channel instead of assuming the requested importance was applied.
    return Notifications.getNotificationChannelAsync(CHANNEL_ID);
};

export const configurePushNotifications = () => setAndroidChannel();

export const resetPushNotificationRegistration = ({ signedOut = false } = {}) => {
    registrationGeneration += 1;
    registrationUserId = '';
    registrationPromise = null;
    lastRegistration = null;
    if (signedOut) logoutUserId = '';
};

const currentUserId = () => String(getSession()?.user?.id || '');

const serializeDeviceMutation = (operation) => {
    const pending = deviceMutation.catch(() => {}).then(operation);
    deviceMutation = pending.catch(() => {});
    return pending;
};

const withTimeout = async (operation, onTimeout = () => {}) => {
    let timeout;
    try {
        return await Promise.race([
            operation,
            new Promise((_, reject) => {
                timeout = setTimeout(() => {
                    onTimeout();
                    reject(new Error('Device alerts could not connect. Please try again.'));
                }, REQUEST_TIMEOUT_MS);
            }),
        ]);
    } finally {
        clearTimeout(timeout);
    }
};

const deviceRequest = async (method, body) => {
    const controller = new AbortController();
    return withTimeout(apiRequest('/notifications/devices/', {
        method,
        authenticated: true,
        // Refresh expired access tokens, but never retry under a different
        // account if sign-out/account switching happens during the request.
        expectedUserId: currentUserId(),
        signal: controller.signal,
        body,
    }), () => controller.abort());
};

const hasPermission = (permissions) => {
    if (Platform.OS === 'ios' && permissions.ios?.status !== undefined) {
        return [
            Notifications.IosAuthorizationStatus.AUTHORIZED,
            Notifications.IosAuthorizationStatus.PROVISIONAL,
            Notifications.IosAuthorizationStatus.EPHEMERAL,
        ].includes(permissions.ios.status);
    }
    return permissions.granted === true || permissions.status === 'granted';
};

const isUndetermined = (permissions) => (
    Platform.OS === 'ios' && permissions.ios?.status !== undefined
        ? permissions.ios.status === Notifications.IosAuthorizationStatus.NOT_DETERMINED
        : permissions.status === 'undetermined'
);

const registeredStatus = (permissions, channel) => {
    if (Platform.OS === 'ios') {
        if (permissions.ios?.status === Notifications.IosAuthorizationStatus.EPHEMERAL) {
            return 'registered_temporary';
        }
        if (
            permissions.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL
            || permissions.ios?.allowsAlert === false
            || permissions.ios?.allowsSound === false
        ) return 'registered_quiet';
    }
    if (channel && (
        channel.importance < Notifications.AndroidImportance.HIGH
        || channel.sound === null
    )) return 'registered_quiet';
    return 'registered';
};

const deactivateBlockedDevice = async (status, isCurrent) => {
    lastRegistration = null;
    try {
        const expoPushToken = await AsyncStorage.getItem(PUSH_TOKEN_KEY);
        if (!isCurrent()) return { status: 'superseded' };
        if (expoPushToken) {
            await serializeDeviceMutation(async () => {
                if (!isCurrent()) return;
                await deviceRequest('DELETE', { expo_push_token: expoPushToken });
                if (isCurrent()) await AsyncStorage.removeItem(PUSH_TOKEN_KEY);
            });
        }
        return isCurrent() ? { status } : { status: 'superseded' };
    } catch {
        // Keep the truthful blocked status while the monitor retries cleanup.
        return isCurrent() ? { status, deactivationPending: true } : { status: 'superseded' };
    }
};

const performPushRegistration = async ({ userId, generation, requestPermission, onlyIfUndetermined, force }) => {
    const isCurrent = () => (
        generation === registrationGeneration
        && registrationUserId === userId
        && currentUserId() === userId
    );
    const superseded = { status: 'superseded' };
    if (Platform.OS === 'web') return { status: 'unsupported' };
    if (!Device.isDevice) return { status: 'physical_device_required' };
    if (Constants.executionEnvironment === ExecutionEnvironment.StoreClient) {
        return { status: 'development_build_required' };
    }

    const channel = await configurePushNotifications();
    if (!isCurrent()) return superseded;
    let permissions = await Notifications.getPermissionsAsync();
    if (!isCurrent()) return superseded;
    const canPrompt = requestPermission && AppState.currentState === 'active' && permissions.canAskAgain !== false
        && (!onlyIfUndetermined || (isUndetermined(permissions) && !automaticPromptRequested));
    if (!hasPermission(permissions) && canPrompt) {
        if (onlyIfUndetermined) automaticPromptRequested = true;
        permissions = await Notifications.requestPermissionsAsync({
            ios: {
                allowAlert: true,
                allowBadge: true,
                allowSound: true,
            },
        });
    }
    if (!isCurrent()) return superseded;
    if (!hasPermission(permissions)) {
        if (isUndetermined(permissions)) return { status: 'permission_required' };
        return deactivateBlockedDevice('permission_denied', isCurrent);
    }
    if (channel?.importance === Notifications.AndroidImportance.NONE) {
        return deactivateBlockedDevice('channel_blocked', isCurrent);
    }
    const status = registeredStatus(permissions, channel);

    // Permissions and channel settings are rechecked on every foreground event,
    // but network registration has a bounded lifetime instead of a permanent skip.
    if (!force && lastRegistration?.userId === userId
        && Date.now() - lastRegistration.registeredAt < PUSH_REGISTRATION_REFRESH_MS) {
        return { status };
    }

    const projectId = Constants.expoConfig?.extra?.eas?.projectId
        || Constants.easConfig?.projectId;
    if (!projectId) return { status: 'project_not_configured' };

    const expoPushToken = (await withTimeout(Notifications.getExpoPushTokenAsync({ projectId }))).data;
    if (!isCurrent()) return superseded;
    const deviceId = await getDeviceId();
    if (!isCurrent()) return superseded;

    return serializeDeviceMutation(async () => {
        if (!isCurrent()) return superseded;
        await deviceRequest('POST', {
            expo_push_token: expoPushToken,
            platform: Platform.OS,
            device_id: deviceId,
        });
        if (!isCurrent()) return superseded;
        await AsyncStorage.setItem(PUSH_TOKEN_KEY, expoPushToken);
        if (!isCurrent()) return superseded;
        lastRegistration = { userId, registeredAt: Date.now() };
        return { status };
    });
};

export const registerForPushNotifications = async ({ userId, requestPermission = false, onlyIfUndetermined = false, force = false } = {}) => {
    const expectedUserId = String(userId || '');
    if (!expectedUserId || currentUserId() !== expectedUserId) return { status: 'superseded' };
    if (expectedUserId === logoutUserId) {
        // Account deletion can fail after token removal. An explicit user
        // recheck may recover; background/token callbacks must remain paused.
        if (!requestPermission || onlyIfUndetermined) return { status: 'superseded' };
        logoutUserId = '';
    }
    if (logoutUserId && logoutUserId !== expectedUserId) logoutUserId = '';
    if (registrationUserId !== expectedUserId) {
        resetPushNotificationRegistration();
        registrationUserId = expectedUserId;
    }
    if (!registrationPromise) {
        const generation = registrationGeneration;
        const pending = performPushRegistration({
            userId: expectedUserId, generation, requestPermission, onlyIfUndetermined, force,
        }).finally(() => {
            if (registrationPromise === pending) registrationPromise = null;
        });
        registrationPromise = pending;
    }
    return registrationPromise;
};

export const unregisterPushNotifications = async () => {
    const userId = currentUserId();
    logoutUserId = userId;
    resetPushNotificationRegistration();
    const generation = registrationGeneration;
    const expoPushToken = await AsyncStorage.getItem(PUSH_TOKEN_KEY);
    try {
        await serializeDeviceMutation(async () => {
            if (expoPushToken && currentUserId() === userId) {
                await deviceRequest('DELETE', { expo_push_token: expoPushToken });
            }
        });
    } finally {
        // A late logout completion must not erase another account's token.
        if (generation === registrationGeneration) await AsyncStorage.removeItem(PUSH_TOKEN_KEY);
    }
};

/** Foreground-only, bounded retries shared by automatic checks and manual rechecks. */
export const createPushRegistrationMonitor = ({
    register,
    onResult,
    onError,
    onChecking = () => {},
    initialForeground = true,
    initialOnline = true,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
}) => {
    let foreground = initialForeground;
    let online = initialOnline;
    let stopped = false;
    let timer = null;
    let inFlight = null;
    let retryIndex = 0;
    let lastStartedAt = -Infinity;
    let attemptedInitialCheck = false;
    let refreshTokenPending = false;

    const clearScheduled = () => {
        if (timer !== null) clearTimer(timer);
        timer = null;
    };
    const schedule = (delay, options = {}) => {
        clearScheduled();
        if (stopped || !foreground || !online) return;
        timer = setTimer(() => {
            timer = null;
            check(options).catch(() => {});
        }, delay);
    };
    const check = ({ manual = false, force = false, retry = false } = {}) => {
        if (stopped) return Promise.resolve({ status: 'superseded' });
        if (force) refreshTokenPending = true;
        if (!foreground || !online) {
            if (manual && !online) {
                const error = new Error('Connect to the internet, then check device alerts again.');
                onError(error);
                return Promise.reject(error);
            }
            return Promise.resolve({ status: 'deferred' });
        }
        if (inFlight) return inFlight;
        const remaining = AUTO_CHECK_INTERVAL_MS - (now() - lastStartedAt);
        if (!manual && !retry && remaining > 0) {
            if (timer === null || force) schedule(remaining, { force });
            return Promise.resolve({ status: 'deferred' });
        }
        clearScheduled();
        if (manual) retryIndex = 0;
        lastStartedAt = now();
        const forceRegistration = manual || refreshTokenPending;
        refreshTokenPending = false;
        const requestPermission = manual || !attemptedInitialCheck;
        attemptedInitialCheck = true;
        onChecking({ manual });
        const pending = Promise.resolve().then(() => register({
            force: forceRegistration,
            requestPermission,
            onlyIfUndetermined: !manual,
        })).then((result) => {
            if (stopped) return { status: 'superseded' };
            if (result.status !== 'superseded') onResult(result);
            if (result.deactivationPending) {
                if (retryIndex < RETRY_DELAYS_MS.length) {
                    schedule(RETRY_DELAYS_MS[retryIndex++], { retry: true });
                }
            } else {
                retryIndex = 0;
                if (result.status.startsWith('registered')) schedule(PUSH_REGISTRATION_REFRESH_MS);
            }
            return result;
        }).catch((error) => {
            if (stopped) return { status: 'superseded' };
            onError(error);
            if (retryIndex < RETRY_DELAYS_MS.length) {
                schedule(RETRY_DELAYS_MS[retryIndex++], { retry: true, force: forceRegistration });
            }
            throw error;
        }).finally(() => {
            if (inFlight === pending) inFlight = null;
            if (refreshTokenPending && !stopped && foreground && online) {
                schedule(Math.max(0, AUTO_CHECK_INTERVAL_MS - (now() - lastStartedAt)), { force: true });
            }
        });
        inFlight = pending;
        return pending;
    };
    const updateAvailability = () => {
        if (!foreground || !online) clearScheduled();
        else {
            retryIndex = 0;
            check().catch(() => {});
        }
    };
    return {
        check,
        setForeground(value) {
            if (foreground === value) return;
            foreground = value;
            updateAvailability();
        },
        setOnline(value) {
            if (online === value) return;
            online = value;
            updateAvailability();
        },
        stop() {
            stopped = true;
            clearScheduled();
        },
    };
};
