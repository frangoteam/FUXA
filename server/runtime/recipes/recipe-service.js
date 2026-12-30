/**
 * Recipe service — business logic for recipe download/upload with type coercion.
 */

'use strict';

const Events = require('../events');
const recipeUtils = require('./recipe-utils');
const tagPermission = require('../devices/tag-permission');

var settings;
var logger;
var runtime;
const runningRecipes = new Map();
let nextGen = 0;

// Integer and float tag types (lowercase) as defined by the device drivers,
// including the Modbus byte-order variants (LE/MLE) and the SNMP numeric types.
// 64-bit values are written as JS numbers, same as the drivers do.
const INT_TAG_TYPES = ['int', 'dint', 'int16', 'int32', 'sbyte', 'uint', 'udint', 'dword', 'uint16', 'uint32', 'int64', 'uint64',
    'int16le', 'uint16le', 'int32le', 'uint32le', 'int32mle', 'uint32mle', 'int32mbe', 'uint32mbe', 'int64le',
    'integer', 'counter32', 'gauge32', 'unsigned32', 'timeticks', 'counter64'];
const FLOAT_TAG_TYPES = ['real', 'float', 'double', 'number', 'float32', 'float64',
    'float32le', 'float64le', 'float32mle', 'float64mle', 'float32mbe'];

/**
 * Initialize the recipe service with runtime dependencies.
 * @param {Object} _settings - Runtime settings
 * @param {Object} _log - Logger instance
 * @param {Object} _runtime - Runtime object (provides devices, io, recipeStorage)
 * @returns {Object} Public API surface
 */
function init(_settings, _log, _runtime) {
    settings = _settings;
    logger = _log;
    runtime = _runtime;
    return {
        downloadRecipe: downloadRecipe,
        uploadRecipe: uploadRecipe,
        cancelRecipe: cancelRecipe,
        isRecipeRunning: isRecipeRunning
    };
}

/**
 * Coerce a value to the correct JavaScript type based on tagType.
 * Pure function — no dependencies on runtime state.
 * Empty string maps to the type's neutral default for numeric/bool families
 * (0 / false) so a download never writes a literal '' to a numeric/bool tag;
 * string tags may legitimately be empty and keep ''.
 * @param {*} value - The value to coerce
 * @param {string} tagType - The tag type (case-insensitive)
 * @returns {*} Coerced value, or original if coercion not possible
 */
function coerceValue(value, tagType) {
    // Null/undefined pass through unchanged
    if (value === null || value === undefined) {
        return value;
    }

    var type = (tagType || '').toLowerCase();

    // Boolean family
    if (type === 'bool' || type === 'boolean') {
        if (value === '') {
            // Empty string is not a legal bool value: map to the neutral
            // default so a download never writes a literal '' to a bool tag.
            return false;
        }
        if (typeof value === 'boolean') {
            return value;
        }
        if (typeof value === 'string') {
            var lower = value.toLowerCase();
            if (lower === 'true' || lower === '1') {
                return true;
            }
            if (lower === 'false' || lower === '0') {
                return false;
            }
        }
        return value;
    }

    // Integer family
    if (INT_TAG_TYPES.indexOf(type) !== -1) {
        if (value === '') {
            return 0;
        }
        if (typeof value === 'number') {
            return value;
        }
        var intVal = parseInt(value, 10);
        if (isNaN(intVal)) {
            return value;
        }
        return intVal;
    }

    // Float/Real family
    if (FLOAT_TAG_TYPES.indexOf(type) !== -1) {
        if (value === '') {
            return 0;
        }
        if (typeof value === 'number') {
            return value;
        }
        var floatVal = parseFloat(value);
        if (isNaN(floatVal)) {
            return value;
        }
        return floatVal;
    }

    // Byte type (clamped 0-255)
    if (type === 'byte') {
        if (value === '') {
            return 0;
        }
        if (typeof value === 'number' && Number.isInteger(value)) {
            return Math.max(0, Math.min(255, value));
        }
        var byteVal = parseInt(value, 10);
        if (isNaN(byteVal)) {
            return value;
        }
        return Math.max(0, Math.min(255, byteVal));
    }

    // String/Word — pass through unchanged
    if (type === 'string' || type === 'word') {
        return value;
    }

    // Unknown/empty tagType — pass through unchanged
    return value;
}

/**
 * Emit a progress event via Socket.IO for a single entry.
 * @param {string} eventType - The IoEventType constant
 * @param {Object} payload - Event payload
 * @param {number} [gen] - Execution generation that still owns this progress
 */
function _emitProgress(eventType, payload, gen) {
    // A canceled operation can finish after a successor has taken over the dialog.
    if (gen !== undefined && runningRecipes.get(payload.recipeId) !== gen) {
        return;
    }
    if (runtime && runtime.io) {
        runtime.io.emit(eventType, payload);
    }
}

