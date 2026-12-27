import { Component, OnInit, Inject, OnDestroy, ViewChild } from '@angular/core';
import { MatDialog, MatDialogRef as MatDialogRef, MAT_DIALOG_DATA as MAT_DIALOG_DATA } from '@angular/material/dialog';
import { MatExpansionPanel } from '@angular/material/expansion';
import { Subscription, Subject, delay, takeUntil } from 'rxjs';
import { TranslateService } from '@ngx-translate/core';

import { EndPointSettings, HmiService } from '../../_services/hmi.service';
import { AppService } from '../../_services/app.service';
import { ProjectService } from '../../_services/project.service';
import { DeviceType, DeviceSecurity, MessageSecurityMode, SecurityPolicy, ModbusOptionType, ModbusReuseModeType, RedisReadModeType, RedisOptions, SnmpOptions, SnmpVersion, SnmpTransport, SnmpSecurityLevel, SnmpAuthProtocol, SnmpPrivProtocol, EthernetIPModule, ETHERNETIPMODULE_PREFIX } from './../../_models/device';
import { parseModbusAddressMap, ModbusAddressEntry } from '../../_helpers/modbus-address-map';
import { Utils } from '../../_helpers/utils';
import { DeviceEnipmoduleComponent } from '../device-enipmodule/device-enipmodule.component';
import { ConfirmDialogComponent } from '../../gui-helpers/confirm-dialog/confirm-dialog.component';
import { PermissionData, PermissionDialogComponent, hasPermissionForMode } from '../../gauges/gauge-property/permission-dialog/permission-dialog.component';
import { SettingsService } from '../../_services/settings.service';

@Component({
	selector: 'app-device-property',
	templateUrl: './device-property.component.html',
	styleUrls: ['./device-property.component.scss']
})
export class DevicePropertyComponent implements OnInit, OnDestroy {

	// @Input() name: any;
	@ViewChild('panelProperty', { static: false }) panelProperty: MatExpansionPanel;
	@ViewChild('panelCertificate', { static: false }) panelCertificate: MatExpansionPanel;

	tableRadio: any;
	databaseTables = [];

	securityRadio: any;
	mode: any;
	deviceType: any = {};
	showPassword: boolean;

	pollingPlcType = [{ text: '50 ms', value: 50 },
	{ text: '100 ms', value: 100 },
	{ text: '200 ms', value: 200 },
	{ text: '350 ms', value: 350 },
	{ text: '500 ms', value: 500 },
	{ text: '700 ms', value: 700 },
	{ text: '1 sec', value: 1000 },
	{ text: '1.5 sec', value: 1500 },
	{ text: '2 sec', value: 2000 },
	{ text: '3 sec', value: 3000 },
	{ text: '4 sec', value: 4000 },
	{ text: '5 sec', value: 5000 },
	{ text: '10 sec', value: 10000 },
	{ text: '30 sec', value: 30000 },
	{ text: '1 min', value: 60000 }];

	pollingWebApiType = [{ text: '1 sec', value: 1000 },
	{ text: '2 sec', value: 2000 },
	{ text: '3 sec', value: 3000 },
	{ text: '5 sec', value: 5000 },
	{ text: '10 sec', value: 10000 },
	{ text: '30 sec', value: 30000 },
	{ text: '1 min', value: 60000 },
	{ text: '2 min', value: 60000 * 2 },
	{ text: '5 min', value: 60000 * 5 },
	{ text: '10 min', value: 60000 * 10 },
	{ text: '30 min', value: 60000 * 30 },
	{ text: '60 min', value: 60000 * 60 }];

	pollingWebCamType = this.pollingWebApiType.concat([{ text: 'Disabled', value: -1 }]);

	pollingType = this.pollingPlcType;


	isFuxaServer = false;
	isToRemove = false;
	propertyError = '';
    modbusAddressMapError = '';
    private addressMapChanged = false;
    private addressMapDraft: ModbusAddressEntry[];

