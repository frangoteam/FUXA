/**
 * 'api/recipes': Recipes API to GET/POST recipe data, download/upload, import/export
 */

var express = require("express");
const authJwt = require('../jwt-helper');
const crypto = require('crypto');
const recipeUtils = require('../../runtime/recipes/recipe-utils');
const recipeService = require('../../runtime/recipes/recipe-service');
const tagPermission = require('../../runtime/devices/tag-permission');

var runtime;
var secureFnc;
var checkGroupsFnc;

const VALID_TAG_TYPES = ['string', 'boolean', 'bool', 'byte', 'word'].concat(recipeService.INT_TAG_TYPES, recipeService.FLOAT_TAG_TYPES);

module.exports = {
    init: function (_runtime, _secureFnc, _checkGroupsFnc) {
        runtime = _runtime;
        secureFnc = _secureFnc;
        checkGroupsFnc = _checkGroupsFnc;
    },
    app: function () {
        var recipesApp = express();
        recipesApp.use(function (req, res, next) {
            if (!runtime.project) {
                res.status(404).end();
            } else {
                // Never cache recipe API responses: Express sends ETags and the
                // browser revalidation returns 304, which Angular's HttpClient
                // treats as an error. no-store forces a fresh 200 every time.
                res.setHeader('Cache-Control', 'no-store');
                next();
            }
        });

        // GET recipe types (project data)
        recipesApp.get("/api/recipes/types/:id?", secureFnc, function(req, res) {
            const auth = _getAuthContext(req);
            if (auth.secureEnabled && auth.isGuest) {
                res.status(401).json({error:"unauthorized_error", message: "Authentication required!"});
                runtime.logger.error("api get recipe types: Unauthorized guest");
                return;
            }
            if (req.params.id) {
                const type = runtime.project.getRecipe ? runtime.project.getRecipe(req.params.id) : null;
                if (type && _isRecipeTypeVisible(type, auth)) {
                    res.json(type);
                } else {
                    res.status(404).end();
                }
                return;
            }
            _handlePromise(Promise.resolve(recipeUtils.getRecipeTypes(runtime)), res, function(result) {
                const visibleTypes = (result || []).filter(row => _isRecipeTypeVisible(row.data, auth));
                res.json({ recipes: visibleTypes });
            }, 'getTypes');
        });

        // POST recipe type (project data)
        recipesApp.post("/api/recipes/types", secureFnc, function(req, res) {
            if (res.statusCode === 403) {
                runtime.logger.error("api post recipe type: Tocken Expired");
                return;
            }
            const auth = _getAuthContext(req);
            if (auth.secureEnabled && auth.isGuest) {
                res.status(401).json({error:"unauthorized_error", message: "Unauthorized!"});
                runtime.logger.error("api post recipe type: Unauthorized guest");
                return;
            }
            if (auth.secureEnabled && !auth.isAdmin) {
                res.status(401).json({error:"unauthorized_error", message: "Unauthorized!"});
                runtime.logger.error("api post recipe type: Unauthorized template change");
                return;
            }

            try {
                _saveRecipeType(req.body, res);
            } catch (err) {
                runtime.logger.error("api post recipe type error: " + err);
                res.status(400).json({ error: err.message });
            }
        });

        // DELETE recipe type (project data)
        recipesApp.delete("/api/recipes/types", secureFnc, function(req, res) {
            if (res.statusCode === 403) {
                runtime.logger.error("api delete recipe type: Tocken Expired");
                return;
            }
            const auth = _getAuthContext(req);
            if (auth.secureEnabled && auth.isGuest) {
                res.status(401).json({error:"unauthorized_error", message: "Unauthorized!"});
                runtime.logger.error("api delete recipe type: Unauthorized guest");
                return;
            }
            if (auth.secureEnabled && !auth.isAdmin) {
                res.status(401).json({error:"unauthorized_error", message: "Unauthorized!"});
                runtime.logger.error("api delete recipe type: Unauthorized template delete");
                return;
            }
            try {
                if (!req.query || !req.query.id) {
                    res.status(400).json({ error: 'Missing id parameter' });
                    return;
                }
                _handlePromise(_deleteRecipeType(req.query.id), res, function(result) {
                    if (result.changes === 0) {
                        res.status(404).json({ error: 'Recipe not found' });
                    } else {
                        res.json({ result: "ok", deleted: result.changes });
                    }
                }, 'delete');

            } catch (err) {
                runtime.logger.error("api delete recipe type error: " + err);
                res.status(400).json({ error: err.message });
            }
        });

        // GET recipe instances (runtime data)
        recipesApp.get("/api/recipes/instances/:id?", secureFnc, function(req, res) {
            const auth = _getAuthContext(req);
            if (auth.secureEnabled && auth.isGuest) {
                res.status(401).json({error:"unauthorized_error", message: "Authentication required!"});
                runtime.logger.error("api get recipe instances: Unauthorized guest");
                return;
            }
            if (req.params.id) {
                _handlePromise(_getRecipeInstance(req.params.id), res, function(result) {
                    if (result) {
                        const recipeType = result.typeId && runtime.project.getRecipe ? runtime.project.getRecipe(result.typeId) : null;
                        if (recipeType && !_isRecipeTypeVisible(recipeType, auth)) {
                            res.status(404).end();
                            return;
                        }
                        res.json(result);
                    } else {
                        res.status(404).end();
                    }
                }, 'getInstance');
                return;
            }

            var promise = req.query.typeId
                ? runtime.recipeStorage.getAllRecipesByType(req.query.typeId)
                : runtime.recipeStorage.getAllRecipeInstances();
            _handlePromise(promise, res, function(result) {
                const recipes = (result || []).filter(row => {
                    const type = row.data?.typeId && runtime.project.getRecipe ? runtime.project.getRecipe(row.data.typeId) : null;
                    return !type || _isRecipeTypeVisible(type, auth);
                }).map(row => ({
                    id: row.id,
                    data: recipeUtils.mergeInstanceWithTemplate(runtime, row.data)
                }));
                recipes.sort(recipeUtils.sortByName);
                res.json({ recipes: recipes });
            }, 'getInstances');
        });

        // POST recipe instance (runtime data)
        recipesApp.post("/api/recipes/instances", secureFnc, function(req, res) {
            if (res.statusCode === 403) {
                runtime.logger.error("api post recipe instance: Tocken Expired");
                return;
            }
            const auth = _getAuthContext(req);
            if (auth.secureEnabled && auth.isGuest) {
                res.status(401).json({error:"unauthorized_error", message: "Unauthorized!"});
                runtime.logger.error("api post recipe instance: Unauthorized guest");
                return;
            }

            try {
                if (auth.secureEnabled && !_authorizeRecipeTypeForData(req.body, auth, res, 'save instance')) {
                    return;
                }
                // Updating an existing instance must also be authorized against
                // the type currently stored for that ID. Otherwise a caller
                // permitted to write type B could submit type B with the ID of
                // an instance belonging to type A and replace it.
                if (auth.secureEnabled && req.body && req.body.id) {
                    _handlePromise(runtime.recipeStorage.getRecipeData(req.body.id), res, function(existing) {
                        if (existing && !_authorizeRecipeTypeForData(existing, auth, res, 'update instance')) {
                            return;
                        }
                        _saveRecipeInstance(req.body, res);
                    }, 'getInstanceForUpdate');
                    return;
                }
                _saveRecipeInstance(req.body, res);
            } catch (err) {
                runtime.logger.error("api post recipe instance error: " + err);
                res.status(400).json({ error: err.message });
            }
        });

        // DELETE recipe instance (runtime data)
        recipesApp.delete("/api/recipes/instances", secureFnc, function(req, res) {
            if (res.statusCode === 403) {
                runtime.logger.error("api delete recipe instance: Tocken Expired");
                return;
            }
            const auth = _getAuthContext(req);
            if (auth.secureEnabled && auth.isGuest) {
                res.status(401).json({error:"unauthorized_error", message: "Unauthorized!"});
                runtime.logger.error("api delete recipe instance: Unauthorized guest");
                return;
            }
            try {
                if (!req.query || !req.query.id) {
                    res.status(400).json({ error: 'Missing id parameter' });
                    return;
                }
                _handlePromise(runtime.recipeStorage.getRecipeData(req.query.id), res, function(data) {
                    if (!data) {
                        res.status(404).json({ error: 'Recipe not found' });
                        return;
                    }
                    if (auth.secureEnabled && !_authorizeRecipeTypeForData(data, auth, res, 'delete instance')) {
                        return;
                    }
                    _handlePromise(runtime.recipeStorage.deleteRecipeData(req.query.id), res, function(result) {
                        if (result.changes === 0) {
                            res.status(404).json({ error: 'Recipe not found' });
                        } else {
                            res.json({ result: "ok", deleted: result.changes });
                        }
                    }, 'deleteInstance');
                }, 'getInstanceForDelete');
            } catch (err) {
                runtime.logger.error("api delete recipe instance error: " + err);
                res.status(400).json({ error: err.message });
            }
        });

        // POST download recipe — start async download
        recipesApp.post("/api/recipes/download", secureFnc, function(req, res) {
            if (res.statusCode === 403) {
                runtime.logger.error("api post recipes download: Tocken Expired");
                return;
            }
            const auth = _getAuthContext(req);
            if (auth.secureEnabled && auth.isGuest) {
                res.status(401).json({error:"unauthorized_error", message: "Unauthorized!"});
                runtime.logger.error("api post recipes download: Unauthorized guest");
                return;
            }
            try {
                if (!req.body || !req.body.id) {
                    res.status(400).json({ error: 'Missing recipe id in request body' });
                    return;
                }
                var id = req.body.id;

                _handlePromise(runtime.recipeStorage.getRecipeData(id), res, async function(data) {
                    if (!data) {
                        res.status(400).json({ error: 'Recipe not found' });
                        return;
                    }
                    if (auth.secureEnabled && !_authorizeRecipeTypeForData(data, auth, res, 'download')) {
                        return;
                    }
                    if (!data.entries || data.entries.length === 0) {
                        res.status(400).json({ error: 'No entries to download' });
                        return;
                    }
                    if (runtime.recipeService.isRecipeRunning(id)) {
                        res.status(400).json({ error: 'Recipe execution already in progress' });
                        return;
                    }

                    // TOCTOU guard: two concurrent starts can both pass the
                    // isRecipeRunning pre-check before either reserves the running
                    // slot (the slot is claimed synchronously inside downloadRecipe).
                    // The loser's promise rejects immediately with "already in
                    // progress". Yield one microtask so the loser's rejection is
                    // observed BEFORE responding: the loser answers 409 instead of
                    // silently returning 202 and hanging its progress dialog.
                    var startError = null;
                    tagPermission.runAsUser(auth.permission, () => runtime.recipeService.downloadRecipe(id)).catch(err => {
                        runtime.logger.error('recipe download failed: ' + err);
                        if (err && err.message === 'Recipe execution already in progress') {
                            startError = err.message;
                        }
                    });

                    await Promise.resolve();
                    if (startError) {
                        res.status(409).json({ error: startError });
                        return;
                    }

                    res.status(202).json({
                        result: "started",
                        recipeId: id,
                        totalEntries: data.entries.length
                    });
                }, 'get');

            } catch (err) {
                runtime.logger.error("api post recipes download error: " + err);
                res.status(400).json({ error: err.message });
            }
        });

        // POST upload recipe — start async upload
        recipesApp.post("/api/recipes/upload", secureFnc, function(req, res) {
            if (res.statusCode === 403) {
                runtime.logger.error("api post recipes upload: Tocken Expired");
                return;
            }
            const auth = _getAuthContext(req);
            if (auth.secureEnabled && auth.isGuest) {
                res.status(401).json({error:"unauthorized_error", message: "Unauthorized!"});
                runtime.logger.error("api post recipes upload: Unauthorized guest");
                return;
            }
            try {
                if (!req.body || !req.body.id) {
                    res.status(400).json({ error: 'Missing recipe id in request body' });
                    return;
                }
                var id = req.body.id;

                _handlePromise(runtime.recipeStorage.getRecipeData(id), res, async function(data) {
                    if (!data) {
                        res.status(400).json({ error: 'Recipe not found' });
                        return;
                    }
                    if (auth.secureEnabled && !_authorizeRecipeTypeForData(data, auth, res, 'upload')) {
                        return;
                    }
                    if (!data.entries || data.entries.length === 0) {
                        res.status(400).json({ error: 'No entries to upload' });
                        return;
                    }
                    if (runtime.recipeService.isRecipeRunning(id)) {
                        res.status(400).json({ error: 'Recipe execution already in progress' });
                        return;
                    }

                    // TOCTOU guard (see download): yield one microtask so an
                    // immediately-rejected start ("already in progress") answers
                    // 409 to the losing caller instead of a silent 202.
                    var startError = null;
                    tagPermission.runAsUser(auth.permission, () => runtime.recipeService.uploadRecipe(id)).catch(err => {
                        runtime.logger.error('recipe upload failed: ' + err);
                        if (err && err.message === 'Recipe execution already in progress') {
                            startError = err.message;
                        }
                    });

                    await Promise.resolve();
                    if (startError) {
                        res.status(409).json({ error: startError });
                        return;
                    }

                    res.status(202).json({
                        result: "started",
                        recipeId: id,
                        totalEntries: data.entries.length
                    });
                }, 'get');

            } catch (err) {
                runtime.logger.error("api post recipes upload error: " + err);
                res.status(400).json({ error: err.message });
            }
        });

        // POST export recipe — export as JSON or CSV
        recipesApp.post("/api/recipes/export", secureFnc, function(req, res) {
            if (res.statusCode === 403) {
                runtime.logger.error("api post recipes export: Tocken Expired");
                return;
            }
            const auth = _getAuthContext(req);
            if (auth.secureEnabled && !auth.isAdmin) {
                res.status(401).json({error:"unauthorized_error", message: "Unauthorized!"});
                runtime.logger.error("api post recipes export: Admin permission required");
                return;
            }
            try {
                if (!req.body || !req.body.id) {
                    res.status(400).json({ error: 'Missing id in request body' });
                    return;
                }

                _handlePromise(_getRecipeData(req.body.id), res, function(data) {
                    if (!data) {
                        res.status(404).json({ error: 'Recipe not found' });
                        return;
                    }
                    var format = req.body.format || 'json';
                    if (format === 'json') {
                        res.setHeader('Content-Type', 'application/json');
                        res.setHeader('Content-Disposition', 'attachment; filename="' + data.name + '.json"');
                        res.json(data);
                    } else if (format === 'csv') {
                        var csv = 'tagId,tagName,tagType,value\n';
                        (data.entries || []).forEach(function(entry) {
                            csv += _quoteCSVField(entry.tagId) + ',' +
                                   _quoteCSVField(entry.tagName || '') + ',' +
                                   _quoteCSVField(entry.tagType) + ',' +
                                   _quoteCSVField(entry.value !== undefined ? entry.value : '') + '\n';
                        });
                        res.setHeader('Content-Type', 'text/csv');
                        res.setHeader('Content-Disposition', 'attachment; filename="' + data.name + '.csv"');
                        res.send(csv);
                    } else {
                        res.status(400).json({ error: 'Invalid export format. Use "json" or "csv".' });
                    }
                }, 'get');

            } catch (err) {
                runtime.logger.error("api post recipes export error: " + err);
                res.status(400).json({ error: err.message });
            }
        });

        // POST import recipe type — import a project template from JSON or CSV
        recipesApp.post("/api/recipes/types/import", secureFnc, function(req, res) {
            if (res.statusCode === 403) {
                runtime.logger.error("api post recipes import: Tocken Expired");
                return;
            }
            const auth = _getAuthContext(req);
            if (auth.secureEnabled && auth.isGuest) {
                res.status(401).json({error:"unauthorized_error", message: "Unauthorized!"});
                runtime.logger.error("api post recipes import: Unauthorized guest");
                return;
            }
            if (auth.secureEnabled && !auth.isAdmin) {
                res.status(401).json({error:"unauthorized_error", message: "Unauthorized!"});
                runtime.logger.error("api post recipes import: Unauthorized template import");
                return;
            }
            try {
                var content = req.body.file || req.body.data;
                if (!content) {
                    res.status(400).json({ error: 'Missing file or data in request body' });
                    return;
                }

                // Normalize: strip a leading UTF-8 BOM (Windows/Excel/Notepad
                // export) so format auto-detection and JSON parsing see the real
                // first character instead of failing on the invisible BOM.
                if (typeof content === 'string' && content.charCodeAt(0) === 0xFEFF) {
                    content = content.substring(1);
                }

                var format = req.body.format;
                if (!format) {
                    var trimmed = (typeof content === 'string') ? content.trim() : '';
                    format = (trimmed.startsWith('{') || trimmed.startsWith('[')) ? 'json' : 'csv';
                }

                var resultPromise;
                if (format === 'json') {
                    resultPromise = _importJson(content, req.body.name, req.body.description);
                } else if (format === 'csv') {
                    resultPromise = _importCsv(content, req.body.name, req.body.description);
                } else {
                    res.status(400).json({ error: 'Invalid format. Use "json" or "csv".' });
                    return;
                }

                resultPromise.then(function(result) {
                    res.json(result);
                }).catch(function(err) {
                    runtime.logger.error('recipe-storage import error: ' + err);
                    res.status(400).json({ error: err.message });
                });

            } catch (err) {
                runtime.logger.error("api post recipes import error: " + err);
                res.status(400).json({ error: err.message });
            }
        });

        return recipesApp;
    }
};

