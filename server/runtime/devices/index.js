/**
 * Devices manager, manage all the configurated devices in project
 */

'use strict';
var Device = require('./device');
var tagPermission = require('./tag-permission');

var sharedDevices = {};             // Shared Devices list
var activeDevices = Object.create(null);    // Actives Devices list (no prototype: the id can come from the client)
var failedDevices = {};             // Configured devices that could not be created
var runtime;                        // Access to application resource like logger/settings
var wokingStatus;                   // Current status (start/stop) to know if is working

const FuxaServerId = '0';
/**
 * Init by set the access to application resource
 * @param {*} _runtime
 */
function init(_runtime) {
    runtime = _runtime;
    tagPermission.init(_runtime);
}

/**
 * Rebuild all the tags read/write permissions (device and tag) from the project devices
 */
function rebuildTagPermissions() {
    try {
        const projectDevices = Object.assign({}, runtime.project.getDevices() || {});
        const serverDevice = runtime.project.getServer();
        if (serverDevice && !projectDevices[serverDevice.id]) {
            projectDevices[serverDevice.id] = serverDevice;
        }
        tagPermission.rebuild(projectDevices);
    } catch (err) {
        runtime.logger.error('devices.rebuild-tag-permissions: ' + err);
    }
}

/**
 * Load and start all Devices actives
 */
function start() {
    wokingStatus = 'starting';
    devices.load();
    return new Promise(function (resolve, reject) {
        // runtime.logger.info('devices.start-all (' + Object.keys(activeDevices).length + ')', true);
        for (var id in activeDevices) {
            activeDevices[id].start();
        }
        resolve();
        wokingStatus = null;
    });
}

/**
 * Stop all Devices
 */
function stop() {
    wokingStatus = 'stopping';
    return new Promise(function (resolve, reject) {
        // runtime.logger.info('devices.stop-all (' + Object.keys(activeDevices).length + ')');
        var deviceStopfnc = [];
        for (var id in activeDevices) {
            deviceStopfnc.push(activeDevices[id].stop());
        }
        return Promise.all(deviceStopfnc).then(values => {
            resolve(true);
            wokingStatus = null;
        }, reason => {
            runtime.logger.error('devices.stop-all: ' + reason);
            resolve(reason);
            wokingStatus = null;
        });
    });
}

/**
 * Update all by restart all devices
 */
function update() {
    devices.stop().then(function () {
        devices.start().then(function () {

        }).catch(function (err) {
            runtime.logger.error('devices.update-start: ' + err);
        });
    }).catch(function (err) {
        runtime.logger.error('devices.ipdate-stop: ' + err);
    });
}

/**
 * Update the device, load and restart it
 * @param {*} device
 */
function updateDevice(device) {
    tagPermission.updateDevice(device);
    if (!activeDevices[device.id]) {
        if (devices.loadDevice(device) && device.enabled) {
            activeDevices[device.id].start();
        }
    } else {
        activeDevices[device.id].stop().then(function () {
            devices.loadDevice(device);
            if (device.enabled) {
                activeDevices[device.id].start();
            } else {
                delete activeDevices[device.id];
            }
        }).catch(function (err) {
            runtime.logger.error('devices.update-device ' + device.name + ': ' + err);
        });
    }
}

/**
 * Remove the device, stop it if active and remove from actieDevices list
 * @param {*} device
 */
function removeDevice(device) {
    tagPermission.removeDevice(device);
    delete failedDevices[device.id];
    if (!activeDevices[device.id]) {
        delete activeDevices[device.id];
    } else {
        activeDevices[device.id].stop().then(function () {
            delete activeDevices[device.id];
        }).catch(function (err) {
            delete activeDevices[device.id];
            runtime.logger.error('devices.remove-device by stop ' + device.name + ': ' + err);
        });
    }
}

/**
 * Load the device from project and add or remove of active device for the management
 */