/**
 * Download a recipe — push tag values to devices.
 * @param {string} recipeId - Recipe ID
 * @returns {Promise<void>}
 */
async function downloadRecipe(recipeId) {
    if (runningRecipes.has(recipeId)) {
        throw new Error('Recipe execution already in progress');
    }

    var gen = ++nextGen;
    runningRecipes.set(recipeId, gen);

    try {
        var data = recipeUtils.mergeInstanceWithTemplate(runtime, await runtime.recipeStorage.getRecipeData(recipeId));
        if (!data) {
            throw new Error('Recipe not found');
        }

        var entries = data.entries || [];
        var successCount = 0;
        var errorCount = 0;
        var errors = [];
        var total = entries.length;
        var canceled = false;

        for (var i = 0; i < entries.length; i++) {
            if (runningRecipes.get(recipeId) !== gen) {
                // This run was canceled or superseded by a newer run. Emit the
                // cancel confirmation ONLY when no successor owns the slot;
                // otherwise the successor must stay in control of the dialog.
                if (!runningRecipes.has(recipeId)) {
                    _emitProgress(Events.IoEventTypes.RECIPE_CANCELED, { recipeId });
                }
                canceled = true;
                break;
            }

            var entry = entries[i];

            // Emit writing progress
            _emitProgress(Events.IoEventTypes.RECIPE_DOWNLOAD_PROGRESS, {
                recipeId: recipeId,
                entryId: entry.id,
                tagId: entry.tagId,
                tagName: entry.tagName,
                index: i,
                total: total,
                status: 'writing'
            }, gen);

            try {
                if (!tagPermission.canWriteInContext(entry.tagId)) {
                    throw new Error('Write not authorized for tag ' + (entry.tagName || entry.tagId));
                }
                var coerced = coerceValue(entry.value, entry.tagType);
                var result = await runtime.devices.setTagValue(entry.tagId, coerced);
                if (result === null || result === undefined) {
                    throw new Error('Write failed for tag ' + (entry.tagName || entry.tagId));
                }

                _emitProgress(Events.IoEventTypes.RECIPE_DOWNLOAD_PROGRESS, {
                    recipeId: recipeId,
                    entryId: entry.id,
                    tagId: entry.tagId,
                    tagName: entry.tagName,
                    index: i,
                    total: total,
                    status: 'success',
                    value: coerced
                }, gen);

                successCount++;
            } catch (err) {
                _emitProgress(Events.IoEventTypes.RECIPE_DOWNLOAD_PROGRESS, {
                    recipeId: recipeId,
                    entryId: entry.id,
                    tagId: entry.tagId,
                    tagName: entry.tagName,
                    index: i,
                    total: total,
                    status: 'error',
                    error: err.message
                }, gen);

                errors.push({
                    entryId: entry.id,
                    tagId: entry.tagId,
                    error: err.message
                });
                errorCount++;
            }

            // Re-check after this entry's device op: a cancel or a superseding
            // run may have landed while setTagValue was in flight. Without this,
            // a cancel during the FINAL entry's write is never observed (the loop
            // exits naturally and canceled stays false), so a 1-entry recipe's
            // normal cancel path would still emit DOWNLOAD_COMPLETE.
            if (runningRecipes.get(recipeId) !== gen) {
                if (!runningRecipes.has(recipeId)) {
                    _emitProgress(Events.IoEventTypes.RECIPE_CANCELED, { recipeId });
                }
                canceled = true;
                break;
            }
        }

        if (!canceled) {
            _emitProgress(Events.IoEventTypes.RECIPE_DOWNLOAD_COMPLETE, {
                recipeId: recipeId,
                successCount: successCount,
                errorCount: errorCount,
                errors: errors
            }, gen);
        }
    } catch (err) {
        _emitProgress(Events.IoEventTypes.RECIPE_DOWNLOAD_ERROR, {
            recipeId: recipeId,
            error: err.message
        }, gen);
        throw err;
    } finally {
        if (runningRecipes.get(recipeId) === gen) {
            runningRecipes.delete(recipeId);
        }
    }
}

/**
 * Upload a recipe — pull tag values from devices and persist.
 * @param {string} recipeId - Recipe ID
 * @returns {Promise<void>}
 */
