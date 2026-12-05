'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { SessionManager } = require('../electron/session');

test('没有 query 时返回 null', async () => {
  const session = new SessionManager();
  assert.equal(await session.getContextUsage(), null);
});

test('query 不支持 getContextUsage 时返回 null', async () => {
  const session = new SessionManager();
  session.query = {};
  assert.equal(await session.getContextUsage(), null);
});

test('透传 summary 模式并返回结果', async () => {
  const session = new SessionManager();
  let received = null;
  session.query = {
    getContextUsage: async (options) => {
      received = options;
      return { totalTokens: 10, maxTokens: 100 };
    },
  };
  const result = await session.getContextUsage();
  assert.deepEqual(received, { detail: 'summary' });
  assert.equal(result.maxTokens, 100);
});

test('调用失败时吞掉异常返回 null', async () => {
  const session = new SessionManager();
  session.query = {
    getContextUsage: async () => {
      throw new Error('unsupported');
    },
  };
  assert.equal(await session.getContextUsage(), null);
});
