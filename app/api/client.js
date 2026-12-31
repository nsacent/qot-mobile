import {
    clearSession,
    getSession,
    updateTokens,
} from './session';
import { getDeviceId } from '../utils/deviceIdentity';
import { Platform } from 'react-native';

export const API_BASE_URL = (
    process.env.EXPO_PUBLIC_API_BASE_URL || 'https://api.qot.ug/api/v1'
).replace(/\/$/, '');

export class ApiError extends Error {
    constructor(message, status, data) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.data = data;
    }
}

const firstErrorMessage = (data) => {
    if (!data) return 'Something went wrong. Please try again.';
    if (typeof data === 'string') return data;
    if (typeof data.detail === 'string') return data.detail;
    if (typeof data.message === 'string') return data.message;

    for (const value of Object.values(data)) {
        if (typeof value === 'string') return value;
        if (Array.isArray(value) && value.length) return String(value[0]);
        if (value && typeof value === 'object') {
            const nested = firstErrorMessage(value);
            if (nested) return nested;
        }
    }

    return 'Something went wrong. Please try again.';
};

const parseResponse = async (response) => {
    if (response.status === 204) return null;

    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) return response.json();

    const text = await response.text();
    return text || null;
};

let refreshState = null;

const isInvalidRefreshResponse = (status) => (
    status === 400 || status === 401 || status === 403
);

const refreshAccessToken = async () => {
    const session = getSession();
    const refresh = session?.tokens?.refresh;
    const userId = String(session?.user?.id || '');
    if (!refresh) return null;
    const isCurrentSession = () => (
        String(getSession()?.user?.id || '') === userId
        && getSession()?.tokens?.refresh === refresh
    );

    if (refreshState?.refresh !== refresh || refreshState?.userId !== userId) {
        const state = { refresh, userId, promise: null };
        state.promise = (async () => {
            const deviceId = await getDeviceId().catch(() => '');
            if (!isCurrentSession()) return null;
            let response;
            let refreshTimeout;
            const controller = new AbortController();

            try {
                response = await Promise.race([
                    fetch(`${API_BASE_URL}/auth/token/refresh/`, {
                        method: 'POST',
                        signal: controller.signal,
                        headers: {
                            'Content-Type': 'application/json',
                            'X-QOT-Platform': Platform.OS,
                            ...(deviceId ? { 'X-QOT-Device-ID': deviceId } : {}),
                        },
                        body: JSON.stringify({ refresh }),
                    }),
                    new Promise((_, reject) => {
                        refreshTimeout = setTimeout(() => {
                            controller.abort();
                            reject(new Error('Sign-in refresh timed out.'));
                        }, 15000);
                    }),
                ]);
            } catch {
                throw new ApiError(
                    'Could not reach QOT. Your sign-in is still saved; reconnect and try again.',
                    0,
                    null,
                );
            } finally {
                clearTimeout(refreshTimeout);
            }

            const data = await parseResponse(response);
            // A refresh that finishes after sign-out/account replacement must
            // never replace or clear the newly active account's credentials.
            if (!isCurrentSession()) return null;

            if (!response.ok || !data?.access) {
                // A temporary outage must never sign the user out. Only a response
                // that proves the refresh token is invalid/revoked may clear it.
                if (isInvalidRefreshResponse(response.status)) {
                    await clearSession();
                    return null;
                }

                throw new ApiError(
                    firstErrorMessage(data),
                    response.status,
                    data,
                );
            }

            await updateTokens({
                access: data.access,
                refresh: data.refresh || refresh,
            });
            return data.access;
        })().finally(() => {
            if (refreshState === state) refreshState = null;
        });
        refreshState = state;
    }

    return refreshState.promise;
};

export const apiRequest = async (path, options = {}) => {
    const {
        body,
        headers = {},
        authenticated = false,
        retry = true,
        expectedUserId,
        ...requestOptions
    } = options;

    const assertExpectedAccount = () => {
        if (expectedUserId !== undefined
            && String(getSession()?.user?.id || '') !== String(expectedUserId)) {
            throw new ApiError('Your account changed. Please try again.', 0, null);
        }
    };
    assertExpectedAccount();
    const session = getSession();
    const deviceId = await getDeviceId().catch(() => '');
    assertExpectedAccount();
    const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
    const requestHeaders = {
        Accept: 'application/json',
        'X-QOT-Platform': Platform.OS,
        ...(deviceId ? { 'X-QOT-Device-ID': deviceId } : {}),
        ...(!isFormData && body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
    };

    if (authenticated && session?.tokens?.access) {
        requestHeaders.Authorization = `Bearer ${session.tokens.access}`;
    }

    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    let response;

    try {
        response = await fetch(`${API_BASE_URL}${cleanPath}`, {
            ...requestOptions,
            headers: requestHeaders,
            body: body === undefined || isFormData || typeof body === 'string'
                ? body
                : JSON.stringify(body),
        });
    } catch {
        throw new ApiError(
            'Could not reach QOT. Check your internet connection and try again.',
            0,
            null,
        );
    }

    if (response.status === 401 && authenticated && retry) {
        assertExpectedAccount();
        const access = await refreshAccessToken();
        assertExpectedAccount();
        if (access) {
            return apiRequest(path, { ...options, retry: false });
        }
    }

    const data = await parseResponse(response);
    if (!response.ok) {
        throw new ApiError(firstErrorMessage(data), response.status, data);
    }

    return data;
};
