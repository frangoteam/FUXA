'use strict';

/**
 * Tag/device permission checks in the devices manager (runtime/devices/index.js), used by the
 * scripts ($getTag, $setTag, $getHistoricalTags, $getTagDaqSettings, $enableDevice, $getDevice, ...),
 * recipes and server APIs. The driver is fake: the tests verify that a denied call never reaches it.
 */

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');
const tagPermission = require('../../runtime/devices/tag-permission');

const VIEWER = 1;
const OPERATOR = 2;
const ENGINEER = 4;

// device 'plc': read Viewer|Operator, write Operator; tag 'secret' read only Operator
// permissionTags: the device permission is inherited by its tags too
function makeProjectDevices(withPermission = true, permissionTags = true) {
    return {
        plc: {
            id: 'plc', name: 'Plc', type: 'ModbusTCP', enabled: true, property: { address: '10.0.0.1' },
            permission: withPermission ? (((VIEWER | OPERATOR) << 8) | OPERATOR) : undefined,
            permissionTags: withPermission && permissionTags ? true : undefined,
            tags: {
                open: { id: 'open', name: 'Open' },
                secret: { id: 'secret', name: 'Secret', permission: withPermission ? OPERATOR << 8 : undefined }
            }
        },
        free: {
            id: 'free', name: 'Free', type: 'ModbusTCP', enabled: true, property: { address: '10.0.0.2' },
            tags: { other: { id: 'other', name: 'Other' } }
        }
    };
}

