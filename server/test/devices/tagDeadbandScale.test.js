'use strict';

const assert = require('assert');
const deviceUtils = require('../../runtime/devices/device-utils');

const linear = (scaledHigh) => ({ mode: 'linear', rawLow: 0, rawHigh: 100, scaledLow: 0, scaledHigh });

// Compose a sequence of raw values as the drivers do, passing the previous composed value
async function composeAll(tag, raws) {
    const values = [];
    let old = null;
    for (const raw of raws) {
        old = await deviceUtils.tagValueCompose(raw, old, tag);
        values.push(old);
    }
    return values;
}

describe('Tag deadband with scale', function () {
    it('filters the noise in raw units and accepts a change over the deadband', async function () {
        const tag = { deadband: { value: 1 }, scale: linear(1000) };
        assert.deepStrictEqual(await composeAll(tag, [20, 20.5, 19.5, 21, 22]), [200, 200, 200, 200, 220]);
    });

    it('keeps the value steady when the raw value does not change', async function () {
        const tag = { deadband: { value: 1 }, scale: linear(101) };
        const values = await composeAll(tag, [20, 20, 20, 20, 20, 20]);
        assert.ok(values.every(value => value === values[0]), values.join(', '));
    });

    it('compares with the last accepted value, so a slow drift is not lost', async function () {
        const tag = { deadband: { value: 1 }, scale: linear(1000) };
        assert.deepStrictEqual(await composeAll(tag, [20, 20.75, 21.5, 22]), [200, 200, 215, 215]);
    });

    it('works with an expression scale', async function () {
        const tag = { deadband: { value: 1 }, scale: { mode: 'expression', readExpression: 'this + 0.5' } };
        assert.deepStrictEqual(await composeAll(tag, [20, 20.5, 20, 22]), [20.5, 20.5, 20.5, 22.5]);
    });

    it('takes the first value after the values are cleared', async function () {
        const tag = { deadband: { value: 1 }, scale: linear(1000) };
        await composeAll(tag, [20]);
        assert.strictEqual(await deviceUtils.tagValueCompose(20.5, null, tag), 205);
    });

    it('does not mix tags with the same settings', async function () {
        const first = { deadband: { value: 1 }, scale: linear(1000) };
        const second = { deadband: { value: 1 }, scale: linear(1000) };
        await composeAll(first, [20]);
        await composeAll(second, [50]);
        assert.strictEqual(await deviceUtils.tagValueCompose(20.5, 200, first), 200);
        assert.strictEqual(await deviceUtils.tagValueCompose(50.5, 500, second), 500);
    });

    it('still filters a tag without scale', async function () {
        assert.deepStrictEqual(await composeAll({ deadband: { value: 1 } }, [20, 20.1, 19.9, 22]), [20, 20, 20, 22]);
    });
});
