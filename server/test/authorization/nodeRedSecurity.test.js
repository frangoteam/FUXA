'use strict';

const http = require('http');
const net = require('net');
const url = require('url');
const express = require('express');
const jwt = require('jsonwebtoken');

const authJwt = require('../../api/jwt-helper');
const {
    createNodeRedAuthMiddleware,
    isAuthorizedNodeRedWebSocket,
    isNodeRedUpgradePath,
    installNodeRedWebSocketAuth
} = require('../../integrations/node-red');

const SECRET = 'node-red-security-test-secret';

// current user store (runtime.users cache): the gate must decide from it, not from the JWT claims
const userStore = new Map();

function resetUserStore() {
    userStore.clear();
    userStore.set('admin', { groups: -1 });
    userStore.set('operator', { groups: 2 });
    userStore.set('no-group-user', { groups: 0 });
    userStore.set('role-user', { groups: 0, info: { roles: ['operator'] } });
}

const users = {
    getUserCache: (username) => userStore.get(username)
};

const wsRuntime = { users };

function makeResponse() {
    return {
        statusCode: 200,
        body: null,
        cookies: [],
        clearedCookies: [],
        redirectUrl: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.body = body;
            return this;
        },
        cookie(name, value, options) {
            this.cookies.push({ name, value, options });
        },
        clearCookie(name, options) {
            this.clearedCookies.push({ name, options });
        },
        redirect(url) {
            this.redirectUrl = url;
        }
    };
}

function makeRequest(headers = {}, overrides = {}) {
    return {
        baseUrl: '/nodered',
        headers,
        query: {},
        method: 'POST',
        originalUrl: '/nodered/flows',
        ...overrides
    };
}

function request(app, path, headers = {}) {
    return new Promise((resolve, reject) => {
        const server = app.listen(0, '127.0.0.1', () => {
            const req = http.request({
                host: '127.0.0.1',
                port: server.address().port,
                method: 'GET',
                path,
                headers
            }, (res) => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { body += chunk; });
                res.on('end', () => {
                    server.close(() => resolve({
                        statusCode: res.statusCode,
                        headers: res.headers,
                        body
                    }));
                });
            });
            req.on('error', err => server.close(() => reject(err)));
            req.end();
        });
    });
}

