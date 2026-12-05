'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { buildContextRing, buildContextTip, formatTokenShort } = require('../renderer/context-budget');

test('无数据或上限无效时返回 null', () => {
  assert.equal(buildContextRing(null), null);
  assert.equal(buildContextRing(undefined), null);
  assert.equal(buildContextRing({}), null);
  assert.equal(buildContextRing({ maxTokens: 0, totalTokens: 10 }), null);
  assert.equal(buildContextRing({ maxTokens: 'bad', totalTokens: 10 }), null);
});

test('按分类分桶并计算占比与偏移', () => {
  const result = buildContextRing({
    maxTokens: 200000,
    totalTokens: 100000,
    percentage: 50,
    categories: [
      { id: 'system_prompt', name: 'System prompt', tokens: 8000, kind: 'used' },
      { id: 'system_tools', name: 'System tools', tokens: 12000, kind: 'used' },
      { id: 'memory_files', name: 'Memory files', tokens: 5000, kind: 'used' },
      { id: 'messages', name: 'Messages', tokens: 70000, kind: 'used' },
      { id: 'autocompact_buffer', name: 'Buffer', tokens: 5000, kind: 'buffer' },
      { id: 'free_space', name: 'Free space', tokens: 100000, kind: 'free' },
    ],
  });
  assert.equal(result.percent, 50);
  assert.deepEqual(
    result.segments.map((segment) => segment.id),
    ['system', 'tools', 'memory', 'messages', 'buffer']
  );
  assert.deepEqual(
    result.segments.map((segment) => Math.round(segment.percent)),
    [4, 6, 3, 35, 3]
  );
  assert.deepEqual(
    result.segments.map((segment) => Math.round(segment.offset)),
    [0, 4, 10, 13, 48]
  );
  assert.deepEqual(
    result.buckets.map((bucket) => `${bucket.label} ${bucket.share}%`),
    ['系统 8%', '工具 12%', '记忆 5%', '对话 70%', '预留 5%']
  );
  assert.ok(result.tooltip.includes('上下文 50% · 100K / 200K'));
});

test('零已用时没有分段', () => {
  const result = buildContextRing({ maxTokens: 200000, totalTokens: 0, categories: [] });
  assert.equal(result.percent, 0);
  assert.deepEqual(result.segments, []);
  assert.equal(result.tooltip, '上下文 0% · 0 / 200K');
});

test('超过窗口时百分比保留、圆环截断到 100', () => {
  const result = buildContextRing({
    maxTokens: 200000,
    totalTokens: 220000,
    percentage: 110,
    categories: [{ id: 'messages', name: 'Messages', tokens: 220000, kind: 'used' }],
  });
  assert.equal(Math.round(result.percent), 110);
  assert.equal(result.ringPercent, 100);
  assert.equal(result.segments[0].percent, 100);
});

test('缺少 color 不影响结果；未知 kind 忽略；未知 id 归入其他', () => {
  const result = buildContextRing({
    maxTokens: 100000,
    totalTokens: 30000,
    categories: [
      { id: 'something_new', tokens: 10000, kind: 'used' },
      { id: 'messages', tokens: 20000, kind: 'used' },
      { id: 'whatever', tokens: 5000, kind: 'deferred' },
    ],
  });
  assert.deepEqual(
    result.segments.map((segment) => segment.id),
    ['messages', 'other']
  );
  assert.deepEqual(
    result.segments.map((segment) => segment.colorVar),
    ['--ctx-messages', '--ctx-other']
  );
});

test('没有 id 时按名称回退分桶', () => {
  const result = buildContextRing({
    maxTokens: 100000,
    totalTokens: 3000,
    categories: [
      { name: 'Messages', tokens: 1000, kind: 'used' },
      { name: 'System prompt', tokens: 1000, kind: 'used' },
      { name: 'MCP tools', tokens: 1000, kind: 'used' },
    ],
  });
  assert.deepEqual(
    result.segments.map((segment) => segment.id),
    ['system', 'tools', 'messages']
  );
});

test('分类百分比用最大余数法取整，总和为 100', () => {
  const result = buildContextRing({
    maxTokens: 3000,
    totalTokens: 3000,
    percentage: 100,
    categories: [
      { id: 'system_prompt', tokens: 1000, kind: 'used' },
      { id: 'system_tools', tokens: 1000, kind: 'used' },
      { id: 'memory_files', tokens: 1000, kind: 'used' },
    ],
  });
  const shares = result.buckets.map((bucket) => bucket.share);
  assert.equal(shares.reduce((sum, value) => sum + value, 0), 100);
  assert.deepEqual(shares, [34, 33, 33]);
});

test('free 和 deferred 不生成分段', () => {
  const result = buildContextRing({
    maxTokens: 200000,
    totalTokens: 0,
    categories: [
      { id: 'free_space', tokens: 150000, kind: 'free' },
      { id: 'mcp_tools_deferred', tokens: 50000, kind: 'deferred' },
    ],
  });
  assert.deepEqual(result.segments, []);
});

test('缺少 percentage 时用总量/上限计算', () => {
  const result = buildContextRing({
    maxTokens: 200000,
    totalTokens: 100000,
    categories: [{ id: 'messages', tokens: 100000, kind: 'used' }],
  });
  assert.equal(result.percent, 50);
});

test('悬停提示包含总量和每类数字', () => {
  const ring = buildContextRing({
    maxTokens: 200000,
    totalTokens: 100000,
    percentage: 50,
    categories: [
      { id: 'system_prompt', tokens: 8000, kind: 'used' },
      { id: 'messages', tokens: 92000, kind: 'used' },
    ],
  });
  const tip = buildContextTip(ring);
  assert.equal(tip.head, '上下文 50% · 100K / 200K');
  assert.deepEqual(
    tip.rows.map((row) => `${row.label} ${row.value}`),
    ['系统 8K · 8%', '对话 92K · 92%']
  );
  assert.equal(buildContextTip(null), null);
});

test('formatTokenShort', () => {
  assert.equal(formatTokenShort(999), '999');
  assert.equal(formatTokenShort(84000), '84K');
  assert.equal(formatTokenShort(200000), '200K');
  assert.equal(formatTokenShort(1200000), '1.2M');
  assert.equal(formatTokenShort('bad'), '0');
});
