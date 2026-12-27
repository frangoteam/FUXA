'use strict';

const assert = require('assert').strict;
const EventEmitter = require('events');
const http = require('http');
const Module = require('module');
const sinon = require('sinon');

const deviceUtils = require('../../runtime/devices/device-utils');

describe('DAQ "save if changed" is decided after deadband', () => {
    describe('deviceUtils.tagValueUpdate', () => {
        function daqTag(rawValue, tagref, extra = {}) {
            return { id: 't1', rawValue, tagref, daq: { enabled: true, changed: true, lastDaqSaved: 1 }, ...extra };
        }

        it('saves only the readings that leave the deadband', async () => {
            const tagref = { type: 'Float', deadband: { value: 1 } };
            let old = 20;
            const saved = [];
            for (const raw of [20.1, 19.9, 20.2, 22]) {
                const tag = daqTag(raw, tagref, { changed: true });
                await deviceUtils.tagValueUpdate(tag, old);
                saved.push(deviceUtils.tagDaqToSave(tag, 1000));
                old = tag.value;
            }
            assert.deepEqual(saved, [false, false, false, true]);
            assert.equal(old, 22);
        });

        it('saves every change when there is no deadband', async () => {
            const tagref = { type: 'Float' };
            let old = 20;
            const saved = [];
            for (const raw of [20.1, 20.1, 19.9, 22]) {
                const tag = daqTag(raw, tagref, { changed: true });
                const value = await deviceUtils.tagValueUpdate(tag, old);
                assert.equal(value, tag.value);
                saved.push(deviceUtils.tagDaqToSave(tag, 1000));
                old = tag.value;
            }
            assert.deepEqual(saved, [true, false, true, true]);
        });

        it('flags the first reading (no old value) as changed', async () => {
            const tag = daqTag(5, { type: 'Float', deadband: { value: 1 } }, { changed: false });
            await deviceUtils.tagValueUpdate(tag, null);
            assert.equal(tag.value, 5);
            assert.equal(tag.changed, true);
            assert.equal(deviceUtils.tagDaqToSave(tag, 1000), true);
        });

        it('keeps the raw changed flag for array values', async () => {
            const tagref = { type: 'Array' };
            const same = daqTag([1, 2], tagref, { changed: false });
            await deviceUtils.tagValueUpdate(same, [1, 2]);
            assert.deepEqual(same.value, [1, 2]);
            assert.equal(same.changed, false);
            const other = daqTag([1, 3], tagref, { changed: true });
            await deviceUtils.tagValueUpdate(other, [1, 2]);
            assert.equal(other.changed, true);
            assert.equal(deviceUtils.tagDaqToSave(other, 1000), true);
        });

        it('uses the given tag definition and runtime when not stored in tagref', async () => {
            const tag = { id: 't1', rawValue: 20.4, changed: true, daq: { enabled: true, changed: true, lastDaqSaved: 1 } };
            await deviceUtils.tagValueUpdate(tag, 20, undefined, { type: 'Float', deadband: { value: 1 } });
            assert.equal(tag.value, 20);
            assert.equal(tag.changed, false);
        });
    });

    describe('modbus driver', () => {
        let sandbox;
        let client;
        let daq;
        let device;

        beforeEach(() => {
            sandbox = sinon.createSandbox();
            client = { readHoldingRegisters: sandbox.stub() };
            sandbox.stub(console, 'error');
            const modbusPath = require.resolve('../../runtime/devices/modbus');
            delete require.cache[modbusPath];
            const originalLoad = Module._load;
            sandbox.stub(Module, '_load').callsFake(function (request, parent) {
                if (request === 'modbus-serial' && parent.filename === modbusPath) {
                    return function MockModbusClient() { return client; };
                }
                return originalLoad.apply(this, arguments);
            });
            const driver = require(modbusPath);
            const logger = { info: sandbox.spy(), warn: sandbox.spy(), error: sandbox.spy() };
            const config = {
                id: 'modbus-daq',
                name: 'Modbus DAQ',
                property: { delay: 1 },
                tags: {
                    tag1: {
                        name: 'Tag 1', type: 'UInt16', memaddress: '400000', address: '1', divisor: 10,
                        daq: { enabled: true, changed: true, lastDaqSaved: 1 }, deadband: { value: 1 }
                    }
                }
            };
            device = driver.create(config, logger, new EventEmitter(), null, {});
            device.init(driver.ModbusTypes.TCP);
            device.load(config);
            daq = sandbox.spy();
            device.bindAddDaq(daq);
        });

        afterEach(() => {
            sandbox.restore();
            delete require.cache[require.resolve('../../runtime/devices/modbus')];
        });

        async function read(rawRegister) {
            const buffer = Buffer.alloc(2);
            buffer.writeUInt16BE(rawRegister);
            client.readHoldingRegisters.resolves({ data: true, buffer });
            await device._polling();
        }

        it('does not save noise below the deadband', async () => {
            await read(200); // no previous value: saved as changed
            assert.equal(daq.callCount, 1);
            for (const raw of [201, 199, 202]) {
                await read(raw);
            }
            assert.equal(daq.callCount, 1);
            await read(220);
            assert.equal(daq.callCount, 2);
            assert.equal(Object.values(daq.lastCall.args[0])[0].value, 22);
        });
    });
    describe('bacnet driver', () => {
        let sandbox;
        let client;
        let device;
        let daqToSave;

        beforeEach(async () => {
            sandbox = sinon.createSandbox();
            client = new EventEmitter();
            client.close = sandbox.spy();
            client.readPropertyMultiple = sandbox.stub();
            client.whoIs = () => client.emit('iAm', {
                payload: { deviceId: 123 }, header: { sender: { address: '127.0.0.2' } }
            });
            function ControlledBacnet() { return client; }
            ControlledBacnet.enum = {
                ApplicationTag: { NULL: 0, REAL: 4, ENUMERATED: 9, ERROR: 21 },
                ObjectType: { ANALOG_INPUT: 0, ANALOG_OUTPUT: 1, ANALOG_VALUE: 2,
                    BINARY_INPUT: 3, BINARY_OUTPUT: 4, BINARY_VALUE: 5 },
                PropertyIdentifier: { PRESENT_VALUE: 85 }
            };
            const filename = require.resolve('../../runtime/devices/bacnet');
            delete require.cache[filename];
            const originalLoad = Module._load;
            sandbox.stub(Module, '_load').callsFake(function (request, parent) {
                if (request === 'node-bacnet' && parent.filename === filename) return ControlledBacnet;
                return originalLoad.apply(this, arguments);
            });
            sandbox.stub(require('../../runtime/utils'), 'getNetworkInterfaces').returns(['127.0.0.1']);
            sandbox.stub(console, 'log');
            sandbox.stub(console, 'error');
            daqToSave = sandbox.spy(deviceUtils, 'tagDaqToSave');
            const logger = { info: sandbox.spy(), warn: sandbox.spy(), error: sandbox.spy() };
            const config = { id: 'bacnet-daq', name: 'BACnet DAQ', property: { address: '127.0.0.1' }, tags: {
                analog: {
                    id: 'analog', name: 'Analog', address: '2-7', memaddress: '123',
                    daq: { enabled: true, changed: true, lastDaqSaved: 1 }, deadband: { value: 1 }
                }
            } };
            device = require(filename).create(config, logger, new EventEmitter());
            device.load(config);
            device.bindAddDaq(sandbox.spy());
            await device.connect();
        });

        afterEach(async () => {
            try { await device.disconnect(); } finally {
                sandbox.restore();
                delete require.cache[require.resolve('../../runtime/devices/bacnet')];
            }
        });

        async function read(rawValue) {
            client.readPropertyMultiple.callsFake((address, request, callback) => callback(null, {
                values: [{ objectId: { type: 2, instance: 7 }, values: [{ id: 85, value: [{ type: 4, value: rawValue }] }] }]
            }));
            await device.polling();
        }

        it('does not save noise below the deadband', async () => {
            await read(20);
            assert.equal(daqToSave.lastCall.returnValue, true);
            await read(20.1);
            assert.equal(daqToSave.lastCall.returnValue, false);
            assert.equal(device.getValue('analog').value, 20);
            await read(22);
            assert.equal(daqToSave.lastCall.returnValue, true);
            assert.equal(device.getValue('analog').value, 22);
        });
    });

    describe('httprequest driver', () => {
        it('does not save noise below the deadband', async () => {
            const driver = require('../../runtime/devices/httprequest');
            let body = { temperature: 20 };
            const server = http.createServer((req, res) => {
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify(body));
            });
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            const config = {
                id: 'http-daq', name: 'Http DAQ', polling: 1000,
                property: { address: `http://127.0.0.1:${server.address().port}/values` },
                tags: {
                    tag0: {
                        id: 'tag0', name: 'Tag 0', address: 'temperature', type: 'number',
                        daq: { enabled: true, changed: true, lastDaqSaved: 1 }, deadband: { value: 1 }
                    }
                }
            };
            const daq = sinon.spy();
            const client = driver.create(config, { info() {}, warn() {}, error() {} }, new EventEmitter());
            try {
                client.bindAddDaq(daq);
                client.load(config);
                await client.connect();
                await client.polling();
                assert.equal(daq.callCount, 1);
                for (const temperature of [20.1, 19.9, 20.2]) {
                    body = { temperature };
                    await client.polling();
                }
                assert.equal(daq.callCount, 1);
                assert.equal(client.getValue('tag0').value, 20);
                body = { temperature: 22 };
                await client.polling();
                assert.equal(daq.callCount, 2);
                assert.equal(client.getValue('tag0').value, 22);
            } finally {
                await client.disconnect();
                server.closeAllConnections();
                await new Promise(resolve => server.close(resolve));
            }
        });
    });
});
