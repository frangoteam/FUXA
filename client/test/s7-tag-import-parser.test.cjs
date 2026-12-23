const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const ts = require('typescript');

// Execute the shipped S7 tag importer dialog with the Angular/translate boundary
// replaced by minimal stubs, to exercise the SCL parser offsets.
function loadComponent() {
    const filename = path.join(__dirname, '../src/app/device/tag-import-s7/tag-import-s7.component.ts');
    const result = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        fileName: filename,
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            experimentalDecorators: true
        },
        reportDiagnostics: true
    });
    assert.equal(result.diagnostics.length, 0);
    const decorator = () => () => {};
    class Tag {
        constructor(id) {
            this.id = id;
            this.name = '';
            this.type = '';
            this.address = '';
            this.description = '';
        }
    }
    const exports = {};
    vm.runInNewContext(result.outputText, {
        exports,
        console,
        require: id => {
            switch (id) {
            case '@angular/core':
                return { Component: decorator, Inject: decorator };
            case '@angular/material/dialog':
                return { MAT_DIALOG_DATA: {}, MatDialogRef: class {} };
            case '@ngx-translate/core':
                return { TranslateService: class {} };
            case '../../_models/device':
                return { Tag, TAG_PREFIX: 'tag', Device: class {} };
            case '../../_helpers/utils':
                return { Utils: { getGUID: () => 'generated-id' } };
            default:
                return {};
            }
        }
    }, { filename });
    return exports;
}

function parse(text, dbNumber = 1) {
    const { TagImportS7Component } = loadComponent();
    const dialog = { value: null, close(v) { this.value = v; } };
    const translate = {
        instant: (key, params) => key + (params && params.type ? ':' + params.type : '')
    };
    const component = new TagImportS7Component(dialog, { device: { tags: {} }, tags: [] }, translate);
    component.dbNumber = dbNumber;
    component.parse(text, 'test.db');
    return { component, dialog };
}

function rows(component) {
    // The component runs in its own VM realm; copy to plain arrays of this realm.
    return JSON.parse(JSON.stringify(component.rows.map(r => [r.name, r.fuxaType, r.address, r.status])));
}

test('standard DB aligns multi-byte members to an even byte and keeps SInt as one byte', () => {
    const { component } = parse(`DATA_BLOCK "DB1"
{ S7_Optimized_Access := 'FALSE' }
VERSION : 0.1
   STRUCT
      a : Int;
      b : Real;
      c : SInt;
      d : Int;
   END_STRUCT;
BEGIN
END_DATA_BLOCK`);
    assert.equal(component.parseError, '');
    assert.deepEqual(rows(component), [
        ['a', 'Int', 'DB1.DBW0', 'new'],
        ['b', 'Real', 'DB1.DBD2', 'new'],
        ['c', 'Byte', 'DB1.DBB6', 'new'],
        ['d', 'Int', 'DB1.DBW8', 'new']
    ]);
});

test('nested struct starts on an even byte, names its members and keeps parsing after END_STRUCT', () => {
    const { component } = parse(`DATA_BLOCK "DB1"
{ S7_Optimized_Access := 'FALSE' }
   STRUCT
      x : Bool;
      Motor : Struct
         run : Bool;
         speed : Int;
      END_STRUCT;
      after : Int;
   END_STRUCT;`);
    assert.equal(component.parseError, '');
    assert.deepEqual(rows(component), [
        ['x', 'Bool', 'DB1.DBX0.0', 'new'],
        ['Motor.run', 'Bool', 'DB1.DBX2.0', 'new'],
        ['Motor.speed', 'Int', 'DB1.DBW4', 'new'],
        ['after', 'Int', 'DB1.DBW6', 'new']
    ]);
});

test('member attributes do not break the line nor shift the following offsets', () => {
    const { component } = parse(`DATA_BLOCK "DB1"
{ S7_Optimized_Access := 'FALSE' }
   STRUCT
      a : Int;
      hidden { ExternalAccessible := 'False'; ExternalVisible := 'False' } : Int;
      b : Int;
   END_STRUCT;`);
    assert.equal(component.parseError, '');
    assert.deepEqual(rows(component), [
        ['a', 'Int', 'DB1.DBW0', 'new'],
        ['hidden', 'Int', 'DB1.DBW2', 'new'],
        ['b', 'Int', 'DB1.DBW4', 'new']
    ]);
});

test('an optimized DB is refused instead of generating absolute addresses', () => {
    const { component } = parse(`DATA_BLOCK "DB1"
{ S7_Optimized_Access := 'TRUE' }
   STRUCT
      a : Int;
   END_STRUCT;`);
    assert.equal(component.parseError, 'device.import-err-optimized');
    assert.equal(component.rows.length, 0);
});

test('missing DB number blocks the parse and changing it re-parses the loaded file', () => {
    const text = `DATA_BLOCK "DB32"
{ S7_Optimized_Access := 'FALSE' }
   STRUCT
      a : Int;
   END_STRUCT;`;
    const { component } = parse(text, null);
    assert.equal(component.parseError, 'device.import-err-db');
    assert.equal(component.rows.length, 0);
    component.loadedText = text;
    component.loadedFileName = 'test.db';
    component.dbNumber = 32;
    component.onDbNumberChange();
    assert.equal(component.parseError, '');
    assert.deepEqual(rows(component), [['a', 'Int', 'DB32.DBW0', 'new']]);
});

test('all new rows start selected and unchecking excludes them from the import', () => {
    const { component, dialog } = parse(`DATA_BLOCK "DB1"
{ S7_Optimized_Access := 'FALSE' }
   STRUCT
      a : Int;
      b : Int;
      c : Int;
   END_STRUCT;`);
    assert.equal(component.selectedCount, 3);
    assert.equal(component.allVisibleSelected, true);
    component.rows.find(r => r.name === 'b').selected = false;
    assert.equal(component.selectedCount, 2);
    assert.equal(component.allVisibleSelected, false);
    component.add();
    assert.deepEqual(JSON.parse(JSON.stringify(dialog.value.map(t => [t.name, t.address]))), [
        ['a', 'DB1.DBW0'],
        ['c', 'DB1.DBW4']
    ]);
    component.toggleVisible(false);
    assert.equal(component.selectedCount, 0);
    component.toggleVisible(true);
    assert.equal(component.selectedCount, 3);
});

test('a nested struct is padded to an even length and byte members keep their offset', () => {
    const { component } = parse(`DATA_BLOCK "DB1"
{ S7_Optimized_Access := 'FALSE' }
   STRUCT
      A : Struct
         B : Struct
            f : Bool;
         END_STRUCT;
         g : Byte;
      END_STRUCT;
      h : Bool;
      i : Byte;
   END_STRUCT;`);
    assert.equal(component.parseError, '');
    assert.deepEqual(rows(component), [
        ['A.B.f', 'Bool', 'DB1.DBX0.0', 'new'],
        ['A.g', 'Byte', 'DB1.DBB2', 'new'],
        ['h', 'Bool', 'DB1.DBX4.0', 'new'],
        ['i', 'Byte', 'DB1.DBB5', 'new']
    ]);
});
