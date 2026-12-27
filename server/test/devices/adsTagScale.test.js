'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const Module = require('module');

let notify;
let written;

function FakeAdsClient() { this.connection = { connected: true }; }

FakeAdsClient.prototype.connect = async function () {
    return { targetAmsNetId: '127.0.0.1' };
};
FakeAdsClient.prototype.on = function () { };
FakeAdsClient.prototype.getSymbols = async function () {
    return {};
};
FakeAdsClient.prototype.subscribeValue = async function (address, callback) {
    notify[address] = value => callback({ value, timestamp: new Date() }, { symbol: { name: address } });
};
FakeAdsClient.prototype.writeValue = async function (address, value) {
    written.push([address, value]);
};
FakeAdsClient.prototype.unsubscribeAll = async function () { };
FakeAdsClient.prototype.disconnect = function () { };

describe('ADS tag scale and deadband', function () {
    const scale = { mode: 'linear', rawLow: 0, rawHigh: 100, scaledLow: 0, scaledHigh: 10 };
    let originalLoad;

    before(function () {
        originalLoad = Module._load;
        Module._load = function (request) {
            if (request === 'ads-client') {
                return { Client: FakeAdsClient };
            }
            return originalLoad.apply(this, arguments);
        };
        delete require.cache[require.resolve('../../runtime/devices/adsclient')];
    });

    after(function () {
        Module._load = originalLoad;
        delete require.cache[require.resolve('../../runtime/devices/adsclient')];
    });

    beforeEach(function () {
        notify = {};
        written = [];
    });

    async function connect(tag, runtime = {}) {
        const client = require('../../runtime/devices/adsclient').create({
            id: 'ads1',
            name: 'ADS test',
            enabled: true,
            property: { address: '192.168.0.1:851' },
            tags: { t1: Object.assign({ id: 't1', name: 'Tag 1', address: 'MAIN.value', type: 'number' }, tag) }
        }, { info() { }, warn() { }, error() { } }, new EventEmitter(), null, runtime);
        await client.connect();
        return {
            client,
            read: async raw => {
                notify['MAIN.value'](raw);
                await client.polling();
                return client.getValue('t1').value;
            }
        };
    }

    it('applies the scale', async function () {
        const { read } = await connect({ scale });
        assert.strictEqual(await read(50), 5);
    });

    it('applies the deadband, alone and with the scale', async function () {
        const plain = await connect({ deadband: { value: 1 } });
        assert.deepStrictEqual([await plain.read(20), await plain.read(20.5), await plain.read(22)], [20, 20, 22]);

        const scaled = await connect({ deadband: { value: 1 }, scale });
        assert.deepStrictEqual([await scaled.read(20), await scaled.read(20.5), await scaled.read(30)], [2, 2, 3]);
    });

    it('runs the read and write scale scripts', async function () {
        const runtime = {
            logger: { error() { } },
            scriptsMgr: { runScript: async script => script.parameters[0].value * (script.id === 'read' ? 2 : 3) }
        };
        const { client, read } = await connect({ scaleReadFunction: 'read', scaleWriteFunction: 'write' }, runtime);
        assert.strictEqual(await read(4), 8);
        assert.strictEqual(await client.setValue('t1', 5), true);
        assert.deepStrictEqual(written, [['MAIN.value', 15]]);
    });

    it('leaves string and boolean values unchanged', async function () {
        const text = await connect({ type: 'string' });
        assert.strictEqual(await text.read('007'), '007');
        const flag = await connect({ type: 'boolean' });
        assert.strictEqual(await flag.read(true), true);
    });
});
