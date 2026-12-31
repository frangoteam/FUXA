'use strict';

/**
 * IoTDB DAQ store as optional plugin: client loading, separate read/write
 * sessions, recovery after a failed write and close with pending operations.
 */

const assert = require('node:assert/strict');
const Module = require('module');

const TSDataType = { BOOLEAN: 0, DOUBLE: 4, TEXT: 5, BLOB: 10 };
const modulePath = require.resolve('../../runtime/storage/iotdb');
const pluginsPath = require.resolve('../../runtime/plugins');

/**
 * Load the IoTDB storage module with '@iotdb/client' replaced:
 * client = fake client module, or null to simulate a missing package;
 * manager = fake plugins manager (require from the isolated runtime)
 */
function loadModule({ client, manager } = {}) {
    const originalLoad = Module._load;
    delete require.cache[modulePath];
    Module._load = function (request, parent) {
        if (request === '@iotdb/client') {
            if (!client) {
                const error = new Error(`Cannot find module '${request}'`);
                error.code = 'MODULE_NOT_FOUND';
                throw error;
            }
            return client;
        }
        if (parent && parent.filename === modulePath && request === '../../plugins') {
            return { manager: manager || null };
        }
        return originalLoad.apply(this, arguments);
    };
    return {
        module: require(modulePath),
        restore() {
            Module._load = originalLoad;
            delete require.cache[modulePath];
        }
    };
}

function createClient() {
    const sessions = [];
    const control = { failInsert: 0, holdInsert: null, statements: [] };
    class FakeSession {
        constructor(config) {
            this.config = config;
            this.opened = false;
            this.closed = false;
            sessions.push(this);
        }
        async open() { this.opened = true; }
        isOpen() { return this.opened && !this.closed; }
        async close() { this.closed = true; }
        async executeNonQueryStatement(sql) { control.statements.push(sql); }
        async insertTablets() {
            if (control.holdInsert) {
                await control.holdInsert;
            }
            if (control.failInsert > 0) {
                control.failInsert--;
                throw new Error('connection reset');
            }
        }
        async executeQueryStatement(sql) {
            control.statements.push(sql);
            return {
                getColumnNames: () => [],
                getColumnTypes: () => [],
                hasNext: async () => false,
                next: () => null,
                close: async () => {},
            };
        }
    }
    return { client: { Session: FakeSession, TSDataType }, sessions, control };
}

function createLogger() {
    const logs = { info: [], warn: [], error: [] };
    return {
        logs,
        info(message) { logs.info.push(message); },
        warn(message) { logs.warn.push(message); },
        error(message) { logs.error.push(message); },
    };
}

const SETTINGS = {
    daqstore: { host: 'iotdb.test', iotdbPort: 16667, iotdbDatabase: 'root.fuxa', credentials: { username: 'fuxa', password: 'secret' } }
};

function values(value, timestamp = 1000) {
    return { t1: { id: 't1', value, timestamp, daq: { enabled: true } } };
}

describe('IoTDB storage as plugin', () => {
    let loaded;

    afterEach(() => {
        if (loaded) {
            loaded.restore();
            loaded = null;
        }
    });

    it('is not available and cannot be created when the client package is missing', () => {
        loaded = loadModule({ client: null });
        assert.equal(loaded.module.isAvailable(), false);
        assert.throws(() => loaded.module.create(SETTINGS, createLogger()), /install the IoTDB plugin/);
    });

    it('loads the client installed as plugin through the plugins manager', () => {
        const { client } = createClient();
        const requested = [];
        loaded = loadModule({ client: null, manager: { require: (name) => { requested.push(name); return client; } } });
        assert.equal(loaded.module.isAvailable(), true);
        assert.deepEqual(requested, ['@iotdb/client']);
    });

    it('does not cache a missing client, so a later plugin install is found without restart', () => {
        const { client } = createClient();
        let installed = false;
        loaded = loadModule({ client: null, manager: { require: () => { if (!installed) throw new Error('missing'); return client; } } });
        assert.equal(loaded.module.isAvailable(), false);
        installed = true;
        assert.equal(loaded.module.isAvailable(), true);
    });

    it('warns when the default credentials are used', async () => {
        const { client } = createClient();
        loaded = loadModule({ client });
        const logger = createLogger();
        const storage = loaded.module.create({ daqstore: { host: 'iotdb.test' } }, logger);
        assert.ok(logger.logs.warn.some(message => /default credentials/.test(message)));
        await storage.close();

        const quiet = createLogger();
        const configured = loaded.module.create(SETTINGS, quiet);
        assert.ok(!quiet.logs.warn.some(message => /default credentials/.test(message)));
        await configured.close();
    });

    it('reconnects the write session after a failed write', async () => {
        const { client, sessions, control } = createClient();
        loaded = loadModule({ client });
        const logger = createLogger();
        const storage = loaded.module.create(SETTINGS, logger);
        await storage.init();
        const first = sessions[0];

        control.failInsert = 1;
        await storage.addDaqValues(values(1), 'dev', 'd1');
        assert.ok(logger.logs.error.some(message => /addDaqValues failed! connection reset/.test(message)));
        assert.equal(first.closed, true);

        await storage.addDaqValues(values(2, 2000), 'dev', 'd1');
        const writers = sessions.filter(session => session.isOpen());
        assert.equal(writers.length, 1);
        assert.notEqual(writers[0], first);
        // schema cache cleared with the failed session: the timeseries is created again
        assert.equal(control.statements.filter(sql => sql.startsWith('CREATE TIMESERIES')).length, 2);
        await storage.close();
    });

    it('does not delay a history read behind a pending write', async () => {
        const { client, control } = createClient();
        loaded = loadModule({ client });
        const storage = loaded.module.create(SETTINGS, createLogger());
        let release;
        control.holdInsert = new Promise(resolve => { release = resolve; });

        let writeDone = false;
        const write = storage.addDaqValues(values(1), 'dev', 'd1').then(() => { writeDone = true; });
        const read = await storage.getDaqValue('t1', 0, 5000);
        assert.deepEqual(read, []);
        assert.equal(writeDone, false);

        release();
        await write;
        assert.equal(writeDone, true);
        await storage.close();
    });

    it('closes both sessions after the pending operations and refuses new writes', async () => {
        const { client, sessions, control } = createClient();
        loaded = loadModule({ client });
        const storage = loaded.module.create(SETTINGS, createLogger());
        let release;
        control.holdInsert = new Promise(resolve => { release = resolve; });

        const write = storage.addDaqValues(values(1), 'dev', 'd1');
        await storage.getDaqValue('t1', 0, 5000);
        const closing = storage.close();
        await assert.rejects(storage.addDaqValues(values(2, 2000), 'dev', 'd1'), /closing/);
        assert.ok(sessions.some(session => session.isOpen()));

        release();
        await write;
        await closing;
        assert.equal(sessions.length, 2);
        assert.ok(sessions.every(session => session.closed));
    });

    it('registers the client in the plugins list as a database plugin without driver', () => {
        const source = require('fs').readFileSync(pluginsPath, 'utf8');
        assert.match(source, /registry\['@iotdb\/client'\] = new Plugin\('@iotdb\/client', '', 'IoTDB', '[^']+', PluginGroupType\.connectionDatabase, true\)/);
    });
});
