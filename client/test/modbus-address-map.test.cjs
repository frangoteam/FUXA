const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseModbusAddressMap, modbusMapMemory } = require('../src/app/_helpers/modbus-address-map.ts');

const csv = 'symbol,table,offset,type\r\nD10,holding_register,10,Int16\r\nX0.0,discrete_input,24576,Bool\r\n';

test('CSV and JSON resolve the same zero-based map', () => {
    const entries = parseModbusAddressMap('\uFEFF' + csv, 'csv');
    assert.deepEqual(entries, parseModbusAddressMap(JSON.stringify(entries), 'json'));
    assert.equal(entries[0].offset, 10);
    assert.equal(modbusMapMemory[entries[0].table], '400000');
    assert.equal(modbusMapMemory[entries[1].table], '100000');
});

test('quoted CSV and blank lines are supported', () => {
    assert.equal(parseModbusAddressMap('symbol,table,offset,type\n"D10","holding_register","10","Int16"\n\n', 'csv')[0].symbol, 'D10');
});

test('reject invalid fields, duplicate symbols and range overflow', () => {
    const base = { symbol: 'D10', table: 'holding_register', offset: 10, type: 'Int16' };
    for (const change of [
        { symbol: 'bad symbol' }, { table: '__proto__' }, { type: '__proto__' },
        { offset: -1 }, { offset: 1.5 }, { offset: '0x10' }, { offset: 65535, type: 'Float32' },
        { table: 'coil', type: 'Int16' }, { type: 'Bool' }
    ]) {
        assert.throws(() => parseModbusAddressMap(JSON.stringify([{ ...base, ...change }]), 'json'));
    }
    assert.throws(() => parseModbusAddressMap(JSON.stringify([base, { ...base, symbol: 'd10' }]), 'json'));
    assert.equal(parseModbusAddressMap(JSON.stringify([{ ...base, offset: 65535 }]), 'json')[0].offset, 65535);
});

test('reject malformed files without partial results', () => {
    for (const text of ['symbol,table,offset,type\n"unterminated', 'wrong,header', 'symbol,table,offset,type\nD,coil,0']) {
        assert.throws(() => parseModbusAddressMap(text, 'csv'));
    }
    for (const text of ['{', '{}', '[]', '[null]']) {
        assert.throws(() => parseModbusAddressMap(text, 'json'));
    }
});
