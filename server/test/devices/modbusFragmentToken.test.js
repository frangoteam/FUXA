'use strict';

const assert = require('assert').strict;
const EventEmitter = require('events');
const Module = require('module');
const sinon = require('sinon');

// Fragmented read mode (property.options = true) groups tags in memory "tokens" of 100 addresses.
// A contiguous range that starts in one token and ends in the next one must still update every tag in it.
describe('Modbus fragmented ranges across 100-address tokens', () => {
    let driver;
    let client;
    let sandbox;

    beforeEach(() => {
        sandbox = sinon.createSandbox();
        client = { readHoldingRegisters: sandbox.stub() };
        delete require.cache[require.resolve('../../runtime/devices/modbus')];
        driver = require('../../runtime/devices/modbus');
        const originalLoad = Module._load;
        sandbox.stub(Module, '_load').callsFake(function (request, parent) {
            if (request === 'modbus-serial' && parent.filename === require.resolve('../../runtime/devices/modbus')) {
                return function MockModbusClient() { return client; };
            }
            return originalLoad.apply(this, arguments);
        });
    });

    afterEach(() => {
        sandbox.restore();
        delete require.cache[require.resolve('../../runtime/devices/modbus')];
    });

    function createDevice(addresses) {
        const tags = {};
        for (const a of addresses) {
            tags[`t${a}`] = { id: `t${a}`, name: `t${a}`, type: 'UInt16', memaddress: '400000', address: String(a) };
        }
        const config = { id: 'modbus-fragment', name: 'Modbus fragment', property: { delay: 1, options: true }, tags };
        const logger = { info: sandbox.spy(), warn: sandbox.spy(), error: sandbox.spy() };
        const device = driver.create(config, logger, new EventEmitter(), null, {});
        device.init(driver.ModbusTypes.TCP);
        device.load(config);
        return device;
    }

    function registers(start, count) {
        const buffer = Buffer.alloc(count * 2);
        for (let i = 0; i < count; i++) buffer.writeUInt16BE(start + i, i * 2);
        return { data: [], buffer };
    }

    it('updates the tags after the token boundary (addresses 7200..7202, offsets 7199..7201)', async () => {
        client.readHoldingRegisters.callsFake((start, count) => Promise.resolve(registers(start, count)));
        const device = createDevice([7200, 7201, 7202]);

        await device._polling();

        sinon.assert.calledOnceWithExactly(client.readHoldingRegisters, 7199, 3);
        assert.equal(device.getValue('t7200').value, 7199);
        assert.equal(device.getValue('t7201').value, 7200);
        assert.equal(device.getValue('t7202').value, 7201);
    });

    it('keeps ranges inside one token unchanged', async () => {
        client.readHoldingRegisters.callsFake((start, count) => Promise.resolve(registers(start, count)));
        const device = createDevice([7101, 7102, 7116]);

        await device._polling();

        sinon.assert.calledWithExactly(client.readHoldingRegisters, 7100, 2);
        sinon.assert.calledWithExactly(client.readHoldingRegisters, 7115, 1);
        assert.equal(device.getValue('t7101').value, 7100);
        assert.equal(device.getValue('t7116').value, 7115);
    });
});
