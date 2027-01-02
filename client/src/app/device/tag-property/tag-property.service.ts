import { Injectable } from '@angular/core';
import { MatDialog as MatDialog } from '@angular/material/dialog';
import { Device, EnipTagDataSourceType, TAG_PREFIX, Tag, ServerTagType } from '../../_models/device';
import { Utils } from '../../_helpers/utils';
import { TagPropertyEditS7Component } from './tag-property-edit-s7/tag-property-edit-s7.component';
import { Observable, map } from 'rxjs';
import { ProjectService } from '../../_services/project.service';
import { TagPropertyEditServerComponent } from './tag-property-edit-server/tag-property-edit-server.component';
import { TagPropertyEditModbusComponent } from './tag-property-edit-modbus/tag-property-edit-modbus.component';
import { TagPropertyEditInternalComponent, TagPropertyInternalData } from './tag-property-edit-internal/tag-property-edit-internal.component';
import { TagPropertyEditOpcuaComponent, TagPropertyOpcUaData } from './tag-property-edit-opcua/tag-property-edit-opcua.component';
import { Node, NodeType } from '../../gui-helpers/treetable/treetable.component';
import { TagPropertyBacNetData, TagPropertyEditBacnetComponent } from './tag-property-edit-bacnet/tag-property-edit-bacnet.component';
import { TagPropertyEditWebapiComponent, TagPropertyWebApiData } from './tag-property-edit-webapi/tag-property-edit-webapi.component';
import { TagPropertyEditIothttpComponent } from './tag-property-edit-iothttp/tag-property-edit-iothttp.component';
import { TagPropertyEditEthernetipComponent, TagPropertyEthernetIpData } from './tag-property-edit-ethernetip/tag-property-edit-ethernetip.component';
import { TagPropertyEditGenericEthernetIPComponent } from './tag-property-edit-generic-ethernetip/tag-property-edit-generic-ethernetip.component';
import { TagPropertyEditADSclientComponent } from './tag-property-edit-adsclient/tag-property-edit-adsclient.component';
import { TopicPropertyComponent, TopicPropertyData } from '../topic-property/topic-property.component';
import { TranslateService } from '@ngx-translate/core';
import { ToastrService } from 'ngx-toastr';
import { TagPropertyEditGpioComponent, TagPropertyGpioData } from './tag-property-edit-gpio/tag-property-edit-gpio.component';
import { TagPropertyEditWebcamComponent, TagPropertyWebcamData } from './tag-property-edit-webcam/tag-property-edit-webcam.component';
import { TagPropertyEditMelsecComponent } from './tag-property-edit-melsec/tag-property-edit-melsec.component';
import { TagPropertyEditRedisComponent, TagPropertyRedisData } from './tag-property-edit-redis/tag-property-edit-redis.component';
import { TagPropertyRedisScanComponent, TagPropertyRedisScanData } from './tag-property-edit-redis/tag-property-redis-scan/tag-property-redis-scan.component';
import { TagPropertyEditSnmpComponent, TagPropertySnmpData } from './tag-property-edit-snmp/tag-property-edit-snmp.component';
import { TagPropertySnmpScanComponent, TagPropertySnmpScanData } from './tag-property-edit-snmp/tag-property-snmp-scan/tag-property-snmp-scan.component';

@Injectable({
    providedIn: 'root'
})
export class TagPropertyService {

    constructor(private dialog: MatDialog,
        private translateService: TranslateService,
        private toastService: ToastrService,
        private projectService: ProjectService) { }