    async importModbusAddressMap(event: Event): Promise<void> {
        const input = event.target as HTMLInputElement;
        const file = input.files?.[0];
        if (!file) { return; }
        try {
            const format = file.name.toLowerCase().split('.').pop();
            if ((format !== 'csv' && format !== 'json') || file.size > 262144) {
                throw new Error('Choose a CSV or JSON file up to 256 KiB');
            }
            this.addressMapDraft = parseModbusAddressMap(await file.text(), format);
            this.addressMapChanged = true;
            this.modbusAddressMapError = '';
        } catch (error) {
            this.modbusAddressMapError = error instanceof Error ? error.message : 'Import failed';
        } finally {
            input.value = '';
        }
    }

    get modbusAddressMapCount(): number {
        return (this.addressMapChanged ? this.addressMapDraft : this.data.device?.property?.addressMap)?.length || 0;
    }

    clearModbusAddressMap(): void {
        this.addressMapDraft = [];
        this.addressMapChanged = true;
        this.modbusAddressMapError = '';
    }
	propertyExpanded: boolean;
	propertyLoading: boolean;
	securityMode: any = [];
	security = new DeviceSecurity();
	baudrateType = [110, 300, 600, 1200, 2400, 4800, 9600, 14400, 19200, 28800, 38400, 57600, 115200, 128000, 256000, 921600];
	databitsType = [7, 8];
	stopbitsType = [1, 1.5, 2];
	parityType = ['None', 'Odd', 'Even'];
	melsecFrameType = ['1E', '3E'];
	methodType = ['GET'];//, 'POST'];
	parserType = ['JSON'];//, 'CSV'];
	hostInterfaces = [];
	httpMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
	private iotBaseReadMethods = ['GET', 'POST'];

	// Read methods offered for the IoTHTTP device: GET/POST only; a legacy value
	// (PUT/PATCH/DELETE) saved by an earlier version stays visible.
	get iotReadMethods(): string[] {
		const method = this.data?.device?.property?.method;
		return method && !this.iotBaseReadMethods.includes(method) ? [method, ...this.iotBaseReadMethods] : this.iotBaseReadMethods;
	}

	// IoTHTTP driver ready-made profiles
	iotProfile = 'custom';
	iotProfiles = ['custom', 'firebase', 'restToken', 'basic', 'oauth', 'apiKeyHeader'];

	// Fields set by the profiles: a profile resets them first, so nothing is left over
	// from the previous one (e.g. the Firebase query key with the API key header profile).
	// Values typed by the user (token, user, password, API key, login URL, headers) are kept.
	private iotProfileFields = ['authMode', 'authHeader', 'authQuery', 'loginMethod', 'loginBody',
		'tokenFrom', 'tokenPath', 'tokenInject', 'tokenRefreshMinutes'];

	applyIotProfile(profile: string) {
		const p = this.data && this.data.device ? this.data.device.property : null;
		// 'custom' keeps the current values, to edit them by hand.
		if (!p || profile === 'custom') { return; }
		this.iotProfileFields.forEach(field => p[field] = undefined);
		if (profile === 'firebase') {
			p.method = 'GET';
			p.authMode = 'apiKey';
			p.authQuery = 'auth';
			p.headers = p.headers || '{"Accept":"application/json"}';
		} else if (profile === 'restToken') {
			p.method = 'GET';
			p.authMode = 'bearer';
		} else if (profile === 'basic') {
			p.method = 'GET';
			p.authMode = 'basic';
		} else if (profile === 'oauth') {
			p.method = 'GET';
			p.authMode = 'login';
			p.loginMethod = 'POST';
			p.loginBody = '{"username":"{username}","password":"{password}"}';
			p.tokenFrom = 'json';
			p.tokenPath = 'access_token';
			p.tokenInject = 'headerBearer';
			p.tokenRefreshMinutes = 50;
		} else if (profile === 'apiKeyHeader') {
			p.method = 'GET';
			p.authMode = 'apiKey';
			p.authHeader = 'X-API-Key';
		}
	}

	isValidJson(value: any): boolean {
		if (!value || typeof value !== 'string') { return true; }
		try { JSON.parse(value); return true; } catch (_e) { return false; }
	}

