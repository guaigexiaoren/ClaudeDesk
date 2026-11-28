'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const DOC_MAX_FILES = 5000;
const DOC_MAX_DEPTH = 20;
const DOC_MAX_MS = 10000;
const DOC_MAX_RELATIVE_LENGTH = 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function expandHome(value, home) {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2));
  return value;
}

/** Claude Code 的配置目录；支持 CLAUDE_CONFIG_DIR 覆盖。 */
function claudeRoot(home, env = process.env) {
  const baseHome = path.resolve(String(home || os.homedir()));
  const custom = String(env?.CLAUDE_CONFIG_DIR || '').trim();
  if (custom) return path.resolve(expandHome(custom, baseHome));
  return path.join(baseHome, '.claude');
}

function hasUnsafeWindowsSegment(segment) {
  if (/[. ]$/.test(segment)) return true;
  return WINDOWS_RESERVED.test(segment);
}

/** 把渲染层传来的相对路径规范化，并拒绝绝对路径、穿越和非法字符。 */
function normalizeRelativeDocPath(relativePath) {
  const raw = String(relativePath ?? '');
  if (!raw || raw.length > DOC_MAX_RELATIVE_LENGTH || raw !== raw.trim()) {
    throw new Error('文档路径不合法');
  }
  if (/[\u0000-\u001f]/.test(raw)) throw new Error('文档路径不合法');
  if (path.isAbsolute(raw) || path.win32.isAbsolute(raw)) throw new Error('文档路径不合法');
  if (/^[a-zA-Z]:/.test(raw)) throw new Error('文档路径不合法');
  if (process.platform === 'win32' && raw.includes(':')) throw new Error('文档路径不合法');

  const segments = raw
    .split(/[\\/]+/)
    .filter((segment) => segment && segment !== '.');

  if (segments.length === 0 || segments.some((segment) => segment === '..')) {
    throw new Error('文档路径不合法');
  }
  if (process.platform === 'win32' && segments.some(hasUnsafeWindowsSegment)) {
    throw new Error('文档路径不合法');
  }
  if (!/\.md$/i.test(segments[segments.length - 1])) {
    throw new Error('只能访问 Markdown 文档');
  }
  return segments.join('/');
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function pathKey(target) {
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

/** 解析相对路径，并用 realpath 再校验一次，防止符号链接/junction 逃逸。 */
async function resolveInsideRoot(root, relativePath) {
  const normalized = normalizeRelativeDocPath(relativePath);
  const rootResolved = path.resolve(String(root || ''));
  const candidate = path.resolve(rootResolved, ...normalized.split('/'));
  if (!isInside(rootResolved, candidate)) throw new Error('文档路径不合法');

  let rootReal = '';
  try {
    rootReal = await fs.promises.realpath(rootResolved);
  } catch {
    throw new Error('Claude 配置目录不存在');
  }

  let realPath = '';
  try {
    realPath = await fs.promises.realpath(candidate);
  } catch {
    throw new Error('文档不存在或已被移动');
  }
  if (!isInside(rootReal, realPath)) throw new Error('文档路径不合法');
  if (path.extname(realPath).toLowerCase() !== '.md') {
    throw new Error('只能访问 Markdown 文档');
  }

  const stat = await fs.promises.stat(realPath);
  if (!stat.isFile()) throw new Error('文档不存在');
  return {
    relativePath: normalized,
    path: realPath,
    size: stat.size,
    modifiedAt: stat.mtimeMs,
  };
}

/**
 * 递归扫描 root 下的 .md。只读元数据，不读正文。
 * 跳过 .git / node_modules / 符号链接；达到上限时标记 truncated。
 */
async function scanClaudeDocs(root, options = {}) {
  const startedAt = Date.now();
  const rootResolved = path.resolve(String(root || ''));
  const maxFiles = Number(options.maxFiles) > 0 ? Number(options.maxFiles) : DOC_MAX_FILES;
  const maxDepth = Number.isFinite(Number(options.maxDepth))
    ? Math.max(0, Number(options.maxDepth))
    : DOC_MAX_DEPTH;
  const maxMs = Number(options.maxMs) > 0 ? Number(options.maxMs) : DOC_MAX_MS;

  const empty = (rootExists) => ({
    root: rootResolved,
    rootExists,
    items: [],
    count: 0,
    truncated: false,
    truncatedReason: '',
    skipped: 0,
    errors: 0,
    scannedAt: Date.now(),
    durationMs: Date.now() - startedAt,
  });

  let rootStat = null;
  let rootReal = '';
  try {
    rootStat = await fs.promises.stat(rootResolved);
    rootReal = await fs.promises.realpath(rootResolved);
  } catch {
    return empty(false);
  }
  if (!rootStat.isDirectory()) return empty(false);

  const items = [];
  const visited = new Set([pathKey(rootReal)]);
  let skipped = 0;
  let errors = 0;
  let truncated = false;
  let truncatedReason = '';
  let stopped = false;

  const shouldStop = () => {
    if (stopped) return true;
    if (items.length >= maxFiles) {
      stopped = true;
      truncated = true;
      truncatedReason = 'max-files';
      return true;
    }
    if (Date.now() - startedAt >= maxMs) {
      stopped = true;
      truncated = true;
      truncatedReason = 'max-ms';
      return true;
    }
    return false;
  };

  async function walk(dirPath, depth, relativeParts) {
    if (shouldStop()) return;
    let entries = [];
    try {
      entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    } catch {
      errors += 1;
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (shouldStop()) return;
      const absolute = path.join(dirPath, entry.name);
      const relativePath = [...relativeParts, entry.name].join('/');

      if (entry.isSymbolicLink()) {
        skipped += 1;
        continue;
      }

      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        if (SKIP_DIRS.has(lower)) continue;
        if (depth >= maxDepth) {
          skipped += 1;
          continue;
        }

        let stat = null;
        let real = '';
        try {
          stat = await fs.promises.lstat(absolute);
          if (!stat.isDirectory() || stat.isSymbolicLink()) {
            skipped += 1;
            continue;
          }
          real = await fs.promises.realpath(absolute);
        } catch {
          errors += 1;
          continue;
        }
        if (!isInside(rootReal, real)) {
          skipped += 1;
          continue;
        }
        const key = pathKey(real);
        if (visited.has(key)) {
          skipped += 1;
          continue;
        }
        visited.add(key);
        await walk(absolute, depth + 1, [...relativeParts, entry.name]);
        continue;
      }

      if (!/\.md$/i.test(entry.name)) continue;
      let stat = null;
      try {
        stat = await fs.promises.lstat(absolute);
      } catch {
        errors += 1;
        continue;
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        skipped += 1;
        continue;
      }
      items.push({
        relativePath,
        name: entry.name,
        path: path.resolve(absolute),
        size: stat.size,
        modifiedAt: stat.mtimeMs,
      });
    }
  }

  // 从用户传入的路径开始遍历，保证 items.path 与返回的 root 一致；
  // rootReal 只用于符号链接逃逸校验，避免 macOS 上出现 /var 与 /private/var 混用。
  await walk(rootResolved, 0, []);

  items.sort((a, b) => {
    const left = a.relativePath.toLowerCase();
    const right = b.relativePath.toLowerCase();
    if (left < right) return -1;
    if (left > right) return 1;
    return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
  });

  return {
    root: rootResolved,
    rootExists: true,
    items,
    count: items.length,
    truncated,
    truncatedReason,
    skipped,
    errors,
    scannedAt: Date.now(),
    durationMs: Date.now() - startedAt,
  };
}

module.exports = {
  claudeRoot,
  normalizeRelativeDocPath,
  resolveInsideRoot,
  scanClaudeDocs,
  DOC_MAX_FILES,
  DOC_MAX_DEPTH,
  DOC_MAX_MS,
};
