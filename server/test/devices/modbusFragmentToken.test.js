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
        return createDeviceWithTags(addresses.map(a => [`t${a}`, a, 'UInt16']));
    }

    function createDeviceWithTags(list) {
        const tags = {};
        for (const [id, address, type] of list) {
            tags[id] = { id, name: id, type, memaddress: '400000', address: String(address) };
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

    // Tags of different type can share the same registers: the range must be read up to the end
    // of the widest one, a shorter read fails for all the tags of the range.
    for (const [where, first] of [['inside one token', 7150], ['across the token boundary', 7200]]) {
        it(`reads the whole wide tag when a smaller tag overlaps it, ${where}`, async () => {
            client.readHoldingRegisters.callsFake((start, count) => Promise.resolve(registers(start, count)));
            const device = createDeviceWithTags([
                ['before', first, 'UInt16'],
                ['wide', first + 1, 'Float64'],
                ['inner', first + 2, 'UInt16']
            ]);

            await device._polling();

            sinon.assert.calledOnceWithExactly(client.readHoldingRegisters, first - 1, 5);
            assert.equal(device.getValue('before').value, first - 1);
            assert.equal(device.getValue('wide').value, registers(first, 4).buffer.readDoubleBE(0));
            assert.equal(device.getValue('inner').value, first + 1);
        });
    }

    it('reads the widest type when tags of different type have the same address', async () => {
        client.readHoldingRegisters.callsFake((start, count) => Promise.resolve(registers(start, count)));
        const device = createDeviceWithTags([['wide', 7150, 'UInt32'], ['small', 7150, 'UInt16']]);

        await device._polling();

        sinon.assert.calledOnceWithExactly(client.readHoldingRegisters, 7149, 2);
        assert.equal(device.getValue('wide').value, registers(7149, 2).buffer.readUInt32BE(0));
    });
});