async function uploadRecipe(recipeId) {
    if (runningRecipes.has(recipeId)) {
        throw new Error('Recipe execution already in progress');
    }

    var gen = ++nextGen;
    runningRecipes.set(recipeId, gen);

    try {
        var data = recipeUtils.mergeInstanceWithTemplate(runtime, await runtime.recipeStorage.getRecipeData(recipeId));
        if (!data) {
            throw new Error('Recipe not found');
        }

        var updatedData = JSON.parse(JSON.stringify(data));
        var entries = updatedData.entries || [];
        var successCount = 0;
        var errorCount = 0;
        var errors = [];
        var total = entries.length;
        var canceled = false;

        for (var i = 0; i < entries.length; i++) {
            if (runningRecipes.get(recipeId) !== gen) {
                // This run was canceled or superseded by a newer run. Emit the
                // cancel confirmation ONLY when no successor owns the slot;
                // otherwise the successor must stay in control of the dialog.
                if (!runningRecipes.has(recipeId)) {
                    _emitProgress(Events.IoEventTypes.RECIPE_CANCELED, { recipeId });
                }
                canceled = true;
                break;
            }

            var entry = entries[i];

            // Emit reading progress
            _emitProgress(Events.IoEventTypes.RECIPE_UPLOAD_PROGRESS, {
                recipeId: recipeId,
                entryId: entry.id,
                tagId: entry.tagId,
                tagName: entry.tagName,
                index: i,
                total: total,
                status: 'reading'
            }, gen);

            try {
                if (!tagPermission.canReadInContext(entry.tagId)) {
                    throw new Error('Read not authorized for tag ' + (entry.tagName || entry.tagId));
                }
                var value = await runtime.devices.getTagValue(entry.tagId);
                if (value === null || value === undefined) {
                    throw new Error('Read failed for tag ' + (entry.tagName || entry.tagId));
                }
                entry.value = value;

                _emitProgress(Events.IoEventTypes.RECIPE_UPLOAD_PROGRESS, {
                    recipeId: recipeId,
                    entryId: entry.id,
                    tagId: entry.tagId,
                    tagName: entry.tagName,
                    index: i,
                    total: total,
                    status: 'success',
                    value: value
                }, gen);

                successCount++;
            } catch (err) {
                _emitProgress(Events.IoEventTypes.RECIPE_UPLOAD_PROGRESS, {
                    recipeId: recipeId,
                    entryId: entry.id,
                    tagId: entry.tagId,
                    tagName: entry.tagName,
                    index: i,
                    total: total,
                    status: 'error',
                    error: err.message
                }, gen);

                errors.push({
                    entryId: entry.id,
                    tagId: entry.tagId,
                    error: err.message
                });
                errorCount++;
            }

            // Re-check after this entry's device op: a cancel or a superseding
            // run may have landed while getTagValue was in flight. Without this,
            // a cancel during the FINAL entry's read is never observed (the loop
            // exits naturally and canceled stays false), so a 1-entry recipe's
            // normal cancel path would still persist the recipe and emit
            // UPLOAD_COMPLETE.
            if (runningRecipes.get(recipeId) !== gen) {
                if (!runningRecipes.has(recipeId)) {
                    _emitProgress(Events.IoEventTypes.RECIPE_CANCELED, { recipeId });
                }
                canceled = true;
                break;
            }
        }

        // Persist updated values only when the loop ran to natural completion
        // (not when it was canceled or superseded) AND at least one entry
        // succeeded — otherwise a cancel would persist a half-mixed recipe.
        if (!canceled && successCount > 0) {
            await runtime.recipeStorage.setRecipeData(recipeId, updatedData);
        }

        if (!canceled) {
            _emitProgress(Events.IoEventTypes.RECIPE_UPLOAD_COMPLETE, {
                recipeId: recipeId,
                successCount: successCount,
                errorCount: errorCount,
                errors: errors
            }, gen);
        }
    } catch (err) {
        _emitProgress(Events.IoEventTypes.RECIPE_UPLOAD_ERROR, {
            recipeId: recipeId,
            error: err.message
        }, gen);
        throw err;
    } finally {
        if (runningRecipes.get(recipeId) === gen) {
            runningRecipes.delete(recipeId);
        }
    }
}

/**
 * Cancel a recipe execution by removing it from the running map.
 * @param {string} recipeId - Recipe ID
 */
function cancelRecipe(recipeId) {
    runningRecipes.delete(recipeId);
}

/**
 * Check if a recipe is currently running.
 * @param {string} recipeId - Recipe ID
 * @returns {boolean}
 */
function isRecipeRunning(recipeId) {
    return runningRecipes.has(recipeId);
}

module.exports = {
    init: init,
    coerceValue: coerceValue,
    INT_TAG_TYPES: INT_TAG_TYPES,
    FLOAT_TAG_TYPES: FLOAT_TAG_TYPES,
    downloadRecipe: downloadRecipe,
    uploadRecipe: uploadRecipe,
    cancelRecipe: cancelRecipe,
    isRecipeRunning: isRecipeRunning
};
