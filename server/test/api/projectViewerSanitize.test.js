'use strict';

/**
 * GET /api/project - viewer sanitization
 *
 * The IoTHTTP free JSON fields (headers, query, bodies, write template) are strings:
 * removeSensitiveProperties does not look into them, so they are removed explicitly
 * for the users without admin permission. tag.options may be an object or a JSON
 * string, both must be handled.
 */

const http = require('http');
const express = require('express');

const projectsApi = require('../../api/projects');

const ADMIN_PERMISSION = -1;
const NON_ADMIN_PERMISSION = 5;

let expect;

function getJson(server, path) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port: server.address().port,
            method: 'GET',
            path
        }, (res) => {
            let responseBody = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { responseBody += chunk; });
            res.on('end', () => resolve({
                statusCode: res.statusCode,
                body: responseBody ? JSON.parse(responseBody) : null
            }));
        });
        req.on('error', reject);
        req.end();
    });
}

function makeProject() {
    return {
        devices: {
            'dev-1': {
                id: 'dev-1',
                name: 'esp32',
                type: 'IoTHTTP',
                property: {
                    address: 'http://esp32.local',
                    headers: '{"X-Token":"secret-header"}',
                    query: '{"token":"secret-query"}',
                    readBody: '{"password":"secret-body"}',
                    loginBody: '{"password":"secret-login"}',
                    loginHeaders: '{"X-Login":"secret-login-header"}'
                },
                tags: {
                    'tag-string': {
                        id: 'tag-string',
                        name: 'temperature',
                        address: '/status',
                        // options saved by the tag dialog as a JSON string
                        options: JSON.stringify({
                            readMethod: 'GET',
                            write: {
                                method: 'POST',
                                path: '/set',
                                headers: '{"X-Key":"secret-write-header"}',
                                query: '{"api_key":"secret-write-query"}',
                                template: '{"token":"{token}","value":{value}}'
                            }
                        })
                    },
                    'tag-object': {
                        id: 'tag-object',
                        name: 'humidity',
                        address: '/status',
                        options: {
                            readMethod: 'GET',
                            write: {
                                method: 'POST',
                                path: '/set',
                                headers: '{"X-Key":"secret-write-header"}'
                            }
                        }
                    }
                }
            }
        }
    };
}

