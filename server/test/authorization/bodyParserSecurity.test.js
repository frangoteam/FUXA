'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const express = require('express');
const bodyParser = require('body-parser');
const api = require('../../api');

describe('Security - API body parser', () => {
    let expect;
    let server;
    let port;
    let parsed;

    function post(body, headers) {
        return new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1', port, path: '/api/echo', method: 'POST',
                headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': body.length }, headers)
            }, (res) => {
                res.resume();
                res.on('end', () => resolve(res.statusCode));
            });
            req.on('error', reject);
            req.end(body);
        });
    }

    before(async () => {
        const chai = await import('chai');
        expect = chai.expect;
        const app = express();
        app.use(bodyParser.json(api._bodyParserOptions('1mb')));
        app.post('/api/echo', (req, res) => { parsed = req.body; res.status(200).end(); });
        app.use((err, req, res, next) => res.status(err.status || 500).end());
        await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
        port = server.address().port;
    });

    after(() => new Promise((resolve) => server.close(resolve)));

    it('refuses gzip and deflate request bodies without inflating them', async () => {
        // ~8 MB of JSON in a few KB: would exceed the 1mb limit only after inflation.
        const json = Buffer.from('[' + '0,'.repeat(4 * 1024 * 1024) + '0]');
        parsed = undefined;
        expect(await post(zlib.gzipSync(json), { 'Content-Encoding': 'gzip' })).to.equal(415);
        expect(await post(zlib.deflateSync(json), { 'Content-Encoding': 'deflate' })).to.equal(415);
        expect(parsed).to.equal(undefined);
    });

    it('still parses plain JSON bodies', async () => {
        expect(await post(Buffer.from('{"a":1}'))).to.equal(200);
        expect(parsed).to.deep.equal({ a: 1 });
    });

    it('uses these options for both parsers and parses bodies after the rate limiters', () => {
        const source = fs.readFileSync(path.join(__dirname, '../../api/index.js'), 'utf8');
        const jsonIndex = source.indexOf('bodyParser.json(bodyParserOptions(');
        const urlencodedIndex = source.indexOf('bodyParser.urlencoded(Object.assign(bodyParserOptions(');
        expect(jsonIndex).to.be.greaterThan(-1);
        expect(urlencodedIndex).to.be.greaterThan(-1);
        expect(source.match(/bodyParser\.(json|urlencoded)\(/g)).to.have.length(2);
        expect(jsonIndex).to.be.greaterThan(source.indexOf('apiApp.use(limiter)'));
        expect(jsonIndex).to.be.lessThan(source.indexOf('apiApp.use(prjApi.app())'));
    });
});
