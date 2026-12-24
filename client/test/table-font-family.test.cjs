const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const tableDir = path.join(__dirname, '../src/app/gauges/controls/html-table');
const tableTemplate = fs.readFileSync(path.join(tableDir, 'data-table/data-table.component.html'), 'utf8');
const propertyTemplate = fs.readFileSync(path.join(tableDir, 'table-property/table-property.component.html'), 'utf8');
const propertyStyles = fs.readFileSync(path.join(tableDir, 'table-property/table-property.component.scss'), 'utf8');
const propertySource = fs.readFileSync(path.join(tableDir, 'table-property/table-property.component.ts'), 'utf8');

test('the header and row cells of the table use their configured font', () => {
    const headerCell = tableTemplate.match(/<th\b[^>]*>/);
    const rowCell = tableTemplate.match(/<td\b[^>]*>/);
    assert.ok(headerCell && rowCell, 'the table must have a header and a row cell');
    assert.match(headerCell[0], /\[style\.fontFamily\]="tableOptions\.header\.fontFamily"/);
    assert.match(rowCell[0], /'font-family': tableOptions\.row\.fontFamily/);
});

for (const part of ['header', 'row']) {
    test(`the table settings offer the shared font list for the ${part}`, () => {
        const field = propertyTemplate.match(new RegExp(
            `<span>{{'slider\\.property-font' \\| translate}}</span>\\s*<mat-select \\[\\(value\\)\\]="options\\.${part}\\.fontFamily" \\(selectionChange\\)="onTableChanged\\(\\)">[\\s\\S]*?</mat-select>`
        ));
        assert.ok(field, `the ${part} settings must have a font selection`);
        assert.match(field[0], /<mat-option \*ngFor="let font of fonts" \[style\.fontFamily\]="font" \[value\]="font">\s*{{font}}\s*<\/mat-option>/);
        assert.match(field[0], /<mat-option \[value\]="null"><\/mat-option>/, 'a chosen font can be removed again');
        assert.match(propertySource, /fonts = Define\.fonts;/);
    });
}

test('the font size label uses the whole width of its field', () => {
    assert.match(propertyStyles, /\.section-inline-number span\s*\{\s*width:\s*100%;/);
});
