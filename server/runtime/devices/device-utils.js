'use strict';
const utils = require('../utils');
const dayjs = require('dayjs');
const duration = require('dayjs/plugin/duration');
dayjs.extend(duration);

// Last value accepted by the deadband, before the scale: the composed value is in another unit, it can't be compared
const deadbandValues = new WeakMap();   // key = tag definition

module.exports = {

    tagDaqToSave: function (tag, timestamp) {
        if (tag.daq && (tag.daq.enabled || tag.daq.restored)) {
            tag.timestamp = timestamp;
            if (tag.changed && (tag.daq.changed || tag.daq.restored)) {
                return true;
            } else if (!tag.daq.lastDaqSaved || (tag.daq.interval && timestamp - parseInt(tag.daq.interval) * 1000 > tag.daq.lastDaqSaved)) {
                tag.daq.lastDaqSaved = timestamp;
                return true;
            }
        }
        return false;
    },

    /**
     * Compose the value of a tag from its raw value (scale, deadband, format) and set `tag.changed`
     * from the composed value, so that a change hidden by the deadband is not saved in DAQ.
     * Non scalar values (arrays, objects) keep the `changed` flag already set from the raw value.
     * @param {object} tag - Tag reading with `rawValue`; receives `value` and `changed`
     * @param {*} oldValue - Previous composed value (null if none)
     * @param {object} [runtime]
     * @param {object} [tagDef] - Tag definition (scale, deadband, ...), default `tag.tagref`
     * @param {*} [rawValue] - Value to compose, default `tag.rawValue`
     * @returns {*} The composed value
     */
    tagValueUpdate: async function (tag, oldValue, runtime = undefined, tagDef = tag.tagref, rawValue = tag.rawValue) {
        tag.value = await module.exports.tagValueCompose(rawValue, oldValue, tagDef, runtime);
        if (tag.value === null || typeof tag.value !== 'object') {
            tag.changed = tag.value !== oldValue;
        }
        return tag.value;
    },

    tagValueCompose: async function (value, oldValue, tag, runtime = undefined) {
        var obj = {value: null };
        if (tag) {
            try {
                if (tag.scaleReadFunction) {
                    value = await callScaleScript(tag.scaleReadFunction, tag.scaleReadParams ? tag.scaleReadParams : undefined, runtime, true, value);
                }
                const type = tag?.type;
                // Number([42]) and Number(new Float64Array([42])) are numeric,
                // but collection values must not enter the scalar scaling path.
                const isCollection = Array.isArray(value) || ArrayBuffer.isView(value);
                if (!isCollection && !(type === 'String' || type === 'ByteString' || type === 'string') && utils.isNumber(value, obj)) {
                    value = obj.value;
                    if (tag.deadband && tag.deadband.value) {
                        if (!utils.isNullOrUndefined(oldValue)) {
                            const reference = tag.scale ? deadbandValues.get(tag) : oldValue;
                            if (Math.abs(value - reference) <= tag.deadband.value) {
                                value = reference;
                            }
                        }
                        if (tag.scale) {
                            deadbandValues.set(tag, value);
                        }
                    }
                    if (tag.scale) {
                        if (tag.scale.mode === 'linear') {
                            value = (tag.scale.scaledHigh - tag.scale.scaledLow) * (value - tag.scale.rawLow) / (tag.scale.rawHigh - tag.scale.rawLow) + tag.scale.scaledLow;
                        } else if (tag.scale.mode === 'convertDateTime' && tag.scale.dateTimeFormat) {
                            value = dayjs(value).format(tag.scale.dateTimeFormat);
                        } else if (tag.scale.mode === 'convertTickTime' && tag.scale.dateTimeFormat) {
                            value = durationToTimeFormat(dayjs.duration(value), tag.scale.dateTimeFormat);
                        } else if (tag.scale.mode === 'expression' && tag.scale.readExpression) {
                            value = evaluateExpression(tag.scale.readExpression, value);
                        }
                    }
                    if (!utils.isNullOrUndefined(tag.format)) {
                        value = +value.toFixed(tag.format);
                    }
                }
            } catch (err) {
                console.error(err);
            }
        }
        return value;
    },

    tagRawCalculator: async function (value, tag, runtime = undefined) {
        var obj = {value: null };

        if (tag) {
            try {
                if (utils.isNumber(value, obj)) {
                    value = obj.value;
                    if (tag.scale && tag.scale.mode === 'linear') {
                        value = tag.scale.rawLow + ((tag.scale.rawHigh - tag.scale.rawLow) * (value - tag.scale.scaledLow)) / (tag.scale.scaledHigh - tag.scale.scaledLow);
                    } else if (tag.scale && tag.scale.mode === 'expression' && tag.scale.writeExpression) {
                        value = evaluateExpression(tag.scale.writeExpression, value);
                    }
                }
                if (tag.scaleWriteFunction) {
                    value = await callScaleScript(tag.scaleWriteFunction, tag.scaleWriteParams ? tag.scaleWriteParams : undefined, runtime, false, value);
                }
            } catch (err) {
                console.error(err);
            }
        }
        return value;
    },

    parseValue: function (value, type) {
        if (type === 'number') {
            return parseFloat(value);
        } else if (type === 'boolean') {
            if (value === null || value === undefined || value === '') {
                return false;
            }
            if (typeof value === 'string') {
                const lowerValue = value.toLowerCase().trim();
                return lowerValue === 'true' || lowerValue === '1';
            }
            return Boolean(value);
        } else if (type === 'string') {
            return value;
        } else {
            let val = parseFloat(value);
            if (Number.isNaN(val)) {
                // maybe boolean
                val = Number(value);

                if (Number.isNaN(val)) {
                    val = value;
                }
            } else {
                val = parseFloat(val.toFixed(5));
            }
            return val;
        }
    }
}