	get iotHeadersInvalid(): boolean { return !this.isValidJson(this.data?.device?.property?.headers); }
	get iotQueryInvalid(): boolean { return !this.isValidJson(this.data?.device?.property?.query); }
	get iotReadBodyInvalid(): boolean { return !this.isValidJson(this.data?.device?.property?.readBody); }
	get iotLoginBodyInvalid(): boolean { return !this.isValidJson(this.data?.device?.property?.loginBody); }

	modbusRtuOptionType = [ModbusOptionType.SerialPort, ModbusOptionType.RTUBufferedPort, ModbusOptionType.AsciiPort];
	modbusTcpOptionType = [ModbusOptionType.TcpPort, ModbusOptionType.UdpPort, ModbusOptionType.TcpRTUBufferedPort, ModbusOptionType.TelnetPort];
	modbusReuseModeType = ModbusReuseModeType;
	redisReadModeType = RedisReadModeType;
	redisReadModeSimple = RedisReadModeType.simple;
	redisReadModeHash = RedisReadModeType.hash;
	// redisReadModeCustom = RedisReadModeType.custom;
	redisOptions = new RedisOptions();
	writeArgsTooltip = '';
	snmpOptions = new SnmpOptions();
	snmpVersionType = SnmpVersion;
	snmpVersionV3 = SnmpVersion.v3;
	snmpTransportType = SnmpTransport;
	snmpSecurityLevelType = SnmpSecurityLevel;
	snmpSecurityLevelNoAuthNoPriv = SnmpSecurityLevel.noAuthNoPriv;
	snmpSecurityLevelAuthPriv = SnmpSecurityLevel.authPriv;
	snmpAuthProtocolType = SnmpAuthProtocol;
	snmpPrivProtocolType = SnmpPrivProtocol;
	showPrivKey: boolean;
	result = '';
	private subscriptionDeviceProperty: Subscription;
	private subscriptionHostInterfaces: Subscription;
	private subscriptionDeviceWebApiRequest: Subscription;
	private destroy$ = new Subject<void>();
	ethernetIpDevices: any[] = [];
	browseLoading = false;

	private projectService: ProjectService;

	constructor(
		private hmiService: HmiService,
		private dialog: MatDialog,
		private translateService: TranslateService,
		private appService: AppService,
		private settingsService: SettingsService,
		public dialogRef: MatDialogRef<DevicePropertyComponent>,
		@Inject(MAT_DIALOG_DATA) public data: any) {
		this.projectService = data.projectService;
	}

