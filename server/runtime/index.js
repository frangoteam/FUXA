
/**
 * 'runtime': Manager the communication with frontend (socket.io)
 */

var Promise = require('bluebird');
var Events = require('./events');
var events = Events.create();
var devices = require('./devices');
var project = require('./project');
var users = require('./users');
var apiKeys = require('./apikeys');
var alarms = require('./alarms');
var notificator = require('./notificator');
var scripts = require('./scripts');
var plugins = require('./plugins');
var utils = require('./utils');
var localization = require('./localization');
const jwt = require('jsonwebtoken');
const path = require('path');
const daqstorage = require('./storage/daqstorage');
const schedulerStorage = require('./scheduler/scheduler-storage');
const schedulerService = require('./scheduler/scheduler-service');
const recipeStorage = require('./recipes/recipe-storage');
const recipeService = require('./recipes/recipe-service');
var jobs = require('./jobs');
const tagPermission = require('./devices/tag-permission');

var api;
var settings
var logger;
var io;
var alarmsMgr;
var notificatorMgr;
var scriptsMgr;
var jobsMgr;
var schedulerInitPromise = Promise.resolve();
var tagsSubscription = new Map();
var socketPool = new Map();
var socketMutex = new Map();

function isSocketWriteAuthorized(socket) {
    if (!settings || !settings.secureEnabled || settings.secureOnlyEditor) {
        return true;
    }
    return !!(socket && socket.isAuthenticated);
}

/**
 * Set the socket permission from the current user (users cache), as the REST api does:
 * called once at the connection and at the user change, never on the socket events.
 * A removed user becomes guest.
 * @param {*} socket
 */
function applySocketUser(socket) {
    const user = users.getUserCache(socket.userId);
    if (user) {
        socket.userGroups = user.groups;
    } else {
        socket.userId = 'guest';
        socket.userGroups = ['guest'];
        socket.isAuthenticated = false;
    }
    // tag read filter recomputed at the next broadcast with the new permission
    socket.tagsReadFilter = null;
}

/**
 * Update the open sockets of the changed or removed user
 * @param {*} username
 */
function onUserChange(username) {
    if (!io || !settings?.secureEnabled || !username) {
        return;
    }
    io.sockets.sockets.forEach((socket) => {
        if (socket.isAuthenticated && socket.userId === username) {
            applySocketUser(socket);
            logger.info(`socket.io client ${socket.id}: permission updated for changed user '${username}'`);
        }
    });
}

function isSocketAdminAuthorized(socket) {
    if (!settings || !settings.secureEnabled) {
        return true;
    }
    // same permission as the REST api: in role mode only the built-in admin,
    // a legacy groups value (e.g. 255) left on a role user is not admin
    return !!(socket && socket.isAuthenticated && api?.authJwt?.haveAdminPermission(getSocketPermission(socket)));
}

