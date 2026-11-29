'use strict';

/**
 * 定时计划的纯计算：5 段 cron 解析与下一次运行时间。
 * 只支持 `*`、列表、范围、步长；不做 L/W 等扩展。所有时间均为本地时区。
 */

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dayOfMonth', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dayOfWeek', min: 0, max: 7 },
];

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const SCHEDULE_TYPES = ['once', 'daily', 'weekly', 'interval', 'cron'];

function expandField(text, { min, max }, allowSundayAlias = false) {
  const values = new Set();
  const parts = String(text || '').split(',');
  if (parts.length === 0 || parts.some((part) => !part.trim())) {
    throw new Error('cron 字段为空');
  }
  for (const part of parts) {
    const [rangePart, stepPart, ...rest] = part.split('/');
    if (rest.length > 0) throw new Error('cron 步长格式不对');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step <= 0) throw new Error('cron 步长必须是正整数');

    let lo;
    let hi;
    if (rangePart === '*') {
      lo = min;
      hi = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-').map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b)) throw new Error('cron 范围格式不对');
      lo = a;
      hi = b;
    } else {
      const value = Number(rangePart);
      if (!Number.isInteger(value)) throw new Error('cron 数值格式不对');
      lo = value;
      hi = stepPart === undefined ? value : max;
    }
    if (lo < min || hi > max || lo > hi) throw new Error('cron 数值超出范围');
    for (let value = lo; value <= hi; value += step) {
      values.add(allowSundayAlias && value === 7 ? 0 : value);
    }
  }
  return values;
}

function parseCron(expression) {
  const text = String(expression || '').trim();
  const parts = text.split(/\s+/);
  if (parts.length !== 5) throw new Error('cron 需要 5 段：分 时 日 月 周');
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
  return {
    expression: text,
    minutes: expandField(minute, FIELDS[0]),
    hours: expandField(hour, FIELDS[1]),
    daysOfMonth: expandField(dayOfMonth, FIELDS[2]),
    months: expandField(month, FIELDS[3]),
    daysOfWeek: expandField(dayOfWeek, FIELDS[4], true),
    domRestricted: dayOfMonth !== '*',
    dowRestricted: dayOfWeek !== '*',
  };
}

function matchesDay(parsed, date) {
  const dom = parsed.daysOfMonth.has(date.getDate());
  const dow = parsed.daysOfWeek.has(date.getDay());
  if (parsed.domRestricted && parsed.dowRestricted) return dom || dow;
  if (parsed.domRestricted) return dom;
  if (parsed.dowRestricted) return dow;
  return true;
}

/** 返回严格晚于 fromMs 的下一次 cron 时间；找不到返回 0。 */
function nextCronTime(parsedOrExpression, fromMs = Date.now()) {
  const parsed =
    typeof parsedOrExpression === 'string' ? parseCron(parsedOrExpression) : parsedOrExpression;
  const start = new Date(Number(fromMs) || Date.now());
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  const limit = start.getTime() + 366 * 24 * 60 * 60 * 1000;
  const cursor = new Date(start.getTime());
  while (cursor.getTime() <= limit) {
    if (
      parsed.months.has(cursor.getMonth() + 1) &&
      parsed.hours.has(cursor.getHours()) &&
      parsed.minutes.has(cursor.getMinutes()) &&
      matchesDay(parsed, cursor)
    ) {
      return cursor.getTime();
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return 0;
}

function parseTimeOfDay(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  if (!match) throw new Error('时间格式应为 HH:MM');
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function atLocalTime(date, hour, minute) {
  const result = new Date(date.getTime());
  result.setHours(hour, minute, 0, 0);
  return result;
}

function nextDailyTime(time, fromMs) {
  const { hour, minute } = parseTimeOfDay(time);
  const from = new Date(Number(fromMs) || Date.now());
  let candidate = atLocalTime(from, hour, minute);
  if (candidate.getTime() <= from.getTime()) {
    candidate = new Date(candidate.getTime() + 24 * 60 * 60 * 1000);
  }
  return candidate.getTime();
}

function nextWeeklyTime(weekday, time, fromMs) {
  const day = Number(weekday);
  if (!Number.isInteger(day) || day < 0 || day > 6) throw new Error('星期取值应为 0-6');
  const { hour, minute } = parseTimeOfDay(time);
  const from = new Date(Number(fromMs) || Date.now());
  let candidate = atLocalTime(from, hour, minute);
  let delta = (day - from.getDay() + 7) % 7;
  if (delta === 0 && candidate.getTime() <= from.getTime()) delta = 7;
  candidate = new Date(candidate.getTime() + delta * 24 * 60 * 60 * 1000);
  return candidate.getTime();
}

/** 根据计划配置计算下一次运行时间；已过期/无效返回 0。 */
function nextRunTime(schedule, fromMs = Date.now()) {
  const from = Number(fromMs) || Date.now();
  const type = schedule?.type;
  if (type === 'once') {
    const runAt = Number(schedule.runAt) || 0;
    return runAt > from ? runAt : 0;
  }
  if (type === 'interval') {
    const minutes = Number(schedule.intervalMinutes);
    if (!Number.isInteger(minutes) || minutes <= 0) throw new Error('间隔必须是正整数分钟');
    return from + minutes * 60 * 1000;
  }
  if (type === 'daily') return nextDailyTime(schedule.time, from);
  if (type === 'weekly') return nextWeeklyTime(schedule.weekday, schedule.time, from);
  if (type === 'cron') return nextCronTime(parseCron(schedule.cron), from);
  throw new Error('未知的定时类型');
}

function describeSchedule(schedule) {
  const type = schedule?.type;
  if (type === 'once') return `一次 · ${new Date(Number(schedule.runAt)).toLocaleString('zh-CN')}`;
  if (type === 'daily') return `每天 ${schedule.time}`;
  if (type === 'weekly') {
    const day = Number(schedule.weekday);
    return `每${WEEKDAY_LABELS[day] || '周'} ${schedule.time}`;
  }
  if (type === 'interval') {
    const minutes = Number(schedule.intervalMinutes) || 0;
    if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
    return `每 ${minutes} 分钟`;
  }
  if (type === 'cron') return `cron · ${schedule.cron}`;
  return '未知频率';
}

module.exports = {
  SCHEDULE_TYPES,
  parseCron,
  nextCronTime,
  nextRunTime,
  describeSchedule,
  WEEKDAY_LABELS,
};
