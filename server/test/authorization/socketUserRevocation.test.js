'use strict';

/**
 * Socket.IO permission follows the current user (GHSA-jv39-q4rr-596x):
 * a demoted or removed user loses the admin events and the writes on the open sockets
 * and on new sockets opened with an old token; a refresh token is not an access token.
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

const SECRET = 'socket-user-revocation-fixture-only';
const ADMIN = -1;
const VIEWER = 1;

function loadBrowserClient() {
    const context = {
        WebSocket: require('ws'), setTimeout, clearTimeout, setInterval, clearInterval
    };
    const source = path.join(path.dirname(require.resolve('socket.io')), '../client-dist/socket.io.js');
    vm.runInNewContext(fs.readFileSync(source, 'utf8'), context, { filename: source });
    return context.io;
}

/** users cache of the test, changed with setUser/removeUser as the users module does */
const usersMap = new Map();
let userChangeListener = null;
const calls = { setDeviceValue: [] };
/** settings object kept by the runtime: tests may toggle userRole */
const runtimeSettings = { secureEnabled: true };

function setUser(username, groups) {
    usersMap.set(username, { groups, info: {} });
    userChangeListener(username);
}

function removeUser(username) {
    usersMap.delete(username);
    userChangeListener(username);
}

function registerRuntime(io) {
    const init = () => Promise.resolve();
    const dependencies = {
        bluebird: require('bluebird'), './events': Events, './utils': utils,
        path, jsonwebtoken: jwt, './localization': { init },
        './storage/daqstorage': { init },
        './devices/tag-permission': { isActive: () => false, canRead: () => true, canWrite: () => true },
        './devices': {
            init,
            setDeviceValue: (source, id, value) => calls.setDeviceValue.push([id, value])
        },
        './users': {
            init,
            getUserCache: (username) => usersMap.get(username),
            onUserChange: (callback) => { userChangeListener = callback; }
        }
    };
    for (const name of ['project', 'apikeys', 'plugins',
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
            getGuestToken: () => jwt.sign({ id: 'guest', groups: 0 }, SECRET, { expiresIn: '1m' }),
            haveAdminPermission: (permission) => [-1, 255].includes(permission)
        }
    }, runtimeSettings, { info() {}, warn() {}, error() {} }, new EventEmitter());
}

