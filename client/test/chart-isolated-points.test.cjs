const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const ts = require('typescript');

function load(relativePath) {
    const filename = path.join(__dirname, '../src/app', relativePath);
    const { outputText, diagnostics } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        fileName: filename,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        reportDiagnostics: true
    });
    assert.equal(diagnostics.length, 0);
    const exports = {};
    vm.runInNewContext(outputText, { exports, require: () => ({}) }, { filename });
    return exports;
}

const { isolatedPoints } = load('gui-helpers/ngx-uplot/isolated-points.ts');
const plain = value => JSON.parse(JSON.stringify(value));

test('a single sample among nulls is returned so it can be drawn as a point', () => {
    const values = [null, null, 5, null, null];
    assert.deepEqual(plain(isolatedPoints(values, 0, 4, true)), [2]);
    assert.deepEqual(plain(isolatedPoints(values, 0, 4, false)), [2]);
});

test('zero is a valid sample', () => {
    assert.deepEqual(plain(isolatedPoints([null, 0, null], 0, 2, true)), [1]);
});

test('with spanGaps, two or more samples are joined by the line', () => {
    assert.equal(isolatedPoints([1, null, null, 2], 0, 3, true), null);
});

test('without spanGaps, only samples with no neighbour are returned', () => {
    const values = [1, 2, null, 3, null, 4, 5, null, 6];
    assert.deepEqual(plain(isolatedPoints(values, 0, 8, false)), [3, 8]);
});

test('only the visible range is checked', () => {
    const values = [1, 2, 3, null, 7, null];
    assert.deepEqual(plain(isolatedPoints(values, 3, 5, true)), [4]);
    assert.deepEqual(plain(isolatedPoints(values, 2, 5, false)), [2, 4]);
});

test('an empty series returns null', () => {
    assert.equal(isolatedPoints([null, null], 0, 1, true), null);
    assert.equal(isolatedPoints([], 0, -1, false), null);
});
