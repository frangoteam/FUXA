'use strict';

const assert = require('assert').strict;
const EventEmitter = require('events');
const fs = require('fs');
const Module = require('module');
const path = require('path');

const flush = () => new Promise(resolve => setImmediate(resolve));

describe('Device reconnect backoff', function () {
    let clock;
    let current;
    const realNow = Date.now;

    beforeEach(function () {
        clock = 1000000;
        Date.now = () => clock;
        current = null;
    });

    afterEach(async function () {
        Date.now = realNow;
        if (current) {
            await current.device.stop();
            current = null;
        }
    });

    // Loads the device manager with the S7 driver replaced by a controllable fake,
    // so a connect attempt can fail or succeed on demand without any socket.
    function build(options = {}) {
        const state = {
            connects: 0, disconnects: 0, connected: false, lastRead: 0, fail: true,
            pendingConnect: !!options.pendingConnect, pending: null
        };
        if (options.staleReads) {
            state.lastRead = clock - 60000;   // reads never advance
        }
        const errors = [];
        const warns = [];
        const comm = {
            load() {},
            init() {},
            connect() {
                state.connects++;
                if (state.pendingConnect) {
                    return new Promise((resolve, reject) => {
                        state.pending = { resolve, reject };
                    });
                }
                if (state.fail) {
                    return Promise.reject(new Error('no route to host'));
                }
                state.connected = true;
                if (!options.staleReads) {
                    state.lastRead = Date.now();
                }
                return Promise.resolve(true);
            },
            disconnect() {
                state.disconnects++;
                state.connected = false;
                return Promise.resolve(true);
            },
            isConnected() { return state.connected; },
            polling() {},
            getValue() { return null; },
            getValues() { return {}; },
            getStatus() { return 'connect-ok'; },
            setValue() { return true; },
            lastReadTimestamp() { return state.lastRead; }
        };
        const filename = require.resolve('../../runtime/devices/device');
        const isolated = new Module(filename, module);
        isolated.filename = filename;
        isolated.paths = Module._nodeModulePaths(path.dirname(filename));
        isolated.require = request => request === './s7'
            ? { create: () => comm }
            : Module.prototype.require.call(isolated, request);
        isolated._compile(fs.readFileSync(filename, 'utf8'), filename);
        const Device = isolated.exports;

        const data = {
            id: 'dev-backoff-1', name: 'Backoff', type: Device.DeviceType.S7,
            polling: options.polling !== undefined ? options.polling : 100,
            enabled: true, property: { address: '127.0.0.1' }, tags: {}
        };
        const device = Device.create(data, {
            logger: {
                info() {},
                warn: msg => warns.push(String(msg)),
                error: msg => errors.push(String(msg))
            },
            events: new EventEmitter(),
            plugins: { manager: {} },
            project: { getDeviceProperty() {} },
            settings: { daqEnabled: false, deviceStaleReadWatchdog: !!options.watchdog }
        });
        device.load(data);
        current = { device, state, errors, warns };
        return current;
    }

    // Runs one checkStatus tick (what the 5s timer does) and lets the promise settle.
    const tick = async f => {
        f.device.checkStatus();
        await flush();
        await flush();
    };

    const advance = async (f, ms) => {
        clock += ms;
        await tick(f);
    };

    it('waits longer between each failed connection attempt', async function () {
        const f = build();
        f.device.start();
        await flush();
        assert.equal(f.state.connects, 1, 'first attempt happens immediately');

        await advance(f, 1000);
        assert.equal(f.state.connects, 1, 'no retry before the 5s backoff');

        await advance(f, 4000);
        assert.equal(f.state.connects, 2, 'retry after 5s');

        await advance(f, 5000);
        assert.equal(f.state.connects, 2, 'the second backoff is 10s, not 5s');

        await advance(f, 5000);
        assert.equal(f.state.connects, 3, 'retry after 10s');
    });

    it('caps the backoff at 30s and never quarantines a device that fails to connect', async function () {
        const f = build();
        f.device.start();
        await flush();
        // 5s, 10s, 20s, 30s, 30s, 30s
        for (const wait of [5000, 10000, 20000, 30000, 30000, 30000]) {
            await advance(f, wait - 5000);
            const before = f.state.connects;
            await advance(f, 5000);
            assert.equal(f.state.connects, before + 1, `retry after ${wait / 1000}s`);
        }
        assert.ok(!f.warns.some(w => w.includes('circuit open')), 'connect failures do not open the circuit');
    });

    it('resets the backoff after a successful connection', async function () {
        const f = build();
        f.device.start();
        await flush();
        await advance(f, 5000);
        assert.equal(f.state.connects, 2, 'second attempt after 5s');

        f.state.fail = false;
        await advance(f, 10000);
        assert.equal(f.state.connects, 3, 'device connects after the 10s backoff');
        assert.equal(f.device.getStatus(), 'connect-ok');

        f.state.fail = true;
        f.state.connected = false;   // the driver reports the link as lost
        await tick(f);               // status goes back to INIT
        await tick(f);
        assert.equal(f.state.connects, 4, 'a failure after a good connection retries immediately');

        await advance(f, 1000);
        assert.equal(f.state.connects, 4, 'and the backoff starts again from 5s');

        await advance(f, 4000);
        assert.equal(f.state.connects, 5, 'retry after 5s');
    });

    it('clears the backoff when the device is stopped', async function () {
        const f = build();
        f.device.start();
        await flush();
        await advance(f, 5000);
        assert.equal(f.state.connects, 2, 'two attempts so far');

        await f.device.stop();
        f.device.start();
        await flush();
        assert.equal(f.state.connects, 3, 'stop() clears the pending backoff');
    });

    it('does not run the stale-read watchdog unless enabled', async function () {
        const f = build({ staleReads: true });
        f.state.fail = false;
        f.device.start();
        await flush();
        for (let i = 0; i < 10; i++) {
            await advance(f, 5000);
        }
        assert.equal(f.state.disconnects, 0, 'a connected device is never disconnected');
        assert.equal(f.state.connects, 1);
    });

    it('forces a reconnect when a connected device stops answering', async function () {
        const f = build({ watchdog: true });
        f.state.fail = false;
        f.device.start();
        await flush();
        assert.equal(f.device.getStatus(), 'connect-ok');

        // The driver keeps the connection flag but every read times out.
        f.state.lastRead = clock - 5000;
        for (let i = 0; i < 3; i++) {
            await tick(f);
        }

        assert.ok(f.warns.some(w => w.includes('reads are stale')), 'stale reads are reported');
        assert.equal(f.state.disconnects, 1, 'the device is disconnected before reconnecting');
    });

    it('keeps backing off when the link connects but reads never advance', async function () {
        // The PLC accepts the TCP/ISO connection but never answers a read: a bare
        // successful connect must not reset the backoff, otherwise the device would
        // reconnect forever and the circuit would never open.
        const f = build({ watchdog: true, staleReads: true });
        f.state.fail = false;
        f.device.start();
        await flush();
        assert.equal(f.state.connects, 1, 'first connection succeeds');

        for (let cycle = 1; cycle <= 3; cycle++) {
            for (let i = 0; i < 3; i++) {
                await tick(f);            // three stale checks force a reconnect
            }
            await advance(f, cycle === 1 ? 5000 : cycle === 2 ? 10000 : 20000);
        }

        assert.equal(f.state.connects, 3, 'connect keeps succeeding without extra attempts');
        assert.ok(f.warns.some(w => w.includes('circuit open')),
            'the circuit opens even though every connect() succeeded');
    });

    it('does not start a second connection while the first one is still pending', async function () {
        const f = build({ pendingConnect: true });
        f.device.start();
        await flush();
        assert.equal(f.state.connects, 1, 'the first attempt is in flight');

        await f.device.stop();
        f.device.start();
        await flush();
        assert.equal(f.state.connects, 1, 'stop()/start() does not overlap the pending attempt');

        f.state.pending.resolve(true);    // the old attempt finally settles
        await flush();
        await flush();
        assert.equal(f.state.connects, 1, 'the stale attempt does not connect again');
        assert.equal(f.state.connected, false, 'and it does not leave the device connected');

        await advance(f, 5000);
        assert.equal(f.state.connects, 2, 'a new attempt is allowed once the stale one settled');
    });

    it('does not force a reconnect when the device is polled on demand', async function () {
        // WebCam and similar devices are read on request (polling disabled); they
        // rewrite lastRead themselves, so the stale-read guard must stay out.
        const f = build({ watchdog: true, staleReads: true, polling: -1 });
        f.state.fail = false;
        f.device.start();
        await flush();
        assert.equal(f.device.getStatus(), 'connect-ok');

        for (let i = 0; i < 5; i++) {
            await tick(f);
        }

        assert.equal(f.state.disconnects, 0, 'the watchdog ignores devices polled on demand');
    });
});
