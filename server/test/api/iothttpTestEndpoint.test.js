'use strict';

// Temporary end-to-end check of the deviceId path of POST /api/iothttp/test.
const http = require('http');
const express = require('express');
const sinon = require('sinon');
const axios = require('axios');

const projectsApi = require('../../api/projects');
const iothttp = require('../../runtime/devices/iothttp');

let expect;

function postJson(server, path, payload) {
    return new Promise((resolve, reject) => {
        const body = payload === undefined ? '' : JSON.stringify(payload);
        const req = http.request({
            host: '127.0.0.1', port: server.address().port, method: 'POST', path,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => resolve({ statusCode: res.statusCode, body: text ? JSON.parse(text) : null }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

describe('IoTHTTP test endpoint - security by deviceId', () => {
    let server;
    let getDeviceProperty;

    before(async () => { expect = (await import('chai')).expect; });

    beforeEach(async () => {
        // The other IoTHTTP suites reload the driver with a fake axios and delete its
        // cache entry. The route requires the driver lazily, so reload it here to make
        // sure it binds the shared axios module that our stub replaces.
        delete require.cache[require.resolve('../../runtime/devices/iothttp')];
        getDeviceProperty = sinon.stub();
        const runtime = {
            settings: {},
            project: { getDeviceProperty },
            logger: { error() {} }
        };
        projectsApi.init(runtime, (req, res, next) => next(), () => -1);
        const app = express();
        app.use(express.json({ limit: '1mb' }));
        app.use(projectsApi.app());
        server = await new Promise(resolve => {
            const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        });
    });

    afterEach(done => { sinon.restore(); server.close(done); });

    it('reads the credentials of the device security, ignoring the body', async () => {
        getDeviceProperty.resolves({ name: 'dev-1', value: JSON.stringify({ token: 'stored-token' }) });
        sinon.stub(axios, 'request').resolves({ status: 200, headers: {}, data: { value: 7 } });

        const response = await postJson(server, '/api/iothttp/test', {
            deviceId: 'dev-1',
            property: { address: 'http://device.local', authMode: 'bearer', authToken: 'body-token' },
            tag: { address: '/status', memaddress: 'value' }
        });

        expect(response.statusCode).to.equal(200);
        expect(response.body.ok).to.equal(true);
        expect(response.body.value).to.equal(7);
        const config = axios.request.firstCall.args[0];
        expect(config.headers.Authorization).to.equal('Bearer stored-token');
        expect(getDeviceProperty.calledWith({ query: 'security', name: 'dev-1' })).to.equal(true);
    });

    it('logs in with the credentials of the device security', async () => {
        getDeviceProperty.resolves({ name: 'dev-1', value: JSON.stringify({ uid: 'fuxa', pwd: 'secret' }) });
        sinon.stub(axios, 'request').callsFake(async (config) => {
            if (config.url.endsWith('/auth')) return { status: 200, headers: {}, data: { access_token: 'login-token' } };
            return { status: 200, headers: {}, data: { value: 9 } };
        });

        const response = await postJson(server, '/api/iothttp/test', {
            deviceId: 'dev-1',
            property: { address: 'http://device.local', authMode: 'login', loginUrl: '/auth', tokenPath: 'access_token' },
            tag: { address: '/status', memaddress: 'value' }
        });

        expect(response.statusCode).to.equal(200);
        expect(response.body.ok).to.equal(true);
        expect(response.body.value).to.equal(9);
        expect(axios.request.callCount).to.equal(2);
        expect(axios.request.secondCall.args[0].headers.Authorization).to.equal('Bearer login-token');
    });

    it('answers with a 500 and a message when the security storage rejects without an error', async () => {
        // runtime.project.getDeviceProperty rejects without an argument on storage errors
        getDeviceProperty.callsFake(() => Promise.reject());

        const response = await postJson(server, '/api/iothttp/test', {
            deviceId: 'dev-1',
            property: { address: 'http://device.local' },
            tag: { address: '/status' }
        });

        expect(response.statusCode).to.equal(500);
        expect(response.body).to.deep.equal({ ok: false, error: 'unexpected_error' });
    });
});