function load() {
    var tempdevices = runtime.project.getDevices();
    var serverDevice = runtime.project.getServer();
    activeDevices = Object.create(null);
    failedDevices = {};
    rebuildTagPermissions();
    runtime.daqStorage.reset();
    if (serverDevice) {
        devices.loadDevice(serverDevice);
    }
    // check existing or to add new
    for (var id in tempdevices) {
        if (serverDevice && id === FuxaServerId) {
            continue;
        }
        if (tempdevices[id].enabled) {
            if(tempdevices[id].type == 'ModbusRTU'){
                if(!(tempdevices[id].property.address in sharedDevices)){
                    sharedDevices[tempdevices[id].property.address] = [];
                }
                sharedDevices[tempdevices[id].property.address].push(id);
                tempdevices[id].sharedDevices = sharedDevices;
            }
            devices.loadDevice(tempdevices[id]);
        }
    }
    // log remove device not used
    for (var id in activeDevices) {
        if (Object.keys(tempdevices).indexOf(id) < 0) {
            runtime.logger.info(`devices.load-removed: '${activeDevices[id].name}'`, true);
        }
    }
}

/**
 * Load the device to manage and set on depending of settings
 * @param {*} device
 */
function loadDevice(device) {
    if (activeDevices[device.id]) {
        // device exist
        runtime.logger.info(`'${device.name}' exist`, true);
        activeDevices[device.id].load(device);
    } else {
        // device create
        let tdev = Device.create(device, runtime);
         if (tdev && tdev.start) {
            runtime.logger.info(`'${device.name}' created`);
            activeDevices[device.id] = tdev;
            delete failedDevices[device.id];
            activeDevices[device.id].bindGetProperty(runtime.project.getDeviceProperty);
            activeDevices[device.id].bindUpdateConnectionStatus(setDeviceConnectionStatus);
        } else {
            if (!Device.isInternal(device)) {
                runtime.logger.warn('try to create ' + device.name + ' but plugin is missing!');
                if (device.enabled !== false) {
                    failedDevices[device.id] = 'connect-failed';
                    if (runtime.events) {
                        runtime.events.emit('device-status:changed', { id: device.id, status: 'connect-failed' });
                    }
                } else {
                    delete failedDevices[device.id];
                }
            }
            return false;
        }
    }
    if (runtime.settings.daqEnabled) {
        var fncToSaveDaqValue = runtime.daqStorage.addDaqNode(device.id, activeDevices[device.id].getTagProperty);
        activeDevices[device.id].bindSaveDaqValue(fncToSaveDaqValue);
        activeDevices[device.id].bindGetDaqValueToRestore(runtime.daqStorage.getCurrentStorageFnc());
    }
    return true;
}

/**
 * Return all devices status
 */
function getDevicesStatus() {
    var adev = {};
    for (var id in activeDevices) {
        adev[id] = activeDevices[id].getStatus();
    }
    for (var id in failedDevices) {
        if (!adev[id]) {
            adev[id] = failedDevices[id];
        }
    }
    return adev;
}

/**
 * Return all devices values
 */
function getDevicesValues() {
    var adev = {};
    for (var id in activeDevices) {
        adev[id] = activeDevices[id].getValues();
    }
    return adev;
}


/**
 * Get the Device Tag value
 * used from Alarms
 * @param {*} deviceid
 * @param {*} sigid
 * @param {*} value
 */
function getDeviceValue(deviceid, sigid) {
    if (!tagPermission.canReadInContext(sigid)) {
        return null;
    }
    if (activeDevices[deviceid]) {
        return activeDevices[deviceid].getValue(sigid);
    }
    return null;
}

/**
 * Get the Device Tag value
 * used from Alarms, Script
 * @param {*} sigid
 * @param {*} fully, struct with timestamp
 */
 function getTagValue(sigid, fully) {
     try {
        if (!tagPermission.canReadInContext(sigid)) {
            runtime.logger.debug(`devices.get-tag-value: read not authorized for '${sigid}'`);
            return null;
        }
        let deviceid = getDeviceIdFromTag(sigid)
        if (activeDevices[deviceid]) {
            let result = activeDevices[deviceid].getValue(sigid);
            if (fully) {
                return result;
            } else if (result) {
                return result.value;
            }
        }
    } catch (err) {
        console.error(err);
    }
    return null;
}

