/**
 * 'api/auth': Authentication API to Sign In/Out users
 */

var express = require('express');
const jwt = require('jsonwebtoken');
const authJwt = require('../jwt-helper');
const localProvider = require('../../runtime/auth/providers/local.provider');

// In order to work under a reverse proxy, I import the BASE PATH
const BASE_PATH = (process.env.BASE_PATH || '').replace(/\/+$/, '');

var runtime;
var secretCode;
var tokenExpiresIn;
var enableRefreshCookieAuth = false;
var refreshTokenExpiresIn = '7d';
const refreshCookieName = 'fuxa_refresh';
const nodeRedAuthCookieName = 'nodered_auth';

function parseExpiresToMs(expiresIn) {
    if (expiresIn === undefined || expiresIn === null) {
        return null;
    }
    if (typeof expiresIn === 'number') {
        return expiresIn * 1000;
    }
    if (typeof expiresIn !== 'string') {
        return null;
    }
    const match = expiresIn.trim().match(/^(\d+)\s*([smhd])?$/i);
    if (!match) {
        return null;
    }
    const value = Number(match[1]);
    const unit = (match[2] || 's').toLowerCase();
    const multipliers = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
    return value * (multipliers[unit] || 1000);
}

function getCookieValue(req, name) {
    const cookieHeader = req.headers.cookie;
    if (!cookieHeader) return null;
    const cookies = cookieHeader.split(';');
    for (const cookie of cookies) {
        const [key, ...rest] = cookie.trim().split('=');
        if (key === name) {
            return decodeURIComponent(rest.join('='));
        }
    }
    return null;
}

function buildAccessToken(user) {
    const payload = { id: user.username, groups: user.groups, roles: extractRoles(user.info) };
    const source = getIdentitySource(user.info);
    if (source) {
        payload.src = source;
    }
    return jwt.sign(payload, secretCode, { expiresIn: tokenExpiresIn });
}

function buildRefreshToken(user) {
    // Local users: the refresh token carries only the identity, groups/roles are re-read from storage.
    // External users (ex. AD) are not in the local storage: keep the claims resolved at sign-in,
    // re-resolved from the provider only if enabled (auth.ad.refreshIdentity).
    const payload = { id: user.username, type: 'refresh' };
    const source = getIdentitySource(user.info);
    if (source) {
        payload.src = source;
        payload.groups = user.groups;
        payload.roles = extractRoles(user.info);
    }
    return jwt.sign(payload, secretCode, { expiresIn: refreshTokenExpiresIn });
}

function parseInfo(info) {
    if (!info) {
        return null;
    }
    if (typeof info === 'string') {
        try {
            return JSON.parse(info);
        } catch (err) {
            return null;
        }
    }
    return typeof info === 'object' ? info : null;
}

function extractRoles(info) {
    const parsed = parseInfo(info);
    return parsed && Array.isArray(parsed.roles) ? parsed.roles : [];
}

/**
 * Return the external identity source (ex. 'ad'), null for local users
 */
function getIdentitySource(info) {
    const parsed = parseInfo(info);
    return parsed && typeof parsed.source === 'string' && parsed.source !== 'local' ? parsed.source : null;
}

function setRefreshCookie(res, token) {
    const maxAge = parseExpiresToMs(refreshTokenExpiresIn);
    const options = {
        httpOnly: true,
        sameSite: 'lax',
        secure: !!runtime?.settings?.https,
        path: BASE_PATH + '/api/refresh'
    };
    if (maxAge) {
        options.maxAge = maxAge;
    }
    res.cookie(refreshCookieName, token, options);
}

function clearRefreshCookie(res) {
    res.clearCookie(refreshCookieName, {
        path: BASE_PATH + '/api/refresh'
    });
}

function clearNodeRedAuthCookie(res) {
    res.clearCookie(nodeRedAuthCookieName, {
        path: BASE_PATH + '/nodered',
        sameSite: 'lax'
    });
    res.clearCookie(nodeRedAuthCookieName, {
        path: BASE_PATH || '/',
        sameSite: 'lax'
    });
}

function sendInvalidSignInResponse(res) {
    res.status(401).json({ status: 'error', message: 'Invalid email/password!!!', data: null });
}

function getLogoutUser(req) {
    const accessToken = req.headers['x-access-token'];
    if (accessToken) {
        try {
            const decoded = jwt.verify(accessToken, secretCode, { ignoreExpiration: true });
            if (typeof decoded.id === 'string' && decoded.id && decoded.id !== 'guest' && decoded.type !== 'refresh') {
                return { username: decoded.id };
            }
        } catch (err) {
            // Logout must still clear cookies when the access token is expired or invalid.
        }
    }

    const refreshToken = getCookieValue(req, refreshCookieName);
    if (refreshToken) {
        try {
            const decoded = jwt.verify(refreshToken, secretCode);
            if (decoded.type === 'refresh' && typeof decoded.id === 'string' && decoded.id && decoded.id !== 'guest') {
                return { username: decoded.id };
            }
        } catch (err) {
            // Do not trust an invalid refresh cookie for user attribution.
        }
    }

    return {};
}

/**
 * Authenticate with the configured provider (runtime.auth), local users if not available
 */
function authenticateUser(credentials) {
    if (runtime.auth && typeof runtime.auth.authenticate === 'function') {
        return runtime.auth.authenticate(credentials);
    }
    return localProvider.create({ runtime }).authenticate(credentials);
}