// ─── Validation ───────────────────────────────────────────────────────────────

function _validateRecipeData(data) {
    if (!data || typeof data !== 'object') {
        return { valid: false, error: 'Invalid recipe data: Data must be an object' };
    }

    // name — required, non-empty string, max 128 chars
    if (!data.name || typeof data.name !== 'string' || data.name.trim() === '') {
        return { valid: false, error: 'Invalid recipe data: name is required and must be a non-empty string' };
    }

    if (data.name.length > 128) {
        return { valid: false, error: 'Invalid recipe data: name must not exceed 128 characters' };
    }

    // description — optional, max 512 chars
    if (data.description && typeof data.description === 'string' && data.description.length > 512) {
        return { valid: false, error: 'Invalid recipe data: description must not exceed 512 characters' };
    }

    // entries — required, array, min 1, max 1000
    if (!data.entries || !Array.isArray(data.entries)) {
        return { valid: false, error: 'Invalid recipe data: entries must be an array' };
    }

    if (data.entries.length < 1) {
        return { valid: false, error: 'Invalid recipe data: at least one entry is required' };
    }

    if (data.entries.length > 1000) {
        return { valid: false, error: 'Invalid recipe data: maximum 1000 entries allowed' };
    }

    // Validate each entry
    for (var i = 0; i < data.entries.length; i++) {
        var entry = data.entries[i];

        // tagId required non-empty
        if (!entry.tagId || typeof entry.tagId !== 'string' || entry.tagId.trim() === '') {
            return { valid: false, error: 'Invalid recipe data: entry ' + i + ' missing tagId' };
        }

        // tagType required and one of valid types (case-insensitive)
        if (!entry.tagType || typeof entry.tagType !== 'string') {
            return { valid: false, error: 'Invalid recipe data: entry ' + i + ' missing tagType' };
        }

        var tagTypeLower = entry.tagType.toLowerCase();
        if (VALID_TAG_TYPES.indexOf(tagTypeLower) === -1) {
            return { valid: false, error: 'Invalid recipe data: entry ' + i + ' has invalid tagType "' + entry.tagType + '"' };
        }

        // value must be coercible if provided; empty string for numeric/bool
        // tags is not a legal stored value, so coerce it to the type's neutral
        // default (0 / false) in place. String tags may legitimately be empty.
        if (entry.value !== undefined && entry.value !== null) {
            var passThrough = (tagTypeLower === 'string' || tagTypeLower === 'word');
            if (!passThrough && entry.value === '') {
                entry.value = runtime.recipeService.coerceValue('', entry.tagType);
            } else {
                var coerced = runtime.recipeService.coerceValue(entry.value, entry.tagType);
                if (!passThrough && coerced === entry.value && typeof entry.value === 'string' && entry.value !== '') {
                    return { valid: false, error: "Invalid recipe data: value '" + entry.value + "' cannot be coerced to type '" + entry.tagType + "'" };
                }
            }
        }
    }

    return { valid: true };
}