/**
 * Get the Device Tag Id
 * used from Script
 * @param {*} tagName
 * @param {*} deviceName
 */
function getTagId(tagName, deviceName) {
    try {
        const devices = runtime.project.getDevices();
        for (var id in devices) {
            if (!deviceName || devices[id].name === deviceName) {
                const tag = Object.values(devices[id].tags).find(tag => tag.name === tagName);
                if (tag) {
                    return tag.id;
                }
            }
        }
    } catch (err) {
        console.error(err);
    }
    return null;
}

/**
 * Set the Device Tag value
 * used from Scripts
 * @param {*} tagid
 * @param {*} value
 */
async function setTagValue(tagid, value) {
    try {
        if (!tagPermission.canWriteInContext(tagid)) {
            runtime.logger.debug(`devices.set-tag-value: write not authorized for '${tagid}'`);
            return null;
        }
        let deviceid = getDeviceIdFromTag(tagid)
        if (activeDevices[deviceid]) {
            return  await activeDevices[deviceid].setValue(tagid, value);
        }
    } catch (err) {
        console.error(err);
    }
    return null;
}

/**
 * Get the Device Tag Daq settings
 * used from Scripts
 * @param {*} tagid
 */
function getTagDaqSettings(tagId) {
    try {
        if (!tagPermission.canReadInContext(tagId)) {
            runtime.logger.debug(`devices.get-tag-daq-settings: read not authorized for '${tagId}'`);
            return null;
        }
        let deviceId = getDeviceIdFromTag(tagId)
        if (activeDevices[deviceId]) {
            return activeDevices[deviceId].getTagDaqSettings(tagId);
        }
    } catch (err) {
        console.error(err);
    }
    return null;
}

/**
 * Set the Device Tag Daq settings
 * used from Scripts
 * @param {*} tagId
 * @param {*} settings
 */
function setTagDaqSettings(tagId, settings) {
    try {
        if (!tagPermission.canWriteInContext(tagId)) {
            runtime.logger.debug(`devices.set-tag-daq-settings: write not authorized for '${tagId}'`);
            return null;
        }
        let deviceId = getDeviceIdFromTag(tagId);
        if (activeDevices[deviceId]) {
            return activeDevices[deviceId].setTagDaqSettings(tagId, settings);
        }
    } catch (err) {
        console.error(err);
    }
    return null;
}

/**
 * Enable/disable Device connection
 * used from Scripts
 * @param {*} deviceName
 * @param {*} enable
 */
function enableDevice(deviceName, enable) {
    try {
        let device = runtime.project.getDevice(deviceName);
        if (device && !tagPermission.canWriteDeviceInContext(device.id)) {
            runtime.logger.debug(`devices.enableDevice: not authorized for '${deviceName}'`);
            return;
        }
        enable = (typeof enable === 'string') ? enable === "true" : Boolean(enable);
        if (device && device.enabled !== enable) {
            device.enabled = enable;
            updateDevice(device);
        }
        runtime.logger.info(`devices.enableDevice: '${deviceName} - ${enable}'`, true);
    } catch (err) {
        console.error(err);
    }
}

/**
 * Get the Device property
 * used from Scripts
 * @param {*} deviceName
 */
function getDeviceProperty(deviceName) {
    try {
        let device = runtime.project.getDevice(deviceName);
        if (device && !tagPermission.canReadDeviceInContext(device.id)) {
            runtime.logger.debug(`devices.getDeviceProperty: not authorized for '${deviceName}'`);
            return null;
        }
        if (device) {
            return device.property;
        }
    } catch (err) {
        console.error(err);
    }
    return null;
}

