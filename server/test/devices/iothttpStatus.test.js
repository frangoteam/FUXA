'use strict';

const assert = require('assert').strict;
const Module = require('module');

const DRIVER = '../../runtime/devices/iothttp';
const POLLING = 20;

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

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function makeDevice(tags) {
    return {
        id: 'dev-1',
        name: 'http-device',
        polling: POLLING,
        property: { address: 'http://127.0.0.1:9', method: 'GET', timeout: 500 },
        tags: tags || {
            'tag-1': { id: 'tag-1', name: 'temp', address: '/api/status', memaddress: 'temperature' }
        }
    };
}

function createDevice(axiosMock, tags) {
    const statuses = [];
    const data = makeDevice(tags);
    const comm = loadDriver(axiosMock).create(data, makeLogger(), { emit: (event, value) => {
        if (event === 'device-status:changed') statuses.push(value.status);
    } }, {});
    comm.load(data);
    return { comm, statuses };
}

// Polls until three polling periods have passed without a successful read.
async function pollPastTimeout(comm) {
    for (let i = 0; i < 5; i++) {
        await comm.polling();
        await wait(POLLING);
    }
}

describe('IoTHTTP driver connection status', () => {
    let online;
    let axiosMock;

    beforeEach(() => {
        online = false;
        axiosMock = {
            request: async () => {
                if (!online) {
                    throw new Error('connect ECONNREFUSED 127.0.0.1:9');
                }
                return { status: 200, data: { temperature: 21.5 } };
            }
        };
    });

    it('goes in error when the endpoint never answered', async () => {
        const { comm, statuses } = createDevice(axiosMock);
        await comm.connect();
        await pollPastTimeout(comm);

        assert.deepEqual(statuses, ['connect-ok', 'connect-error']);
        assert.equal(comm.isConnected(), false);
    });

    it('keeps the error on reconnect until a read succeeds', async () => {
        const { comm, statuses } = createDevice(axiosMock);
        await comm.connect();
        await pollPastTimeout(comm);
        // device manager reconnect
        await comm.connect();
        await pollPastTimeout(comm);
        assert.deepEqual(statuses, ['connect-ok', 'connect-error']);

        online = true;
        await comm.connect();
        await comm.polling();
        assert.deepEqual(statuses, ['connect-ok', 'connect-error', 'connect-ok']);
        assert.equal(comm.isConnected(), true);
        assert.equal(comm.getValues()['tag-1'].value, 21.5);
    });

    it('goes in error when a working endpoint stops answering', async () => {
        online = true;
        const { comm, statuses } = createDevice(axiosMock);
        await comm.connect();
        await comm.polling();
        online = false;
        await pollPastTimeout(comm);

        assert.deepEqual(statuses, ['connect-ok', 'connect-error']);
        assert.equal(comm.isConnected(), false);
    });

    it('stays connected without tags', async () => {
        const { comm, statuses } = createDevice(axiosMock, {});
        await comm.connect();
        await pollPastTimeout(comm);

        assert.deepEqual(statuses, ['connect-ok']);
        assert.equal(comm.isConnected(), true);
    });
});
