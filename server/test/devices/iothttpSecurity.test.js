'use strict';

const assert = require('assert').strict;
const Module = require('module');

const DRIVER = '../../runtime/devices/iothttp';

function loadDriver(axiosMock) {
    const originalLoad = Module._load;
    const target = require.resolve(DRIVER);
    Module._load = function (request, parent, isMain) {
        if (request === 'axios' && parent && parent.filename === target) {
            return axiosMock;
        }
        return originalLoad.apply(this, arguments);
    };
    try {
        delete require.cache[target];
        return require(DRIVER);
    } finally {
        Module._load = originalLoad;
    }
}

function makeLogger() {
    return { info: () => { }, warn: () => { }, error: () => { }, debug: () => { } };
}

function makeDevice(property) {
    return {
        id: 'dev-1',
        name: 'http-device',
        polling: 1000,
        property: Object.assign({ address: 'http://127.0.0.1:9', method: 'GET', timeout: 500 }, property),
        tags: {
            'tag-1': { id: 'tag-1', name: 'temp', address: '/api/status', memaddress: 'temperature' }
        }
    };
}

// Device whose credentials are in the security storage, as saved by the device dialog.
async function connectDevice(driver, property, security) {
    const data = makeDevice(property);
    const comm = driver.create(data, makeLogger(), { emit: () => { } }, {});
    comm.bindGetProperty(async (query) => {
        assert.deepEqual(query, { query: 'security', name: 'dev-1' });
        return security ? { name: 'dev-1', value: JSON.stringify(security) } : undefined;
    });
    comm.load(data);
    await comm.connect();
    return comm;
}

