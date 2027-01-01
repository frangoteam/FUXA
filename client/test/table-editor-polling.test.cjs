'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const rxjs = require('rxjs');
const rxjsOperators = require('rxjs/operators');

function loadTs(relative, imports, globals = {}) {
    const filename = path.join(__dirname, '../src/app', relative);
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
    const exports = {};
    vm.runInNewContext(result.outputText, {
        exports,
        console,
        require: id => imports[id] || {},
        setTimeout,
        clearTimeout,
        ...globals
    }, { filename });
    return exports;
}

function createHarness(tableIds = ['OXC_table_1']) {
    let now = 0;
    const activeTimers = new Set();

    function fakeTimer(dueTime, period) {
        return new rxjs.Observable(subscriber => {
            const entry = {
                period,
                nextAt: now + dueTime,
                count: 0,
                subscriber
            };
            activeTimers.add(entry);
            if (dueTime === 0) {
                subscriber.next(entry.count++);
                if (period === undefined) {
                    activeTimers.delete(entry);
                    subscriber.complete();
                    return;
                }
                entry.nextAt = now + period;
            }
            return () => {
                activeTimers.delete(entry);
            };
        });
    }

    function tick(ms) {
        const target = now + ms;
        while (true) {
            let nextEntry = null;
            for (const entry of activeTimers) {
                if (entry.nextAt <= target && (!nextEntry || entry.nextAt < nextEntry.nextAt)) {
                    nextEntry = entry;
                }
            }
            if (!nextEntry) {
                break;
            }
            now = nextEntry.nextAt;
            if (nextEntry.period === undefined) {
                activeTimers.delete(nextEntry);
                nextEntry.subscriber.next(nextEntry.count++);
                nextEntry.subscriber.complete();
            } else {
                nextEntry.nextAt += nextEntry.period;
                nextEntry.subscriber.next(nextEntry.count++);
            }
        }
        now = target;
    }

    const controlledRxjs = { ...rxjs, timer: fakeTimer };
    const decorator = () => () => {};
    class EventEmitter {
        emit() {}
    }
    const angularCore = {
        Component: decorator,
        Injectable: decorator,
        Input: decorator,
        Output: decorator,
        ViewChild: decorator,
        EventEmitter
    };

    const TableType = {
        data: 'data',
        history: 'history',
        alarms: 'alarms',
        alarmsHistory: 'alarmsHistory',
        reports: 'reports'
    };
    const TableCellType = {
        label: 'label',
        variable: 'variable',
        timestamp: 'timestamp',
        device: 'device'
    };
    const TableRangeType = {
        last1h: 'table.rangetype-last1h',
        last1d: 'table.rangetype-last1d',
        last3d: 'table.rangetype-last3d'
    };
    const TableCellAlignType = { left: 'left', center: 'center', right: 'right' };
    const GaugeEventType = { select: 'shapes.event-select' };
    class DaqQuery {}
    class TableCell {}
    class TableColumn {
        constructor(id, type, label) {
            this.id = id;
            this.type = type;
            this.label = label;
        }
    }
    class GaugeSettings {
        constructor(id, type) {
            this.id = id;
            this.type = type;
        }
    }
    class GaugeStatus {}
    class Variable {}

    const hmiModel = {
        DaqQuery,
        TableType,
        TableCellType,
        TableCell,
        TableColumn,
        TableRangeType,
        TableCellAlignType,
        GaugeEventType,
        GaugeSettings,
        GaugeStatus,
        Variable
    };

    const containers = new Map();
    const elements = new Map();
    for (const id of tableIds) {
        const container = {
            innerHTML: '',
            children: [],
            appendChild(node) {
                this.children.push(node);
            }
        };
        containers.set(id, container);
        elements.set(id, {
            id,
            attrs: {},
            container,
            setAttribute(name, value) {
                this.attrs[name] = value;
            }
        });
    }

    const documentStub = {
        getElementById: id => elements.get(id) || null
    };

    let guidCounter = 0;
    const utils = {
        Utils: {
            getEnumKey: (enumObj, value) => Object.keys(enumObj).find(key => enumObj[key] === value),
            getShortGUID: (prefix = '') => `${prefix}${++guidCounter}`,
            isNullOrUndefined: value => value === null || value === undefined,
            isNumeric: value => !isNaN(parseFloat(value)) && isFinite(value),
            searchTreeStartWith: ele => ele.container
        }
    };

    class MatTableDataSource {
        constructor(data = []) {
            this.data = data;
        }
    }

    const dataTableModule = loadTs('gauges/controls/html-table/data-table/data-table.component.ts', {
        '@angular/core': angularCore,
        '@angular/material/table': { MatTableDataSource },
        '@angular/material/paginator': {},
        '@angular/material/menu': {},
        '@angular/material/sort': {},
        '@angular/material/dialog': {},
        '@ngx-translate/core': {},
        '../../../../_helpers/utils': utils,
        '../../../../gui-helpers/daterange-dialog/daterange-dialog.component': {},
        '../../../../_models/hmi': hmiModel,
        'fecha': { format: () => '2027.01.01 00:00:00' },
        'rxjs': controlledRxjs,
        'rxjs/operators': rxjsOperators,
        '../../../../_services/data-converter.service': {},
        '../../../../_services/script.service': {},
        '../../../../_services/project.service': {},
        '../../../../_models/script': { SCRIPT_PARAMS_MAP: 'params' },
        '../../../../_services/hmi.service': {},
        '../../../../_models/alarm': {
            AlarmColumnsType: {},
            AlarmPriorityType: { high: 'high' },
            AlarmStatusType: { N: 'active' }
        },
        '../../../../_services/reports.service': {},
        '../../../../_models/report': { ReportColumnsType: {} },
        'file-saver': {},
        '../../../../_services/command.service': {},
        '../../../../_services/language.service': {},
        '../../../gauge-base/gauge-base.component': { GaugeBaseComponent: class {} }
    });

    const htmlTableModule = loadTs('gauges/controls/html-table/html-table.component.ts', {
        '@angular/core': angularCore,
        '../../../_models/hmi': hmiModel,
        '../../../_helpers/utils': utils,
        '../../gauge-property/gauge-property.component': { GaugeDialogType: { Table: 'table' } },
        './data-table/data-table.component': dataTableModule,
        '../../../_models/alarm': {},
        '../../../_models/report': {}
    }, { document: documentStub });

    const stubGauge = tag => ({ TypeTag: tag, LabelTag: tag, prefix: tag });
    const gaugesModule = loadTs('gauges/gauges.component.ts', {
        '@angular/core': angularCore,
        '../_services/hmi.service': {},
        '../_models/chart': { ChartRangeType: {}, ChartViewType: {} },
        '../_models/hmi': hmiModel,
        './controls/value/value.component': { ValueComponent: stubGauge('svg-ext-value') },
        './gauge-property/gauge-property.component': { GaugeDialogType: {} },
        './controls/html-input/html-input.component': { HtmlInputComponent: stubGauge('svg-ext-html_input') },
        './controls/html-button/html-button.component': { HtmlButtonComponent: stubGauge('svg-ext-html_button') },
        './controls/html-select/html-select.component': { HtmlSelectComponent: stubGauge('svg-ext-html_select') },
        './controls/html-chart/html-chart.component': { HtmlChartComponent: stubGauge('svg-ext-html_chart') },
        './controls/html-graph/html-graph.component': { HtmlGraphComponent: stubGauge('svg-ext-html_graph') },
        './controls/html-bag/html-bag.component': { HtmlBagComponent: stubGauge('svg-ext-html_bag') },
        './controls/html-switch/html-switch.component': { HtmlSwitchComponent: stubGauge('svg-ext-html_switch') },
        './controls/gauge-progress/gauge-progress.component': { GaugeProgressComponent: stubGauge('svg-ext-gauge_progress') },
        './controls/gauge-semaphore/gauge-semaphore.component': { GaugeSemaphoreComponent: stubGauge('svg-ext-gauge_semaphore') },
        './shapes/shapes.component': { ShapesComponent: stubGauge('svg-ext-shapes') },
        './shapes/proc-eng/proc-eng.component': { ProcEngComponent: stubGauge('svg-ext-proceng') },
        './shapes/ape-shapes/ape-shapes.component': { ApeShapesComponent: stubGauge('svg-ext-apeshapes') },
        './controls/pipe/pipe.component': { PipeComponent: stubGauge('svg-ext-pipe') },
        './controls/slider/slider.component': { SliderComponent: stubGauge('svg-ext-slider') },
        '../_helpers/windowref': {},
        '../_helpers/utils': utils,
        './controls/html-chart/chart-uplot/chart-uplot.component': {},
        '../gui-helpers/ngx-gauge/ngx-gauge.component': {},
        '../gui-helpers/ngx-nouislider/ngx-nouislider.component': {},
        './controls/html-graph/graph-base/graph-base.component': {},
        './controls/html-iframe/html-iframe.component': { HtmlIframeComponent: stubGauge('svg-ext-html_iframe') },
        './controls/html-table/html-table.component': htmlTableModule,
        './controls/html-table/data-table/data-table.component': dataTableModule,
        './controls/html-scheduler/html-scheduler.component': { HtmlSchedulerComponent: stubGauge('svg-ext-own_ctrl-scheduler') },
        './controls/html-recipe/html-recipe.component': { HtmlRecipeComponent: stubGauge('svg-ext-own_ctrl-recipe') },
        '../gui-helpers/ngx-uplot/ngx-uplot.component': {},
        './gauge-base/gauge-base.component': { GaugeBaseComponent: class {} },
        './controls/html-image/html-image.component': { HtmlImageComponent: stubGauge('svg-ext-html_image') },
        './controls/panel/panel.component': { PanelComponent: stubGauge('svg-ext-own_ctrl-panel') },
        '../fuxa-view/fuxa-view.component': {},
        '../_services/auth.service': {},
        '../_models/device': { DevicesUtils: {} },
        './controls/html-video/html-video.component': { HtmlVideoComponent: stubGauge('svg-ext-html_video') }
    }, { document: documentStub });

    let alarmPollCount = 0;
    let reportPollCount = 0;
    const hmiService = {
        onVariableChanged: new rxjs.Subject(),
        onDaqResult: new rxjs.Subject(),
        addSignal() {},
        queryDaqValues() {},
        getAlarmsValues() {
            alarmPollCount++;
            return rxjs.of([]);
        }
    };
    const reportsService = {
        getReportsQuery() {
            reportPollCount++;
            return rxjs.of([]);
        }
    };
    const translateService = {
        get: key => rxjs.of(key),
        instant: key => key
    };
    const languageService = {
        getTranslation: text => text
    };

    const createdRefs = [];
    const resolver = { resolveComponentFactory: component => component };
    const viewContainerRef = {
        createComponent(ComponentClass) {
            const instance = new ComponentClass(
                {}, // dataService
                {}, // projectService
                hmiService,
                {}, // scriptService
                reportsService,
                languageService,
                {}, // commandService
                {}, // dialog
                translateService
            );
            let initialized = false;
            const ref = {
                instance,
                destroyCalls: 0,
                destroyed: false,
                location: { nativeElement: { id: `el_${createdRefs.length}` } },
                changeDetectorRef: {
                    detectChanges() {
                        if (!initialized) {
                            initialized = true;
                            instance.ngOnInit();
                        }
                    }
                },
                destroy() {
                    this.destroyCalls++;
                    if (!this.destroyed) {
                        this.destroyed = true;
                        instance.ngOnDestroy();
                    }
                }
            };
            createdRefs.push(ref);
            return ref;
        }
    };

    const gaugesManager = new gaugesModule.GaugesManager(hmiService, { checkPermission: () => true }, {});

    function makeTableSettings(id, type, fontSize = 12) {
        const options = dataTableModule.DataTableComponent.DefaultOptions();
        options.header.fontSize = fontSize;
        return {
            id,
            name: `table_${id}`,
            type: htmlTableModule.HtmlTableComponent.TypeTag,
            property: {
                id: null,
                type,
                options,
                events: []
            }
        };
    }

    return {
        TableType,
        HtmlTableComponent: htmlTableModule.HtmlTableComponent,
        gaugesManager,
        resolver,
        viewContainerRef,
        createdRefs,
        activeTimers,
        elements,
        tick,
        makeTableSettings,
        getAlarmPollCount: () => alarmPollCount,
        resetAlarmPollCount: () => { alarmPollCount = 0; },
        getReportPollCount: () => reportPollCount,
        resetReportPollCount: () => { reportPollCount = 0; }
    };
}

