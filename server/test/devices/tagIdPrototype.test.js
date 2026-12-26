'use strict';

/**
 * The tag id and the device id of a write can come from the client (Socket.IO 'device-values'):
 * a name inherited from the prototype (e.g. '__proto__') is not a tag and must not be written
 * (GHSA-4m38-pwm8-jc59).
 */

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const devices = require('../../runtime/devices');

const INHERITED = ['__proto__', 'constructor', 'toString', 'map'];
const logger = { info() { }, warn() { }, error() { }, debug() { } };
const snapshot = () => [Object.prototype, Array.prototype, Object, Array, Object.prototype.toString, Array.prototype.map]
    .map(target => Object.getOwnPropertyDescriptors(target));

function cleanPrototypes() {
    for (const target of [Object.prototype, Array.prototype, Object, Array, Object.prototype.toString, Array.prototype.map]) {
        delete target.value;
        delete target.changed;
    }
}

describe('tag and device ids inherited from the prototype (GHSA-4m38)', () => {
    afterEach(cleanPrototypes);

    describe('writes', () => {
        beforeEach(() => {
            devices.init({
                events: new EventEmitter(),
                logger,
                plugins: { manager: {} },
                settings: { secureEnabled: true, daqEnabled: false },
                project: {
                    getDevices: () => ({}),
                    getServer: () => ({
                        id: '0', name: 'FUXA', type: 'FuxaServer', enabled: true, property: {},
                        tags: { t1: { id: 't1', name: 'T1', type: 'number' } }
                    }),
                    getDeviceProperty: () => null
                },
                daqStorage: { reset() { } }
            });
            devices.load();
        });

        it('still writes a tag of the device', async () => {
            await devices.setDeviceValue('0', 't1', 5);
            assert.equal(devices.getDeviceValue('0', 't1').value, 5);
            assert.equal(await devices.setTagValue('t1', 6), true);
            assert.equal(devices.getDeviceValue('0', 't1').value, 6);
        });

        for (const id of [...INHERITED, ['__proto__'], ['t1'], 'no_such_tag', null, undefined]) {
            it(`does not write the tag id ${JSON.stringify(id)}`, async () => {
                const before = snapshot();
                await devices.setDeviceValue('0', id, { x: 1 });
                await devices.setTagValue(id, { x: 1 });
                const after = snapshot();
                cleanPrototypes();
                assert.deepEqual(after, before);
                assert.equal(devices.getDeviceValue('0', 't1').value, 0);
            });
        }

        for (const source of INHERITED) {
            it(`does not find a device with the id ${source}`, async () => {
                await devices.setDeviceValue(source, 't1', 5);
                assert.equal(devices.getDeviceValue(source, 't1'), null);
                assert.equal(devices.getDeviceValue('0', 't1').value, 0);
            });
        }
    });
});