// ─── Import Helpers ───────────────────────────────────────────────────────────

function _importJson(content, name, desc) {
    var data;
    try {
        data = JSON.parse(content);
    } catch (e) {
        throw new Error('Invalid recipe data: invalid JSON');
    }

    if (name) data.name = name;
    if (desc) data.description = desc;

    var validation = _validateRecipeData(data);
    if (!validation.valid) throw new Error(validation.error);

    var id = 'r_' + crypto.randomBytes(6).toString('hex');
    (data.entries || []).forEach(function(entry) {
        entry.id = entry.id || 'e_' + crypto.randomBytes(4).toString('hex');
    });
    data.createdAt = data.createdAt || new Date().toISOString();
    data.updatedAt = new Date().toISOString();

    data.id = id;
    return runtime.project.setProjectData(runtime.project.ProjectDataCmdType.SetRecipe, data).then(function() {
        return { id: id, name: data.name, entriesCount: data.entries ? data.entries.length : 0 };
    });
}

function _importCsv(content, name, desc) {
    var lines = content.split('\n').filter(function(line) { return line.trim() !== ''; });
    if (lines.length < 2) {
        throw new Error('Invalid recipe data: CSV must have header and at least one data row');
    }

    var header = _parseCSVLine(lines[0]).map(function(h) { return h.trim().toLowerCase(); });

    var expectedHeader = ['tagid', 'tagname', 'tagtype', 'value'];
    for (var h = 0; h < expectedHeader.length; h++) {
        if (header[h] !== expectedHeader[h]) {
            throw new Error('Invalid recipe data: CSV header must be "tagId,tagName,tagType,value"');
        }
    }

    var entries = [];
    for (var i = 1; i < lines.length; i++) {
        var fields = _parseCSVLine(lines[i]);
        if (fields.length < 4) continue;

        var entry = { id: 'e_' + crypto.randomBytes(4).toString('hex') };
        for (var j = 0; j < header.length && j < fields.length; j++) {
            var fieldValue = fields[j];
            // Strip the formula-injection guard prefix added by _quoteCSVField on export
            // (only when it was actually applied: leading "'" followed by =, +, - or @)
            if (fieldValue.length > 1 && fieldValue[0] === "'" && /^[=+\-@]/.test(fieldValue[1])) {
                fieldValue = fieldValue.substring(1);
            }
            if (header[j] === 'tagid') entry.tagId = fieldValue;
            else if (header[j] === 'tagname') entry.tagName = fieldValue;
            else if (header[j] === 'tagtype') entry.tagType = fieldValue;
            else if (header[j] === 'value') entry.value = fieldValue;
        }
        entries.push(entry);
    }

    var data = {
        name: name || 'Imported Recipe',
        description: desc || '',
        entries: entries
    };

    var validation = _validateRecipeData(data);
    if (!validation.valid) throw new Error(validation.error);

    var id = 'r_' + crypto.randomBytes(6).toString('hex');
    data.createdAt = new Date().toISOString();
    data.updatedAt = new Date().toISOString();

    data.id = id;
    return runtime.project.setProjectData(runtime.project.ProjectDataCmdType.SetRecipe, data).then(function() {
        return { id: id, name: data.name, entriesCount: entries.length };
    });
}