test('repeated editor updates to an alarms table destroy prior component refs and leave one active poll', () => {
    const h = createHarness(['OXC_alarms_1']);
    const ga = h.makeTableSettings('OXC_alarms_1', h.TableType.data, 12);

    h.gaugesManager.initElementAdded(ga, h.resolver, h.viewContainerRef, false);
    assert.equal(h.activeTimers.size, 0);

    ga.property.type = h.TableType.alarms;
    h.gaugesManager.initInEditor(ga, h.resolver, h.viewContainerRef);
    assert.equal(h.activeTimers.size, 1);

    for (let i = 1; i <= 5; i++) {
        ga.property.options.header.fontSize = 12 + i;
        h.gaugesManager.initInEditor(ga, h.resolver, h.viewContainerRef);
    }

    assert.equal(h.createdRefs.length, 7);
    for (let i = 0; i < h.createdRefs.length - 1; i++) {
        assert.equal(h.createdRefs[i].destroyed, true, `ref ${i} should be destroyed`);
        assert.equal(h.createdRefs[i].destroyCalls, 1, `ref ${i} should be destroyed once`);
    }
    const latest = h.createdRefs[h.createdRefs.length - 1];
    assert.equal(latest.destroyed, false);
    assert.equal(h.gaugesManager.mapGauges[ga.id], latest.instance);
    assert.equal(h.activeTimers.size, 1);

    h.resetAlarmPollCount();
    h.tick(7500);
    assert.equal(h.getAlarmPollCount(), 3);
});

