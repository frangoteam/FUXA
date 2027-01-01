import { Component } from '@angular/core';
import { GaugeBaseComponent } from '../../gauge-base/gauge-base.component';
import {
    Event, GaugeAction,
    GaugeActionsType,
    GaugeProperty,
    GaugePropertyColor,
    GaugeSettings,
    GaugeStatus,
    Variable,
    WidgetProperty
} from '../../../_models/hmi';
import { Utils } from '../../../_helpers/utils';
import { ShapesComponent } from '../../shapes/shapes.component';
import { EndPointApi } from '../../../_helpers/endpointapi';
import { SvgUtils, WidgetPropertyVariable } from '../../../_helpers/svg-utils';
import { DeviceType } from '../../../_models/device';

declare var SVG: any;

@Component({
    selector: 'app-html-image',
    templateUrl: './html-image.component.html',
    styleUrls: ['./html-image.component.css'],
    standalone: false
})
export class HtmlImageComponent extends GaugeBaseComponent {

    static TypeTag = 'svg-ext-own_ctrl-image';
    static LabelTag = 'HtmlImage';
    static prefixD = 'D-OXC_';
    static endPointConfig: string = EndPointApi.getURL();
    static propertyWidgetType = 'widget';

    static actionsType = {
        hide: GaugeActionsType.hide,
        show: GaugeActionsType.show,
        blink: GaugeActionsType.blink,
        stop: GaugeActionsType.stop,
        clockwise: GaugeActionsType.clockwise,
        anticlockwise: GaugeActionsType.anticlockwise,
        rotate: GaugeActionsType.rotate,
        move: GaugeActionsType.move,
        moveByTags: GaugeActionsType.moveByTags,
        refreshImage: GaugeActionsType.refreshImage,
        loadImage: GaugeActionsType.loadImage,
    };

    constructor() {
        super();
    }

    static getBackgroundElement(element: Element): Element {
        return Array.from(element.children).find(child => child.tagName === 'rect');
    }

    /**
     * Parses the SVG of a widget. Widgets saved before #2783 stored the container's
     * innerHTML, where XHTML controls in foreignObject lose their closing slash
     * (`<input ...>`) and the SVG is no longer well-formed XML. Those are read with
     * the HTML parser instead; `legacy` tells the caller to store them as XML again.
     */
    static parseSvgContent(svgContent: string): { svgElement: SVGSVGElement; legacy: boolean } {
        const svgDocument = new DOMParser().parseFromString(svgContent, 'image/svg+xml');
        if (!svgDocument.querySelector('parsererror')) {
            return { svgElement: svgDocument.querySelector('svg'), legacy: false };
        }
        const htmlDocument = new DOMParser().parseFromString(svgContent, 'text/html');
        const svgElement = htmlDocument.querySelector('svg');
        return svgElement ? { svgElement, legacy: true } : { svgElement: svgDocument.querySelector('svg'), legacy: false };
    }

    static initElement(gaugeSettings: GaugeSettings, isview: boolean): HTMLElement {
        let svgImageContainer = null;
        let ele = document.getElementById(gaugeSettings.id);
        if (ele) {
            ele?.setAttribute('data-name', gaugeSettings.name);
            svgImageContainer = Utils.searchTreeStartWith(ele, this.prefixD);
            if (svgImageContainer) {
                let svgContent = gaugeSettings.property.svgContent ?? localStorage.getItem(gaugeSettings.property.address);
                if (SvgUtils.isSVG(gaugeSettings.property.address) && svgContent) {
                    svgImageContainer.innerHTML = '';
                    svgImageContainer.setAttribute('type', HtmlImageComponent.propertyWidgetType);
                    const { svgElement, legacy } = HtmlImageComponent.parseSvgContent(svgContent);
                    const originSize = SvgUtils.getSvgSize(svgElement);
                    SvgUtils.resizeSvgNodes(svgImageContainer.parentElement.parentElement, originSize);
                    svgImageContainer.parentElement?.parentElement?.removeAttribute('stroke');
                    svgElement.setAttribute('width', originSize.width.toString());
                    svgElement.setAttribute('height', originSize.height.toString());
                    if (!gaugeSettings.property.svgContent) {
                        const scripts = svgElement.querySelectorAll('script');
                        const svgGuid = Utils.getShortGUID('', '_');
                        const svgIdsMap = SvgUtils.renameIdsInSvg(svgElement, svgGuid);
                        const moduleId = `wModule_${svgGuid}`;
                        let widgetResult;
                        scripts?.forEach(script => {
                            widgetResult = SvgUtils.processWidget(script.textContent, moduleId, svgIdsMap, gaugeSettings.property?.varsToBind);
                            script.parentNode.removeChild(script);
                        });
                        svgImageContainer.appendChild(svgElement);
                        gaugeSettings.property = <WidgetProperty>{
                            ...gaugeSettings.property,
                            type: HtmlImageComponent.propertyWidgetType,
                            svgGuid: svgGuid,
                            svgContent: new XMLSerializer().serializeToString(svgElement),
                            scriptContent: { moduleId: moduleId, content: widgetResult?.content },
                            varsToBind: Utils.mergeArray([widgetResult?.vars, gaugeSettings.property.varsToBind], 'originalName')
                        };
                    } else {
                        svgImageContainer.appendChild(svgElement);
                        if (legacy) {
                            gaugeSettings.property.svgContent = new XMLSerializer().serializeToString(svgElement);
                        }
                    }
                    if (gaugeSettings.property.scriptContent) {
                        const newScript = document.createElement('script');
                        newScript.textContent = SvgUtils.initWidget(gaugeSettings.property.scriptContent.content, gaugeSettings.property.varsToBind);
                        document.body.appendChild(newScript);
                    }
                } else {
                    svgImageContainer.innerHTML = '';
                    let image = document.createElement('img');
                    image.style['width'] = '100%';
                    image.style['height'] = '100%';
                    image.style['border'] = 'none';
                    if (gaugeSettings.property && gaugeSettings.property.address) {
                        image.setAttribute('src', HtmlImageComponent.withSnapshotAuth(gaugeSettings.property.address));
                    }
                    svgImageContainer.appendChild(image);
                }
            }
        }
        return svgImageContainer;
    }

