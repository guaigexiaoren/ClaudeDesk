'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ExpertStore } = require('../electron/expert-store');

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudedesk-expert-'));
  return { dir, store: new ExpertStore({ dir }) };
}

test('保存和更新专家预设', () => {
  const { dir, store } = tempStore();
  try {
    const expert = store.save({
      name: '审查员',
      prompt: '严格检查边界条件',
      model: 'deepseek-flash',
      permissionMode: 'plan',
      skills: ['review', 'test'],
    });
    assert.ok(expert.id);
    assert.equal(store.list().length, 1);
    const updated = store.save({ ...expert, name: '高级审查员' });
    assert.equal(updated.id, expert.id);
    assert.equal(store.get(expert.id).name, '高级审查员');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('校验名称、提示词和权限模式', () => {
  const { dir, store } = tempStore();
  try {
    assert.throws(() => store.save({ prompt: 'x' }), /名称/);
    assert.throws(() => store.save({ name: 'x' }), /提示词/);
    const expert = store.save({
      name: 'x',
      prompt: 'p',
      permissionMode: 'unknown',
    });
    assert.equal(expert.permissionMode, 'auto');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('删除专家并持久化', () => {
  const { dir, store } = tempStore();
  try {
    const expert = store.save({ name: 'x', prompt: 'p' });
    assert.equal(store.remove(expert.id), true);
    assert.equal(store.remove(expert.id), false);
    assert.equal(new ExpertStore({ dir }).list().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
