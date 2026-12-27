'use strict';

const assert = require('assert').strict;
const EventEmitter = require('events');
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
});