function _saveRecipeType(data, res) {
    if (!data) {
        res.status(400).json({ error: 'Missing recipe type data in request body' });
        return;
    }
    if (data.typeId) {
        res.status(400).json({ error: 'Recipe type must not have typeId' });
        return;
    }

    const validation = _validateRecipeData(data);
    if (!validation.valid) {
        runtime.logger.error("Invalid recipe type data: " + validation.error);
        res.status(400).json({ error: validation.error });
        return;
    }

    var id = data.id || 'r_' + crypto.randomBytes(6).toString('hex');
    data.id = id;
    (data.entries || []).forEach(function(entry) {
        entry.id = entry.id || 'e_' + crypto.randomBytes(4).toString('hex');
    });
    data.createdAt = data.createdAt || new Date().toISOString();
    data.updatedAt = new Date().toISOString();

    _handlePromise(runtime.project.setProjectData(runtime.project.ProjectDataCmdType.SetRecipe, data), res, function() {
        res.json({ id: id });
    }, 'setType');
}

function _saveRecipeInstance(data, res) {
    if (!data) {
        res.status(400).json({ error: 'Missing recipe instance data in request body' });
        return;
    }
    if (!data.typeId) {
        res.status(400).json({ error: 'Missing typeId for recipe instance' });
        return;
    }

    const validation = _validateRecipeData(data);
    if (!validation.valid) {
        runtime.logger.error("Invalid recipe instance data: " + validation.error);
        res.status(400).json({ error: validation.error });
        return;
    }

    var id = data.id || 'r_' + crypto.randomBytes(6).toString('hex');
    data.id = id;
    (data.entries || []).forEach(function(entry) {
        entry.id = entry.id || 'e_' + crypto.randomBytes(4).toString('hex');
    });
    data.createdAt = data.createdAt || new Date().toISOString();
    data.updatedAt = new Date().toISOString();

    _handlePromise(runtime.recipeStorage.setRecipeData(id, data), res, function() {
        res.json({ id: id });
    }, 'setInstance');
}

