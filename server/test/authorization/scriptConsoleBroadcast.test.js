'use strict';

/**
 * Server script console output (GHSA-7w69-58ph-rj7m): read only by the script editor,
 * so in secure mode it is sent to the admin sockets only, never to guests or viewers.
 * Script commands ($setView, $openCard) are not affected.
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

const SECRET = 'script-console-broadcast-fixture-only';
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

const usersMap = new Map([
    ['admin', { groups: ADMIN, info: {} }],
    ['viewer', { groups: VIEWER, info: {} }]
]);
/** emitter of the runtime, where the scripts emit 'script-console' */
const runtimeEvents = new EventEmitter();
const runtimeSettings = { secureEnabled: true };

function registerRuntime(io) {
    const init = () => Promise.resolve();
    const dependencies = {
        bluebird: require('bluebird'), './events': { ...Events, create: () => runtimeEvents }, './utils': utils,
        path, jsonwebtoken: jwt, './localization': { init },
        './storage/daqstorage': { init },
        './devices/tag-permission': { isActive: () => false, canRead: () => true, canWrite: () => true },
        './devices': { init },
        './users': {
            init,
            getUserCache: (username) => usersMap.get(username),
            onUserChange: () => { }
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

describe('Server script console output is sent to admin sockets only (GHSA-7w69)', () => {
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

    afterEach(() => {
        runtimeSettings.secureEnabled = true;
        clients.forEach(client => client.close());
        clients = [];
    });

    function tokenOf(id, groups) {
        return jwt.sign({ id, groups }, SECRET, { expiresIn: '1m' });
    }

    /** token undefined: guest connection */
    function session(token) {
        const client = connect(`http://127.0.0.1:${httpServer.address().port}`, {
            transports: ['websocket'], reconnection: false, forceNew: true,
            autoConnect: false, timeout: 3000, query: token ? { token } : {}
        });
        clients.push(client);
        const received = [];
        // messages are built in the vm context of the client: keep them as plain JSON
        client.on(Events.IoEventTypes.SCRIPT_CONSOLE, message => received.push(JSON.parse(JSON.stringify(message))));
        return new Promise((resolve, reject) => {
            client.once('connect', () => resolve({ client, received }));
            client.once('connect_error', reject);
            client.connect();
        });
    }

    function barrier(client) {
        return new Promise(resolve => client.emit('fixture:barrier', resolve));
    }

    async function logFromScript(sessions, msg) {
        runtimeEvents.emit('script-console', { msg, type: 'log', id: 's1' });
        for (const { client } of sessions) {
            await barrier(client);
        }
    }

    it('sends the console output to the admin and not to guests or viewers', async () => {
        const admin = await session(tokenOf('admin', ADMIN));
        const viewer = await session(tokenOf('viewer', VIEWER));
        const guest = await session();

        await logFromScript([admin, viewer, guest], 'CONSOLE_CANARY');

        assert.deepEqual(admin.received, [{ msg: 'CONSOLE_CANARY', type: 'log', id: 's1' }]);
        assert.deepEqual(viewer.received, []);
        assert.deepEqual(guest.received, []);
    });

    it('sends the console output to every socket when security is disabled', async () => {
        runtimeSettings.secureEnabled = false;
        const guest = await session();

        await logFromScript([guest], 'OPEN_MODE');

        assert.deepEqual(guest.received, [{ msg: 'OPEN_MODE', type: 'log', id: 's1' }]);
    });
});
