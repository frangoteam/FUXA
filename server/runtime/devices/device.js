/**
 * Device interface managed with StateMachine INIT/IDLE/POLLING
 */

'use strict';
var S7client = require('./s7');
var OpcUAclient = require('./opcua');
var MODBUSclient = require('./modbus');
var BACNETclient = require('./bacnet');
var HTTPclient = require('./httprequest');
var IoTHTTPclient = require('./iothttp');
var MQTTclient = require('./mqtt');
var EthernetIPclient = require('./ethernetip');
var GenericEthernetIPclient = require('./genericethernetip');
var OmronEthernetIPclient = require('./omron-ethernetip');
var FuxaServer = require('./fuxaserver');
var ODBCclient = require('./odbc');
var ADSclient = require('./adsclient');
// var TEMPLATEclient = require('./template');
var GpioClient = require('./gpio');
var WebCamClient = require('./webcam');
var MELSECclient = require('./melsec');
var REDISclient = require('./redis');
var SNMPclient = require('./snmp');

const path = require('path');
const utils = require('../utils');

var deviceCloseTimeout = 1000;
var DEVICE_CHECK_STATUS_INTERVAL = 5000;
var SERVER_POLLING_INTERVAL = 1000;             // with DAQ enabled, will be saved only changed values in this interval
var DEVICE_POLLING_INTERVAL = 3000;             // with DAQ enabled, will be saved only changed values in this interval
var DISABLE_POLLING_INTERVAL = -1;              // disable polling
var RECONNECT_BACKOFF_BASE = 5000;              // 5s - first reconnect delay after a failure
var RECONNECT_BACKOFF_MAX = 30000;              // 30s - upper bound of the exponential backoff
var STUCK_READ_CONSECUTIVE_LIMIT = 3;           // consecutive OFF checks before forcing a reconnect
var CIRCUIT_FAILURE_THRESHOLD = 3;              // failure episodes before the circuit opens (quarantine)
var CIRCUIT_QUARANTINE_BASE = 60000;            // 60s - first quarantine of the circuit breaker
var CIRCUIT_QUARANTINE_MAX = 300000;            // 5min - upper bound of the quarantine
// Drivers that already manage their own reconnection: the stale-read guard must not
// fight them with an extra disconnect/reconnect cycle.
var STALE_READ_SELF_MANAGED = ['OPCUA', 'MQTTclient'];

var fncGetDeviceProperty;

