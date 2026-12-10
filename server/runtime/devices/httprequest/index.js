/**
 * 'http': webapi wrapper to manage REST API request
 */
'use strict';
const http = require('http');
const https = require('https');
const axios = require('axios');
const utils = require('../../utils');
const deviceUtils = require('../device-utils');

const DEFAULT_REQUEST_TIMEOUT = 30000; // ms, used when property.timeout is missing

function _resolveTimeout(property) {
    const configured = Number(property && property.timeout);
    return configured > 0 ? configured : DEFAULT_REQUEST_TIMEOUT;
}

// Node.js 20 and later give each address of a host 250 ms to connect (500 ms
// from Node.js 26) and then drop the attempt and try the next address. A host
// that is slower to reach over IPv4 while its IPv6 address is unreachable then
// fails with AggregateError (#2664), so allow each attempt longer.
const CONNECT_ATTEMPT_TIMEOUT = 2000;
const requestOptions = {
    httpAgent: new http.Agent({ ...http.globalAgent.options, autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT }),
    httpsAgent: new https.Agent({ ...https.globalAgent.options, autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT })
};

function HTTPclient(_data, _logger, _events, _runtime) {
    var runtime = _runtime;
    var data = _data;                   // Current webapi data
    var logger = _logger;               // Logger var working = false;                // Working flag to manage overloading polling and connection
    var working = false;                // Working flag to manage overloading polling and connection
    var connected = false;              // Connected flag
    var events = _events;               // Events to commit change to runtime
    var lastStatus = '';                // Last webapi status
    var varsValue = [];                 // Signale to send to frontend { id, type, value }
    var requestItemsMap = Object.create(null);           // Map of request (JSON, CSV, XML, ...) {key: item path, value: tag}
    var identityPaths = new Set();                       // configured identity paths of array references, e.g. 'groups:[1]:items:[]:code'
    var identityWarned = new Set();                      // tag ids already warned for identity not found
    const LAST_INDEX = /\[\d+\](?=[^\[]*$)/;             // last array index of a flat address, e.g. 'groups:[1]:items:[0]:code' -> '[0]'
    var overloading = 0;                // Overloading counter to mange the break connection
    var lastTimestampRequest;           // Last Timestamp request
    var lastTimestampValue;             // Last Timestamp of asked values
    var newItemsCount;                  // Count of new items, between load and received

    var apiProperty = { getTags: null, postTags: null, format: 'JSON', ownFlag: true };
    var inflight = null;                // AbortController of the pending read request

    var _requestTimeout = function () {
        return _resolveTimeout(data.property);
    }

    var _abortInflight = function () {
        if (inflight) {
            try {
                inflight.abort();
            } catch (err) { }
            inflight = null;
        }
    }

    var _isCanceled = function (reason) {
        return !!reason && (reason.code === 'ERR_CANCELED' || reason.name === 'CanceledError');
    }

    /**
     * Connect the client by make a request
     */
    this.connect = function () {
        return new Promise(function (resolve, reject) {
            if (_checkConnection()) {
                try {
                    if (_checkWorking(true)) {
                        logger.info(`'${data.name}' try to connect ${apiProperty.getTags}`, true);
                        _clearVarsValue();
                        _emitStatus('connect-ok');
                        resolve();
                        connected = true;
                        lastTimestampRequest = new Date().getTime();
                        _checkWorking(false);
                    } else {
                        reject();
                    }
                } catch (err) {
                    logger.error(`'${data.name}' try to connect error! ${err}`);
                    _checkWorking(false);
                    connected = false;
                    _emitStatus('connect-error');
                    _clearVarsValue();
                    reject();
                }
            } else {
                logger.error(`'${data.name}' missing connection data!`);
                connected = false;
                _emitStatus('connect-failed');
                _clearVarsValue();
                reject();
            }
        });
    }

    /**
     * Disconnect the client
     * Emit connection status to clients, clear all Tags values
     */
    this.disconnect = function () {
        return new Promise(function (resolve, reject) {
            _abortInflight();
            _checkWorking(false);
            logger.info(`'${data.name}' disconnected!`, true);
            connected = false;
            _emitStatus('connect-off');
            _clearVarsValue();
            resolve();
        });
    }

    /**
     * Read values in polling mode
     * Update the tags values list, save in DAQ if value changed or in interval and emit values to clients
     */
    this.polling = async function () {
        if (_checkWorking(true)) {
            // check connection status
            let dt = new Date().getTime();
            if ((lastTimestampRequest + (data.polling * 3)) < dt) {
                // No successful read for three polling periods: abort the
                // pending request and let the device state machine reconnect.
                // Returning here is essential: releasing the guard and then
                // awaiting a new request is what used to pile up hung requests.
                _emitStatus('connect-error');
                _abortInflight();
                _checkWorking(false);
                connected = false;
                return;
            }
            try {
                const result = await _readRequest();
                if (result) {
                    let varsValueChanged = await _updateVarsValue(result);
                    lastTimestampValue = new Date().getTime();
                    _emitValues(varsValue);
                    if (this.addDaq && !utils.isEmptyObject(varsValueChanged)) {
                        this.addDaq(varsValueChanged, data.name, data.id);
                    }
                    if (lastStatus !== 'connect-ok') {
                        _emitStatus('connect-ok');
                    }
                }
                _checkWorking(false);
            } catch (reason){
                if (_isCanceled(reason)) {
                    // Expected when a stale request is aborted on purpose.
                    logger.info(`'${data.name}' request canceled`, true);
                } else {
                    logger.error(`'${data.name}' _readRequest error! ${reason}`);
                }
                _checkWorking(false);
            };
        } else {
            _emitStatus('connect-busy');
        }
    }

    /**
     * Return if http request is working
     * is disconnected if the last request result is older as 3 polling interval
     */
    this.isConnected = function () {
        return connected;
    }

    /**
     * Set the callback to set value to DAQ
     */
    this.bindAddDaq = function (fnc) {
        this.addDaq = fnc;                          // Add the DAQ value to db history
    }
    this.addDaq = null;                             // Callback to add the DAQ value to db history

    /**
     * Return the timestamp of last read tag operation on polling
     * @returns
     */
     this.lastReadTimestamp = () => {
        return lastTimestampValue;
    }

    /**
     * Load Tags to read by polling
     */
    this.load = function (_data) {
        varsValue = [];
        data = JSON.parse(JSON.stringify(_data));
        try {
            requestItemsMap = Object.create(null);
            identityPaths.clear();
            identityWarned.clear();
            var count = Object.keys(data.tags).length;
            for (var id in data.tags) {
                const address = data.tags[id].address || data.tags[id].id;
                if (_isIdentityTag(data.tags[id], address)) {
                    identityPaths.add(address.replace(LAST_INDEX, '[]'));
                }
                if (!requestItemsMap[address]) {
                    requestItemsMap[address] = [data.tags[id]];
                } else {
                    requestItemsMap[address].push(data.tags[id]);
                }
            }
            logger.info(`'${data.name}' data loaded (${count})`, true);
        } catch (err) {
            logger.error(`'${data.name}' load error! ${err}`);
        }
    }

    /**
     * Return Tag value { id: <name>, value: <value>, ts: <lastTimestampValue> }
     */
    this.getValue = function (id) {
        if (varsValue[id]) {
            return {id: id, value: varsValue[id].value, ts: lastTimestampValue };
        }
        return null;
    }

    /**
     * Return Tags values array { id: <name>, value: <value>, type: <type> }
     */
    this.getValues = function () {
        return varsValue;
    }

    /**
     * Set the Tag value, not used
     */
    this.setValue = async function (tagId, value) {
        if (apiProperty.ownFlag && data.tags[tagId]) {
            if (apiProperty.postTags) {
                value = _parseValue(data.tags[tagId].type, value);
                data.tags[tagId].value = await deviceUtils.tagRawCalculator(value, data.tags[tagId], runtime);
                try {
                    await axios.post(apiProperty.postTags, [{id: tagId, value: data.tags[tagId].value}], { ...requestOptions, timeout: _requestTimeout() });
                    lastTimestampRequest = new Date().getTime();
                    logger.info(`setValue '${data.tags[tagId].name}' to ${value})`, true, true);
                    return true;
                } catch (err) {
                    logger.error(`setValue '${data.tags[tagId].name}' error! ${err}`);
                }
            } else {
                logger.error(`postTags undefined (setValue)`, true);
            }
        } else {
            logger.error(`setValue not supported!`, true);
        }
        return false;
    }

    /**
     * Return connection status 'connect-off', 'connect-ok', 'connect-error'
     */
    this.getStatus = function () {
        return lastStatus;
    }

    /**
     * Return Tag property
     */
    this.getTagProperty = function (id) {
        if (data.tags[id]) {
            return { id: id, name: data.tags[id].name, type: data.tags[id].type, format: data.tags[id].format };
        } else {
            return null;
        }
    }

    /**
     * Return Tags property
     */
    this.getTagsProperty = function () {
        return new Promise(function (resolve, reject) {
            try {
                resolve({ tags: Object.values(requestItemsMap), newTagsCount: newItemsCount });
            } catch (err) {
                reject(err);
            }
        });
    }

    /**
     * Return the Daq settings of Tag
     * @returns
     */
    this.getTagDaqSettings = (tagId) => {
        return data.tags[tagId] ? data.tags[tagId].daq : null;
    }

    /**
     * Set Daq settings of Tag
     * @returns
     */
    this.setTagDaqSettings = (tagId, settings) => {
        if (data.tags[tagId]) {
            utils.mergeObjectsValues(data.tags[tagId].daq, settings);
        }
    }

    var _checkConnection = function () {
        if (data.property.address) {
            apiProperty.getTags = data.property.address;
            apiProperty.ownFlag = false;
        } else {
            apiProperty.ownFlag = true;
            apiProperty.getTags = data.property.getTags;
            apiProperty.postTags = data.property.postTags;
        }
        return apiProperty.getTags || apiProperty.postTags;
    }

    var _readRequest = function () {
        return new Promise(function (resolve, reject) {
            if (apiProperty.getTags) {
                _abortInflight();
                const controller = new AbortController();
                inflight = controller;
                axios.get(apiProperty.getTags, {
                    ...requestOptions,
                    timeout: _requestTimeout(),
                    signal: controller.signal
                }).then(res => {
                    if (inflight === controller) {
                        inflight = null;
                    }
                    lastTimestampRequest = new Date().getTime();
                    resolve(res.data);
                }).catch(err => {
                    if (inflight === controller) {
                        inflight = null;
                    }
                    reject(err);
                });
            } else {
                reject();
            }
        });
    }

    /**
     * Clear the Tags values by setting to null
     * Emit to clients
     */
    var _clearVarsValue = function () {
        for (var id in varsValue) {
            varsValue[id].value = null;
        }
        _emitValues(varsValue);
    }

    /**
     * Update the Tags values read
     * For WebAPI NotOwn: first convert the request data to a flat struct
     * @param {*} reqdata
     */
    var _updateVarsValue = async (reqdata) => {
        const timestamp = new Date().getTime();
        var changed = {};
        if (apiProperty.ownFlag) {
            var newItems = 0;
            for (var i = 0; i < reqdata.length; i++) {
                const id = reqdata[i].id;
                if (id) {
                    if (!data.tags[id]) {
                        newItems++;
                    } else {
                        reqdata[i].daq = data.tags[id].daq;
                    }
                    requestItemsMap[id] = [reqdata[i]];
                    reqdata[i].changed = varsValue[id] && reqdata[i].value !== varsValue[id].value;
                    if (!utils.isNullOrUndefined(reqdata[i].value)) {
                        reqdata[i].value = await deviceUtils.tagValueCompose(reqdata[i].value, varsValue[id] ? varsValue[id].value : null, data.tags[id], runtime);
                        reqdata[i].timestamp = timestamp;
                        if (this.addDaq && deviceUtils.tagDaqToSave(reqdata[i], timestamp)) {
                            changed[id] = reqdata[i];
                        }
                    }
                    reqdata[i].changed = false;
                    varsValue[id] = reqdata[i];
                }
            }
            newItemsCount = newItems;
            return changed;
        } else {
            var someval = false;
            var result = {};
            var items = dataToFlat(reqdata, apiProperty);
            var identityIndex = _buildIdentityIndex(items);
            for (var key in requestItemsMap) {
                for (var index in requestItemsMap[key]) {
                    var tag = requestItemsMap[key][index];
                    if (tag) {
                        const mapped = _getMappedItem(items, tag, key, identityIndex);
                        if (!mapped.found) {
                            continue;
                        }
                        someval = true;
                        result[tag.id] = {
                            id: tag.id,
                            value: mapped.value,
                            type: mapped.type,
                            daq: tag.daq,
                            tagref: tag
                        };
                    }
                }
            }
            if (someval) {
                for (var id in result) {
                    result[id].changed = varsValue[id] && result[id].value !== varsValue[id].value;
                    if (!utils.isNullOrUndefined(result[id].value)) {
                        result[id].value = await deviceUtils.tagValueCompose(result[id].value, varsValue[id] ? varsValue[id].value : null, result[id].tagref, runtime);
                        result[id].timestamp = timestamp;
                        if (this.addDaq && deviceUtils.tagDaqToSave(result[id], timestamp)) {
                            changed[id] = result[id];
                        }
                    }
                    result[id].changed = false;
                    varsValue[id] = result[id];
                }
                return changed;
            }
        }
        return null;
    }

    /**
     * Resolve a configured tag in a flattened external WebAPI response.
     * Array references use the identifier selected in the tag editor instead
     * of retaining the numeric position from the response used for setup.
     */
    /**
     * Tag selected from a JSON array by identity (selid) and value (selval)
     */
    var _isIdentityTag = function (tag, address) {
        return !!(tag.memaddress && tag.options && tag.options.selid && tag.options.selval && LAST_INDEX.test(address));
    }

    /**
     * Index the array elements of the response by typed identity, limited to the configured identity paths:
     * 'groups:[1]:items:[]:code=4' -> '[2]', 'groups:[1]:items:[]:code="4"' -> '[3]'
     * (first occurrence wins)
     */
    var _buildIdentityIndex = function (items) {
        const index = new Map();
        if (!identityPaths.size) {
            return index;
        }
        for (const address in items) {
            const match = LAST_INDEX.exec(address);
            if (match) {
                const path = address.replace(LAST_INDEX, '[]');
                if (!identityPaths.has(path)) {
                    continue;
                }
                const identity = path + '=' + JSON.stringify(items[address]);
                if (!index.has(identity)) {
                    index.set(identity, match[0]);
                }
            }
        }
        return index;
    }

    var _getMappedItem = function (items, tag, address, identityIndex) {
        if (_isIdentityTag(tag, address)) {
            const path = address.replace(LAST_INDEX, '[]') + '=';
            const arrayIndex = Object.prototype.hasOwnProperty.call(tag.options, 'selkey')
                ? identityIndex.get(path + JSON.stringify(tag.options.selkey))
                // legacy tag: identity is the tag name (string), may match a string or a number/boolean
                : identityIndex.get(path + JSON.stringify(tag.name)) ?? identityIndex.get(path + tag.name);
            const valueAddress = arrayIndex && tag.memaddress.replace(LAST_INDEX, arrayIndex);
            if (valueAddress && Object.prototype.hasOwnProperty.call(items, valueAddress)) {
                return { found: true, value: items[valueAddress] };
            }
            // never fall back to the array position: it could be another object's value
            if (!identityWarned.has(tag.id)) {
                identityWarned.add(tag.id);
                logger.warn(`'${data.name}' tag '${tag.name}' identity not found in response (${address})`);
            }
            return { found: false };
        }
        if (!Object.prototype.hasOwnProperty.call(items, address)) {
            return { found: false };
        }
        const valueAddress = tag.memaddress || address;
        return {
            found: Object.prototype.hasOwnProperty.call(items, valueAddress),
            value: items[valueAddress],
            type: items[address]?.type
        };
    }

    /**
     * Emit the webapi connection status
     * @param {*} status
     */
    var _emitStatus = function (status) {
        lastStatus = status;
        events.emit('device-status:changed', { id: data.id, status: status });
    }

    /**
     * Emit the webapi Tags values array { id: <name>, value: <value>, type: <type> }
     * @param {*} values
     */
    var _emitValues = function (values) {
        events.emit('device-value:changed', { id: data.id, values: values });
    }

    /**
     * Used to manage the async connection and polling automation (that not overloading)
     * @param {*} check
     */
    var _checkWorking = function (check) {
        if (check && working) {
            overloading++;
            logger.warn(`'${data.name}' working (connection || polling) overload! ${overloading}`);
            if (overloading >= 3) {
                // Still busy after three polling periods: cancel the pending
                // request, release the guard and report false. The caller must
                // not continue and start another request on top of the old one.
                connected = false;
                _abortInflight();
                working = false;
                overloading = 0;
            }
            return false;
        }
        working = check;
        overloading = 0;
        return true;
    }

    /**
     * Cheack and parse the value return converted value
     * @param {*} type as string
     * @param {*} value as string
     * return converted value
     */
    var _parseValue = function (type, value) {
        if (type === 'number') {
            return parseFloat(value);
        } else if (type === 'boolean') {
            return deviceUtils.parseValue(value, type);
        } else if (type === 'string') {
            return value;
        } else {
            let val = parseFloat(value);
            if (Number.isNaN(val)) {
                // maybe boolean
                val = Number(value);
                // maybe string
                if (Number.isNaN(val)) {
                    val = value;
                }
            } else {
                val = parseFloat(val.toFixed(5));
            }
            return val;
        }
    }
}

function dataToFlat(data, property) {

    var parseTree = function(nodes, id, parent) {
        let result = Object.create(null);
        let nodeId = id;
        if (parent) {
            nodeId = parent + ':' + nodeId;
        }
        if (Array.isArray(nodes)) {
            let idx = 0;
            for(var key in nodes) {
                let tres = parseTree(nodes[key], '[' + idx++ + ']', nodeId);
                Object.keys(tres).forEach( key => {
                    result[key] = tres[key];
                });
            }
        } else if (nodes && typeof nodes === 'object') {
            for(var key in nodes) {
                let tres = parseTree(nodes[key], key, nodeId);
                Object.keys(tres).forEach( key => {
                    result[key] = tres[key];
                });
            }
        } else {
            result[nodeId] = nodes;
        }
        return result;
    }

    if (property.format === 'CSV') {

    } else if (property.format === 'JSON') {
        return parseTree(data);
    }
    return data;
}

/**
 * Return the result of http request
 */
function getRequestResult(property) {
    return new Promise(function (resolve, reject) {
        try {
            if (property.method === 'GET') {
                axios.get(property.address, { ...requestOptions, timeout: _resolveTimeout(property) }).then(res => {
                    resolve(res.data);
                }).catch(err => {
                    reject(err);
                });
            } else {
                reject('getrequestresult-error: method is missing!');
            }
        } catch (err) {
            reject('getrequestresult-error: ' + err);
        }
    });
}

module.exports = {
    init: function (settings) {
        // deviceCloseTimeout = settings.deviceCloseTimeout || 15000;
    },
    create: function (data, logger, events, runtime) {
        return new HTTPclient(data, logger, events, runtime);
    },
    getRequestResult: getRequestResult
}
