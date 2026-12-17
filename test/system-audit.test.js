const Homey = require('homey');
const fetch = require('node-fetch');
const ClientManager = require('../lib/client-manager');
const AccountManager = require('../lib/account-manager');
const EnodeAPI = require('../lib/enode-api');
const ErrorHandler = require('../lib/errorHandler');
const { getMachineToken, clearTokenCache } = require('../lib/enode-machine-token');
const { makeDevice } = require('./helpers/device-harness');
const widget = require('../widgets/xpeng/api');

function makeHomey(initial = {}) {
    const store = { ...initial };
    return {
        settings: { get: key => store[key], set: (key, value) => { store[key] = value; } },
        cloud: { getHomeyId: async () => 'owner' },
        log: jest.fn(), error: jest.fn(), store,
    };
}
const ok = data => ({ ok: true, json: async () => data });
const failure = (status, message) => ({ ok: false, status, text: async () => message });

beforeEach(() => {
    Homey.env = {};
    fetch.mockReset();
    clearTokenCache();
});

describe('production account registration', () => {
    test('loads new credentials even when a default was saved by an earlier version', () => {
        Homey.env = { ENODE_CLIENT_ID_6: 'extra-client', ENODE_CLIENT_SECRET_6: 'extra-secret' };
        const homey = makeHomey({ default_client: 'primary' });
        const manager = new ClientManager(homey);
        expect(manager.getClientCredentials('client_6')).toMatchObject({ clientId: 'extra-client', clientSecret: 'extra-secret' });
        expect(manager.getDefaultClient()).toBe('client_6');
        expect(JSON.stringify(homey.store)).not.toContain('extra-secret');
    });

    test('accepts numbered accounts with gaps and beyond ten', () => {
        Homey.env = {
            ENODE_CLIENT_ID_11: 'eleven', ENODE_CLIENT_SECRET_11: 'eleven-secret',
            ENODE_CLIENT_ID_3: '', ENODE_CLIENT_SECRET_3: '',
            ENODE_CLIENT_ID_7: 'seven', ENODE_CLIENT_SECRET_7: 'seven-secret',
        };
        const manager = new ClientManager(makeHomey());
        expect(manager.getAllClients().map(c => c.id)).toEqual(['client_7', 'client_11']);
        expect(manager.getDefaultClient()).toBe('client_7');
    });

    test('does not infer shared capacity from this Homey\'s VIN and vehicle-id mappings', () => {
        const manager = new ClientManager(makeHomey());
        manager.addClient('primary', 'Primary', 'p', 'ps');
        manager.addClient('secondary', 'Secondary', 's', 'ss');
        for (let i = 0; i < 30; i++) manager.setVehicleClient(`old-id-${i}`, 'primary');
        expect(manager.getClientForNewVehicle()).toBe('primary');
    });

    test('keeps secrets isolated between Homey instances', () => {
        const first = new ClientManager(makeHomey());
        const second = new ClientManager(makeHomey());
        first.addClient('primary', 'Primary', 'first', 'first-secret');
        second.addClient('primary', 'Primary', 'second', 'second-secret');
        expect(first.getClientCredentials('primary').clientSecret).toBe('first-secret');
    });

    test('legacy account wrapper accepts an additional registered client', () => {
        const manager = new AccountManager(makeHomey());
        manager.clientManager.addClient('client_6', 'Extra', 'extra', 'secret');
        manager.setVehicleAccount('VIN6', 'client_6');
        manager.setDefaultAccount('client_6');
        expect(manager.getVehicleCredentials('VIN6')).toMatchObject({ accountId: 'client_6', clientId: 'extra' });
    });
});

