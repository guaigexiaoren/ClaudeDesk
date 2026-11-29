'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { ScheduleStore } = require('../electron/schedule-store');
const { ScheduleManager } = require('../electron/schedule-manager');

const NOW = new Date(2026, 0, 5, 10, 0, 0).getTime();

class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.started = null;
    this.sent = [];
    this.closed = false;
    this.interrupted = false;
    this.permissions = [];
    this.questions = [];
    this.plans = [];
  }

  async start(options) {
    this.started = options;
  }

  async send(text) {
    this.sent.push(text);
  }

  respondPermission(id, decision) {
    this.permissions.push({ id, decision });
  }

  respondQuestion(id, payload) {
    this.questions.push({ id, payload });
  }

  respondPlan(id, decision, plan, feedback) {
    this.plans.push({ id, decision, plan, feedback });
  }

  async close() {
    this.closed = true;
  }

  async interrupt() {
    this.interrupted = true;
  }
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudedesk-schedule-manager-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ScheduleStore({ dir });
  const created = [];
  const notices = [];
  const finished = [];
  const manager = new ScheduleManager({
    store,
    now: () => NOW,
    createSessionManager: () => {
      const session = new FakeSession();
      created.push(session);
      return session;
    },
    getProviderRuntime: () => ({ envOverrides: { A: '1' }, envUnset: ['B'] }),
    notify: (title, body) => notices.push({ title, body }),
    onRunFinished: (run) => finished.push(run),
    runTimeoutMs: 60_000,
  });
  t.after(() => manager.stop());
  return { store, manager, created, notices, finished };
}

function scheduleDue(store, extra = {}) {
  const schedule = store.save(
    { name: '任务', prompt: '执行任务', type: 'daily', time: '09:00', ...extra },
    NOW
  );
  store.patch(schedule.id, { nextRunAt: NOW - 1000 });
  return schedule;
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test('到期任务启动会话、发送提示词并记录结果', async (t) => {
  const { store, manager, created, notices, finished } = setup(t);
  const schedule = scheduleDue(store);

  manager.tick(NOW);
  assert.equal(created.length, 1);
  const session = created[0];
  await flush();

  assert.equal(session.started.permissionMode, 'auto');
  assert.equal(session.started.envOverrides.A, '1');
  assert.deepEqual(session.sent, ['执行任务']);

  const running = store.listRuns({ scheduleId: schedule.id });
  assert.equal(running[0].status, 'running');

  session.emit('message', { type: 'result', subtype: 'success', duration_ms: 1234 });
  const run = store.listRuns({ scheduleId: schedule.id })[0];
  assert.equal(run.status, 'success');
  assert.equal(run.durationMs, 1234);
  assert.equal(finished.length, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0].title, /任务/);

  const next = store.get(schedule.id);
  assert.ok(next.nextRunAt > NOW, '一次到期后应推进到下一次');
});

test('结果 is_error 记为失败，运行记录带错误摘要', async (t) => {
  const { store, manager, created } = setup(t);
  const schedule = scheduleDue(store);
  manager.tick(NOW);
  await flush();
  const session = created[0];
  session.emit('message', {
    type: 'result',
    subtype: 'error',
    is_error: true,
    result: '额度不足',
  });
  const run = store.listRuns({ scheduleId: schedule.id })[0];
  assert.equal(run.status, 'error');
  assert.equal(run.error, '额度不足');
});

test('无人值守时自动拒绝权限、跳过提问和计划', async (t) => {
  const { store, manager, created } = setup(t);
  const schedule = scheduleDue(store);
  manager.tick(NOW);
  await flush();
  const session = created[0];

  session.emit('permission', { id: 'p1', toolName: 'Bash' });
  session.emit('question', { id: 'q1', questions: [] });
  session.emit('plan', { id: 'l1', plan: '计划' });

  assert.deepEqual(session.permissions, [{ id: 'p1', decision: 'deny' }]);
  assert.equal(session.questions[0].id, 'q1');
  assert.equal(session.plans[0].decision, 'reject');

  session.emit('message', { type: 'result', subtype: 'success' });
  const run = store.listRuns({ scheduleId: schedule.id })[0];
  assert.ok(run.notes.includes('已拒绝需要确认的操作：Bash'));
  assert.ok(run.notes.includes('已跳过无人值守时的问题'));
  assert.ok(run.notes.includes('已跳过无人值守时的计划审批'));
});

