'use strict';

const { randomUUID } = require('node:crypto');
const { nextRunTime, describeSchedule } = require('./schedule-cron');

const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * 本地定时计划调度器：只在 ClaudeDesk 进程存活时运行，不做错过补跑。
 * 通过依赖注入拿到 SessionManager 工厂和供应商运行时，方便单测。
 */
class ScheduleManager {
  constructor({
    store,
    createSessionManager,
    getProviderRuntime = () => ({}),
    notify = null,
    onChanged = null,
    onRunFinished = null,
    now = () => Date.now(),
    intervalMs = DEFAULT_INTERVAL_MS,
    runTimeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  } = {}) {
    this.store = store;
    this.createSessionManager = createSessionManager;
    this.getProviderRuntime = getProviderRuntime;
    this.notify = notify;
    this.onChanged = onChanged;
    this.onRunFinished = onRunFinished;
    this.now = now;
    this.intervalMs = intervalMs;
    this.runTimeoutMs = runTimeoutMs;
    this.timer = null;
    this.currentRun = null;
    this.stopped = false;
  }

  start() {
    this.stopped = false;
    this.store.markInterrupted(this.now());
    const now = this.now();
    // 启动时只把过期计划推到下一次，不补跑停机期间错过的周期。
    for (const schedule of this.store.list()) {
      if (!schedule.enabled) continue;
      if (schedule.nextRunAt && schedule.nextRunAt > now) continue;
      this._advance(schedule, now, false);
    }
    if (!this.timer) {
      this.timer = setInterval(() => this.tick(), this.intervalMs);
      this.timer.unref?.();
    }
    this.tick();
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const current = this.currentRun;
    if (current) {
      this._finishRun('interrupted', { error: '应用退出，运行被中断' });
    }
  }

  status() {
    if (!this.currentRun) return { running: false, current: null };
    return {
      running: true,
      current: {
        scheduleId: this.currentRun.schedule.id,
        scheduleName: this.currentRun.schedule.name,
        startedAt: this.currentRun.startedAt,
      },
    };
  }

  tick(now = this.now()) {
    if (this.stopped) return;
    for (const schedule of this.store.list()) {
      if (!schedule.enabled) continue;
      if (!schedule.nextRunAt || schedule.nextRunAt > now) continue;
      this._advance(schedule, now, true);
    }
  }

  _advance(schedule, now, mayRun) {
    const next = nextRunTime(schedule, now);
    const usable = next && (!schedule.endAt || next <= schedule.endAt) ? next : 0;
    this.store.patch(schedule.id, {
      nextRunAt: usable,
      enabled: usable ? schedule.enabled : false,
      summary: describeSchedule(schedule),
    });
    if (!mayRun || !usable) return;
    if (this.currentRun) {
      this._recordSkipped(schedule, now, '已有定时任务在运行');
      return;
    }
    this._execute(schedule, { manual: false, now });
  }

  runNow(id) {
    const schedule = this.store.get(id);
    if (!schedule) return { ok: false, error: '计划不存在' };
    if (this.currentRun) {
      return { ok: false, error: '已有定时任务在运行，请稍后再试' };
    }
    const run = this._execute(schedule, { manual: true, now: this.now() });
    return { ok: true, run };
  }

  _recordSkipped(schedule, now, reason) {
    const run = this.store.addRun({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      status: 'skipped',
      startedAt: now,
      finishedAt: now,
      notes: [reason],
    });
    this.onChanged?.();
    return run;
  }

