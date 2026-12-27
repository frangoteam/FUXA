
function _gen(bytes, bFn, WordLen, swapType, toCast = false) {
    const isInteger = !/^(Float|Double)/.test(bFn);
    return {
        bytes,
        parser: (buffer, offset = 0) => {
            _swap(buffer, swapType, offset);
            var value = buffer['read' + bFn](offset);
            return (toCast) ? Number(value) : value;
        },
        formatter: v => {
            var b = Buffer.allocUnsafe(bytes);//new Buffer(bytes);
            // Buffer cuts off decimals: 8.2 * 100 is 819.9999999999999 and would be written as 819
            const raw = isInteger ? Math.round(v) : v;
            b['write' + bFn](toCast ? BigInt(raw) : raw);
            _swap(b, swapType);
            return b;
        },
        WordLen
    }
}

function _swap(buffer, swapType, offset = 0) {
    if (swapType !== 2) return;

    const len = buffer.length - offset;

    if (len >= 8) {
        // 64-bit: swap 2-word pairs (16-bit words)
        // es: [w0 w1 w2 w3] → [w2 w3 w0 w1]
        for (let i = 0; i < 4; i += 2) {
            const i1 = offset + i;
            const i2 = offset + i + 4;

            // swap 2 bytes (16-bit word)
            const t0 = buffer[i1];
            const t1 = buffer[i1 + 1];
            buffer[i1] = buffer[i2];
            buffer[i1 + 1] = buffer[i2 + 1];
            buffer[i2] = t0;
            buffer[i2 + 1] = t1;
        }
    } else if (len >= 4) {
        // 32-bit: swap the two 16-bit words
        const i1 = offset;
        const i2 = offset + 2;

        const t0 = buffer[i1];
        const t1 = buffer[i1 + 1];
        buffer[i1] = buffer[i2];
        buffer[i1 + 1] = buffer[i2 + 1];
        buffer[i2] = t0;
        buffer[i2 + 1] = t1;
    }
}

const Datatypes = {
    /**
     * Bool
     */
    Bool: {
        bytes: 1,
        // parser: (v, bit = 0) => v >> bit & 1 === 1,
        parser: (buffer, offset = 0, bit = 0) => +buffer.readUInt8(offset) >> bit & 1 === 1,
        formatter: v => (v === '1' || v === 1 || v === true) ? 1 : 0,
        WordLen: 1
    },
    /**
     * BIG-ENDIAN datatypes
     * Byte orders: AB, ABCD, ABCDEFGH
     */
    /**
     * Int16
     */
    Int16: _gen(2, 'Int16BE', 1),
    /**
     * UInt16
     */
    UInt16: _gen(2, 'UInt16BE', 1),
    /**
     * Int32
     */
    Int32: _gen(4, 'Int32BE', 2),
    /**
     * UInt32
     */
    UInt32: _gen(4, 'UInt32BE', 2),
    /**
     * Float32
     */
    Float32: _gen(4, 'FloatBE', 2),
    /**
     * Float64
     */
    Float64: _gen(8, 'DoubleBE', 4),
    /**
     * Int64
     */
    Int64: _gen(8, 'BigInt64BE', 4, 0, true),
    /**
     * LITTLE-ENDIAN datatypes
     * Byte orders: BA, DCBA, HGFEDCBA
     */
    /**
     * Int16LE
     */
    Int16LE: _gen(2, 'Int16LE', 1),
    /**
     * UInt16LE
     */
    UInt16LE: _gen(2, 'UInt16LE', 1),
    /**
     * Int32LE
     */
    Int32LE: _gen(4, 'Int32LE', 2),
    /**
     * UInt32LE
     */
    UInt32LE: _gen(4, 'UInt32LE', 2),
    /**
     * Float32LE
     */
    Float32LE: _gen(4, 'FloatLE', 2),
    /**
     * Float64LE
     */
    Float64LE: _gen(8, 'DoubleLE', 4),
    /**
     * Int64
     */
    Int64LE: _gen(8, 'BigInt64LE', 4, 0, true),
    /**
     * LITTLE-ENDIAN BYTE-SWAPPED datatypes
     * Byte orders: CDAB
     * Note: aka WORD-SWAPPED datatypes
     * Note: Future 64-bit types should use GHEFCDAB (needs a new swapType that reverses all four words)
     */
    /**
     * Int32MLE
     */
    Int32MLE: _gen(4, 'Int32BE', 2, 2),
    /**
     * UInt32MLE
     */
    UInt32MLE: _gen(4, 'UInt32BE', 2, 2),
    /**
     * Float32MLE
     */
    Float32MLE: _gen(4, 'FloatBE', 2, 2),
    /**
     * Float64MLE
     * Byte Order: EFGHABCD (double-word-swapped) for backwards compatibility
    */
    Float64MLE: _gen(8, 'DoubleBE', 4, 2),
    /**
     * BIG-ENDIAN BYTE-SWAPPED datatypes
     * Byte order: BADC
     * Note: byte swapping achieved by reversing byte order and word-swapping
     * Note: Future 64-bit types should use BADCFEHG (needs a new swapType that reverses all four words)
     */
    /**
     * Int32MBE
     */
    Int32MBE: _gen(4, 'Int32LE', 2, 2),
    /**
     * UInt32MBE
     */
    UInt32MBE: _gen(4, 'UInt32LE', 2, 2),
    /**
     * Float32MBE
     */
    Float32MBE: _gen(4, 'FloatLE', 2, 2),

    /**
     * String
     */
    String: {
        bytes: 1,
        parser: (buffer, offset = 0) => buffer.toString('ascii', offset, offset + 1),
        formatter: v => Buffer.from(String(v), 'ascii'),
        WordLen: 1
    }
};

module.exports = Datatypes;
