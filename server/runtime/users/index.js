/*
* Users manager: read, write, add, remove, ... and save 
*/

'use strict';

const usrstorage = require('./usrstorage');

const version = '1.00';
var settings;                   // Application settings
var logger;                     // Application logger
var usersMap;                   // User map for permission
var changeListeners = [];       // Callbacks called with the username when a user is changed or removed

/**
 * Init Users resource
 * @param {*} _settings 
 * @param {*} log 
 */
function init(_settings, log) {
    settings = _settings;
    logger = log;
    usersMap = new Map();

    // Init Users database
    return new Promise(function (resolve, reject) {
        usrstorage.init(settings, logger).then(result => {
            logger.info('users.usrstorage-init successful!', true);
            if (result) {
                // resolve after the cache is loaded: the permission checks read it
                _loadUsers().then(resolve);
            } else {
                usrstorage.setDefault().then(result => {
                    logger.info('users.usrstorage-set-default successful!', true);
                    _loadUsers().then(resolve);
                }).catch(function (err) {
                    logger.error(`users.usrstorage.set-default failed! ${err}`);
                    resolve();
                });
            }
        }).catch(function (err) {
            logger.error(`users.usrstorage-init failed ${err}`);
            reject(err);
        });
    });
}

/**
 * Get the users list
 */
function getUsers(user) {
    return new Promise(function (resolve, reject) {
        usrstorage.getUsers(user).then(drows => {
            if (drows.length > 0) {
                resolve(drows);
            } else {
                resolve();
            }
        }).catch(function (err) {
            logger.error(`users.usrstorage-get-users-list failed! ${err}`);
            reject(err);
        });
    });
}

/**
 * Set the user
 */
function setUsers(query) {
    return new Promise(function (resolve, reject) {
        if (query.username) {
            const groups = settings.userRole && (query.groups === null || query.groups === undefined)
                ? 0
                : query.groups;
            usrstorage.setUser(query.username, query.fullname, query.password, groups, query.info).then(() => {
                resolve();
                const info = JSON.parse(query.info);
                usersMap.set(query.username, { info: info, groups: groups });
                _notifyUserChange(query.username);
            }).catch(function (err) {
                logger.error(`users.usrstorage-set-users failed! ${err}`);
                reject(err);
            });
        } else {
            reject();
        }
    });
}

/**
 * Remove the user
 */
function removeUsers(username) {
    return new Promise(function (resolve, reject) {
        if (username) {
            usrstorage.removeUser(username).then(() => {
                usersMap.delete(username);
                resolve();
                _notifyUserChange(username);
            }).catch(function (err) {
                logger.error(`users.usrstorage-remove-users failed! ${err}`);
                reject(err);
            });
        } else {
            reject();
        }
    });
}

/**
 * Get the roles list
 */
function getRoles() {
    return new Promise(function (resolve, reject) {
        usrstorage.getRoles().then(drows => {
            var roles = [];
            for (var id = 0; id < drows.length; id++) {
                roles.push(JSON.parse(drows[id].value));
            }
            resolve(roles);
        }).catch(function (err) {
            logger.error(`users.usrstorage-get-roles-list failed! ${err}`);
            reject(err);
        });
    });
}

/**
 * Set the role
 */
function setRoles(query) {
    return new Promise(function (resolve, reject) {
        if (query && query.length) {
            usrstorage.setRoles(query).then(() => {
                resolve();
            }).catch(function (err) {
                logger.error(`users.usrstorage-set-role failed! ${err}`);
                reject(err);
            });
        } else {
            reject();
        }
    });
}

/**
 * Remove the role
 */
function removeRoles(roles) {
    return new Promise(function (resolve, reject) {
        if (roles && roles.length) {
            usrstorage.removeRoles(roles).then(() => {
                const roleIds = new Set(roles.map(role => role.id));
                for (const [username, user] of usersMap) {
                    if (Array.isArray(user.info?.roles)) {
                        usersMap.set(username, {
                            info: Object.assign({}, user.info, {
                                roles: user.info.roles.filter(roleId => !roleIds.has(roleId))
                            }),
                            groups: user.groups
                        });
                    }
                }
                resolve();
            }).catch(function (err) {
                logger.error(`users.usrstorage-remove-role failed! ${err}`);
                reject(err);
            });
        } else {
            reject();
        }
    });
}

/**
 * Find the user
 */
function findOne(user) {
    return new Promise(function (resolve, reject) {
        usrstorage.getUsers(user).then(drows => {
            if (drows.length > 0) {
                resolve(drows);
            } else {
                resolve();
            }
        }).catch(function (err) {
            logger.error(`users.usrstorage-find-user failed! ${err}`);
            reject(err);
        });
    });
}

/**
 * Return user info with permission { roles, groups }
 * @param {*} username 
 * @returns 
 */
function getUserCache(username) {
    return usersMap.get(username);
}

/**
 * Register a callback called with the username when a user is changed or removed
 * (only at the change, never on the requests)
 * @param {*} callback
 */
function onUserChange(callback) {
    if (typeof callback === 'function') {
        changeListeners.push(callback);
    }
}

function _notifyUserChange(username) {
    changeListeners.forEach(callback => {
        try {
            callback(username);
        } catch (err) {
            logger.error(`users.user-change listener failed! ${err}`);
        }
    });
}

function _loadUsers() {
    return getUsers().then(users => {
        for (var id = 0; id < users.length; id++) {
            try {
                const info = JSON.parse(users[id].info);
                usersMap.set(users[id].username, { info: info, groups: users[id].groups });
            } catch (e) {
                logger.error(`users.usrstorage-loadUsers failed! ${e}`);
            }
        }
    }).catch(function (err) {
        logger.error(`users.usrstorage-loadUsers failed! ${err}`);
    });
}

module.exports = {
    init: init,
    getUsers: getUsers,
    setUsers: setUsers,
    removeUsers: removeUsers,
    getRoles: getRoles,
    setRoles: setRoles,
    removeRoles: removeRoles,
    findOne: findOne,
    getUserCache: getUserCache,
    onUserChange: onUserChange
};
