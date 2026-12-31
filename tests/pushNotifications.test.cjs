const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const babel = require('@babel/core');

const filename = path.join(__dirname, '../app/services/pushNotifications.js');
const { code } = babel.transformSync(fs.readFileSync(filename, 'utf8'), {
    filename, babelrc: false, configFile: false,
    plugins: ['@babel/plugin-transform-modules-commonjs'],
});
const flush = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
};

function fakeClock() {
    let nextId = 0;
    const timers = new Map();
    const clock = {
        now: 1000,
        timers,
        setTimer(callback, delay) {
            const id = ++nextId;
            timers.set(id, { callback, at: clock.now + delay });
            return id;
        },
        clearTimer(id) { timers.delete(id); },
        async advance(milliseconds) {
            const target = clock.now + milliseconds;
            for (;;) {
                const due = [...timers].filter(([, timer]) => timer.at <= target)
                    .sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                clock.now = due[1].at;
                timers.delete(due[0]);
                due[1].callback();
                await flush();
            }
            clock.now = target;
            await flush();
        },
    };
    return clock;
}

function loadService(options = {}) {
    const clock = fakeClock();
    const module = { exports: {} };
    const storage = new Map();
    const calls = { order: [], token: 0, prompts: 0, requests: [], channel: 0 };
    const state = {
        session: { user: { id: 1 } },
        appState: { currentState: 'active' },
        permissions: { status: 'granted', granted: true, canAskAgain: true },
        channel: { importance: 6, sound: 'default' },
        ...options,
    };
    const notifications = {
        AndroidImportance: { NONE: 2, MIN: 3, LOW: 4, DEFAULT: 5, HIGH: 6, MAX: 7 },
        IosAuthorizationStatus: { NOT_DETERMINED: 0, DENIED: 1, AUTHORIZED: 2, PROVISIONAL: 3, EPHEMERAL: 4 },
        setNotificationHandler(handler) { calls.handler = handler; },
        async setNotificationChannelAsync(id) { calls.order.push('channel'); calls.channel += 1; assert.equal(id, 'qot-updates'); },
        async getNotificationChannelAsync() { return state.channel; },
        async getPermissionsAsync() { calls.order.push('permissions'); return state.permissions; },
        async requestPermissionsAsync() { calls.prompts += 1; return state.requestedPermissions || state.permissions; },
        async getExpoPushTokenAsync() {
            calls.token += 1;
            if (state.tokenRequest) return state.tokenRequest();
            return { data: `ExpoPushToken[test-user-${state.session?.user?.id}]` };
        },
    };
    class TestDate extends Date { static now() { return clock.now; } }
    const mocks = {
        '@react-native-async-storage/async-storage': {
            getItem: async (key) => storage.get(key) || null,
            setItem: async (key, value) => storage.set(key, value),
            removeItem: async (key) => storage.delete(key),
        },
        'expo-constants': {
            __esModule: true,
            default: { executionEnvironment: 'standalone', expoConfig: { extra: { eas: { projectId: 'test-project' } } } },
            ExecutionEnvironment: { StoreClient: 'storeClient' },
        },
        'expo-device': { isDevice: true },
        'expo-notifications': notifications,
        'react-native': { Platform: { OS: state.platform || 'android' }, AppState: state.appState },
        '../api/session': { getSession: () => state.session },
        '../api/client': { apiRequest: async (url, request) => {
            calls.requests.push({ url, request, userId: state.session?.user?.id });
            if (state.apiRequest) return state.apiRequest(url, request);
            return {};
        } },
        '../utils/deviceIdentity': { getDeviceId: async () => 'test-device-id' },
    };
    vm.runInNewContext(code, {
        module, exports: module.exports, AbortController, Date: TestDate,
        setTimeout: clock.setTimer, clearTimeout: clock.clearTimer,
        require(name) { assert.ok(name in mocks, `Unexpected module ${name}`); return mocks[name]; },
    }, { filename });
    return { ...module.exports, state, calls, storage, clock };
}