describe('API discovery and pairing', () => {
    let api;
    let homey;
    let readCars;
    beforeEach(() => {
        homey = makeHomey({ authorized_vins: ['KNOWN'] });
        api = new EnodeAPI(homey);
        api.clientManager.addClient('primary', 'Primary', 'p', 'ps');
        api.clientManager.addClient('client_6', 'Extra', 'e', 'es');
        api.getAccessToken = jest.fn().mockResolvedValue('token');
        api.retryBaseDelayMs = 1;
        readCars = api._getVehiclesForClient.bind(api);
        // Linking counts the cars per client first; by default no client has any
        api._getVehiclesForClient = jest.fn().mockResolvedValue([]);
    });
    afterEach(() => api.destroy());

    const fullClient = () => Array.from({ length: 25 }, (_, i) => ({ id: `v${i}`, userId: `u${i}` }));

    test('new users go straight to a client with a free seat', async () => {
        api.findClientForUser = jest.fn().mockResolvedValue(null);
        api._getVehiclesForClient = jest.fn(async id => (id === 'primary' ? fullClient() : []));
        fetch.mockResolvedValueOnce(ok({ linkUrl: 'https://link.enode.io/room' }));
        await expect(api.generateVehicleLink('new')).resolves.toBe('https://link.enode.io/room');
        expect(api.getAccessToken.mock.calls).toEqual([[null, 'client_6']]);
    });

    test('a client that looks full is still tried when the others fail', async () => {
        api.findClientForUser = jest.fn().mockResolvedValue(null);
        api._getVehiclesForClient = jest.fn(async id => (id === 'primary' ? fullClient() : []));
        fetch.mockResolvedValueOnce(failure(403, 'Connections limit reached'))
            .mockResolvedValueOnce(ok({ linkUrl: 'https://link.enode.io/last' }));
        await expect(api.generateVehicleLink('new')).resolves.toBe('https://link.enode.io/last');
        expect(api.getAccessToken.mock.calls).toEqual([[null, 'client_6'], [null, 'primary']]);
    });

    test('a client whose cars cannot be read in time is tried after one with room', async () => {
        api.seatCheckDeadlineMs = 20;
        api.findClientForUser = jest.fn().mockResolvedValue(null);
        api._getVehiclesForClient = jest.fn(id => (
            id === 'primary' ? new Promise(() => {}) : Promise.resolve([])
        ));
        fetch.mockResolvedValueOnce(ok({ linkUrl: 'https://link.enode.io/room' }));
        await expect(api.generateVehicleLink('new')).resolves.toBe('https://link.enode.io/room');
        expect(api.getAccessToken.mock.calls).toEqual([[null, 'client_6']]);
    });

    test('a client that hangs on the link request does not stop the next one', async () => {
        api.linkStepDeadlineMs = 20;
        api.findClientForUser = jest.fn().mockResolvedValue(null);
        fetch.mockImplementationOnce(() => new Promise(() => {}))
            .mockResolvedValueOnce(ok({ linkUrl: 'https://link.enode.io/next' }));
        await expect(api.generateVehicleLink('new')).resolves.toBe('https://link.enode.io/next');
    });

    test('a hanging user lookup fails quickly and never creates a link', async () => {
        api.linkStepDeadlineMs = 20;
        fetch.mockImplementation(() => new Promise(() => {}));
        await expect(api.generateVehicleLink('returning')).rejects.toThrow('timed out');
        expect(fetch.mock.calls.some(([, options]) => options.method === 'POST')).toBe(false);
    });

    test('discovers a second owned car while keeping previously authorized vehicles', async () => {
        const result = await api._filterVehicles([
            { id: 'existing', userId: 'homey-owner', information: { vin: 'KNOWN' } },
            { id: 'second', userId: 'homey-owner', information: { vin: 'NEW' } },
            { id: 'foreign-copy', userId: 'someone-else', information: { vin: 'KNOWN' } },
            { id: 'foreign', userId: 'someone-else', information: { vin: 'OTHER' } },
        ]);
        expect(result.map(v => v.id)).toEqual(['existing', 'second']);
        expect(homey.store.authorized_vins).toEqual(['KNOWN', 'NEW']);
    });

    test('ignores empty users left by abandoned connection attempts', async () => {
        fetch.mockResolvedValueOnce(ok({ linkedVendors: [] }))
            .mockResolvedValueOnce(ok({ linkedVendors: [{ vendor: 'XPENG' }] }));
        await expect(api.findClientForUser('returning')).resolves.toBe('client_6');
        expect(fetch.mock.calls.every(([, options]) => options.signal)).toBe(true);
    });

    test('does not create a new link when user lookup cannot prove the user is absent', async () => {
        fetch.mockResolvedValue(failure(503, 'Unavailable'));
        await expect(api.generateVehicleLink('returning')).rejects.toThrow('503');
        expect(fetch.mock.calls.some(([, options]) => options.method === 'POST')).toBe(false);
    });

    test('a client with rejected credentials does not block linking for everyone', async () => {
        api.getAccessToken = jest.fn(async (vehicleId, clientId) => {
            if (clientId === 'primary') {
                const error = new Error('Error fetching access token: status: 401 invalid_client');
                error.status = 401;
                throw error;
            }
            return 'token';
        });
        fetch.mockResolvedValueOnce(failure(404, 'Not found'))
            .mockResolvedValueOnce(ok({ linkUrl: 'https://link.enode.io/extra' }));
        await expect(api.generateVehicleLink('new')).resolves.toBe('https://link.enode.io/extra');
    });

    test('finds a returning user even when another client is rejecting credentials', async () => {
        fetch.mockImplementation(async (url, options) => (
            options.headers.Authorization === 'Bearer bad'
                ? failure(403, 'Forbidden')
                : ok({ linkedVendors: [{ vendor: 'XPENG' }] })
        ));
        api.getAccessToken = jest.fn(async (vehicleId, clientId) => (clientId === 'primary' ? 'bad' : 'token'));
        await expect(api.findClientForUser('returning')).resolves.toBe('client_6');
    });

    test('sends the browser to the "connected" page after the Enode login', async () => {
        api.findClientForUser = jest.fn().mockResolvedValue('client_6');
        fetch.mockResolvedValueOnce(ok({ linkUrl: 'https://link.enode.io/x' }));
        await api.generateVehicleLink('returning');
        expect(JSON.parse(fetch.mock.calls[0][1].body).redirectUri)
            .toBe('https://decline27.github.io/Xpeng/linked.html');
    });

    test('retries a link request after a temporary Enode error', async () => {
        api.findClientForUser = jest.fn().mockResolvedValue('client_6');
        fetch.mockResolvedValueOnce(failure(502, 'Bad gateway'))
            .mockResolvedValueOnce(ok({ linkUrl: 'https://link.enode.io/retry' }));
        await expect(api.generateVehicleLink('returning')).resolves.toBe('https://link.enode.io/retry');
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    test('new users try the additional account after a capacity rejection', async () => {
        api.findClientForUser = jest.fn().mockResolvedValue(null);
        fetch.mockResolvedValueOnce(failure(403, 'Connections limit reached'))
            .mockResolvedValueOnce(ok({ linkUrl: 'https://link.enode.io/extra' }));
        await expect(api.generateVehicleLink('new')).resolves.toBe('https://link.enode.io/extra');
        expect(api.getAccessToken.mock.calls).toEqual([[null, 'primary'], [null, 'client_6']]);
    });

    test('new users skip past a client that recently said it was full', async () => {
        api.findClientForUser = jest.fn().mockResolvedValue(null);
        fetch.mockResolvedValueOnce(failure(403, 'Connections limit reached'))
            .mockResolvedValueOnce(ok({ linkUrl: 'https://link.enode.io/first' }))
            .mockResolvedValueOnce(ok({ linkUrl: 'https://link.enode.io/second' }));
        await api.generateVehicleLink('first');
        api.getAccessToken.mockClear();

        await expect(api.generateVehicleLink('second')).resolves.toBe('https://link.enode.io/second');
        expect(api.getAccessToken.mock.calls).toEqual([[null, 'client_6']]);
    });

    test('a repair on a full account falls back to an account with room', async () => {
        // Enode refuses every new link on a full client, even for a user already on it
        fetch.mockResolvedValueOnce(failure(403, 'Connections limit reached'))
            .mockResolvedValueOnce(ok({ linkUrl: 'https://link.enode.io/room' }));
        await expect(api.generateVehicleLink('existing', 'client_6')).resolves.toBe('https://link.enode.io/room');
        expect(api.getAccessToken.mock.calls).toEqual([[null, 'client_6'], [null, 'primary']]);
    });

    test('a pinned account never rotates on errors other than a full account', async () => {
        fetch.mockResolvedValue(failure(400, 'Bad request'));
        await expect(api.generateVehicleLink('existing', 'client_6')).rejects.toThrow('400');
        expect(api.getAccessToken.mock.calls).toEqual([[null, 'client_6']]);
    });

    test('propagates authentication failures instead of reporting an empty garage', async () => {
        api._getVehiclesForClient = readCars;
        fetch.mockResolvedValue(failure(401, 'Unauthorized'));
        await expect(api.getVehicles()).rejects.toThrow('401');
    });

    test('single-vehicle reads retain the hosting account', async () => {
        fetch.mockResolvedValue(ok({ id: 'vehicle', information: { vin: 'VIN6' } }));
        await expect(api.getVehicleData('vehicle', 'client_6')).resolves.toMatchObject({ _clientId: 'client_6', _accountId: 'client_6' });
    });

    test('a rate-limited wake request still reads uncached vehicle data', async () => {
        api.requestCache.set('vehicle_vehicle', { id: 'vehicle', chargeState: { batteryLevel: 20 } });
        api.refreshState.set('vehicle', { last: Date.now(), count: 1, windowStart: Date.now() });
        fetch.mockResolvedValue(ok({ id: 'vehicle', chargeState: { batteryLevel: 80 } }));
        const data = await api.refreshVehicleData('vehicle', 0, 'client_6');
        expect(data.chargeState.batteryLevel).toBe(80);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0][0]).not.toContain('refresh-hint');
    });
});

