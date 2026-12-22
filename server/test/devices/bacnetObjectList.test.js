'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');
const sinon = require('sinon');
const utils = require('../../runtime/utils');

describe('BACnet object-list discovery', function () {
    let sandbox, client, device;

    beforeEach(async function () {
        sandbox = sinon.createSandbox();
        client = new EventEmitter();
        client.close = sandbox.spy();
        client.whoIs = () => client.emit('iAm', {
            payload: { deviceId: 321 },
            header: { sender: { address: '127.0.0.2' } }
        });
        client.readProperty = sandbox.stub().callsFake((address, object, property, options, callback) => {
            if (typeof options === 'function') {
                callback = options;
                options = undefined;
            }
            if (property === 76) {
                if (!options) {
                    if (client.completeObjectList) {
                        callback(null, { values: client.completeObjectList });
                    } else {
                        callback(new Error('BacnetAbort: segmentation not supported'));
                    }
                } else if (options.arrayIndex === 0) {
                    callback(null, { values: [{ value: 3 }] });
                } else {
                    callback(null, { values: [{ value: {
                        type: options.arrayIndex - 1,
                        instance: 100 + options.arrayIndex
                    } }] });
                }
            } else if (property === 77) {
                callback(null, { values: [{ value: `Object ${object.instance}` }] });
            } else {
                callback(new Error(`unexpected property ${property}`));
            }
        });

        function ControlledBacnet() { return client; }
        ControlledBacnet.enum = {
            ApplicationTag: { NULL: 0, REAL: 4, ENUMERATED: 9, ERROR: 105 },
            ObjectType: {
                ANALOG_INPUT: 0, ANALOG_OUTPUT: 1, ANALOG_VALUE: 2,
                BINARY_INPUT: 3, BINARY_OUTPUT: 4, BINARY_VALUE: 5, DEVICE: 8
            },
            PropertyIdentifier: { OBJECT_LIST: 76, OBJECT_NAME: 77, PRESENT_VALUE: 85 }
        };

        const filename = require.resolve('../../runtime/devices/bacnet');
        delete require.cache[filename];
        const originalLoad = Module._load;
        sandbox.stub(Module, '_load').callsFake(function (request, parent) {
            if (request === 'node-bacnet' && parent.filename === filename) return ControlledBacnet;
            return originalLoad.apply(this, arguments);
        });
        sandbox.stub(utils, 'getNetworkInterfaces').returns(['127.0.0.1']);
        sandbox.stub(console, 'log');
        const driver = require(filename);
        device = driver.create({
            name: 'BACnet discovery',
            property: { address: '127.0.0.1' },
            tags: {}
        }, { info: sandbox.spy(), warn: sandbox.spy(), error: sandbox.spy() }, new EventEmitter());
        await device.connect();
    });

    afterEach(async function () {
        try { if (device) await device.disconnect(); }
        finally {
            sandbox.restore();
            delete require.cache[require.resolve('../../runtime/devices/bacnet')];
        }
    });

    it('falls back to indexed reads when the complete object list exceeds one APDU', async function () {
        const objects = await device.browse({ id: 321 });

        assert.deepEqual(objects, [
            { type: 0, instance: 101, parent: 321, id: '0-101', name: 'Object 101', class: 'Variable' },
            { type: 1, instance: 102, parent: 321, id: '1-102', name: 'Object 102', class: 'Variable' },
            { type: 2, instance: 103, parent: 321, id: '2-103', name: 'Object 103', class: 'Variable' }
        ]);
        assert.deepEqual(
            client.readProperty.getCalls().filter(call => call.args[2] === 76)
                .map(call => call.args[3] && call.args[3].arrayIndex),
            [undefined, 0, 1, 2, 3]
        );
    });

    it('keeps the single-request path when the device returns a complete object list', async function () {
        client.completeObjectList = [
            { value: { type: 8, instance: 321 } },
            { value: { type: 2, instance: 207 } }
        ];

        assert.deepEqual(await device.browse({ id: 321 }), [
            { type: 2, instance: 207, parent: 321, id: '2-207', name: 'Object 207', class: 'Variable' }
        ]);
        assert.deepEqual(
            client.readProperty.getCalls().filter(call => call.args[2] === 76)
                .map(call => call.args[3] && call.args[3].arrayIndex),
            [undefined]
        );
    });

    describe('tag polling', function () {
        for (const count of [0, 1, 20, 40, 220]) {
            it(`reads ${count} tags without an extra batch`, async function () {
                const clock = sandbox.useFakeTimers();
                const requests = Array.from({ length: count }, (_, id) => id);
                client.readPropertyMultiple = sandbox.stub().callsFake((address, batch, callback) => {
                    callback(null, { values: batch });
                });
                const poll = device.apiFunctionWrapper('127.0.0.2', requests);
                await clock.runAllAsync();
                const result = await poll;
                assert.equal(clock.now, 0);
                assert.equal(client.readPropertyMultiple.callCount, Math.ceil(count / 20));
                assert.deepEqual(result.values, requests);
            });
        }

        it('polls each device in order as soon as the previous batch replies', async function () {
            client.emit('iAm', { payload: { deviceId: 322 }, header: { sender: { address: '127.0.0.3' } } });
            const clock = sandbox.useFakeTimers();
            const tags = Array.from({ length: 41 }, (_, id) => ({ id, memaddress: '321', address: `0-${id}` }));
            tags.push({ id: 41, memaddress: '322', address: '0-41' });
            device.load({ tags });
            const starts = [];
            client.readPropertyMultiple = (address, requests, callback) => {
                starts.push([clock.now, address, requests.length]);
                const values = requests.map(({ objectId }) => ({
                    objectId, values: [{ id: 85, value: [{ value: Number(objectId.instance) }] }]
                }));
                setTimeout(() => callback(null, { values }), 10);
            };

            const poll = device.polling();
            await clock.runAllAsync();
            await poll;
            assert.deepEqual(starts, [[0, '127.0.0.2', 20], [10, '127.0.0.2', 20],
                [20, '127.0.0.2', 1], [30, '127.0.0.3', 1]]);
            assert.deepEqual(tags.map(tag => device.getValue(tag.id).value), tags.map(tag => tag.id));
        });

        it('passes an invalid reply back to polling without partial values', async function () {
            client.readPropertyMultiple = sandbox.stub();
            client.readPropertyMultiple.onFirstCall().callsArgWith(2, null, { values: [1] });
            client.readPropertyMultiple.onSecondCall().callsArgWith(2, null, {});
            assert.deepEqual(await device.apiFunctionWrapper('127.0.0.2', Array(21)), {});
        });

        it('rejects an aborted batch without requesting the remaining tags', async function () {
            client.readPropertyMultiple = sandbox.stub();
            client.readPropertyMultiple.onFirstCall().callsArgWith(2, null, { values: [] });
            client.readPropertyMultiple.onSecondCall().callsArgWith(2, new Error('BacnetAbort - Reason:2'));
            await assert.rejects(device.apiFunctionWrapper('127.0.0.2', Array(41)), /BacnetAbort/);
            assert.equal(client.readPropertyMultiple.callCount, 2);
        });
    });
});
