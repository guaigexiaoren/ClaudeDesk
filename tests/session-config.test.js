'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  DEFAULT_AUTO_COMPACT_WINDOW,
  EFFORT_LEVELS,
  normalizeEffortLevel,
  normalizeAutoCompactWindow,
  normalizeSessionPrefs,
} = require('../electron/session-config');

test('思考强度只接受 SDK 支持的档位', () => {
  for (const level of EFFORT_LEVELS) assert.equal(normalizeEffortLevel(level), level);
  assert.equal(normalizeEffortLevel('ultra'), '');
  assert.equal(normalizeEffortLevel(undefined), '');
});

test('自动压缩窗口限制在 100K 到 1M', () => {
  assert.equal(normalizeAutoCompactWindow(200_000), 200_000);
  assert.equal(normalizeAutoCompactWindow(50_000), 100_000);
  assert.equal(normalizeAutoCompactWindow(2_000_000), 1_000_000);
  assert.equal(normalizeAutoCompactWindow('bad'), DEFAULT_AUTO_COMPACT_WINDOW);
});

test('会话偏好归一化', () => {
  assert.deepEqual(normalizeSessionPrefs({}), {
    model: 'default',
    effortLevel: '',
    autoCompactWindow: DEFAULT_AUTO_COMPACT_WINDOW,
  });
  assert.deepEqual(
    normalizeSessionPrefs({
      model: 'deepseek-flash',
      effortLevel: 'high',
      autoCompactWindow: 400_000,
    }),
    { model: 'deepseek-flash', effortLevel: 'high', autoCompactWindow: 400_000 }
  );
});
