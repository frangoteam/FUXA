/* eslint-disable @angular-eslint/component-class-suffix */
import { Component, OnInit, AfterViewInit, ViewChild, Input, Output, EventEmitter, ChangeDetectionStrategy } from '@angular/core';
import { MatDialog as MatDialog } from '@angular/material/dialog';
import { ChangeDetectorRef } from '@angular/core';
import { MatTable as MatTable, MatTableDataSource as MatTableDataSource } from '@angular/material/table';
import { MatPaginator as MatPaginator } from '@angular/material/paginator';
import { MatMenuTrigger as MatMenuTrigger } from '@angular/material/menu';
import { MatSort } from '@angular/material/sort';
import { SelectionModel } from '@angular/cdk/collections';
import { TranslateService } from '@ngx-translate/core';

import { TagOptionType, TagOptionsComponent } from './../tag-options/tag-options.component';
import { Tag, Device, DeviceType, TAG_PREFIX, TagScaleModeType } from '../../_models/device';
import { ProjectService } from '../../_services/project.service';
import { HmiService } from '../../_services/hmi.service';
import { ConfirmDialogComponent } from '../../gui-helpers/confirm-dialog/confirm-dialog.component';
import { Utils } from '../../_helpers/utils';
import { TagPropertyService } from '../tag-property/tag-property.service';
import { PermissionData, PermissionDialogComponent, hasPermissionForMode } from '../../gauges/gauge-property/permission-dialog/permission-dialog.component';
import { SettingsService } from '../../_services/settings.service';

@Component({
    selector: 'app-device-list',
    templateUrl: './device-list.component.html',
    styleUrls: ['./device-list.component.scss'],
    changeDetection: ChangeDetectionStrategy.OnPush
})
export class DeviceListComponent implements OnInit, AfterViewInit {

    readonly defAllColumns = ['select', 'name', 'address', 'device', 'type', 'scale', 'value', 'timestamp', 'description', 'warning', 'uns', 'logger', 'options', 'remove'];
    readonly defAllExtColumns = ['select', 'name', 'address', 'device', 'type', 'scale', 'value', 'timestamp', 'quality', 'description', 'warning', 'uns', 'logger', 'options', 'remove'];
    readonly defInternalColumns = ['select', 'name', 'device', 'type', 'value', 'timestamp', 'description', 'options', 'remove'];
    readonly defGpipColumns = ['select', 'name', 'device', 'address', 'direction', 'scale', 'value', 'timestamp', 'description', 'uns', 'logger', 'options', 'remove'];
    readonly defWebcamColumns = ['select', 'name', 'device', 'address', 'value', 'timestamp', 'description', 'uns', 'logger', 'options', 'remove'];
    readonly defAllRowWidth = 1400;
    readonly defClientRowWidth = 1400;
    readonly defInternalRowWidth = 1200;

    displayedColumns = this.defAllColumns;

    dataSource = new MatTableDataSource([]);
    selection = new SelectionModel<Element>(true, []);
    devices: Device[];
    deviceType = DeviceType;
    tableWidth = this.defAllRowWidth;
    tagsMap = {};
    deviceSelected: Device = null;
    isDeviceToEdit = true;
    isWithOptions = true;

    @Input() readonly = false;
    @Output() save = new EventEmitter();
    @Output() goto = new EventEmitter();

    @ViewChild(MatTable, {static: false}) table: MatTable<any>;
    @ViewChild(MatSort, {static: false}) sort: MatSort;
    @ViewChild(MatMenuTrigger, {static: false}) trigger: MatMenuTrigger;
    @ViewChild(MatPaginator, {static: false}) paginator: MatPaginator;

    constructor(private dialog: MatDialog,
        private hmiService: HmiService,
        private translateService: TranslateService,
        private changeDetector: ChangeDetectorRef,
        private projectService: ProjectService,
        private tagPropertyService: TagPropertyService,
        private settingsService: SettingsService
        ) { }

    ngOnInit() {
        this.devices = this.projectService.getDevices();
        if (!this.deviceSelected && this.devices) {
            this.deviceSelected = this.devices[0];
        }
    }