describe('IoTHTTP driver credentials', () => {
    let requests;
    let axiosMock;

    beforeEach(() => {
        requests = [];
        axiosMock = {
            request: async (config) => {
                requests.push(config);
                return { status: 200, data: { temperature: 21.5 } };
            }
        };
    });

    it('sends the bearer token of the security storage', async () => {
        const comm = await connectDevice(loadDriver(axiosMock), { authMode: 'bearer' }, { token: 'secret-token' });
        await comm.polling();

        assert.equal(requests[0].headers.Authorization, 'Bearer secret-token');
        assert.equal(comm.getValues()['tag-1'].value, 21.5);
    });

    it('sends basic credentials of the security storage', async () => {
        const comm = await connectDevice(loadDriver(axiosMock), { authMode: 'basic' }, { uid: 'fuxa', pwd: 'secret' });
        await comm.polling();

        assert.equal(requests[0].headers.Authorization, 'Basic ' + Buffer.from('fuxa:secret').toString('base64'));
    });

    it('sends the API key of the security storage in header and query', async () => {
        const property = { authMode: 'apiKey', authHeader: 'X-API-Key', authQuery: 'auth' };
        const comm = await connectDevice(loadDriver(axiosMock), property, { apiKey: 'secret-key' });
        await comm.polling();

        assert.equal(requests[0].headers['X-API-Key'], 'secret-key');
        assert.equal(requests[0].params.auth, 'secret-key');
    });

    it('ignores credentials written in the device property', async () => {
        const property = { authMode: 'bearer', authToken: 'project-token', authUser: 'u', authPass: 'p', authKey: 'k' };
        const comm = await connectDevice(loadDriver(axiosMock), property, null);
        await comm.polling();

        assert.equal(requests[0].headers.Authorization, undefined);
    });

    it('logs in with the user and password of the security storage', async () => {
        axiosMock.request = async (config) => {
            requests.push(config);
            if (config.url.endsWith('/auth')) {
                return { status: 200, data: { access_token: 'login-token' } };
            }
            return { status: 200, data: { temperature: 20 } };
        };
        const property = { authMode: 'login', loginUrl: '/auth', tokenPath: 'access_token' };
        const comm = await connectDevice(loadDriver(axiosMock), property, { uid: 'fuxa', pwd: 'secret' });
        await comm.polling();

        assert.equal(requests[0].url, 'http://127.0.0.1:9/auth');
        assert.deepEqual(JSON.parse(requests[0].data), { username: 'fuxa', password: 'secret' });
        assert.equal(requests[1].headers.Authorization, 'Bearer login-token');
    });

    it('replaces the {token} placeholder in the device headers', async () => {
        const property = { authMode: 'apiKey', headers: '{"X-Custom":"key {token}"}' };
        const comm = await connectDevice(loadDriver(axiosMock), property, { token: 'secret-token' });
        await comm.polling();

        assert.equal(requests[0].headers['X-Custom'], 'key secret-token');
    });

    it('test request uses the given security, not the property credentials', async () => {
        const driver = loadDriver(axiosMock);
        const result = await driver.testRequest({
            property: { address: 'http://127.0.0.1:9', authMode: 'bearer', authToken: 'project-token' },
            tag: { address: '/api/status', memaddress: 'temperature' },
            security: { token: 'secret-token' }
        });

        assert.equal(result.ok, true);
        assert.equal(result.value, 21.5);
        assert.equal(requests[0].headers.Authorization, 'Bearer secret-token');
    });

    it('test request logs in with the stored credentials before reading', async () => {
        axiosMock.request = async (config) => {
            requests.push(config);
            if (config.url.endsWith('/auth')) {
                return { status: 200, headers: {}, data: { access_token: 'login-token' } };
            }
            return { status: 200, headers: {}, data: { temperature: 22 } };
        };
        const driver = loadDriver(axiosMock);
        const property = {
            address: 'http://127.0.0.1:9', authMode: 'login', loginUrl: '/auth',
            tokenPath: 'access_token', headers: '{"X-Custom":"{username}"}'
        };
        const result = await driver.testRequest({
            property,
            tag: { address: '/api/status', memaddress: 'temperature' },
            security: { uid: 'fuxa', pwd: 'secret' }
        });

        assert.equal(result.ok, true);
        assert.equal(result.value, 22);
        assert.equal(requests.length, 2);
        assert.equal(requests[0].url, 'http://127.0.0.1:9/auth');
        assert.deepEqual(JSON.parse(requests[0].data), { username: 'fuxa', password: 'secret' });
        assert.equal(requests[1].headers.Authorization, 'Bearer login-token');
        assert.equal(requests[1].headers['X-Custom'], 'fuxa');
    });

    it('test request fills the placeholders with the stored security', async () => {
        const driver = loadDriver(axiosMock);
        const property = {
            address: 'http://127.0.0.1:9', authMode: 'apiKey', authHeader: 'X-Key',
            headers: '{"X-Custom":"k {token}"}',
            query: '{"user":"{username}","pass":"{password}"}'
        };
        const result = await driver.testRequest({
            property,
            tag: { address: '/api/status' },
            security: { token: 'tkn', uid: 'u1', pwd: 'p1', apiKey: 'key-1' }
        });

        assert.equal(result.ok, true);
        assert.equal(requests[0].headers['X-Key'], 'key-1');
        assert.equal(requests[0].headers['X-Custom'], 'k tkn');
        assert.equal(requests[0].params.user, 'u1');
        assert.equal(requests[0].params.pass, 'p1');
    });

    it('test request sends the read body and injects the token in the body', async () => {
        axiosMock.request = async (config) => {
            requests.push(config);
            if (config.url.endsWith('/auth')) {
                return { status: 200, headers: {}, data: { access_token: 'login-token' } };
            }
            return { status: 200, headers: {}, data: { value: 1 } };
        };
        const driver = loadDriver(axiosMock);
        const property = {
            address: 'http://127.0.0.1:9', method: 'GET', authMode: 'login', loginUrl: '/auth',
            tokenPath: 'access_token', tokenInject: 'body', readBody: '{"device":"{username}"}'
        };
        const result = await driver.testRequest({
            property,
            tag: { address: '/api/read', readMethod: 'POST' },
            security: { uid: 'fuxa', pwd: 'secret' }
        });

        assert.equal(result.ok, true);
        assert.equal(requests.length, 2);
        assert.deepEqual(requests[1].data, { device: 'fuxa', authToken: 'login-token' });
    });
});