function init(_io, _api, _settings, _log, eventsMain) {
    io = _io;
    settings = _settings;
    logger = _log;
    api = _api;
    localization.init({
        i18nPath: settings.httpStatic ? path.join(settings.httpStatic, 'assets', 'i18n') : undefined,
        logger
    });
    // check runtime init dependency and send to main if ready
    var checkInit = function () {
        if (!events.listenerCount('init-plugins-ok') && !events.listenerCount('init-users-ok') && !events.listenerCount('init-project-ok')) {
            eventsMain.emit('init-runtime-ok');
        }
    }
    events.once('init-plugins-ok', checkInit);
    events.once('init-users-ok', checkInit);
    events.once('init-project-ok', checkInit);


    daqstorage.init(settings, logger, runtime);

    // Initialize scheduler services
    schedulerInitPromise = schedulerStorage.init(settings, logger, runtime).then(() => {
        return schedulerService.init(settings, logger, runtime);
    }).then(() => {
        logger.info('runtime init scheduler services successful!', true);
    }).catch(err => {
        logger.error('runtime.failed-to-init scheduler services: ' + err);
    });

    // Initialize recipe services
    recipeStorage.init(settings, logger, runtime).then(() => {
        return recipeService.init(settings, logger, runtime);
    }).then(() => {
        logger.info('runtime init recipes successful!', true);
    }).catch(err => {
        logger.error('runtime.failed-to-init recipes: ' + err);
    });

    plugins.init(settings, logger).then(result => {
        logger.info('runtime init plugins successful!', true);
        events.emit('init-plugins-ok');
    }).catch(function (err) {
        logger.error('runtime.failed-to-init plugins');
    });

    apiKeys.init(settings, logger).then(() => {
        logger.info('runtime init apiKeys successful!', true);
    }).catch(err => {
        logger.error('runtime.failed-to-init apiKeys: ' + err);
    });

    // a changed or removed user takes effect also on its open sockets
    users.onUserChange(onUserChange);
    users.init(settings, logger).then(result => {
        logger.info('runtime init users successful!', true);
        events.emit('init-users-ok');
    }).catch(function (err) {
        logger.error('runtime.failed-to-init users');
    });

    project.init(settings, logger, runtime).then(result => {
        logger.info('runtime init project successful!', true);
        events.emit('init-project-ok');
    }).catch(function (err) {
        logger.error('runtime.failed-to-init project');
    });
    alarmsMgr = alarms.create(runtime);
    notificatorMgr = notificator.create(runtime);
    scriptsMgr = scripts.create(runtime);
    jobsMgr = jobs.create(runtime);
    devices.init(runtime);

    events.on('project-device:change', updateDevice);
    events.on('device-value:changed', updateDeviceValues);
    events.on('device-status:changed', updateDeviceStatus);
    events.on('alarms-status:changed', updateAlarmsStatus);
    events.on('tag-change:subscription', subscriptionTagChange);
    events.on('script-console', scriptConsoleOutput);

    io.on('connection', async (socket) => {
        logger.info(`socket.io client connected ${socket.id}`);
        socket.tagsClientSubscriptions = [];
        // check authorizations
        const query = (socket && socket.handshake && socket.handshake.query) ? socket.handshake.query : {};
        var token = query.token;
        if (!query.token || query.token === 'null') {
            token = api.authJwt.getGuestToken();
        }
        socket.userId = null;
        socket.userGroups = null;
        socket.isAuthenticated = !settings.secureEnabled;
        if (settings.secureEnabled) {
            try {
                const decoded = jwt.verify(token, api.authJwt.secretCode);
                if (decoded.type === 'refresh') {
                    throw new Error('refresh token not accepted as access token');
                }
                socket.userId = decoded.id;
                socket.userGroups = decoded.groups;
                socket.isAuthenticated = decoded.id && decoded.id !== 'guest';
                if (socket.isAuthenticated) {
                    // the groups of the user now, not the ones in the token (demoted or removed user)
                    applySocketUser(socket);
                }
                if (!settings.secureOnlyEditor) {
                    logger.info(`Client connected with ${socket.isAuthenticated ? 'authenticated token' : 'guest access'}`);
                }
            } catch (error) {
                logger.error(`Token error: ${error}`);
                socket.disconnect();
                return;
            }
        }

        socket.on('disconnect', (reason) => {
            logger.info('socket.io disconnection:', socket.id, 'reason', reason);
        });

        // client ask device status
        socket.on(Events.IoEventTypes.DEVICE_STATUS, (message) => {
            if (message === 'get') {
                var adevs = devices.getDevicesStatus();
                for (var id in adevs) {
                    socket.emit(Events.IoEventTypes.DEVICE_STATUS, { id: id, status: adevs[id] });
                }
            } else {
                logger.warn(`${Events.IoEventTypes.DEVICE_STATUS}: rejected client status update from ${socket.userId || 'guest'}`);
            }
        });
        // client ask device property
        socket.on(Events.IoEventTypes.DEVICE_PROPERTY, (message) => {
            try {
                if (!isSocketAdminAuthorized(socket)) {
                    logger.warn(`${Events.IoEventTypes.DEVICE_PROPERTY}: unauthorized request from ${socket.userId || 'guest'}`);
                    return;
                }
                if (message && message.endpoint && message.type) {
                    devices.getSupportedProperty(message.endpoint, message.type).then(result => {
                        message.result = result;
                        socket.emit(Events.IoEventTypes.DEVICE_PROPERTY, message);
                    }).catch(function (err) {
                        logger.error(`${Events.IoEventTypes.DEVICE_PROPERTY}: ${err}`);
                        message.error = err;
                        socket.emit(Events.IoEventTypes.DEVICE_PROPERTY, message);
                    });
                } else {
                    logger.error(`${Events.IoEventTypes.DEVICE_PROPERTY}: wrong message`);
                    message = message || {};
                    message.error = 'wrong message';
                    socket.emit(Events.IoEventTypes.DEVICE_PROPERTY, message);
                }
            } catch (err) {
                logger.error(`${Events.IoEventTypes.DEVICE_PROPERTY}: ${err}`);
            }
        });
        // client ask device values
        socket.on(Events.IoEventTypes.DEVICE_VALUES, (message) => {
            try {
                if (message === 'get' || message?.cmd === 'get') {
                    var adevs = devices.getDevicesValues();
                    for (var id in adevs) {
                        updateDeviceValues({ id: id, values: adevs[id] || {} });
                    }
                } else if (message.cmd === 'set' && message.var) {
                    if (!isSocketWriteAuthorized(socket)) {
                        logger.warn(`${Events.IoEventTypes.DEVICE_VALUES}: unauthorized write attempt from ${socket.userId || 'guest'}`);
                        socket.emit(Events.IoEventTypes.DEVICE_VALUES, { cmd: 'set-unauthorized', var: message.var });
                        return;
                    }
                    if (tagPermission.isActive() && !tagPermission.canWrite(getSocketPermission(socket), message.var.id)) {
                        logger.warn(`${Events.IoEventTypes.DEVICE_VALUES}: tag write not authorized '${message.var.id}' from ${socket.userId || 'guest'}`);
                        socket.emit(Events.IoEventTypes.DEVICE_VALUES, { cmd: 'set-unauthorized', var: message.var, unauthorized: { write: [message.var.id] } });
                        return;
                    }
                    // permission already checked: no user context, to not propagate it to the driver timers/events
                    devices.setDeviceValue(message.var.source, message.var.id, message.var.value, message.fnc);
                }
            } catch (err) {
                logger.error(`${Events.IoEventTypes.DEVICE_VALUES}: ${err}`);
            }
        });
        // client ask device browse
        socket.on(Events.IoEventTypes.DEVICE_BROWSE, (message) => {
            try {
                if (!isSocketAdminAuthorized(socket)) {
                    logger.warn(`${Events.IoEventTypes.DEVICE_BROWSE}: unauthorized request from ${socket.userId || 'guest'}`);
                    return;
                }
                if (message) {
                    if (message.device) {
                        devices.browseDevice(message.device, message.node, function (nodes) {
                            socket.emit(Events.IoEventTypes.DEVICE_BROWSE, nodes);
                        }).then(result => {
                            message.result = result;
                            socket.emit(Events.IoEventTypes.DEVICE_BROWSE, message);
                        }).catch(function (err) {
                            logger.error(`${Events.IoEventTypes.DEVICE_BROWSE}: ${err}`);
                            message.error = err;
                            socket.emit(Events.IoEventTypes.DEVICE_BROWSE, message);
                        });
                    }
                }
            } catch (err) {
                logger.error(`${Events.IoEventTypes.DEVICE_BROWSE}: ${err}`);
            }
        });
        socket.on(Events.IoEventTypes.DEVICE_BROWSE_FOR_DEVICES, (message) => {
            if (!isSocketAdminAuthorized(socket)) {
                logger.warn(`${Events.IoEventTypes.DEVICE_BROWSE_FOR_DEVICES}: unauthorized request from ${socket.userId || 'guest'}`);
                return;
            }
            if (!message || !message.device) {
                return;
            }
            devices.browseForDevices(message.device, message.node).then(result => {
                socket.emit(Events.IoEventTypes.DEVICE_BROWSE_FOR_DEVICES, { ...message, result });
            }).catch(error => {
                logger.error(`${Events.IoEventTypes.DEVICE_BROWSE_FOR_DEVICES}: ${error}`);
                socket.emit(Events.IoEventTypes.DEVICE_BROWSE_FOR_DEVICES, { ...message, error: error.message || error });
            });
        });
        // client ask device node attribute
        socket.on(Events.IoEventTypes.DEVICE_NODE_ATTRIBUTE, (message) => {
            try {
                if (!isSocketAdminAuthorized(socket)) {
                    logger.warn(`${Events.IoEventTypes.DEVICE_NODE_ATTRIBUTE}: unauthorized request from ${socket.userId || 'guest'}`);
                    return;
                }
                if (message) {
                    if (message.device) {
                        devices.readNodeAttribute(message.device, message.node).then(result => {
                            socket.emit(Events.IoEventTypes.DEVICE_NODE_ATTRIBUTE, message);
                        }).catch(function (err) {
                            logger.error(`${Events.IoEventTypes.DEVICE_NODE_ATTRIBUTE}: ${err}`);
                            message.error = err;
                            socket.emit(Events.IoEventTypes.DEVICE_NODE_ATTRIBUTE, message);
                        });
                    }
                }
            } catch (err) {
                logger.error(`${Events.IoEventTypes.DEVICE_NODE_ATTRIBUTE}: ${err}`);
            }
        });
        // client query DAQ values
        socket.on(Events.IoEventTypes.DAQ_QUERY, (msg) => {
            try {
                if (msg && Array.isArray(msg.sids) && msg.sids.length) {
                    // Not authorized tags are returned empty (no error, to keep the UI stable)
                    // (only if tag permission is configured, otherwise null and as before)
                    const deniedSids = tagPermission.isActive()
                        ? tagPermission.getDeniedRead(getSocketPermission(socket), msg.sids)
                        : null;
                    const unauthorizedSids = deniedSids?.size ? deniedSids : null;
                    const TIME_CHUNK_SIZE = 6 * 60 * 60 * 1000;
                    const MAX_TIME_CHUNKS = 744; // Maximum query range: 186 days
                    const MAX_SIDS = 100;
                    if (msg.sids.length > MAX_SIDS) {
                        socket.emit(Events.IoEventTypes.DAQ_ERROR, {
                            gid: msg.gid,
                            error: `Invalid DAQ query (maximum ${MAX_SIDS} tags)`
                        });
                        return;
                    }
                    if (!Number.isFinite(msg.from) || !Number.isFinite(msg.to) || msg.from >= msg.to ||
                        msg.to - msg.from > TIME_CHUNK_SIZE * MAX_TIME_CHUNKS) {
                        socket.emit(Events.IoEventTypes.DAQ_ERROR, {
                            gid: msg.gid,
                            error: 'Invalid DAQ time range (maximum range is 186 days)'
                        });
                        return;
                    }
                    const readTag = (sid, from, to) => unauthorizedSids?.has(sid) ? Promise.resolve([]) : daqstorage.getNodeValues(sid, from, to);
                    if (!msg.chunked) {
                        // Single result: read one tag and one 7-day chunk at a time and stop once
                        // the values held in memory exceed the limit, instead of loading the whole
                        // range of all tags at once
                        const SINGLE_READ_CHUNK_SIZE = 7 * 24 * 60 * 60 * 1000;
                        const readChunks = utils.chunkTimeRange(msg.from, msg.to, SINGLE_READ_CHUNK_SIZE);
                        const maxPoints = utils.getDaqMaxPoints(settings);
                        const processSingle = async () => {
                            try {
                                const values = [];
                                let points = 0;
                                for (const sid of msg.sids) {
                                    let tagValues = null;
                                    for (let chunkIndex = 0; chunkIndex < readChunks.length; chunkIndex++) {
                                        const chunk = readChunks[chunkIndex];
                                        // Storage ranges are inclusive: advance later chunks by 1 ms
                                        // so samples on a boundary are not returned twice
                                        const chunkValues = await readTag(sid, chunkIndex ? chunk.start + 1 : chunk.start, chunk.end);
                                        points += chunkValues?.length || 0;
                                        if (points > maxPoints) {
                                            socket.emit(Events.IoEventTypes.DAQ_ERROR, {
                                                gid: msg.gid,
                                                error: `DAQ query exceeds the maximum of ${maxPoints} values, reduce the time range or the number of tags`
                                            });
                                            return;
                                        }
                                        if (readChunks.length === 1) {
                                            tagValues = chunkValues;
                                        } else {
                                            tagValues = tagValues || [];
                                            for (const value of Array.isArray(chunkValues) ? chunkValues : []) {
                                                tagValues.push(value);
                                            }
                                        }
                                    }
                                    values.push(tagValues);
                                }
                                const daqResult = {
                                    gid: msg.gid,
                                    result: values,
                                    chunk: { index: 1, of: 1 }
                                };
                                if (unauthorizedSids) {
                                    daqResult.unauthorized = { read: Array.from(unauthorizedSids) };
                                }
                                socket.emit(Events.IoEventTypes.DAQ_RESULT, daqResult);
                            } catch (error) {
                                logger.error(`${Events.IoEventTypes.DAQ_QUERY}: ${error.stack || error}`);
                                socket.emit(Events.IoEventTypes.DAQ_ERROR, { gid: msg.gid, error });
                            }
                        };
                        processSingle();
                        return;
                    }
                    const timeChunks = utils.chunkTimeRange(msg.from, msg.to, TIME_CHUNK_SIZE);
                    const processChunks = async () => {
                        var counter = 1;
                        for (const chunk of timeChunks) {
                            try {
                                const values = await Promise.all(msg.sids.map(sid => readTag(sid, chunk.start, chunk.end)));
                                const daqResult = {
                                    gid: msg.gid,
                                    result: values,
                                    chunk: {
                                        index: counter++,
                                        of: timeChunks.length
                                    }
                                };
                                if (unauthorizedSids) {
                                    daqResult.unauthorized = { read: Array.from(unauthorizedSids) };
                                }
                                socket.emit(Events.IoEventTypes.DAQ_RESULT, daqResult);
                            } catch (error) {
                                logger.error(`${Events.IoEventTypes.DAQ_QUERY}: ${error.stack || error}`);
                                socket.emit(Events.IoEventTypes.DAQ_ERROR, { gid: msg.gid, error });
                                return;
                            }
                        }
                    }
                    processChunks();
                }
            } catch (err) {
                logger.error(`${Events.IoEventTypes.DAQ_QUERY}: ${err}`);
                socket.emit(Events.IoEventTypes.DAQ_ERROR, {
                    gid: msg && msg.gid,
                    error: err && err.message ? err.message : String(err)
                });
            }
        });
        // client ask alarms status
        socket.on(Events.IoEventTypes.ALARMS_STATUS, (message) => {
            if (message === 'get') {
                updateAlarmsStatus(socket);
            }
        });
        // client ask host interfaces
        socket.on(Events.IoEventTypes.HOST_INTERFACES, (message) => {
            try {
                if (!isSocketAdminAuthorized(socket)) {
                    logger.warn(`${Events.IoEventTypes.HOST_INTERFACES}: unauthorized request from ${socket.userId || 'guest'}`);
                    return;
                }
                if (message === 'get') {
                    message = {};
                    utils.getHostInterfaces().then(result => {
                        message.result = result;
                        socket.emit(Events.IoEventTypes.HOST_INTERFACES, message);
                    }).catch(function (err) {
                        logger.error(`${Events.IoEventTypes.HOST_INTERFACES}: ${err}`);
                        message.error = err;
                        socket.emit(Events.IoEventTypes.HOST_INTERFACES, message);
                    });
                } else {
                    logger.error(`${Events.IoEventTypes.HOST_INTERFACES}: wrong message`);
                    message.error = 'wrong message';
                    socket.emit(Events.IoEventTypes.HOST_INTERFACES, message);
                }
            } catch (err) {
                logger.error(`${Events.IoEventTypes.HOST_INTERFACES}: ${err}`);
            }
        });
        // client ask device webapi request and return result
        socket.on(Events.IoEventTypes.DEVICE_WEBAPI_REQUEST, (message) => {
            try {
                if (!isSocketAdminAuthorized(socket)) {
                    logger.warn(`${Events.IoEventTypes.DEVICE_WEBAPI_REQUEST}: unauthorized request from ${socket.userId || 'guest'}`);
                    return;
                }
                if (message && message.property) {
                    devices.getRequestResult(message.property).then(result => {
                        message.result = result;
                        socket.emit(Events.IoEventTypes.DEVICE_WEBAPI_REQUEST, message);
                    }).catch(function (err) {
                        logger.error(`${Events.IoEventTypes.DEVICE_WEBAPI_REQUEST}: ${err}`);
                        message.error = err;
                        socket.emit(Events.IoEventTypes.DEVICE_WEBAPI_REQUEST, message);
                    });
                } else {
                    logger.error(`${Events.IoEventTypes.DEVICE_WEBAPI_REQUEST}: wrong message`);
                    message = message || {};
                    message.error = 'wrong message';
                    socket.emit(Events.IoEventTypes.DEVICE_WEBAPI_REQUEST, message);
                }
            } catch (err) {
                logger.error(`${Events.IoEventTypes.DEVICE_WEBAPI_REQUEST}: ${err}`);
            }
        });
        // client ask device tags configurtions, used for connections that load tags dinamically (webapi)
        socket.on(Events.IoEventTypes.DEVICE_TAGS_REQUEST, (message) => {
            try {
                if (!isSocketAdminAuthorized(socket)) {
                    logger.warn(`${Events.IoEventTypes.DEVICE_TAGS_REQUEST}: unauthorized request from ${socket.userId || 'guest'}`);
                    return;
                }
                if (message && message.deviceId) {
                    devices.getDeviceTagsResult(message.deviceId).then(result => {
                        message.result = result;
                        socket.emit(Events.IoEventTypes.DEVICE_TAGS_REQUEST, message);
                    }).catch(function (err) {
                        logger.error(`${Events.IoEventTypes.DEVICE_TAGS_REQUEST}: ${err}`);
                        message.error = err;
                        socket.emit(Events.IoEventTypes.DEVICE_TAGS_REQUEST, message);
                    });
                } else {
                    logger.error(`${Events.IoEventTypes.DEVICE_TAGS_REQUEST}: wrong message`);
                    message.error = 'wrong message';
                    socket.emit(Events.IoEventTypes.DEVICE_TAGS_REQUEST, message);
                }
            } catch (err) {
                logger.error(`${Events.IoEventTypes.DEVICE_TAGS_REQUEST}: ${err}`);
            }
        });
        socket.on(Events.IoEventTypes.DEVICE_TAGS_SUBSCRIBE, (message) => {
            try {
                // Never trust the client payload: a non-array value would make
                // the broadcast loop below throw on .includes() and abort the
                // delivery for every other socket (see updateDeviceValues).
                const tagsId = message && message.tagsId;
                socket.tagsClientSubscriptions = Array.isArray(tagsId)
                    ? tagsId.filter(id => typeof id === 'string')
                    : [];
                // tag read permission: checked here, once for the subscription, the broadcast uses the result
                socket.tagsReadFilter = null;
                if (tagPermission.isActive()) {
                    const readFilter = getSocketReadFilter(socket);
                    // inform the client about the subscribed tags not authorized (their values are not sent)
                    const deniedRead = readFilter.denied.size
                        ? socket.tagsClientSubscriptions.filter(id => readFilter.denied.has(id))
                        : [];
                    if (deniedRead.length) {
                        socket.emit(Events.IoEventTypes.DEVICE_VALUES, { cmd: 'unauthorized', unauthorized: { read: deniedRead } });
                    }
                }
                if (message && message.sendLastValue) {
                    var adevs = devices.getDevicesValues();
                    for (var id in adevs) {
                        updateDeviceValues({ id: id, values: adevs[id] || {}});
                    }
                }
            } catch (err) {
                logger.error(`${Events.IoEventTypes.DEVICE_TAGS_SUBSCRIBE}: ${err}`);
            }
        });
        socket.on(Events.IoEventTypes.DEVICE_TAGS_UNSUBSCRIBE, (message) => {
            try {
            } catch (err) {
                logger.error(`${Events.IoEventTypes.DEVICE_TAGS_UNSUBSCRIBE}: ${err}`);
            }
        });
        socket.on(Events.IoEventTypes.DEVICE_ENABLE, (message) => {
            try {
                if (!isSocketWriteAuthorized(socket)) {
                    logger.warn(`${Events.IoEventTypes.DEVICE_ENABLE}: unauthorized enable attempt from ${socket.userId || 'guest'}`);
                    return;
                }
                // device permission: checked here with the socket user (no user context, to not propagate it to the driver)
                const device = tagPermission.isActive() ? project.getDevice(message.deviceName) : null;
                if (device && !tagPermission.checkDevice(getSocketPermission(socket), device.id).write) {
                    logger.warn(`${Events.IoEventTypes.DEVICE_ENABLE}: device '${message.deviceName}' not authorized for ${socket.userId || 'guest'}`);
                    return;
                }
                devices.enableDevice(message.deviceName, message.enable);
            } catch (err) {
                logger.error(`${Events.IoEventTypes.DEVICE_ENABLE}: ${err}`);
            }
        });
        // client cancel recipe execution
        socket.on('recipe:cancel-execution', (message) => {
            try {
                if (!isSocketWriteAuthorized(socket)) {
                    logger.warn('recipe:cancel-execution: unauthorized request from ' + (socket.userId || 'guest'));
                    return;
                }
                if (message && message.recipeId) {
                    runtime.recipeService.cancelRecipe(message.recipeId);
                }
            } catch (err) {
                logger.error('recipe:cancel-execution: ' + err);
            }
        });
    });

    setInterval(() => {
        io.emit(Events.IoEventTypes.ALIVE, { message: 'FUXA server is alive!' });
    }, (settings.heartbeatIntervalSec || 10) * 1000);
}

