/**
 * Tag permission: read/write authorization of the tags, configured on the device and/or on the tag.
 *
 * Device and tag store the same fields used by gauges/scripts:
 *   - permission:       16 bit groups mask (bits 0-7 write/enabled, bits 8-15 read/show)
 *   - permissionRoles:  { show: [roleId], enabled: [roleId] } (show = read, enabled = write)
 * Empty values mean "full access for everyone".
 *
 * Device permission: by default it applies only to the operations on the device itself
 * (enable, property, $getDevice). With device.permissionTags = true it is inherited by all
 * its tags too: with permission on both, the access has to pass the device first and then
 * the tag (both rules must allow it).
 *
 * Single entry point: check(userPermission, tagId) => { read, write } for the tags and
 * checkDevice(userPermission, deviceId) for the operations on the device (enable, property).
 * Everything else (canRead, canWrite, getDeniedRead, context checks) is built on them.
 *
 * Read of the realtime values: the not readable tags are computed once per user permission
 * (getDeniedReadAll, cached) when the client subscribes, not at every value change.
 * getVersion() changes at every permission change, to recompute what was cached.
 *
 * Performance:
 *   - only the restricted tags are kept in a Map (tagId => rules), with the rules already
 *     computed (masks and role Sets); the device rule object is shared by its tags
 *   - the map is updated per device when a device changes, rebuilt only on project load
 *   - hasRestrictedTags(device id or name) tells in O(1) if a values event needs a filter
 *   - with secure mode disabled or no restricted tag every check returns immediately and
 *     no async context is created (AsyncLocalStorage is used only if the feature is in use)
 *   - check() returns constant objects, no allocation per call
 *
 * User context: server-side code that runs on behalf of a user (scripts started from the
 * client, recipes, ...) is executed inside runAsUser(), so that $getTag/$setTag and the
 * devices API can verify the user who started it. Code running without a context
 * (scheduler, alarms actions, Node-RED, intervals) is considered system and is not limited.
 */

'use strict';

const { AsyncLocalStorage } = require('async_hooks');

const ADMIN_PERMISSIONS = [-1, 255];
/** Response header with the not authorized tags: URI encoded JSON { read: [tagId], write: [tagId] } */
const UNAUTHORIZED_HEADER = 'x-fuxa-unauthorized';

const ACCESS_FULL = Object.freeze({ read: true, write: true });
const ACCESS_READ = Object.freeze({ read: true, write: false });
const ACCESS_WRITE = Object.freeze({ read: false, write: true });
const ACCESS_NONE = Object.freeze({ read: false, write: false });
const EMPTY_SET = new Set();     // shared result 'nothing denied', read only
EMPTY_SET.add = () => { throw new Error('tag-permission: shared empty set is read only'); };

const userContext = new AsyncLocalStorage();

var runtime;
// One index per permission mode (groups / roles): the mode can change at runtime from the settings
// and only the fields of the active mode are considered (the other ones are ignored, no overhead)
var indexes = { groups: _createIndex(), roles: _createIndex() };
var deniedReadAllCache = new Map(); // user permission => Set of all the not readable tags
var deniedReadAllCacheIndex = null; // index of the cached values
var version = 0;                    // incremented at every permission change
var anyRule = false;                // true if at least one device or tag has a permission (any mode)
const DENIED_CACHE_MAX = 1000;

function init(_runtime) {
    runtime = _runtime;
}

function _createIndex() {
    return {
        restrictedTags: new Map(),          // tagId => [rule] (device rule first, then tag rule)
        deviceTags: new Map(),              // deviceId => [tagId] restricted tags of the device
        deviceRules: new Map(),             // deviceId => [rule] device with own permission (inherited or not)
        deviceKeys: new Map(),              // deviceId => [id, name] keys of the device with restricted tags
        restrictedDeviceKeys: new Set()     // id and name of the devices with restricted tags (values events use both)
    };
}

/**
 * Return the index of the active permission mode
 */
function _idx() {
    return runtime?.settings?.userRole ? indexes.roles : indexes.groups;
}

/**
 * Rebuild all the restricted tags from the project devices (project load)
 * @param {*} devices map or array of devices with tags
 */
function rebuild(devices) {
    indexes = { groups: _createIndex(), roles: _createIndex() };
    const list = Array.isArray(devices) ? devices : Object.values(devices || {});
    for (const device of list) {
        _addDevice(device);
    }
    _onChanged();
}

/**
 * Update the restricted tags of one device (device added or changed)
 * @param {*} device
 */
