'use strict';

const assert = require('assert').strict;
const EventEmitter = require('events');
const Module = require('module');
const sinon = require('sinon');

// Command-only coils and registers answer a read with exception 2 (Illegal Data Address)
describe('Modbus write-only tags', () => {
    let driver;
    let client;
    let logger;
    let sandbox;

    beforeEach(() => {
        sandbox = sinon.createSandbox();
        logger = { info: sandbox.spy(), warn: sandbox.spy(), error: sandbox.spy() };
        client = {
            isOpen: true,
            readCoils: sandbox.stub().callsFake((start, count) => Promise.resolve({
                data: new Array(count).fill(true),
                buffer: Buffer.alloc(Math.ceil(count / 8), 0xff)
            })),
            writeCoil: sandbox.stub().resolves()
        };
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

    function coil(id, address, writeOnly) {
        const tag = { id, name: id, type: 'Bool', memaddress: '000000', address: String(address) };
        return writeOnly ? { ...tag, options: { writeOnly: true } } : tag;
    }

    function createDevice(tags, fragmented) {
        const config = {
            id: 'modbus-write-only',
            name: 'Modbus write only',
            property: { delay: 1, options: fragmented },
            tags: Object.fromEntries(tags.map(tag => [tag.id, tag]))
        };
        const device = driver.create(config, logger, new EventEmitter(), null, {});
        device.init(driver.ModbusTypes.TCP);
        device.load(config);
        return device;
    }

    for (const fragmented of [false, true]) {
        it(`leaves them out of the polling, fragmented ${fragmented}`, async () => {
            const device = createDevice([coil('run', 70), coil('fault', 71), coil('start', 73, true), coil('stop', 76, true)], fragmented);

            await device._polling();

            sinon.assert.calledOnceWithExactly(client.readCoils, 69, 2);
            assert.equal(device.getValue('run').value, 1);
            assert.equal(device.getValue('fault').value, 1);
            assert.equal(device.getValue('start'), null);
        });
    }

    it('splits the range around them in fragmented mode', async () => {
        const device = createDevice([coil('before', 72), coil('start', 73, true), coil('after', 74)], true);

        await device._polling();

        sinon.assert.calledTwice(client.readCoils);
        sinon.assert.calledWithExactly(client.readCoils, 71, 1);
        sinon.assert.calledWithExactly(client.readCoils, 73, 1);
    });

    it('still writes them', async () => {
        const device = createDevice([coil('start', 73, true)]);

        assert.equal(await device.setValue('start', 1), true);

        sinon.assert.calledOnce(client.writeCoil);
        assert.equal(client.writeCoil.firstCall.args[0], 72);
        assert.deepEqual(device.getTagProperty('start'), { id: 'start', name: 'start', type: 'Bool', format: undefined });
    });

    it('keeps a polled tag with the same address', async () => {
        const device = createDevice([coil('start', 73, true), coil('started', 73)]);

        await device._polling();

        sinon.assert.calledOnceWithExactly(client.readCoils, 72, 1);
        assert.equal(device.getValue('started').value, 1);
        assert.equal(device.getValue('start'), null);
    });

    it('keeps a device with only write-only tags alive while it is connected', async () => {
        const device = createDevice([coil('start', 73, true)]);

        client.isOpen = false;
        await device._polling();
        assert.equal(device.lastReadTimestamp(), undefined);

        client.isOpen = true;
        await device._polling();
        sinon.assert.notCalled(client.readCoils);
        assert.ok(device.lastReadTimestamp() > 0);
    });
});
