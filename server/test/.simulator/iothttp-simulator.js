#!/usr/bin/env node
'use strict';

// Dependency-free HTTP(S) IoT endpoint for testing FUXA's IoTHTTP driver.
//
// The first path segment selects the authentication, the rest addresses a node of
// a shared data tree, so one device base URL per auth mode reuses the same tags:
//   http://127.0.0.1:1890/<auth>/<path>[.json]
//   auth: open | bearer | basic | apikey | login | firebase
//
// Reads (GET, or POST <auth>/read with {"path": "..."}) return the node; writes
// (POST/PATCH merge, PUT replace, DELETE remove) change the tree and the next read
// or SSE event shows the new value. Send "Accept: text/event-stream" to a read path
// to get a Firebase-like stream (put/patch events with {path, data}).
const http = require('node:http');

const args = process.argv.slice(2);
function option(name, fallback) {
    const index = args.indexOf(name);
    return index < 0 ? fallback : args[index + 1];
}

const host = option('--host', '127.0.0.1');
const port = Number(option('--port', process.env.PORT || '1890'));
const tokenTtl = Number(option('--token-ttl', '60')) * 1000;
const tick = Number(option('--tick', '1000'));
const verbose = args.includes('--verbose');

const USER = 'fuxa';
const PASS = 'fuxa';
const BEARER = 'fuxa-token';
const API_KEY = 'fuxa-key';
const AUTH_MODES = ['open', 'bearer', 'basic', 'apikey', 'login', 'firebase'];

const state = {
    esp32: {
        name: 'ESP32 boiler',
        temperature: 21.5,
        humidity: 45,
        relay: false,
        setpoint: 22,
        mode: 'auto',
        uptime: 0,
        wifi: { rssi: -60, ssid: 'plant' },
    },
    plc: {
        counter: 0,
        running: true,
        tanks: [{ id: 'T1', level: 40 }, { id: 'T2', level: 70 }],
    },
};

class BadRequest extends Error { }

const sessions = new Map();   // login token -> expiry timestamp
const streams = new Set();    // { res, path }
const requests = [];          // last requests, for /sim/log
let flaky = 0;

// ---- data tree -----------------------------------------------------------
function splitPath(path) {
    return String(path || '').replace(/\.json$/, '').split('/').filter(Boolean).map(decodeURIComponent);
}

function getNode(parts) {
    return parts.reduce((node, part) => (node === null || node === undefined) ? undefined : node[part], state);
}

function setNode(parts, value) {
    if (!parts.length) {
        throw new Error('cannot replace the root');
    }
    let node = state;
    for (const part of parts.slice(0, -1)) {
        if (node[part] === null || typeof node[part] !== 'object') {
            node[part] = {};
        }
        node = node[part];
    }
    const last = parts[parts.length - 1];
    if (value === undefined) {
        delete node[last];
    } else {
        node[last] = value;
    }
}

function mergeNode(parts, value) {
    const current = getNode(parts);
    if (isObject(current) && !isObject(value)) {
        throw new BadRequest(`/${parts.join('/')} is an object: POST/PATCH expect a JSON object, got ${JSON.stringify(value)}`);
    }
    if (isObject(current) && isObject(value)) {
        for (const key in value) {
            setNode([...parts, key], value[key]);
        }
    } else {
        setNode(parts, value);
    }
}

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function round(value, digits) {
    const factor = Math.pow(10, digits);
    return Math.round(value * factor) / factor;
}

setInterval(() => {
    if (!isObject(state.esp32) || !isObject(state.plc)) {
        return; // replaced by a PUT: stop simulating until restart
    }
    const t = Date.now() / 1000;
    state.esp32.uptime += tick / 1000;
    state.esp32.temperature = round(state.esp32.setpoint + Math.sin(t / 10) * 2 + (state.esp32.relay ? 1.5 : 0), 2);
    state.esp32.humidity = round(45 + Math.cos(t / 15) * 5, 1);
    state.esp32.wifi.rssi = -60 + Math.round(Math.sin(t / 7) * 5);
    if (state.plc.running) {
        state.plc.counter++;
        state.plc.tanks.forEach((tank, index) => { tank.level = round(50 + Math.sin(t / (20 + index * 5)) * 30, 1); });
    }
    notify(['esp32', 'temperature'], 'patch');
    notify(['esp32', 'humidity'], 'patch');
    notify(['plc', 'counter'], 'patch');
}, tick);

// ---- auth ----------------------------------------------------------------
function cookies(req) {
    const out = {};
    String(req.headers.cookie || '').split(';').forEach((item) => {
        const index = item.indexOf('=');
        if (index > 0) {
            out[item.slice(0, index).trim()] = item.slice(index + 1).trim();
        }
    });
    return out;
}