describe('device data freshness and account routing', () => {
    test('a successful poll of old data does not prevent later refresh attempts', async () => {
        const stale = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
        const { device, store } = makeDevice({
            capabilities: { chargingStatus: 'Not Connected' },
            store: { lastDataUpdate: Date.now() },
            vehicle: { id: 'vehicle-123', lastSeen: stale, chargeState: { isCharging: false } },
        });
        await device.pollVehicleData();
        expect(store.lastVehicleUpdate).toBe(Date.parse(stale));
        await device.pollVehicleData();
        expect(device.enodeApi.refreshVehicleData).toHaveBeenCalledTimes(1);
    });

    test('old charge data counts as stale even when location and lastSeen are current', async () => {
        const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
        const { device, store } = makeDevice({ vehicle: { id: 'vehicle-123', lastSeen: new Date().toISOString(), chargeState: { lastUpdated: old } } });
        await device.pollVehicleData();
        expect(store.lastVehicleUpdate).toBe(Date.parse(old));
    });

    test('stops waking a parked car once a wake leaves the charge timestamp unchanged', async () => {
        const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
        const { device } = makeDevice({
            capabilities: { chargingStatus: 'Not Connected' },
            vehicle: { id: 'vehicle-123', lastSeen: new Date().toISOString(), chargeState: { lastUpdated: old } },
        });
        await device.pollVehicleData(); // nothing stored yet: wakes
        await device.pollVehicleData(); // charge data old: wakes, timestamp doesn't move
        await device.pollVehicleData();
        await device.pollVehicleData();
        expect(device.enodeApi.refreshVehicleData).toHaveBeenCalledTimes(2);
    });

    test('keeps waking a parked car that is plugged in, so charging flows stay quick', async () => {
        const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
        const { device } = makeDevice({
            capabilities: { chargingStatus: 'Connected' },
            vehicle: { id: 'vehicle-123', lastSeen: new Date().toISOString(),
                chargeState: { isPluggedIn: true, isCharging: false, lastUpdated: old } },
        });
        await device.pollVehicleData();
        await device.pollVehicleData();
        await device.pollVehicleData();
        await device.pollVehicleData();
        expect(device.enodeApi.refreshVehicleData).toHaveBeenCalledTimes(4);
    });

    test('counts the charge timestamp again once it changes', async () => {
        const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
        const older = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
        const vehicle = { id: 'vehicle-123', lastSeen: new Date().toISOString(), chargeState: { lastUpdated: old } };
        const { device, store } = makeDevice({ capabilities: { chargingStatus: 'Not Connected' }, vehicle });
        await device.pollVehicleData();
        await device.pollVehicleData();
        expect(store.lastVehicleUpdate).toBe(Date.parse(vehicle.lastSeen));

        vehicle.chargeState = { lastUpdated: older };
        await device.pollVehicleData();
        expect(store.lastVehicleUpdate).toBe(Date.parse(older));
    });

    test('a repair restarts polling that was waiting in the setup-retry backoff', async () => {
        const { device, homey } = makeDevice();
        device.scheduleInitRetry();
        const retry = device.initRetryTimeout;

        await expect(device.resumeAfterRepair()).resolves.toBe(true);

        expect(homey.clearTimeout).toHaveBeenCalledWith(retry);
        expect(device.initRetryTimeout).toBeNull();
        expect(device.pollTimeout).toBeTruthy();
        expect(device.healthCheckInterval).toBeTruthy();
        expect(device.setAvailable).toHaveBeenCalled();
    });

    test('a repair that cannot fetch data leaves the setup retry in place', async () => {
        const { device } = makeDevice({ enodeApi: {
            refreshVehicleData: jest.fn().mockResolvedValue(null),
            getVehicleData: jest.fn().mockRejectedValue(new Error('Enode down')),
        } });
        device.scheduleInitRetry();
        const retry = device.initRetryTimeout;

        await expect(device.resumeAfterRepair()).resolves.toBe(false);

        expect(device.initRetryTimeout).toBe(retry);
        expect(device.setAvailable).not.toHaveBeenCalled();
    });

    test('manual refresh attempts fresh data even when the previous poll succeeded recently', async () => {
        const { device } = makeDevice({ store: { lastDataUpdate: Date.now() }, capabilities: { chargingStatus: 'Not Connected' } });
        await expect(device.refreshData()).resolves.toBe(true);
        expect(device.enodeApi.refreshVehicleData).toHaveBeenCalled();
    });

    test('does not repeatedly send unsupported wake commands', async () => {
        const { device } = makeDevice({
            vehicle: { id: 'vehicle-123', capabilities: { refreshState: { isCapable: false } } },
        });
        await device.pollVehicleData();
        device.enodeApi.refreshVehicleData.mockClear();
        await device.refreshData();
        expect(device.enodeApi.refreshVehicleData).not.toHaveBeenCalled();
        expect(device.enodeApi.getVehicleData).toHaveBeenCalled();
    });

    test('startup repairs a missing or incorrect account for the existing vehicle id', async () => {
        const { device, store } = makeDevice({
            store: { accountId: 'primary' },
            vehicle: { id: 'vehicle-123', _clientId: 'client_6' },
        });
        await device.verifyVehicle();
        expect(store.accountId).toBe('client_6');
    });
});