function _getRecipeData(id) {
    const type = runtime.project.getRecipe ? runtime.project.getRecipe(id) : null;
    if (type) {
        return Promise.resolve(type);
    }
    return _getRecipeInstance(id);
}

function _getRecipeInstance(id) {
    return runtime.recipeStorage.getRecipeData(id).then(data => recipeUtils.mergeInstanceWithTemplate(runtime, data));
}

function _deleteRecipeData(id) {
    const type = runtime.project.getRecipe ? runtime.project.getRecipe(id) : null;
    if (!type) {
        return runtime.recipeStorage.deleteRecipeData(id);
    }

    return _deleteRecipeType(id);
}

function _deleteRecipeType(id) {
    const type = runtime.project.getRecipe ? runtime.project.getRecipe(id) : null;
    if (!type) {
        return Promise.resolve({ changes: 0 });
    }

    return runtime.project.setProjectData(runtime.project.ProjectDataCmdType.DelRecipe, { id: id }).then(function() {
        return runtime.recipeStorage.deleteAllRecipesByType(id).then(function(instanceResult) {
            return { changes: 1 + (instanceResult.changes || 0) };
        });
    });
}

function _authorizeRecipeTypeForData(data, auth, res, operation) {
    if (auth.isAdmin) {
        return true;
    }
    if (!data || !data.typeId) {
        res.status(400).json({ error: 'Missing recipe type reference' });
        _logRecipeAuthorizationFailure(operation, 'missing recipe type reference');
        return false;
    }

    const recipeType = runtime.project.getRecipe ? runtime.project.getRecipe(data.typeId) : null;
    if (!recipeType) {
        res.status(404).json({ error: 'Recipe type not found' });
        _logRecipeAuthorizationFailure(operation, 'recipe type not found');
        return false;
    }

    if (!_isRecipeTypeOperationAllowed(recipeType, auth.permission)) {
        res.status(401).json({error:"unauthorized_error", message: "Unauthorized!"});
        _logRecipeAuthorizationFailure(operation, 'unauthorized by recipe type permission');
        return false;
    }

    return true;
}

