'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { simpleGit } = require('simple-git');
const slugify = require('slugify');

function repoHash(repoRoot) {
  return createHash('sha1').update(repoRoot).digest('hex').slice(0, 8);
}

function worktreeSlug(repoRoot) {
  const name = slugify(path.basename(repoRoot) || 'repo', {
    lower: true,
    strict: true,
    trim: true,
  }) || 'repo';
  return `${name}-${randomUUID().slice(0, 8)}`;
}

async function detectGit(cwd) {
  if (!cwd) return { ok: false, error: '未选择工作目录' };
  try {
    const git = simpleGit({ baseDir: cwd });
    const root = (await git.revparse(['--show-toplevel'])).trim();
    if (!root) return { ok: false, error: '不是 Git 仓库' };
    const status = await git.status();
    const head = (await git.revparse(['HEAD'])).trim();
    return { ok: true, repoRoot: root, head, dirty: !status.isClean() };
  } catch (error) {
    return { ok: false, error: error?.message || '不是 Git 仓库' };
  }
}

async function createWorktree({ repoRoot, worktreesRoot }) {
  const git = simpleGit({ baseDir: repoRoot });
  const slug = worktreeSlug(repoRoot);
  const target = path.join(worktreesRoot, repoHash(repoRoot), slug);
  const branch = `claudedesk/${slug}`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const baseCommit = (await git.revparse(['HEAD'])).trim();
  await git.raw(['worktree', 'add', '-b', branch, target, 'HEAD']);
  return {
    id: slug,
    repoRoot,
    path: target,
    branch,
    baseCommit,
    status: 'active',
    createdAt: Date.now(),
  };
}

async function worktreeSummary(worktree) {
  const git = simpleGit({ baseDir: worktree.path });
  const status = await git.status();
  const stat = await git.raw(['diff', '--stat', 'HEAD']);
  const untracked = await git.raw(['ls-files', '--others', '--exclude-standard']);
  return {
    changed: status.files.map((file) => ({ path: file.path, status: file.working_dir })),
    stat: stat.trim(),
    untracked: untracked.split('\n').filter(Boolean),
  };
}

async function applyWorktree(worktree) {
  const source = simpleGit({ baseDir: worktree.path });
  const target = simpleGit({ baseDir: worktree.repoRoot });
  const patch = await source.raw(['diff', '--binary', worktree.baseCommit]);
  if (!patch.trim()) {
    return { ok: false, error: '工作树没有可应用的已跟踪文件改动', untracked: [] };
  }
  const tmp = path.join(os.tmpdir(), `claudedesk-worktree-${process.pid}-${Date.now()}.patch`);
  fs.writeFileSync(tmp, patch, 'utf8');
  try {
    await target.raw(['apply', '--check', tmp]);
    await target.raw(['apply', '--3way', tmp]);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  const untracked = (await source.raw(['ls-files', '--others', '--exclude-standard']))
    .split('\n')
    .filter(Boolean);
  return { ok: true, untracked };
}

async function removeWorktree(worktree, { force = false } = {}) {
  if (!force) {
    const git = simpleGit({ baseDir: worktree.path });
    const status = await git.status();
    if (!status.isClean()) throw new Error('工作树还有未提交改动，请先应用或手动处理');
  }
  const git = simpleGit({ baseDir: worktree.repoRoot });
  await git.raw(['worktree', 'remove', '--force', worktree.path]);
  fs.rmSync(worktree.path, { recursive: true, force: true });
}

module.exports = {
  repoHash,
  worktreeSlug,
  detectGit,
  createWorktree,
  worktreeSummary,
  applyWorktree,
  removeWorktree,
};