    ngAfterViewInit() {
        this.dataSource.paginator = this.paginator;
        this.dataSource.sort = this.sort;
        const defaultSortingDataAccessor = this.dataSource.sortingDataAccessor;
        this.dataSource.sortingDataAccessor = (tag: Tag, column: string) =>
            column === 'scale' ? this.getScaleMode(tag) : defaultSortingDataAccessor(tag, column);
    }

    mapTags() {
        this.devices = this.projectService.getDevices();
        Object.values(this.devices).forEach(d => {
            if (d.tags) {
                Object.values(d.tags).forEach((t: Tag) => {
                    this.tagsMap[t.id] = t;
                });
            }
        });
        this.setSelectedDevice(this.deviceSelected);
    }

    private bindToTable(tags) {
        if (!tags) {
            tags = {};
        }
        this.dataSource.data = Object.values(tags);
        this.hmiService.viewsTagsSubscribe(Object.keys(tags));
    }

    onDeviceChange(source) {
        this.dataSource.data = [];
        this.deviceSelected = source.value;
        this.setSelectedDevice(this.deviceSelected);
    }

    setSelectedDevice(device: Device) {
        this.devices = this.projectService.getDevices();
        this.updateDeviceValue();
        if (!device) {
            return;
        }
        this.isDeviceToEdit = !Device.isWebApiProperty(device);
        Object.values(this.devices).forEach(d => {
            if (d.name === device.name) {
                this.deviceSelected = d;
                this.bindToTable(this.deviceSelected.tags);
            }
        });
        if (this.deviceSelected.type === DeviceType.internal) {
            this.displayedColumns = this.defInternalColumns;
            this.tableWidth = this.defInternalRowWidth;
        } else if (this.deviceSelected.type === DeviceType.GPIO) {
            this.displayedColumns = this.defGpipColumns;
            this.tableWidth = this.defAllRowWidth;
        } else if (this.deviceSelected.type === DeviceType.WebCam){
            this.displayedColumns = this.defWebcamColumns;
            this.tableWidth = this.defAllRowWidth;
        } else if (this.deviceSelected.type === DeviceType.REDIS) {
            this.displayedColumns = this.defAllExtColumns;
            this.tableWidth = this.defAllRowWidth;
        } else {
            this.displayedColumns = this.defAllColumns;
            this.tableWidth = this.defAllRowWidth;
        }
        this.isWithOptions = (this.deviceSelected.type === this.deviceType.internal || this.deviceSelected.type === DeviceType.WebCam) ? false : true;
    }

    onGoBack() {
        this.goto.emit();
    }

    onRemoveRow(row) {
        const index = this.dataSource.data.indexOf(row, 0);
        if (this.dataSource.data[index]) {
            delete this.deviceSelected.tags[this.dataSource.data[index].id];
        }
        this.bindToTable(this.deviceSelected.tags);
        this.projectService.setDeviceTags(this.deviceSelected);
    }

    onRemoveAll() {
        let msg = '';
        this.translateService.get('msg.tags-remove-all').subscribe((txt: string) => { msg = txt; });
        let dialogRef = this.dialog.open(ConfirmDialogComponent, {
            disableClose: true,
            data: { msg: msg },
            position: { top: '60px' }
        });

        dialogRef.afterClosed().subscribe(result => {
            if (result) {
                this.clearTags();
            }
        });
    }

    private clearTags() {
        this.deviceSelected.tags = {};
        this.bindToTable(this.deviceSelected.tags);
        this.projectService.setDeviceTags(this.deviceSelected);
    }

    /** Whether the number of selected elements matches the total number of rows. */
    isAllSelected() {
        const numSelected = this.selection.selected.length;
        const numRows = this.dataSource.data.length;
        return numSelected === numRows;
    }

    /** Selects all rows if they are not all selected; otherwise clear selection. */
    masterToggle() {
        this.isAllSelected() ?
            this.selection.clear() :
            this.dataSource.data.forEach(row => this.selection.select(row));
    }

