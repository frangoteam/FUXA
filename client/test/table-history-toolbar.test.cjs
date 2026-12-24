const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const componentDir = path.join(__dirname, '../src/app/gauges/controls/html-table/data-table');
const template = fs.readFileSync(path.join(componentDir, 'data-table.component.html'), 'utf8');
const styles = fs.readFileSync(path.join(componentDir, 'data-table.component.scss'), 'utf8');

test('the refresh icon is centered on the row below the toolbar', () => {
    const refresh = template.match(/<div\b[^>]*class="reload-btn"[^>]*>/);
    const toolbarHeight = styles.match(/\.table-toolbar\s*\{\s*height:\s*(\d+)px/);
    const refreshRule = styles.match(/\.reload-btn\s*\{([^}]*)\}/);
    assert.ok(refresh && toolbarHeight && refreshRule, 'the refresh icon and the toolbar must have a layout rule');
    assert.ok(refresh[0].includes(`[style.top.px]="withToolbar ? ${toolbarHeight[1]} : 0"`), 'the icon area must start at the end of the toolbar');
    assert.match(refresh[0], /\[style\.height\.px\]="tableOptions\.header\.show \? tableOptions\.header\.height : tableOptions\.row\.height"/);
    assert.match(refreshRule[1], /display:\s*flex/);
    assert.match(refreshRule[1], /align-items:\s*center/);
    assert.match(styles, /\.small-icon-button\s*\{[^}]*padding:\s*0;/, 'the default padding leaves no room for the icon');
});

test('the paginator has the toolbar height and the button icons are centered', () => {
    assert.match(styles, /::ng-deep \.data-table-paginator \.mat-mdc-paginator-container\s*\{\s*min-height:\s*unset;\s*height:\s*42px;/);
    assert.match(styles, /\.moka-toolbar-button \.mat-icon\s*\{\s*margin:\s*0;/);
});

test('the page size has the row color of the paginator', () => {
    assert.match(template, /<mat-paginator\b[^>]*class="data-table-paginator" \[style\.color\]="tableOptions\.row\.color"/);
    assert.match(styles, /::ng-deep \.data-table-paginator \.mat-mdc-select\s*\{\s*color:\s*inherit;/);
});