test('changing an alarms table to a data table in the editor stops alarms polling', () => {
    const h = createHarness(['OXC_alarms_1']);
    const ga = h.makeTableSettings('OXC_alarms_1', h.TableType.alarms, 12);

    h.gaugesManager.initElementAdded(ga, h.resolver, h.viewContainerRef, false);
    assert.equal(h.activeTimers.size, 1);

    ga.property.type = h.TableType.data;
    h.gaugesManager.initInEditor(ga, h.resolver, h.viewContainerRef);

    assert.equal(h.createdRefs[0].destroyed, true);
    assert.equal(h.createdRefs[1].destroyed, false);
    assert.equal(h.activeTimers.size, 0);

    h.resetAlarmPollCount();
    h.tick(7500);
    assert.equal(h.getAlarmPollCount(), 0);
});

test('repeated editor updates to a reports table destroy prior component refs and leave one active poll', () => {
    const h = createHarness(['OXC_reports_1']);
    const ga = h.makeTableSettings('OXC_reports_1', h.TableType.reports, 12);

    h.gaugesManager.initElementAdded(ga, h.resolver, h.viewContainerRef, false);
    for (let i = 1; i <= 3; i++) {
        ga.property.options.header.fontSize = 12 + i;
        h.gaugesManager.initInEditor(ga, h.resolver, h.viewContainerRef);
    }

    assert.equal(h.createdRefs.length, 4);
    for (let i = 0; i < 3; i++) {
        assert.equal(h.createdRefs[i].destroyed, true);
        assert.equal(h.createdRefs[i].destroyCalls, 1);
    }
    assert.equal(h.activeTimers.size, 1);

    h.resetReportPollCount();
    h.tick(300000);
    assert.equal(h.getReportPollCount(), 1);
});

