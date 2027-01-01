'use strict';

const assert = require('assert').strict;
const Module = require('module');
const EventEmitter = require('events');
const sinon = require('sinon');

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

// Response body of an SSE request: destroy() closes it, as a real socket does.
class FakeStream extends EventEmitter {
    constructor() {
        super();
        this.destroyed = false;
    }
    destroy() {
        this.destroyed = true;
        this.emit('close');
    }
}

function makeDevice(stream, property) {
    return {
        id: 'dev-1',
        name: 'http-device',
        polling: 1000,
        property: Object.assign({ address: 'http://127.0.0.1:9', timeout: 500, stream }, property),
        tags: {
            'tag-1': { id: 'tag-1', name: 'temp', address: '/esp32', memaddress: 'temperature' }
        }
    };
}

describe('IoTHTTP driver SSE streams', () => {
    let clock;
    let requests;
    let streams;
    let pending;       // resolvers of requests still opening
    let axiosMock;
    let statuses;

    beforeEach(() => {
        statuses = [];
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        requests = [];
        streams = [];
        pending = [];
        axiosMock = {
            request: (config) => {
                requests.push(config);
                return new Promise((resolve) => pending.push(() => {
                    const stream = new FakeStream();
                    streams.push(stream);
                    resolve({ status: 200, data: stream });
                }));
            }
        };
    });

    afterEach(() => {
        clock.restore();
    });

    async function openPending() {
        while (pending.length) {
            pending.shift()();
        }
        await clock.tickAsync(0);
    }

    async function createConnected(stream = true, property, security) {
        const data = makeDevice(stream, property);
        const comm = loadDriver(axiosMock).create(data, makeLogger(), { emit: (event, value) => {
            if (event === 'device-status:changed') statuses.push(value.status);
        } }, {});
        if (security) {
            comm.bindGetProperty(async () => ({ value: JSON.stringify(security) }));
        }
        comm.load(data);
        await comm.connect();
        return { comm, data };
    }

    it('opens the streams only from the polling, after connect', async () => {
        await createConnected();
        assert.equal(requests.length, 0);
    });

    it('opens one stream while the first request is still opening', async () => {
        const { comm } = await createConnected();
        for (let i = 0; i < 5; i++) {
            await comm.polling();
        }
        await openPending();
        await comm.polling();

        assert.equal(requests.length, 1);
        assert.equal(requests[0].headers.Accept, 'text/event-stream');
    });

    it('reconnects once after the delay when the stream ends with an error', async () => {
        const { comm } = await createConnected();
        await comm.polling();
        await openPending();

        streams[0].emit('error', new Error('socket hang up'));
        streams[0].emit('end');
        streams[0].emit('close');
        // the polling does not reopen it before the reconnect delay
        await comm.polling();
        await clock.tickAsync(2000);
        await comm.polling();
        assert.equal(requests.length, 1);

        await clock.tickAsync(1000);
        await openPending();
        assert.equal(requests.length, 2);
        await comm.polling();
        assert.equal(requests.length, 2);
    });

    it('closes the stream on disconnect and does not reconnect it', async () => {
        const { comm } = await createConnected();
        await comm.polling();
        await openPending();

        await comm.disconnect();
        await clock.tickAsync(5000);

        assert.equal(streams[0].destroyed, true);
        assert.equal(requests.length, 1);
    });

    it('drops a stream that was still opening on disconnect', async () => {
        const { comm } = await createConnected();
        await comm.polling();
        await comm.disconnect();
        await openPending();
        await clock.tickAsync(5000);

        assert.equal(streams[0].destroyed, true);
        assert.equal(requests.length, 1);
    });

    it('reopens a stream whose reconnect was cancelled by a disconnect', async () => {
        const { comm } = await createConnected();
        await comm.polling();
        await openPending();
        streams[0].emit('end');

        await comm.disconnect();
        await comm.connect();
        await comm.polling();
        await openPending();

        assert.equal(requests.length, 2);
        assert.equal(streams[1].destroyed, false);
    });

    it('replaces the streams on reload and closes them when the stream mode is off', async () => {
        const { comm, data } = await createConnected();
        await comm.polling();
        await openPending();

        comm.load(data);
        assert.equal(streams[0].destroyed, true);
        await comm.polling();
        await openPending();
        assert.equal(requests.length, 2);

        comm.load(makeDevice(false));
        assert.equal(streams[1].destroyed, true);
        await clock.tickAsync(5000);
        assert.equal(requests.length, 2);
    });

    it('keeps the read timestamp alive while the streams are open without events', async () => {
        const { comm } = await createConnected();
        await comm.polling();
        await openPending();
        await clock.tickAsync(60000);
        await comm.polling();
        assert.equal(comm.lastReadTimestamp(), Date.now());

        // stream closed: the timestamp is no longer refreshed
        const last = comm.lastReadTimestamp();
        streams[0].emit('end');
        await clock.tickAsync(1000);
        await comm.polling();
        assert.equal(comm.lastReadTimestamp(), last);
    });

    it('emits connect-error once while the endpoint is down', async () => {
        axiosMock.request = async (config) => {
            requests.push(config);
            throw new Error('connect ECONNREFUSED 127.0.0.1:9');
        };
        const { comm } = await createConnected();
        for (let i = 0; i < 4; i++) {
            await comm.polling();
            await clock.tickAsync(3000);
        }

        assert.ok(requests.length >= 4);
        assert.deepEqual(statuses, ['connect-ok', 'connect-error']);
    });

    it('logs in again when the stream is refused with 401 in login mode', async () => {
        let logins = 0;
        let streamCalls = 0;
        axiosMock.request = async (config) => {
            requests.push(config);
            if (config.url.endsWith('/auth')) {
                logins++;
                return { status: 200, data: { access_token: 'token-' + logins } };
            }
            streamCalls++;
            if (streamCalls === 1) {
                const err = new Error('Request failed with status code 401');
                err.response = { status: 401 };
                throw err;
            }
            const stream = new FakeStream();
            streams.push(stream);
            return { status: 200, data: stream };
        };
        const property = { authMode: 'login', loginUrl: '/auth', tokenPath: 'access_token' };
        const { comm } = await createConnected(true, property, { uid: 'fuxa', pwd: 'secret' });
        await comm.polling();
        await clock.tickAsync(3000);

        assert.equal(logins, 2);
        const lastStream = requests[requests.length - 1];
        assert.equal(lastStream.headers.Authorization, 'Bearer token-2');
        assert.equal(streams.length, 1);
    });

    it('emits connect-ok when the stream opens again after an error', async () => {
        let calls = 0;
        axiosMock.request = async (config) => {
            requests.push(config);
            calls++;
            if (calls === 1) {
                throw new Error('connect ECONNREFUSED 127.0.0.1:9');
            }
            const stream = new FakeStream();
            streams.push(stream);
            return { status: 200, data: stream };
        };
        const { comm } = await createConnected();
        await comm.polling();
        await clock.tickAsync(0);
        assert.deepEqual(statuses, ['connect-ok', 'connect-error']);

        await clock.tickAsync(3000);
        await clock.tickAsync(0);
        // the open stream is a live connection: no need to wait for a data event
        assert.deepEqual(statuses, ['connect-ok', 'connect-error', 'connect-ok']);
        assert.equal(comm.getStatus(), 'connect-ok');
    });

    it('parses events with CRLF line endings split across chunks', async () => {
        const { comm } = await createConnected();
        await comm.polling();
        await openPending();

        streams[0].emit('data', Buffer.from('event: put\r\ndata: {"path":"/","data":{"temperature":21.5}}\r'));
        streams[0].emit('data', Buffer.from('\n\r\n'));
        await clock.tickAsync(0);
        assert.equal(comm.getValues()['tag-1'].value, 21.5);

        streams[0].emit('data', Buffer.from('event: patch\rdata: {"path":"/temperature","data":22}\r\r'));
        await clock.tickAsync(0);
        assert.equal(comm.getValues()['tag-1'].value, 22);
    });

    async function sendEvent(path, data) {
        streams[0].emit('data', Buffer.from(`event: put\ndata: ${JSON.stringify({ path, data })}\n\n`));
        await clock.tickAsync(0);
    }

    for (const path of ['/__proto__/fuxaProbe', '/esp32/__proto__/fuxaProbe', '/constructor/prototype/fuxaProbe']) {
        it(`does not write on the shared object prototype with the path ${path}`, async () => {
            const { comm } = await createConnected();
            await comm.polling();
            await openPending();
            try {
                await sendEvent('/', { temperature: 21.5 });
                await sendEvent(path, 'injected');
                assert.equal({}.fuxaProbe, undefined);

                await sendEvent('/temperature', 22);
                assert.equal(comm.getValues()['tag-1'].value, 22);
            } finally {
                delete Object.prototype.fuxaProbe;
            }
        });
    }

    it('does not let the endpoint define the scale of the tags', async () => {
        const { comm } = await createConnected();
        await comm.polling();
        await openPending();
        try {
            await sendEvent('/__proto__/scale', { mode: 'expression', readExpression: '999' });
            await sendEvent('/temperature', 22);
            assert.equal(comm.getValues()['tag-1'].value, 22);
        } finally {
            delete Object.prototype.scale;
        }
    });

    it('applies an event below a node that was deleted or was not an object', async () => {
        const data = makeDevice(true);
        data.tags['tag-1'].memaddress = 'room.temperature';
        const comm = loadDriver(axiosMock).create(data, makeLogger(), { emit: () => { } }, {});
        comm.load(data);
        await comm.connect();
        await comm.polling();
        await openPending();

        await sendEvent('/room', null);
        await sendEvent('/room/temperature', 21);
        assert.equal(comm.getValues()['tag-1'].value, 21);

        await sendEvent('/', 'offline');
        await sendEvent('/room/temperature', 22);
        assert.equal(comm.getValues()['tag-1'].value, 22);
    });
});
