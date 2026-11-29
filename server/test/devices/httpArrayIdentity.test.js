'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const driver = require('../../runtime/devices/httprequest');

describe('WebAPI JSON array identity', function () {
    it('keeps selected objects mapped by identifier when response order changes', async function () {
        const responses = [
            [
                { name: 'AI-Humi', value: 61.8 },
                { name: 'AI-Flow', value: 190 }
            ],
            [
                { name: 'AI-Flow', value: 190 },
                { name: 'AI-Humi', value: 61.8 }
            ]
        ];
        let request = 0;
        const server = http.createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(responses[Math.min(request++, responses.length - 1)]));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

        const data = {
            id: 'device',
            name: 'Device',
            polling: 1000,
            property: { address: `http://127.0.0.1:${server.address().port}/values` },
            tags: {
                humidity: {
                    id: 'humidity', name: 'Humidity sensor', address: '[0]:name', memaddress: '[0]:value',
                    options: { selid: 'name', selval: 'value', selkey: 'AI-Humi' }, type: 'number'
                },
                flow: {
                    id: 'flow', name: 'AI-Flow', address: '[1]:name', memaddress: '[1]:value',
                    options: { selid: 'name', selval: 'value' }, type: 'number'
                }
            }
        };
        const errors = [];
        const client = driver.create(data, {
            info() {}, warn() {}, error(message) { errors.push(message); }
        }, new EventEmitter());

        try {
            client.load(data);
            await client.connect();
            await client.polling();
            assert.equal(client.getValue('humidity')?.value, 61.8);
            assert.equal(client.getValue('flow')?.value, 190);

            await client.polling();
            assert.equal(client.getValue('humidity')?.value, 61.8);
            assert.equal(client.getValue('flow')?.value, 190);
            assert.deepEqual(errors, []);
        } finally {
            await client.disconnect();
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    });

    it('finds a numeric identifier after nested arrays shrink and reorder', async function () {
        const responses = [
            { groups: [{ items: [
                { code: 4, reading: 40 },
                { code: 8, reading: 80 },
                { code: 0, reading: 5 }
            ] }] },
            { groups: [{ items: [
                { code: 0, reading: 7 },
                { code: 4, reading: 40 }
            ] }] }
        ];
        let request = 0;
        const server = http.createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(responses[Math.min(request++, responses.length - 1)]));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

        const data = {
            id: 'device',
            name: 'Device',
            polling: 1000,
            property: { address: `http://127.0.0.1:${server.address().port}/values` },
            tags: {
                zero: {
                    id: 'zero', name: 'Renamed zero sensor',
                    address: 'groups:[0]:items:[2]:code',
                    memaddress: 'groups:[0]:items:[2]:reading',
                    options: { selid: 'code', selval: 'reading', selkey: 0 },
                    type: 'number'
                }
            }
        };
        const client = driver.create(data, { info() {}, warn() {}, error() {} }, new EventEmitter());

        try {
            client.load(data);
            await client.connect();
            await client.polling();
            assert.equal(client.getValue('zero')?.value, 5);

            await client.polling();
            assert.equal(client.getValue('zero')?.value, 7);
        } finally {
            await client.disconnect();
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    });

    const runPolls = async (responses, tags, checks, logger = { info() {}, warn() {}, error() {} }) => {
        let request = 0;
        const server = http.createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(responses[Math.min(request++, responses.length - 1)]));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const data = {
            id: 'device', name: 'Device', polling: 1000,
            property: { address: `http://127.0.0.1:${server.address().port}/values` },
            tags
        };
        const client = driver.create(data, logger, new EventEmitter());
        try {
            client.load(data);
            await client.connect();
            for (const check of checks) {
                await client.polling();
                check(client);
            }
        } finally {
            await client.disconnect();
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
    };

    it('keeps outer array positions when the same identifier is in several groups', async function () {
        await runPolls([
            { groups: [{ items: [{ code: 1, reading: 10 }] }, { items: [{ code: 1, reading: 20 }] }] },
            { groups: [{ items: [{ code: 2, reading: 0 }, { code: 1, reading: 11 }] }, { items: [{ code: 3, reading: 0 }, { code: 1, reading: 21 }] }] }
        ], {
            g1: {
                id: 'g1', name: 'Group 1 code 1',
                address: 'groups:[1]:items:[0]:code', memaddress: 'groups:[1]:items:[0]:reading',
                options: { selid: 'code', selval: 'reading', selkey: 1 }, type: 'number'
            }
        }, [
            client => assert.equal(client.getValue('g1')?.value, 20),
            client => assert.equal(client.getValue('g1')?.value, 21)
        ]);
    });

    it('does not fall back to the array position when a legacy identity is not found', async function () {
        const warnings = [];
        await runPolls([
            [{ name: 'AI-Humi', value: 61.8 }, { name: 'AI-Flow', value: 190 }],
            [{ name: 'AI-Flow', value: 190 }, { name: 'AI-Humi', value: 61.8 }]
        ], {
            humidity: {
                id: 'humidity', name: 'Renamed humidity', address: '[0]:name', memaddress: '[0]:value',
                options: { selid: 'name', selval: 'value' }, type: 'number'
            }
        }, [
            client => assert.equal(client.getValue('humidity')?.value, undefined),
            client => assert.equal(client.getValue('humidity')?.value, undefined)
        ], { info() {}, warn(message) { warnings.push(message); }, error() {} });
        assert.equal(warnings.length, 1);
    });

    it('distinguishes numeric and string identifiers for tags with selkey', async function () {
        await runPolls([
            [{ id: 1, value: 10 }, { id: '1', value: 20 }],
            [{ id: '1', value: 21 }, { id: 1, value: 11 }]
        ], {
            num: {
                id: 'num', name: 'Number one', address: '[0]:id', memaddress: '[0]:value',
                options: { selid: 'id', selval: 'value', selkey: 1 }, type: 'number'
            },
            str: {
                id: 'str', name: 'String one', address: '[1]:id', memaddress: '[1]:value',
                options: { selid: 'id', selval: 'value', selkey: '1' }, type: 'number'
            }
        }, [
            client => { assert.equal(client.getValue('num')?.value, 10); assert.equal(client.getValue('str')?.value, 20); },
            client => { assert.equal(client.getValue('num')?.value, 11); assert.equal(client.getValue('str')?.value, 21); }
        ]);
    });

    it('matches legacy tag names against numeric identifiers', async function () {
        await runPolls([
            [{ code: 4, value: 40 }, { code: 8, value: 80 }],
            [{ code: 8, value: 81 }, { code: 4, value: 41 }]
        ], {
            four: {
                id: 'four', name: '4', address: '[0]:code', memaddress: '[0]:value',
                options: { selid: 'code', selval: 'value' }, type: 'number'
            }
        }, [
            client => assert.equal(client.getValue('four')?.value, 40),
            client => assert.equal(client.getValue('four')?.value, 41)
        ]);
    });
});
