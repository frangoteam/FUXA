/**
 * 'iothttp': generic HTTP(S) driver for boards and devices (ESP32, etc.).
 *
 * Read: requests are grouped per endpoint, values are extracted with a JSON path
 * and an optional request body is sent (POST /json).
 * Write: POST/PUT/PATCH/DELETE with a json-key/json-template/raw/form payload.
 * Auth: none | bearer | basic | apiKey | login (dynamic token/cookie).
 *
 * Config (device.property):
 *   address/baseUrl, timeout, verifyTls, method, headers, query, readBody
 *   authMode: 'none'|'bearer'|'basic'|'apiKey'|'login'
 *   -- apiKey: authHeader, authQuery
 *   -- login:  loginUrl, loginMethod, loginBody, loginHeaders, tokenFrom,
 *              tokenPath, cookieName, tokenInject, tokenHeader, tokenQuery,
 *              tokenBodyKey, tokenRefreshMinutes
 * Credentials are not in the project: they are in the device security storage
 * (devicesSecurity), like the other drivers: { uid, pwd, token, apiKey }.
 * Placeholders accepted in readBody/headers/query/write.template:
 *   {token} {username} {password}
 */
'use strict';
const axios = require('axios');
const utils = require('../../utils');
const deviceUtils = require('../device-utils');

// ---- shared helpers --------------------------------------------------------
// The driver instance and the single "test read" request must behave the same:
// same auth, same placeholders. Keeping the rules in one place avoids the test
// request silently diverging from the runtime.
function parseJson(value) {
    if (!value) return {};
    if (typeof value === 'object') return value;
    try { return JSON.parse(value); } catch (_e) { return {}; }
}

function getByPath(obj, path) {
    if (!path) return obj;
    let p = String(path).trim();
    // Accepts simple JSONPath notation: $.a.b, a.b, a[0].b, a["x"].b
    p = p.replace(/^\$\.?/, '');
    p = p.replace(/\[(\d+)\]/g, '.$1')
         .replace(/\["([^"]+)"\]/g, '.$1')
         .replace(/\['([^']+)'\]/g, '.$1');
    return p.split('.').filter((part) => part !== '').reduce((acc, part) => (acc === null || acc === undefined) ? undefined : acc[part], obj);
}

function buildAuthConfig(property, security) {
    property = property || {};
    security = security || {};
    return {
        mode: property.authMode || 'none',
        // secrets, from the device security storage
        token: security.token,
        user: security.uid,
        pass: security.pwd,
        apiKey: security.apiKey,
        headerName: property.authHeader,
        queryName: property.authQuery,
        // login
        loginUrl: property.loginUrl,
        loginMethod: property.loginMethod || 'POST',
        loginBody: property.loginBody,
        loginHeaders: property.loginHeaders,
        tokenFrom: property.tokenFrom || 'json',
        tokenPath: property.tokenPath,
        cookieName: property.cookieName,
        tokenInject: property.tokenInject || 'headerBearer',
        tokenHeader: property.tokenHeader,
        tokenQuery: property.tokenQuery,
        tokenBodyKey: property.tokenBodyKey || 'authToken',
        refreshMinutes: Number(property.tokenRefreshMinutes || 0),
    };
}

/**
 * Replace {token}/{username}/{password}. 'token' is the token in use (issued by the
 * login, or typed in the device dialog) and falls back to the stored security.
 */
function fillPlaceholders(value, property, security, token) {
    const auth = buildAuthConfig(property, security);
    const map = {
        '{token}': token || auth.token || '',
        '{username}': auth.user || '',
        '{password}': auth.pass || '',
    };
    if (typeof value === 'string') {
        let out = value;
        for (const k in map) {
            out = out.split(k).join(map[k]);
        }
        return out;
    }
    if (Array.isArray(value)) return value.map((v) => fillPlaceholders(v, property, security, token));
    if (value && typeof value === 'object') {
        const out = {};
        for (const k in value) out[k] = fillPlaceholders(value[k], property, security, token);
        return out;
    }
    return value;
}

