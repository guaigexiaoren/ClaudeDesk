'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { SCHEDULE_TYPES, nextRunTime, describeSchedule, parseCron } = require('./schedule-cron');

const MAX_NAME = 80;
const MAX_PROMPT = 20_000;
const MAX_CWD = 1_000;
const MAX_MODEL = 120;
const MAX_RUNS = 200;
const PERMISSION_MODES = new Set(['default', 'plan', 'auto', 'bypassPermissions']);

function cleanText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function normalizeSchedule(input = {}, current = null, now = Date.now()) {
  const name = cleanText(input.name, MAX_NAME);
  if (!name) throw new Error('请填写计划名称');
  const prompt = cleanText(input.prompt, MAX_PROMPT);
  if (!prompt) throw new Error('请填写要执行的提示词');
  const type = SCHEDULE_TYPES.includes(input.type) ? input.type : '';
  if (!type) throw new Error('请选择运行频率');

  const schedule = {
    id: typeof input.id === 'string' && input.id ? input.id : current?.id || randomUUID(),
    name,
    prompt,
    type,
    enabled: input.enabled !== false,
    cwd: cleanText(input.cwd, MAX_CWD),
    model: cleanText(input.model, MAX_MODEL) || 'default',
    permissionMode: PERMISSION_MODES.has(input.permissionMode) ? input.permissionMode : 'auto',
    endAt: positiveInt(input.endAt, 0),
    createdAt: Number(current?.createdAt) || now,
    updatedAt: now,
    nextRunAt: 0,
    summary: '',
  };

  if (type === 'once') {
    schedule.runAt = positiveInt(input.runAt, 0);
    if (!schedule.runAt) throw new Error('请选择一次性运行时间');
  } else if (type === 'daily') {
    schedule.time = cleanText(input.time, 5);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time)) throw new Error('时间格式应为 HH:MM');
  } else if (type === 'weekly') {
    schedule.weekday = Number(input.weekday);
    if (!Number.isInteger(schedule.weekday) || schedule.weekday < 0 || schedule.weekday > 6) {
      throw new Error('请选择星期');
    }
    schedule.time = cleanText(input.time, 5);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time)) throw new Error('时间格式应为 HH:MM');
  } else if (type === 'interval') {
    schedule.intervalMinutes = positiveInt(input.intervalMinutes, 0);
    if (!schedule.intervalMinutes || schedule.intervalMinutes > 10_080) {
      throw new Error('间隔应在 1 分钟到 7 天之间');
    }
  } else if (type === 'cron') {
    schedule.cron = cleanText(input.cron, 200);
    parseCron(schedule.cron); // 校验表达式
  }

  if (schedule.enabled) {
    const next = nextRunTime(schedule, now);
    schedule.nextRunAt = next && (!schedule.endAt || next <= schedule.endAt) ? next : 0;
    if (!schedule.nextRunAt) {
      if (type === 'once') throw new Error('一次性运行时间已过，请重新选择');
      schedule.enabled = false;
    }
  }
  schedule.summary = describeSchedule(schedule);
  return schedule;
}

class ScheduleStore {
  constructor({ dir } = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'schedules.json');
    this.data = { schedules: [], runs: [] };
    this._load();
  }

  _load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;
      this.data = {
        schedules: Array.isArray(parsed.schedules) ? parsed.schedules : [],
        runs: Array.isArray(parsed.runs) ? parsed.runs : [],
      };
    } catch {
      /* 文件不存在或损坏 */
    }
  }

  _save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  _clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  list() {
    return this._clone(this.data.schedules);
  }

  get(id) {
    const found = this.data.schedules.find((item) => item.id === id);
    return found ? this._clone(found) : null;
  }

  save(input = {}, now = Date.now()) {
    const current = input.id
      ? this.data.schedules.find((item) => item.id === input.id) || null
      : null;
    const schedule = normalizeSchedule({ ...input, id: input.id || current?.id }, current, now);
    const index = this.data.schedules.findIndex((item) => item.id === schedule.id);
    if (index >= 0) this.data.schedules[index] = schedule;
    else this.data.schedules.push(schedule);
    this._save();
    return this._clone(schedule);
  }

  patch(id, changes = {}) {
    const index = this.data.schedules.findIndex((item) => item.id === id);
    if (index < 0) return null;
    this.data.schedules[index] = { ...this.data.schedules[index], ...changes };
    this._save();
    return this._clone(this.data.schedules[index]);
  }

  toggle(id, enabled, now = Date.now()) {
    const current = this.data.schedules.find((item) => item.id === id);
    if (!current) return null;
    let nextRunAt = 0;
    if (enabled) {
      const next = nextRunTime(current, now);
      nextRunAt = next && (!current.endAt || next <= current.endAt) ? next : 0;
    }
    // 一次性计划已过期时没有下一次，不允许重新开启
    return this.patch(id, {
      enabled: Boolean(enabled) && Boolean(nextRunAt),
      nextRunAt,
      updatedAt: now,
    });
  }

  remove(id) {
    const before = this.data.schedules.length;
    this.data.schedules = this.data.schedules.filter((item) => item.id !== id);
    this.data.runs = this.data.runs.filter((run) => run.scheduleId !== id);
    if (this.data.schedules.length === before) return false;
    this._save();
    return true;
  }

  addRun(run = {}) {
    const entry = {
      id: randomUUID(),
      scheduleId: String(run.scheduleId || ''),
      scheduleName: String(run.scheduleName || ''),
      status: String(run.status || 'running'),
      startedAt: Number(run.startedAt) || Date.now(),
      finishedAt: Number(run.finishedAt) || 0,
      durationMs: Number(run.durationMs) || 0,
      sessionId: String(run.sessionId || ''),
      summary: String(run.summary || '').slice(0, 2000),
      error: String(run.error || '').slice(0, 2000),
      notes: Array.isArray(run.notes) ? run.notes.slice(0, 20) : [],
    };
    this.data.runs.unshift(entry);
    if (this.data.runs.length > MAX_RUNS) this.data.runs.length = MAX_RUNS;
    this._save();
    return this._clone(entry);
  }

  updateRun(id, patch = {}) {
    const run = this.data.runs.find((item) => item.id === id);
    if (!run) return null;
    Object.assign(run, patch);
    this._save();
    return this._clone(run);
  }

  listRuns({ scheduleId = '', limit = 50 } = {}) {
    const list = scheduleId
      ? this.data.runs.filter((run) => run.scheduleId === scheduleId)
      : this.data.runs;
    return this._clone(list.slice(0, Math.max(1, Math.min(200, Number(limit) || 50))));
  }

  /** 应用重启时把上次未收尾的运行标成中断，避免一直显示“运行中”。 */
  markInterrupted(now = Date.now()) {
    let changed = false;
    for (const run of this.data.runs) {
      if (run.status !== 'running') continue;
      run.status = 'interrupted';
      run.finishedAt = now;
      run.durationMs = Math.max(0, now - (Number(run.startedAt) || now));
      run.error = run.error || '应用退出，运行被中断';
      changed = true;
    }
    if (changed) this._save();
  }
}

module.exports = { ScheduleStore, normalizeSchedule, PERMISSION_MODES };
