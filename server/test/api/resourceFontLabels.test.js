'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const resourcesApi = require('../../api/resources');

describe('Resource API', () => {
    it('reads font labels from the configured directory and keeps them local to each file', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuxa-resources-'));
        const fontName = `${path.basename(dir)}.ttf`;
        let server;
        try {
            fs.copyFileSync(path.join(__dirname, '../../runtime/jobs/fonts/Roboto-Regular.ttf'), path.join(dir, fontName));
            fs.writeFileSync(path.join(dir, 'z.svg'), '<svg/>');

            resourcesApi.init({
                settings: { resourcesFileDir: dir },
                project: {},
                logger: { error() {} }
            }, (req, res, next) => next(), () => -1);

            server = resourcesApi.app().listen(0, '127.0.0.1');
            await once(server, 'listening');
            const url = `http://127.0.0.1:${server.address().port}/api/resources/resources`;
            const response = await new Promise((resolve, reject) => {
                http.get(url, { agent: false }, resolve).on('error', reject);
            });
            let body = '';
            for await (const chunk of response.setEncoding('utf8')) {
                body += chunk;
            }
            assert.equal(response.statusCode, 200);
            const { groups } = JSON.parse(body);
            const { items } = groups.find(group => group.name === '_resources');
            assert.deepEqual(items.find(item => item.name === fontName), {
                path: `_resources/${fontName}`, name: fontName, label: 'Roboto'
            });
            assert.deepEqual(items.find(item => item.name === 'z.svg'), {
                path: '_resources/z.svg', name: 'z.svg'
            });
        } finally {
            if (server) {
                await new Promise(resolve => server.close(resolve));
            }
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