function Device(data, runtime) {
    var property = { id: data.id, name: data.name, type: data.type };   // Device property (name, id)
    var status = DeviceStatusEnum.INIT;                     // Current status (StateMachine)
    var logger = runtime.logger;                            // Logger
    var events = runtime.events;                            // Events to commit change to runtime
    var manager = runtime.plugins.manager;                  // Plugins manager
    var currentCmd = null;                                  // Current Command (StateMachine)
    var deviceCheckStatus = null;                           // TimerInterval to check Device status (connection)
    var devicePolling = null;                               // TimerInterval to polling read device value
    var deviceConnecting = false;                           // Prevent overlapping connection attempts
    var connectGeneration = 0;                               // Invalidate in-flight connect after stop
    var connectInFlight = false;                             // A comm.connect() promise is still pending
    var inFlightGeneration = 0;                              // Generation that owns connectInFlight
    var lastGoodRead = 0;                                    // Timestamp of the last read that advanced
    var connectionStatus = ConnectionStatusEnum.OFF;        // Connection status depending of read tag value response
    var pollingInterval = DEVICE_POLLING_INTERVAL;
    var tags = {};                                          // Tags of the loaded device (tagId => tag)
    var sharedDevices = data.sharedDevices;
    var tryToConnect = 0;
    var reconnectBackoff = 0;                               // Current backoff (ms) after a connection failure
    var nextReconnectTime = 0;                              // Earliest time the next connection attempt is allowed
    var consecutiveOffChecks = 0;                           // Consecutive checks with stale reads
    var failureEpisodes = 0;                                // Circuit breaker: failure episodes
    var quarantineUntil = 0;                                // Circuit breaker: no connection attempts until
    var quarantineBackoff = 0;                              // Circuit breaker: current quarantine (ms)
    var staleReadWatchdog = !!(runtime.settings && runtime.settings.deviceStaleReadWatchdog); // Opt-in stale-read guard
    var comm;                                               // Interface to OPCUA/S7/.. Device
                                                            // required: connect, disconnect, isConnected, polling, init, load, getValue,
                                                            // getValues, getStatus, setValue, bindAddDaq, getTagProperty,
    fncGetDeviceProperty = runtime.project.getDeviceProperty;

    if (data.type === DeviceEnum.S7) {
        if (!S7client) {
            return null;
        }
        comm = S7client.create(data, logger, events, manager, runtime);
    } else if (data.type === DeviceEnum.OPCUA) {
        if (!OpcUAclient) {
            return null;
        }
        comm = OpcUAclient.create(data, logger, events, manager, runtime);
    } else if (data.type === DeviceEnum.ModbusRTU || data.type === DeviceEnum.ModbusTCP) {
        if (!MODBUSclient) {
            return null;
        }
        comm = MODBUSclient.create(data, logger, events, manager, runtime);
    } else if (data.type === DeviceEnum.BACnet) {
        if (!BACNETclient) {
            return null;
        }
        comm = BACNETclient.create(data, logger, events, manager, runtime);
    } else if (data.type === DeviceEnum.WebAPI) {
        if (!HTTPclient) {
            return null;
        }
        comm = HTTPclient.create(data, logger, events, runtime);
    } else if (data.type === DeviceEnum.IoTHTTP) {
        if (!IoTHTTPclient) {
            return null;
        }
        comm = IoTHTTPclient.create(data, logger, events, runtime);
    } else if (data.type === DeviceEnum.MQTTclient) {
        if (!MQTTclient) {
            return null;
        }
        data.certificatesDir = path.resolve(runtime.settings.appDir, '_certificates');
        comm = MQTTclient.create(data, logger, events, runtime);
    } else if (data.type === DeviceEnum.EthernetIP) {
        if (!EthernetIPclient) {
            return null;
        }
        comm = EthernetIPclient.create(data, logger, events, manager, runtime);
    } else if (data.type === DeviceEnum.GenericEthernetIP) {
        if (!GenericEthernetIPclient) {
            return null;
        }
        comm = GenericEthernetIPclient.create(data, logger, events, manager, runtime);
    } else if (data.type === DeviceEnum.OmronEthernetIP) {
        if (!OmronEthernetIPclient) {
            return null;
        }
        comm = OmronEthernetIPclient.create(data, logger, events, manager, runtime);
    } else if (data.type === DeviceEnum.FuxaServer) {
        if (!FuxaServer) {
            return null;
        }
        comm = FuxaServer.create(data, logger, events, manager);
    } else if (data.type === DeviceEnum.ODBC) {
        if (!ODBCclient) {
            return null;
        }
        comm = ODBCclient.create(data, logger, events, manager);
    } else if (data.type === DeviceEnum.ADSclient) {
        if (!ADSclient) {
            return null;
        }
        comm = ADSclient.create(data, logger, events, manager, runtime);
    } else if (data.type === DeviceEnum.GPIO) {
        if (!GpioClient) {
            return null;
        }
        comm = GpioClient.create(data, logger, events, manager, runtime);
    } else if (data.type === DeviceEnum.WebCam) {
        if (!WebCamClient) {
            return null;
        }
        comm = WebCamClient.create(data, logger, events, manager, runtime);
    } else if (data.type === DeviceEnum.MELSEC) {
        if (!MELSECclient) {
            return null;
        }
        comm = MELSECclient.create(data, logger, events, manager, runtime);
    } else if (data.type === DeviceEnum.REDIS) {
        if (!REDISclient) {
            return null;
        }
        comm = REDISclient.create(data, logger, events, manager, runtime);
    } else if (data.type === DeviceEnum.SNMP) {
        if (!SNMPclient) {
            return null;
        }
        comm = SNMPclient.create(data, logger, events, manager, runtime);
    }
    // else if (data.type === DeviceEnum.Template) {
    //     if (!TEMPLATEclient) {
    //         return null;
    //     }
    //     comm = TEMPLATEclient.create(data, logger, events, manager);
    // }
    if (!comm) {
        return null;
    }
    /**
     * Start StateMachine, init and start TimerInterval to check Device status
     */
    this.start = function () {
        currentCmd = DeviceCmdEnum.START;
        if (status === DeviceStatusEnum.INIT) {
            logger.info(`'${property.name}' start`);
            var self = this;
            this.checkStatus();
            deviceCheckStatus = setInterval(function () {
                self.checkStatus();
            }, DEVICE_CHECK_STATUS_INTERVAL);
        }
    }

    /**
     * Stop StateMachine, Close Device connection, break all TimerInterval (Device status/polling)
     */
    this.stop = function () {
        return new Promise(function (resolve, reject) {
            currentCmd = DeviceCmdEnum.STOP;
            connectGeneration++;
            logger.info(`'${property.name}' stop`);
            if (devicePolling) {
                clearInterval(devicePolling);
                devicePolling = null;
            }
            if (deviceCheckStatus) {
                clearInterval(deviceCheckStatus);
                deviceCheckStatus = null;
            }
            connectionStatus = ConnectionStatusEnum.OFF;
            deviceConnecting = false;
            lastGoodRead = 0;
            reconnectBackoff = 0;
            nextReconnectTime = 0;
            consecutiveOffChecks = 0;
            failureEpisodes = 0;
            quarantineUntil = 0;
            quarantineBackoff = 0;
            comm.disconnect().then(function () {
                status = DeviceStatusEnum.INIT;
                resolve();
            }).catch(function (err) {
                reject(err);
            });;
        });
    }

    /**
     * Circuit breaker: after N failure episodes the device is "opened" (quarantine,
     * growing from 60s up to 5min) and no connection attempt is made while it lasts.
     * This isolates an unstable PLC without hammering the driver on every check.
     */
    var circuitRecordFailure = function () {
        failureEpisodes++;
        if (failureEpisodes >= CIRCUIT_FAILURE_THRESHOLD) {
            quarantineBackoff = quarantineBackoff === 0 ? CIRCUIT_QUARANTINE_BASE : Math.min(quarantineBackoff * 2, CIRCUIT_QUARANTINE_MAX);
            quarantineUntil = Date.now() + quarantineBackoff;
            logger.warn(`'${property.name}' circuit open (quarantine ${Math.round(quarantineBackoff / 1000)}s) after ${failureEpisodes} failures.`);
        }
    };
    var circuitRecordSuccess = function () {
        failureEpisodes = 0;
        quarantineBackoff = 0;
        quarantineUntil = 0;
    };

    /**
     * Check the Device connection, Reconnect
     */
    this.checkStatus = function () {
        const self = this;
        if (status === DeviceStatusEnum.INIT && currentCmd === DeviceCmdEnum.START) {
            const nowMs = Date.now();
            // Exponential backoff + circuit breaker: only attempt a connection after the
            // scheduled delay, never overlapping a connection in progress, and never
            // while the circuit is open (quarantine).
            if (!connectInFlight && !deviceConnecting && nowMs >= nextReconnectTime && nowMs >= quarantineUntil) {
                deviceConnecting = true;
                connectInFlight = true;
                // connect() bumps connectGeneration synchronously, so after the call the
                // generation identifies this attempt; stop() invalidates it.
                const connecting = this.connect();
                const attempt = connectGeneration;
                inFlightGeneration = attempt;
                connecting.then(function () {
                    if (attempt !== connectGeneration || currentCmd !== DeviceCmdEnum.START) {
                        return;
                    }
                    tryToConnect = 0;
                    // The backoff and the circuit breaker are NOT reset here: a PLC that
                    // accepts the connection but never answers a read would reconnect
                    // forever. They are reset below, only when a read actually advances.
                    status = DeviceStatusEnum.IDLE;
                    self.restoreValues();
                }).catch(function (err) {
                    if (attempt !== connectGeneration || currentCmd !== DeviceCmdEnum.START) {
                        return;
                    }
                    logger.error(`'${property.name}' connect error! ${err} (${tryToConnect})`);
                    if (tryToConnect++ > 3) {
                        tryToConnect = 0;
                        self.disconnect().catch(function (e) {
                            logger.warn(`'${property.name}' disconnect after repeated connect errors failed: ${e}`);
                        });
                    }
                    // Exponential backoff: 5s -> 10s -> 20s -> 30s (cap), measured from the start
                    // of the attempt (counting from the failure would add one 5s check each time)
                    reconnectBackoff = reconnectBackoff === 0 ? RECONNECT_BACKOFF_BASE : Math.min(reconnectBackoff * 2, RECONNECT_BACKOFF_MAX);
                    nextReconnectTime = nowMs + reconnectBackoff;
                }).finally(() => {
                    // Only the attempt that still owns the slot may release it: stop() keeps
                    // connectInFlight set so a late settle cannot hide a new attempt, and a
                    // stale attempt cannot clear the flags of the one that replaced it.
                    if (inFlightGeneration === attempt) {
                        connectInFlight = false;
                        inFlightGeneration = 0;
                        deviceConnecting = false;
                    }
                });
            }
        } else if (status === DeviceStatusEnum.IDLE && !comm.isConnected()) {
            status = DeviceStatusEnum.INIT;
            if (devicePolling) {
                clearInterval(devicePolling);
                devicePolling = null;
            }
        }
        // check connection status
        const now = Date.now();
        var lastRead = comm.lastReadTimestamp() || 0;
        // Only a read that advanced proves the link is healthy: reset the reconnect
        // backoff and close the circuit here, never after a bare successful connect().
        if (lastRead > 0 && lastRead > lastGoodRead) {
            lastGoodRead = lastRead;
            reconnectBackoff = 0;
            nextReconnectTime = 0;
            consecutiveOffChecks = 0;
            circuitRecordSuccess();
        }
        if (lastRead < now - pollingInterval * 5) {
            connectionStatus = ConnectionStatusEnum.OFF;
        } else if (lastRead < now - pollingInterval * 2) {
            connectionStatus = ConnectionStatusEnum.WARNING;
        } else {
            connectionStatus = ConnectionStatusEnum.ON;
        }
        // Stale read guard: a device reported as connected that stops answering
        // (continuous read timeouts) is forced to reconnect with backoff instead of
        // keeping a timeout loop that stresses native drivers (e.g. node-snap7).
        // Only with polling active (a device polled on demand, e.g. WebCam, rewrites
        // lastRead itself and would be disconnected forever) and never for the
        // internal server or for drivers that manage their own reconnection.
        if (staleReadWatchdog && data.type !== DeviceEnum.FuxaServer && devicePolling && lastRead > 0
            && STALE_READ_SELF_MANAGED.indexOf(data.type) < 0) {
            if (connectionStatus === ConnectionStatusEnum.OFF) {
                consecutiveOffChecks++;
                if (status === DeviceStatusEnum.IDLE && consecutiveOffChecks >= STUCK_READ_CONSECUTIVE_LIMIT) {
                    consecutiveOffChecks = 0;
                    logger.warn(`'${property.name}' reads are stale; forcing a reconnect with backoff.`);
                    circuitRecordFailure();
                    if (devicePolling) {
                        clearInterval(devicePolling);
                        devicePolling = null;
                    }
                    status = DeviceStatusEnum.INIT;
                    self.disconnect().catch(function (e) {
                        logger.warn(`'${property.name}' disconnect after stale reads failed: ${e}`);
                    });
                    reconnectBackoff = reconnectBackoff === 0 ? RECONNECT_BACKOFF_BASE : Math.min(reconnectBackoff * 2, RECONNECT_BACKOFF_MAX);
                    nextReconnectTime = Date.now() + reconnectBackoff;
                }
            } else {
                consecutiveOffChecks = 0;
            }
        } else {
            consecutiveOffChecks = 0;
        }

        if (this.updateConnectionStatus) {
            this.updateConnectionStatus(property.id, connectionStatus);
        }
    }

    /**
     * Call Device to polling
     */
    this.polling = function () {
        if (currentCmd === DeviceCmdEnum.START && status === DeviceStatusEnum.IDLE) {
            comm.polling();
        }
    }

    /**
     * Call Device to connect and start TimerInterval for read value polling
     */
    this.connect = function () {
        var self = this;
        const attempt = ++connectGeneration;
        if (data.type === DeviceEnum.ModbusRTU) {
            comm.init(MODBUSclient.ModbusTypes.RTU);
        } else if (data.type === DeviceEnum.ModbusTCP) {
            comm.init(MODBUSclient.ModbusTypes.TCP);
        }
        return comm.connect().then(async function () {
            if (attempt !== connectGeneration || currentCmd !== DeviceCmdEnum.START) {
                await comm.disconnect();
                return;
            }
            if (devicePolling) {
                clearInterval(devicePolling);
                devicePolling = null;
            }
            if (pollingInterval !== DISABLE_POLLING_INTERVAL){
                devicePolling = setInterval(function () {
                    self.polling();
                }, pollingInterval);
            }
        });
    }

    /**
     * Call Device to disconnect
     */
    this.disconnect = function () {
        return comm.disconnect();
    }

    /**
     * Call Device to load Tags propperty in local for polling read values
     */
    this.load = function (data) {
        pollingInterval = data.polling || ((data.type === DeviceEnum.FuxaServer) ? SERVER_POLLING_INTERVAL : DEVICE_POLLING_INTERVAL);
        data.polling = pollingInterval;
        tags = data.tags || {};
        return comm.load(data);
    }

    /**
     * Call Device to retrun Tags with values
     */
    this.getValues = function () {
        return comm.getValues();
    }

    /**
     * Call Device to get Tag value with Timestamp
     */
    this.getValue = function (id, value) {
        return comm.getValue(id);
    }

    /**
     * Call Device to return current status
     */
    this.getStatus = function () {
        return comm.getStatus();
    }

    /**
     * Call Device to set Tag value
     * The id can come from the client: only the own tags of the device are written, the drivers look
     * it up in plain objects/arrays, where an inherited name (e.g. '__proto__') would be found too
     */
    this.setValue = async function (id, value, fnc) {
        if (!utils.hasOwnKey(tags, id)) {
            return false;
        }
        const currentTag = this.getValue(id);
        const currentValue = currentTag && typeof currentTag === 'object'
            ? currentTag.value
            : currentTag;
        const fncvalue = this.getValueInFunction(currentValue, value, fnc);
        return await comm.setValue(id, fncvalue);
    }

    /**
     * Call Device to return browser result Tags/Nodes (only OPCUA)
     */
    this.browse = function (path, callback) {
        return new Promise(function (resolve, reject) {
            if (data.type === DeviceEnum.OPCUA) {
                comm.browse(path).then(function (result) {
                    resolve(result);
                }).catch(function (err) {
                    reject(err);
                });
            } else if (data.type === DeviceEnum.BACnet) {
                comm.browse(path).then(function (result) {
                    resolve(result);
                }).catch(function (err) {
                    reject(err);
                });
            } else if (data.type === DeviceEnum.MQTTclient) {
                comm.browse(path, callback).then(function (result) {
                    resolve(result);
                }).catch(function (err) {
                    reject(err);
                });
            } else if (data.type === DeviceEnum.ODBC) {
                comm.browse(path, callback).then(function (result) {
                    resolve(result);
                }).catch(function (err) {
                    reject(err);
                });
            } else if (data.type === DeviceEnum.REDIS) {
                comm.browse(path, callback).then(function (result) {
                    resolve(result);
                }).catch(function (err) {
                    reject(err);
                });
            } else if (data.type === DeviceEnum.SNMP) {
                comm.browse(path).then(function (result) {
                    resolve(result);
                }).catch(function (err) {
                    reject(err);
                });
            } else if (data.type === DeviceEnum.GenericEthernetIP) {
                comm.browse(path, callback).then(resolve).catch(reject);
            } else {
                reject('Browse not supported!');
            }
        });
    }

    this.browseForDevices = function (path, callback) {
        if (data.type !== DeviceEnum.GenericEthernetIP || !comm.browseForDevices) {
            return Promise.reject('Browse for devices not supported!');
        }
        return comm.browseForDevices(path, callback);
    }

    /**
     * Call Device to return Tag/Node attribute (only OPCUA)
     */
    this.readNodeAttribute = function(node) {
        return new Promise(function (resolve, reject) {
            if (data.type === DeviceEnum.OPCUA) {
                comm.readAttribute(node).then(function (result) {
                    resolve(result);
                }).catch(function (err) {
                    reject(err);
                });
            } else {
                reject('Read Node attribute not supported!');
            }
        });
    }

    /**
     * Call Device to return Tags property (WebAPI)
     */
    this.getTagsProperty = function() {
        return new Promise(function (resolve, reject) {
            if (data.type === DeviceEnum.WebAPI && comm.getTagsProperty) {
                comm.getTagsProperty().then(function (result) {
                    resolve(result);
                }).catch(function (err) {
                    reject(err);
                });
            } else {
                reject('Get Tags Property not supported!');
            }
        });
    }

    /**
     * Call Device to bind the DAQ store function
     */
    this.bindSaveDaqValue = function (fnc) {
        comm.bindAddDaq(fnc);
        //return comm.addDaq = fnc;
    }

    this.bindGetDaqValueToRestore = function (fnc) {
        this.getDaqValueToRestore = fnc;
    }
    this.getDaqValueToRestore = null;   // Function to get current value to restore by start

    /**
     * Call Device to return Tag property
     */
    this.getTagProperty = function (id) {
        return comm.getTagProperty(id);
    }

    /**
     * Bind function to ask project stored property (security)
     */
    this.bindGetProperty = function (fnc) {
        if (data.type === DeviceEnum.OPCUA || data.type === DeviceEnum.MQTTclient || data.type === DeviceEnum.ODBC || data.type === DeviceEnum.SNMP ||
            data.type === DeviceEnum.IoTHTTP) {
            comm.bindGetProperty(fnc);
        }
    }

    /**
     * Bind function to update connection status to server
     */
    this.bindUpdateConnectionStatus = function (fnc) {
        this.updateConnectionStatus = fnc;
    }

    this.updateConnectionStatus = null;

    /**
     * Set connection status of device in FuxaServer
     * used only from FuxaServer device
     * @param {*} deviceId
     * @param {*} status
     */
    this.setDeviceConnectionStatus = function (deviceId, status) {
        comm.setConnectionStatus(deviceId, status);
    }

    /**
     * return the value calculated with the function if defined
     */
    this.getValueInFunction = function (current, value, fnc) {
        try {
            if (!fnc || fnc.length < 2) return value;
            if (!current) {
                current = 0;
            }
            if (fnc[0] === 'add') {
                return parseFloat(current) + parseFloat(fnc[1]);
            } else if (fnc[0] === 'remove') {
                return parseFloat(current) - parseFloat(fnc[1]);
            }
        } catch (err) {
            logger.error(err);
        }
        return value;
    }

    this.restoreValues = () => {
        try {
            if (this.getDaqValueToRestore) {
                var self = this;
                this.getDaqValueToRestore(property.id).then(async (toRestore) => {
                    var restored = 0;
                    for (let element of toRestore) {
                        if (element.id && !utils.isNullOrUndefined(element.value)) {
                            const result = await self.setValue(element.id, element.value);
                            if (result) {
                                restored++;
                            }
                        }
                    }
                    logger.info(`'${property.name}' restored ${restored}/${toRestore.length} values`);
                }).catch((err) => {
                    logger.error(`'${property.name}' restore error! ${err}`);
                });
            }
        } catch (err) {
            logger.error(`'${property.name}' restore error! ${err}`);
        }
    }

    this.getTagDaqSettings = (tagId) => {
        return comm.getTagDaqSettings ? comm.getTagDaqSettings(tagId) : null;
    }

    this.setTagDaqSettings = (tagId, settings) => {
        return comm.setTagDaqSettings ? comm.setTagDaqSettings(tagId, settings) : null;
    }

    this.getComm = () => {
        return comm;
    }

    this.getName = () => {
        return property.name;
    }

    this.getType = () => {
        return property.type;
    }

    this.load(data);
}