	ngOnInit() {
		this.isToRemove = this.data.remove;
		this.ensureGenericEthernetIPConfig();
		this.isFuxaServer = (this.data.device.type && this.data.device.type === DeviceType.FuxaServer) ? true : false;
		for (let key in DeviceType) {
			if (!this.isFuxaServer && key !== DeviceType.FuxaServer) {
				for (let idx = 0; idx < this.data.availableType.length; idx++) {
					if (key.startsWith(this.data.availableType[idx])) {
						this.deviceType[key] = DeviceType[key];
					}
				}
			}
		}
		// set default is only one type
		if (this.data.availableType.length === 1) {
			this.data.device.type = this.data.availableType[0];
		}

		this.subscriptionDeviceProperty = this.hmiService.onDeviceProperty.subscribe(res => {
			if (res.type === DeviceType.OPCUA) {
				this.securityMode = [];
				if (res.result) {
					let secPol = SecurityPolicy;
					for (let idx = 0; idx < res.result.length; idx++) {
						let sec = res.result[idx];
						let mode = this.securityModeToString(sec.securityMode);
						if (sec.securityPolicy.indexOf(secPol.None) !== -1) {
							this.securityMode.push({ value: sec, text: SecurityPolicy.None.toString() + ' - ' + mode });
						} else if (sec.securityPolicy.indexOf(secPol.Basic128Rsa15) !== -1) {
							this.securityMode.push({ value: sec, text: SecurityPolicy.Basic128Rsa15.toString() + ' - ' + mode });
						} else if (sec.securityPolicy.indexOf(secPol.Basic128) !== -1) {
							this.securityMode.push({ value: sec, text: SecurityPolicy.Basic128.toString() + ' - ' + mode });
						} else if (sec.securityPolicy.indexOf(secPol.Basic192Rsa15) !== -1) {
							this.securityMode.push({ value: sec, text: SecurityPolicy.Basic192Rsa15.toString() + ' - ' + mode });
						} else if (sec.securityPolicy.indexOf(secPol.Basic192) !== -1) {
							this.securityMode.push({ value: sec, text: SecurityPolicy.Basic192.toString() + ' - ' + mode });
						} else if (sec.securityPolicy.indexOf(secPol.Basic256Rsa15) !== -1) {
							this.securityMode.push({ value: sec, text: SecurityPolicy.Basic256Rsa15.toString() + ' - ' + mode });
						} else if (sec.securityPolicy.indexOf(secPol.Basic256Sha256) !== -1) {
							this.securityMode.push({ value: sec, text: SecurityPolicy.Basic256Sha256.toString() + ' - ' + mode });
						} else if (sec.securityPolicy.indexOf(secPol.Basic256) !== -1) {
							this.securityMode.push({ value: sec, text: SecurityPolicy.Basic256.toString() + ' - ' + mode });
						} else if (sec.securityPolicy.indexOf(secPol.Aes128_Sha256_RsaOaep) !== -1) {
							this.securityMode.push({ value: sec, text: SecurityPolicy.Aes128_Sha256_RsaOaep.toString() + ' - ' + mode });
						} else if (sec.securityPolicy.indexOf(secPol.Aes256_Sha256_RsaPss) !== -1) {
							this.securityMode.push({ value: sec, text: SecurityPolicy.Aes256_Sha256_RsaPss.toString() + ' - ' + mode });
						}
						if (this.isSecurityMode(sec)) {
							this.securityRadio = sec;
						}
					}
					this.propertyError = '';
				} else if (res.error) {
					this.propertyError = res.error;
				}
			} else if (res.type === DeviceType.BACnet) {
			} else if (res.type === DeviceType.ODBC) {
				if (res?.error) {
					this.propertyError = res.error;
				} else {
					this.databaseTables = res.result;
					for (let idx = 0; idx < res.result?.length; idx++) {
						if (this.isSecurityMode(res.result[idx])) {
							this.tableRadio = res.result[idx];
						}
					}
					this.propertyError = '';
				}
			}
			this.propertyLoading = false;
		});
		// check security
		if (this.data.device.id && (this.data.device.type === DeviceType.OPCUA || this.data.device.type === DeviceType.MQTTclient
			|| this.data.device.type === DeviceType.ODBC || this.data.device.type === DeviceType.SNMP
			|| this.data.device.type === DeviceType.IoTHTTP)) {
			this.projectService.getDeviceSecurity(this.data.device.id).pipe(
				delay(500)
			).subscribe(result => {
				if (result) {
					this.setSecurity(result.value);
				}
			}, err => {
				console.error('get Device Security err: ' + err);
			});
		}

		if (this.data.device.type === DeviceType.SiemensS7) {
			this.data.device.property = this.data.device.property || {};
			this.data.device.property.driver = this.data.device.property.driver || 'snap7';
		}
		if (this.data.device.property) {
			if (!this.data.device.property.baudrate) {
				this.data.device.property.baudrate = 9600;
			}
			if (!this.data.device.property.databits) {
				this.data.device.property.databits = 8;
			}
			if (!this.data.device.property.stopbits) {
				this.data.device.property.stopbits = 1;
			}
			if (!this.data.device.property.parity) {
				this.data.device.property.parity = 'None';
			}
			if (!this.data.device.property.forceFC16) {
				this.data.device.property.forceFC16 = false;
			}
			if (!this.data.device.property.timeout) {
				this.data.device.property.timeout = (this.data.device.type === DeviceType.MQTTclient) ? 10000 : 2000;
			}
		}
		if (this.data.device.type === DeviceType.REDIS) {
			const opts = this.data.device?.property?.options;
			this.redisOptions = (typeof opts === 'string')
				? new RedisOptions()
				: (opts || new RedisOptions());
		}
		this.subscriptionHostInterfaces = this.hmiService.onHostInterfaces.subscribe(res => {
			if (res.result) {
				this.hostInterfaces = res;
			}
		});
		this.subscriptionDeviceWebApiRequest = this.hmiService.onDeviceWebApiRequest.subscribe(res => {
			if (res.result) {
				this.result = JSON.stringify(res.result);
			}
			this.propertyLoading = false;
		});
		this.hmiService.onDeviceBrowseForDevices.pipe(
			takeUntil(this.destroy$)
		).subscribe(res => {
			if (res.device !== this.data.device.id) {
				return;
			}
			this.browseLoading = false;
			this.ethernetIpDevices = res.result || [];
			this.propertyError = res.error || '';
		});
		this.writeArgsTooltip = this.translateService.instant('device.property-redis-write-args-tooltip');
		this.onDeviceTypeChanged();
	}

