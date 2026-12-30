const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const ts = require('typescript');

function load(relative, imports = {}) {
    const filename = path.join(__dirname, '../src/app', relative);
    const { outputText, diagnostics } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        fileName: filename,
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            experimentalDecorators: true
        },
        reportDiagnostics: true
    });
    assert.equal(diagnostics.length, 0);
    const exports = {};
    vm.runInNewContext(outputText, {
        exports, console, JSON, Map, Set,
        require: name => imports[name] || {}
    }, { filename });
    return exports;
}

test('home page handles a fresh project without an HMI layout', async () => {
    const decorator = () => () => {};
    class LayoutSettings {
        constructor() {
            this.start = '';
            this.navigation = { mode: 'over' };
            this.header = { height: 46 };
            this.loginonstart = false;
            this.hidenavigation = false;
        }
    }
    const { Utils } = load('_helpers/utils.ts', {
        '@angular/core': { Injectable: decorator, Pipe: decorator, PipeTransform: class {} },
        '@angular/platform-browser': { DomSanitizer: class {} }
    });
    const { HomeComponent } = load('home/home.component.ts', {
        '@angular/core': { Component: decorator, ViewChild: decorator, Inject: decorator },
        'rxjs/operators': { takeUntil: () => {}, filter: () => {} },
        '../_models/hmi': { LayoutSettings },
        '../_helpers/utils': { Utils }
    });

    const home = Object.create(HomeComponent.prototype);
    home.projectService = {
        getHmi: () => ({ views: [] }),
        isSecurityEnabled: () => true
    };
    home.isLoggedIn = () => false;
    home.onLogin = () => assert.fail('login must not be forced without loginonstart');
    home.isLoading = true;

    await home.loadHmi();

    assert.equal(home.isLoading, false);
    assert.equal(home.hmi.layout.loginonstart, false);
    assert.equal(home.hmi.layout.navigation.mode, 'over');
});
