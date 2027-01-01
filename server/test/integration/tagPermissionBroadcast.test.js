'use strict';

/**
 * Realtime values with tag read permission: the read filter is computed at the subscription,
 * the broadcast sends to each client only the readable tags (real socket.io clients).
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const EventEmitter = require('node:events');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const Events = require('../../runtime/events');
const utils = require('../../runtime/utils');
const tagPermission = require('../../runtime/devices/tag-permission');

const SECRET = 'tag-permission-broadcast-fixture';
const VIEWER = 1;
const OPERATOR = 2;

function waitForEvent(client, event, predicate = () => true, timeout = 3000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            client.off(event, handler);
            reject(new Error(`Timed out waiting for ${event}`));
        }, timeout);
        function handler(message) {
            if (!predicate(message)) return;
            clearTimeout(timer);
            client.off(event, handler);
            resolve(message);
        }
        client.on(event, handler);
    });
}

function loadBrowserClient() {
    const context = {
        WebSocket: require('ws'), setTimeout, clearTimeout, setInterval, clearInterval
    };
    const source = path.join(path.dirname(require.resolve('socket.io')), '../client-dist/socket.io.js');
    vm.runInNewContext(fs.readFileSync(source, 'utf8'), context, { filename: source });
    return context.io;
}

/** Calls of the mocked modules, to verify what reaches devices, storage and users */
const calls = { setDeviceValue: [], enableDevice: [], getNodeValues: [], getUserCache: 0 };

// role mode: users with roles, the role 'r-op' can read 'secret'
const USER_ROLES = { user1: ['r-view'], user2: ['r-op'] };