describe('Node-RED secure mode authorization', () => {
    let expect;
    let middleware;

    function makeMiddleware(settings = {}) {
        return createNodeRedAuthMiddleware({
            settings: {
                secureEnabled: true,
                nodeRedAuthMode: 'secure',
                ...settings
            },
            runtime: {
                users,
                apiKeys: {
                    getApiKeys: () => Promise.resolve([{ id: 'key-1', key: 'valid-api-key' }])
                }
            },
            logger: {
                error() {}
            },
            authJwt
        });
    }

    before(async () => {
        const chai = await import('chai');
        expect = chai.expect;
        authJwt.init(true, SECRET, 60 * 60);
        middleware = makeMiddleware();
    });

    beforeEach(() => {
        resetUserStore();
    });

    async function authorize(headers, overrides, authMiddleware = middleware) {
        const req = makeRequest(headers, overrides);
        const res = makeResponse();
        let allowed = false;

        await authMiddleware(req, res, () => {
            allowed = true;
        });

        return { allowed, res };
    }

    it('rejects a valid guest JWT', async () => {
        const result = await authorize({ 'x-access-token': authJwt.getGuestToken() });

        expect(result.allowed).to.equal(false);
        expect(result.res.statusCode).to.equal(403);
    });

    it('rejects an authenticated non-admin user with numeric groups', async () => {
        const token = jwt.sign({ id: 'operator', groups: 2 }, SECRET, { expiresIn: '1h' });
        const result = await authorize({ 'x-access-token': token });

        expect(result.allowed).to.equal(false);
        expect(result.res.statusCode).to.equal(403);
    });

    it('rejects an authenticated role-based user without groups in the JWT', async () => {
        const token = jwt.sign({ id: 'role-user' }, SECRET, { expiresIn: '1h' });
        const result = await authorize({ 'x-access-token': token });

        expect(result.allowed).to.equal(false);
        expect(result.res.statusCode).to.equal(403);
    });

    it('rejects an authenticated user with no assigned groups', async () => {
        const token = jwt.sign({ id: 'no-group-user', groups: 0 }, SECRET, { expiresIn: '1h' });
        const result = await authorize({ 'x-access-token': token });

        expect(result.allowed).to.equal(false);
        expect(result.res.statusCode).to.equal(403);
    });

    it('allows an authenticated administrator', async () => {
        const token = jwt.sign({ id: 'admin', groups: -1 }, SECRET, { expiresIn: '1h' });
        const result = await authorize({ 'x-access-token': token });

        expect(result.allowed).to.equal(true);
        expect(result.res.statusCode).to.equal(200);
    });

    it('rejects an administrator token after the user is removed or demoted', async () => {
        const token = jwt.sign({ id: 'admin', groups: -1 }, SECRET, { expiresIn: '1h' });
        const managerToken = jwt.sign({ id: 'manager', groups: -1 }, SECRET, { expiresIn: '1h' });
        userStore.set('manager', { groups: -1 });
        expect((await authorize({ 'x-access-token': managerToken })).allowed).to.equal(true);

        userStore.set('admin', { groups: 0 });
        userStore.delete('manager');
        const demoted = await authorize({ 'x-access-token': token });
        const removed = await authorize({ cookie: `nodered_auth=${managerToken}` });

        expect(demoted.allowed).to.equal(false);
        expect(demoted.res.statusCode).to.equal(403);
        expect(removed.allowed).to.equal(false);
        expect(removed.res.statusCode).to.equal(403);
    });

    it('in role mode allows only the built-in admin, not a legacy groups value', async () => {
        const roleMiddleware = makeMiddleware({ userRole: true });
        userStore.set('role-user', { groups: 255, info: { roles: ['operator'] } });
        const roleToken = jwt.sign({ id: 'role-user', groups: 255 }, SECRET, { expiresIn: '1h' });
        const adminToken = jwt.sign({ id: 'admin', groups: -1 }, SECRET, { expiresIn: '1h' });

        const roleUser = await authorize({ 'x-access-token': roleToken }, {}, roleMiddleware);
        const admin = await authorize({ 'x-access-token': adminToken }, {}, roleMiddleware);

        expect(roleUser.allowed).to.equal(false);
        expect(roleUser.res.statusCode).to.equal(403);
        expect(admin.allowed).to.equal(true);
    });

    it('rejects a token when the user store is not available', async () => {
        const token = jwt.sign({ id: 'admin', groups: -1 }, SECRET, { expiresIn: '1h' });
        const noStore = createNodeRedAuthMiddleware({
            settings: { secureEnabled: true, nodeRedAuthMode: 'secure' },
            runtime: {},
            logger: { error() {} },
            authJwt
        });

        expect((await authorize({ 'x-access-token': token }, {}, noStore)).allowed).to.equal(false);
        expect(isAuthorizedNodeRedWebSocket({
            url: '/nodered/comms', headers: { 'x-access-token': token }
        }, { settings: { secureEnabled: true, nodeRedAuthMode: 'secure' }, authJwt })).to.equal(false);
    });

    it('rejects a signed refresh token', async () => {
        const token = jwt.sign({ id: 'operator', type: 'refresh' }, SECRET, { expiresIn: '1h' });
        const result = await authorize({ 'x-access-token': token });

        expect(result.allowed).to.equal(false);
        expect(result.res.statusCode).to.equal(403);
    });

    it('allows a valid API key', async () => {
        const result = await authorize({ 'x-api-key': 'valid-api-key' });

        expect(result.allowed).to.equal(true);
        expect(result.res.statusCode).to.equal(200);
    });

    it('rejects missing and invalid credentials', async () => {
        const missing = await authorize();
        const invalid = await authorize({ 'x-access-token': 'invalid-token' });

        expect(missing.allowed).to.equal(false);
        expect(missing.res.statusCode).to.equal(401);
        expect(invalid.allowed).to.equal(false);
        expect(invalid.res.statusCode).to.equal(401);
    });

    it('preserves query-token login, cookie creation and clean redirect', async () => {
        const token = jwt.sign({ id: 'admin', groups: -1 }, SECRET, { expiresIn: '1h' });
        const result = await authorize({}, {
            method: 'GET',
            query: { token, tab: 'flows' },
            originalUrl: `/nodered/?token=${token}&tab=flows`,
            headers: { host: 'localhost' }
        });

        expect(result.allowed).to.equal(false);
        expect(result.res.cookies).to.have.length(1);
        expect(result.res.cookies[0].name).to.equal('nodered_auth');
        expect(result.res.redirectUrl).to.equal('/nodered/?tab=flows');
    });

    it('preserves authenticated cookie access', async () => {
        const token = jwt.sign({ id: 'admin', groups: -1 }, SECRET, { expiresIn: '1h' });
        const result = await authorize({ cookie: `other=value; nodered_auth=${token}` });

        expect(result.allowed).to.equal(true);
    });

    it('clears an invalid authentication cookie', async () => {
        const result = await authorize({ cookie: 'nodered_auth=invalid-token' });

        expect(result.allowed).to.equal(false);
        expect(result.res.statusCode).to.equal(401);
        expect(result.res.clearedCookies).to.deep.equal([{
            name: 'nodered_auth',
            options: { path: '/nodered', sameSite: 'lax' }
        }]);
    });

    it('keeps dashboard routes public', async () => {
        const result = await authorize({}, { baseUrl: '/dashboard' });

        expect(result.allowed).to.equal(true);
    });

    it('preserves legacy-open access without credentials', async () => {
        const result = await authorize({}, {}, makeMiddleware({ nodeRedAuthMode: 'legacy-open' }));

        expect(result.allowed).to.equal(true);
    });

    it('preserves access without credentials when FUXA security is disabled', async () => {
        const result = await authorize({}, {}, makeMiddleware({ secureEnabled: false }));

        expect(result.allowed).to.equal(true);
    });

    it('requires an administrator for Node-RED WebSocket connections in secure mode', () => {
        const guestRequest = {
            url: '/nodered/comms',
            headers: { cookie: `nodered_auth=${authJwt.getGuestToken()}` }
        };
        const adminToken = jwt.sign({ id: 'admin', groups: -1 }, SECRET, { expiresIn: '1h' });
        const adminRequest = {
            url: '/nodered/comms',
            headers: { cookie: `nodered_auth=${adminToken}` }
        };

        expect(isAuthorizedNodeRedWebSocket(guestRequest, {
            settings: { secureEnabled: true, nodeRedAuthMode: 'secure' }, runtime: wsRuntime, authJwt
        })).to.equal(false);
        expect(isAuthorizedNodeRedWebSocket({ url: '/nodered/comms', headers: {} }, {
            settings: { secureEnabled: true, nodeRedAuthMode: 'secure' }, runtime: wsRuntime, authJwt
        })).to.equal(false);
        expect(isAuthorizedNodeRedWebSocket(adminRequest, {
            settings: { secureEnabled: true, nodeRedAuthMode: 'secure' }, runtime: wsRuntime, authJwt
        })).to.equal(true);
    });

    it('rejects Node-RED WebSocket connections of a removed or demoted administrator', () => {
        const settings = { secureEnabled: true, nodeRedAuthMode: 'secure' };
        const adminToken = jwt.sign({ id: 'admin', groups: -1 }, SECRET, { expiresIn: '1h' });
        const managerToken = jwt.sign({ id: 'manager', groups: -1 }, SECRET, { expiresIn: '1h' });
        const adminRequest = { url: '/nodered/comms', headers: { cookie: `nodered_auth=${adminToken}` } };
        const managerRequest = { url: '/nodered/comms', headers: { 'x-access-token': managerToken } };
        userStore.set('manager', { groups: -1 });
        expect(isAuthorizedNodeRedWebSocket(managerRequest, { settings, runtime: wsRuntime, authJwt })).to.equal(true);

        userStore.set('admin', { groups: 0 });
        userStore.delete('manager');

        expect(isAuthorizedNodeRedWebSocket(adminRequest, { settings, runtime: wsRuntime, authJwt })).to.equal(false);
        expect(isAuthorizedNodeRedWebSocket(managerRequest, { settings, runtime: wsRuntime, authJwt })).to.equal(false);
    });

    it('preserves public dashboard WebSockets and guest data channels', () => {
        const guestRequest = {
            url: '/dashboard/comms',
            headers: { cookie: `nodered_auth=${authJwt.getGuestToken()}` }
        };

        expect(isAuthorizedNodeRedWebSocket(guestRequest, {
            settings: { secureEnabled: true, nodeRedAuthMode: 'secure' }, runtime: wsRuntime, authJwt
        })).to.equal(true);
    });

    it('treats targets that either URL parser maps under /nodered as Node-RED upgrades', () => {
        expect(isNodeRedUpgradePath('/nodered/comms')).to.equal(true);
        expect(isNodeRedUpgradePath('/nodered/comms?token=x')).to.equal(true);
        // url.parse() turns the backslash into "/", WHATWG URL does not.
        expect(isNodeRedUpgradePath('ab://x/nodered\\comms')).to.equal(true);
        expect(isNodeRedUpgradePath('/nodered\\comms')).to.equal(true);
        // Absolute-form and unparsable targets fail closed.
        expect(isNodeRedUpgradePath('http://x/nodered/comms')).to.equal(true);
        expect(isNodeRedUpgradePath('http://[')).to.equal(true);

        expect(isNodeRedUpgradePath('/socket.io/?EIO=4&transport=websocket')).to.equal(false);
        expect(isNodeRedUpgradePath('/dashboard/comms')).to.equal(false);
        expect(isNodeRedUpgradePath('/noderedx/comms')).to.equal(false);
    });

    it('rejects parser-differential Node-RED WebSocket targets without credentials', () => {
        const settings = { secureEnabled: true, nodeRedAuthMode: 'secure' };
        for (const target of ['ab://x/nodered\\comms', '/nodered\\comms', 'http://[']) {
            expect(isAuthorizedNodeRedWebSocket({ url: target, headers: {} }, { settings, runtime: wsRuntime, authJwt }),
                target).to.equal(false);
        }
    });

    it('blocks the upgrade before a Node-RED style listener can accept it', async () => {
        const server = http.createServer();
        installNodeRedWebSocketAuth(server, {
            settings: { secureEnabled: true, nodeRedAuthMode: 'secure' }, runtime: wsRuntime, authJwt
        });
        // Stand-in for Node-RED's comms listener: it matches with url.parse().
        server.on('upgrade', (request, socket) => {
            if (socket.destroyed) return;
            if (url.parse(request.url).pathname === '/nodered/comms') {
                socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
            } else {
                socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
            }
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;

        const upgrade = (target) => new Promise((resolve, reject) => {
            const socket = net.connect(port, '127.0.0.1', () => {
                socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\n` +
                    'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
                    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
            });
            let data = '';
            socket.on('data', chunk => { data += chunk.toString('latin1'); });
            socket.on('close', () => resolve(data.split('\r\n')[0]));
            socket.on('error', reject);
        });

        try {
            expect(await upgrade('/nodered/comms')).to.contain('401');
            expect(await upgrade('ab://x/nodered\\comms')).to.contain('401');
        } finally {
            await new Promise(resolve => server.close(resolve));
        }
    });

    it('preserves Node-RED WebSocket access in legacy-open mode', () => {
        expect(isAuthorizedNodeRedWebSocket({ url: '/nodered/comms', headers: {} }, {
            settings: { secureEnabled: true, nodeRedAuthMode: 'legacy-open' }, runtime: wsRuntime, authJwt
        })).to.equal(true);
    });

    it('enforces the same policy when mounted by Express', async () => {
        const app = express();
        app.use('/nodered', middleware, (req, res) => res.status(200).send('allowed'));

        const guest = await request(app, '/nodered/flows', {
            'x-access-token': authJwt.getGuestToken()
        });
        const userToken = jwt.sign({ id: 'admin', groups: -1 }, SECRET, { expiresIn: '1h' });
        const user = await request(app, `/nodered/?token=${userToken}`);

        expect(guest.statusCode).to.equal(403);
        expect(user.statusCode).to.equal(302);
        expect(user.headers.location).to.equal('/nodered/');
        expect(user.headers['set-cookie'][0]).to.contain('nodered_auth=');
    });
});