    public editTagPropertyS7(device: Device, tag: Tag, checkToAdd: boolean): Observable<any> {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);
        let dialogRef = this.dialog.open(TagPropertyEditS7Component, {
            disableClose: true,
            data: {
                device: device,
                tag: tagToEdit
            },
            position: { top: '60px' }
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.tagName;
                    tag.type = result.tagType;
                    tag.address = result.tagAddress;
                    tag.description = result.tagDescription;
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    public editTagPropertyServer(device: Device, tag: Tag, checkToAdd: boolean): Observable<any> {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);
        let dialogRef = this.dialog.open(TagPropertyEditServerComponent, {
            disableClose: true,
            data: {
                device: device,
                tag: tagToEdit
            },
            position: { top: '60px' }
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.tagName;
                    tag.type = result.tagType;
                    tag.init = result.tagInit;
                    tag.value = result.tagInit;
                    tag.description = result.tagDescription;
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    public editTagPropertyModbus(device: Device, tag: Tag, checkToAdd: boolean): Observable<any> {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);
        let dialogRef = this.dialog.open(TagPropertyEditModbusComponent, {
            disableClose: true,
            data: {
                device: device,
                tag: tagToEdit
            },
            position: { top: '60px' }
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.tagName;
                    tag.type = result.tagType;
                    tag.address = result.tagAddress;
                    tag.memaddress = result.tagMemoryAddress;
                    tag.divisor = result.tagDivisor;
                    tag.description = result.tagDescription;
                    if (result.writeOnly) {
                        tag.options = { ...(tag.options || {}), writeOnly: true };
                    } else if (tag.options?.writeOnly) {
                        delete tag.options.writeOnly;
                    }
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    public editTagPropertyInternal(device: Device, tag: Tag, checkToAdd: boolean): Observable<any> {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);
        let dialogRef = this.dialog.open(TagPropertyEditInternalComponent, {
            disableClose: true,
            data: <TagPropertyInternalData> {
                device: device,
                tag: tagToEdit
            },
            position: { top: '60px' }
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.tagName;
                    tag.type = result.tagType;
                    tag.init = result.tagInit;
                    tag.value = result.tagInit;
                    tag.description = result.tagDescription;
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    public editTagPropertyEthernetIp(device: Device, tag: Tag, checkToAdd: boolean): Observable<any> {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);
        let dialogRef = this.dialog.open(TagPropertyEditEthernetipComponent, {
            disableClose: true,
            data: <TagPropertyEthernetIpData> {
                device: device,
                tag: tagToEdit
            },
            position: { top: '60px' }
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.tagName;
                    tag.address = result.tagAddress;
                    tag.description = result.tagDescription;
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    public editTagPropertyGenericEthernetIP(device: Device, tag: Tag, checkToAdd: boolean): Observable<any> {
        const oldTagId = tag.id;
        const tagToEdit: Tag = Utils.clone(tag);
        const dialogRef = this.dialog.open(TagPropertyEditGenericEthernetIPComponent, {
            disableClose: true,
            width: '560px',
            maxWidth: 'calc(100vw - 32px)',
            data: { device, tag: tagToEdit },
            position: { top: '60px' }
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.name;
                    tag.address = result.address || '';
                    tag.description = result.description;
                    tag.type = result.tagType === EnipTagDataSourceType.symbolic && result.dataType === 0xc1
                        ? 'boolean'
                        : result.tagType === EnipTagDataSourceType.assemblyIO && result.ioType === 0
                            ? 'boolean'
                            : 'number';
                    tag.enipOptions = {
                        tagType: result.tagType,
                        symbolicOpt: {
                            program: result.program || undefined,
                            dataType: result.dataType === null ? undefined : result.dataType
                        },
                        explicitOpt: {
                            class: result.explicitClass,
                            instance: result.explicitInstance,
                            attribute: result.explicitAttribute,
                            getOrSend: result.explicitGetOrSend,
                            sendBuffer: result.explicitSendBuffer
                        },
                        ioOpt: {
                            ioModuleId: result.ioModuleId,
                            ioType: result.ioType,
                            ioByteOffset: result.ioByteOffset,
                            ioBitOffset: result.ioBitOffset,
                            ioOutput: result.ioOutput
                        }
                    };
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    public addTagsOpcUa(device: Device, tagsMap?: any): Observable<any> {
        let dialogRef = this.dialog.open(TagPropertyEditOpcuaComponent, {
            disableClose: true,
            position: { top: '60px' },
            data: <TagPropertyOpcUaData> {
                device: device,
            },
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                result?.nodes.forEach((n: Node) => {
                    let tag = new Tag(Utils.getGUID(TAG_PREFIX));
                    tag.name = n.text;
                    tag.label = n.text;
                    tag.type = n.type;
                    tag.address = n.id;
                    this.checkToAdd(tag, result.device);
                    if (tagsMap) {
                        tagsMap[tag.id] = tag;
                    }
                });
                this.projectService.setDeviceTags(device);
                dialogRef.close();
                return result;
            })
        );
    }

    public editTagPropertyOpcUa(device: Device, tag: Tag, checkToAdd: boolean): Observable<any> {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);
        let dialogRef = this.dialog.open(TagPropertyEditOpcuaComponent, {
            disableClose: true,
            position: { top: '60px' },
            data: <TagPropertyOpcUaData> {
                device: device,
                tag: tagToEdit
            },
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.type = result.tagType;
                    tag.description = result.tagDescription;
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    public editTagPropertyBacnet(device: Device, tagsMap?: any): Observable<any> {
        let dialogRef = this.dialog.open(TagPropertyEditBacnetComponent, {
            disableClose: true,
            position: { top: '60px' },
            data: <TagPropertyBacNetData> {
                device: device,
            },
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                result?.nodes.forEach((n: Node) => {
                    let tag = new Tag(Utils.getGUID(TAG_PREFIX));
                    tag.name = n.text;
                    tag.label = n.text;
                    tag.type = n.type;
                    tag.address = n.id;
                    tag.label = n.text;
                    tag.memaddress = n.parent?.id;
                    this.checkToAdd(tag, result.device);
                    if (tagsMap) {
                        tagsMap[tag.id] = tag;
                    }
                });
                this.projectService.setDeviceTags(device);
                dialogRef.close();
                return result;
            })
        );
    }

    public editTagPropertyWebapi(device: Device, tagsMap?: any): Observable<any> {
        let dialogRef = this.dialog.open(TagPropertyEditWebapiComponent, {
            disableClose: true,
            position: { top: '60px' },
            data: <TagPropertyWebApiData> {
                device: device,
            },
        });

        return dialogRef.componentInstance.result.pipe(
            map((result: TagPropertyWebApiData) => {
                result?.nodes.forEach((n: Node) => {
                    let tag = new Tag(Utils.getGUID(TAG_PREFIX));
                    tag.name = n.text;
                    tag.label = n.text;
                    tag.type = n.type;
                    tag.label = n.text;
                    if (n.class === NodeType.Reference) {
                        tag.memaddress = n.property;        // in memaddress save the address of the value
                        tag.options = n.todefine;           // save the id and value in text to set by select list
                        tag.type = n.type;
                    }
                    tag.address = n.id;
                    this.checkToAdd(tag, result.device);
                    if (tagsMap) {
                        tagsMap[tag.id] = tag;
                    }
                });
                this.projectService.setDeviceTags(device);
                dialogRef.close();
                return result;
            })
        );
    }

    editTagPropertyMqtt(device: Device, topic: Tag, tagsMap: {}, callbackModify: () => void) {
        let dialogRef = this.dialog.open(TopicPropertyComponent, {
            disableClose: true,
            panelClass: 'dialog-property',
            data: <TopicPropertyData>{
                device: device,
                topic: topic,
                devices: this.projectService.getServerDevices()
            },
            position: { top: '60px' }
        });
        dialogRef.componentInstance.invokeSubscribe =
            (oldtopic, newtopics, sendToProjectDevice = true) => this.addTopicSubscription(device, oldtopic, newtopics, tagsMap, sendToProjectDevice, callbackModify);
        dialogRef.componentInstance.invokePublish = (oldtopic, newtopic) => this.addTopicToPublish(device, oldtopic, newtopic, tagsMap, callbackModify);
        dialogRef.afterClosed().subscribe();
    }

    public editTagPropertyADSclient(device: Device, tag: Tag, checkToAdd: boolean): Observable<any> {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);
        let dialogRef = this.dialog.open(TagPropertyEditADSclientComponent, {
            disableClose: true,
            data: {
                device: device,
                tag: tagToEdit
            },
            position: { top: '60px' }
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.tagName;
                    tag.address = result.tagAddress;
                    tag.type = result.tagType;
                    tag.description = result.tagDescription;
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }
    editTagPropertyGpio(device: Device, tag: Tag, checkToAdd: boolean) {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);

        let dialogRef = this.dialog.open(TagPropertyEditGpioComponent, {
            disableClose: true,
            position: { top: '60px' },
            data: <TagPropertyGpioData> {
                device: device,
                tag: tagToEdit,
            },
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.tagName;
                    tag.type = result.tagType;
                    tag.init = result.tagInit;
                    tag.value = result.tagInit;
                    tag.description = result.tagDescription;
                    tag.address = result.tagAddress;
                    tag.direction = result.tagDirection;
                    tag.edge = result.tagEdge;
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    editTagPropertyWebcam(device: Device, tag: Tag, checkToAdd: boolean) {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);

        let dialogRef = this.dialog.open(TagPropertyEditWebcamComponent, {
            disableClose: true,
            position: { top: '60px' },
            data: <TagPropertyWebcamData> {
                device: device,
                tag: tagToEdit,
            },
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.tagName;
                    tag.type = ServerTagType.string;
                    tag.init = result.tagInit;
                    tag.value = result.tagInit;
                    tag.description = result.tagDescription;
                    tag.address = result.tagAddress;
                    tag.options = result.tagOptions ;
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    }else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    public editTagPropertyMelsec(device: Device, tag: Tag, checkToAdd: boolean): Observable<any> {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);
        let dialogRef = this.dialog.open(TagPropertyEditMelsecComponent, {
            disableClose: true,
            data: {
                device: device,
                tag: tagToEdit
            },
            position: { top: '60px' }
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.tagName;
                    tag.address = result.tagAddress;
                    tag.type = result.tagType;
                    tag.description = result.tagDescription;
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    public editTagPropertyRedis(device: Device, tag: Tag, checkToAdd: boolean): Observable<any> {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);
        let dialogRef = this.dialog.open(TagPropertyEditRedisComponent, {
            disableClose: true,
            data: <TagPropertyRedisData>{
                device: device,
                tag: tagToEdit
            },
            position: { top: '60px' }
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.tagName;
                    tag.address = result.tagAddress;
                    tag.type = result.tagType;
                    tag.description = result.tagDescription;
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    public editTagPropertySnmp(device: Device, tag: Tag, checkToAdd: boolean): Observable<any> {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);
        let dialogRef = this.dialog.open(TagPropertyEditSnmpComponent, {
            disableClose: true,
            data: <TagPropertySnmpData>{
                device: device,
                tag: tagToEdit
            },
            position: { top: '60px' }
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.tagName;
                    tag.address = result.tagAddress;
                    tag.type = result.tagType;
                    tag.description = result.tagDescription;
                    if (result.trapOnly) {
                        tag.options = { ...(tag.options || {}), trapOnly: true };
                    } else if (tag.options?.trapOnly) {
                        delete tag.options.trapOnly;
                    }
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    public editTagPropertyIotHttp(device: Device, tag: Tag, checkToAdd: boolean): Observable<any> {
        let oldTagId = tag.id;
        let tagToEdit: Tag = Utils.clone(tag);
        let dialogRef = this.dialog.open(TagPropertyEditIothttpComponent, {
            disableClose: true,
            data: {
                device: device,
                tag: tagToEdit
            },
            position: { top: '60px' }
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    tag.name = result.tagName;
                    tag.type = result.tagType;
                    tag.address = result.tagAddress;
                    tag.memaddress = result.memaddress;
                    tag.description = result.tagDescription;
                    tag.options = result.options;
                    if (checkToAdd) {
                        this.checkToAdd(tag, device);
                    } else if (tag.id !== oldTagId) {
                        //remove old tag device reference
                        delete device.tags[oldTagId];
                        this.checkToAdd(tag, device);
                    }
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return result;
            })
        );
    }

    public scanTagsSnmp(device: Device): Observable<any> {
        const existing = device.tags ? Object.values(device.tags).map(tag => tag.address) : [];
        let dialogRef = this.dialog.open(TagPropertySnmpScanComponent, {
            disableClose: true,
            position: { top: '60px' },
            maxWidth: 'calc(100vw - 32px)',
            data: <TagPropertySnmpScanData> {
                device: device,
                existing: existing
            },
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    result.selected?.forEach(row => {
                        let tag = new Tag(Utils.getGUID(TAG_PREFIX));
                        tag.name = (row.name || row.address).replace(/^[^:]+::/, '');    // MIB name without the module prefix
                        tag.type = row.type;
                        tag.address = row.address;
                        this.checkToAdd(tag, device);
                    });
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return device.tags;
            })
        );
    }

    public scanTagsRedis(device: Device): Observable<any> {
        const existing = device.tags ? Object.values(device.tags).map(tag => tag.address) : [];
        let dialogRef = this.dialog.open(TagPropertyRedisScanComponent, {
            disableClose: true,
            position: { top: '60px' },
            data: <TagPropertyRedisScanData> {
                device: device,
                existing: existing
            },
        });

        return dialogRef.componentInstance.result.pipe(
            map(result => {
                if (result) {
                    debugger;
                    result.selectedKeys?.forEach(key => {
                        let tag = new Tag(Utils.getGUID(TAG_PREFIX));
                        tag.name = key;
                        tag.type = 'number';
                        tag.address = key;
                        this.checkToAdd(tag, device);
                    });
                    this.projectService.setDeviceTags(device);
                }
                dialogRef.close();
                return device.tags;
            })
        );
    }

    checkToAdd(tag: Tag, device: Device, overwrite: boolean = false) {
        let exist = false;
        Object.keys(device.tags).forEach((key) => {
            if (device.tags[key].id) {
                if (device.tags[key].id === tag.id) {
                    exist = true;
                }
            } else if (device.tags[key].name === tag.name) {
                exist = true;
            }
        });
        if (!exist) {
            device.tags[tag.id] = tag;
        }
    }

    formatAddress(adr: string, mem: string): string {
        let result = adr;
        if (mem) {
            result += '[' + mem + ']';
        }
        return result;
    }

    private addTopicSubscription(device: Device, oldTopic: Tag, topics: Tag[], tagsMap: {}, sendToProjectDevice, callbackModify: () => void) {
        if (topics) {
            let existNames = Object.values(device.tags).filter((t: Tag) => { if (!oldTopic || t.id !== oldTopic.id) {return t.name;} }).map((t: Tag) => t.name);
            topics.forEach((topic: Tag) => {
                // check if name exist
                if (existNames.indexOf(topic.name) !== -1) {
                    const msg = this.translateService.instant('device.topic-name-exist', { value: topic.name });
                    this.notifyError(msg);
                } else {
                    // check if subscriptions address exist for new topic
                    let exist = null;
                    if (!oldTopic) {
                        Object.keys(device.tags).forEach((key) => {
                            if (device.tags[key].address === topic.address && device.tags[key].memaddress === topic.memaddress &&
                                device.tags[key].id != topic.id && device.tags[key].options.subs) {
                                exist = this.formatAddress(topic.address, topic.memaddress);
                            }
                        });
                    }
                    if (exist) {
                        const msg = this.translateService.instant('device.topic-subs-address-exist', { value: exist });
                        this.notifyError(msg);
                    } else {
                        device.tags[topic.id] = topic;
                        tagsMap[topic.id] = topic;
                    }
                }
            });
        }
        if (sendToProjectDevice) {
            this.projectService.setDeviceTags(device);
            if (callbackModify) {
                callbackModify();
            }
        }
    }

    private addTopicToPublish(device: Device, oldTopic: Tag, topic: Tag, tagsMap: {}, callbackModify: () => void) {
        if (topic) {
            let existNames = Object.values(device.tags).filter((t: Tag) => { if (!oldTopic || t.id !== oldTopic.id) {return t.name;} }).map((t: Tag) => t.name);
            // check if name exist
            if (existNames.indexOf(topic.name) !== -1) {
                const msg = this.translateService.instant('device.topic-name-exist', { value: topic.name });
                this.notifyError(msg);
            } else {
                // check if publish address exist
                let exist = null;
                Object.keys(device.tags).forEach((key) => {
                    if (device.tags[key].address === topic.address && device.tags[key].id != topic.id) {
                        exist = topic.address;
                    }
                });
                if (exist) {
                    const msg = this.translateService.instant('device.topic-pubs-address-exist', { value: exist });
                    this.notifyError(msg);
                } else {
                    device.tags[topic.id] = topic;
                    tagsMap[topic.id] = topic;
                }
                this.projectService.setDeviceTags(device);
                if (callbackModify) {
                    callbackModify();
                }
            }
        }
    }

    private notifyError(error: string) {
        this.toastService.error(error, '', {
            timeOut: 3000,
            closeButton: true
            // disableTimeOut: true
        });
    }
}