function start() {
    return new Promise(function (resolve, reject) {
        // load project
        project.load().then(result => {
            return schedulerInitPromise.then(() => schedulerService.loadSchedulers());
        }).then(() => {
            // start to comunicate with devices
            devices.start().then(function () {
                resolve(true);
            }).catch(function (err) {
                logger.error('runtime.failed-to-start-devices: ' + err);
                reject();
            });
            // start alarms manager
            alarmsMgr.start().then(function () {
                resolve(true);
            }).catch(function (err) {
                logger.error('runtime.failed-to-start-alarms: ' + err);
                reject();
            });
            // start notificator manager
            notificatorMgr.start().then(function () {
                resolve(true);
            }).catch(function (err) {
                logger.error('runtime.failed-to-start-notificator: ' + err);
                reject();
            });
            // start scripts manager
            scriptsMgr.start().then(function () {
                resolve(true);
            }).catch(function (err) {
                logger.error('runtime.failed-to-start-scripts: ' + err);
                reject();
            });
            // start jobs manager
            jobsMgr.start().then(function () {
                resolve(true);
            }).catch(function (err) {
                logger.error('runtime.failed-to-start-jobs: ' + err);
                reject();
            });
        }).catch(function (err) {
            logger.error('runtime.failed-to-start: ' + err);
            reject();
        });
    });
}