test('启动时不补跑停机期间错过的周期', (t) => {
  const { store, manager, created } = setup(t);
  const schedule = store.save(
    {
      name: '过期',
      prompt: 'p',
      type: 'once',
      runAt: NOW - 60_000,
      enabled: false,
    },
    NOW
  );
  store.patch(schedule.id, { enabled: true, nextRunAt: NOW - 1000 });

  manager.start();
  assert.equal(created.length, 0, '启动时不执行已过期任务');
  const saved = store.get(schedule.id);
  assert.equal(saved.nextRunAt, 0);
  assert.equal(saved.enabled, false, '没有下一次的计划自动停用');
});

test('已有任务运行时，其他到期计划记为跳过', async (t) => {
  const { store, manager, created } = setup(t);
  const first = scheduleDue(store, { name: 'A' });
  const second = store.save(
    { name: 'B', prompt: 'p2', type: 'daily', time: '09:00' },
    NOW
  );
  store.patch(second.id, { nextRunAt: NOW - 1000 });

  manager.tick(NOW);
  assert.equal(created.length, 1);
  const runs = store.listRuns();
  assert.equal(runs.filter((run) => run.status === 'running').length, 1);
  const skipped = runs.find((run) => run.scheduleId === second.id);
  assert.equal(skipped.status, 'skipped');
  assert.ok(skipped.notes.includes('已有定时任务在运行'));

  created[0].emit('message', { type: 'result', subtype: 'success' });
  assert.equal(store.listRuns({ scheduleId: first.id })[0].status, 'success');
});

test('立即运行不改变原有下次时间', async (t) => {
  const { store, manager, created } = setup(t);
  const schedule = store.save(
    { name: '手动', prompt: 'p', type: 'daily', time: '09:00', enabled: false },
    NOW
  );
  const before = store.get(schedule.id).nextRunAt;

  const result = manager.runNow(schedule.id);
  assert.equal(result.ok, true);
  await flush();
  assert.equal(created[0].sent[0], 'p');
  assert.equal(store.get(schedule.id).nextRunAt, before);
  assert.equal(manager.status().running, true);

  created[0].emit('message', { type: 'result', subtype: 'success' });
  assert.equal(manager.status().running, false);
});

test('同一时间只能运行一个定时任务', async (t) => {
  const { store, manager, created } = setup(t);
  const schedule = scheduleDue(store);
  manager.tick(NOW);
  await flush();
  const second = manager.runNow(schedule.id);
  assert.equal(second.ok, false);
  assert.match(second.error, /在运行/);
  assert.equal(created.length, 1);
});

test('运行超时会中断并记为超时', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudedesk-schedule-timeout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ScheduleStore({ dir });
  const created = [];
  const manager = new ScheduleManager({
    store,
    now: () => NOW,
    runTimeoutMs: 15,
    createSessionManager: () => {
      const session = new FakeSession();
      created.push(session);
      return session;
    },
  });
  t.after(() => manager.stop());
  const schedule = scheduleDue(store);
  manager.tick(NOW);
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 40));

  const run = store.listRuns({ scheduleId: schedule.id })[0];
  assert.equal(run.status, 'timeout');
  assert.equal(created[0].interrupted, true);
  assert.equal(created[0].closed, true);
});

test('stop 会把运行中的记录标为中断并关闭会话', async (t) => {
  const { store, manager, created } = setup(t);
  const schedule = scheduleDue(store);
  manager.tick(NOW);
  await flush();
  manager.stop();
  const run = store.listRuns({ scheduleId: schedule.id })[0];
  assert.equal(run.status, 'interrupted');
  assert.equal(created[0].closed, true);
  assert.equal(manager.status().running, false);
});