describe('tag permission in the devices manager', function () {
    let devices;
    let originalLoad;
    let projectDevices;
    let driverWrites;
    let daqWrites;
    let historyQueries;

    function asUser(permission, fn) {
        return tagPermission.runAsUser(permission, async () => {
            await Promise.resolve();
            return fn();
        });
    }

    function setup(withPermission = true, permissionTags = true) {
        const managerPath = require.resolve('../../runtime/devices');
        delete require.cache[managerPath];
        driverWrites = [];
        daqWrites = [];
        historyQueries = [];
        projectDevices = makeProjectDevices(withPermission, permissionTags);

        const fakeDevice = {
            create(device) {
                return {
                    name: device.name,
                    start() { },
                    stop() { return Promise.resolve(); },
                    load() { },
                    bindGetProperty() { },
                    bindUpdateConnectionStatus() { },
                    getTagProperty(id) { return device.tags?.[id]; },
                    getValue(id) { return { id, value: 7 }; },
                    setValue(id, value) { driverWrites.push([id, value]); return true; },
                    getTagDaqSettings(id) { return { id, enabled: true }; },
                    setTagDaqSettings(id, settings) { daqWrites.push([id, settings]); return true; },
                    getComm() { return 'comm'; }
                };
            },
            isInternal() { return false; }
        };
        originalLoad = Module._load;
        Module._load = function (request, parent) {
            if (request === './device' && parent && parent.filename === managerPath) {
                return fakeDevice;
            }
            return originalLoad.apply(this, arguments);
        };
        devices = require('../../runtime/devices');
        const runtime = {
            events: new EventEmitter(),
            logger: { info() { }, warn() { }, error() { }, debug() { } },
            settings: { secureEnabled: true, userRole: false, daqEnabled: false },
            project: {
                getDevices: () => projectDevices,
                getServer: () => null,
                getDevice: (name) => Object.values(projectDevices).find(device => device.name === name),
                getDeviceProperty: () => null
            },
            daqStorage: {
                reset() { },
                getNodesValues(ids) {
                    historyQueries.push(ids);
                    return Promise.resolve(ids.map(id => [{ id }]));
                }
            }
        };
        devices.init(runtime);
        devices.load();
    }

    afterEach(function () {
        Module._load = originalLoad;
        tagPermission.rebuild({});
        tagPermission.init(undefined);
    });

    describe('with permissions', function () {
        beforeEach(function () {
            setup(true);
        });

        it('builds the permissions when the devices are loaded', function () {
            assert.strictEqual(tagPermission.isActive(), true);
            assert.strictEqual(tagPermission.isRestricted('open'), true);       // inherited from the device
            assert.strictEqual(tagPermission.isRestricted('other'), false);
        });

        it('does not limit the system (no user context)', async function () {
            assert.strictEqual(devices.getTagValue('secret'), 7);
            await devices.setTagValue('secret', 1);
            assert.deepEqual(driverWrites, [['secret', 1]]);
        });

        it('$getTag: returns null for a tag not readable by the user', async function () {
            assert.strictEqual(await asUser(VIEWER, () => devices.getTagValue('open')), 7);
            assert.strictEqual(await asUser(VIEWER, () => devices.getTagValue('secret')), null);
            assert.strictEqual(await asUser(ENGINEER, () => devices.getTagValue('open')), null);
            assert.strictEqual(await asUser(OPERATOR, () => devices.getTagValue('secret')), 7);
            assert.strictEqual(await asUser(VIEWER, () => devices.getTagValue('other')), 7);
        });

        it('$setTag and setDeviceValue: the denied write does not reach the driver', async function () {
            assert.strictEqual(await asUser(VIEWER, () => devices.setTagValue('open', 1)), null);
            assert.strictEqual(await asUser(VIEWER, () => devices.setDeviceValue('plc', 'open', 2)), false);
            assert.deepEqual(driverWrites, []);
            await asUser(OPERATOR, () => devices.setTagValue('open', 3));
            await asUser(OPERATOR, () => devices.setDeviceValue('plc', 'open', 4));
            await asUser(VIEWER, () => devices.setTagValue('other', 5));
            assert.deepEqual(driverWrites, [['open', 3], ['open', 4], ['other', 5]]);
        });

        it('collects the denied tags in the user context', async function () {
            const denied = tagPermission.createDenied();
            await tagPermission.runAsUser(VIEWER, async () => {
                devices.getTagValue('secret');
                await devices.setTagValue('open', 1);
            }, denied);
            assert.deepEqual(tagPermission.deniedToJSON(denied), { read: ['secret'], write: ['open'] });
        });

        it('$getHistoricalTags: the not readable tags are empty and not queried', async function () {
            const result = await asUser(VIEWER, () => devices.getHistoricalTags(['open', 'secret', 'other'], 1000, 2000));
            assert.deepEqual(result, [[{ id: 'open' }], [], [{ id: 'other' }]]);
            assert.deepEqual(historyQueries, [['open', 'other']]);

            const none = await asUser(ENGINEER, () => devices.getHistoricalTags(['open', 'secret'], 1000, 2000));
            assert.deepEqual(none, [[], []]);
            assert.strictEqual(historyQueries.length, 1);
        });

        it('$getTagDaqSettings / $setTagDaqSettings: checked as read / write of the tag', async function () {
            assert.strictEqual(await asUser(VIEWER, () => devices.getTagDaqSettings('secret')), null);
            assert.deepEqual(await asUser(OPERATOR, () => devices.getTagDaqSettings('secret')), { id: 'secret', enabled: true });
            assert.strictEqual(await asUser(VIEWER, () => devices.setTagDaqSettings('open', { enabled: false })), null);
            assert.deepEqual(daqWrites, []);
            await asUser(OPERATOR, () => devices.setTagDaqSettings('open', { enabled: false }));
            assert.deepEqual(daqWrites, [['open', { enabled: false }]]);
        });

        it('$enableDevice: needs the write permission of the device', async function () {
            await asUser(VIEWER, () => devices.enableDevice('Plc', false));
            assert.strictEqual(projectDevices.plc.enabled, true);
            await asUser(OPERATOR, () => devices.enableDevice('Plc', false));
            assert.strictEqual(projectDevices.plc.enabled, false);
        });

        it('$getDeviceProperty / $setDeviceProperty: need read / write of the device', async function () {
            assert.strictEqual(await asUser(ENGINEER, () => devices.getDeviceProperty('Plc')), null);
            assert.deepEqual(await asUser(VIEWER, () => devices.getDeviceProperty('Plc')), { address: '10.0.0.1' });
            await asUser(VIEWER, () => devices.setDeviceProperty('Plc', { address: 'hacked' }));
            assert.deepEqual(projectDevices.plc.property, { address: '10.0.0.1' });
            await asUser(OPERATOR, () => devices.setDeviceProperty('Plc', { address: '10.0.0.9' }));
            assert.deepEqual(projectDevices.plc.property, { address: '10.0.0.9' });
        });

        it('$getDevice: only with full access to the device and its restricted tags', async function () {
            assert.strictEqual(await asUser(VIEWER, () => devices.getDevice('Plc')), null);
            assert.strictEqual(await asUser(VIEWER, () => devices.getDevice('Plc', true)), null);
            assert.strictEqual(await asUser(OPERATOR, () => devices.getDevice('Plc', true)), 'comm');
            assert.strictEqual(await asUser(VIEWER, () => devices.getDevice('Free', true)), 'comm');
            assert.strictEqual(devices.getDevice('Plc', true), 'comm');        // system
        });

        it('updates the permissions when a device is changed', async function () {
            const plc = makeProjectDevices(false).plc;
            projectDevices.plc = plc;
            devices.updateDevice(plc);
            assert.strictEqual(tagPermission.isRestricted('open'), false);
            assert.strictEqual(await asUser(ENGINEER, () => devices.getTagValue('secret')), 7);
        });
    });

    describe('with device permission not applied to the tags (default)', function () {
        beforeEach(function () {
            setup(true, false);
        });

        it('the tags follow only their own permission', async function () {
            assert.strictEqual(tagPermission.isActive(), true);
            assert.strictEqual(tagPermission.isRestricted('open'), false);
            assert.strictEqual(tagPermission.isRestricted('secret'), true);
            assert.strictEqual(await asUser(ENGINEER, () => devices.getTagValue('open')), 7);
            assert.strictEqual(await asUser(ENGINEER, () => devices.getTagValue('secret')), null);
            await asUser(VIEWER, () => devices.setTagValue('open', 1));
            assert.deepEqual(driverWrites, [['open', 1]]);
        });

        it('the device operations still need the device permission', async function () {
            await asUser(VIEWER, () => devices.enableDevice('Plc', false));
            assert.strictEqual(projectDevices.plc.enabled, true);
            await asUser(VIEWER, () => devices.setDeviceProperty('Plc', { address: 'hacked' }));
            assert.deepEqual(projectDevices.plc.property, { address: '10.0.0.1' });
            assert.strictEqual(await asUser(ENGINEER, () => devices.getDeviceProperty('Plc')), null);
            assert.strictEqual(await asUser(VIEWER, () => devices.getDevice('Plc', true)), null);
            assert.strictEqual(await asUser(OPERATOR, () => devices.getDevice('Plc', true)), 'comm');
            await asUser(OPERATOR, () => devices.enableDevice('Plc', false));
            assert.strictEqual(projectDevices.plc.enabled, false);
        });
    });

    describe('without permissions', function () {
        beforeEach(function () {
            setup(false);
        });

        it('works as before: everything allowed and no user context', async function () {
            assert.strictEqual(tagPermission.isActive(), false);
            assert.strictEqual(await asUser(0, () => tagPermission.getCurrentContext()), undefined);
            assert.strictEqual(await asUser(0, () => devices.getTagValue('secret')), 7);
            await asUser(0, () => devices.setTagValue('secret', 1));
            assert.deepEqual(driverWrites, [['secret', 1]]);
            assert.deepEqual(await asUser(0, () => devices.getHistoricalTags(['open', 'secret'], 1000, 2000)), [[{ id: 'open' }], [{ id: 'secret' }]]);
            assert.strictEqual(await asUser(0, () => devices.getDevice('Plc', true)), 'comm');
        });
    });
});