function stop() {
    return new Promise(function (resolve, reject) {
        Promise.all([
            devices.stop().catch(function (err) {
                logger.error('runtime.failed-to-stop-devices: ' + err);
            }),
            alarmsMgr.stop().catch(function (err) {
                logger.error('runtime.failed-to-stop-alarms: ' + err);
            }),
            notificatorMgr.stop().catch(function (err) {
                logger.error('runtime.failed-to-stop-notificatorMgr: ' + err);
            }),
            scriptsMgr.stop().catch(function (err) {
                logger.error('runtime.failed-to-stop-scriptsMgr: ' + err);
            }),
            schedulerService.stopAllSchedulers().catch(function (err) {
                logger.error('runtime.failed-to-stop-schedulers: ' + err);
            }),
            jobsMgr.stop().catch(function (err) {
                logger.error('runtime.failed-to-stop-jobsMgr: ' + err);
            })
        ]).then(function () {
            resolve(true);
        }).catch(function (err) {
            reject(err);
        });
    });
}

function update(cmd, data) {
    return new Promise(function (resolve, reject) {
        try {
            if (cmd === project.ProjectDataCmdType.SetDevice) {
                devices.updateDevice(data);
                alarmsMgr.reset();
            } else if (cmd === project.ProjectDataCmdType.DelDevice) {
                devices.removeDevice(data);
                alarmsMgr.reset();
            } else if (cmd === project.ProjectDataCmdType.SetAlarm || cmd === project.ProjectDataCmdType.DelAlarm) {
                alarmsMgr.reset();
                notificatorMgr.reset();
            } else if (cmd === project.ProjectDataCmdType.SetNotification || cmd === project.ProjectDataCmdType.DelNotification) {
                notificatorMgr.reset();
            } else if (cmd === project.ProjectDataCmdType.SetScript) {
                scriptsMgr.updateScript(data);
            } else if (cmd === project.ProjectDataCmdType.DelScript) {
                scriptsMgr.removeScript(data);
            } else if (cmd === project.ProjectDataCmdType.SetView || cmd === project.ProjectDataCmdType.DelView) {
                schedulerInitPromise.then(() => schedulerService.reconcileProjectSchedulers()).then(() => {
                    resolve(true);
                }).catch(err => {
                    logger.error('runtime.failed-to-reconcile-schedulers: ' + err);
                    reject(err);
                });
                return;
            } else if (cmd === project.ProjectDataCmdType.SetReport || cmd === project.ProjectDataCmdType.DelReport) {
                jobsMgr.reset();
            }
            resolve(true);
        } catch (err) {
            if (err.stack) {
                logger.error(err.stack);
            } else {
                logger.error(err);
            }
            reject();
        }
    });
}