describe('GET /api/project - IoTHTTP viewer sanitization', () => {
    let server;
    let project;

    before(async () => {
        const chai = await import('chai');
        expect = chai.expect;
    });

    afterEach(done => {
        server.close(done);
    });

    async function startServer(permission) {
        const runtime = {
            settings: { secureEnabled: true },
            // the API sanitizes a copy: hand out a fresh project every time
            project: { getProject: async () => JSON.parse(JSON.stringify(project)) },
            logger: { error() { } }
        };
        projectsApi.init(runtime, (req, res, next) => next(), () => permission);

        const app = express();
        app.use(projectsApi.app());
        server = await new Promise(resolve => {
            const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        });
    }

    it('removes the free JSON fields of the device and of the tags for a viewer', async () => {
        project = makeProject();
        await startServer(NON_ADMIN_PERMISSION);

        const response = await getJson(server, '/api/project');

        expect(response.statusCode).to.equal(200);
        const device = response.body.devices['dev-1'];
        for (const key of ['headers', 'query', 'readBody', 'loginBody', 'loginHeaders']) {
            expect(device.property[key], key).to.equal(undefined);
        }
        expect(device.property.address).to.equal('http://esp32.local');

        // options as a JSON string: parsed, cleaned and kept as a string
        const stringOptions = device.tags['tag-string'].options;
        expect(typeof stringOptions).to.equal('string');
        const parsed = JSON.parse(stringOptions);
        expect(parsed.write.headers).to.equal(undefined);
        expect(parsed.write.query).to.equal(undefined);
        expect(parsed.write.template).to.equal(undefined);
        expect(parsed.write.method).to.equal('POST');
        expect(parsed.write.path).to.equal('/set');

        // options as an object
        expect(device.tags['tag-object'].options.write.headers).to.equal(undefined);
        expect(device.tags['tag-object'].options.write.path).to.equal('/set');
    });

    it('redacts credentials written in the device connection strings for a viewer', async () => {
        project = {
            devices: {
                'dev-webapi': {
                    id: 'dev-webapi', name: 'api', type: 'WebAPI',
                    property: {
                        address: 'http://apiuser:secret-userinfo@10.0.0.1:8080/api/tags',
                        getTags: 'https://apiuser:p@ss-secret@10.0.0.1/get?x=1',
                        postTags: 'http://10.0.0.1/post?user=a@b',
                        headers: '{"Cookie":"session=secret-cookie"}'
                    },
                    tags: {}
                },
                'dev-mqtt': {
                    id: 'dev-mqtt', name: 'broker', type: 'MQTTclient',
                    property: { address: 'mqtt://mqttuser:secret-mqtt@broker.local:1883' },
                    tags: { t1: { id: 't1', name: 'cam', address: 'rtsp://cam:secret-tag@10.0.0.9/stream' } }
                },
                'dev-odbc': {
                    id: 'dev-odbc', name: 'db', type: 'ODBC',
                    property: { address: 'Driver={PostgreSQL};Server=db.local;Uid=fuxa;Pwd={secret;odbc};Database=x' }
                }
            },
            hmi: {
                views: [{
                    id: 'v1', name: 'main',
                    items: { i1: { id: 'i1', property: { address: 'http://user:visible@cam.local/' } } }
                }]
            }
        };
        await startServer(NON_ADMIN_PERMISSION);

        const response = await getJson(server, '/api/project');

        expect(response.statusCode).to.equal(200);
        const body = JSON.stringify(response.body.devices);
        for (const secret of ['secret-userinfo', 'p@ss-secret', 'secret-mqtt', 'secret-tag', 'secret;odbc', 'secret-cookie']) {
            expect(body, secret).to.not.include(secret);
        }
        const devices = response.body.devices;
        expect(devices['dev-webapi'].property.address).to.equal('http://[REDACTED]@10.0.0.1:8080/api/tags');
        expect(devices['dev-webapi'].property.getTags).to.equal('https://[REDACTED]@10.0.0.1/get?x=1');
        // an @ after the host is not userinfo
        expect(devices['dev-webapi'].property.postTags).to.equal('http://10.0.0.1/post?user=a@b');
        expect(devices['dev-webapi'].property.headers).to.equal(undefined);
        expect(devices['dev-mqtt'].property.address).to.equal('mqtt://[REDACTED]@broker.local:1883');
        expect(devices['dev-odbc'].property.address)
            .to.equal('Driver={PostgreSQL};Server=db.local;Uid=fuxa;Pwd=[REDACTED];Database=x');
        // view addresses are used by the viewer's browser and are kept as configured
        expect(response.body.hmi.views[0].items.i1.property.address).to.equal('http://user:visible@cam.local/');
    });

    it('keeps the free JSON fields for an admin', async () => {
        project = makeProject();
        await startServer(ADMIN_PERMISSION);

        const response = await getJson(server, '/api/project');

        expect(response.statusCode).to.equal(200);
        const device = response.body.devices['dev-1'];
        expect(device.property.headers).to.equal('{"X-Token":"secret-header"}');
        expect(JSON.parse(device.tags['tag-string'].options).write.template)
            .to.equal('{"token":"{token}","value":{value}}');
    });
});

describe('GET /api/project - built-in admin removed or demoted', () => {
    let server;

    before(async () => {
        const chai = await import('chai');
        expect = chai.expect;
    });

    afterEach(done => {
        server.close(done);
    });

    // token of the built-in admin issued before the change: the JWT still says admin/-1,
    // the permission from the current user store (checkGroupsFnc) does not
    async function startServer(permission) {
        const runtime = {
            settings: { secureEnabled: true },
            project: { getProject: async () => makeProject() },
            logger: { error() { } }
        };
        const secureFnc = (req, res, next) => {
            req.userId = 'admin';
            req.userGroups = ADMIN_PERMISSION;
            req.isAuthenticated = true;
            next();
        };
        projectsApi.init(runtime, secureFnc, () => permission);

        const app = express();
        app.use(projectsApi.app());
        server = await new Promise(resolve => {
            const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        });
    }

    for (const [label, permission] of [['removed', null], ['demoted', 0]]) {
        it(`sanitizes the project for a ${label} built-in admin`, async () => {
            await startServer(permission);

            const response = await getJson(server, '/api/project');

            expect(response.statusCode).to.equal(200);
            expect(response.body.devices['dev-1'].property.headers).to.equal(undefined);
        });
    }

    it('keeps the full project for the current built-in admin', async () => {
        await startServer(ADMIN_PERMISSION);

        const response = await getJson(server, '/api/project');

        expect(response.statusCode).to.equal(200);
        expect(response.body.devices['dev-1'].property.headers).to.equal('{"X-Token":"secret-header"}');
    });
});
