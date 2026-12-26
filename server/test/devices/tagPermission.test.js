'use strict';

const assert = require('assert');
const tagPermission = require('../../runtime/devices/tag-permission');

const VIEWER = 1;
const OPERATOR = 2;
const ENGINEER = 4;

function makeRuntime(settings) {
    return { settings: Object.assign({ secureEnabled: true, userRole: false }, settings) };
}

function makeDevices() {
    return {
        dev1: {
            id: 'dev1',
            tags: {
                free: { id: 'free' },
                // read: Viewer|Operator, write: Operator
                grp: { id: 'grp', permission: ((VIEWER | OPERATOR) << 8) | OPERATOR },
                // only write restricted to Engineer
                grpWrite: { id: 'grpWrite', permission: ENGINEER },
                role: { id: 'role', permissionRoles: { show: ['r-read', 'r-write'], enabled: ['r-write'] } },
                roleEmpty: { id: 'roleEmpty', permissionRoles: { show: [], enabled: [] } }
            }
        }
    };
}

describe('tag permission', function () {
    afterEach(function () {
        tagPermission.init(makeRuntime());
        tagPermission.rebuild({});
    });

    it('is inactive without restricted tags or without secure mode', function () {
        tagPermission.init(makeRuntime());
        tagPermission.rebuild({ dev1: { id: 'dev1', tags: { free: { id: 'free' } } } });
        assert.strictEqual(tagPermission.isActive(), false);
        assert.strictEqual(tagPermission.canWrite(0, 'free'), true);

        tagPermission.init(makeRuntime({ secureEnabled: false }));
        tagPermission.rebuild(makeDevices());
        assert.strictEqual(tagPermission.isActive(), false);
        assert.strictEqual(tagPermission.canWrite(0, 'grp'), true);
    });

    it('keeps only restricted tags in the map', function () {
        tagPermission.init(makeRuntime());
        tagPermission.rebuild(makeDevices());
        assert.strictEqual(tagPermission.isRestricted('free'), false);
        assert.strictEqual(tagPermission.isRestricted('roleEmpty'), false);
        assert.strictEqual(tagPermission.isRestricted('grp'), true);
        // groups mode: the roles are ignored
        assert.strictEqual(tagPermission.isRestricted('role'), false);
        tagPermission.init(makeRuntime({ userRole: true }));
        assert.strictEqual(tagPermission.isRestricted('role'), true);
        assert.strictEqual(tagPermission.isRestricted('grp'), false);
    });

    it('checks groups read/write mask', function () {
        tagPermission.init(makeRuntime());
        tagPermission.rebuild(makeDevices());
        assert.deepStrictEqual(tagPermission.check(VIEWER, 'grp'), { read: true, write: false });
        assert.deepStrictEqual(tagPermission.check(OPERATOR, 'grp'), { read: true, write: true });
        assert.deepStrictEqual(tagPermission.check(ENGINEER, 'grp'), { read: false, write: false });
        assert.deepStrictEqual(tagPermission.check(VIEWER, 'grpWrite'), { read: true, write: false });
        assert.deepStrictEqual(tagPermission.check(['guest'], 'grp'), { read: false, write: false });
        assert.deepStrictEqual(tagPermission.check(-1, 'grp'), { read: true, write: true });
        assert.deepStrictEqual(tagPermission.check(255, 'grp'), { read: true, write: true });
    });

    it('denies the tag ids that are not strings, except to the admin', async function () {
        tagPermission.init(makeRuntime());
        tagPermission.rebuild(makeDevices());
        const arrayId = ['grp'];
        assert.deepStrictEqual(tagPermission.check(OPERATOR, arrayId), { read: false, write: false });
        assert.strictEqual(tagPermission.canWrite(OPERATOR, 123), false);
        assert.strictEqual(tagPermission.canRead(OPERATOR, { toString: () => 'free' }), false);
        assert.deepStrictEqual(tagPermission.check(-1, arrayId), { read: true, write: true });
        assert.deepStrictEqual(Array.from(tagPermission.getDeniedRead(OPERATOR, [arrayId, 'free', 'grp'])), [arrayId]);
        assert.strictEqual(tagPermission.getDeniedRead(255, [arrayId]).size, 0);

        // user context: denied; no context (system): allowed as before
        const result = await tagPermission.runAsUser(OPERATOR, async () => {
            await Promise.resolve();
            return { read: tagPermission.canReadInContext(arrayId), write: tagPermission.canWriteInContext(arrayId) };
        });
        assert.deepStrictEqual(result, { read: false, write: false });
        assert.strictEqual(tagPermission.canWriteInContext(arrayId), true);

        // feature not in use: unchanged
        tagPermission.rebuild({});
        assert.strictEqual(tagPermission.canWrite(OPERATOR, arrayId), true);
    });

    it('checks roles read/write', function () {
        tagPermission.init(makeRuntime({ userRole: true }));
        tagPermission.rebuild(makeDevices());
        const reader = { groups: 0, info: { roles: ['r-read'] } };
        const writer = { groups: 0, info: { roles: ['r-write'] } };
        const other = { groups: 0, info: { roles: ['x'] } };
        assert.deepStrictEqual(tagPermission.check(reader, 'role'), { read: true, write: false });
        assert.deepStrictEqual(tagPermission.check(writer, 'role'), { read: true, write: true });
        assert.deepStrictEqual(tagPermission.check(other, 'role'), { read: false, write: false });
        assert.deepStrictEqual(tagPermission.check(undefined, 'role'), { read: false, write: false });
        assert.deepStrictEqual(tagPermission.check({ groups: -1 }, 'role'), { read: true, write: true });
        // groups mask is ignored in role mode
        assert.deepStrictEqual(tagPermission.check(other, 'grp'), { read: true, write: true });
    });

    it('propagates the user context across async calls', async function () {
        tagPermission.init(makeRuntime());
        tagPermission.rebuild(makeDevices());
        // no context = system
        assert.strictEqual(tagPermission.canWriteInContext('grp'), true);

        const result = await tagPermission.runAsUser(VIEWER, async () => {
            await new Promise(resolve => setTimeout(resolve, 1));
            return {
                read: tagPermission.canReadInContext('grp'),
                write: tagPermission.canWriteInContext('grp'),
                free: tagPermission.canWriteInContext('free')
            };
        });
        assert.deepStrictEqual(result, { read: true, write: false, free: true });
        assert.strictEqual(tagPermission.getCurrentContext(), undefined);
    });

    it('collects the denied tags of the user context', async function () {
        tagPermission.init(makeRuntime());
        tagPermission.rebuild(makeDevices());
        const denied = tagPermission.createDenied();
        await tagPermission.runAsUser(ENGINEER, async () => {
            await Promise.resolve();
            tagPermission.canReadInContext('grp');
            tagPermission.canWriteInContext('grp');
            tagPermission.canWriteInContext('grpWrite');
            tagPermission.canWriteInContext('free');
        }, denied);
        assert.deepStrictEqual(tagPermission.deniedToJSON(denied), { read: ['grp'], write: ['grp'] });
        assert.strictEqual(tagPermission.deniedToJSON(tagPermission.createDenied()), null);

        const headers = {};
        tagPermission.setResponseHeader({ header: (k, v) => { headers[k] = v; } }, denied);
        assert.deepStrictEqual(JSON.parse(decodeURIComponent(headers[tagPermission.UNAUTHORIZED_HEADER])), { read: ['grp'], write: ['grp'] });
        assert.strictEqual(headers['Access-Control-Expose-Headers'], tagPermission.UNAUTHORIZED_HEADER);
    });
    it('does not create a user context when the feature is not in use', async function () {
        tagPermission.init(makeRuntime());
        tagPermission.rebuild({ dev1: { id: 'dev1', tags: { free: { id: 'free' } } } });
        const result = await tagPermission.runAsUser(VIEWER, async () => {
            await Promise.resolve();
            return tagPermission.getCurrentContext();
        });
        assert.strictEqual(result, undefined);

        tagPermission.rebuild(makeDevices());
        const ctx = await tagPermission.runAsUser(VIEWER, async () => {
            await Promise.resolve();
            return tagPermission.getCurrentContext();
        });
        assert.strictEqual(ctx.permission, VIEWER);
    });

    it('considers only the permission of the active mode (groups or roles)', function () {
        const runtime = makeRuntime();
        tagPermission.init(runtime);
        tagPermission.rebuild({ dev1: { id: 'dev1', name: 'Dev1', tags: {
            onlyGroups: { id: 'onlyGroups', permission: OPERATOR << 8 },
            onlyRoles: { id: 'onlyRoles', permissionRoles: { show: ['r-read'], enabled: [] } }
        } } });
        const version = tagPermission.getVersion();
        assert.strictEqual(tagPermission.isRestricted('onlyGroups'), true);
        assert.strictEqual(tagPermission.isRestricted('onlyRoles'), false);
        assert.deepStrictEqual(Array.from(tagPermission.getDeniedReadAll(VIEWER)), ['onlyGroups']);

        // switch to roles at runtime (settings), without rebuild
        runtime.settings.userRole = true;
        assert.notStrictEqual(tagPermission.getVersion(), version);
        assert.strictEqual(tagPermission.isRestricted('onlyGroups'), false);
        assert.strictEqual(tagPermission.isRestricted('onlyRoles'), true);
        const user = { groups: VIEWER, info: { roles: [] } };
        assert.deepStrictEqual(Array.from(tagPermission.getDeniedReadAll(user)), ['onlyRoles']);
        assert.deepStrictEqual(tagPermission.check(user, 'onlyGroups'), { read: true, write: true });
    });

    describe('device permission', function () {
        // device: read Viewer|Operator, write Operator
        const devicePermission = ((VIEWER | OPERATOR) << 8) | OPERATOR;
        // permission applied to the tags too (permissionTags), as in most of the following tests
        function makeDevice(tags, permission, permissionRoles, permissionTags = true) {
            return { id: 'dev2', permission: permission, permissionRoles: permissionRoles, permissionTags: permissionTags, tags: tags };
        }

        it('is not inherited by the tags by default', function () {
            tagPermission.init(makeRuntime());
            const device = makeDevice({ a: { id: 'a' }, b: { id: 'b', permission: ENGINEER << 8 } }, devicePermission);
            delete device.permissionTags;
            tagPermission.rebuild([device]);
            assert.strictEqual(tagPermission.isActive(), true);
            assert.strictEqual(tagPermission.isRestricted('a'), false);
            assert.strictEqual(tagPermission.hasRestrictedTags('dev2'), true);    // 'b' has its own permission
            assert.deepStrictEqual(tagPermission.check(ENGINEER, 'a'), { read: true, write: true });
            // only the tag rule
            assert.deepStrictEqual(tagPermission.check(ENGINEER, 'b'), { read: true, write: true });
            assert.deepStrictEqual(tagPermission.check(OPERATOR, 'b'), { read: false, write: true });
            // the device operations keep the device rule
            assert.deepStrictEqual(tagPermission.checkDevice(VIEWER, 'dev2'), { read: true, write: false });
            assert.deepStrictEqual(tagPermission.checkDevice(ENGINEER, 'dev2'), { read: false, write: false });
        });

        it('with only the device permission not inherited: no restricted tag', function () {
            tagPermission.init(makeRuntime({ userRole: true }));
            tagPermission.rebuild([makeDevice({ a: { id: 'a' } }, 0, { show: [], enabled: ['r-dev'] }, false)]);
            assert.strictEqual(tagPermission.isActive(), true);
            assert.strictEqual(tagPermission.hasRestrictedTags('dev2'), false);
            assert.strictEqual(tagPermission.getDeniedReadAll({ groups: 0, info: { roles: [] } }).size, 0);
            assert.strictEqual(tagPermission.checkDevice({ groups: 0, info: { roles: [] } }, 'dev2').write, false);
        });

        it('is inherited by all the tags of the device with permissionTags', function () {
            tagPermission.init(makeRuntime());
            tagPermission.rebuild([makeDevice({ a: { id: 'a' }, b: { id: 'b' } }, devicePermission)]);
            assert.strictEqual(tagPermission.isRestricted('a'), true);
            assert.strictEqual(tagPermission.isRestricted('b'), true);
            assert.deepStrictEqual(tagPermission.check(VIEWER, 'a'), { read: true, write: false });
            assert.deepStrictEqual(tagPermission.check(OPERATOR, 'b'), { read: true, write: true });
            assert.deepStrictEqual(tagPermission.check(ENGINEER, 'a'), { read: false, write: false });
        });

        it('requires both device and tag permission', function () {
            tagPermission.init(makeRuntime());
            // tag: read Operator|Engineer, no write restriction
            const tags = { a: { id: 'a', permission: (OPERATOR | ENGINEER) << 8 }, b: { id: 'b' } };
            tagPermission.rebuild([makeDevice(tags, devicePermission)]);
            // Viewer passes the device read but not the tag read
            assert.deepStrictEqual(tagPermission.check(VIEWER, 'a'), { read: false, write: false });
            // Engineer passes the tag read but not the device
            assert.deepStrictEqual(tagPermission.check(ENGINEER, 'a'), { read: false, write: false });
            assert.deepStrictEqual(tagPermission.check(OPERATOR, 'a'), { read: true, write: true });
            assert.deepStrictEqual(tagPermission.check(OPERATOR | ENGINEER, 'a'), { read: true, write: true });
            assert.deepStrictEqual(tagPermission.check(VIEWER, 'b'), { read: true, write: false });
            assert.deepStrictEqual(tagPermission.check(-1, 'a'), { read: true, write: true });
        });

        it('requires both device and tag roles', function () {
            tagPermission.init(makeRuntime({ userRole: true }));
            const tags = { a: { id: 'a', permissionRoles: { show: ['r-tag'], enabled: [] } } };
            tagPermission.rebuild([makeDevice(tags, 0, { show: ['r-dev'], enabled: ['r-dev'] })]);
            const user = (roles) => ({ groups: 0, info: { roles: roles } });
            assert.deepStrictEqual(tagPermission.check(user(['r-dev']), 'a'), { read: false, write: true });
            assert.deepStrictEqual(tagPermission.check(user(['r-tag']), 'a'), { read: false, write: false });
            assert.deepStrictEqual(tagPermission.check(user(['r-dev', 'r-tag']), 'a'), { read: true, write: true });
        });

        it('updates and removes a single device', function () {
            tagPermission.init(makeRuntime());
            tagPermission.rebuild(makeDevices());
            tagPermission.updateDevice(makeDevice({ a: { id: 'a' } }, devicePermission));
            assert.strictEqual(tagPermission.isRestricted('a'), true);
            assert.strictEqual(tagPermission.isRestricted('grp'), true);
            // permission removed from the device: its tags are free again, the other devices unchanged
            tagPermission.updateDevice(makeDevice({ a: { id: 'a' } }));
            assert.strictEqual(tagPermission.isRestricted('a'), false);
            assert.strictEqual(tagPermission.isRestricted('grp'), true);
            tagPermission.removeDevice({ id: 'dev1' });
            assert.strictEqual(tagPermission.isRestricted('grp'), false);
            assert.strictEqual(tagPermission.isActive(), false);
        });

        it('returns the not readable tags with the shared empty set when none', function () {
            tagPermission.init(makeRuntime());
            tagPermission.rebuild([makeDevice({ a: { id: 'a' }, b: { id: 'b' } }, devicePermission)]);
            assert.deepStrictEqual(Array.from(tagPermission.getDeniedRead(ENGINEER, ['a', 'b', 'x'])), ['a', 'b']);
            const none = tagPermission.getDeniedRead(VIEWER, ['a', 'b']);
            assert.strictEqual(none.size, 0);
            assert.strictEqual(tagPermission.getDeniedRead(-1, ['a']), none);
            assert.throws(() => none.add('x'));
        });
        it('checks the device operations only with the device rule', async function () {
            tagPermission.init(makeRuntime());
            tagPermission.rebuild([makeDevice({ a: { id: 'a', permission: ENGINEER } }, devicePermission), { id: 'free', tags: {} }]);
            assert.deepStrictEqual(tagPermission.checkDevice(VIEWER, 'dev2'), { read: true, write: false });
            assert.deepStrictEqual(tagPermission.checkDevice(OPERATOR, 'dev2'), { read: true, write: true });
            assert.deepStrictEqual(tagPermission.checkDevice(VIEWER, 'free'), { read: true, write: true });
            assert.strictEqual(tagPermission.canWriteDeviceInContext('dev2'), true);    // system
            assert.strictEqual(await tagPermission.runAsUser(VIEWER, async () => tagPermission.canWriteDeviceInContext('dev2')), false);
            assert.strictEqual(await tagPermission.runAsUser(OPERATOR, async () => tagPermission.canWriteDeviceInContext('dev2')), true);
        });

        it('knows the devices with restricted tags by id and name', function () {
            tagPermission.init(makeRuntime());
            const device = makeDevice({ a: { id: 'a' } }, devicePermission);
            device.name = 'Plc';
            tagPermission.rebuild([device, { id: 'dev3', name: 'Free', tags: { b: { id: 'b' } } }]);
            assert.strictEqual(tagPermission.hasRestrictedTags('dev2'), true);
            assert.strictEqual(tagPermission.hasRestrictedTags('Plc'), true);
            assert.strictEqual(tagPermission.hasRestrictedTags('dev3'), false);
            tagPermission.removeDevice({ id: 'dev2' });
            assert.strictEqual(tagPermission.hasRestrictedTags('dev2'), false);
            assert.strictEqual(tagPermission.hasRestrictedTags('Plc'), false);
        });

        it('caches all the not readable tags per user permission until a change', function () {
            tagPermission.init(makeRuntime());
            tagPermission.rebuild([makeDevice({ a: { id: 'a' }, b: { id: 'b', permission: ENGINEER << 8 } }, devicePermission)]);
            const version = tagPermission.getVersion();
            const viewer = tagPermission.getDeniedReadAll(VIEWER);
            assert.deepStrictEqual(Array.from(viewer), ['b']);
            assert.strictEqual(tagPermission.getDeniedReadAll(VIEWER), viewer);
            assert.deepStrictEqual(Array.from(tagPermission.getDeniedReadAll(ENGINEER)), ['a', 'b']);
            assert.strictEqual(tagPermission.getDeniedReadAll(-1).size, 0);

            tagPermission.updateDevice(makeDevice({ a: { id: 'a' }, b: { id: 'b' } }, devicePermission));
            assert.notStrictEqual(tagPermission.getVersion(), version);
            assert.strictEqual(tagPermission.getDeniedReadAll(VIEWER).size, 0);
        });
        it('checks the read of the device and the full access to the device object', async function () {
            tagPermission.init(makeRuntime());
            // dev2: device read Viewer|Operator, write Operator; tag 'a' read only Engineer
            // dev3: no device rule, tag 'b' write only Engineer
            tagPermission.rebuild([
                makeDevice({ a: { id: 'a', permission: ENGINEER << 8 }, c: { id: 'c' } }, devicePermission),
                { id: 'dev3', tags: { b: { id: 'b', permission: ENGINEER } } },
                { id: 'dev4', tags: { d: { id: 'd' } } }
            ]);
            const asUser = (permission, fn) => tagPermission.runAsUser(permission, async () => fn());
            assert.strictEqual(await asUser(VIEWER, () => tagPermission.canReadDeviceInContext('dev2')), true);
            assert.strictEqual(await asUser(ENGINEER, () => tagPermission.canReadDeviceInContext('dev2')), false);
            assert.strictEqual(tagPermission.canReadDeviceInContext('dev2'), true);     // system

            // device object: read+write on the device and on all its restricted tags
            assert.strictEqual(await asUser(VIEWER, () => tagPermission.canAccessDeviceInContext('dev2')), false);
            assert.strictEqual(await asUser(OPERATOR, () => tagPermission.canAccessDeviceInContext('dev2')), false);
            assert.strictEqual(await asUser(OPERATOR | ENGINEER, () => tagPermission.canAccessDeviceInContext('dev2')), true);
            assert.strictEqual(await asUser(VIEWER, () => tagPermission.canAccessDeviceInContext('dev3')), false);
            assert.strictEqual(await asUser(ENGINEER, () => tagPermission.canAccessDeviceInContext('dev3')), true);
            assert.strictEqual(await asUser(VIEWER, () => tagPermission.canAccessDeviceInContext('dev4')), true);
            assert.strictEqual(await asUser(-1, () => tagPermission.canAccessDeviceInContext('dev2')), true);
            assert.strictEqual(tagPermission.canAccessDeviceInContext('dev2'), true);   // system
        });
    });
});