function restart(clear) {
    return new Promise(function (resolve, reject) {
        try {
            stop().then(function () {
                if (clear) {
                    alarmsMgr.clear();
                    notificatorMgr.clear();
                }
                logger.info('runtime.update-project: stopped!', true);
                start().then(function () {
                    logger.info('runtime.update-project: restart!');
                    resolve(true);
                }).catch(function (err) {
                    logger.error('runtime.update-project-start: ' + err);
                    reject();
                });
            }).catch(function (err) {
                logger.error('runtime.update-project-stop: ' + err);
                reject();
            });
        } catch (err) {
            if (err.stack) {
                logger.error(err.stack);
            } else {
                logger.error(err);
            }
            reject();
        }
    });
}


function updateDevice(event) {
    console.log('emit updateDevice: ' + event);
}

/**
 * Transmit the device values to all frontend
 * @param {*} event
 */
function updateDeviceValues(event) {
    try {
        //!TOFIX
        // Tag read permission: no check here, each socket has its read filter computed at the subscription
        const tagPermissionActive = tagPermission.isActive();
        if (settings.broadcastAll === false) {
            const allTags = Object.values(event.values);
            Array.from(io.sockets.sockets.values()).forEach((socket) => {
                // One malformed subscription must not stop the broadcast for
                // all the other connected clients.
                try {
                    let tags;
                    if (tagPermissionActive) {
                        // subscribed and readable tags
                        const allowed = getSocketReadFilter(socket).allowed;
                        tags = allTags.filter((tag) => allowed.has(tag.id));
                    } else {
                        const subscriptions = Array.isArray(socket.tagsClientSubscriptions)
                            ? socket.tagsClientSubscriptions
                            : [];
                        tags = allTags.filter((tag) => subscriptions.includes(tag.id));
                    }
                    socket.emit(Events.IoEventTypes.DEVICE_VALUES, {
                        id: event.id,
                        values: tagsToSend(tags)
                    });
                } catch (err) {
                    logger.error(`${Events.IoEventTypes.DEVICE_VALUES}: ${err.message}`);
                }
            });
        } else if (tagPermissionActive && tagPermission.hasRestrictedTags(event.id)) {
            // device with restricted tags: group the sockets with the same not readable tags
            // (same Set per user permission), one payload and one encoding per group
            const groups = new Map();                   // denied Set => [socketId]
            io.sockets.sockets.forEach((socket) => {
                try {
                    const denied = getSocketReadFilter(socket).denied;
                    let group = groups.get(denied);
                    if (!group) {
                        group = [];
                        groups.set(denied, group);
                    }
                    group.push(socket.id);
                } catch (err) {
                    logger.error(`${Events.IoEventTypes.DEVICE_VALUES}: ${err.message}`);
                }
            });
            const allTags = Object.values(event.values);
            groups.forEach((socketIds, denied) => {
                const tags = denied.size ? allTags.filter((tag) => !denied.has(tag.id)) : allTags;
                io.to(socketIds).emit(Events.IoEventTypes.DEVICE_VALUES, {
                    id: event.id,
                    values: tagsToSend(tags)
                });
            });
        } else {
            io.emit(Events.IoEventTypes.DEVICE_VALUES, {
                id: event.id,
                values: tagsToSend(event.values)
            });
        }
        tagsSubscription.forEach((key, value) => {
            if (event.values[value]) {
                events.emit('tag-value:changed', event.values[value]);
            }
        });
    } catch (err) {
        logger.error('Error updating device values: ' + err.message);
    }
}

