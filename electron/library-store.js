'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STORE_VERSION = 1;
const MAX_SNIPPET_CHARS = 200000;
const MAX_SNIPPET_TITLE = 120;
const PREVIEW_IMAGE_BYTES = 5 * 1024 * 1024;
const PREVIEW_TEXT_BYTES = 200 * 1024;

const IMAGE_PREVIEW_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
]);

const TEXT_PREVIEW_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.css',
  '.html',
  '.htm',
  '.xml',
  '.yml',
  '.yaml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.log',
  '.csv',
  '.tsv',
  '.py',
  '.java',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.cs',
  '.go',
  '.rs',
  '.rb',
  '.php',
  '.sh',
  '.bat',
  '.ps1',
  '.sql',
  '.svg',
]);

/** Windows 路径大小写不敏感，用于去重。 */
function libraryPathKey(target) {
  const resolved = path.resolve(String(target || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 片段没填标题时，取正文第一个非空行。 */
function deriveSnippetTitle(content, fallback = '未命名片段') {
  const line = String(content || '')
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean);
  const title = (line || fallback).replace(/\s+/g, ' ').trim();
  return title.length > 40 ? `${title.slice(0, 40)}…` : title;
}

function normalizeSnippetTitle(title, content) {
  const value = String(title ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!value) return deriveSnippetTitle(content);
  return value.slice(0, MAX_SNIPPET_TITLE);
}

function classifyLibraryPreview(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (IMAGE_PREVIEW_TYPES.has(ext)) {
    return { kind: 'image', ext, mediaType: IMAGE_PREVIEW_TYPES.get(ext) };
  }
  if (TEXT_PREVIEW_EXTENSIONS.has(ext)) return { kind: 'text', ext };
  return { kind: 'unsupported', ext };
}

function normalizeItem(item) {
  if (!item || typeof item !== 'object') return null;
  const id = typeof item.id === 'string' ? item.id : '';
  if (!id) return null;

  if (item.kind === 'file') {
    const target = typeof item.path === 'string' ? item.path.trim() : '';
    if (!target) return null;
    const name =
      typeof item.name === 'string' && item.name.trim()
        ? item.name.trim()
        : path.basename(target);
    const size = Number(item.size);
    const addedAt = Number(item.addedAt);
    return {
      id,
      kind: 'file',
      name,
      path: path.resolve(target),
      size: Number.isFinite(size) && size >= 0 ? size : 0,
      addedAt: Number.isFinite(addedAt) && addedAt > 0 ? addedAt : Date.now(),
    };
  }

  if (item.kind === 'snippet') {
    const content = typeof item.content === 'string' ? item.content : '';
    if (!content.trim()) return null;
    const createdAt = Number(item.createdAt);
    const updatedAt = Number(item.updatedAt);
    return {
      id,
      kind: 'snippet',
      title: normalizeSnippetTitle(item.title, content),
      content: content.slice(0, MAX_SNIPPET_CHARS),
      createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now(),
      updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : Date.now(),
    };
  }

  return null;
}

/**
 * 资料库元数据存储：文件只保存原绝对路径，片段保存正文。
 * 与 Store 一样整份读写，用临时文件 + rename 避免写一半。
 */
class LibraryStore {
  constructor(baseDir) {
    this.dir = baseDir;
    this.file = path.join(baseDir, 'library.json');
    this.data = { version: STORE_VERSION, items: [] };
    this._load();
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.items)) return;
      this.data.items = parsed.items
        .map((item) => normalizeItem(item))
        .filter(Boolean);
    } catch {
      // 文件不存在或损坏：保持空资料库
    }
  }

  _save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const temp = `${this.file}.tmp`;
      fs.writeFileSync(
        temp,
        JSON.stringify({ version: STORE_VERSION, items: this.data.items }, null, 2),
        'utf8'
      );
      fs.renameSync(temp, this.file);
    } catch (err) {
      console.error('[library] 保存资料库失败:', err);
    }
  }

  /** 返回副本；文件条目带上当前 exists/size，不写回 JSON。 */
  async list() {
    return Promise.all(
      this.data.items.map(async (item) => {
        if (item.kind !== 'file') return { ...item };
        try {
          const stat = await fs.promises.stat(item.path);
          if (!stat.isFile()) return { ...item, exists: false };
          return { ...item, exists: true, size: stat.size };
        } catch {
          return { ...item, exists: false };
        }
      })
    );
  }

  get(id) {
    const item = this.data.items.find((entry) => entry.id === id);
    return item ? { ...item } : null;
  }

  async addFiles(paths) {
    const existing = new Set(
      this.data.items
        .filter((item) => item.kind === 'file')
        .map((item) => libraryPathKey(item.path))
    );
    const added = [];
    let skipped = 0;

    for (const raw of paths || []) {
      if (typeof raw !== 'string' || !raw.trim()) {
        skipped += 1;
        continue;
      }
      const resolved = path.resolve(raw);
      const key = libraryPathKey(resolved);
      if (existing.has(key)) {
        skipped += 1;
        continue;
      }
      let stat = null;
      try {
        stat = await fs.promises.stat(resolved);
      } catch {
        skipped += 1;
        continue;
      }
      if (!stat.isFile()) {
        skipped += 1;
        continue;
      }
      existing.add(key);
      added.push({
        id: crypto.randomUUID(),
        kind: 'file',
        name: path.basename(resolved),
        path: resolved,
        size: stat.size,
        addedAt: Date.now(),
      });
    }

    if (added.length > 0) {
      this.data.items = [...added.reverse(), ...this.data.items];
      this._save();
    }
    return { added: added.length, skipped, items: await this.list() };
  }

  async saveSnippet({ id, title, content } = {}) {
    const text = String(content ?? '');
    if (!text.trim()) throw new Error('片段内容不能为空');
    if (text.length > MAX_SNIPPET_CHARS) {
      throw new Error(`片段内容不能超过 ${MAX_SNIPPET_CHARS} 字`);
    }
    const normalizedTitle = normalizeSnippetTitle(title, text);
    const now = Date.now();
    let item = null;

    if (id) {
      item = this.data.items.find((entry) => entry.id === id && entry.kind === 'snippet');
      if (!item) throw new Error('片段不存在');
      item.title = normalizedTitle;
      item.content = text;
      item.updatedAt = now;
    } else {
      item = {
        id: crypto.randomUUID(),
        kind: 'snippet',
        title: normalizedTitle,
        content: text,
        createdAt: now,
        updatedAt: now,
      };
      this.data.items.unshift(item);
    }

    this._save();
    return { item: { ...item }, items: await this.list() };
  }

  async remove(id) {
    const index = this.data.items.findIndex((entry) => entry.id === id);
    if (index < 0) throw new Error('资料不存在');
    const [removed] = this.data.items.splice(index, 1);
    this._save();
    return { item: { ...removed }, items: await this.list() };
  }
}

module.exports = {
  LibraryStore,
  classifyLibraryPreview,
  deriveSnippetTitle,
  libraryPathKey,
  normalizeSnippetTitle,
  PREVIEW_IMAGE_BYTES,
  PREVIEW_TEXT_BYTES,
  MAX_SNIPPET_CHARS,
};
