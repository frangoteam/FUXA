'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const Module = require('module');

describe('MQTT connection closed by the broker before it completes', function () {
    function createDevice(mqttClient) {
        const originalLoad = Module._load;
        Module._load = function (request) {
            if (request === 'mqtt') {
                return { connect: () => mqttClient };
            }
            return originalLoad.apply(this, arguments);
        };
        try {
            const mqttModulePath = require.resolve('../../runtime/devices/mqtt');
            delete require.cache[mqttModulePath];
            return require(mqttModulePath).create({
                id: 'mqtt-device', name: 'MQTT device', property: { address: 'mqtt://localhost' }, tags: {}
            }, { info() {}, warn() {}, error() {} }, new EventEmitter(), {});
        } finally {
            Module._load = originalLoad;
        }
    }

    function newClient() {
        const mqttClient = new EventEmitter();
        mqttClient.connected = false;
        mqttClient.subscribe = (topics, callback) => callback(null);
        mqttClient.end = (force, callback) => callback && callback();
        return mqttClient;
    }

    afterEach(function () {
        delete require.cache[require.resolve('../../runtime/devices/mqtt')];
    });

    it('rejects the pending connect when only close is emitted', async function () {
        const mqttClient = newClient();
        const device = createDevice(mqttClient);

        const connecting = device.connect();
        mqttClient.emit('close');

        const outcome = await Promise.race([
            connecting.then(() => 'resolved', (err) => err),
            new Promise((resolve) => setTimeout(() => resolve('pending'), 500)),
        ]);
        assert.ok(outcome instanceof Error, `connect() should reject, got: ${outcome}`);
        assert.strictEqual(outcome.message, 'connection closed');
    });

    it('allows a new connect after the close', async function () {
        const mqttClient = newClient();
        const device = createDevice(mqttClient);

        const first = device.connect();
        mqttClient.emit('close');
        await first.catch(() => { });

        const second = device.connect();
        mqttClient.connected = true;
        mqttClient.emit('connect');
        await second;
        assert.strictEqual(device.isConnected(), true);
    });

    it('keeps a connected client resolved when it closes later', async function () {
        const mqttClient = newClient();
        const device = createDevice(mqttClient);

        const connecting = device.connect();
        mqttClient.connected = true;
        mqttClient.emit('connect');
        await connecting;

        mqttClient.connected = false;
        mqttClient.emit('close');
        assert.strictEqual(device.isConnected(), false);
    });
});