/**
 * Return the tag read filter of the socket: computed at the subscription and recomputed only
 * if the permissions changed (version), never at the values change.
 * { version, denied: Set of all not readable tags (shared per user permission), allowed: Set of subscribed readable tags }
 * @param {*} socket
 */
function getSocketReadFilter(socket) {
    const version = tagPermission.getVersion();
    let filter = socket.tagsReadFilter;
    if (!filter || filter.version !== version) {
        const denied = tagPermission.getDeniedReadAll(getSocketPermission(socket));
        const subscriptions = Array.isArray(socket.tagsClientSubscriptions) ? socket.tagsClientSubscriptions : [];
        filter = {
            version: version,
            denied: denied,
            allowed: new Set(denied.size ? subscriptions.filter((id) => !denied.has(id)) : subscriptions)
        };
        socket.tagsReadFilter = filter;
    }
    return filter;
}

function tagsToSend(tags) {
    return Object.values(tags).map(tag => ({
        id: tag.id,
        value: tag.value,
        timestamp: tag.timestamp,
        quality: tag.quality
    }));
}

function subscriptionTagChange(tagid) {
    try {
        tagsSubscription.set(tagid, true);
    } catch (err) {
    }
}

/**
 * Transmit the device status to all frontend
 * @param {*} event
 */