function _logRecipeAuthorizationFailure(operation, reason) {
    runtime.logger.error("api recipes " + operation + ": " + reason);
}

function _isRecipeTypeOperationAllowed(recipeType, permission) {
    if (!runtime.checkPermission) {
        return true;
    }

    const result = runtime.checkPermission(permission, recipeType, false, true);
    return !!(result && result.enabled);
}

function _isRecipeTypeVisible(recipeType, auth) {
    if (!recipeType || !auth.secureEnabled || auth.isAdmin || !runtime.checkPermission) {
        return true;
    }
    const result = runtime.checkPermission(auth.permission, recipeType, false, true);
    return !!(result && result.show);
}

function _getAuthContext(req) {
    const secureEnabled = !!runtime.settings?.secureEnabled;
    if (!secureEnabled) {
        return {
            secureEnabled: false,
            isGuest: false,
            isAdmin: true
        };
    }

    const permission = checkGroupsFnc(req);
    return {
        secureEnabled: true,
        permission: permission,
        isGuest: authJwt.isGuestUser(req.userId, req.userGroups),
        isAdmin: authJwt.haveAdminPermission(permission)
    };
}

// ─── CSV Helpers ──────────────────────────────────────────────────────────────

/**
 * Parse a single CSV line following RFC 4180 rules.
 * Handles quoted fields, escaped double-quotes (""), and commas inside quoted fields.
 */
