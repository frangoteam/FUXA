'use strict';

const assert = require('assert').strict;
const EventEmitter = require('events');
const Module = require('module');
const sinon = require('sinon');

const datatypes = require('../../runtime/devices/modbus/datatypes');

describe('Modbus read results', () => {
    let driver;
    let client;
    let logger;
    let sandbox;

    beforeEach(() => {
        sandbox = sinon.createSandbox();
        client = {
            readCoils: sandbox.stub().resolves({ data: true, buffer: Buffer.alloc(2) }),
            readDiscreteInputs: sandbox.stub().resolves({ data: true, buffer: Buffer.alloc(2) }),
            readInputRegisters: sandbox.stub().resolves({ data: true, buffer: Buffer.alloc(2) }),
            readHoldingRegisters: sandbox.stub().resolves({ data: true, buffer: Buffer.alloc(2) })
        };
        logger = { info: sandbox.spy(), warn: sandbox.spy(), error: sandbox.spy() };
        sandbox.stub(console, 'error');
        delete require.cache[require.resolve('../../runtime/devices/modbus')];
        driver = require('../../runtime/devices/modbus');

        const originalLoad = Module._load;
        sandbox.stub(Module, '_load').callsFake(function (request, parent, isMain) {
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

    function createDevice(read) {
        const config = {
            id: `modbus-${read.name}`,
            name: `Modbus ${read.name}`,
            property: { delay: 1 },
            tags: {
                tag1: {
                    name: 'Tag 1',
                    type: read.type,
                    memaddress: read.memory,
                    address: '1',
                    divisor: 1
                }
            }
        };
        const device = driver.create(config, logger, new EventEmitter(), null, {});
        device.init(driver.ModbusTypes.TCP);
        device.load(config);
        return device;
    }

    function pollWithin(device, timeout = 250) {
        let timer;
        return Promise.race([
            device._polling(),
            new Promise((resolve, reject) => {
                timer = setTimeout(() => reject(new Error('poll did not settle')), timeout);
            })
        ]).finally(() => clearTimeout(timer));
    }

    const reads = [
        { name: 'coils', method: 'readCoils', memory: '000000', type: 'Bool' },
        { name: 'discrete inputs', method: 'readDiscreteInputs', memory: '100000', type: 'Bool' },
        { name: 'input registers', method: 'readInputRegisters', memory: '300000', type: 'UInt16' },
        { name: 'holding registers', method: 'readHoldingRegisters', memory: '400000', type: 'UInt16' }
    ];

    for (const read of reads) {
        describe(read.name, () => {
            it('completes a successful read', async () => {
                const device = createDevice(read);

                await pollWithin(device);

                sinon.assert.calledOnce(client[read.method]);
                assert.equal(typeof device.lastReadTimestamp(), 'number');
                sinon.assert.notCalled(logger.error);
            });

            it('releases polling after a transport rejection', async () => {
                const device = createDevice(read);
                client[read.method].onFirstCall().rejects(new Error('transport failed'));

                await pollWithin(device);
                await pollWithin(device);

                sinon.assert.calledTwice(client[read.method]);
                sinon.assert.calledWithMatch(logger.error, '_readMemory error! Error: transport failed');
            });

            it('releases polling after a parser exception', async () => {
                const device = createDevice(read);
                const parser = sandbox.stub(datatypes[read.type], 'parser').throws(new Error('parse failed'));

                await pollWithin(device);
                parser.restore();
                await pollWithin(device);

                sinon.assert.calledTwice(client[read.method]);
                sinon.assert.calledWithMatch(logger.error, '_readMemory error! Error: parse failed');
            });
        });
    }

    it('preserves fields from structured transport errors in the log', async () => {
        const device = createDevice(reads[2]);
        client.readInputRegisters.returns(Promise.reject({
            code: 'ECONNREFUSED',
            syscall: 'connect',
            address: '127.0.0.1',
            port: 1502
        }));

        await pollWithin(device);

        sinon.assert.calledWithMatch(logger.error,
            /_readMemory error! .*ECONNREFUSED.*connect.*127\.0\.0\.1.*1502/);
        assert.equal(logger.error.args.some(([message]) => String(message).includes('[object Object]')), false);
    });

    it('includes Modbus metadata and message from structured errors', async () => {
        const device = createDevice(reads[3]);
        client.readHoldingRegisters.returns(Promise.reject({
            modbusCode: 2,
            message: 'Illegal data address'
        }));

        await pollWithin(device);

        sinon.assert.calledWithMatch(logger.error,
            /_readMemory error! .*Illegal data address.*modbusCode=2/);
    });

    it('preserves ordinary Error diagnostics', async () => {
        const device = createDevice(reads[3]);
        client.readHoldingRegisters.rejects(new Error('socket closed'));

        await pollWithin(device);

        sinon.assert.calledWithMatch(logger.error, /_readMemory error! .*socket closed/);
    });

    for (const fragmented of [false, true]) {
        describe(`a block that stops answering, fragmented read ${fragmented ? 'on' : 'off'}`, () => {
            const word = (value) => {
                const buffer = Buffer.alloc(2);
                buffer.writeUInt16BE(value);
                return { data: true, buffer };
            };
            let device;
            let emitted;

            beforeEach(async () => {
                const tag = (memaddress) => ({ type: 'UInt16', memaddress, address: '1', divisor: 1 });
                const config = {
                    id: 'modbus-stale', name: 'Modbus stale', property: { delay: 1, options: fragmented },
                    tags: {
                        input: { id: 'input', ...tag('300000') },
                        holding: { id: 'holding', ...tag('400000') }
                    }
                };
                const events = new EventEmitter();
                events.on('device-value:changed', ({ values }) => { emitted = values.input && values.input.value; });
                device = driver.create(config, logger, events, null, {});
                device.init(driver.ModbusTypes.TCP);
                device.load(config);
                client.readInputRegisters.resolves(word(21));
                client.readHoldingRegisters.resolves(word(50));
                await pollWithin(device);
                assert.equal(device.getValue('input').value, 21);
                client.readInputRegisters.rejects(new Error('timed out'));
            });

            it('keeps the last value for two missed reads, then sets it to null', async () => {
                await pollWithin(device);
                await pollWithin(device);
                assert.equal(device.getValue('input').value, 21);

                await pollWithin(device);
                assert.equal(device.getValue('input').value, null);
                assert.equal(emitted, null);
                assert.equal(device.getValue('holding').value, 50);
            });

            it('sets the values to null when every block fails', async () => {
                client.readHoldingRegisters.rejects(new Error('timed out'));
                for (let i = 0; i < 3; i++) {
                    await pollWithin(device);
                }
                assert.equal(device.getValue('input').value, null);
                assert.equal(device.getValue('holding').value, null);
                assert.equal(emitted, null);
            });

            it('counts only missed reads in a row and recovers with the same value', async () => {
                await pollWithin(device);
                await pollWithin(device);
                client.readInputRegisters.resolves(word(21));
                await pollWithin(device);
                client.readInputRegisters.rejects(new Error('timed out'));
                await pollWithin(device);
                await pollWithin(device);
                assert.equal(device.getValue('input').value, 21);

                await pollWithin(device);
                assert.equal(device.getValue('input').value, null);
                client.readInputRegisters.resolves(word(21));
                await pollWithin(device);
                assert.equal(device.getValue('input').value, 21);
                assert.equal(emitted, 21);
            });
        });
    }
});