/**
 * Set the Device property
 * used from Scripts
 * @param {*} deviceName
 * @param {*} property
 */
function setDeviceProperty(deviceName, property) {
    try {
        let device = runtime.project.getDevice(deviceName);
        if (device && !tagPermission.canWriteDeviceInContext(device.id)) {
            runtime.logger.debug(`devices.setDeviceProperty: not authorized for '${deviceName}'`);
            return null;
        }
        if (device) {
            device.property = property;
            updateDevice(device);
        }
    } catch (err) {
        console.error(err);
    }
    return null;
}

/**
 * return Device object
 * used from Scripts
 * @param {*} deviceName string
 * @param {*} asInterface boolean
 */
function getDevice(deviceName, asInterface) {
    try {
        const device = runtime.project.getDevice(deviceName);
        if (device && !tagPermission.canAccessDeviceInContext(device.id)) {
            // the device object gives direct read/write to the driver: only with full access
            runtime.logger.debug(`devices.getDevice: not authorized for '${deviceName}'`);
            return null;
        }
        if (device) {
            return asInterface ? activeDevices[device.id].getComm() : activeDevices[device.id];
        }
        return null;
    } catch (err) {
        console.error(err);
    }
}

/**
 * Get the Device from the tag id
 * used from Alarms
 * @param {*} sigid
 */
 function getDeviceIdFromTag(sigid) {
    for (var id in activeDevices) {
        var tag = activeDevices[id].getTagProperty(sigid);
        if (tag) {
            return id;
        }
    }
    return null;
}

/**
 * Get the Tag value format from the tag id
 * used from Report
 * @param {*} sigid
 */
function getTagFormat(sigid) {
    for (var id in activeDevices) {
        var tag = activeDevices[id].getTagProperty(sigid);
        if (tag) {
            return tag.format;
        }
    }
    return null;
}

/**
 * Return if manager is working (started or stopped)
 */
function isWoking() {
    return (wokingStatus) ? true : false;
}

/**
 * Set the Device Tag value
 * @param {*} deviceid
 * @param {*} sigid
 * @param {*} value
 */
async function setDeviceValue(deviceid, sigid, value, fnc) {
    if (!tagPermission.canWriteInContext(sigid)) {
        runtime.logger.debug(`devices.set-device-value: write not authorized for '${sigid}'`);
        return false;
    }
    if (activeDevices[deviceid]) {
        await activeDevices[deviceid].setValue(sigid, value, fnc);
    }
}

/**
 * Set connection device status to server tag
 * @param {*} deviceId
 * @param {*} status
 */
function setDeviceConnectionStatus(deviceId, status) {
    if (activeDevices[FuxaServerId] && activeDevices[FuxaServerId].setDeviceConnectionStatus) {
        activeDevices[FuxaServerId].setDeviceConnectionStatus(deviceId, status);
    }
}

/**
 * Return the Device browser result Tags/Nodes
 * @param {*} deviceid
 * @param {*} node
 */
function browseDevice(deviceid, node, callback) {
    return new Promise(function (resolve, reject) {
        if (activeDevices[deviceid] && activeDevices[deviceid].browse) {
            activeDevices[deviceid].browse(node, callback).then(function (result) {
                resolve(result);
            }).catch(function (err) {
                reject(err);
            });
        } else {
            reject('Device not found!');
        }
    });
}

function browseForDevices(deviceid, node, callback) {
    if (activeDevices[deviceid] && activeDevices[deviceid].browseForDevices) {
        return activeDevices[deviceid].browseForDevices(node, callback);
    }
    return Device.browseEthernetIPDevices(runtime.plugins.manager, runtime.logger);
}

/**
 * Return Device Tag/Node attribute
 * @param {*} deviceid
 * @param {*} node
 */
