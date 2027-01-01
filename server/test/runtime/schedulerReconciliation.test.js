'use strict';

const { EventEmitter } = require('events');
const schedule = require('node-schedule');
const sinon = require('sinon');
const schedulerService = require('../../runtime/scheduler/scheduler-service');

function makeLogger() {
    return { info() {}, warn() {}, error() {} };
}

function schedulerData(devices) {
    const schedules = {};
    for (const device of devices) {
        schedules[device.name] = [{
            id: `event-${device.name}`,
            deviceName: device.name,
            variableId: device.variableId,
            startTime: '23:59',
            endTime: '23:59',
            days: [true, true, true, true, true, true, true]
        }];
    }
    return {
        settings: { devices: devices.map(device => ({ ...device })), deviceActions: [] },
        schedules
    };
}

function makeFixture(initialDevices) {
    const rows = new Map([['scheduler-1', schedulerData(initialDevices)]]);
    const writes = [];
    const project = {
        hmi: { views: [{ items: {
            'scheduler-1': {
                id: 'scheduler-1',
                type: 'svg-ext-own_ctrl-scheduler',
                property: { devices: initialDevices.map(device => ({ ...device })), deviceActions: [] }
            }
        } }] }
    };
    const runtime = {
        project: { getProject: async () => project },
        schedulerStorage: {
            getAllSchedulers: async () => Array.from(rows, ([id, data]) => ({ id, data: structuredClone(data) })),
            getSchedulerData: async id => rows.has(id) ? structuredClone(rows.get(id)) : null,
            setSchedulerData: async (id, data) => {
                rows.set(id, structuredClone(data));
                return { changes: 1 };
            },
            deleteSchedulerData: async id => ({ changes: rows.delete(id) ? 1 : 0 })
        },
        devices: {
            setTagValue: async (id, value) => { writes.push({ id, value }); return true; },
            getDeviceIdFromTag: id => id.split('.')[0],
            getDeviceValue: () => null,
            getDevicesValues: () => ({})
        },
        events: new EventEmitter(),
        io: new EventEmitter(),
        scriptsMgr: { runScript: async () => {} },
        logger: makeLogger()
    };
    return { runtime, rows, writes, project };
}

describe('Scheduler persistence reconciliation', () => {
    let expect;
    let scheduleJobStub;
    let jobs;

    before(async () => {
        const chai = await import('chai');
        expect = chai.expect;
    });

    beforeEach(() => {
        jobs = [];
        scheduleJobStub = sinon.stub(schedule, 'scheduleJob').callsFake(() => {
            const job = { cancel: sinon.spy(() => true) };
            jobs.push(job);
            return job;
        });
    });

    afterEach(() => {
        schedulerService.stopAllSchedulers();
        scheduleJobStub.restore();
    });

    it('drops removed devices and cancels/rebuilds their jobs when the project view is saved', async () => {
        const pump = { name: 'Pump', variableId: 'device.pump' };
        const lamp = { name: 'Lamp', variableId: 'device.lamp' };
        const { runtime, rows, writes, project } = makeFixture([pump, lamp]);
        await schedulerService.init({}, runtime.logger, runtime);
        await schedulerService.loadSchedulers();
        expect(jobs).to.have.length(4);

        project.hmi.views[0].items['scheduler-1'].property.devices = [pump];
        await schedulerService.reconcileProjectSchedulers();

        const persisted = await runtime.schedulerStorage.getSchedulerData('scheduler-1');
        expect(persisted.settings.devices.map(device => device.name)).to.deep.equal(['Pump']);
        expect(Object.keys(persisted.schedules)).to.deep.equal(['Pump']);
        expect(writes).to.deep.include({ id: 'device.lamp', value: 0 });
        expect(jobs.slice(0, 4).every(job => job.cancel.called)).to.equal(true);
        expect(jobs.slice(4).every(job => !job.cancel.called)).to.equal(true);
        expect(jobs).to.have.length(6); // Rebuilt jobs belong only to the remaining device.
        expect(rows.has('scheduler-1')).to.equal(true);
    });

    it('deletes orphaned scheduler data and stops its jobs when the control is removed', async () => {
        const pump = { name: 'Pump', variableId: 'device.pump' };
        const { runtime, rows, writes, project } = makeFixture([pump]);
        await schedulerService.init({}, runtime.logger, runtime);
        await schedulerService.loadSchedulers();
        expect(jobs).to.have.length(2);

        project.hmi.views[0].items = {};
        await schedulerService.reconcileProjectSchedulers();

        expect(await runtime.schedulerStorage.getSchedulerData('scheduler-1')).to.equal(null);
        expect(rows.has('scheduler-1')).to.equal(false);
        expect(writes).to.deep.include({ id: 'device.pump', value: 0 });
        expect(jobs.every(job => job.cancel.called)).to.equal(true);
    });

    it('reconciles orphaned persisted rows before recreating jobs at startup', async () => {
        const pump = { name: 'Pump', variableId: 'device.pump' };
        const { runtime, rows, writes, project } = makeFixture([pump]);
        project.hmi.views[0].items = {};
        await schedulerService.init({}, runtime.logger, runtime);

        await schedulerService.loadSchedulers();

        expect(rows.has('scheduler-1')).to.equal(false);
        expect(writes).to.deep.include({ id: 'device.pump', value: 0 });
        expect(scheduleJobStub.called).to.equal(false);
    });

    it('keeps scheduler devices and schedules when the project device inventory no longer contains them', async () => {
        const pump = { name: 'Pump', variableId: 'device.pump' };
        const { runtime, project } = makeFixture([pump]);
        project.devices = {};
        await schedulerService.init({}, runtime.logger, runtime);

        await schedulerService.reconcileProjectSchedulers();

        const persisted = await runtime.schedulerStorage.getSchedulerData('scheduler-1');
        expect(persisted.settings.devices).to.deep.equal([pump]);
        expect(persisted.schedules.Pump).to.have.length(1);
    });
});

