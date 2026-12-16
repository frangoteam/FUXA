import { Component, EventEmitter, Input, OnChanges, OnInit, Output, SimpleChanges } from '@angular/core';

import { View } from '../../../_models/hmi';
import { PlaceholderDevice } from '../../../_models/device';
import { GaugesManager } from '../../gauges.component';
import { VariableMapItemType } from '../flex-variable-map/flex-variable-map.component';

@Component({
    selector: 'flex-variables-mapping',
    templateUrl: './flex-variables-mapping.component.html',
    styleUrls: ['./flex-variables-mapping.component.scss'],
    standalone: false
})
export class FlexVariablesMappingComponent implements OnInit, OnChanges {
    @Input() view: View;
    @Input() mapping: any;
    @Input() data: any;
    @Output() mappingChange: EventEmitter<any> = new EventEmitter();

    public placeholders;

    constructor(private gaugesManager: GaugesManager) {
    }

    ngOnInit() {
        if (!this.mapping) {
            this.mapping = [];
        }
    }

    ngOnChanges(changes: SimpleChanges) {
        if (changes.view) {
            this.placeholders = null;
        }
    }

    get viewPlaceholders() {
        if (this.placeholders) {
            return this.placeholders;
        }
        let viewVariables = {};
        if (this.view) {
            Object.values(this.view.items).forEach((item) => {
                if (item && item.property) {
                    if (item.property.variableId) {
                        this.assignVariableTo(item.property, viewVariables);
                    }
                    if (item.property.actions) {
                        Object.values(item.property.actions).forEach((action) => {
                            this.assignVariableTo(action, viewVariables);
                        });
                    }
                    if (item.property.events) {
                        Object.values(item.property.events).forEach((event) => {
                            if (event['actoptions'] && event['actoptions']['variableId']) {
                                this.assignVariableTo(event['actoptions'], viewVariables);
                            } else if (event['actoptions'] && event['actoptions']['variable']) {
                                this.assignVariableTo(event['actoptions']['variable'], viewVariables);
                            }
                        });
                    }
                    // placeholders of signals not in property (chart lines, graph sources)
                    this.gaugesManager.getBindSignals(item)?.filter(signalId => signalId?.startsWith(PlaceholderDevice.id)).forEach(variableId => {
                        this.assignVariableTo({ variableId }, viewVariables);
                    });
                }
            });
        }
        this.placeholders = Object.values(viewVariables);
        return this.placeholders;
    }

    protected assignVariableTo(object, target) {
        let variable = {
            variableId: object['variableId']
        };
        target[variable.variableId] = variable;
    }

    addVariableMapping($event) {
        $event.preventDefault();
        this.mapping.push(<VariableMapItemType>{
            from: {},
            to: {},
        });
    }

    addAllTemplateVariables($event) {
        $event.preventDefault();
        if (!this.mapping) {
            this.mapping = [];
        }
        const existing = new Set(this.mapping.map((m: any) => m?.from?.variableId).filter(Boolean));
        this.viewPlaceholders.forEach((p: any) => {
            const id = p?.variableId;
            if (id?.startsWith(PlaceholderDevice.id) && !existing.has(id)) {
                this.mapping.push(<VariableMapItemType>{
                    from: { variableId: id },
                    to: {},
                });
                existing.add(id);
            }
        });
        this.onChange();
    }

    removeVariableMapping($event, i) {
        $event.preventDefault();
        this.mapping.splice(i, 1);
    }

    public onChange() {
        this.mappingChange.emit(this.mapping);
    }
}