	ngOnDestroy() {
		this.destroy$.next();
		this.destroy$.complete();
		try {
			if (this.subscriptionDeviceProperty) {
				this.subscriptionDeviceProperty.unsubscribe();
			}
			if (this.subscriptionHostInterfaces) {
				this.subscriptionHostInterfaces.unsubscribe();
			}
			if (this.subscriptionDeviceWebApiRequest) {
				this.subscriptionDeviceWebApiRequest.unsubscribe();
			}
		} catch (err) {
			console.error(err);
		}
	}

	onNoClick(): void {
		this.dialogRef.close();
	}

	onOkClick(): void {
        if (this.addressMapChanged && (this.data.device.type === DeviceType.ModbusTCP ||
            this.data.device.type === DeviceType.ModbusRTU)) {
            this.data.device.property.addressMap = this.addressMapDraft;
        }
		this.data.security = this.getSecurity();
		if (this.data.device.type === DeviceType.REDIS) {
			this.data.device.property.options = this.redisOptions;
		}
		if (this.data.device.type === DeviceType.SNMP) {
			this.data.device.property.options = this.snmpOptions;
		}
	}

	/**
	 * SNMP options are stored in property.options, keep the defaults for the missing fields
	 */
	loadSnmpOptions() {
		const opts = this.data.device?.property?.options;
		this.snmpOptions = new SnmpOptions();
		if (opts && typeof opts === 'object') {
			Object.assign(this.snmpOptions, opts);
		}
		if (this.data.device.property && !this.data.device.property.port) {
			this.data.device.property.port = '161';
		}
	}

	onCheckOpcUaServer() {
		this.propertyLoading = true;
		this.propertyError = '';
		this.hmiService.askDeviceProperty(this.data.device.property.address, this.data.device.type);
	}

	onCheckWebApi() {
		this.propertyLoading = true;
		this.result = '';
		this.hmiService.askWebApiProperty(this.data.device.property);
	}

	onCheckOdbc() {
		this.propertyLoading = true;
		this.result = '';
		this.hmiService.askDeviceProperty(<EndPointSettings>{
			address: this.data.device.property.address,
			uid: this.security.username,
			pwd: this.security.password,
			id: this.data.device.id
		}, this.data.device.type);
	}

	// onCheckBACnetDevice() {
	// 	this.propertyLoading = true;
	// 	this.hmiService.askDeviceProperty(this.data.device.property.address, this.data.device.type);
	// }

	onPropertyExpand(status) {
		this.propertyExpanded = status;
	}

	onAddressChanged() {
		this.propertyLoading = false;
	}

	browseForEthernetIpDevices() {
		this.browseLoading = true;
		this.propertyError = '';
		this.ethernetIpDevices = [];
		this.hmiService.askDeviceBrowseForDevices(this.data.device.id);
	}

	selectEthernetIpDevice(device) {
		if (device) {
			this.data.device.property.address = device.socketAddress?.sin_addr || '';
			this.data.device.name = device.productName || this.data.device.name;
		}
	}

	onDeviceTypeChanged() {
		if (this.data.device.type === DeviceType.WebAPI) {
			this.pollingType = this.pollingWebApiType;
		} else if (this.data.device.type === DeviceType.WebCam) {
			this.pollingType = this.pollingWebCamType;
		} else {
			this.pollingType = this.pollingPlcType;
		}
		if (this.data.device.type === DeviceType.SNMP) {
			this.loadSnmpOptions();
		}
		this.ensureGenericEthernetIPConfig();
	}