describe('credential rotation', () => {
    test('does not reuse tokens after a secret or account is replaced', async () => {
        fetch.mockResolvedValueOnce(ok({ access_token: 'old', expires_in: 3600 }))
            .mockResolvedValueOnce(ok({ access_token: 'new', expires_in: 3600 }));
        await getMachineToken({ clientId: 'client', clientSecret: 'old-secret' }, 'client_6');
        await expect(getMachineToken({ clientId: 'client', clientSecret: 'new-secret' }, 'client_6')).resolves.toBe('new');
    });
});

describe('user-visible errors and widget controls', () => {
    test.each(['Connections limit reached', 'connection_limit_reached'])(
        'explains capacity before interpreting HTTP 403 as a permission problem: %s', message => {
            const handled = ErrorHandler.translateError(Object.assign(new Error(message), { status: 403 }));
            expect(handled.type).toBe('capacity');
            expect(handled.suggestion).toContain('Reinstalling');
        }
    );

    test('a deleted widget selection cannot control another car', async () => {
        const car = { getId: () => 'other-car', startCharging: jest.fn(), stopCharging: jest.fn() };
        const homey = { drivers: { getDriver: () => ({ getDevices: () => [car] }) } };
        const result = await widget.startCharging({ homey, body: { deviceId: 'deleted-car' } });
        expect(result.error).toBeDefined();
        expect(car.startCharging).not.toHaveBeenCalled();
    });
});