/**
 * Resolve the identity for the refresh token, null if not valid anymore (ex. user removed)
 */
async function getRefreshIdentity(decoded) {
    let identity = null;
    try {
        if (runtime.auth && typeof runtime.auth.refreshIdentity === 'function') {
            identity = await runtime.auth.refreshIdentity({ username: decoded.id, groups: decoded.groups, roles: decoded.roles });
        } else {
            identity = await localProvider.create({ runtime }).refreshIdentity({ username: decoded.id });
        }
    } catch (err) {
        runtime.logger.error(`api refresh: user lookup failed ${err}`);
    }
    if (!identity && decoded.src && runtime.settings?.auth?.ad?.refreshIdentity !== true) {
        // external identity not re-resolved from the provider: keep the claims signed at sign-in
        identity = {
            fullname: decoded.id,
            groups: decoded.groups,
            info: JSON.stringify({ roles: Array.isArray(decoded.roles) ? decoded.roles : [], source: decoded.src })
        };
    }
    return identity;
}

module.exports = {
    init: function (_runtime, _secretCode, _tokenExpires, _enableRefreshCookieAuth, _refreshTokenExpires) {
        runtime = _runtime;
        secretCode = _secretCode;
        tokenExpiresIn = _tokenExpires;
        enableRefreshCookieAuth = !!_enableRefreshCookieAuth;
        if (_refreshTokenExpires) {
            refreshTokenExpiresIn = _refreshTokenExpires;
        }
    },
    app: function () {
        var authApp = express();
        authApp.use(function (req, res, next) {
            if (!runtime.project) {
                res.status(404).end();
            } else {
                next();
            }
        });

        /**
         * POST SignIn
         * Sign In with User credentials
         */
        authApp.post('/api/signin', async function (req, res, next) {
            // Bind the attempt to a username: without it the storage lookup would
            // fall back to every user and authenticate against the first row.
            if (!req.body || typeof req.body.username !== 'string' || !req.body.username.trim()) {
                sendInvalidSignInResponse(res);
                runtime.logger.error('api post signin: missing username');
                return;
            }
            try {
                const userInfo = await authenticateUser(req.body);
                const token = buildAccessToken(userInfo);
                if (enableRefreshCookieAuth) {
                    const refreshToken = buildRefreshToken(userInfo);
                    setRefreshCookie(res, refreshToken);
                }
                res.json({
                    status: 'success',
                    message: 'user found!!!',
                    data: {
                        username: userInfo.username,
                        fullname: userInfo.fullname,
                        groups: userInfo.groups,
                        info: userInfo.info,
                        token: token
                    }
                });
                runtime.logger.info('api-signin: ' + userInfo.username + ' ' + userInfo.fullname + ' ' + userInfo.groups);
                runtime.events?.emit('access:login', { username: userInfo.username, fullname: userInfo.fullname });
            } catch (err) {
                // Same response for unknown users and bad passwords (no user enumeration)
                if (err.status === 401 || err.status === 404) {
                    sendInvalidSignInResponse(res);
                    runtime.logger.error('api post signin: Invalid email/password!!!');
                    return;
                }
                if (err.code) {
                    res.status(400).json({ error: err.code, message: err.message });
                } else {
                    res.status(400).json({ error: 'unexpected_error', message: err.toString() });
                }
                runtime.logger.error('api post signin: ' + err.message);
            }
        });

        /**
         * POST Refresh
         * Refresh access token using HttpOnly refresh cookie
         */
        authApp.post('/api/refresh', async function (req, res, next) {
            if (!runtime?.settings?.secureEnabled || !enableRefreshCookieAuth) {
                return res.status(204).end();
            }
            const refreshToken = getCookieValue(req, refreshCookieName);
            if (!refreshToken) {
                return res.status(401).json({ status: 'error', message: 'Refresh token missing' });
            }
            try {
                const decoded = jwt.verify(refreshToken, secretCode);
                if (decoded?.type !== 'refresh') {
                    clearRefreshCookie(res);
                    return res.status(401).json({ status: 'error', message: 'Invalid refresh token' });
                }

                const userData = await getRefreshIdentity(decoded);
                if (!userData) {
                    clearRefreshCookie(res);
                    return res.status(401).json({ status: 'error', message: 'Invalid refresh token' });
                }

                const user = {
                    username: decoded.id,
                    fullname: userData.fullname,
                    groups: userData.groups,
                    info: userData.info
                };

                const newAccessToken = buildAccessToken(user);
                const newRefreshToken = buildRefreshToken(user);
                setRefreshCookie(res, newRefreshToken);

                res.json({
                    status: 'success',
                    message: 'token refreshed',
                    data: {
                        username: user.username,
                        fullname: user.fullname,
                        groups: user.groups,
                        info: user.info,
                        token: newAccessToken
                    }
                });
            } catch (err) {
                clearRefreshCookie(res);
                res.status(401).json({ status: 'error', message: 'Invalid refresh token' });
            }
        });

        /**
         * POST SignOut
         * Clear refresh cookie
         */
        authApp.post('/api/signout', function (req, res, next) {
            if (enableRefreshCookieAuth) {
                clearRefreshCookie(res);
            }
            clearNodeRedAuthCookie(res);
            const logoutUser = getLogoutUser(req);
            if (logoutUser.username) {
                runtime.events.emit('access:logout', logoutUser);
            }
            res.status(204).end();
        });

        return authApp;
    }
}