	private ensureGenericEthernetIPConfig() {
		if (this.data.device.type !== DeviceType.GenericEthernetIP) {
			return;
		}
		const modules = this.data.device.modules;
		this.data.device.modules = Array.isArray(modules)
			? Object.fromEntries(modules.filter(module => module?.id).map(module => [module.id, module]))
			: (modules || {});
		this.data.device.property = this.data.device.property || {};
		this.data.device.property.ioport = parseInt(this.data.device.property.ioport) || 2222;
	}

	ethernetIpModules(): EthernetIPModule[] {
		return Object.values(this.data.device.modules || {});
	}

	onAddEnipModule() {
		this.editEnipModule(new EthernetIPModule(Utils.getGUID(ETHERNETIPMODULE_PREFIX)));
	}

	onEditEnipModule(module: EthernetIPModule) {
		this.editEnipModule(module);
	}

	onRemoveEnipModule(module: EthernetIPModule) {
		const dialogRef = this.dialog.open(ConfirmDialogComponent, {
			disableClose: true,
			data: { msg: this.translateService.instant('device.enip-module-remove-confirm', { name: module.name }) },
			position: { top: '60px' }
		});
		dialogRef.afterClosed().pipe(takeUntil(this.destroy$)).subscribe(result => {
			if (result) {
				delete this.data.device.modules[module.id];
			}
		});
	}

	private editEnipModule(module: EthernetIPModule) {
		const draft = Object.assign(new EthernetIPModule(module.id), module);
		const dialogRef = this.dialog.open(DeviceEnipmoduleComponent, {
			disableClose: true,
			panelClass: 'app-device-enipmodule',
			data: { module: draft },
			position: { top: '60px' }
		});
		dialogRef.afterClosed().pipe(takeUntil(this.destroy$)).subscribe(result => {
			if (result) {
				this.data.device.modules = this.data.device.modules || {};
				this.data.device.modules[result.id] = result;
			}
		});
	}

	isValid(device): boolean {
		if (this.isToRemove) {
			return true;
		}
		if (!device.name || !device.type) {
			return false;
		}
		return (this.data.exist.find((n) => n === device.name)) ? false : true;
	}

	isSecurityMode(sec) {
		if (JSON.stringify(this.mode) === JSON.stringify(sec)) {
			return true;
		} else {
			return false;
		}
	}

	getSecurity(): DeviceSecurityGeneral {
		if (this.propertyExpanded && this.data.device.type === DeviceType.OPCUA) {
			if (this.securityRadio || this.security.username || this.security.password) {
				let result = <DeviceSecurityGeneral>{
					mode: this.securityRadio,
					uid: this.security.username,
					pwd: this.security.password
				};
				return result;
			}
		} else if (this.propertyExpanded && this.data.device.type === DeviceType.MQTTclient) {
			if (this.security.clientId || this.security.username || this.security.password || this.security.certificateFileName ||
				this.security.privateKeyFileName || this.security.caCertificateFileName) {
				let result = <DeviceSecurityGeneral>{
					clientId: this.security.clientId,
					uid: this.security.username,
					pwd: this.security.password,
					cert: this.security.certificateFileName,
					pkey: this.security.privateKeyFileName,
					caCert: this.security.caCertificateFileName
				};
				return result;
			}
		} else if (this.data.device.type === DeviceType.ODBC) {
			if (this.tableRadio || this.security.username || this.security.password) {
				let result = <DeviceSecurityGeneral>{
					mode: this.tableRadio,
					uid: this.security.username,
					pwd: this.security.password
				};
				return result;
			}
		} else if (this.data.device.type === DeviceType.SNMP) {
			// v1/v2c: pwd is the community, v3: uid user name, pwd authentication key, privKey privacy key
			if (this.security.username || this.security.password || this.security.privKey) {
				let result = <DeviceSecurityGeneral>{
					uid: this.security.username,
					pwd: this.security.password,
					privKey: this.security.privKey
				};
				return result;
			}
		} else if (this.data.device.type === DeviceType.IoTHTTP) {
			// Always returned, also empty: a credential removed in the dialog must be
			// removed from the storage too (an empty value is not saved).
			return <DeviceSecurityGeneral>{
				uid: this.security.username || '',
				pwd: this.security.password || '',
				token: this.security.token || '',
				apiKey: this.security.apiKey || ''
			};
		}
		return null;
	}

