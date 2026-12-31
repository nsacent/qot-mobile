const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const babel = require('@babel/core');

const filename = path.join(__dirname, '../app/api/client.js');
const { code } = babel.transformSync(fs.readFileSync(filename, 'utf8'), {
    filename, babelrc: false, configFile: false,
    plugins: ['@babel/plugin-transform-modules-commonjs'],
});
const flush = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
};
const sessionFor = (id, suffix = '') => ({
    user: { id }, tokens: { access: `access-${id}${suffix}`, refresh: `refresh-${id}${suffix}` },
});
const response = (status, data) => ({
    status, ok: status >= 200 && status < 300,
    headers: { get: () => 'application/json' },
    json: async () => data,
});

function loadClient(timers = {}) {
    const module = { exports: {} };
    const state = { session: sessionFor(1), fetch: null, getDeviceId: null };
    const calls = { requests: [], updates: [], clears: 0 };
    const mocks = {
        './session': {
            getSession: () => state.session,
            async updateTokens(tokens) {
                calls.updates.push(tokens);
                if (state.session) state.session = { ...state.session, tokens: { ...state.session.tokens, ...tokens } };
            },
            async clearSession() { calls.clears += 1; state.session = null; },
        },
        '../utils/deviceIdentity': { getDeviceId: async () => state.getDeviceId ? state.getDeviceId() : 'test-device' },
        'react-native': { Platform: { OS: 'android' } },
    };
    vm.runInNewContext(code, {
        module, exports: module.exports, process: { env: {} }, AbortController,
        setTimeout, clearTimeout, ...timers,
        fetch: async (url, request) => {
            calls.requests.push({ url, request });
            return state.fetch(url, request);
        },
        require(name) { assert.ok(name in mocks, `Unexpected module ${name}`); return mocks[name]; },
    }, { filename });
    return { ...module.exports, state, calls };
}

const deviceOptions = (method = 'POST', expectedUserId = '1') => ({
    authenticated: true, expectedUserId, method, body: { expo_push_token: 'ExpoPushToken[test]' },
});

for (const method of ['POST', 'DELETE']) {
    test(`account-bound device ${method} refreshes an expired access token and retries once`, async () => {
        const client = loadClient();
        client.state.fetch = async (url, request) => {
            if (url.endsWith('/auth/token/refresh/')) return response(200, { access: 'fresh-access', refresh: 'rotated-refresh' });
            return request.headers.Authorization === 'Bearer fresh-access'
                ? response(200, { ok: true }) : response(401, { detail: 'Expired' });
        };
        assert.equal((await client.apiRequest('/notifications/devices/', deviceOptions(method))).ok, true);
        assert.equal(client.calls.requests.length, 3);
        assert.equal(client.calls.requests[2].request.method, method);
        assert.equal(client.calls.requests[2].request.headers.Authorization, 'Bearer fresh-access');
        assert.equal(client.calls.requests[2].request.body, client.calls.requests[0].request.body);
        assert.equal(client.calls.requests[0].request.expectedUserId, undefined);
        assert.equal(client.state.session.tokens.refresh, 'rotated-refresh');
        assert.equal(client.calls.clears, 0);
    });
}

test('account-bound request cannot start or resume device lookup under a different account', async () => {
    const client = loadClient();
    await assert.rejects(client.apiRequest('/notifications/devices/', deviceOptions('POST', '2')), /account changed/);
    const lookup = deferred();
    client.state.getDeviceId = () => lookup.promise;
    const attempt = client.apiRequest('/notifications/devices/', deviceOptions());
    const rejected = assert.rejects(attempt, /account changed/);
    client.state.session = sessionFor(2);
    lookup.resolve('test-device');
    await rejected;
    assert.equal(client.calls.requests.length, 0);
});

test('an account switch while waiting for 401 prevents refreshing or retrying the device request', async () => {
    const client = loadClient();
    const first = deferred();
    client.state.fetch = () => first.promise;
    const attempt = client.apiRequest('/notifications/devices/', deviceOptions());
    const rejected = assert.rejects(attempt, /account changed/);
    await flush();
    client.state.session = sessionFor(2);
    first.resolve(response(401, { detail: 'Expired' }));
    await rejected;
    assert.equal(client.calls.requests.length, 1);
    assert.equal(client.calls.updates.length, 0);
});

for (const refreshStatus of [200, 401]) {
    test(`late refresh status ${refreshStatus} cannot modify a replacement account or retry its device request`, async () => {
        const client = loadClient();
        const refresh = deferred();
        client.state.fetch = (url) => url.endsWith('/auth/token/refresh/')
            ? refresh.promise : response(401, { detail: 'Expired' });
        const attempt = client.apiRequest('/notifications/devices/', deviceOptions());
        const rejected = assert.rejects(attempt, /account changed/);
        await flush();
        client.state.session = sessionFor(2);
        refresh.resolve(response(refreshStatus, { access: 'old-account-access', detail: 'Invalid refresh' }));
        await rejected;
        assert.equal(client.calls.requests.length, 2);
        assert.equal(client.calls.updates.length, 0);
        assert.equal(client.calls.clears, 0);
        assert.equal(client.state.session.tokens.access, 'access-2');
    });
}