test('direct HtmlTableComponent.detectChange destroys the prior component ref on the same container', () => {
    const h = createHarness(['OXC_direct_1']);
    const ga = h.makeTableSettings('OXC_direct_1', h.TableType.alarms, 12);

    h.HtmlTableComponent.detectChange(ga, h.resolver, h.viewContainerRef);
    h.HtmlTableComponent.detectChange(ga, h.resolver, h.viewContainerRef);
    h.HtmlTableComponent.detectChange(ga, h.resolver, h.viewContainerRef);

    assert.equal(h.createdRefs.length, 3);
    assert.equal(h.createdRefs[0].destroyed, true);
    assert.equal(h.createdRefs[0].destroyCalls, 1);
    assert.equal(h.createdRefs[1].destroyed, true);
    assert.equal(h.createdRefs[1].destroyCalls, 1);
    assert.equal(h.createdRefs[2].destroyed, false);
    assert.equal(h.activeTimers.size, 1);

    h.resetAlarmPollCount();
    h.tick(7500);
    assert.equal(h.getAlarmPollCount(), 3);
});

test('updating one alarms table does not destroy a sibling alarms table', () => {
    const h = createHarness(['OXC_alarms_1', 'OXC_alarms_2']);
    const ga1 = h.makeTableSettings('OXC_alarms_1', h.TableType.alarms, 12);
    const ga2 = h.makeTableSettings('OXC_alarms_2', h.TableType.alarms, 12);

    h.gaugesManager.initElementAdded(ga1, h.resolver, h.viewContainerRef, false);
    h.gaugesManager.initElementAdded(ga2, h.resolver, h.viewContainerRef, false);
    const siblingRef = h.createdRefs[1];

    ga1.property.options.header.fontSize = 14;
    h.gaugesManager.initInEditor(ga1, h.resolver, h.viewContainerRef);
    ga1.property.options.header.fontSize = 16;
    h.gaugesManager.initInEditor(ga1, h.resolver, h.viewContainerRef);

    assert.equal(siblingRef.destroyed, false);
    assert.equal(h.activeTimers.size, 2);

    h.resetAlarmPollCount();
    h.tick(7500);
    assert.equal(h.getAlarmPollCount(), 6);
});

