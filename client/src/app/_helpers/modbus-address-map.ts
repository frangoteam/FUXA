export type ModbusTable = 'coil' | 'discrete_input' | 'input_register' | 'holding_register';

export interface ModbusAddressEntry {
    symbol: string;
    table: ModbusTable;
    offset: number;
    type: string;
}

export const modbusMapMemory: Record<ModbusTable, string> = {
    coil: '000000',
    discrete_input: '100000',
    input_register: '300000',
    holding_register: '400000'
};

const widths: Record<string, number> = {
    Bool: 1, Int16: 1, UInt16: 1, Int32: 2, UInt32: 2, Float32: 2,
    Float64: 4, Int64: 4, Int16LE: 1, UInt16LE: 1, Int32LE: 2,
    UInt32LE: 2, Float32LE: 2, Float64LE: 4, Int64LE: 4,
    Float64MLE: 4, Float32MLE: 2, Int32MLE: 2, UInt32MLE: 2
};

// Parse CSV fields including quoted values, escaped quotes and CRLF.
function csvRows(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [], field = '', quoted = false, closed = false;
    const pushField = () => { row.push(field); field = ''; closed = false; };
    const pushRow = () => { pushField(); if (row.some(v => v.trim())) { rows.push(row); } row = []; };
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
            else if (c === '"') { quoted = false; closed = true; }
            else { field += c; }
        } else if (c === '"') {
            if (field || closed) { throw new Error('Invalid CSV quote'); }
            quoted = true;
        } else if (c === ',') { pushField(); }
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && text[i + 1] === '\n') { i++; }
            pushRow();
        } else {
            if (closed) { throw new Error('Invalid CSV after quote'); }
            field += c;
        }
    }
    if (quoted) { throw new Error('Unclosed CSV quote'); }
    if (field || row.length || closed) { pushRow(); }
    return rows;
}

export function parseModbusAddressMap(text: string, format: 'csv' | 'json'): ModbusAddressEntry[] {
    text = text.replace(/^\uFEFF/, '');
    let input: any;
    if (format === 'json') {
        try { input = JSON.parse(text); } catch { throw new Error('Invalid JSON'); }
    } else {
        const rows = csvRows(text);
        const header = rows.shift()?.map(v => v.trim());
        if (!header || header.join(',') !== 'symbol,table,offset,type') {
            throw new Error('Expected CSV header: symbol,table,offset,type');
        }
        input = rows.map(row => {
            if (row.length !== 4) { throw new Error('Expected four CSV fields'); }
            return { symbol: row[0], table: row[1], offset: row[2], type: row[3] };
        });
    }
    if (!Array.isArray(input) || !input.length || input.length > 4096) {
        throw new Error('Expected 1–4096 map entries');
    }
    const symbols = new Set<string>();
    return input.map((item, index) => {
        const fail = (reason: string): never => { throw new Error('Entry ' + (index + 1) + ': ' + reason); };
        if (!item || typeof item !== 'object' || Array.isArray(item)) { return fail('invalid entry'); }
        const symbol = typeof item.symbol === 'string' ? item.symbol.trim() : '';
        const table = typeof item.table === 'string' ? item.table.trim() : '';
        const type = typeof item.type === 'string' ? item.type.trim() : '';
        const offset = typeof item.offset === 'number' ? item.offset :
            typeof item.offset === 'string' && /^\d+$/.test(item.offset.trim()) ? Number(item.offset.trim()) : NaN;
        if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(symbol)) { return fail('invalid symbol'); }
        if (symbols.has(symbol.toLowerCase())) { return fail('duplicate symbol'); }
        symbols.add(symbol.toLowerCase());
        if (!Object.prototype.hasOwnProperty.call(modbusMapMemory, table)) { return fail('invalid table'); }
        if (!Object.prototype.hasOwnProperty.call(widths, type)) { return fail('invalid type'); }
        const bitTable = table === 'coil' || table === 'discrete_input';
        if (bitTable !== (type === 'Bool')) { return fail('type does not match table'); }
        if (!Number.isSafeInteger(offset) || offset < 0 || offset + widths[type] > 65536) {
            return fail('offset outside Modbus address range');
        }
        return { symbol, table: table as ModbusTable, offset, type };
    });
}