    static resize(gaugeSettings: GaugeSettings) {
        const ele = document.getElementById(gaugeSettings.id);
        if (ele) {
            const svgImageContainer = Utils.searchTreeStartWith(ele, this.prefixD);
            const svgElement = svgImageContainer.querySelector('svg');
            if (svgElement && svgImageContainer.getAttribute('type') === HtmlImageComponent.propertyWidgetType) {
                const boxSize = SvgUtils.getSvgSize(svgImageContainer.parentElement);
                svgElement.setAttribute('width', boxSize.width.toString());
                svgElement.setAttribute('height', boxSize.height.toString());
                gaugeSettings.property.svgContent = new XMLSerializer().serializeToString(svgElement);
            }
        }
    }

    static getSignals(pro: any | WidgetProperty) {
        let res: string[] = [];
        if (pro.variableId) {
            res.push(pro.variableId);
        }
        if (pro.alarmId) {
            res.push(pro.alarmId);
        }
        if (pro.actions && pro.actions.length) {
            pro.actions.forEach(act => {
                ShapesComponent.addActionSignals(res, act);
            });
        }
        pro.varsToBind?.forEach((varToBind: WidgetPropertyVariable) => {
            if (varToBind.variableId) {
                res.push(varToBind.variableId);
            }
        });
        return res;
    }

    static getActions(type: string) {
        return this.actionsType;
    }

    static isBitmaskSupported(): boolean {
        return true;
    }

    /**
     * process value from webcam
     * @param ga
     * @param svgele
     * @param sig
     * @param gaugeStatus
     */
    static processWebcamValue(ga: GaugeSettings, svgele: any, sig: Variable, gaugeStatus: GaugeStatus) {
        if (sig.value && ga.property.actions) {
            ga.property.actions.forEach(act => {
                //process refresh image only
                if (act.variableId === sig.id && this.actionsType[act.type] === this.actionsType.refreshImage) {
                    this.actionRefreshImage(act, svgele, sig, gaugeStatus);
                    return;
                }
            });
        }
    }

