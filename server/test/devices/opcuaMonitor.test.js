'use strict';

const assert = require('assert').strict;
const EventEmitter = require('events');
const Module = require('module');
const sinon = require('sinon');

// node-opcua 2.149 resolves monitor() for an unknown NodeId with a bad statusCode
// (it does not reject), so both failure shapes are covered here.
const badStatus = { isGood: () => false, toString: () => 'BadNodeIdUnknown (0x80340000)' };

describe('OPC UA monitoring with failed tags and disconnects', () => {
    let sandbox, clock, events, logger, sessions, subscriptions, behaviour, device;

    function makeItem() {
        const item = new EventEmitter();
        item.terminate = sinon.stub().resolves();
        return item;
    }

    async function settle() {
        for (let i = 0; i < 20; i++) {
            await new Promise(resolve => setImmediate(resolve));
        }
    }

    function monitorCalls(nodeId, subscription = subscriptions[subscriptions.length - 1]) {
        return subscription.monitor.getCalls().filter(c => c.args[0].nodeId === nodeId).length;
    }

    function errors() {
        return logger.error.getCalls().map(c => String(c.args[0]));
    }

    beforeEach(() => {
        sandbox = sinon.createSandbox();
        clock = sandbox.useFakeTimers({ now: 1000000, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        sessions = [];
        subscriptions = [];
        behaviour = {};
        const client = new EventEmitter();
        client.connect = sandbox.stub().callsArgWith(1, null);
        client.disconnect = sandbox.stub().callsArgWith(0, null);
        client.createSession = sandbox.stub().callsFake((identity, callback) => {
            const session = new EventEmitter();
            session.closed = false;
            session.hasBeenClosed = () => session.closed;
            session.close = sandbox.stub().callsFake(cb => { session.closed = true; cb(); });
            session.createSubscription2 = sandbox.stub().callsFake((parameters, cb) => {
                const subscription = {
                    items: {},
                    monitor: sandbox.stub().callsFake(itemToMonitor => {
                        const nodeId = itemToMonitor.nodeId;
                        const how = behaviour[nodeId] || 'good';
                        if (how === 'reject') {
                            return Promise.reject(new Error('BadNodeIdInvalid'));
                        }
                        if (how === 'session-reject') {
                            return Promise.reject(new Error(' serviceResult = BadSessionNotActivated (0x80270000)'));
                        }
                        if (how === 'hang') {
                            return new Promise(() => {});
                        }
                        const item = makeItem();
                        if (how === 'bad') {
                            item.statusCode = badStatus;
                        } else if (how === 'session-bad') {
                            item.statusCode = { isGood: () => false, toString: () => 'BadSessionIdInvalid (0x80250000)' };
                        } else {
                            subscription.items[nodeId] = item;
                        }
                        return Promise.resolve(item);
                    })
                };
                subscriptions.push(subscription);
                cb(null, subscription);
            });
            sessions.push(session);
            callback(null, session);
        });
        const originalLoad = Module._load;
        sandbox.stub(Module, '_load').callsFake(function (request, parent) {
            if (request === 'node-opcua' && parent.filename === require.resolve('../../runtime/devices/opcua')) {
                return {
                    OPCUAClient: { create: () => client }, AttributeIds: { Value: 13 },
                    DataType: { Double: 11 }, VariantArrayType: { Scalar: 0 }, TimestampsToReturn: { Both: 2 }
                };
            }
            return originalLoad.apply(this, arguments);
        });
        delete require.cache[require.resolve('../../runtime/devices/opcua')];
        events = new EventEmitter();
        logger = { info() {}, warn() {}, error: sandbox.spy() };
        device = require('../../runtime/devices/opcua').create({
            id: 'dev', name: 'opc', property: { address: 'opc.tcp://test:4840' }, polling: 1000,
            tags: {
                good: { name: 'Good', type: 'Double', address: 'ns=1;s=Good' },
                bad: { name: 'Bad', type: 'Double', address: 'ns=1;s=Bad' }
            }
        }, logger, events, null, {});
    });

    afterEach(() => {
        sandbox.restore();
        delete require.cache[require.resolve('../../runtime/devices/opcua')];
    });

    async function connectAndMonitor() {
        await device.connect();
        await device.polling();
        await settle();
    }

    async function publishedGood(value) {
        const item = subscriptions[subscriptions.length - 1].items['ns=1;s=Good'];
        item.emit('changed', { value: { value, dataType: 11, arrayType: 0 }, serverTimestamp: new Date() });
        const emitted = sinon.spy();
        events.on('device-value:changed', emitted);
        await device.polling();
        await settle();
        events.removeListener('device-value:changed', emitted);
        return emitted.callCount ? emitted.lastCall.args[0].values.good.value : undefined;
    }

    for (const how of ['bad', 'reject']) {
        it(`keeps publishing the monitored tags when another NodeId fails (${how})`, async () => {
            behaviour['ns=1;s=Bad'] = how;
            await connectAndMonitor();
            assert.equal(await publishedGood(42), 42);
            const logged = errors().filter(m => m.includes('not monitored'));
            assert.equal(logged.length, 1);
            assert.match(logged[0], /1 of 2 tags/);
            assert.match(logged[0], /ns=1;s=Bad/);
        });

        it(`retries only the failed tags (${how})`, async () => {
            behaviour['ns=1;s=Bad'] = how;
            await connectAndMonitor();
            assert.equal(monitorCalls('ns=1;s=Good'), 1);
            assert.equal(monitorCalls('ns=1;s=Bad'), 1);
            // polls before the retry interval do not monitor anything again
            await device.polling();
            await settle();
            assert.equal(monitorCalls('ns=1;s=Bad'), 1);
            clock.tick(31000);
            behaviour['ns=1;s=Bad'] = 'good';
            await device.polling();
            await settle();
            assert.equal(monitorCalls('ns=1;s=Good'), 1);
            assert.equal(monitorCalls('ns=1;s=Bad'), 2);
            // once every tag is monitored, nothing is retried
            clock.tick(31000);
            await device.polling();
            await settle();
            assert.equal(monitorCalls('ns=1;s=Bad'), 2);
            assert.equal(await publishedGood(7), 7);
        });
    }

    it('settles when monitor() never answers and the session is closed meanwhile', async () => {
        const unhandled = sinon.spy();
        process.on('unhandledRejection', unhandled);
        try {
            behaviour['ns=1;s=Bad'] = 'hang';
            await device.connect();
            await device.polling();
            await settle();
            await device.disconnect();
            clock.tick(10000);
            await settle();
            assert.equal(unhandled.callCount, 0);
            assert.equal(errors().filter(m => m.includes('not monitored')).length, 1);
            // a new session monitors every tag again, on its own subscription
            behaviour['ns=1;s=Bad'] = 'good';
            await connectAndMonitor();
            assert.equal(subscriptions.length, 2);
            assert.equal(monitorCalls('ns=1;s=Good'), 1);
            assert.equal(monitorCalls('ns=1;s=Bad'), 1);
            assert.equal(await publishedGood(5), 5);
        } finally {
            process.removeListener('unhandledRejection', unhandled);
        }
    });

    it('settles when monitor() rejects after disconnect() cleared the session', async () => {
        const unhandled = sinon.spy();
        process.on('unhandledRejection', unhandled);
        try {
            let rejectLate;
            await device.connect();
            subscriptions[0].monitor.callsFake(() => new Promise((resolve, reject) => { rejectLate = reject; }));
            await device.polling();
            await settle();
            await device.disconnect();
            rejectLate(new Error('expecting a valid session here'));
            await settle();
            assert.equal(unhandled.callCount, 0);
            await connectAndMonitor();
            assert.equal(monitorCalls('ns=1;s=Good'), 1);
            assert.equal(monitorCalls('ns=1;s=Bad'), 1);
        } finally {
            process.removeListener('unhandledRejection', unhandled);
        }
    });

    it('drops an item that arrives after its session went away', async () => {
        let resolveLate;
        await device.connect();
        subscriptions[0].monitor.callsFake(() => new Promise(resolve => { resolveLate = resolve; }));
        await device.polling();
        await settle();
        await device.disconnect();
        const late = makeItem();
        resolveLate(late);
        await settle();
        assert.equal(late.terminate.callCount, 1);
        assert.equal(late.listenerCount('changed'), 0);
    });

    for (const how of ['session-bad', 'session-reject']) {
        it(`drops a session that monitor() reports unusable, instead of retrying on it (${how})`, async () => {
            behaviour['ns=1;s=Good'] = how;
            await connectAndMonitor();
            // the remaining tag is not tried on the broken session
            assert.equal(monitorCalls('ns=1;s=Bad'), 0);
            assert.equal(sessions[0].close.callCount, 1);
            assert.ok(errors().some(m => /2 of 2 tags not monitored, first failed 'ns=1;s=Good': .*BadSession/.test(m)));
            // the device reconnects and monitors on a new session
            behaviour['ns=1;s=Good'] = 'good';
            await connectAndMonitor();
            assert.equal(sessions.length, 2);
            assert.equal(monitorCalls('ns=1;s=Good'), 1);
            assert.equal(monitorCalls('ns=1;s=Bad'), 1);
            assert.equal(await publishedGood(3), 3);
        });
    }

    it('stops an attempt at the first monitor() that does not answer', async () => {
        behaviour['ns=1;s=Good'] = 'hang';
        await device.connect();
        await device.polling();
        await settle();
        clock.tick(10000);
        await settle();
        assert.equal(monitorCalls('ns=1;s=Bad'), 0);
        assert.ok(errors().some(m => /2 of 2 tags not monitored, first failed 'ns=1;s=Good': no answer in 10000 ms/.test(m)));
        // the session is fine: the device is monitored and the next retry tries both tags again
        behaviour['ns=1;s=Good'] = 'good';
        clock.tick(31000);
        await device.polling();
        await settle();
        assert.equal(monitorCalls('ns=1;s=Good'), 2);
        assert.equal(monitorCalls('ns=1;s=Bad'), 1);
        assert.equal(sessions.length, 1);
    });

    it('logs a missing session once per minute, with a clear message', async () => {
        await device.polling();
        await settle();
        await device.polling();
        await settle();
        const logged = errors().filter(m => m.includes('_startMonitor'));
        assert.equal(logged.length, 1);
        assert.match(logged[0], /no session\/subscription/);
    });
});
