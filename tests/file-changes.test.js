'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  changeFromToolResult,
  collectChangesFromMessages,
  mergeByFile,
} = require('../renderer/file-changes');

function hunk() {
  return {
    oldStart: 1,
    oldLines: 2,
    newStart: 1,
    newLines: 3,
    lines: [' const a = 1;', '-const b = 2;', '+const b = 3;', '+const c = 4;'],
  };
}

test('从 structuredPatch 统计增删行', () => {
  const change = changeFromToolResult({
    filePath: '/tmp/a.js',
    structuredPatch: [hunk()],
  });
  assert.equal(change.filePath, '/tmp/a.js');
  assert.equal(change.additions, 2);
  assert.equal(change.deletions, 1);
  assert.equal(change.hunks.length, 1);
});

test('没有 structuredPatch 时用原文和新内容生成 patch', () => {
  const change = changeFromToolResult({
    filePath: '/tmp/a.txt',
    originalFile: 'one\ntwo\n',
    content: 'one\nthree\n',
  });
  assert.ok(change);
  assert.equal(change.additions, 1);
  assert.equal(change.deletions, 1);
});

test('新建文件的 structuredPatch 为空时用 content 生成', () => {
  const change = changeFromToolResult({
    type: 'create',
    filePath: '/tmp/new.txt',
    content: 'hello\n',
    structuredPatch: [],
    originalFile: null,
  });
  assert.equal(change.additions, 1);
  assert.equal(change.deletions, 0);
});

test('同一文件合并为一项并累计统计', () => {
  const merged = mergeByFile([
    { filePath: '/tmp/a.js', hunks: [hunk()], additions: 2, deletions: 1 },
    { filePath: '/tmp/a.js', hunks: [hunk()], additions: 2, deletions: 1 },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].additions, 4);
  assert.equal(merged[0].deletions, 2);
  assert.equal(merged[0].patches.length, 2);
});

test('从消息列表提取 toolUseResult', () => {
  const changes = collectChangesFromMessages([
    { toolUseResult: { filePath: '/tmp/a.js', structuredPatch: [hunk()] } },
    { toolUseResult: { filePath: '/tmp/none.js' } },
    {},
  ]);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].filePath, '/tmp/a.js');
});