function updateDevice(device) {
    if (!device || !device.id) {
        return;
    }
    _removeDevice(device.id);
    _addDevice(device);
    _onChanged();
}

/**
 * Remove the restricted tags of one device
 * @param {*} device
 */
function removeDevice(device) {
    if (!device || !device.id) {
        return;
    }
    _removeDevice(device.id);
    _onChanged();
}

function _addDevice(device) {
    if (!device || !device.id) {
        return;
    }
    _addDeviceToIndex(indexes.groups, device, false);
    _addDeviceToIndex(indexes.roles, device, true);
}

function _addDeviceToIndex(idx, device, roleMode) {
    const deviceRule = _toRule(device, roleMode);
    if (deviceRule) {
        idx.deviceRules.set(device.id, [deviceRule]);
    }
    if (!device.tags) {
        return;
    }
    // device rule inherited by the tags only if requested, otherwise only for the device operations
    const inheritedRule = device.permissionTags === true ? deviceRule : null;
    const ids = [];
    for (const tag of Object.values(device.tags)) {
        if (!tag || !tag.id) {
            continue;
        }
        const tagRule = _toRule(tag, roleMode);
        if (inheritedRule || tagRule) {
            idx.restrictedTags.set(tag.id, inheritedRule && tagRule ? [inheritedRule, tagRule] : [inheritedRule || tagRule]);
            ids.push(tag.id);
        }
    }
    if (ids.length) {
        idx.deviceTags.set(device.id, ids);
        const keys = device.name && device.name !== device.id ? [device.id, device.name] : [device.id];
        keys.forEach(key => idx.restrictedDeviceKeys.add(key));
        idx.deviceKeys.set(device.id, keys);
    }
}

function _removeDevice(deviceId) {
    for (const idx of [indexes.groups, indexes.roles]) {
        const ids = idx.deviceTags.get(deviceId);
        if (ids) {
            for (const id of ids) {
                idx.restrictedTags.delete(id);
            }
            idx.deviceTags.delete(deviceId);
        }
        idx.deviceKeys.get(deviceId)?.forEach(key => idx.restrictedDeviceKeys.delete(key));
        idx.deviceKeys.delete(deviceId);
        idx.deviceRules.delete(deviceId);
    }
}

function _onChanged() {
    version++;
    deniedReadAllCache.clear();
    anyRule = [indexes.groups, indexes.roles].some(idx => idx.restrictedTags.size || idx.deviceRules.size);
    if (!anyRule) {
        // feature not used: release the async context tracking (no overhead on promises)
        userContext.disable();
    }
}

/**
 * Return the precomputed rule of a device or tag for the permission mode, null if without restriction
 * @param {*} item device or tag
 * @param {*} roleMode true: permissionRoles, false: permission (groups mask)
 */
function _toRule(item, roleMode) {
    if (roleMode) {
        const roles = item.permissionRoles || {};
        const readRoles = Array.isArray(roles.show) && roles.show.length ? new Set(roles.show) : null;
        const writeRoles = Array.isArray(roles.enabled) && roles.enabled.length ? new Set(roles.enabled) : null;
        return readRoles || writeRoles ? Object.freeze({ readRoles, writeRoles }) : null;
    }
    const mask = Number.isInteger(item.permission) ? item.permission : 0;
    const readMask = (mask >> 8) & 255;
    const writeMask = mask & 255;
    return readMask || writeMask ? Object.freeze({ readMask, writeMask }) : null;
}

/**
 * True if the check is needed (secure mode enabled and at least one tag restricted)
 */
function isActive() {
    if (!anyRule) {
        // no permission configured: a single variable read, everything works as before
        return false;
    }
    const idx = _idx();
    return (idx.restrictedTags.size > 0 || idx.deviceRules.size > 0) && !!runtime?.settings?.secureEnabled;
}

/**
 * Return the version of the permissions, changed at every update (to invalidate what was computed)
 */
function getVersion() {
    // the mode switch (groups / roles) changes the version too
    return version * 2 + (runtime?.settings?.userRole ? 1 : 0);
}

/**
 * True if the device (id or name, as used in the values events) has restricted tags
 */
function hasRestrictedTags(deviceKey) {
    return _idx().restrictedDeviceKeys.has(deviceKey);
}

function isRestricted(tagId) {
    return _idx().restrictedTags.has(tagId);
}

function _isAdmin(userPermission) {
    return ADMIN_PERMISSIONS.includes(userPermission) ||
        (!!userPermission && ADMIN_PERMISSIONS.includes(userPermission.groups));
}