test('Android checks channel/permission, registers once, and enables foreground presentation', async () => {
    const service = loadService();
    const results = await Promise.all(Array.from({ length: 6 }, () => service.registerForPushNotifications({ userId: 1 })));
    assert.ok(results.every((result) => result.status === 'registered'));
    assert.deepEqual(service.calls.order, ['channel', 'permissions']);
    assert.equal(service.calls.token, 1);
    assert.equal(service.calls.requests.length, 1);
    assert.equal(service.calls.requests[0].request.body.platform, 'android');
    assert.equal(service.calls.requests[0].request.expectedUserId, '1');
    const presentation = await service.calls.handler.handleNotification();
    assert.equal(presentation.shouldShowBanner, true);
    assert.equal(presentation.shouldShowList, true);
    assert.equal(presentation.shouldPlaySound, true);
});

test('registration cache expires and manual/token refresh bypasses it', async () => {
    const service = loadService();
    await service.registerForPushNotifications({ userId: 1 });
    await service.registerForPushNotifications({ userId: 1 });
    assert.equal(service.calls.requests.length, 1);
    assert.equal(service.calls.order.filter((value) => value === 'permissions').length, 2);
    await service.registerForPushNotifications({ userId: 1, force: true });
    assert.equal(service.calls.requests.length, 2);
    await service.clock.advance(service.PUSH_REGISTRATION_REFRESH_MS);
    await service.registerForPushNotifications({ userId: 1 });
    assert.equal(service.calls.requests.length, 3);
});

test('automatic checks never re-prompt denied permission', async () => {
    const service = loadService({ permissions: { status: 'denied', canAskAgain: true } });
    const result = await service.registerForPushNotifications({ userId: 1, requestPermission: true, onlyIfUndetermined: true });
    assert.equal(result.status, 'permission_denied');
    assert.equal(service.calls.prompts, 0);
    assert.equal(service.calls.token, 0);
});

test('undetermined permission prompts at most once automatically; manual enable can retry', async () => {
    const service = loadService({ permissions: { status: 'undetermined', canAskAgain: true } });
    for (let count = 0; count < 2; count += 1) {
        assert.equal((await service.registerForPushNotifications({ userId: 1, requestPermission: true, onlyIfUndetermined: true })).status, 'permission_required');
    }
    assert.equal(service.calls.prompts, 1);
    service.state.requestedPermissions = { status: 'granted', granted: true };
    assert.equal((await service.registerForPushNotifications({ userId: 1, requestPermission: true })).status, 'registered');
    assert.equal(service.calls.prompts, 2);
});

test('background checks and permanent denial never trigger an OS prompt', async () => {
    for (const options of [
        { appState: { currentState: 'background' }, permissions: { status: 'undetermined', canAskAgain: true } },
        { permissions: { status: 'denied', canAskAgain: false } },
    ]) {
        const service = loadService(options);
        await service.registerForPushNotifications({ userId: 1, requestPermission: true });
        assert.equal(service.calls.prompts, 0);
        assert.equal(service.calls.token, 0);
    }
});

for (const [iosStatus, resultStatus] of [[2, 'registered'], [3, 'registered_quiet'], [4, 'registered_temporary']]) {
    test(`iOS authorization ${iosStatus} can register even when root status is not granted`, async () => {
        const service = loadService({ platform: 'ios', permissions: { status: 'undetermined', granted: false, ios: { status: iosStatus } } });
        const result = await service.registerForPushNotifications({ userId: 1, requestPermission: true });
        assert.equal(result.status, resultStatus);
        assert.equal(service.calls.prompts, 0);
        assert.equal(service.calls.requests.length, 1);
        assert.equal(service.calls.requests[0].request.body.platform, 'ios');
        assert.equal(service.calls.channel, 0);
    });
}

test('iOS denied authorization takes precedence over an inconsistent granted flag', async () => {
    const service = loadService({ platform: 'ios', permissions: { status: 'granted', granted: true, canAskAgain: false, ios: { status: 1 } } });
    assert.equal((await service.registerForPushNotifications({ userId: 1 })).status, 'permission_denied');
    assert.equal(service.calls.requests.length, 0);
});

test('blocked and quiet Android channels are shown accurately without overriding settings', async () => {
    const service = loadService({ channel: { importance: 2, sound: null } });
    assert.equal((await service.registerForPushNotifications({ userId: 1 })).status, 'channel_blocked');
    assert.equal(service.calls.token, 0);
    for (const channel of [{ importance: 4, sound: 'default' }, { importance: 6, sound: null }]) {
        service.state.channel = channel;
        assert.equal((await service.registerForPushNotifications({ userId: 1 })).status, 'registered_quiet');
    }
    service.state.channel = { importance: 6, sound: 'default' };
    assert.equal((await service.registerForPushNotifications({ userId: 1 })).status, 'registered');
});

