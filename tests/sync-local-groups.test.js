'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { buildSyncLocalGroups } = require('../renderer/session-groups');

test('同一 cwd、不同 projectKey 合并为一组', () => {
  const groups = buildSyncLocalGroups([
    { sessionId: 'a', cwd: '/x/proj', projectKey: '-x-proj', mtimeMs: 10 },
    { sessionId: 'b', cwd: '/x/proj', projectKey: '-x-proj-old', mtimeMs: 20 },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].key, '/x/proj');
  assert.equal(groups[0].sessions.length, 2);
  assert.equal(groups[0].latest, 20);
});

test('不同 cwd 分开，组按最新时间降序，组内按时间降序', () => {
  const groups = buildSyncLocalGroups([
    { sessionId: 'a', cwd: '/a', mtimeMs: 10 },
    { sessionId: 'b', cwd: '/b', mtimeMs: 50 },
    { sessionId: 'c', cwd: '/b', mtimeMs: 30 },
  ]);
  assert.deepEqual(
    groups.map((group) => group.key),
    ['/b', '/a']
  );
  assert.deepEqual(
    groups[0].sessions.map((session) => session.sessionId),
    ['b', 'c']
  );
});

test('空 cwd 回退 projectKey，两者都空并入未知目录', () => {
  const groups = buildSyncLocalGroups([
    { sessionId: 'a', cwd: '  ', projectKey: '-k', mtimeMs: 1 },
    { sessionId: 'b', cwd: '', projectKey: '', mtimeMs: 2 },
    { sessionId: 'c', mtimeMs: 3 },
  ]);
  const keys = groups.map((group) => group.key).sort();
  assert.deepEqual(keys, ['(未知目录)', '-k']);
  const unknown = groups.find((group) => group.key === '(未知目录)');
  assert.deepEqual(
    unknown.sessions.map((session) => session.sessionId),
    ['c', 'b']
  );
});

test('组名取路径末段，兼容 Windows 与 POSIX；根路径回退为自身', () => {
  const groups = buildSyncLocalGroups([
    { sessionId: 'a', cwd: 'C:\\work\\alpha', mtimeMs: 1 },
    { sessionId: 'b', cwd: '/Users/me/beta', mtimeMs: 2 },
    { sessionId: 'c', cwd: '/', mtimeMs: 3 },
  ]);
  const names = Object.fromEntries(groups.map((group) => [group.key, group.name]));
  assert.equal(names['C:\\work\\alpha'], 'alpha');
  assert.equal(names['/Users/me/beta'], 'beta');
  assert.equal(names['/'], '/');
});

test('非法 mtimeMs 按 0 处理并排在最后；时间相同按 key 升序', () => {
  const groups = buildSyncLocalGroups([
    { sessionId: 'a', cwd: '/z', mtimeMs: 'bad' },
    { sessionId: 'b', cwd: '/b', mtimeMs: 5 },
    { sessionId: 'c', cwd: '/a', mtimeMs: 5 },
  ]);
  assert.deepEqual(
    groups.map((group) => group.key),
    ['/a', '/b', '/z']
  );
});

test('不修改传入的会话数组顺序', () => {
  const sessions = [
    { sessionId: 'a', cwd: '/a', mtimeMs: 1 },
    { sessionId: 'b', cwd: '/b', mtimeMs: 9 },
  ];
  buildSyncLocalGroups(sessions);
  assert.deepEqual(
    sessions.map((session) => session.sessionId),
    ['a', 'b']
  );
});