function _hasRole(userRoles, rolesSet) {
    for (let i = 0; i < userRoles.length; i++) {
        if (rolesSet.has(userRoles[i])) {
            return true;
        }
    }
    return false;
}

/**
 * Single entry point: return { read, write } of the user for the tag (device rule and tag rule)
 * @param {*} userPermission groups (number) or user cache { groups, info: { roles } } in role mode
 * @param {*} tagId
 */
function check(userPermission, tagId) {
    if (!isActive()) {
        return ACCESS_FULL;
    }
    if (typeof tagId !== 'string') {
        // not a tag id: the lookups coerce it to a string (['t1'] => 't1') and would reach a restricted tag
        return _isAdmin(userPermission) ? ACCESS_FULL : ACCESS_NONE;
    }
    return _evaluate(userPermission, _idx().restrictedTags.get(tagId));
}

/**
 * Return { read, write } of the user for the device itself (enable, property), only the device rule
 * @param {*} userPermission
 * @param {*} deviceId
 */
function checkDevice(userPermission, deviceId) {
    if (!isActive()) {
        return ACCESS_FULL;
    }
    return _evaluate(userPermission, _idx().deviceRules.get(deviceId));
}

/**
 * Evaluate the rules (all must allow), returns constant objects
 */
function _evaluate(userPermission, rules) {
    if (!rules || _isAdmin(userPermission)) {
        return ACCESS_FULL;
    }
    let read = true;
    let write = true;
    if (runtime.settings.userRole) {
        const userRoles = Array.isArray(userPermission?.info?.roles) ? userPermission.info.roles : [];
        for (let i = 0; i < rules.length && (read || write); i++) {
            const rule = rules[i];
            read = read && (!rule.readRoles || _hasRole(userRoles, rule.readRoles));
            write = write && (!rule.writeRoles || _hasRole(userRoles, rule.writeRoles));
        }
    } else {
        const groups = Number.isInteger(userPermission) ? userPermission : 0;
        for (let i = 0; i < rules.length && (read || write); i++) {
            const rule = rules[i];
            read = read && (!rule.readMask || !!(rule.readMask & groups));
            write = write && (!rule.writeMask || !!(rule.writeMask & groups));
        }
    }
    return read ? (write ? ACCESS_FULL : ACCESS_READ) : (write ? ACCESS_WRITE : ACCESS_NONE);
}

function canRead(userPermission, tagId) {
    return check(userPermission, tagId).read;
}

function canWrite(userPermission, tagId) {
    return check(userPermission, tagId).write;
}

/**
 * Return the Set of tags not readable by the user (shared empty Set if none, don't modify it)
 * @param {*} userPermission
 * @param {*} tagIds array of tag ids
 */
function getDeniedRead(userPermission, tagIds) {
    if (!isActive() || !Array.isArray(tagIds) || _isAdmin(userPermission)) {
        return EMPTY_SET;
    }
    const restrictedTags = _idx().restrictedTags;
    let denied = null;
    for (const tagId of tagIds) {
        // not string ids are denied (see check), they are not keys of restrictedTags
        if ((typeof tagId !== 'string' || restrictedTags.has(tagId)) && !check(userPermission, tagId).read) {
            (denied || (denied = new Set())).add(tagId);
        }
    }
    return denied || EMPTY_SET;
}

/**
 * Return the Set of all the tags not readable by the user, computed once per user permission
 * (cached until the next permission change). The same Set is returned for the same permission,
 * so it can be used to group the clients. Don't modify it.
 * @param {*} userPermission
 */
function getDeniedReadAll(userPermission) {
    if (!isActive() || !_idx().restrictedTags.size || _isAdmin(userPermission)) {
        return EMPTY_SET;
    }
    const idx = _idx();
    if (deniedReadAllCacheIndex !== idx) {
        deniedReadAllCache.clear();
        deniedReadAllCacheIndex = idx;
    }
    let denied = deniedReadAllCache.get(userPermission);
    if (!denied) {
        if (deniedReadAllCache.size >= DENIED_CACHE_MAX) {
            deniedReadAllCache.clear();
        }
        denied = getDeniedRead(userPermission, Array.from(idx.restrictedTags.keys()));
        deniedReadAllCache.set(userPermission, denied);
    }
    return denied;
}

/**
 * Create the collector of the not authorized tags { read: Set, write: Set }
 */
function createDenied() {
    return { read: new Set(), write: new Set() };
}

/**
 * Return the not authorized tags as { read: [], write: [] }, null if none
 * @param {*} denied collector
 */
