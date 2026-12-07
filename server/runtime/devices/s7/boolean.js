/**
 * Value written to a BOOL tag, as true/false.
 *
 * Shared by both S7 drivers (`snap7` in index.js and `nodes7` in nodes7.js) so the
 * two do not drift apart:
 * - parseFloat() cannot be used for BOOL: parseFloat(true) is NaN, which the formatter
 *   writes as 0, so writing `true` cleared the bit.
 * - the nodes7 bit writer only sets the bit for a strict boolean
 *   (`writeUInt8(value === true ? 1 : 0)`), so a numeric 1 would silently write FALSE.
 *
 * Numbers and numeric strings behave as before (non-zero is true);
 * 'true'/'on' and 'false'/'off' are also accepted.
 */
function toBoolean(value) {
    if (typeof value === 'string') {
        const text = value.trim().toLowerCase();
        if (text === 'true' || text === 'on') {
            return true;
        }
        if (text === 'false' || text === 'off') {
            return false;
        }
        const number = parseFloat(text);
        return !Number.isNaN(number) && number !== 0;
    }
    const number = Number(value);
    return !Number.isNaN(number) && number !== 0;
}

module.exports = { toBoolean };