    static processValue(ga: GaugeSettings, svgele: any, sig: Variable, gaugeStatus: GaugeStatus) {
        try {
            if (svgele.node) {
                if (sig.device?.type === DeviceType.WebCam) {
                    HtmlImageComponent.processWebcamValue(ga, svgele, sig, gaugeStatus);
                    return;
                }
                let value = parseFloat(sig.value);
                if (Number.isNaN(value)) {
                    // maybe boolean
                    value = Number(sig.value);
                } else {
                    value = parseFloat(value.toFixed(5));
                }
                if (ga.property) {
                    let propValue = GaugeBaseComponent.checkBitmask((<GaugeProperty>ga.property).bitmask, value);
                    let propertyColor = new GaugePropertyColor();
                    if (ga.property.variableId === sig.id && ga.property.ranges) {
                        for (let idx = 0; idx < ga.property.ranges.length; idx++) {
                            if (ga.property.ranges[idx].min <= propValue && ga.property.ranges[idx].max >= propValue) {
                                propertyColor.fill = ga.property.ranges[idx].color;
                                propertyColor.stroke = ga.property.ranges[idx].stroke;
                            }
                        }
                        // check if general shape (line/path/fpath/text) to set the stroke
                        if (propertyColor.fill) {
                            svgele.node.setAttribute('fill', propertyColor.fill);
                        }
                        if (propertyColor.stroke) {
                            svgele.node.setAttribute('stroke', propertyColor.stroke);
                        }

                    }
                    // check actions
                    if (ga.property.actions) {
                        ga.property.actions.forEach(act => {
                            if (ShapesComponent.isActionSignal(act, sig.id)) {
                                if (this.actionsType[act.type] === this.actionsType.loadImage) {
                                    HtmlImageComponent.actionLoadImage(act, svgele, value);
                                } else {
                                    ShapesComponent.processAction(act, svgele, value, gaugeStatus, propertyColor, sig.id);
                                }
                            }
                        });
                    }
                    // check widget
                    if (ga.property.type === HtmlImageComponent.propertyWidgetType && ga.property.scriptContent && ga.property.varsToBind?.length) {
                        const scriptContent = ga.property.scriptContent;
                        if (window[scriptContent.moduleId]?.['putValue']) {
                            // more variables of the widget can be bound to the same tag
                            ga.property.varsToBind.filter((varToBind: WidgetPropertyVariable) => varToBind.variableId === sig.id).forEach(widgetVar => {
                                window[scriptContent.moduleId]['putValue'](widgetVar.name, sig.value);
                            });
                        }
                    }
                }
            }
        } catch (err) {
            console.error(err);
        }
    }

    static bindEvents(ga: GaugeSettings, callback?: any): Event {
        if (ga.property.type === HtmlImageComponent.propertyWidgetType && ga.property.scriptContent && ga.property.varsToBind?.length) {
            const scriptContent = ga.property.scriptContent;
            const widgetModule = window[scriptContent.moduleId];
            if (!widgetModule) {
                console.error(`Module (${scriptContent.moduleId}) not found!`);
            } else if (widgetModule['postValue']) {
                // postValue is optional: display-only widgets define just putValue
                widgetModule['postValue'] = (varName, value) => {
                    const widgetVar = <WidgetPropertyVariable>ga.property.varsToBind?.find((varToBind: WidgetPropertyVariable) => varToBind.name === varName);
                    if (widgetVar) {
                        let event = new Event();
                        event.type = HtmlImageComponent.propertyWidgetType;
                        event.ga = ga;
                        event.value = value;
                        event.variableId = widgetVar.variableId;
                        callback(event);
                    } else {
                        console.error(`Variable name (${varName}) not found!`);
                    }
                };
            }
        }
        return null;
    }

    static detectChange(gab: GaugeSettings, isview: boolean): HTMLElement {
        return HtmlImageComponent.initElement(gab, isview);
    }

    static actionRefreshImage(act: GaugeAction, svgele: any, sig: Variable, gaugeStatus: GaugeStatus) {
        let element = SVG.adopt(svgele.node);
        let img = Utils.searchTreeTagName(element.node, 'IMG');
        if (img) {
            img.setAttribute('src', HtmlImageComponent.withSnapshotAuth(`${EndPointApi.getBasePath()}/snapshots${sig.value}`));
        }
    }

    static actionLoadImage(act: GaugeAction, svgele: any, value: number) {
        const actionValue = GaugeBaseComponent.checkBitmask(act.bitmask, value);
        const url = act.options?.url;
        if (!url || act.range.min > actionValue || act.range.max < actionValue) {
            return;
        }
        let element = SVG.adopt(svgele.node);
        let img = Utils.searchTreeTagName(element.node, 'IMG');
        if (!img) {
            return;
        }
        if (img.getAttribute('data-load-image-url') !== url) {
            img.setAttribute('src', HtmlImageComponent.withSnapshotAuth(url));
            img.setAttribute('data-load-image-url', url);
        }
    }

    private static withSnapshotAuth(src: string): string {
        if (!src || !src.startsWith(`${EndPointApi.getBasePath()}/snapshots`)) {
            return src;
        }

        const [path, query] = src.split('?');
        const params = new URLSearchParams(query);
        params.delete('t');
        params.delete('token');

        const token = (window as any).fuxaAccessToken || HtmlImageComponent.getStoredAccessToken();
        if (token) {
            params.set('token', token);
        }
        params.set('t', new Date().getTime().toString());

        return `${path}?${params.toString()}`;
    }

    private static getStoredAccessToken(): string {
        try {
            const currentUser = JSON.parse(sessionStorage.getItem('currentUser'));
            return currentUser?.token || null;
        } catch {
            return null;
        }
    }
}
