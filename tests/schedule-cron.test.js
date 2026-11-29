'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  parseCron,
  nextCronTime,
  nextRunTime,
  describeSchedule,
} = require('../electron/schedule-cron');

// 2026-01-05 是周一
const MON_10 = new Date(2026, 0, 5, 10, 0, 0).getTime();

test('cron 解析列表、范围和步长', () => {
  const parsed = parseCron('*/15 9-10 1,15 * 1-5');
  assert.deepEqual([...parsed.minutes].sort((a, b) => a - b), [0, 15, 30, 45]);
  assert.deepEqual([...parsed.hours].sort((a, b) => a - b), [9, 10]);
  assert.deepEqual([...parsed.daysOfMonth].sort((a, b) => a - b), [1, 15]);
  assert.equal(parsed.months.size, 12);
  assert.deepEqual([...parsed.daysOfWeek].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
});

test('cron 拒绝段数错误和越界值', () => {
  assert.throws(() => parseCron('* * * *'), /5 段/);
  assert.throws(() => parseCron('60 * * * *'), /超出范围/);
  assert.throws(() => parseCron('* 24 * * *'), /超出范围/);
  assert.throws(() => parseCron('*/0 * * * *'), /正整数/);
});

test('cron 周日 7 等价于 0', () => {
  const parsed = parseCron('0 9 * * 7');
  assert.deepEqual([...parsed.daysOfWeek], [0]);
});

test('nextCronTime 找到下一次工作日 9 点后 15 分钟', () => {
  const next = nextCronTime('*/15 9-10 * * 1-5', new Date(2026, 0, 5, 10, 1, 0).getTime());
  assert.equal(new Date(next).getHours(), 10);
  assert.equal(new Date(next).getMinutes(), 15);
});

test('cron 日和周同时限定时按“或”匹配', () => {
  // 每月 1 号或每周一 0 点，从周一开始应匹配下一个周一
  const next = nextCronTime('0 0 1 * 1', MON_10);
  assert.equal(new Date(next).getDay(), 1);
  assert.equal(next, new Date(2026, 0, 12, 0, 0, 0).getTime());
});

test('nextRunTime 处理一次、每天、每周和间隔', () => {
  assert.equal(
    nextRunTime({ type: 'once', runAt: MON_10 + 60_000 }, MON_10),
    MON_10 + 60_000
  );
  assert.equal(nextRunTime({ type: 'once', runAt: MON_10 }, MON_10), 0);

  assert.equal(
    nextRunTime({ type: 'daily', time: '09:30' }, MON_10),
    new Date(2026, 0, 6, 9, 30, 0).getTime()
  );

  assert.equal(
    nextRunTime({ type: 'weekly', weekday: 1, time: '09:00' }, MON_10),
    new Date(2026, 0, 12, 9, 0, 0).getTime()
  );

  assert.equal(
    nextRunTime({ type: 'interval', intervalMinutes: 30 }, MON_10),
    MON_10 + 30 * 60_000
  );
});

test('describeSchedule 生成中文摘要', () => {
  assert.match(describeSchedule({ type: 'daily', time: '08:00' }), /每天 08:00/);
  assert.match(describeSchedule({ type: 'weekly', weekday: 3, time: '08:00' }), /周三/);
  assert.match(describeSchedule({ type: 'interval', intervalMinutes: 120 }), /2 小时/);
  assert.match(describeSchedule({ type: 'interval', intervalMinutes: 45 }), /45 分钟/);
  assert.match(describeSchedule({ type: 'cron', cron: '0 9 * * *' }), /cron/);
});