/**
 * Return the property (security mode) supported from device
 * @param {*} endpoint
 * @param {*} type
 */
function getSupportedProperty(endpoint, type, packagerManager) {
    var self = this;
    return new Promise(function (resolve, reject) {
        if (type === DeviceEnum.OPCUA) {
            OpcUAclient.getEndPoints(endpoint, packagerManager).then(function (result) {
                resolve(result);
            }).catch(function (err) {
                reject(err);
            });
        } else if (type === DeviceEnum.ODBC) {
            ODBCclient.getTables(endpoint, fncGetDeviceProperty, packagerManager).then(function (result) {
                resolve(result);
            }).catch(function (err) {
                reject(err);
            });
        } else {
            reject('getSupportedProperty not supported!');
        }
    });
}

/**
 * Return the result of request
 * @param {*} property
 */
function getRequestResult(property) {
    return new Promise(function (resolve, reject) {
        if (HTTPclient) {
            HTTPclient.getRequestResult(property).then(function (result) {
                resolve(result);
            }).catch(function (err) {
                reject(err);
            });
        } else {
            reject('getRequestResult not supported!');
        }
    });
}

/**
 * Load the plugin library
 * @param {*} type
 */
function loadPlugin(type, module) {
    if (type === DeviceEnum.S7) {
        S7client = require(module);
    } else if (type === DeviceEnum.OPCUA) {
        OpcUAclient = require(module);
    } else if (DeviceEnum.ModbusTCP.startsWith(type)) {
        MODBUSclient = require(module);
    } else if (type === DeviceEnum.BACnet) {
        BACNETclient = require(module);
    } else if (type === DeviceEnum.WebAPI) {
        HTTPclient = require(module);
    } else if (type === DeviceEnum.IoTHTTP) {
        IoTHTTPclient = require(module);
    } else if (type === DeviceEnum.MQTTclient) {
        MQTTclient = require(module);
    } else if (type === DeviceEnum.EthernetIP) {
        EthernetIPclient = require(module);
    } else if (type === DeviceEnum.GenericEthernetIP) {
        GenericEthernetIPclient = require(module);
    } else if (type === DeviceEnum.OmronEthernetIP) {
        OmronEthernetIPclient = require(module);
    } else if (type === DeviceEnum.FuxaServer) {
        FuxaServer = require(module);
    } else if (type === DeviceEnum.ODBC) {
        ODBCclient = require(module);
    } else if (type === DeviceEnum.ADSclient) {
        ADSclient = require(module);
    } else if (type === DeviceEnum.GPIO) {
        GpioClient = require(module);
    } else if (type === DeviceEnum.MELSEC) {
        MELSECclient = require(module);
    } else if (type === DeviceEnum.REDIS) {
        REDISclient = require(module);
    } else if (type === DeviceEnum.SNMP) {
        SNMPclient = require(module);
    }
}