function readNodeAttribute(deviceid, node) {
    return new Promise(function (resolve, reject) {
        if (activeDevices[deviceid] && activeDevices[deviceid].readNodeAttribute) {
            activeDevices[deviceid].readNodeAttribute(node).then(function (result) {
                resolve(result);
            }).catch(function (err) {
                reject(err);
            });
        } else {
            reject('Device not found!');
        }
    });
}

/**
 * Return Device Tags settings
 * @param {*} deviceId
 */
function getDeviceTagsResult(deviceId) {
    return new Promise(function (resolve, reject) {
        if (activeDevices[deviceId] && activeDevices[deviceId].getTagsProperty) {
            activeDevices[deviceId].getTagsProperty().then(function (result) {
                resolve(result);
            }).catch(function (err) {
                reject(err);
            });
        } else {
            reject('Device not found!');
        }
    });
}

/**
 * Return the property (security mode) supported from device
 * @param {*} endpoint
 * @param {*} type
 */
function getSupportedProperty(endpoint, type) {
    return Device.getSupportedProperty(endpoint, type, runtime.plugins.manager);
}

/**
 * Return result of request
 * @param {*} property
 */
function getRequestResult(property) {
    return Device.getRequestResult(property);
}

/**
 * Return result of get node values
 * @param {*} tagId
 * @param {*} fromDate
 * @param {*} toDate return current datetime if its not a valid date
 */
async function getHistoricalTags(tagIds, fromTs, toTs) {
    return new Promise((resolve, reject) => {
        /*Check if getting date from script is correct*/
        if (isNaN(toTs) || isNaN(fromTs) || toTs < fromTs) {
            runtime.logger.error(`Incorect Date Format ${fromTs} - ${toTs}`);
            reject(`Incorect Date Format ${fromTs} - ${toTs}`);
        }

        // Not authorized tags are returned empty (no error)
        const unauthorized = tagPermission.isActive() && Array.isArray(tagIds) ? tagIds.map(tagId => !tagPermission.canReadInContext(tagId)) : null;
        if (unauthorized && unauthorized.some(denied => denied)) {
            runtime.logger.debug(`devices.get-historical-tags: read not authorized for some tags`);
            const authorizedIds = tagIds.filter((tagId, idx) => !unauthorized[idx]);
            if (!authorizedIds.length) {
                return resolve(tagIds.map(() => []));
            }
            return runtime.daqStorage.getNodesValues(authorizedIds, fromTs, toTs).then((res) => {
                let pos = 0;
                resolve(tagIds.map((tagId, idx) => unauthorized[idx] ? [] : res[pos++]));
            }).catch((err) => reject(err));
        }
        runtime.daqStorage.getNodesValues(tagIds, fromTs, toTs).then((res) => {
            resolve(res);
        }).catch((err) => reject(err));
    });
}

var devices = module.exports = {
    init: init,
    start: start,
    stop: stop,
    load: load,
    loadDevice: loadDevice,
    update: update,
    updateDevice: updateDevice,
    removeDevice: removeDevice,
    getDevicesStatus: getDevicesStatus,
    getDevicesValues: getDevicesValues,
    getDeviceValue: getDeviceValue,
    getTagValue: getTagValue,
    setTagValue: setTagValue,
    setDeviceValue: setDeviceValue,
    getDeviceIdFromTag: getDeviceIdFromTag,
    browseDevice: browseDevice,
    browseForDevices: browseForDevices,
    readNodeAttribute: readNodeAttribute,
    getDeviceTagsResult: getDeviceTagsResult,
    isWoking: isWoking,
    getSupportedProperty: getSupportedProperty,
    getRequestResult: getRequestResult,
    getTagFormat: getTagFormat,
    enableDevice: enableDevice,
    getDevice: getDevice,
    getTagId: getTagId,
    getTagDaqSettings: getTagDaqSettings,
    setTagDaqSettings: setTagDaqSettings,
    getDeviceProperty: getDeviceProperty,
    setDeviceProperty: setDeviceProperty,
    getHistoricalTags: getHistoricalTags
}
