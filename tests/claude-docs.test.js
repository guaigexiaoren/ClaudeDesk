'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  claudeRoot,
  normalizeRelativeDocPath,
  resolveInsideRoot,
  scanClaudeDocs,
} = require('../electron/claude-docs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudedesk-claude-docs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(root, relative, content = '# doc') {
  const target = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

test('claudeRoot 支持默认目录、CLAUDE_CONFIG_DIR 和 ~ 展开', () => {
  const home = path.join(os.tmpdir(), 'cd-home');
  assert.equal(claudeRoot(home, {}), path.join(home, '.claude'));
  assert.equal(claudeRoot(home, { CLAUDE_CONFIG_DIR: '' }), path.join(home, '.claude'));
  assert.equal(
    claudeRoot(home, { CLAUDE_CONFIG_DIR: path.join(home, 'custom') }),
    path.join(home, 'custom')
  );
  assert.equal(claudeRoot(home, { CLAUDE_CONFIG_DIR: '~/cfg' }), path.join(home, 'cfg'));
});

test('normalizeRelativeDocPath 接受合法 Markdown，拒绝穿越和非法路径', () => {
  assert.equal(normalizeRelativeDocPath('skills/foo/SKILL.md'), 'skills/foo/SKILL.md');
  assert.equal(normalizeRelativeDocPath('skills\\foo\\SKILL.MD'), 'skills/foo/SKILL.MD');
  assert.equal(normalizeRelativeDocPath('./a/b.md'), 'a/b.md');

  for (const bad of [
    '',
    '   ',
    'a.txt',
    'a.markdown',
    '../a.md',
    'a/../b.md',
    '/etc/a.md',
    '\\a.md',
    'C:\\a.md',
    'C:a.md',
    'a\u0000b.md',
    'a\nb.md',
  ]) {
    assert.throws(() => normalizeRelativeDocPath(bad), /不合法|Markdown/, bad);
  }
});

test('scanClaudeDocs 递归扫描全部 .md，跳过 .git/node_modules 和符号链接', async (t) => {
  const root = tempDir(t);
  writeFile(root, 'CLAUDE.md', '# global');
  writeFile(root, 'agents/reviewer.md');
  writeFile(root, 'skills/foo/SKILL.MD');
  writeFile(root, 'plans/plan.md');
  writeFile(root, 'projects/demo/memory/MEMORY.md');
  writeFile(root, 'plugins/marketplaces/mp/plugins/foo/README.md');
  writeFile(root, 'plugins/marketplaces/mp/README.md');
  writeFile(root, 'cache/changelog.md');
  writeFile(root, 'notes.txt');
  writeFile(root, 'ignore.markdown');
  writeFile(root, '.git/hidden.md');
  writeFile(root, 'node_modules/pkg/README.md');

  const result = await scanClaudeDocs(root);
  assert.equal(result.rootExists, true);
  assert.equal(result.root, path.resolve(root));
  assert.equal(result.truncated, false);
  const relative = result.items.map((item) => item.relativePath).sort();
  assert.deepEqual(relative, [
    'CLAUDE.md',
    'agents/reviewer.md',
    'cache/changelog.md',
    'plans/plan.md',
    'plugins/marketplaces/mp/README.md',
    'plugins/marketplaces/mp/plugins/foo/README.md',
    'projects/demo/memory/MEMORY.md',
    'skills/foo/SKILL.MD',
  ]);
  const claude = result.items.find((item) => item.relativePath === 'CLAUDE.md');
  assert.equal(claude.path, path.join(root, 'CLAUDE.md'));
  assert.equal(claude.name, 'CLAUDE.md');
  assert.equal(claude.size, Buffer.byteLength('# global'));
  assert.equal(typeof claude.modifiedAt, 'number');
});

test('根目录不存在或不是目录时返回空结果', async (t) => {
  const root = tempDir(t);
  const missing = await scanClaudeDocs(path.join(root, 'missing'));
  assert.equal(missing.rootExists, false);
  assert.deepEqual(missing.items, []);

  const file = writeFile(root, 'not-a-dir.txt');
  const notDir = await scanClaudeDocs(file);
  assert.equal(notDir.rootExists, false);
});

test('扫描上限和深度上限生效', async (t) => {
  const root = tempDir(t);
  writeFile(root, 'a.md');
  writeFile(root, 'b.md');
  writeFile(root, 'nested/c.md');

  const limited = await scanClaudeDocs(root, { maxFiles: 1 });
  assert.equal(limited.items.length, 1);
  assert.equal(limited.truncated, true);
  assert.equal(limited.truncatedReason, 'max-files');

  const shallow = await scanClaudeDocs(root, { maxDepth: 0 });
  assert.deepEqual(
    shallow.items.map((item) => item.relativePath).sort(),
    ['a.md', 'b.md']
  );
});

test('resolveInsideRoot 只允许根目录内的 Markdown 文件', async (t) => {
  const root = tempDir(t);
  const file = writeFile(root, 'skills/foo/SKILL.md', '# skill');
  const outside = path.join(tempDir(t), 'outside.md');
  fs.writeFileSync(outside, '# outside', 'utf8');

  const resolved = await resolveInsideRoot(root, 'skills/foo/SKILL.md');
  assert.equal(resolved.path, fs.realpathSync(file));
  assert.equal(resolved.size, Buffer.byteLength('# skill'));

  for (const bad of ['../outside.md', path.resolve(outside), 'skills/foo/SKILL.txt']) {
    await assert.rejects(resolveInsideRoot(root, bad), /不合法|Markdown|不存在/);
  }
  await assert.rejects(resolveInsideRoot(root, 'skills/foo/missing.md'), /不存在/);
  fs.mkdirSync(path.join(root, 'folder.md'));
  await assert.rejects(resolveInsideRoot(root, 'folder.md'), /不存在/);
});

test('resolveInsideRoot 拒绝指向根目录外的符号链接', async (t) => {
  const root = tempDir(t);
  const outsideDir = tempDir(t);
  fs.writeFileSync(path.join(outsideDir, 'secret.md'), '# secret', 'utf8');
  const link = path.join(root, 'link.md');
  try {
    fs.symlinkSync(path.join(outsideDir, 'secret.md'), link, 'file');
  } catch {
    t.skip('当前系统不允许创建符号链接');
    return;
  }
  await assert.rejects(resolveInsideRoot(root, 'link.md'), /不合法|不存在|Markdown/);
});
