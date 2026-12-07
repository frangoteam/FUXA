'use strict';
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const Report = require('../../runtime/jobs/report');

describe('report pdf write failure', function () {
    it('rejects when the reports directory cannot be written', async function () {
        const missingDir = path.join(os.tmpdir(), 'fuxa-missing-reports-dir', String(process.pid), 'nested');
        const runtime = {
            logger: { info() {}, warn() {}, error() {} },
            settings: { reportsDir: missingDir }
        };
        const report = Report.create({
            id: 'r1', name: 'daily', scheduling: 'day',
            docproperty: {},
            content: { items: [{ type: 'text', text: 'hello', align: 'left', size: 10 }] }
        }, runtime);
        const outcome = await Promise.race([
            report.execute(new Date(), true).then(() => 'resolved', err => err),
            new Promise(resolve => setTimeout(() => resolve('hung'), 2000))
        ]);
        assert.notEqual(outcome, 'hung', 'execute() must settle when the PDF cannot be written');
        assert.equal(outcome.code, 'ENOENT');
    });
});
