'use strict';

const fs = require('node:fs');
const path = require('node:path');

class WorktreeStore {
  constructor({ dir } = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'worktrees.json');
    this.data = { worktrees: [] };
    this._load();
  }

  _load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && Array.isArray(parsed.worktrees)) this.data = { worktrees: parsed.worktrees };
    } catch {
      /* 文件不存在或损坏 */
    }
  }

  _save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  list() {
    return JSON.parse(JSON.stringify(this.data.worktrees));
  }

  get(id) {
    const found = this.data.worktrees.find((item) => item.id === id);
    return found ? JSON.parse(JSON.stringify(found)) : null;
  }

  findByPath(worktreePath) {
    const normalize = (value) => {
      const resolved = path.resolve(value || '').replace(/\\/g, '/');
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const resolved = normalize(worktreePath);
    const found = this.data.worktrees.find((item) => normalize(item.path) === resolved);
    return found ? JSON.parse(JSON.stringify(found)) : null;
  }

  add(record) {
    const entry = {
      id: record.id,
      repoRoot: record.repoRoot,
      path: record.path,
      branch: record.branch,
      baseCommit: record.baseCommit,
      status: record.status || 'active',
      createdAt: record.createdAt || Date.now(),
      updatedAt: Date.now(),
    };
    this.data.worktrees.push(entry);
    this._save();
    return JSON.parse(JSON.stringify(entry));
  }

  update(id, patch) {
    const entry = this.data.worktrees.find((item) => item.id === id);
    if (!entry) return null;
    Object.assign(entry, patch, { updatedAt: Date.now() });
    this._save();
    return JSON.parse(JSON.stringify(entry));
  }

  remove(id) {
    const before = this.data.worktrees.length;
    this.data.worktrees = this.data.worktrees.filter((item) => item.id !== id);
    if (this.data.worktrees.length === before) return false;
    this._save();
    return true;
  }
}

module.exports = { WorktreeStore };
