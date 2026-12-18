'use strict';

const assert = require('assert').strict;
const { toBoolean } = require('../../runtime/devices/s7/boolean');

// Shared by the snap7 and nodes7 drivers: a Bool write must reach the PLC as a real
// boolean, otherwise the nodes7 bit writer (`writeUInt8(value === true ? 1 : 0)`)
// clears the bit.
describe('S7 toBoolean', function () {
    it('accepts booleans', function () {
        assert.equal(toBoolean(true), true);
        assert.equal(toBoolean(false), false);
    });

    it('treats non-zero numbers as true and zero as false', function () {
        assert.equal(toBoolean(1), true);
        assert.equal(toBoolean(-1), true);
        assert.equal(toBoolean(0), false);
        assert.equal(toBoolean(0.5), true);
    });

    it('accepts numeric strings and the named forms', function () {
        assert.equal(toBoolean('1'), true);
        assert.equal(toBoolean(' 1 '), true);
        assert.equal(toBoolean('0'), false);
        assert.equal(toBoolean('true'), true);
        assert.equal(toBoolean('ON'), true);
        assert.equal(toBoolean('False'), false);
        assert.equal(toBoolean('off'), false);
    });

    it('keeps the previous behaviour for values that are not parseable', function () {
        assert.equal(toBoolean('abc'), false);
        assert.equal(toBoolean(null), false);
        assert.equal(toBoolean(undefined), false);
        // Infinity is a number and Number(Infinity) is not 0: same as before this
        // helper existed (the snap7 driver already behaved this way).
        assert.equal(toBoolean(Infinity), true);
    });
});