    applyFilter(filterValue: string) {
        filterValue = filterValue.trim(); // Remove whitespace
        filterValue = filterValue.toLowerCase(); // MatTableDataSource defaults to lowercase matches
        this.dataSource.filter = filterValue;
    }

    /** Edit the tag */
    onEditRow(row) {
        if (this.deviceSelected.type === DeviceType.MQTTclient) {
            this.editTopics(row);
        } else {
            this.editTag(row, false);
        }
    }

    /** Edit tag options like DAQ settings */
    onEditOptions(row) {
        this.editTagOptions([row]);
    }

    /** True if the tag has its own read/write permission (not the inherited one of the device) for the active mode */
    hasPermission(tag: Tag): boolean {
        return hasPermissionForMode(tag, this.settingsService.getSettings()?.userRole);
    }

    /** Edit tag read/write permission (groups or roles), checked after the device permission */
    onEditPermission(target: Tag) {
        let dialogRef = this.dialog.open(PermissionDialogComponent, {
            position: { top: '60px' },
            data: <PermissionData>{
                permission: target.permission,
                permissionRoles: target.permissionRoles ? {
                    show: target.permissionRoles.show ? [...target.permissionRoles.show] : null,
                    enabled: target.permissionRoles.enabled ? [...target.permissionRoles.enabled] : null
                } : null,
                labels: {
                    show: 'dlg.tag-permission-read',
                    enabled: 'dlg.tag-permission-write'
                }
            }
        });
        dialogRef.afterClosed().subscribe((result: PermissionData) => {
            if (result) {
                if (result.permission) {
                    target.permission = result.permission;
                } else {
                    delete target.permission;
                }
                if (result.permissionRoles?.show?.length || result.permissionRoles?.enabled?.length) {
                    target.permissionRoles = result.permissionRoles;
                } else {
                    delete target.permissionRoles;
                }
                this.projectService.setDeviceTags(this.deviceSelected);
            }
        });
    }

    onAddTag() {
        if (this.deviceSelected.type === DeviceType.OPCUA || this.deviceSelected.type === DeviceType.BACnet || this.deviceSelected.type === DeviceType.WebAPI) {
            this.addOpcTags();
        } else if (this.deviceSelected.type === DeviceType.MQTTclient) {
            this.editTopics();
        } else {
            let tag = new Tag(Utils.getGUID(TAG_PREFIX));
            this.editTag(tag, true);
        }
    }