function registerRuntime(io, log, settings) {
    const init = () => Promise.resolve();
    const dependencies = {
        bluebird: require('bluebird'), './events': Events, './utils': utils,
        path, jsonwebtoken: jwt, './localization': { init },
        './storage/daqstorage': {
            init,
            getNodeValues: (sid) => {
                calls.getNodeValues.push(sid);
                return Promise.resolve([{ sid }]);
            }
        },
        './devices/tag-permission': tagPermission
    };
    dependencies['./devices'] = {
        init,
        getDevicesValues: () => ({}),
        setDeviceValue: (source, id, value) => calls.setDeviceValue.push([id, value]),
        enableDevice: (name, enable) => calls.enableDevice.push([name, enable])
    };
    dependencies['./project'] = {
        init,
        getDevice: (name) => makeDevices().find(device => device.name === name)
    };
    dependencies['./users'] = {
        init,
        onUserChange() { },
        getUserCache: (userId) => {
            calls.getUserCache++;
            // the test users are 'user<groups>', as in the tokens
            if (!/^user\d+$/.test(userId)) {
                return undefined;
            }
            const groups = Number(userId.slice(4));
            return USER_ROLES[userId] ? { groups, info: { roles: USER_ROLES[userId] } } : { groups, info: {} };
        }
    };
    for (const name of ['apikeys', 'plugins',
        'scheduler/scheduler-storage', 'scheduler/scheduler-service',
        'recipes/recipe-storage', 'recipes/recipe-service']) {
        dependencies[`./${name}`] = { init };
    }
    for (const name of ['alarms', 'notificator', 'scripts', 'jobs']) {
        dependencies[`./${name}`] = { create: () => ({}) };
    }
    const filename = path.join(__dirname, '../../runtime/index.js');
    const context = {
        module: { exports: {} }, console, setInterval() {},
        require(name) {
            assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
            return dependencies[name];
        }
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    context.module.exports.init(io, {
        authJwt: {
            secretCode: SECRET,
            getGuestToken: () => jwt.sign({ id: 'guest', groups: 0 }, SECRET, { expiresIn: '1m' })
        }
    }, settings, log, new EventEmitter());
    return context.module.exports;
}

// device 'plc' (name 'Plc'): tag 'secret' readable only by Operator (role 'r-op'), write only by Operator;
// device 'free' without permission
function makeDevices(withPermission = true) {
    return [
        {
            id: 'plc', name: 'Plc', tags: {
                open: { id: 'open' },
                secret: withPermission
                    ? { id: 'secret', permission: (OPERATOR << 8) | OPERATOR, permissionRoles: { show: ['r-op'], enabled: ['r-op'] } }
                    : { id: 'secret' }
            }
        },
        { id: 'free', name: 'Free', tags: { other: { id: 'other' } } }
    ];
}

describe('tag permission realtime broadcast', () => {
    let httpServer;
    let io;
    let runtime;
    let connect;
    let clients;
    let errors;
    let settings;

    before(async () => {
        clients = [];
        errors = [];
        settings = { secureEnabled: true, broadcastAll: false };
        const logger = {
            info() { },
            warn() { },
            error(message) { errors.push(String(message)); }
        };
        httpServer = http.createServer();
        io = new Server(httpServer, { serveClient: false, transports: ['websocket'] });
        runtime = registerRuntime(io, logger, settings);
        io.on('connection', socket => socket.on('fixture:barrier', acknowledge => acknowledge()));
        await new Promise((resolve, reject) => {
            httpServer.once('error', reject);
            httpServer.listen(0, '127.0.0.1', resolve);
        });
        connect = loadBrowserClient();
    });

    after(async () => {
        clients.forEach(client => client.close());
        io.close();
        await new Promise(resolve => httpServer.close(resolve));
        tagPermission.rebuild({});
    });

    beforeEach(() => {
        errors.length = 0;
        settings.userRole = false;
        settings.broadcastAll = false;
        calls.setDeviceValue.length = 0;
        calls.enableDevice.length = 0;
        calls.getNodeValues.length = 0;
        calls.getUserCache = 0;
        tagPermission.init({ settings });
        tagPermission.rebuild(makeDevices());
    });

    afterEach(() => {
        clients.forEach(client => client.close());
        clients = [];
    });

    function session(groups) {
        const token = jwt.sign({ id: `user${groups}`, groups }, SECRET, { expiresIn: '1m' });
        const client = connect(`http://127.0.0.1:${httpServer.address().port}`, {
            transports: ['websocket'], reconnection: false, forceNew: true,
            autoConnect: false, timeout: 3000, query: { token }
        });
        clients.push(client);
        return new Promise((resolve, reject) => {
            client.once('connect', () => resolve(client));
            client.once('connect_error', reject);
            client.connect();
        });
    }

    function barrier(client) {
        return new Promise(resolve => client.emit('fixture:barrier', resolve));
    }

    async function subscribe(client, tagsId) {
        const unauthorized = [];
        const handler = (message) => {
            if (message?.cmd === 'unauthorized') {
                unauthorized.push(...message.unauthorized.read);
            }
        };
        client.on(Events.IoEventTypes.DEVICE_VALUES, handler);
        client.emit(Events.IoEventTypes.DEVICE_TAGS_SUBSCRIBE, { tagsId });
        await barrier(client);
        client.off(Events.IoEventTypes.DEVICE_VALUES, handler);
        return unauthorized;
    }

    function nextValues(client, deviceKey) {
        return waitForEvent(client, Events.IoEventTypes.DEVICE_VALUES, message => message?.id === deviceKey && Array.isArray(message.values))
            .then(message => Array.from(message.values, value => value.id).sort());
    }

    function emitValues(deviceKey, ids) {
        const values = {};
        ids.forEach(id => { values[id] = { id, value: 1, timestamp: Date.now(), quality: 'good' }; });
        runtime.events.emit('device-value:changed', { id: deviceKey, values });
    }

    for (const broadcastAll of [false, true]) {
        describe(`broadcastAll: ${broadcastAll}`, () => {
            beforeEach(() => {
                settings.broadcastAll = broadcastAll;
            });

            it('sends to each client only the readable tags', async () => {
                const viewer = await session(VIEWER);
                const operator = await session(OPERATOR);
                assert.deepEqual(await subscribe(viewer, ['open', 'secret']), ['secret']);
                assert.deepEqual(await subscribe(operator, ['open', 'secret']), []);

                const viewerValues = nextValues(viewer, 'plc');
                const operatorValues = nextValues(operator, 'plc');
                emitValues('plc', ['open', 'secret']);
                assert.deepEqual(await viewerValues, ['open']);
                assert.deepEqual(await operatorValues, ['open', 'secret']);
                assert.deepEqual(errors, []);
            });

            it('filters also the values event with the device name as id', async () => {
                const viewer = await session(VIEWER);
                await subscribe(viewer, ['open', 'secret']);
                const viewerValues = nextValues(viewer, 'Plc');
                emitValues('Plc', ['open', 'secret']);
                assert.deepEqual(await viewerValues, ['open']);
            });

            it('sends everything for a device without restricted tags', async () => {
                const viewer = await session(VIEWER);
                await subscribe(viewer, ['other']);
                const viewerValues = nextValues(viewer, 'free');
                emitValues('free', ['other']);
                assert.deepEqual(await viewerValues, ['other']);
            });

            it('applies a permission change to the clients already subscribed', async () => {
                const viewer = await session(VIEWER);
                await subscribe(viewer, ['open', 'secret']);
                tagPermission.updateDevice(makeDevices(false)[0]);
                tagPermission.updateDevice({ id: 'free', name: 'Free', permission: OPERATOR << 8, tags: { other: { id: 'other' } } });

                const plcValues = nextValues(viewer, 'plc');
                emitValues('plc', ['open', 'secret']);
                assert.deepEqual(await plcValues, ['open', 'secret']);
            });

            it('filters by roles in role mode', async () => {
                settings.userRole = true;
                const viewer = await session(VIEWER);       // user1: role r-view
                const operator = await session(OPERATOR);   // user2: role r-op
                assert.deepEqual(await subscribe(viewer, ['open', 'secret']), ['secret']);
                assert.deepEqual(await subscribe(operator, ['open', 'secret']), []);

                const viewerValues = nextValues(viewer, 'plc');
                const operatorValues = nextValues(operator, 'plc');
                emitValues('plc', ['open', 'secret']);
                assert.deepEqual(await viewerValues, ['open']);
                assert.deepEqual(await operatorValues, ['open', 'secret']);
            });
        });
    }

    function plain(value) {
        // values from the browser client (other vm realm) to plain objects of this realm
        return JSON.parse(JSON.stringify(value));
    }

    function setValue(client, id, value) {
        client.emit(Events.IoEventTypes.DEVICE_VALUES, { cmd: 'set', var: { id, source: 'plc', value } });
        return barrier(client);
    }

    describe('socket write', () => {
        it('rejects the not writable tag with set-unauthorized and does not write it', async () => {
            const viewer = await session(VIEWER);
            const rejected = waitForEvent(viewer, Events.IoEventTypes.DEVICE_VALUES, message => message?.cmd === 'set-unauthorized');
            await setValue(viewer, 'secret', 5);
            const message = plain(await rejected);
            assert.deepEqual(message.unauthorized, { write: ['secret'] });
            assert.equal(message.var.id, 'secret');
            assert.deepEqual(calls.setDeviceValue, []);
        });

        it('writes the authorized tags', async () => {
            const viewer = await session(VIEWER);
            const operator = await session(OPERATOR);
            await setValue(viewer, 'open', 1);
            await setValue(operator, 'secret', 2);
            assert.deepEqual(calls.setDeviceValue, [['open', 1], ['secret', 2]]);
        });

        it('checks the roles in role mode', async () => {
            settings.userRole = true;
            const viewer = await session(VIEWER);
            const operator = await session(OPERATOR);
            await setValue(viewer, 'secret', 1);
            await setValue(operator, 'secret', 2);
            assert.deepEqual(calls.setDeviceValue, [['secret', 2]]);
        });
    });

    describe('DAQ query', () => {
        function daqQuery(client, gid, sids) {
            const result = waitForEvent(client, Events.IoEventTypes.DAQ_RESULT, message => message?.gid === gid);
            client.emit(Events.IoEventTypes.DAQ_QUERY, { gid, sids, from: 1000, to: 2000 });
            return result.then(plain);
        }

        it('returns the not readable tags empty, without querying them, and signals them', async () => {
            const viewer = await session(VIEWER);
            const result = await daqQuery(viewer, 'g1', ['open', 'secret']);
            assert.deepEqual(result.result, [[{ sid: 'open' }], []]);
            assert.deepEqual(result.unauthorized, { read: ['secret'] });
            assert.deepEqual(calls.getNodeValues, ['open']);
        });

        it('returns all the tags without unauthorized field to the authorized user', async () => {
            const operator = await session(OPERATOR);
            const result = await daqQuery(operator, 'g2', ['open', 'secret']);
            assert.deepEqual(result.result, [[{ sid: 'open' }], [{ sid: 'secret' }]]);
            assert.equal(result.unauthorized, undefined);
        });
    });

    describe('device enable', () => {
        beforeEach(() => {
            const devices = makeDevices();
            devices[0].permission = OPERATOR;        // device write only Operator
            tagPermission.rebuild(devices);
        });

        it('enables the device only with the device write permission', async () => {
            const viewer = await session(VIEWER);
            const operator = await session(OPERATOR);
            viewer.emit(Events.IoEventTypes.DEVICE_ENABLE, { deviceName: 'Plc', enable: false });
            await barrier(viewer);
            assert.deepEqual(calls.enableDevice, []);
            operator.emit(Events.IoEventTypes.DEVICE_ENABLE, { deviceName: 'Plc', enable: false });
            await barrier(operator);
            viewer.emit(Events.IoEventTypes.DEVICE_ENABLE, { deviceName: 'Free', enable: false });
            await barrier(viewer);
            assert.deepEqual(calls.enableDevice, [['Plc', false], ['Free', false]]);
        });
    });

    describe('without permissions configured', () => {
        let emitted;
        let toCalls;
        let originalEmit;
        let originalTo;

        beforeEach(() => {
            tagPermission.rebuild(makeDevices(false));
            // role mode: computing the socket permission would read the users cache (counted)
            settings.userRole = true;
            emitted = [];
            toCalls = 0;
            originalEmit = io.emit;
            originalTo = io.to;
            io.emit = function (event, ...args) {
                emitted.push(event);
                return originalEmit.call(this, event, ...args);
            };
            io.to = function (...args) {
                toCalls++;
                return originalTo.apply(this, args);
            };
        });

        afterEach(() => {
            io.emit = originalEmit;
            io.to = originalTo;
        });

        it('works as before: no permission computed, single broadcast, everything allowed', async () => {
            assert.equal(tagPermission.isActive(), false);
            const viewer = await session(VIEWER);
            const other = await session(OPERATOR);
            // the user is read once at the connection, then never on the events
            calls.getUserCache = 0;
            assert.deepEqual(await subscribe(viewer, ['open', 'secret']), []);
            await subscribe(other, ['open']);

            // broadcastAll true: one io.emit for all the clients
            settings.broadcastAll = true;
            let viewerValues = nextValues(viewer, 'plc');
            let otherValues = nextValues(other, 'plc');
            emitValues('plc', ['open', 'secret']);
            assert.deepEqual(await viewerValues, ['open', 'secret']);
            assert.deepEqual(await otherValues, ['open', 'secret']);
            assert.deepEqual(emitted.filter(event => event === Events.IoEventTypes.DEVICE_VALUES), [Events.IoEventTypes.DEVICE_VALUES]);
            assert.equal(toCalls, 0);

            // broadcastAll false: only the subscribed tags, as before
            settings.broadcastAll = false;
            viewerValues = nextValues(viewer, 'plc');
            otherValues = nextValues(other, 'plc');
            emitValues('plc', ['open', 'secret']);
            assert.deepEqual(await viewerValues, ['open', 'secret']);
            assert.deepEqual(await otherValues, ['open']);

            // write, DAQ and enable without any check
            await setValue(viewer, 'secret', 1);
            assert.deepEqual(calls.setDeviceValue, [['secret', 1]]);
            const daq = waitForEvent(viewer, Events.IoEventTypes.DAQ_RESULT, message => message?.gid === 'g3');
            viewer.emit(Events.IoEventTypes.DAQ_QUERY, { gid: 'g3', sids: ['open', 'secret'], from: 1000, to: 2000 });
            const daqResult = plain(await daq);
            assert.equal(daqResult.unauthorized, undefined);
            assert.deepEqual(calls.getNodeValues, ['open', 'secret']);
            viewer.emit(Events.IoEventTypes.DEVICE_ENABLE, { deviceName: 'Plc', enable: true });
            await barrier(viewer);
            assert.deepEqual(calls.enableDevice, [['Plc', true]]);

            // after the connection the user permission has never been computed and no read filter is kept on the sockets
            assert.equal(calls.getUserCache, 0);
            io.sockets.sockets.forEach(socket => assert.ok(!socket.tagsReadFilter));
            assert.deepEqual(errors, []);
        });
    });
});