test('re-adding a table in the editor with a replaced DOM container destroys the prior instance', () => {
    const h = createHarness(['OXC_alarms_1']);
    const ga = h.makeTableSettings('OXC_alarms_1', h.TableType.alarms, 12);

    h.gaugesManager.initElementAdded(ga, h.resolver, h.viewContainerRef, false);
    assert.equal(h.activeTimers.size, 1);

    const newContainer = {
        innerHTML: '',
        children: [],
        appendChild(node) {
            this.children.push(node);
        }
    };
    h.elements.set(ga.id, {
        id: ga.id,
        attrs: {},
        container: newContainer,
        setAttribute(name, value) {
            this.attrs[name] = value;
        }
    });

    h.gaugesManager.initElementAdded(ga, h.resolver, h.viewContainerRef, false);
    assert.equal(h.createdRefs.length, 2);
    assert.equal(h.createdRefs[0].destroyed, true);
    assert.equal(h.createdRefs[0].destroyCalls, 1);
    assert.equal(h.createdRefs[1].destroyed, false);
    assert.equal(h.activeTimers.size, 1);

    h.resetAlarmPollCount();
    h.tick(7500);
    assert.equal(h.getAlarmPollCount(), 3);
});

test('editor update still destroys the prior instance if the DOM element is missing', () => {
    const h = createHarness(['OXC_alarms_1']);
    const ga = h.makeTableSettings('OXC_alarms_1', h.TableType.alarms, 12);

    h.gaugesManager.initElementAdded(ga, h.resolver, h.viewContainerRef, false);
    assert.equal(h.activeTimers.size, 1);

    h.elements.delete(ga.id);
    h.gaugesManager.initInEditor(ga, h.resolver, h.viewContainerRef);

    assert.equal(h.createdRefs[0].destroyed, true);
    assert.equal(h.createdRefs[0].destroyCalls, 1);
    assert.equal(h.gaugesManager.mapGauges[ga.id], undefined);
    assert.equal(h.activeTimers.size, 0);
});