for (const blockedStatus of ['permission_denied', 'channel_blocked']) {
    test(`${blockedStatus} deactivates the current device and registers afresh after permission recovery`, async () => {
        const service = loadService();
        await service.registerForPushNotifications({ userId: 1 });
        if (blockedStatus === 'channel_blocked') service.state.channel = { importance: 2, sound: null };
        else service.state.permissions = { status: 'denied', canAskAgain: false };
        assert.equal((await service.registerForPushNotifications({ userId: 1 })).status, blockedStatus);
        assert.equal(service.calls.requests[1].request.method, 'DELETE');
        assert.equal(service.calls.requests[1].userId, 1);
        assert.equal(service.storage.size, 0);
        service.state.channel = { importance: 6, sound: 'default' };
        service.state.permissions = { status: 'granted', granted: true };
        await service.registerForPushNotifications({ userId: 1 });
        assert.equal(service.calls.requests[2].request.method, 'POST');
    });
}

test('blocked-device cleanup failures retain blocked status and can be retried', async () => {
    const service = loadService();
    await service.registerForPushNotifications({ userId: 1 });
    service.state.permissions = { status: 'denied', canAskAgain: false };
    service.state.apiRequest = async () => { throw new Error('offline'); };
    const pending = await service.registerForPushNotifications({ userId: 1 });
    assert.equal(pending.status, 'permission_denied');
    assert.equal(pending.deactivationPending, true);
    assert.equal(service.storage.size, 1);
    service.state.apiRequest = null;
    const recovered = await service.registerForPushNotifications({ userId: 1 });
    assert.equal(recovered.status, 'permission_denied');
    assert.equal(recovered.deactivationPending, undefined);
    assert.equal(service.storage.size, 0);
});

test('quiet iOS permission keeps its registered token active', async () => {
    const service = loadService({ platform: 'ios', permissions: { ios: { status: 2, allowsSound: false } } });
    assert.equal((await service.registerForPushNotifications({ userId: 1 })).status, 'registered_quiet');
    assert.ok(service.calls.requests.every(({ request }) => request.method === 'POST'));
    assert.equal(service.storage.size, 1);
});

test('failed registration is not cached and can recover', async () => {
    const service = loadService({ apiRequest: async () => { throw new Error('offline'); } });
    await assert.rejects(service.registerForPushNotifications({ userId: 1 }), /offline/);
    service.state.apiRequest = null;
    assert.equal((await service.registerForPushNotifications({ userId: 1 })).status, 'registered');
    assert.equal(service.calls.requests.length, 2);
});

test('an account change while acquiring a token prevents stale registration', async () => {
    const token = deferred();
    const service = loadService({ tokenRequest: () => token.promise });
    const oldAttempt = service.registerForPushNotifications({ userId: 1 });
    await flush();
    service.state.session = { user: { id: 2 } };
    service.state.tokenRequest = null;
    await service.registerForPushNotifications({ userId: 2 });
    token.resolve({ data: 'ExpoPushToken[old-account]' });
    assert.equal((await oldAttempt).status, 'superseded');
    assert.deepEqual(service.calls.requests.map((request) => request.userId), [2]);
    assert.equal(service.storage.get('qot.expoPushToken'), 'ExpoPushToken[test-user-2]');
});

test('account mutations are serialized and an old completion cannot overwrite new registration', async () => {
    const api = deferred();
    const service = loadService({ apiRequest: () => api.promise });
    const oldAttempt = service.registerForPushNotifications({ userId: 1 });
    await flush();
    service.state.session = { user: { id: 2 } };
    service.state.apiRequest = null;
    const newAttempt = service.registerForPushNotifications({ userId: 2 });
    await flush();
    assert.equal(service.calls.requests.length, 1);
    api.resolve({});
    assert.equal((await oldAttempt).status, 'superseded');
    assert.equal((await newAttempt).status, 'registered');
    assert.deepEqual(service.calls.requests.map((request) => request.userId), [1, 2]);
    assert.equal(service.storage.get('qot.expoPushToken'), 'ExpoPushToken[test-user-2]');
});