function _parseCSVLine(line) {
    if (!line) return [''];

    var result = [];
    var current = '';
    var inQuotes = false;

    for (var i = 0; i < line.length; i++) {
        var ch = line[i];
        if (inQuotes) {
            if (ch === '"') {
                if (i + 1 < line.length && line[i + 1] === '"') {
                    current += '"';
                    i++;
                } else {
                    inQuotes = false;
                }
            } else {
                current += ch;
            }
        } else {
            if (ch === '"') {
                inQuotes = true;
            } else if (ch === ',') {
                result.push(current.trim());
                current = '';
            } else {
                current += ch;
            }
        }
    }
    result.push(current.trim());
    return result;
}

function _quoteCSVField(field) {
    if (field === null || field === undefined) return '';
    var str = String(field);
    // Neutralize Excel formula injection (CSV cells interpreted as formulas)
    if (/^[=+\-@]/.test(str)) {
        str = "'" + str;
    }
    return '"' + str.replace(/"/g, '""') + '"';
}

// ─── Promise Wrapper ─────────────────────────────────────────────────────────

function _handlePromise(promise, res, onSuccess, label) {
    promise.then(function(result) {
        if (typeof onSuccess === 'function') {
            onSuccess(result);
        } else {
            res.json(result);
        }
    }).catch(function(err) {
        runtime.logger.error('recipe-storage ' + label + ' error: ' + err);
        if (!res.headersSent) {
            res.status(500).json({ error: err.message });
        }
    });
}