function isInternal(device) {
    return (device.type === DeviceEnum.internal);
}

function browseEthernetIPDevices(manager, logger) {
    if (GenericEthernetIPclient && GenericEthernetIPclient.browseForDevices) {
        return GenericEthernetIPclient.browseForDevices(manager, logger);
    }
    return Promise.reject('Generic EtherNet/IP plugin is not installed');
}

module.exports = {
    init: function (settings) {
        // deviceCloseTimeout = settings.deviceCloseTimeout || 15000;
    },
    create: function (data, runtime) {
        return new Device(data, runtime);
    },
    getSupportedProperty: getSupportedProperty,
    getRequestResult: getRequestResult,
    loadPlugin: loadPlugin,
    browseEthernetIPDevices: browseEthernetIPDevices,
    isInternal: isInternal,

    get DeviceType() { return DeviceEnum }
}

/**
 * Device type supported
 */
var DeviceEnum = {
    S7: 'SiemensS7',
    OPCUA: 'OPCUA',
    ModbusRTU: 'ModbusRTU',
    ModbusTCP: 'ModbusTCP',
    BACnet: 'BACnet',
    WebAPI: 'WebAPI',
    IoTHTTP: 'IoTHTTP',
    MQTTclient: 'MQTTclient',
    EthernetIP: 'EthernetIP',
    GenericEthernetIP: 'GenericEthernetIP',
    OmronEthernetIP: 'OmronEthernetIP',
    FuxaServer: 'FuxaServer',
    ODBC: 'ODBC',
    ADSclient: 'ADSclient',
    GPIO: 'GPIO',
    internal: 'internal',
    WebCam: 'WebCam',
    MELSEC: 'MELSEC',
    REDIS: 'REDIS',
    SNMP: 'SNMP',
    // Template: 'template'
}

/**
 * State of StateMachine
 */
var DeviceStatusEnum = {
    INIT: 'init',
    IDLE: 'idle',
    POLLING: 'polling'
}

/**
 * Command of StateMachine
 */
var DeviceCmdEnum = {
    STOP: 'stop',
    START: 'start',
    CONNECT: 'connect'
}

/**
 * State of Connection
 */
 var ConnectionStatusEnum = {
    OFF: 0,
    WARNING: 3, // up to 5 times the polling interval without response
    ON: 5,
}