test('vehicle pagination cannot silently return an incomplete cleanup inventory', async () => {
    const api = new EnodeAPI(makeHomey());
    api.getAccessToken = jest.fn().mockResolvedValue('token');
    fetch.mockResolvedValue(ok({ data: [{ id: 'v' }], pagination: { after: 'repeated' } }));
    await expect(api._getVehiclesForClient('primary')).rejects.toThrow('pagination repeated');
    expect(api.requestCache.get('vehicles_primary')).toBeNull();
    api.destroy();
});

test('legacy account fallback also reports an outage rather than an empty garage', async () => {
    const api = new EnodeAPI(makeHomey());
    api.accountManager.checkAccountsStatus = () => ({ primaryConfigured: true, secondaryConfigured: true });
    api._getVehiclesForClient = jest.fn().mockRejectedValue(new Error('HTTP error! status: 503'));
    await expect(api._getVehiclesUsingAccountManager()).rejects.toThrow('503');
    api.destroy();
});

test('missing production credentials are reported as configuration trouble', async () => {
    const api = new EnodeAPI(makeHomey());
    let failure;
    try { await api.getVehicles(); } catch (error) { failure = error; }
    expect(failure).toBeDefined();
    expect(ErrorHandler.translateError(failure).type).toBe('configuration');
    api.destroy();
});
