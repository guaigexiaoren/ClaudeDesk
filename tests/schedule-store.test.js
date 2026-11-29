'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ScheduleStore } = require('../electron/schedule-store');

const NOW = new Date(2026, 0, 5, 10, 0, 0).getTime();

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudedesk-schedule-'));
  return { dir, store: new ScheduleStore({ dir }) };
}

test('保存每天计划并计算下一次运行时间', () => {
  const { dir, store } = tempStore();
  try {
    const schedule = store.save(
      { name: ' 早报 ', prompt: '整理今天的新闻', type: 'daily', time: '09:30' },
      NOW
    );
    assert.equal(schedule.name, '早报');
    assert.equal(schedule.permissionMode, 'auto');
    assert.equal(schedule.enabled, true);
    assert.equal(schedule.nextRunAt, new Date(2026, 0, 6, 9, 30, 0).getTime());
    assert.match(schedule.summary, /每天 09:30/);
    assert.equal(store.list().length, 1);
    assert.ok(fs.existsSync(path.join(dir, 'schedules.json')));
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes('.tmp')),
      []
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('编辑保留 id 和创建时间，重新计算 nextRunAt', () => {
  const { dir, store } = tempStore();
  try {
    const first = store.save(
      { name: 'A', prompt: 'do', type: 'daily', time: '09:00' },
      NOW
    );
    const edited = store.save({ ...first, name: 'B', time: '11:00' }, NOW + 1000);
    assert.equal(edited.id, first.id);
    assert.equal(edited.createdAt, first.createdAt);
    assert.equal(edited.name, 'B');
    assert.equal(edited.nextRunAt, new Date(2026, 0, 5, 11, 0, 0).getTime());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('校验必填项、时间、cron 和类型', () => {
  const { dir, store } = tempStore();
  try {
    assert.throws(() => store.save({ prompt: 'x', type: 'daily', time: '09:00' }, NOW), /名称/);
    assert.throws(() => store.save({ name: 'x', type: 'daily', time: '09:00' }, NOW), /提示词/);
    assert.throws(() => store.save({ name: 'x', prompt: 'p', type: 'nope' }, NOW), /频率/);
    assert.throws(
      () => store.save({ name: 'x', prompt: 'p', type: 'daily', time: '9:00' }, NOW),
      /HH:MM/
    );
    assert.throws(
      () => store.save({ name: 'x', prompt: 'p', type: 'cron', cron: '* * *' }, NOW),
      /5 段/
    );
    assert.throws(
      () =>
        store.save(
          { name: 'x', prompt: 'p', type: 'interval', intervalMinutes: 0 },
          NOW
        ),
      /间隔/
    );
    assert.throws(
      () =>
        store.save(
          { name: 'x', prompt: 'p', type: 'once', runAt: NOW - 1000 },
          NOW
        ),
      /时间已过/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('未知权限模式回退为替我审批', () => {
  const { dir, store } = tempStore();
  try {
    const schedule = store.save(
      {
        name: 'x',
        prompt: 'p',
        type: 'daily',
        time: '09:00',
        permissionMode: 'whatever',
      },
      NOW
    );
    assert.equal(schedule.permissionMode, 'auto');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('暂停后 nextRunAt 清零，重新开启恢复计算', () => {
  const { dir, store } = tempStore();
  try {
    const schedule = store.save(
      { name: 'x', prompt: 'p', type: 'daily', time: '09:00' },
      NOW
    );
    const paused = store.toggle(schedule.id, false, NOW);
    assert.equal(paused.enabled, false);
    assert.equal(paused.nextRunAt, 0);

    const resumed = store.toggle(schedule.id, true, NOW);
    assert.equal(resumed.enabled, true);
    assert.ok(resumed.nextRunAt > NOW);

    const once = store.save(
      {
        name: 'once',
        prompt: 'p',
        type: 'once',
        runAt: NOW - 1000,
        enabled: false,
      },
      NOW
    );
    const expired = store.toggle(once.id, true, NOW);
    assert.equal(expired.enabled, false, '过期的一次性计划不能重新开启');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('删除计划同时删除运行记录', () => {
  const { dir, store } = tempStore();
  try {
    const schedule = store.save(
      { name: 'x', prompt: 'p', type: 'daily', time: '09:00' },
      NOW
    );
    store.addRun({ scheduleId: schedule.id, scheduleName: 'x', status: 'success' });
    assert.equal(store.listRuns({ scheduleId: schedule.id }).length, 1);
    assert.equal(store.remove(schedule.id), true);
    assert.equal(store.list().length, 0);
    assert.equal(store.listRuns().length, 0);
    assert.equal(store.remove('missing'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('运行记录按时间倒序，可更新状态', () => {
  const { dir, store } = tempStore();
  try {
    const first = store.addRun({ scheduleId: 'a', status: 'running', startedAt: NOW });
    const second = store.addRun({ scheduleId: 'a', status: 'running', startedAt: NOW + 1 });
    const runs = store.listRuns({ scheduleId: 'a' });
    assert.equal(runs[0].id, second.id);
    assert.equal(runs[1].id, first.id);

    const updated = store.updateRun(first.id, { status: 'success', durationMs: 500 });
    assert.equal(updated.status, 'success');
    assert.equal(updated.durationMs, 500);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('重启时把运行中的记录标为中断，并持久化到磁盘', () => {
  const { dir, store } = tempStore();
  try {
    const run = store.addRun({ scheduleId: 'a', status: 'running', startedAt: NOW - 5000 });
    store.markInterrupted(NOW);
    const reloaded = new ScheduleStore({ dir });
    const saved = reloaded.listRuns().find((item) => item.id === run.id);
    assert.equal(saved.status, 'interrupted');
    assert.equal(saved.finishedAt, NOW);
    assert.equal(saved.durationMs, 5000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