test('logout clears registration memory even if no token was stored', async () => {
    const service = loadService();
    await service.registerForPushNotifications({ userId: 1 });
    service.storage.clear();
    await service.unregisterPushNotifications();
    service.state.session = null;
    service.resetPushNotificationRegistration({ signedOut: true });
    service.state.session = { user: { id: 1 } };
    await service.registerForPushNotifications({ userId: 1 });
    assert.equal(service.calls.requests.filter(({ request }) => request.method === 'POST').length, 2);
});

test('automatic callbacks cannot reactivate a device while sign-out is still finishing', async () => {
    const service = loadService();
    await service.registerForPushNotifications({ userId: 1 });
    const deletion = deferred();
    service.state.apiRequest = () => deletion.promise;
    const logout = service.unregisterPushNotifications();
    await flush();
    assert.equal((await service.registerForPushNotifications({ userId: 1, force: true })).status, 'superseded');
    deletion.resolve({});
    await logout;
    assert.equal((await service.registerForPushNotifications({ userId: 1, force: true })).status, 'superseded');
    assert.deepEqual(service.calls.requests.map(({ request }) => request.method), ['POST', 'DELETE']);
});

test('an explicit recheck can recover if account deletion failed after unregistering', async () => {
    const service = loadService();
    await service.registerForPushNotifications({ userId: 1 });
    await service.unregisterPushNotifications();
    assert.equal((await service.registerForPushNotifications({
        userId: 1, force: true, requestPermission: true,
    })).status, 'registered');
    assert.deepEqual(service.calls.requests.map(({ request }) => request.method), ['POST', 'DELETE', 'POST']);
});

test('logout invalidates pending token callbacks and removes the saved token', async () => {
    const token = deferred();
    const service = loadService({ tokenRequest: () => token.promise });
    service.storage.set('qot.expoPushToken', 'ExpoPushToken[saved]');
    const attempt = service.registerForPushNotifications({ userId: 1 });
    await flush();
    await service.unregisterPushNotifications();
    service.state.session = null;
    token.resolve({ data: 'ExpoPushToken[late]' });
    assert.equal((await attempt).status, 'superseded');
    assert.equal(service.calls.requests.length, 1);
    assert.equal(service.calls.requests[0].request.method, 'DELETE');
    assert.equal(service.storage.size, 0);
});

test('stalled token requests time out and late results do not register', async () => {
    const token = deferred();
    const service = loadService({ tokenRequest: () => token.promise });
    const result = service.registerForPushNotifications({ userId: 1 });
    const rejected = assert.rejects(result, /could not connect/);
    await flush();
    await service.clock.advance(15000);
    await rejected;
    token.resolve({ data: 'ExpoPushToken[too-late]' });
    await flush();
    assert.equal(service.calls.requests.length, 0);
});

test('a stalled backend registration is aborted and does not enter the success cache', async () => {
    const service = loadService({ apiRequest: () => new Promise(() => {}) });
    const attempt = service.registerForPushNotifications({ userId: 1 });
    const rejected = assert.rejects(attempt, /could not connect/);
    await flush();
    await service.clock.advance(15000);
    await rejected;
    assert.equal(service.calls.requests[0].request.signal.aborted, true);
    service.state.apiRequest = null;
    await service.registerForPushNotifications({ userId: 1 });
    assert.equal(service.calls.requests.length, 2);
});

function loadMonitor(options = {}) {
    const service = loadService();
    const calls = [];
    const errors = [];
    const results = [];
    const monitor = service.createPushRegistrationMonitor({
        register: async (request) => { calls.push(request); if (options.fail) throw new Error('offline'); return { status: 'registered' }; },
        onResult: (result) => results.push(result),
        onError: (error) => errors.push(error),
        now: () => service.clock.now,
        setTimer: service.clock.setTimer,
        clearTimer: service.clock.clearTimer,
        ...options,
    });
    return { ...service, monitor, calls, errors, results };
}