function addAuthHeaders(headers, auth, token, cookie) {
    if (auth.mode === 'bearer' && auth.token) {
        headers['Authorization'] = `Bearer ${auth.token}`;
    } else if (auth.mode === 'basic' && (auth.user || auth.pass)) {
        const encoded = Buffer.from(`${auth.user || ''}:${auth.pass || ''}`).toString('base64');
        headers['Authorization'] = `Basic ${encoded}`;
    } else if (auth.mode === 'apiKey' && auth.headerName && auth.apiKey) {
        headers[auth.headerName] = auth.apiKey;
    } else if (auth.mode === 'login' && token) {
        if (auth.tokenInject === 'headerBearer') {
            headers['Authorization'] = `Bearer ${token}`;
        } else if (auth.tokenInject === 'header') {
            headers[auth.tokenHeader || 'X-Token'] = token;
        }
    }
    if (auth.mode === 'login' && cookie) {
        headers['Cookie'] = cookie;
    }
    return headers;
}

function addAuthParams(params, auth, token) {
    if (auth.mode === 'apiKey' && auth.queryName && auth.apiKey) {
        params[auth.queryName] = auth.apiKey;
    } else if (auth.mode === 'login' && auth.tokenInject === 'query' && token) {
        params[auth.tokenQuery || 'token'] = token;
    }
    return params;
}

function addAuthBody(body, auth, token) {
    if (auth.mode === 'login' && auth.tokenInject === 'body' && token) {
        body[auth.tokenBodyKey || 'authToken'] = token;
    }
    return body;
}

function axiosConfigFor(property, extra) {
    property = property || {};
    const cfg = Object.assign({ timeout: Number(property.timeout) || 5000 }, extra);
    if (property.verifyTls === false || property.verifyTls === 'false') {
        cfg.httpsAgent = new (require('https').Agent)({ rejectUnauthorized: false });
    }
    return cfg;
}