test('late refresh cannot overwrite a newer sign-in to the same account', async () => {
    const client = loadClient();
    const refresh = deferred();
    client.state.fetch = (url) => url.endsWith('/auth/token/refresh/')
        ? refresh.promise : response(401, { detail: 'Expired' });
    const attempt = client.apiRequest('/notifications/devices/', deviceOptions());
    const rejected = assert.rejects(attempt, (error) => error.status === 401);
    await flush();
    client.state.session = sessionFor(1, '-new-sign-in');
    refresh.resolve(response(200, { access: 'stale-access' }));
    await rejected;
    assert.equal(client.calls.updates.length, 0);
    assert.equal(client.state.session.tokens.access, 'access-1-new-sign-in');
    assert.equal(client.calls.requests.length, 2);
});

test('concurrent same-account requests share one refresh and both retry with its new token', async () => {
    const client = loadClient();
    const refresh = deferred();
    client.state.fetch = (url, request) => {
        if (url.endsWith('/auth/token/refresh/')) return refresh.promise;
        return response(request.headers.Authorization === 'Bearer fresh' ? 200 : 401, { ok: true });
    };
    const attempts = [client.apiRequest('/notifications/devices/', deviceOptions()), client.apiRequest('/notifications/devices/', deviceOptions('DELETE'))];
    await flush();
    assert.equal(client.calls.requests.filter(({ url }) => url.endsWith('/auth/token/refresh/')).length, 1);
    refresh.resolve(response(200, { access: 'fresh' }));
    await Promise.all(attempts);
    assert.equal(client.calls.updates.length, 1);
    assert.equal(client.calls.requests.length, 5);
});

test('a new account can refresh while an old account refresh is pending', async () => {
    const client = loadClient();
    const oldRefresh = deferred();
    client.state.fetch = (url, request) => {
        if (url.endsWith('/auth/token/refresh/')) {
            return JSON.parse(request.body).refresh === 'refresh-1'
                ? oldRefresh.promise : response(200, { access: 'fresh-2' });
        }
        return response(request.headers.Authorization === 'Bearer fresh-2' ? 200 : 401, { ok: true });
    };
    const oldAttempt = client.apiRequest('/notifications/devices/', deviceOptions());
    const rejected = assert.rejects(oldAttempt, /account changed/);
    await flush();
    client.state.session = sessionFor(2);
    assert.equal((await client.apiRequest('/notifications/devices/', deviceOptions('POST', '2'))).ok, true);
    oldRefresh.resolve(response(200, { access: 'stale-1' }));
    await rejected;
    assert.equal(client.state.session.tokens.access, 'fresh-2');
    assert.equal(client.calls.updates.length, 1);
    assert.equal(client.calls.requests.filter(({ url }) => url.endsWith('/auth/token/refresh/')).length, 2);
});

test('a temporary refresh outage preserves sign-in for the monitor to retry later', async () => {
    const client = loadClient();
    client.state.fetch = (url) => url.endsWith('/auth/token/refresh/')
        ? response(503, { detail: 'Temporarily unavailable' }) : response(401, { detail: 'Expired' });
    await assert.rejects(client.apiRequest('/notifications/devices/', deviceOptions()), (error) => error.status === 503);
    assert.equal(client.calls.clears, 0);
    assert.equal(client.state.session.tokens.refresh, 'refresh-1');
});

test('a stalled refresh times out, preserves sign-in and allows a fresh retry', async () => {
    const timers = new Map();
    let nextId = 0;
    const client = loadClient({
        setTimeout(callback, delay) {
            assert.equal(delay, 15000);
            const id = ++nextId;
            timers.set(id, callback);
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
    });
    let stalled = true;
    let stalledSignal;
    client.state.fetch = (url, request) => {
        if (url.endsWith('/auth/token/refresh/')) {
            if (stalled) {
                stalledSignal = request.signal;
                // Deliberately ignore abort to prove the shared promise is
                // released even when the native network request stays pending.
                return new Promise(() => {});
            }
            return response(200, { access: 'fresh-access' });
        }
        return response(request.headers.Authorization === 'Bearer fresh-access' ? 200 : 401, { ok: true });
    };
    const attempt = client.apiRequest('/notifications/devices/', deviceOptions());
    const rejected = assert.rejects(attempt, (error) => error.status === 0 && /sign-in is still saved/.test(error.message));
    await flush();
    assert.equal(timers.size, 1);
    [...timers.values()][0]();
    await rejected;
    assert.equal(stalledSignal.aborted, true);
    assert.equal(client.calls.clears, 0);
    assert.equal(client.state.session.tokens.refresh, 'refresh-1');
    assert.equal(timers.size, 0);
    stalled = false;
    assert.equal((await client.apiRequest('/notifications/devices/', deviceOptions())).ok, true);
    assert.equal(client.calls.requests.filter(({ url }) => url.endsWith('/auth/token/refresh/')).length, 2);
    assert.equal(timers.size, 0);
});