test('monitor retries three times with backoff, then waits for a new trigger', async () => {
    const { monitor, clock, calls, errors } = loadMonitor({ fail: true });
    await assert.rejects(monitor.check(), /offline/);
    for (const delay of [5000, 30000, 120000]) await clock.advance(delay);
    assert.equal(calls.length, 4);
    assert.equal(errors.length, 4);
    assert.equal(clock.timers.size, 0);
    assert.equal(calls[0].requestPermission, true);
    assert.ok(calls.slice(1).every((request) => !request.requestPermission));
    monitor.setOnline(false);
    monitor.setOnline(true);
    await clock.advance(30000);
    assert.equal(calls.length, 5);
    monitor.stop();
});

test('monitor pauses in background/offline and refreshes on foreground/reconnect', async () => {
    const { monitor, clock, calls } = loadMonitor({ initialForeground: false, initialOnline: false });
    await monitor.check();
    assert.equal(calls.length, 0);
    monitor.setForeground(true);
    assert.equal(calls.length, 0);
    monitor.setOnline(true);
    await flush();
    assert.equal(calls.length, 1);
    monitor.setForeground(false);
    assert.equal(clock.timers.size, 0);
    await clock.advance(60000);
    assert.equal(calls.length, 1);
    monitor.setForeground(true);
    await flush();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].requestPermission, false);
    monitor.stop();
});

test('monitor bounds automatic event bursts and permits a manual force recheck', async () => {
    const { monitor, clock, calls } = loadMonitor();
    await monitor.check();
    for (let count = 0; count < 10; count += 1) {
        monitor.setOnline(false);
        monitor.setOnline(true);
    }
    await flush();
    assert.equal(calls.length, 1);
    await clock.advance(30000);
    assert.equal(calls.length, 2);
    await monitor.check({ manual: true });
    assert.equal(calls.length, 3);
    assert.equal(calls[2].force, true);
    assert.equal(calls[2].onlyIfUndetermined, false);
    monitor.stop();
});

test('monitor refreshes periodically while active and stops timers/callbacks on cleanup', async () => {
    const { monitor, clock, calls, results, PUSH_REGISTRATION_REFRESH_MS } = loadMonitor();
    await monitor.check();
    await clock.advance(PUSH_REGISTRATION_REFRESH_MS);
    assert.equal(calls.length, 2);
    monitor.stop();
    await clock.advance(PUSH_REGISTRATION_REFRESH_MS);
    assert.equal(calls.length, 2);
    assert.equal(results.length, 2);
    assert.equal(clock.timers.size, 0);
    const pending = deferred();
    const late = loadMonitor({ register: () => pending.promise });
    const check = late.monitor.check();
    await flush();
    late.monitor.stop();
    pending.resolve({ status: 'registered' });
    assert.equal((await check).status, 'superseded');
    assert.equal(late.results.length, 0);
});

test('token changes in the background force a refresh when the app returns', async () => {
    const { monitor, clock, calls } = loadMonitor();
    await monitor.check();
    monitor.setForeground(false);
    await monitor.check({ force: true });
    await clock.advance(60000);
    monitor.setForeground(true);
    await flush();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].force, true);
    assert.equal(calls[1].requestPermission, false);
    monitor.stop();
});

test('failed forced refresh remains forced on its retry despite an existing success cache', async () => {
    const calls = [];
    let shouldFail = false;
    const { monitor, clock } = loadMonitor({ register: async (request) => {
        calls.push(request);
        if (shouldFail) { shouldFail = false; throw new Error('offline'); }
        return { status: 'registered' };
    } });
    await monitor.check();
    shouldFail = true;
    await assert.rejects(monitor.check({ manual: true }), /offline/);
    await clock.advance(5000);
    assert.equal(calls[2].force, true);
    assert.equal(calls[2].requestPermission, false);
    monitor.stop();
});

test('monitor retries blocked-device cleanup without hiding the permission status', async () => {
    let attempts = 0;
    const { monitor, clock, results, errors } = loadMonitor({ register: async () => ({
        status: 'channel_blocked', deactivationPending: ++attempts < 3,
    }) });
    await monitor.check();
    await clock.advance(35000);
    assert.equal(attempts, 3);
    assert.ok(results.every((result) => result.status === 'channel_blocked'));
    assert.equal(errors.length, 0);
    assert.equal(clock.timers.size, 0);
    monitor.stop();
});