function resolveUrlFor(property, path) {
    const p = String(path || '');
    if (/^https?:\/\//i.test(p)) return p;
    const base = String((property && (property.address || property.baseUrl)) || '').replace(/\/$/, '');
    return base + (p.startsWith('/') ? p : '/' + p);
}

/**
 * Login request of the 'login' auth mode: resolves { token, cookie }.
 * Used by the driver (connect/renew) and by the single test request.
 */
async function fetchToken(property, security, token) {
    const auth = buildAuthConfig(property, security);
    const url = resolveUrlFor(property, auth.loginUrl || '/auth');
    const headers = Object.assign({ 'Content-Type': 'application/json' }, fillPlaceholders(parseJson(auth.loginHeaders), property, security, token));
    const body = fillPlaceholders(auth.loginBody || '{"username":"{username}","password":"{password}"}', property, security, token);
    const res = await axios.request(axiosConfigFor(property, {
        method: String(auth.loginMethod || 'POST').toUpperCase(),
        url,
        headers,
        data: body,
    }));
    let newToken = null;
    let cookie = null;
    if (auth.tokenFrom === 'cookie') {
        const setCookie = res.headers && res.headers['set-cookie'];
        const list = Array.isArray(setCookie) ? setCookie : (setCookie ? [setCookie] : []);
        const name = auth.cookieName || 'authToken';
        const found = list.find((c) => String(c).startsWith(name + '='));
        if (found) {
            cookie = String(found).split(';')[0];
            newToken = cookie.split('=')[1];
        }
    } else if (auth.tokenFrom === 'header') {
        newToken = res.headers ? res.headers[(auth.tokenHeader || 'authorization')] : null;
    } else if (auth.tokenFrom === 'text') {
        newToken = typeof res.data === 'string' ? res.data.trim() : null;
    } else {
        newToken = auth.tokenPath ? getByPath(res.data, auth.tokenPath) : (res.data && (res.data.access_token || res.data.token || res.data.authToken || res.data.accessToken));
    }
    return { token: newToken, cookie };
}

function HTTPclient(_data, _logger, _events, _runtime) {
    var runtime = _runtime;
    var data = _data;
    var logger = _logger;
    var events = _events;
    var self = this;
    var working = false;
    var connected = false;
    var lastStatus = '';
    var varsValue = [];
    var lastTimestampRequest = 0;
    var lastTimestampValue = 0;
    var overloading = 0;
    var readGroups = [];
    var groupSnapshots = {};   // per-endpoint snapshot (Firebase patch)
    var streams = [];          // open SSE streams
    var streamTimers = [];     // reconnect timers
    var stopped = false;
    var streamGeneration = 0;  // incremented by stopStreams: a stream opened before is dropped
    var getProperty = null;    // function to ask the stored property (security)
    var security = {};         // { uid, pwd, token, apiKey }

    // Token/cookie obtained in 'login' mode
    var currentToken = null;
    var currentCookie = null;
    var tokenFetchedAt = 0;

    // ---- helpers ----------------------------------------------------------
    function baseUrl() {
        return (data.property && (data.property.address || data.property.baseUrl)) || '';
    }

    function authConfig(property) {
        return buildAuthConfig(property, security);
    }

    /**
     * Ask the stored security property: { uid, pwd, token, apiKey }
     */
    async function _loadSecurity() {
        security = {};
        if (!getProperty) {
            return;
        }
        try {
            const result = await getProperty({ query: 'security', name: data.id });
            if (result && result.value && result.value !== 'null') {
                security = JSON.parse(result.value) || {};
            }
        } catch (err) {
            logger.error(`'${data.name}' [iothttp] security load error: ${err}`);
        }
    }

    function applyPlaceholders(value) {
        return fillPlaceholders(value, data.property || {}, security, currentToken);
    }

    function authHeaders(property) {
        const auth = authConfig(property);
        return addAuthHeaders({}, auth, currentToken, currentCookie);
    }

    function buildHeaders(tag) {
        const property = data.property || {};
        const opt = parseJson(tag && tag.options);
        const write = opt.write || {};
        return Object.assign({},
            applyPlaceholders(parseJson(property.headers)),
            authHeaders(property),
            applyPlaceholders(parseJson(write.headers)));
    }

    function buildParams(tag) {
        const property = data.property || {};
        const opt = parseJson(tag && tag.options);
        const write = opt.write || {};
        const auth = authConfig(property);
        const params = Object.assign({}, applyPlaceholders(parseJson(property.query)), applyPlaceholders(parseJson(write.query)));
        if (auth.mode === 'apiKey' && auth.queryName && auth.apiKey) {
            params[auth.queryName] = auth.apiKey;
        } else if (auth.mode === 'login' && auth.tokenInject === 'query' && currentToken) {
            params[auth.tokenQuery || 'token'] = currentToken;
        }
        return params;
    }

    function buildReadBody(tag) {
        const property = data.property || {};
        const opt = parseJson(tag && tag.options);
        const auth = authConfig(property);
        const body = Object.assign({}, applyPlaceholders(parseJson(property.readBody)), applyPlaceholders(parseJson(opt.readBody)));
        if (auth.mode === 'login' && auth.tokenInject === 'body' && currentToken) {
            body[auth.tokenBodyKey || 'authToken'] = currentToken;
        }
        return body;
    }

    function resolveUrl(path) {
        return resolveUrlFor(data.property || {}, path);
    }

    function extractValue(body, tag) {
        if (tag.memaddress) return getByPath(body, tag.memaddress);
        if (body && typeof body === 'object' && !Array.isArray(body) && 'value' in body) return body.value;
        return body;
    }

    function axiosConfig(extra) {
        return axiosConfigFor(data.property || {}, extra);
    }

    // ---- login / dynamic token ----------------------------------------------
    function tokenExpired(auth) {
        if (!currentToken && !currentCookie) return true;
        if (auth.refreshMinutes > 0 && (Date.now() - tokenFetchedAt) > auth.refreshMinutes * 60000) return true;
        return false;
    }

    async function ensureToken(force) {
        const auth = authConfig(data.property || {});
        if (auth.mode !== 'login') return;
        if (!force && !tokenExpired(auth)) return;
        try {
            const result = await fetchToken(data.property || {}, security, currentToken);
            currentToken = result.token;
            currentCookie = result.cookie;
            tokenFetchedAt = Date.now();
            logger.info(`'${data.name}' [iothttp] login ok (${auth.tokenFrom}${auth.tokenPath ? ':' + auth.tokenPath : ''})`, true);
        } catch (err) {
            logger.error(`'${data.name}' [iothttp] login error: ${err.message}`);
            throw err;
        }
    }

    // Request with auth; on 401 (login mode) renew the token and retry once.
    async function requestWithAuth(makeConfig) {
        const auth = authConfig(data.property || {});
        await ensureToken(false);
        try {
            return await axios.request(axiosConfig(makeConfig()));
        } catch (err) {
            const status = err && err.response ? err.response.status : null;
            if (status === 401 && auth.mode === 'login') {
                await ensureToken(true);
                return axios.request(axiosConfig(makeConfig()));
            }
            throw err;
        }
    }

    // ---- SSE streaming (Firebase text/event-stream and similar) -------------
    function isStreamMode() {
        const p = data.property || {};
        return p.stream === true || p.stream === 'true' || p.readMode === 'sse';
    }

    function setAtPath(obj, path, value) {
        const parts = String(path || '/').split('/').filter(Boolean);
        if (parts.length === 0) return value;
        // the path comes from the endpoint: never write on the shared object prototype
        if (parts.includes('__proto__')) return obj;
        if (!obj || typeof obj !== 'object') obj = {};
        let cur = obj;
        for (let i = 0; i < parts.length - 1; i++) {
            if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
            cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = value;
        return obj;
    }

    function onSseBlock(group, block) {
        const lines = block.split('\n');
        const dataLines = [];
        for (const line of lines) {
            if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (!dataLines.length) return; // comment/keep-alive
        const raw = dataLines.join('\n');
        let payload;
        try { payload = JSON.parse(raw); } catch (_e) { return; }
        // Firebase: { path, data } (partial patch/put) -> keep the snapshot
        if (payload && typeof payload === 'object' && 'path' in payload && 'data' in payload) {
            groupSnapshots[group.key] = setAtPath(groupSnapshots[group.key] || {}, payload.path, payload.data);
            payload = groupSnapshots[group.key];
        } else {
            groupSnapshots[group.key] = payload;
        }
        _applyGroupValues(group, payload).then(() => {
            lastTimestampValue = new Date().getTime();
            _emitValues(varsValue);
            if (lastStatus !== 'connect-ok') _emitStatus('connect-ok');
            connected = true;
        }).catch((e) => logger.warn(`'${data.name}' [iothttp] stream apply: ${e.message}`));
    }

    async function startGroupStream(group) {
        // one stream per group: already open or opening
        if (stopped || group.streaming) return;
        group.streaming = true;
        const generation = streamGeneration;
        try {
            try { await ensureToken(false); } catch (_e) { /* login falhou, tenta mesmo assim */ }
            const reqMethod = String(group.method || 'GET').toUpperCase();
            const readBody = buildReadBody(group.tags[0]);
            const cfg = axiosConfig({
                method: reqMethod,
                url: resolveUrl(group.path),
                headers: Object.assign({ Accept: 'text/event-stream' }, buildHeaders(group.tags[0])),
                params: buildParams(group.tags[0]),
                responseType: 'stream',
            });
            if (!['GET', 'HEAD'].includes(reqMethod) && Object.keys(readBody).length > 0) cfg.data = readBody;
            const res = await axios.request(cfg);
            const stream = res.data;
            if (generation !== streamGeneration) {
                // stopped (disconnect or reload) while opening
                if (typeof stream.destroy === 'function') stream.destroy();
                return;
            }
            const entry = { group, stream };
            streams.push(entry);
            // An open SSE connection is a live connection: clear a previous error without
            // waiting for the next data event (a generic SSE endpoint may not replay).
            connected = true;
            if (lastStatus !== 'connect-ok') _emitStatus('connect-ok');
            let closed = false;
            // 'error' and 'end' may both arrive: close and reconnect only once
            const onClosed = () => {
                if (closed) return;
                closed = true;
                streams = streams.filter((s) => s !== entry);
                if (generation === streamGeneration) scheduleReconnect(group);
            };
            let buffer = '';
            let skipLF = false;
            stream.on('data', (chunk) => {
                // SSE allows CRLF and CR line endings: normalized to LF. A chunk ending
                // with \r may be split from its \n, which is dropped from the next chunk.
                let text = chunk.toString('utf8');
                if (skipLF && text.startsWith('\n')) text = text.slice(1);
                skipLF = text.endsWith('\r');
                buffer += text.replace(/\r\n?/g, '\n');
                let idx;
                while ((idx = buffer.indexOf('\n\n')) >= 0) {
                    const block = buffer.slice(0, idx);
                    buffer = buffer.slice(idx + 2);
                    onSseBlock(group, block);
                }
            });
            stream.on('error', (err) => {
                if (generation !== streamGeneration) return;   // destroyed by stopStreams
                logger.error(`'${data.name}' [iothttp] stream ${group.path} error: ${err.message}`);
                if (lastStatus !== 'connect-error') _emitStatus('connect-error');
                onClosed();
            });
            stream.on('end', onClosed);
            stream.on('close', onClosed);
            logger.info(`'${data.name}' [iothttp] SSE stream open on ${group.path}`, true);
        } catch (err) {
            if (generation !== streamGeneration) return;
            logger.error(`'${data.name}' [iothttp] stream ${group.path} failed: ${err.message}`);
            // login mode: a 401 means the token is no longer valid, log in again at the reconnect
            if (err && err.response && err.response.status === 401 && authConfig(data.property || {}).mode === 'login') {
                currentToken = null;
                currentCookie = null;
            }
            if (lastStatus !== 'connect-error') _emitStatus('connect-error');
            scheduleReconnect(group);
        }
    }

    // The group stays 'streaming' until the timer: the polling does not reopen it before.
    function scheduleReconnect(group) {
        if (stopped) return;
        const t = setTimeout(() => {
            streamTimers = streamTimers.filter((timer) => timer !== t);
            group.streaming = false;
            startGroupStream(group);
        }, 3000);
        streamTimers.push(t);
    }

    function startStreams() {
        for (const group of readGroups) startGroupStream(group);
    }

    // Streams of an older generation (opening, open or waiting a reconnect) are dropped
    // and never change the groups again.
    function stopStreams() {
        stopped = true;
        streamGeneration++;
        for (const group of readGroups) group.streaming = false;
        for (const t of streamTimers) clearTimeout(t);
        streamTimers = [];
        for (const s of streams) {
            try { if (s.stream && typeof s.stream.destroy === 'function') s.stream.destroy(); } catch (_e) { /* ignore */ }
        }
        streams = [];
    }

    // ---- lifecycle --------------------------------------------------------
    this.connect = function () {
        return new Promise(async function (resolve, reject) {
            stopped = false;
            // credentials may have changed: reload them and log in again
            await _loadSecurity();
            currentToken = null;
            currentCookie = null;
            tokenFetchedAt = 0;
            if (baseUrl() || (data.property && data.property.getTags)) {
                connected = true;
                // Reference for the read timeout: without a successful read for three
                // polling periods the device goes in error (also when the endpoint has
                // never answered) and the device manager reconnects it.
                lastTimestampRequest = new Date().getTime();
                // After an error, a reconnect keeps the error until a read succeeds
                // (no ok/error flicker at every reconnect attempt).
                if (lastStatus !== 'connect-error') {
                    _emitStatus('connect-ok');
                }
                resolve();
            } else {
                connected = false;
                _emitStatus('connect-failed');
                logger.error(`'${data.name}' [iothttp] base URL is not configured!`);
                reject();
            }
        });
    }

    this.disconnect = function () {
        return new Promise(function (resolve) {
            stopStreams();
            connected = false;
            _emitStatus('connect-off');
            _clearVarsValue();
            resolve();
        });
    }

    this.isConnected = function () { return connected; }
    this.bindGetProperty = function (fnc) { getProperty = fnc; }
    this.bindAddDaq = function (fnc) { this.addDaq = fnc; }
    this.addDaq = null;
    this.lastReadTimestamp = () => lastTimestampValue;

    this.load = function (_data) {
        varsValue = [];
        data = JSON.parse(JSON.stringify(_data));
        try {
            const groups = {};
            for (const id in data.tags) {
                const tag = data.tags[id];
                const opt = parseJson(tag.options);
                const method = (opt.readMethod || (data.property && data.property.method) || 'GET').toUpperCase();
                const path = tag.address || id;
                const key = `${method} ${path}`;
                if (!groups[key]) groups[key] = { key, method, path, tags: [] };
                groups[key].tags.push(tag);
            }
            readGroups = Object.values(groups);
            groupSnapshots = {};
            logger.info(`'${data.name}' [iothttp] data loaded (${Object.keys(data.tags).length} tags, ${readGroups.length} endpoints)`, true);
            // Close the streams of the previous configuration (also when the stream mode
            // was switched off): the polling opens the new ones once connected, with the
            // credentials loaded by connect().
            stopStreams();
            stopped = false;
        } catch (err) {
            logger.error(`'${data.name}' [iothttp] load error! ${err}`);
        }
    }

    this.getValue = function (id) {
        if (varsValue[id]) return { id: id, value: varsValue[id].value, ts: lastTimestampValue };
        return null;
    }
    this.getValues = function () { return varsValue; }
    this.getStatus = function () { return lastStatus; }
    this.getTagProperty = function (id) {
        if (data.tags[id]) return { id: id, name: data.tags[id].name, type: data.tags[id].type, format: data.tags[id].format };
        return null;
    }
    this.getTagDaqSettings = (tagId) => (data.tags[tagId] ? data.tags[tagId].daq : null);
    this.setTagDaqSettings = (tagId, settings) => {
        if (data.tags[tagId]) utils.mergeObjectsValues(data.tags[tagId].daq, settings);
    };

    // ---- write (commands) ---------------------------------------------------
    this.setValue = async function (tagId, value) {
        const tag = data.tags && data.tags[tagId];
        if (!tag) return false;
        const opt = parseJson(tag.options);
        const write = opt.write || {};
        // 'none' (the default in the tag dialog) makes the tag read-only: the write
        // is rejected and no HTTP request is sent.
        const method = String(write.method || opt.writeMethod || 'none').toUpperCase();
        if (method === 'NONE') {
            logger.debug(`'${data.name}' [iothttp] tag '${tag.name || tagId}' is read-only (write method: none)`);
            return false;
        }
        if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
            logger.error(`'${data.name}' [iothttp] invalid write method: ${method}`);
            return false;
        }
        const path = write.path || opt.writePath || tag.address;
        const mode = write.mode || opt.bodyMode || 'json-key';
        const headers = buildHeaders(tag);
        const contentType = write.contentType || headers['Content-Type'] || headers['content-type'] || 'application/json';
        headers['Content-Type'] = contentType;
        const key = write.key || opt.writeKey || tag.name || tagId;
        const rawValue = await deviceUtils.tagRawCalculator(value, tag, runtime);

        let body;
        if (mode === 'raw') {
            body = rawValue;
        } else if (mode === 'form') {
            const form = new URLSearchParams();
            form.append(key, rawValue);
            body = form.toString();
        } else if (mode === 'json-template') {
            const tpl = write.template || '{"value": {value}}';
            body = applyPlaceholders(tpl).replace(/\{value\}/g, typeof rawValue === 'string' ? `"${rawValue}"` : JSON.stringify(rawValue));
        } else {
            body = {};
            body[key] = rawValue;
        }

        try {
            await requestWithAuth(() => ({
                method,
                url: resolveUrl(path),
                headers,
                params: buildParams(tag),
                data: body,
            }));
            lastTimestampRequest = new Date().getTime();
            logger.info(`'${data.name}' [iothttp] setValue(${key}) = ${JSON.stringify(value)}`, true, true);
            return true;
        } catch (err) {
            logger.error(`'${data.name}' [iothttp] setValue error: ${err.message}`);
            return false;
        }
    }

    // ---- polling ----------------------------------------------------------
    this.polling = async function () {
        // Streaming mode (SSE): no HTTP polling, just keep the streams alive.
        if (isStreamMode()) {
            // opens only the missing streams (one per group)
            if (!stopped) startStreams();
            // An open stream is a live connection also without events (values that
            // rarely change): keep the read timestamp alive, as the MQTT driver does,
            // so the device is not reported as stale.
            if (readGroups.length > 0 && streams.length === readGroups.length) {
                lastTimestampValue = new Date().getTime();
            }
            return;
        }
        if (!_checkWorking(true)) {
            _emitStatus('connect-busy');
            return;
        }
        try {
            let anySuccess = false;
            for (const group of readGroups) {
                try {
                    const reqMethod = String(group.method || 'GET').toUpperCase();
                    const res = await requestWithAuth(() => {
                        const readBody = buildReadBody(group.tags[0]);
                        const cfg = {
                            method: reqMethod,
                            url: resolveUrl(group.path),
                            headers: buildHeaders(group.tags[0]),
                            params: buildParams(group.tags[0]),
                        };
                        if (!['GET', 'HEAD'].includes(reqMethod) && Object.keys(readBody).length > 0) {
                            cfg.data = readBody;
                        }
                        return cfg;
                    });
                    lastTimestampRequest = new Date().getTime();
                    anySuccess = true;
                    await _applyGroupValues(group, res.data);
                } catch (err) {
                    logger.error(`'${data.name}' [iothttp] read ${group.path} error: ${err.message}`);
                }
            }
            if (anySuccess) {
                lastTimestampValue = new Date().getTime();
                _emitValues(varsValue);
                if (lastStatus !== 'connect-ok') _emitStatus('connect-ok');
                connected = true;
            } else if (readGroups.length === 0) {
                // no tags: nothing to read, nothing failed
                lastTimestampRequest = new Date().getTime();
            } else if ((lastTimestampRequest + (Number(data.polling) || 1000) * 3) < new Date().getTime()) {
                connected = false;
                if (lastStatus !== 'connect-error') _emitStatus('connect-error');
            }
            _checkWorking(false);
        } catch (reason) {
            logger.error(`'${data.name}' [iothttp] polling error! ${reason}`);
            _checkWorking(false);
        }
    }

    async function _applyGroupValues(group, body) {
        const timestamp = new Date().getTime();
        const changed = {};
        for (const tag of group.tags) {
            let value = extractValue(body, tag);
            if (utils.isNullOrUndefined(value)) continue;
            const prev = varsValue[tag.id] ? varsValue[tag.id].value : null;
            let composed = value;
            try {
                composed = await deviceUtils.tagValueCompose(value, prev, tag, runtime);
            } catch (_e) { composed = value; }
            varsValue[tag.id] = {
                id: tag.id,
                value: composed,
                rawValue: value,
                type: tag.type,
                daq: tag.daq,
                changed: prev !== composed,
                timestamp,
            };
            if (self.addDaq && deviceUtils.tagDaqToSave(varsValue[tag.id], timestamp)) {
                changed[tag.id] = Object.assign({}, varsValue[tag.id], { unsPath: tag.unsPath });
            }
        }
        if (self.addDaq && !utils.isEmptyObject(changed)) {
            self.addDaq(changed, data.name, data.id);
        }
    }

    var _clearVarsValue = function () {
        for (var id in varsValue) varsValue[id].value = null;
        _emitValues(varsValue);
    }
    var _emitStatus = function (status) {
        lastStatus = status;
        events.emit('device-status:changed', { id: data.id, status: status });
    }
    var _emitValues = function (values) {
        events.emit('device-value:changed', { id: data.id, values: values });
    }
    var _checkWorking = function (check) {
        if (check && working) {
            overloading++;
            logger.warn(`'${data.name}' [iothttp] working overload! ${overloading}`);
            if (overloading >= 3) connected = false;
            else return false;
        }
        working = check;
        overloading = 0;
        return true;
    }
}

module.exports = {
    init: function () { },
    create: function (data, logger, events, runtime) {
        return new HTTPclient(data, logger, events, runtime);
    },
    // Run a single read (used by the "Test read" button in the UI).
    // Credentials come from the device security storage: { uid, pwd, token, apiKey }.
    // The same helpers of the driver are used, so the test does the login and fills
    // the placeholders exactly as the runtime does.
    testRequest: async function ({ property = {}, tag = {}, security = {} } = {}) {
        property = property || {};
        tag = tag || {};
        security = security || {};
        try {
            const auth = buildAuthConfig(property, security);
            const method = String(tag.readMethod || property.method || 'GET').toUpperCase();
            let token = null;
            let cookie = null;
            if (auth.mode === 'login') {
                const login = await fetchToken(property, security, null);
                token = login.token;
                cookie = login.cookie;
                if (!token && !cookie) {
                    return { ok: false, status: null, error: 'login did not return a token', data: null };
                }
            }
            const headers = addAuthHeaders(fillPlaceholders(parseJson(property.headers), property, security, token), auth, token, cookie);
            const params = addAuthParams(fillPlaceholders(parseJson(property.query), property, security, token), auth, token);
            const cfg = axiosConfigFor(property, { method, url: resolveUrlFor(property, tag.address), headers, params });
            const body = addAuthBody(fillPlaceholders(parseJson(property.readBody), property, security, token), auth, token);
            if (!['GET', 'HEAD'].includes(method) && Object.keys(body).length > 0) cfg.data = body;
            const res = await axios.request(cfg);
            const value = tag.memaddress ? getByPath(res.data, tag.memaddress) : res.data;
            return { ok: true, status: res.status, value, data: res.data };
        } catch (err) {
            return { ok: false, status: err && err.response ? err.response.status : null, error: err && err.message, data: err && err.response ? err.response.data : null };
        }
    }
};