const durationToTimeFormat = (duration, format) => {
  const pattern = /^([H]+)?([:|-])?([m]+)?([:|-])?([s]+)?$/;
  const match = format.match(pattern);

  if (!match) {
    return null; // Format not valid
  }

  const [, hoursPart, separator1, minutePart, separator2, secondPart] = match;

  const nbDays = duration.get('days');
  const nbHours = duration.get('hours');
  const nbMinutes = duration.get('minute');
  const nbSeconds = duration.get('seconds');

  var count = nbDays * 24 + nbHours;
  var result = '';
  if (hoursPart) {
    result += `${count.toString().padStart(hoursPart.length, '0')}${separator1 ?? ''}`;
    count = nbMinutes;
  } else {
    count = count * 60 + nbMinutes;
  }
  if (minutePart) {
    result += `${count.toString().padStart(minutePart.length, '0')}${separator2 ?? ''}`;
    count = nbSeconds;
  } else {
    count = count * 60 + nbSeconds;
  }
  if (secondPart) {
    result += `${count.toString().padStart(secondPart.length, '0')}`;
  }
  return result;
}

const callScaleScript = async (scriptId, params, runtime, isRead, value) => {
    if (scriptId && runtime !== undefined) {
        let parameters = [
            { name: 'value', type: 'value', value: value }
        ];
        let tagParams = [];
        if (params) {
            try {
                tagParams = JSON.parse(params);
            } catch (error) {
                runtime.logger.error(`'${params}' error decoding ${isRead ? 'read' : 'write' } scale script params ${error.toString()}`);
            }
            parameters = [...parameters, ...tagParams];
        }
        const script = {
            id: scriptId,
            name: null,
            parameters: parameters,
            notLog: true
        };
        try {
            value = await runtime.scriptsMgr.runScript(script, false);
        } catch (error) {
            runtime.logger.error(`'${params}' ${isRead ? 'read' : 'write'} script error! ${error.toString()}`);
        }
        return value;
    }
    return value;
}

const evaluateExpression = (expression, value) => {
    try {
        // Create a function with 'this' bound to the value
        const func = new Function('return ' + expression);
        return func.call(value);
    } catch (error) {
        console.error(`Expression evaluation error: ${error.toString()}`);
        return null; // Return null to indicate failure, preventing wrong values
    }
}