describe('Scheduler overnight timers', () => {
    let expect;
    let clock;

    before(async () => {
        const chai = await import('chai');
        expect = chai.expect;
    });

    afterEach(() => {
        schedulerService.stopAllSchedulers();
        clock.restore();
    });

    async function start(now, settings = {}) {
        clock = sinon.useFakeTimers({ now });
        const { runtime, rows, writes } = makeFixture([{ name: 'Pump', variableId: 'device.pump' }]);
        const data = rows.get('scheduler-1');
        Object.assign(data.schedules.Pump[0], {
            days: [false, true, false, false, false, false, false],
            startTime: '22:00',
            endTime: '06:00',
            ...settings
        });
        const active = [];
        runtime.io.on('scheduler:event-active', event => active.push(event.active));
        await schedulerService.init({}, runtime.logger, runtime);
        await schedulerService.updateScheduler('scheduler-1', data);
        return { runtime, rows, writes, active };
    }

    it('turns off on Tuesday morning for a Monday night timer', async () => {
        const { writes, active } = await start(new Date(2026, 11, 21, 21, 59));
        await clock.tickAsync(60 * 1000);
        expect(writes.at(-1).value).to.equal(1);
        await clock.tickAsync(8 * 60 * 60 * 1000);
        expect(writes.map(write => write.value)).to.deep.equal([0, 1, 0]);
        expect(active).to.deep.equal([false, true, false]);
    });

    it('ignores the morning before the selected night', async () => {
        const { writes, active } = await start(new Date(2026, 11, 21, 5));
        await clock.tickAsync(60 * 60 * 1000);
        expect(writes.map(write => write.value)).to.deep.equal([0]);
        expect(active).to.deep.equal([false]);
    });

    it('restores and enforces an overnight timer after midnight', async () => {
        const { runtime, writes, active } = await start(new Date(2026, 11, 22, 5));
        expect(active).to.deep.equal([true]);
        await clock.tickAsync(2000);
        runtime.events.emit('tag-value:changed', { id: 'device.pump', value: 0 });
        await clock.tickAsync(1);
        expect(writes.map(write => write.value)).to.deep.equal([1, 1]);
    });

    it('removes a one-time Saturday timer after it ends on Sunday', async () => {
        const { rows, writes } = await start(new Date(2026, 11, 19, 22), {
            days: [false, false, false, false, false, false, true],
            recurring: false
        });
        await clock.tickAsync(8 * 60 * 60 * 1000);
        expect(writes.map(write => write.value)).to.deep.equal([1, 0]);
        expect(rows.get('scheduler-1').schedules.Pump).to.be.empty;
    });

    it('ends a December 31 timer on January 1 only', async () => {
        const { writes, active } = await start(new Date(2027, 0, 1, 5), {
            monthMode: true,
            months: Array.from({ length: 12 }, (_, month) => month === 11),
            daysOfMonth: Array.from({ length: 31 }, (_, day) => day === 30)
        });
        await clock.tickAsync(25 * 60 * 60 * 1000);
        expect(writes.map(write => write.value)).to.deep.equal([1, 0]);
        expect(active).to.deep.equal([true, false]);
    });
});
