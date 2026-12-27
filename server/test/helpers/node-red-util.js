'use strict';

/**
 * Stand-in for Node-RED's RED.util.cloneMessage, so tests of the FUXA nodes
 * do not need the node-red package (it is an optional plugin, not a dependency).
 * Same contract as Node-RED (lodash cloneDeep): deep copy of the message that
 * keeps Buffers as Buffers, except msg.req and msg.res, which are kept by reference.
 */
function cloneDeep(value, seen = new WeakMap()) {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (seen.has(value)) {
        return seen.get(value);
    }
    let copy;
    if (Buffer.isBuffer(value)) {
        copy = Buffer.from(value);
    } else if (ArrayBuffer.isView(value)) {
        copy = value.slice();
    } else if (value instanceof Date) {
        copy = new Date(value.getTime());
    } else if (value instanceof RegExp) {
        copy = new RegExp(value.source, value.flags);
    } else if (value instanceof Map) {
        copy = new Map();
        seen.set(value, copy);
        value.forEach((v, k) => copy.set(cloneDeep(k, seen), cloneDeep(v, seen)));
        return copy;
    } else if (value instanceof Set) {
        copy = new Set();
        seen.set(value, copy);
        value.forEach(v => copy.add(cloneDeep(v, seen)));
        return copy;
    } else if (Array.isArray(value)) {
        copy = [];
        seen.set(value, copy);
        value.forEach((v, i) => { copy[i] = cloneDeep(v, seen); });
        return copy;
    } else {
        copy = Object.create(Object.getPrototypeOf(value));
        seen.set(value, copy);
        Object.keys(value).forEach(key => { copy[key] = cloneDeep(value[key], seen); });
        return copy;
    }
    seen.set(value, copy);
    return copy;
}

function cloneMessage(msg) {
    if (msg === null || typeof msg !== 'object') {
        return msg;
    }
    const { req, res, ...rest } = msg;
    const clone = cloneDeep(rest);
    if (req !== undefined) {
        clone.req = req;
    }
    if (res !== undefined) {
        clone.res = res;
    }
    return clone;
}

module.exports = { cloneMessage };