describe('Socket.IO permission follows the current user (GHSA-jv39)', () => {
    let httpServer;
    let io;
    let connect;
    let clients;

    before(async () => {
        clients = [];
        httpServer = http.createServer();
        io = new Server(httpServer, { serveClient: false, transports: ['websocket'] });
        registerRuntime(io);
        io.on('connection', socket => socket.on('fixture:barrier', acknowledge => acknowledge()));
        await new Promise((resolve, reject) => {
            httpServer.once('error', reject);
            httpServer.listen(0, '127.0.0.1', resolve);
        });
        connect = loadBrowserClient();
    });

    after(async () => {
        io.close();
        await new Promise(resolve => httpServer.close(resolve));
    });

    beforeEach(() => {
        usersMap.clear();
        usersMap.set('tempadmin', { groups: ADMIN, info: {} });
        calls.setDeviceValue.length = 0;
    });

    afterEach(() => {
        clients.forEach(client => client.close());
        clients = [];
    });

    function tokenOf(id, groups, extra = {}) {
        return jwt.sign({ id, groups, ...extra }, SECRET, { expiresIn: '1m' });
    }

    function session(token) {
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

    /** admin-only event: a reply means authorized, no reply before the barrier means refused */
    async function adminReplies(client) {
        let replied = false;
        const handler = () => { replied = true; };
        client.on(Events.IoEventTypes.HOST_INTERFACES, handler);
        client.emit(Events.IoEventTypes.HOST_INTERFACES, {});
        await barrier(client);
        client.off(Events.IoEventTypes.HOST_INTERFACES, handler);
        return replied;
    }

    /** tag write: returns true if it reached the device */
    async function writes(client, id) {
        const before = calls.setDeviceValue.length;
        client.emit(Events.IoEventTypes.DEVICE_VALUES, { cmd: 'set', var: { id, source: 'd1', value: 1 } });
        await barrier(client);
        return calls.setDeviceValue.length > before;
    }

    it('keeps the admin events for an unchanged administrator (control)', async () => {
        const client = await session(tokenOf('tempadmin', ADMIN));
        assert.equal(await adminReplies(client), true);
        assert.equal(await writes(client, 't1'), true);
    });

    it('removes the admin events from the open socket of a demoted administrator', async () => {
        const client = await session(tokenOf('tempadmin', ADMIN));
        assert.equal(await adminReplies(client), true);
        setUser('tempadmin', VIEWER);
        assert.equal(await adminReplies(client), false);
        // still an authenticated user
        assert.equal(await writes(client, 't1'), true);
    });

    it('uses the current groups on a new socket opened with the token issued before the demotion', async () => {
        const oldToken = tokenOf('tempadmin', ADMIN);
        setUser('tempadmin', VIEWER);
        const client = await session(oldToken);
        assert.equal(await adminReplies(client), false);
    });

    it('turns the open socket of a removed user into guest', async () => {
        const client = await session(tokenOf('tempadmin', ADMIN));
        removeUser('tempadmin');
        assert.equal(await adminReplies(client), false);
        assert.equal(await writes(client, 't1'), false);
    });

    it('treats as guest a new socket opened with the token of a removed user', async () => {
        const oldToken = tokenOf('tempadmin', ADMIN);
        removeUser('tempadmin');
        const client = await session(oldToken);
        assert.equal(await adminReplies(client), false);
        assert.equal(await writes(client, 't1'), false);
    });

    it('does not change the sockets of the other users', async () => {
        usersMap.set('other', { groups: ADMIN, info: {} });
        const client = await session(tokenOf('other', ADMIN));
        removeUser('tempadmin');
        assert.equal(await adminReplies(client), true);
    });

    it('in role mode does not treat a legacy groups value as admin (GHSA-v489)', async () => {
        runtimeSettings.userRole = true;
        try {
            usersMap.set('legacy255', { groups: 255, info: { roles: [] } });
            usersMap.set('legacyminus1', { groups: ADMIN, info: { roles: [] } });
            usersMap.set('admin', { groups: ADMIN, info: {} });
            for (const id of ['legacy255', 'legacyminus1']) {
                const client = await session(tokenOf(id, 255));
                assert.equal(await adminReplies(client), false, id);
            }
            const admin = await session(tokenOf('admin', ADMIN));
            assert.equal(await adminReplies(admin), true);
        } finally {
            delete runtimeSettings.userRole;
        }
    });

    it('refuses a refresh token as socket access token', async () => {
        const token = jwt.sign({ id: 'tempadmin', type: 'refresh' }, SECRET, { expiresIn: '1m' });
        const client = connect(`http://127.0.0.1:${httpServer.address().port}`, {
            transports: ['websocket'], reconnection: false, forceNew: true,
            autoConnect: false, timeout: 3000, query: { token }
        });
        clients.push(client);
        const reason = await new Promise((resolve) => {
            client.once('disconnect', resolve);
            client.once('connect_error', () => resolve('connect_error'));
            client.connect();
        });
        assert.ok(reason === 'io server disconnect' || reason === 'connect_error', `unexpected: ${reason}`);
    });
});

describe('REST refuses a refresh token as access token', () => {
    const authJwt = require('../../api/jwt-helper');

    before(() => {
        authJwt.init(true, SECRET);
    });

    function run(middleware, token) {
        const req = { headers: { 'x-access-token': token } };
        const res = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json() { return this; }
        };
        return new Promise((resolve) => {
            middleware(req, res, () => resolve({ req, res, next: true }));
            setImmediate(() => resolve({ req, res, next: false }));
        });
    }

    it('verifyToken handles a refresh token as guest', async () => {
        const token = jwt.sign({ id: 'tempadmin', type: 'refresh' }, SECRET, { expiresIn: '1m' });
        const { req } = await run(authJwt.verifyToken, token);
        assert.equal(req.isAuthenticated, false);
        assert.equal(req.userId, 'guest');
    });

    it('verifyToken still accepts an access token', async () => {
        const token = jwt.sign({ id: 'tempadmin', groups: ADMIN }, SECRET, { expiresIn: '1m' });
        const { req } = await run(authJwt.verifyToken, token);
        assert.equal(req.isAuthenticated, true);
        assert.equal(req.userId, 'tempadmin');
    });

    it('requireAuth refuses a refresh token', async () => {
        const token = jwt.sign({ id: 'tempadmin', type: 'refresh' }, SECRET, { expiresIn: '1m' });
        const { res, next } = await run(authJwt.requireAuth, token);
        assert.equal(next, false);
        assert.equal(res.statusCode, 401);
    });
});
