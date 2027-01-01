#!/usr/bin/env node
'use strict';

// Local S7 PLC (Snap7 server) for testing FUXA's SiemensS7 driver.
// It only serves memory areas: it does not run STEP7/TIA programs.
//
// DB1 is rewritten by the simulator at every tick; DB2, M, I and Q are never touched
// after startup, so values written by FUXA stay there.
// Uses the node-snap7 plugin installed by FUXA, or any copy Node can resolve.
function loadSnap7() {
    for (const name of ['../../_pkg/runtime/node_modules/node-snap7', 'node-snap7']) {
        try {
            return require(name);
        } catch (error) {
            if (error.code !== 'MODULE_NOT_FOUND') throw error;
        }
    }
    console.error('node-snap7 not found: install the node-snap7 plugin from FUXA first.');
    process.exit(1);
}
const snap7 = loadSnap7();

const args = process.argv.slice(2);
function option(name, fallback) {
    const index = args.indexOf(name);
    return index < 0 ? fallback : args[index + 1];
}

const host = option('--host', '127.0.0.1');
const port = Number(option('--port', '102'));
const tick = Number(option('--tick', '1000'));
const verbose = args.includes('--verbose');
const AREA_SIZE = 256;

if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(tick) || tick < 10) {
    console.error('Invalid options. Port must be 1-65535 and tick at least 10 ms.');
    process.exit(1);
}

const server = new snap7.S7Server();
const db1 = Buffer.alloc(AREA_SIZE);
const db2 = Buffer.alloc(AREA_SIZE);
let counter = 0;

function updateDb1() {
    db1.writeUInt8(counter % 2, 0);                                 // DB1.DBX0.0 BOOL  blink
    db1.writeUInt8(counter % 256, 1);                               // DB1.DBB1   BYTE  counter
    db1.writeInt16BE(counter % 1000 - 500, 2);                      // DB1.DBW2   INT   ramp -500..499
    db1.writeUInt16BE(counter % 65536, 4);                          // DB1.DBW4   WORD  counter
    db1.writeInt32BE(-counter, 6);                                  // DB1.DBD6   DINT  negative counter
    db1.writeFloatBE(50 + 20 * Math.sin(counter / 10), 10);         // DB1.DBD10  REAL  sine 30..70
    counter = (counter + 1) % 0x7fffffff;
}

// DB2: initial values, writable by FUXA
db2.writeUInt8(0, 0);           // DB2.DBX0.0 BOOL
db2.writeInt16BE(100, 2);       // DB2.DBW2   INT
db2.writeFloatBE(22.5, 4);      // DB2.DBD4   REAL
updateDb1();

server.RegisterArea(server.srvAreaDB, 1, db1);
server.RegisterArea(server.srvAreaDB, 2, db2);
server.RegisterArea(server.srvAreaMK, Buffer.alloc(AREA_SIZE));
server.RegisterArea(server.srvAreaPE, Buffer.alloc(AREA_SIZE));
server.RegisterArea(server.srvAreaPA, Buffer.alloc(AREA_SIZE));

if (verbose) {
    server.on('event', event => console.log(server.EventText(event)));
}

server.SetParam(server.LocalPort, port);
if (!server.StartTo(host)) {
    console.error(`Cannot listen on ${host}:${port}: ${server.ErrorText(server.LastError())}`);
    if (port < 1024) {
        console.error('Ports below 1024 may need: sudo sysctl net.ipv4.ip_unprivileged_port_start=102');
    }
    process.exit(1);
}
console.log(`S7 simulator listening on ${host}:${port} (rack 0, slot 1). Press Ctrl+C to stop.`);

const timer = setInterval(() => {
    updateDb1();
    server.SetArea(server.srvAreaDB, 1, db1);
}, tick);

function stop() {
    clearInterval(timer);
    server.Stop();
    process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
