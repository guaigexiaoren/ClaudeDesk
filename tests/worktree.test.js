'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  detectGit,
  createWorktree,
  worktreeSummary,
  applyWorktree,
  removeWorktree,
} = require('../electron/worktree');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudedesk-worktree-'));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'note.txt'), 'hello\n');
  git(dir, ['add', 'note.txt']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

test('检测 Git 仓库和工作树创建/应用/删除', async () => {
  const repo = makeRepo();
  const worktreesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'claudedesk-worktrees-'));
  try {
    const detected = await detectGit(repo);
    assert.equal(detected.ok, true);
    assert.equal(detected.dirty, false);
    assert.equal(path.resolve(detected.repoRoot), fs.realpathSync(repo));

    const worktree = await createWorktree({ repoRoot: repo, worktreesRoot });
    assert.ok(fs.existsSync(worktree.path));
    assert.match(worktree.branch, /^claudedesk\//);

    fs.writeFileSync(path.join(worktree.path, 'note.txt'), 'hello worktree\n');
    fs.writeFileSync(path.join(worktree.path, 'new.txt'), 'new\n');
    const summary = await worktreeSummary(worktree);
    assert.ok(summary.changed.some((file) => file.path === 'note.txt'));
    assert.deepEqual(summary.untracked, ['new.txt']);

    const applied = await applyWorktree(worktree);
    assert.equal(applied.ok, true);
    assert.equal(fs.readFileSync(path.join(repo, 'note.txt'), 'utf8'), 'hello worktree\n');

    await removeWorktree(worktree, { force: true });
    assert.equal(fs.existsSync(worktree.path), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(worktreesRoot, { recursive: true, force: true });
  }
});

test('非 Git 目录返回不可用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudedesk-not-git-'));
  try {
    const detected = await detectGit(dir);
    assert.equal(detected.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