  _execute(schedule, { manual, now }) {
    const key = `schedule:${schedule.id}:${randomUUID().slice(0, 8)}`;
    const run = this.store.addRun({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      status: 'running',
      startedAt: now,
    });
    const current = {
      schedule,
      manual,
      key,
      runId: run.id,
      startedAt: now,
      sessionId: '',
      text: '',
      notes: [],
      finished: false,
      manager: null,
      timeoutTimer: null,
      idleTimer: null,
    };
    this.currentRun = current;

    let manager;
    try {
      manager = this.createSessionManager();
    } catch (error) {
      this._finishRun('error', { error: error?.message || String(error) });
      return run;
    }
    current.manager = manager;

    manager.on('state', (state) => {
      if (!this._isCurrent(current)) return;
      if (state?.sessionId) {
        current.sessionId = state.sessionId;
        this.store.updateRun(run.id, { sessionId: state.sessionId });
      }
      if (state?.status === 'idle') {
        // result 通常先到；给一个很短的宽限期，避免把正常结果误判为“无结果结束”
        clearTimeout(current.idleTimer);
        current.idleTimer = setTimeout(() => {
          if (this._isCurrent(current) && !current.finished) {
            this._finishRun('success', { summary: current.text });
          }
        }, 1000);
      }
    });
    manager.on('message', (message) => {
      if (!this._isCurrent(current)) return;
      if (message?.type === 'system' && message.subtype === 'init' && message.session_id) {
        current.sessionId = message.session_id;
        this.store.updateRun(run.id, { sessionId: message.session_id });
      }
      if (message?.type === 'assistant') {
        const text = (message.message?.content || [])
          .filter((block) => block?.type === 'text')
          .map((block) => block.text)
          .join('');
        if (text) current.text = text.slice(-1200);
      }
      if (message?.type === 'result') {
        clearTimeout(current.idleTimer);
        const failed = Boolean(message.is_error) || message.subtype === 'error';
        this._finishRun(failed ? 'error' : 'success', {
          summary: current.text || message.result || '',
          error: failed ? message.result || '运行失败' : '',
          durationMs: Number(message.duration_ms) || 0,
        });
      }
    });
    manager.on('permission', (request) => {
      if (!this._isCurrent(current)) return;
      current.notes.push(`已拒绝需要确认的操作：${request?.toolName || '工具'}`);
      manager.respondPermission(request.id, 'deny');
    });
    manager.on('question', (request) => {
      if (!this._isCurrent(current)) return;
      current.notes.push('已跳过无人值守时的问题');
      manager.respondQuestion(request.id, { response: '定时任务无人值守，已跳过该问题。' });
    });
    manager.on('plan', (request) => {
      if (!this._isCurrent(current)) return;
      current.notes.push('已跳过无人值守时的计划审批');
      manager.respondPlan(request.id, 'reject', undefined, '定时任务无人值守，已跳过计划审批。');
    });
    manager.on('error', (error) => {
      if (!this._isCurrent(current)) return;
      this._finishRun('error', { error: error?.message || String(error) });
    });

    current.timeoutTimer = setTimeout(() => {
      if (!this._isCurrent(current)) return;
      current.notes.push('运行超时，已中断');
      try {
        manager.interrupt?.();
      } catch {
        /* 忽略 */
      }
      this._finishRun('timeout', { error: '运行超时' });
    }, this.runTimeoutMs);

    const runtime = this.getProviderRuntime() || {};
    Promise.resolve()
      .then(() =>
        manager.start({
          cwd: schedule.cwd || process.env.HOME || process.cwd(),
          model: schedule.model || 'default',
          permissionMode: schedule.permissionMode || 'auto',
          ...runtime,
        })
      )
      .then(() => manager.send(schedule.prompt))
      .catch((error) => {
        if (this._isCurrent(current)) {
          this._finishRun('error', { error: error?.message || String(error) });
        }
      });

    this.onChanged?.();
    return run;
  }

  _isCurrent(current) {
    return this.currentRun === current && !current.finished;
  }

  _finishRun(status, { summary = '', error = '', durationMs = 0 } = {}) {
    const current = this.currentRun;
    if (!current || current.finished) return;
    current.finished = true;
    this.currentRun = null;
    clearTimeout(current.timeoutTimer);
    clearTimeout(current.idleTimer);

    const finishedAt = this.now();
    const duration = durationMs > 0 ? durationMs : Math.max(0, finishedAt - current.startedAt);
    const run = this.store.updateRun(current.runId, {
      status,
      finishedAt,
      durationMs: duration,
      sessionId: current.sessionId,
      summary: String(summary || current.text || '').slice(0, 2000),
      error: String(error || '').slice(0, 2000),
      notes: current.notes,
    });

    try {
      Promise.resolve(current.manager?.close?.()).catch(() => {});
    } catch {
      /* 忽略 */
    }

    this.onChanged?.();
    this.onRunFinished?.(run || { id: current.runId, status });
    if (this.notify) {
      const labels = {
        success: '已完成',
        error: '失败',
        timeout: '超时',
        interrupted: '已中断',
      };
      this.notify(
        `定时计划 · ${current.schedule.name}`,
        `${labels[status] || status}${duration ? ` · 用时 ${Math.round(duration / 1000)} 秒` : ''}`,
        current.schedule.id
      );
    }
  }
}

module.exports = { ScheduleManager };