function loginToken(req, url, body) {
    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ')) {
        return auth.slice(7);
    }
    return req.headers['x-token'] || url.searchParams.get('token') || (isObject(body) && body.authToken) || cookies(req).authToken;
}

// Returns null when authorized, otherwise the reason.
function checkAuth(mode, req, url, body) {
    const auth = String(req.headers.authorization || '');
    if (mode === 'open') {
        return null;
    }
    if (mode === 'bearer') {
        return auth === `Bearer ${BEARER}` ? null : `expected "Authorization: Bearer ${BEARER}"`;
    }
    if (mode === 'basic') {
        const expected = 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64');
        return auth === expected ? null : `expected basic auth ${USER}/${PASS}`;
    }
    if (mode === 'apikey') {
        return (req.headers['x-api-key'] === API_KEY || url.searchParams.get('apikey') === API_KEY)
            ? null : `expected header X-API-Key or query apikey = ${API_KEY}`;
    }
    if (mode === 'firebase') {
        return url.searchParams.get('auth') === API_KEY ? null : `expected query auth=${API_KEY}`;
    }
    if (mode === 'login') {
        const token = loginToken(req, url, body);
        const expiry = token && sessions.get(token);
        if (!expiry) {
            return 'missing or unknown login token';
        }
        if (expiry < Date.now()) {
            sessions.delete(token);
            return 'login token expired';
        }
        return null;
    }
    return 'unknown auth mode';
}

// POST /login/auth  {"username":"fuxa","password":"fuxa"}
// Returns the token in the JSON body (access_token, token), in the X-Auth-Token header
// and in the authToken cookie; with ?format=text the body is the bare token.
function login(req, res, url, body) {
    const credentials = isObject(body) ? body : {};
    if (credentials.username !== USER || credentials.password !== PASS) {
        return send(res, 401, { error: `invalid credentials, use ${USER}/${PASS}` });
    }
    const token = 'tk-' + Math.random().toString(36).slice(2, 12);
    sessions.set(token, Date.now() + tokenTtl);
    const headers = {
        'X-Auth-Token': token,
        'Set-Cookie': `authToken=${token}; Path=/; HttpOnly`,
    };
    if (url.searchParams.get('format') === 'text') {
        return sendText(res, 200, token, headers);
    }
    return send(res, 200, { access_token: token, token, token_type: 'Bearer', expires_in: tokenTtl / 1000 }, headers);
}

// ---- request body --------------------------------------------------------
function parseBody(req, raw) {
    if (!raw) {
        return undefined;
    }
    const type = String(req.headers['content-type'] || '');
    if (type.includes('application/x-www-form-urlencoded') && raw.includes('=')) {
        const out = {};
        for (const [key, value] of new URLSearchParams(raw)) {
            out[key] = parseScalar(value);
        }
        return out;
    }
    try {
        return JSON.parse(raw);
    } catch (err) {
        if (type.includes('json')) {
            throw new BadRequest(`invalid JSON body: ${raw}`);
        }
        return parseScalar(raw);
    }
}


function parseScalar(text) {
    const value = String(text).trim();
    if (value === 'true' || value === 'false') {
        return value === 'true';
    }
    if (value !== '' && !isNaN(Number(value))) {
        return Number(value);
    }
    return value;
}

// ---- SSE -----------------------------------------------------------------
function openStream(req, res, parts) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const stream = { res, parts };
    streams.add(stream);
    sseEvent(res, 'put', '/', getNode(parts));
    const keepAlive = setInterval(() => res.write('event: keep-alive\ndata: null\n\n'), 15000);
    res.on('close', () => {
        clearInterval(keepAlive);
        streams.delete(stream);
        log(`SSE closed /${parts.join('/')} (${streams.size} open)`);
    });
    log(`SSE opened /${parts.join('/')} (${streams.size} open)`);
}

