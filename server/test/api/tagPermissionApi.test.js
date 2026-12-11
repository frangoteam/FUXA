'use strict';

/**
 * Tag permission in the REST APIs used by the client scripts:
 *   - /api/getTagValue: not readable tags returned with value null and signaled by header
 *   - /api/runscript, /api/runSysFunction: the server script runs with the user context,
 *     the tags denied inside the script are signaled by header (body unchanged)
 * Without permissions configured the responses are as before (no header, no user context).
 */

const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const commandApi = require('../../api/command');
const scriptsApi = require('../../api/scripts');
const tagPermission = require('../../runtime/devices/tag-permission');

const VIEWER = 1;
const OPERATOR = 2;
const HEADER = tagPermission.UNAUTHORIZED_HEADER;

function makeDevices(withPermission = true) {
    return {
        plc: {
            id: 'plc', tags: {
                open: { id: 'open' },
                secret: { id: 'secret', permission: withPermission ? (OPERATOR << 8) | OPERATOR : undefined }
            }
        }
    };
}

function request(server, method, path, body) {
    return new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : '';
        const req = http.request({
            method, port: server.address().port, host: '127.0.0.1', path,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
        }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => resolve({
                statusCode: res.statusCode,
                headers: res.headers,
                body: text ? JSON.parse(text) : null
            }));
        });
        req.on('error', reject);
        if (data) {
            req.write(data);
        }
        req.end();
    });
}

function deniedHeader(response) {
    const value = response.headers[HEADER];
    return value ? JSON.parse(decodeURIComponent(value)) : null;
}

describe('tag permission in the REST APIs', function () {
    let server;
    let settings;
    let userPermission;
    let scriptCalls;

    /** Server script stub: reads 'secret' and writes 'open' as $getTag/$setTag do in devices */
    async function scriptBody() {
        await Promise.resolve();
        scriptCalls.push(tagPermission.getCurrentContext()?.permission);
        const canRead = tagPermission.canReadInContext('secret');
        const canWrite = tagPermission.canWriteInContext('secret');
        return { canRead, canWrite };
    }

    beforeEach(async function () {
        settings = { secureEnabled: true, userRole: false };
        userPermission = VIEWER;
        scriptCalls = [];
        const runtime = {
            settings,
            project: { getClientAccess: () => ({ scriptSystemFunctions: ['$testFunction'] }) },
            logger: { info() { }, warn() { }, error() { }, debug() { } },
            devices: { getTagValue: (id) => ({ id, value: 7 }) },
            scriptsMgr: {
                isAuthorisedByScriptName: () => true,
                isAuthorised: () => true,
                runScript: () => scriptBody(),
                sysFunctionExist: (name) => name === '$testFunction',
                runSysFunction: () => scriptBody()
            }
        };
        const secureFnc = (req, res, next) => {
            req.isAuthenticated = true;
            next();
        };
        const checkGroupsFnc = () => userPermission;
        commandApi.init(runtime, secureFnc, checkGroupsFnc);
        scriptsApi.init(runtime, secureFnc, checkGroupsFnc);
        tagPermission.init({ settings });
        tagPermission.rebuild(makeDevices(true));

        const app = express();
        app.use(express.json());
        app.use(commandApi.app());
        app.use(scriptsApi.app());
        server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    });

    afterEach(async function () {
        await new Promise(resolve => server.close(resolve));
        tagPermission.rebuild({});
        tagPermission.init(undefined);
    });

    function getTagValue(ids) {
        return request(server, 'GET', `/api/getTagValue?ids=${encodeURIComponent(JSON.stringify(ids))}&sourceScriptName=script1`);
    }

    function runScript() {
        return request(server, 'POST', '/api/runscript', { params: { script: { id: 's1', name: 'script1', parameters: [] } } });
    }

    function runSysFunction() {
        return request(server, 'POST', '/api/runSysFunction', { params: { functionName: '$testFunction', parameters: [] } });
    }

    describe('/api/getTagValue', function () {
        it('returns null for the not readable tags and signals them by header', async function () {
            const response = await getTagValue(['open', 'secret']);
            assert.equal(response.statusCode, 200);
            assert.deepEqual(response.body, [{ id: 'open', value: 7 }, { id: 'secret', value: null }]);
            assert.deepEqual(deniedHeader(response), { read: ['secret'] });
        });

        it('returns all the values without header when the user can read them', async function () {
            userPermission = OPERATOR;
            const response = await getTagValue(['open', 'secret']);
            assert.deepEqual(response.body, [{ id: 'open', value: 7 }, { id: 'secret', value: 7 }]);
            assert.equal(response.headers[HEADER], undefined);
        });
    });

    describe('/api/runscript and /api/runSysFunction', function () {
        for (const [name, call] of [['runscript', runScript], ['runSysFunction', runSysFunction]]) {
            it(`${name}: runs the script with the user and signals the denied tags by header`, async function () {
                const response = await call();
                assert.equal(response.statusCode, 200);
                assert.deepEqual(response.body, { canRead: false, canWrite: false });
                assert.deepEqual(scriptCalls, [VIEWER]);
                assert.deepEqual(deniedHeader(response), { read: ['secret'], write: ['secret'] });
            });

            it(`${name}: no header when the user is authorized`, async function () {
                userPermission = OPERATOR;
                const response = await call();
                assert.deepEqual(response.body, { canRead: true, canWrite: true });
                assert.equal(response.headers[HEADER], undefined);
            });
        }
    });

    describe('without permissions configured', function () {
        beforeEach(function () {
            tagPermission.rebuild(makeDevices(false));
        });

        it('works as before: no header and no user context in the scripts', async function () {
            assert.equal(tagPermission.isActive(), false);
            const values = await getTagValue(['open', 'secret']);
            assert.deepEqual(values.body, [{ id: 'open', value: 7 }, { id: 'secret', value: 7 }]);
            assert.equal(values.headers[HEADER], undefined);

            for (const call of [runScript, runSysFunction]) {
                const response = await call();
                assert.deepEqual(response.body, { canRead: true, canWrite: true });
                assert.equal(response.headers[HEADER], undefined);
            }
            assert.deepEqual(scriptCalls, [undefined, undefined]);
        });
    });
});
