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