function sseEvent(res, event, path, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify({ path, data: data === undefined ? null : data })}\n\n`);
}

// Sends the changed node to every stream whose path contains it.
function notify(parts, event) {
    for (const stream of streams) {
        const base = stream.parts;
        if (base.every((part, index) => parts[index] === part)) {
            const relative = parts.slice(base.length);
            sseEvent(stream.res, event, '/' + relative.join('/'), getNode(parts));
        } else if (parts.every((part, index) => base[index] === part)) {
            sseEvent(stream.res, 'put', '/', getNode(base));
        }
    }
}

// ---- server --------------------------------------------------------------
function send(res, status, data, headers) {
    res.writeHead(status, Object.assign({ 'Content-Type': 'application/json' }, headers));
    res.end(JSON.stringify(data === undefined ? null : data));
}

function sendText(res, status, text, headers) {
    res.writeHead(status, Object.assign({ 'Content-Type': 'text/plain' }, headers));
    res.end(String(text));
}

function log(message) {
    console.log(`${new Date().toISOString()} ${message}`);
}

function record(req, raw, status) {
    requests.push({ time: new Date().toISOString(), method: req.method, url: req.url, headers: req.headers, body: raw, status });
    if (requests.length > 100) {
        requests.shift();
    }
}

function handle(req, res, raw) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const parts = splitPath(url.pathname);
    const body = parseBody(req, raw);
    const [mode, ...rest] = parts;

    // Simulator control and diagnostics (no auth).
    if (mode === 'sim') {
        if (rest[0] === 'log') {
            return send(res, 200, requests);
        }
        if (rest[0] === 'reset-tokens') {
            sessions.clear();
            return send(res, 200, { ok: true });
        }
        return send(res, 200, { state, sessions: sessions.size, streams: streams.size });
    }
    if (mode === 'fault') {
        if (rest[0] === 'slow') {
            const ms = Number(url.searchParams.get('ms')) || 10000;
            return setTimeout(() => send(res, 200, { value: 1 }), ms);
        }
        if (rest[0] === 'flaky') {
            flaky++;
            return flaky % 3 === 0 ? send(res, 503, { error: 'flaky' }) : send(res, 200, { value: flaky });
        }
        if (rest[0] === 'text') {
            return sendText(res, 200, state.esp32.temperature);
        }
        return send(res, Number(rest[0]) || 500, { error: 'simulated fault' });
    }
    if (!AUTH_MODES.includes(mode)) {
        return send(res, 404, { error: `unknown prefix, use one of: ${AUTH_MODES.join(', ')}, sim, fault` });
    }
    if (mode === 'login' && rest[0] === 'auth') {
        return login(req, res, url, body);
    }
    const denied = checkAuth(mode, req, url, body);
    if (denied) {
        return send(res, 401, { error: denied });
    }

    // POST <auth>/read {"path": "esp32/temperature"}: read with a request body.
    if (rest[0] === 'read' && req.method === 'POST') {
        const target = splitPath(isObject(body) ? body.path : '');
        return reply(res, url, getNode(target));
    }

    if (req.method === 'GET' && String(req.headers.accept || '').includes('text/event-stream')) {
        return openStream(req, res, rest);
    }
    if (req.method === 'GET') {
        const node = getNode(rest);
        return node === undefined ? send(res, 404, { error: `no data at /${rest.join('/')}` }) : reply(res, url, node);
    }
    try {
        if (req.method === 'PUT') {
            setNode(rest, body);
            notify(rest, 'put');
        } else if (req.method === 'POST' || req.method === 'PATCH') {
            mergeNode(rest, body);
            notify(rest, 'patch');
        } else if (req.method === 'DELETE') {
            setNode(rest, undefined);
            notify(rest, 'put');
        } else {
            return send(res, 405, { error: 'method not allowed' });
        }
    } catch (err) {
        log(`REJECTED ${req.method} /${rest.join('/')} <- ${raw}: ${err.message}`);
        return send(res, 400, { error: err.message });
    }
    log(`WRITE ${req.method} /${rest.join('/')} <- ${raw}`);
    return send(res, 200, { ok: true, path: '/' + rest.join('/'), value: getNode(rest) === undefined ? null : getNode(rest) });
}

// ?wrap=1 returns {"value": ...} to test the driver's default "value" extraction.
function reply(res, url, node) {
    return send(res, 200, url.searchParams.get('wrap') ? { value: node, ts: Date.now() } : node);
}

const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        res.on('finish', () => {
            record(req, raw, res.statusCode);
            if (verbose) {
                log(`${req.method} ${req.url} -> ${res.statusCode}`);
            }
        });
        try {
            handle(req, res, raw);
        } catch (err) {
            log(`ERROR ${req.method} ${req.url}: ${err.message}`);
            send(res, err instanceof BadRequest ? 400 : 500, { error: err.message });
        }
    });
});

server.listen(port, host, () => {
    const base = `http://${host}:${port}`;
    log(`IoTHTTP simulator listening on ${base}`);
    log(`  open      ${base}/open/esp32/temperature`);
    log(`  bearer    ${base}/bearer       Authorization: Bearer ${BEARER}`);
    log(`  basic     ${base}/basic        ${USER} / ${PASS}`);
    log(`  apikey    ${base}/apikey       X-API-Key or ?apikey= ${API_KEY}`);
    log(`  login     ${base}/login        POST /login/auth (token TTL ${tokenTtl / 1000}s)`);
    log(`  firebase  ${base}/firebase/esp32.json?auth=${API_KEY}`);
    log(`  state     ${base}/sim   requests ${base}/sim/log`);
});