function deniedToJSON(denied) {
    if (!denied || (!denied.read.size && !denied.write.size)) {
        return null;
    }
    const result = {};
    if (denied.read.size) {
        result.read = Array.from(denied.read);
    }
    if (denied.write.size) {
        result.write = Array.from(denied.write);
    }
    return result;
}

/**
 * Set the response header with the not authorized tags (body unchanged)
 * @param {*} res express response
 * @param {*} denied collector
 */
function setResponseHeader(res, denied) {
    const info = deniedToJSON(denied);
    if (info && res && !res.headersSent) {
        res.header('Access-Control-Expose-Headers', UNAUTHORIZED_HEADER);
        res.header(UNAUTHORIZED_HEADER, encodeURIComponent(JSON.stringify(info)));
    }
}

/**
 * Run the function with the user permission as context (propagated across await/promises)
 * @param {*} userPermission
 * @param {*} fn
 * @param {*} denied optional collector filled with the not authorized tags
 */
function runAsUser(userPermission, fn, denied) {
    // AsyncLocalStorage.run() enables the async context tracking (cost on every promise):
    // use it only if the feature is in use (secure mode and at least one restricted tag)
    if (!isActive()) {
        return fn();
    }
    return userContext.run({ permission: userPermission, denied: denied }, fn);
}

/**
 * Return the context of the user that started the current execution, undefined for system
 */
function getCurrentContext() {
    return userContext.getStore();
}

/**
 * Check read with the current execution context (no context = system, allowed)
 */
function canReadInContext(tagId) {
    if (!isActive() || (typeof tagId === 'string' && !_idx().restrictedTags.has(tagId))) {
        return true;
    }
    const ctx = userContext.getStore();
    if (!ctx || check(ctx.permission, tagId).read) {
        return true;
    }
    ctx.denied?.read.add(tagId);
    return false;
}

/**
 * Check write on the device itself (enable, property) with the current execution context
 * (no context = system, allowed)
 */
function canWriteDeviceInContext(deviceId) {
    if (!isActive() || !_idx().deviceRules.has(deviceId)) {
        return true;
    }
    const ctx = userContext.getStore();
    return !ctx || checkDevice(ctx.permission, deviceId).write;
}

/**
 * Check read on the device itself (property) with the current execution context
 * (no context = system, allowed)
 */
function canReadDeviceInContext(deviceId) {
    if (!isActive() || !_idx().deviceRules.has(deviceId)) {
        return true;
    }
    const ctx = userContext.getStore();
    return !ctx || checkDevice(ctx.permission, deviceId).read;
}

/**
 * Check the full access to the device object ($getDevice gives direct read/write to the driver,
 * bypassing the tag checks): the user must have read and write on the device and on all its
 * restricted tags (no context = system, allowed)
 */
function canAccessDeviceInContext(deviceId) {
    if (!isActive() || (!_idx().deviceRules.has(deviceId) && !_idx().deviceTags.has(deviceId))) {
        return true;
    }
    const ctx = userContext.getStore();
    if (!ctx || _isAdmin(ctx.permission)) {
        return true;
    }
    if (checkDevice(ctx.permission, deviceId) !== ACCESS_FULL) {
        return false;
    }
    const tagIds = _idx().deviceTags.get(deviceId) || [];
    for (let i = 0; i < tagIds.length; i++) {
        if (check(ctx.permission, tagIds[i]) !== ACCESS_FULL) {
            return false;
        }
    }
    return true;
}

/**
 * Check write with the current execution context (no context = system, allowed)
 */
function canWriteInContext(tagId) {
    if (!isActive() || (typeof tagId === 'string' && !_idx().restrictedTags.has(tagId))) {
        return true;
    }
    const ctx = userContext.getStore();
    if (!ctx || check(ctx.permission, tagId).write) {
        return true;
    }
    ctx.denied?.write.add(tagId);
    return false;
}

module.exports = {
    UNAUTHORIZED_HEADER,
    init,
    rebuild,
    updateDevice,
    removeDevice,
    isActive,
    isRestricted,
    getVersion,
    hasRestrictedTags,
    check,
    checkDevice,
    canRead,
    canWrite,
    getDeniedRead,
    getDeniedReadAll,
    runAsUser,
    getCurrentContext,
    createDenied,
    deniedToJSON,
    setResponseHeader,
    canReadInContext,
    canWriteInContext,
    canWriteDeviceInContext,
    canReadDeviceInContext,
    canAccessDeviceInContext
};
