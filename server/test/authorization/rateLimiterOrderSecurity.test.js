'use strict';

const fs = require('fs');
const path = require('path');

describe('Security - API rate limiter ordering', () => {
    let expect;

    before(async () => {
        const chai = await import('chai');
        expect = chai.expect;
    });

    it('registers the rate limiter before API sub-routers', () => {
        const source = fs.readFileSync(path.join(__dirname, '../../api/index.js'), 'utf8');
        const limiterIndex = source.indexOf('apiApp.use(limiter)');
        const authLimiterIndex = source.indexOf('apiApp.use(authLimiter)');

        expect(limiterIndex).to.be.greaterThan(-1);
        expect(authLimiterIndex).to.be.greaterThan(-1);
        for (const marker of [
            'apiApp.use(prjApi.app())',
            'apiApp.use(usersApi.app())',
            'apiApp.use(authApi.app())',
            'apiApp.use(commandApi.app())',
            'apiApp.use(apiKeysApi.app())'
        ]) {
            expect(source.indexOf(marker), marker).to.be.greaterThan(limiterIndex);
        }
        expect(source.indexOf('apiApp.use(authApi.app())')).to.be.greaterThan(authLimiterIndex);
    });
});

describe('Security - auth rate limiter path variants', () => {
    const express = require('express');
    const rateLimit = require('express-rate-limit');
    const http = require('http');
    const api = require('../../api');

    let expect;
    let server;
    let port;

    function post(reqPath) {
        return new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'POST' }, (res) => {
                res.resume();
                res.on('end', () => resolve(res.statusCode));
            });
            req.on('error', reject);
            req.end();
        });
    }

    before(async () => {
        const chai = await import('chai');
        expect = chai.expect;
        const app = express();
        app.use(rateLimit({ windowMs: 60000, max: 3, skip: (req) => !api._isAuthLimitedPath(req.path) }));
        app.post('/api/signin', (req, res) => res.status(401).end());
        app.post('/api/refresh', (req, res) => res.status(204).end());
        app.post('/api/other', (req, res) => res.status(200).end());
        await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
        port = server.address().port;
    });

    after(() => new Promise((resolve) => server.close(resolve)));

    it('recognizes the case and trailing-slash variants Express routes to the handlers', () => {
        for (const p of ['/api/signin', '/api/signin/', '/API/SIGNIN', '/Api/SignIn/', '/api/refresh', '/API/Refresh/']) {
            expect(api._isAuthLimitedPath(p), p).to.equal(true);
        }
        for (const p of ['/api/signinx', '/api/sign', '/api/other', '', undefined]) {
            expect(api._isAuthLimitedPath(p), String(p)).to.equal(false);
        }
    });

    it('counts variants in the same window, so they are blocked once the limit is reached', async () => {
        const statuses = [];
        for (const p of ['/api/signin', '/api/signin/', '/API/SIGNIN', '/Api/SignIn', '/api/signin/', '/API/REFRESH/']) {
            statuses.push(await post(p));
        }
        expect(statuses).to.deep.equal([401, 401, 401, 429, 429, 429]);
        expect(await post('/api/other')).to.equal(200);
    });
});
