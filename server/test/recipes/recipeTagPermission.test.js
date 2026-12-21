'use strict';

/**
 * Tag permission in the recipes: the download (write) and upload (read) run with the user that
 * started them (API runAsUser), the not authorized entries fail with an explicit error and
 * never reach the device; the other entries are executed.
 */

const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const sinon = require('sinon');
const recipeService = require('../../runtime/recipes/recipe-service');
const recipesApi = require('../../api/recipes');
const tagPermission = require('../../runtime/devices/tag-permission');

const VIEWER = 1;
const OPERATOR = 2;

function configurePermissions() {
    tagPermission.init({ settings: { secureEnabled: true, userRole: false } });
    // t2 (Pressure): read and write only Operator
    tagPermission.rebuild({ dev: { id: 'dev', tags: {
        t1: { id: 't1' },
        t2: { id: 't2', permission: (OPERATOR << 8) | OPERATOR },
        t3: { id: 't3' }
    } } });
}

function resetPermissions() {
    tagPermission.rebuild({});
    tagPermission.init(undefined);
}

describe('recipes tag permission', function () {
    let sandbox;

    afterEach(function () {
        sandbox?.restore();
        resetPermissions();
    });

    describe('recipe service', function () {
        let runtime;

        beforeEach(function () {
            sandbox = sinon.createSandbox();
            runtime = {
                recipeStorage: {
                    getRecipeData: sandbox.stub().resolves({
                        id: 'r_perm',
                        name: 'Perm',
                        entries: [
                            { id: 'e_001', tagId: 't1', tagName: 'Temp', tagType: 'int', value: '1' },
                            { id: 'e_002', tagId: 't2', tagName: 'Pressure', tagType: 'int', value: '2' },
                            { id: 'e_003', tagId: 't3', tagName: 'Valve', tagType: 'int', value: '3' }
                        ]
                    }),
                    setRecipeData: sandbox.stub().resolves({ changes: 1 })
                },
                devices: {
                    setTagValue: sandbox.stub().resolves(true),
                    getTagValue: sandbox.stub().resolves(42)
                },
                io: { emit: sandbox.spy() }
            };
            recipeService.init(null, null, runtime);
            configurePermissions();
        });

        function completeEvent(name) {
            return runtime.io.emit.getCalls().find(call => call.args[0] === name)?.args[1];
        }

        it('download: the not writable entry fails and is not written', async function () {
            await tagPermission.runAsUser(VIEWER, () => recipeService.downloadRecipe('r_perm'));
            assert.deepEqual(runtime.devices.setTagValue.getCalls().map(call => call.args[0]), ['t1', 't3']);
            const complete = completeEvent('recipe:download-complete');
            assert.equal(complete.successCount, 2);
            assert.equal(complete.errorCount, 1);
            assert.equal(complete.errors[0].entryId, 'e_002');
            assert.equal(complete.errors[0].error, 'Write not authorized for tag Pressure');
        });

        it('upload: the not readable entry fails and is not read', async function () {
            await tagPermission.runAsUser(VIEWER, () => recipeService.uploadRecipe('r_perm'));
            assert.deepEqual(runtime.devices.getTagValue.getCalls().map(call => call.args[0]), ['t1', 't3']);
            const complete = completeEvent('recipe:upload-complete');
            assert.equal(complete.successCount, 2);
            assert.equal(complete.errors[0].error, 'Read not authorized for tag Pressure');
        });

        it('executes all the entries for an authorized user and for the system', async function () {
            await tagPermission.runAsUser(OPERATOR, () => recipeService.downloadRecipe('r_perm'));
            assert.equal(runtime.devices.setTagValue.callCount, 3);
            await recipeService.uploadRecipe('r_perm');
            assert.equal(runtime.devices.getTagValue.callCount, 3);
        });
    });

    describe('recipes API', function () {
        let server;
        let runtime;
        let contexts;

        function post(path, body) {
            return new Promise((resolve, reject) => {
                const data = JSON.stringify(body);
                const req = http.request({
                    host: '127.0.0.1', port: server.address().port, method: 'POST', path,
                    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
                }, (res) => {
                    res.resume();
                    res.on('end', () => resolve(res.statusCode));
                });
                req.on('error', reject);
                req.write(data);
                req.end();
            });
        }

        beforeEach(async function () {
            sandbox = sinon.createSandbox();
            contexts = [];
            // the stub records the user context in which the API starts the recipe
            const recordContext = () => {
                contexts.push(tagPermission.getCurrentContext()?.permission);
                return Promise.resolve();
            };
            runtime = {
                settings: { secureEnabled: true },
                // recipe type without own permission: allowed to the non admin user
                project: { getRecipe: sandbox.stub().returns({ id: 'r_type', name: 'Type', entries: [] }) },
                recipeStorage: {
                    getRecipeData: sandbox.stub().resolves({
                        id: 'r_perm', typeId: 'r_type', name: 'Perm',
                        entries: [{ id: 'e_001', tagId: 't1', tagName: 'T1', tagType: 'int', value: '1' }]
                    })
                },
                recipeService: {
                    isRecipeRunning: sandbox.stub().returns(false),
                    downloadRecipe: sandbox.stub().callsFake(recordContext),
                    uploadRecipe: sandbox.stub().callsFake(recordContext),
                    coerceValue: recipeService.coerceValue
                },
                checkPermission: sandbox.stub().returns({ show: true, enabled: true }),
                logger: { error() { }, info() { } }
            };
            recipesApi.init(runtime, (req, res, next) => {
                req.userId = 'viewer';
                req.userGroups = VIEWER;
                next();
            }, () => VIEWER);
            const app = express();
            app.use(express.json());
            app.use(recipesApi.app());
            server = await new Promise(resolve => {
                const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
            });
        });

        afterEach(async function () {
            await new Promise(resolve => server.close(resolve));
        });

        it('starts download and upload with the user context', async function () {
            configurePermissions();
            assert.equal(await post('/api/recipes/download', { id: 'r_perm' }), 202);
            assert.equal(await post('/api/recipes/upload', { id: 'r_perm' }), 202);
            assert.deepEqual(contexts, [VIEWER, VIEWER]);
        });

        it('without permissions configured starts them as before, without context', async function () {
            assert.equal(await post('/api/recipes/download', { id: 'r_perm' }), 202);
            assert.equal(await post('/api/recipes/upload', { id: 'r_perm' }), 202);
            assert.deepEqual(contexts, [undefined, undefined]);
        });
    });
});
