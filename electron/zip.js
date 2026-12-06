'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_FILES = 2000;
const MAX_BYTES = 50 * 1024 * 1024;

function safeEntryPath(name) {
  const text = String(name || '').replace(/\\/g, '/');
  if (!text || text.includes('\0')) throw new Error('ZIP 文件名不合法');
  if (text.startsWith('/') || /^[a-zA-Z]:/.test(text)) throw new Error('ZIP 包含绝对路径');
  const parts = text.split('/').filter(Boolean);
  if (parts.some((part) => part === '..')) throw new Error('ZIP 包含路径穿越');
  return parts.join(path.sep);
}

function openZip(file) {
  return new Promise((resolve, reject) => {
    const yauzl = require('yauzl');
    yauzl.open(file, { lazyEntries: true, autoClose: true }, (error, zip) => {
      if (error) reject(error);
      else resolve(zip);
    });
  });
}

/**
 * 用 yauzl 流式解压；拒绝 zip slip、符号链接和超限压缩包。
 * 返回解压目录，调用方负责在安装后清理。
 */
async function extractZip(file, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const root = fs.realpathSync(destDir);
  const zip = await openZip(file);
  return new Promise((resolve, reject) => {
    let count = 0;
    let bytes = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      zip.close();
      reject(error);
    };
    zip.on('error', fail);
    zip.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(root);
      }
    });
    zip.on('entry', (entry) => {
      try {
        count += 1;
        if (count > MAX_FILES) throw new Error(`ZIP 文件数超过 ${MAX_FILES}`);
        if (/\/$/.test(entry.fileName)) {
          zip.readEntry();
          return;
        }
        const relative = safeEntryPath(entry.fileName);
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (mode === 0o120000) throw new Error('ZIP 包含符号链接');
        const target = path.resolve(root, relative);
        if (!target.startsWith(`${root}${path.sep}`)) throw new Error('ZIP 路径越界');
        const size = Number(entry.uncompressedSize) || 0;
        bytes += size;
        if (bytes > MAX_BYTES) throw new Error('ZIP 解压后超过 50MB');
        fs.mkdirSync(path.dirname(target), { recursive: true });
        zip.openReadStream(entry, (error, stream) => {
          if (error) return fail(error);
          const out = fs.createWriteStream(target);
          stream.on('error', fail);
          out.on('error', fail);
          out.on('close', () => {
            if (!settled) zip.readEntry();
          });
          stream.pipe(out);
        });
      } catch (error) {
        fail(error);
      }
    });
    zip.readEntry();
  });
}

module.exports = { MAX_FILES, MAX_BYTES, safeEntryPath, extractZip };
