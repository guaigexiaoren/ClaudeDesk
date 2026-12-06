'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { MAX_GLOBAL_RULES_LENGTH, writeTextAtomic } = require('./global-rules');

const RULE_FILES = {
  root: 'CLAUDE.md',
  claude: path.join('.claude', 'CLAUDE.md'),
};

function realDirectory(dir) {
  if (typeof dir !== 'string' || !dir || dir.includes('\0')) {
    throw new Error('工作目录不合法');
  }
  const resolved = path.resolve(dir);
  const real = fs.realpathSync(resolved);
  if (!fs.statSync(real).isDirectory()) throw new Error('工作目录不是文件夹');
  return real;
}

function ensureInside(root, target) {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('规则文件必须位于项目目录内');
  }
}

/** 返回项目规则文件路径，并校验符号链接不能逃出项目根目录。 */
function projectRulesPath(cwd, kind = 'root') {
  const root = realDirectory(cwd);
  const relative = RULE_FILES[kind];
  if (!relative) throw new Error('未知的规则文件类型');
  const target = path.join(root, relative);
  ensureInside(root, target);

  let cursor = path.dirname(target);
  const missing = [];
  while (!fs.existsSync(cursor)) {
    missing.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (fs.existsSync(cursor)) {
    ensureInside(root, fs.realpathSync(cursor));
  }
  if (fs.existsSync(target)) {
    ensureInside(root, fs.realpathSync(target));
  } else {
    for (const dir of missing) ensureInside(root, dir);
  }
  return { root, target, kind };
}

function readProjectRules(cwd, kind = 'root') {
  const { target } = projectRulesPath(cwd, kind);
  try {
    return { content: fs.readFileSync(target, 'utf8'), exists: true, path: target };
  } catch {
    return { content: '', exists: false, path: target };
  }
}

function writeProjectRules(cwd, kind = 'root', content = '') {
  if (typeof content !== 'string') throw new Error('内容格式不对');
  if (content.length > MAX_GLOBAL_RULES_LENGTH) {
    throw new Error('内容太长（最多 200KB）');
  }
  const { target } = projectRulesPath(cwd, kind);
  return writeTextAtomic(target, content);
}

/** 只读列出 .claude/rules 下的 Markdown，供设置页展示。 */
function listProjectRuleFiles(cwd) {
  const root = realDirectory(cwd);
  const rulesRoot = path.join(root, '.claude', 'rules');
  if (!fs.existsSync(rulesRoot)) return [];
  const realRules = fs.realpathSync(rulesRoot);
  ensureInside(root, realRules);
  const result = [];
  const walk = (dir, depth) => {
    if (depth > 4 || result.length >= 100) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (result.length >= 100) break;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        result.push(path.relative(root, full));
      }
    }
  };
  walk(realRules, 0);
  return result;
}

module.exports = {
  RULE_FILES,
  projectRulesPath,
  readProjectRules,
  writeProjectRules,
  listProjectRuleFiles,
};