function updateDeviceStatus(event) {
    try {
        io.emit(Events.IoEventTypes.DEVICE_STATUS, event);
    } catch (err) {
    }
}

/**
 * Transmit the alarms status to all frontend
 */
function getSocketPermission(socket) {
    if (!settings || !settings.secureEnabled) {
        return -1;
    }
    if (settings.userRole && socket?.userId !== 'admin') {
        return users.getUserCache(socket?.userId);
    }
    return socket?.userGroups;
}

function updateAlarmsStatus(socket) {
    try {
        if (socket) {
            alarmsMgr.getAlarmsStatus(getSocketPermission(socket)).then(function (result) {
                socket.emit(Events.IoEventTypes.ALARMS_STATUS, result);
            }).catch(function (err) {
                if (err) {
                    logger.error('runtime.failed-to-update-alarms: ' + err);
                }
            });
        } else {
            Array.from(io.sockets.sockets.values()).forEach((clientSocket) => {
                alarmsMgr.getAlarmsStatus(getSocketPermission(clientSocket)).then(function (result) {
                    clientSocket.emit(Events.IoEventTypes.ALARMS_STATUS, result);
                }).catch(function (err) {
                    if (err) {
                        logger.error('runtime.failed-to-update-alarms: ' + err);
                    }
                });
            });
        }
    } catch (err) {
        logger.error('runtime.failed-to-update-alarms: ' + err);
    }
}