    addOpcTags() {
        if (this.deviceSelected.type === DeviceType.OPCUA) {
            this.tagPropertyService.addTagsOpcUa(this.deviceSelected, this.tagsMap).subscribe(result => {
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.BACnet) {
            this.tagPropertyService.editTagPropertyBacnet(this.deviceSelected, this.tagsMap).subscribe(result => {
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.WebAPI) {
            this.tagPropertyService.editTagPropertyWebapi(this.deviceSelected, this.tagsMap).subscribe(result => {
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
    }

    onScanSnmpTag() {
        if (this.deviceSelected.type === DeviceType.SNMP) {
            this.tagPropertyService.scanTagsSnmp(this.deviceSelected).subscribe(result => {
                this.bindToTable(this.deviceSelected.tags);
            });
        }
    }

    onScanRedisTag() {
        if (this.deviceSelected.type === DeviceType.REDIS) {
            this.tagPropertyService.scanTagsRedis(this.deviceSelected).subscribe(result => {
                this.bindToTable(this.deviceSelected.tags);
            });
        }
    }

    getTagLabel(tag: Tag) {
        if (this.deviceSelected.type === DeviceType.BACnet || this.deviceSelected.type === DeviceType.WebAPI) {
            return tag.label || tag.name;
        } else if (this.deviceSelected.type === DeviceType.OPCUA) {
            return tag.label;
        } else {
            return tag.name;
        }
    }

    /**
     * Return the translated label of the tag scale mode (as in Tag options),
     * the script label if only scale scripts are set, empty if no scaling
     */
    getScaleMode(tag: Tag): string {
        const label = this.getScaleModeKey(tag);
        if (label) {
            return this.translateService.instant(label);
        }
        if (tag.scaleReadFunction || tag.scaleWriteFunction) {
            return this.translateService.instant('device.tag-scale-mode-script');
        }
        return '';
    }

    /**
     * Return the scale settings of the tag (values, expressions, scripts; one per line)
     * to show as tooltip, null if there is nothing to show
     */
    getScaleTooltip(tag: Tag): string {
        const lines: string[] = [];
        const label = (key: string) => this.translateService.instant(key).replace(/\s*\([^)]*\)\s*$/, '');
        const modeKey = this.getScaleModeKey(tag);
        if (modeKey) {
            const scale = tag.scale;
            switch (scale.mode as string) {
                case 'linear':
                    lines.push(`${label('device.tag-raw-low')}: ${scale.rawLow}, ${label('device.tag-raw-high')}: ${scale.rawHigh}`);
                    lines.push(`${label('device.tag-scaled-low')}: ${scale.scaledLow}, ${label('device.tag-scaled-high')}: ${scale.scaledHigh}`);
                    break;
                case 'expression':
                    lines.push(`${label('device.tag-scale-read-expression')}: ${scale.readExpression || ''}`);
                    lines.push(`${label('device.tag-scale-write-expression')}: ${scale.writeExpression || ''}`);
                    break;
                case 'convertDateTime':
                    lines.push(`${label('device.tag-convert-datetime-format')}: ${scale.dateTimeFormat || ''}`);
                    break;
                case 'convertTickTime':
                    lines.push(`${label('device.tag-convert-ticktime-format')}: ${scale.dateTimeFormat || ''}`);
                    break;
            }
        }
        if (tag.scaleReadFunction) {
            lines.push(`${label('device.tag-scale-read-script')}: ${this.getScriptLabel(tag.scaleReadFunction, tag.scaleReadParams)}`);
        }
        if (tag.scaleWriteFunction) {
            lines.push(`${label('device.tag-scale-write-script')}: ${this.getScriptLabel(tag.scaleWriteFunction, tag.scaleWriteParams)}`);
        }
        return lines.length ? lines.join('\n') : null;
    }

    private getScaleModeKey(tag: Tag): string {
        // the stored mode is the TagScaleModeType key (e.g. 'linear'), see tag-options
        const mode = tag.scale?.mode as string;
        if (!mode || mode === 'undefined') {
            return null;
        }
        return TagScaleModeType[mode as keyof typeof TagScaleModeType] || null;
    }

    private getScriptLabel(scriptId: string, params: string): string {
        const script = this.projectService.getScripts()?.find(s => s.id === scriptId);
        let result = script?.name || scriptId;
        try {
            const values = params ? JSON.parse(params) : [];
            if (values.length) {
                result += ` (${values.map(p => `${p.name}=${p.value}`).join(', ')})`;
            }
        } catch {
        }
        return result;
    }

    getAddress(tag: Tag) {
        if (!tag.address) {
            return '';
        }
        if (this.deviceSelected.type === DeviceType.ModbusRTU || this.deviceSelected.type === DeviceType.ModbusTCP) {
            return parseInt(tag.address) + parseInt(tag.memaddress);
        } else if (this.deviceSelected.type === DeviceType.WebAPI) {
            if (tag.options) {
                return tag.address + ' / ' + tag.options.selval;
            }
            return tag.address;
        } else if (this.deviceSelected.type === DeviceType.MQTTclient) {
            if (tag.options && tag.options.subs && tag.type === 'json') {
                return this.tagPropertyService.formatAddress(tag.address, tag.memaddress);
            }
            return tag.address;
        }
        return tag.address;
    }

    isToEdit(type, tag: Tag) {
        if (type === DeviceType.SiemensS7 || type === DeviceType.ModbusTCP || type === DeviceType.ModbusRTU ||
            type === DeviceType.internal || type === DeviceType.EthernetIP || type === DeviceType.GenericEthernetIP ||
            type === DeviceType.OmronEthernetIP || type === DeviceType.FuxaServer ||
            type === DeviceType.OPCUA || type === DeviceType.GPIO || type === DeviceType.ADSclient ||
            type === DeviceType.WebCam || type === DeviceType.MELSEC || type === DeviceType.REDIS ||
            type === DeviceType.SNMP || type === DeviceType.IoTHTTP) {
            return true;
        } else if (type === DeviceType.MQTTclient) {
            if (tag && tag.options && (tag.options.pubs || tag.options.subs)) {
                return true;
            }
        }
        return false;
    }

    editTag(tag: Tag, checkToAdd: boolean) {
        if (this.deviceSelected.type === DeviceType.IoTHTTP) {
            this.tagPropertyService.editTagPropertyIotHttp(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.SiemensS7) {
            this.tagPropertyService.editTagPropertyS7(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.FuxaServer) {
            this.tagPropertyService.editTagPropertyServer(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.ModbusRTU || this.deviceSelected.type === DeviceType.ModbusTCP) {
            this.tagPropertyService.editTagPropertyModbus(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.internal) {
            this.tagPropertyService.editTagPropertyInternal(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.EthernetIP || this.deviceSelected.type === DeviceType.OmronEthernetIP) {
            this.tagPropertyService.editTagPropertyEthernetIp(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.GenericEthernetIP) {
            this.tagPropertyService.editTagPropertyGenericEthernetIP(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.OPCUA) {
            this.tagPropertyService.editTagPropertyOpcUa(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.ADSclient) {
            this.tagPropertyService.editTagPropertyADSclient(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.GPIO) {
            this.tagPropertyService.editTagPropertyGpio(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.WebCam) {
            this.tagPropertyService.editTagPropertyWebcam(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.MELSEC) {
            this.tagPropertyService.editTagPropertyMelsec(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.REDIS) {
            this.tagPropertyService.editTagPropertyRedis(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
        if (this.deviceSelected.type === DeviceType.SNMP) {
            this.tagPropertyService.editTagPropertySnmp(this.deviceSelected, tag, checkToAdd).subscribe(result => {
                this.tagsMap[tag.id] = tag;
                this.bindToTable(this.deviceSelected.tags);
            });
            return;
        }
    }

    editTagOptions(tags: Tag[]) {
        let dialogRef = this.dialog.open(TagOptionsComponent, {
            disableClose: true,
            data: { device: this.deviceSelected, tags: tags },
            position: { top: '60px' }
        });
        dialogRef.afterClosed().subscribe((tagOption: TagOptionType) => {
            if (tagOption) {
                for (let i = 0; i < tags.length; i++) {
                    tags[i].daq = tagOption.daq;
                    tags[i].format = tagOption.format;
                    tags[i].deadband = tagOption.deadband;
                    tags[i].scale = tagOption.scale;
                    tags[i].scaleReadFunction = tagOption.scaleReadFunction;
                    tags[i].scaleReadParams = tagOption.scaleReadParams;
                    tags[i].scaleWriteFunction = tagOption.scaleWriteFunction;
                    tags[i].scaleWriteParams = tagOption.scaleWriteParams;
                    tags[i].unsPath = tagOption.unsPath;
                }
                this.projectService.setDeviceTags(this.deviceSelected);
            }
        });
    }

    updateDeviceValue() {
        let sigs = this.hmiService.getAllSignals();
        for (let id in sigs) {
            if (this.tagsMap[id]) {
                const signal = sigs[id];
                this.tagsMap[id].value = signal.value;
                this.tagsMap[id].error = signal.error;
                this.tagsMap[id].timestamp = signal.timestamp;
                this.tagsMap[id].quality = signal.quality;
            }
        }
        this.changeDetector.detectChanges();
    }

    devicesValue(): Array<Device> {
        return Object.values(this.devices);
    }

    /**
     * to add or edit MQTT topic for subscription or publish
     */
    editTopics(topic: Tag = null) {
        this.tagPropertyService.editTagPropertyMqtt(
            this.deviceSelected,
            topic,
            this.tagsMap,
            () => {
                this.bindToTable(this.deviceSelected.tags);
            }
        );
    }

    onCopyTagToClipboard(tag: Tag) {
        Utils.copyToClipboard(JSON.stringify(tag));
    }
}

export interface Element extends Tag {
    position: number;
}
