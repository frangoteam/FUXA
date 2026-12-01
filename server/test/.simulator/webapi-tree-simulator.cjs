const http = require('node:http');


const payload = {
    Objects: {
        // Prefix-related siblings reproduce the OPC UA tree-ordering report.
        cepn1: {
            value: 11,
            status: 'short-prefix child'
        },
        cepn116: {
            value: 116,
            status: 'long-prefix child'
        },
        lent10: {
            value: 10,
            status: 'short-prefix child'
        },
        lent104: {
            value: 104,
            status: 'long-prefix child'
        },
        // Extra depth and an array exercise nested WebAPI tree construction.
        nested: {
            level1: {
                level2: {
                    value: 'deeply nested value'
                }
            }
        },
        items: [
            { name: 'first', value: 1 },
            { name: 'second', value: 2 }
        ]
    }
};

const rotate = (array, shift) => array.map((_, index) => array[(index + shift) % array.length]);

/**
 * Array identity payload: arrays are reordered at every request (unless frozen).
 * Every value tells which object it belongs to (base + tick % 10), so a tag bound
 * to the wrong object shows the wrong base.
 */
function identityPayload(tick, freeze) {
    const digit = tick % 10;
    const shift = freeze ? 0 : tick;
    const group = (index) => ({
        group: 'G' + index,
        items: rotate([1, 2, 3].map(code => ({ code, reading: index * 1000 + code * 100 + digit })), shift)
    });
    let partial = [
        { code: 'P1', value: 500 + digit },
        { code: 'P2', value: 600 + digit },
        { code: 'P3', value: 700 + digit }
    ];
    if (!freeze && tick % 4 >= 2) {
        partial = partial.filter(item => item.code !== 'P2');
    }
    return {
        tick,
        // Direct paths (no arrays) must keep working as before.
        plain: { integer: tick, text: 'tick' + tick },
        // Reordered array of objects.
        sensors: rotate([
            { name: 'AI-Humi', value: 100 + digit },
            { name: 'AI-Flow', value: 200 + digit },
            { name: 'AI-Temp', value: 300 + digit }
        ], shift),
        // Same identifiers in different outer array elements.
        groups: [group(1), group(2)],
        // Number and string identifiers with the same text.
        mixed: rotate([{ id: 1, value: 10 + digit }, { id: '1', value: 20 + digit }], shift),
        // P2 disappears in two requests out of four.
        partial: rotate(partial, shift),
        // Never reordered: tags selected by array index (no ID/value field) stay bound by position.
        // The tag browser allows a direct selection only for nested fields of array elements.
        indexed: [
            { label: 'first', data: { value: 4000 + digit } },
            { label: 'second', data: { value: 5000 + digit } },
            { label: 'third', data: { value: 6000 + digit } }
        ],
        // Never reordered: array of primitive values, bound by position.
        numbers: [40 + digit, 50 + digit, 60 + digit]
    };
}

function createServer() {
    let identityTick = 0;
    return http.createServer((request, response) => {
        const url = new URL(request.url, 'http://localhost');
        let body;
        if (request.method === 'GET' && url.pathname === '/api/tags') {
            body = payload;
        } else if (request.method === 'GET' && url.pathname === '/api/identity') {
            body = identityPayload(identityTick++, url.searchParams.has('freeze'));
        } else {
            response.writeHead(404, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ error: 'Use GET /api/tags or GET /api/identity[?freeze=1]' }));
            return;
        }

        response.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*'
        });
        response.end(JSON.stringify(body));
    });
}

if (require.main === module) {
    const port = Number(process.env.PORT) || 1888;
    createServer().listen(port, '0.0.0.0', () => {
        console.log(`WebAPI tree simulator: http://localhost:${port}/api/tags`);
        console.log(`WebAPI array identity: http://localhost:${port}/api/identity (?freeze=1 keeps the order)`);
    });
}

module.exports = { createServer, payload, identityPayload };