/**
 * Trasmit the scripts console output to the admin sockets only: it is read by the
 * script editor and may contain anything a server script logs (GHSA-7w69-58ph-rj7m)
 * @param {*} output
 */
function scriptConsoleOutput(output) {
    try {
        if (!settings || !settings.secureEnabled) {
            io.emit(Events.IoEventTypes.SCRIPT_CONSOLE, output);
            return;
        }
        io.sockets.sockets.forEach((socket) => {
            if (isSocketAdminAuthorized(socket)) {
                socket.emit(Events.IoEventTypes.SCRIPT_CONSOLE, output);
            }
        });
    } catch (err) {
    }
}

/**
 * Trasmit the scripts command to frontend (clients)
 * @param {*} command
 * @param {*} parameters
 */
 function scriptSendCommand(command) {
    try {
        io.emit(Events.IoEventTypes.SCRIPT_COMMAND, command);
    } catch (err) {
    }
}

/**
 *
 * @param {*} userPermission
 * @param {*} contextPermission script permission could be permission or permissionRoles
 * @param {*} type only for Role enabled and first 8 bitmask
 * @returns true/false
 */
function checkPermissionEnabled(userPermission, contextPermission, type) {
    var admin = (userPermission === -1 || userPermission === 255) ? true : false;
    if (userPermission.info && userPermission.info.roles) {
        if (contextPermission[type]) {
            return userPermission.info.roles.some(role => contextPermission[type].includes(role));
        }
    } else if (admin || (st && (!contextPermission || contextPermission & userPermission))) {
        return true;
    }
}

/**
 * for Role show/enabled or 16 bitmask (0-7 enabled / 8-15 show)
 * @param {*} userPermission
 * @param {*} contextPermission permission could be permission or permissionRoles
 * @param {*} forceUndefined return true if params are undefined/null/0
 * @param {*} onlyWithPermission return true if context.permissionRoles or context.permission are undefined/null/0
 * @returns { show: true/false, enabled: true/false }
 */
function checkPermission(userPermission, context, forceUndefined = false, onlyWithPermission = false) {
    if (!userPermission && !context) {
        // No user and No context
        return { show: forceUndefined || !settings.secureEnabled, enabled: forceUndefined || !settings.secureEnabled };
    }
    if (userPermission === -1 || userPermission === 255 || utils.isNullOrUndefined(context)) {
        // admin
        return { show: true, enabled: true };
    }
    const contextPermission = settings.userRole ? context.permissionRoles : context.permission;
    if (onlyWithPermission && contextPermission === undefined) {
        // No context permission, should be used only to check items
        return { show: true, enabled: true };
    }
    if (settings.userRole) {
        if (userPermission && !contextPermission) {
            return { show: true, enabled: false };
        }
    } else {
        if (userPermission && !context && !contextPermission) {
            return { show: true, enabled: false };
        }
    }
    var result = { show: false, enabled : false };
    if (settings.userRole) {
        if (userPermission && userPermission.info && userPermission.info.roles) {
            let voidRole = { show: true, enabled: true };
            if (contextPermission.show && contextPermission.show.length) {
                result.show = userPermission.info.roles.some(role => contextPermission.show.includes(role));
                voidRole.show = false;
            }
            if (contextPermission.enabled && contextPermission.enabled.length) {
                result.enabled = userPermission.info.roles.some(role => contextPermission.enabled.includes(role));
                voidRole.enabled = false;
            }
            if (voidRole.show && voidRole.enabled) {
                return voidRole;
            }
        } else {
            result.show = contextPermission && contextPermission.show && contextPermission.show.length ? false : true;
            result.enabled = contextPermission && contextPermission.enabled && contextPermission.enabled.length ? false : true;
        }
    } else {
        if (userPermission) {
            var mask = (contextPermission >> 8);
            result.show = (mask) ? mask & userPermission : 1;
            mask = (contextPermission & 255);
            result.enabled = (mask) ? mask & userPermission : 1;
        } else {
            result.show = contextPermission ? false : true;
            result.enabled = contextPermission ? false : true;
        }
    }
    return result;
}

var runtime = module.exports = {
    init: init,
    project: project,
    users: users,
    plugins: plugins,
    start: start,
    stop: stop,
    update: update,
    restart: restart,

    get io() { return io },
    get logger() { return logger },
    get settings() { return settings },
    get devices() { return devices },
    get daqStorage() { return daqstorage },
    get schedulerStorage() { return schedulerStorage },
    get schedulerService() { return schedulerService },
    get recipeStorage() { return recipeStorage },
    get recipeService() { return recipeService },
    get alarmsMgr() { return alarmsMgr },
    get notificatorMgr() { return notificatorMgr },
    get scriptsMgr() { return scriptsMgr },
    get jobsMgr() { return jobsMgr },
    events: events,
    scriptSendCommand: scriptSendCommand,
    checkPermissionEnabled: checkPermissionEnabled,
    checkPermission: checkPermission,
    get socketPool() { return socketPool },
    get socketMutex() {return socketMutex },
    get apiKeys() { return apiKeys },
    localization: localization
}