	setSecurity(security: string) {
		if (security && security !== 'null') {
			let value = <DeviceSecurityGeneral>JSON.parse(security);
			this.mode = value.mode;
			this.security.username = value.uid;
			this.security.password = value.pwd;
			this.security.clientId = value.clientId;
			this.security.grant_type = value.gt;
			this.security.privKey = value.privKey;
			this.security.token = value.token;
			this.security.apiKey = value.apiKey;
			if (value.uid || value.pwd || value.clientId) {
				this.panelProperty?.open();
			}
			this.security.certificateFileName = value.cert;
			this.security.privateKeyFileName = value.pkey;
			this.security.caCertificateFileName = value.caCert;
			if (value.cert || value.pkey || value.caCert) {
				this.panelCertificate?.open();
			}
		}
	}

	keyDownStopPropagation(event) {
		event.stopPropagation();
	}

	isWithPolling() {
		if (this.data.device?.type === DeviceType.internal) {
			return false;
		}
		if (this.appService.isClientApp || this.appService.isDemoApp) {
			return false;
		}
		return true;
	}

	/** Device permission (device operations, optionally inherited by its tags): not for internal devices, their tags exist only on client side */
	canPermission() {
		return this.data.device?.type !== this.deviceType.internal;
	}

	hasPermission(): boolean {
		return hasPermissionForMode(this.data.device, this.settingsService.getSettings()?.userRole);
	}

	/** Edit device read/write permission (groups or roles), optionally inherited by all its tags */
	onEditPermission() {
		const device = this.data.device;
		let dialogRef = this.dialog.open(PermissionDialogComponent, {
			position: { top: '60px' },
			data: <PermissionData>{
				permission: device.permission,
				permissionRoles: device.permissionRoles ? {
					show: device.permissionRoles.show ? [...device.permissionRoles.show] : null,
					enabled: device.permissionRoles.enabled ? [...device.permissionRoles.enabled] : null
				} : null,
				applyToTags: !!device.permissionTags,
				labels: {
					title: 'device.list-device-permission',
					show: 'dlg.tag-permission-read',
					enabled: 'dlg.tag-permission-write'
				}
			}
		});
		dialogRef.afterClosed().subscribe((result: PermissionData) => {
			if (result) {
				if (result.permission) {
					device.permission = result.permission;
				} else {
					delete device.permission;
				}
				if (result.permissionRoles?.show?.length || result.permissionRoles?.enabled?.length) {
					device.permissionRoles = result.permissionRoles;
				} else {
					delete device.permissionRoles;
				}
				// saved only if enabled (default: permission only for the device operations)
				if (result.applyToTags) {
					device.permissionTags = true;
				} else {
					delete device.permissionTags;
				}
			}
		});
	}

	canEnable() {
		if (this.isFuxaServer || this.data.device?.type === this.deviceType.internal) {
			return false;
		}
		return true;
	}

	onAddWriteKey() {
		this.redisOptions.customCommand.write.args.push({
			name: '',
			value: '',
		});
	}

	onRemoveWriteKey(idx: number) {
		this.redisOptions.customCommand.write.args.splice(idx, 1);
	}

	private securityModeToString(mode): string {
		let secMode = MessageSecurityMode;
		let result = '';
		if (mode === secMode.NONE) {
			this.translateService.get('device.security-none').subscribe((txt: string) => { result = txt; });
		} else if (mode === secMode.SIGN) {
			this.translateService.get('device.security-sign').subscribe((txt: string) => { result = txt; });
		} else if (mode === secMode.SIGNANDENCRYPT) {
			this.translateService.get('device.security-signandencrypt').subscribe((txt: string) => { result = txt; });
		}
		return result;
	}
}

interface DeviceSecurityGeneral {
	mode: string;
	gt: string;
	uid: string;
	pwd: string;
	clientId: string;
	cert: string;
	pkey: string;
	caCert: string;
	privKey: string;
	token?: string;
	apiKey?: string;
}
