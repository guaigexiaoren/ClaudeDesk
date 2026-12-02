'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAGIC = Buffer.from('CDSYNC1\n');
const LONG_PATH_MAX = 200;
const DEFAULT_CHUNK = 4 * 1024 * 1024;

function assertUuid(value) {
  if (!UUID_RE.test(String(value || ''))) throw new Error('非法会话 ID');
  return String(value);
}

function javaHash32(value) {
  let h = 0;
  for (let i = 0; i < value.length; i += 1) h = ((h << 5) - h + value.charCodeAt(i)) | 0;
  return h;
}

function encodeProjectDir(cwd) {
  const text = String(cwd || '');
  const replaced = text.replace(/[^a-zA-Z0-9]/g, '-');
  if (replaced.length <= LONG_PATH_MAX) return replaced;
  return `${replaced.slice(0, LONG_PATH_MAX)}-${Math.abs(javaHash32(text)).toString(36)}`;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function gzip(buffer) {
  return zlib.gzipSync(buffer);
}

function gunzip(buffer) {
  return zlib.gunzipSync(buffer);
}

function encryptAesGcm(plain, key, aad) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { data, iv, tag: cipher.getAuthTag(), encoding: 'gzip+aes-256-gcm' };
}

function decryptAesGcm(data, { iv, tag }, key, aad) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function parseKeyBase64(value) {
  const buf = Buffer.from(String(value || ''), 'base64');
  if (buf.length !== 32) throw new Error('加密密钥必须是 32 字节');
  return buf;
}

function generateKeyBase64() {
  return crypto.randomBytes(32).toString('base64');
}

function readHead(file, bytes = 131072) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    fs.closeSync(fd);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  }
}

function pickText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join(' ');
  }
  return '';
}

function scanHead(file) {
  const text = readHead(file);
  let cwd = '';
  let title = '';
  let createdAtMs = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!cwd && typeof entry.cwd === 'string') cwd = entry.cwd;
    if (createdAtMs === null && entry.timestamp) {
      const t = Date.parse(entry.timestamp);
      if (!Number.isNaN(t)) createdAtMs = t;
    }
    if (!title && entry.type === 'user' && entry.message) {
      const raw = pickText(entry.message.content)
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (raw) title = raw.slice(0, 120);
    }
    if (cwd && title) break;
  }
  return { cwd, title, createdAtMs };
}

function readStoredTitle(projectDir, sessionId) {
  for (const name of ['custom-title.json', 'ai-title.json']) {
    try {
      const value = JSON.parse(fs.readFileSync(path.join(projectDir, sessionId, name), 'utf8'));
      const title = typeof value === 'string' ? value : value?.customTitle || value?.aiTitle || value?.title;
      if (typeof title === 'string' && title.trim()) return title.trim();
    } catch {
      /* 没有标题文件 */
    }
  }
  return '';
}

function scanLocalSessions(home) {
  const projects = path.join(home, '.claude', 'projects');
  let dirs = [];
  try {
    dirs = fs.readdirSync(projects, { withFileTypes: true });
  } catch {
    return [];
  }
  const sessions = [];
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const projectDir = path.join(projects, dir.name);
    let files = [];
    try {
      files = fs.readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const sessionId = file.name.slice(0, -'.jsonl'.length);
      if (!UUID_RE.test(sessionId)) continue;
      const full = path.join(projectDir, file.name);
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      const head = scanHead(full);
      sessions.push({
        sessionId,
        projectKey: dir.name,
        cwd: head.cwd,
        title: readStoredTitle(projectDir, sessionId) || head.title || '未命名会话',
        createdAtMs: head.createdAtMs,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        file: full,
      });
    }
  }
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return sessions;
}

function packBundle({ sessionId, cwd, title, customTitle, jsonl }) {
  const header = Buffer.from(
    JSON.stringify({
      version: 1,
      sessionId,
      cwd,
      title,
      customTitle: customTitle || '',
    }),
    'utf8'
  );
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length, 0);
  return Buffer.concat([MAGIC, len, header, Buffer.from(jsonl, 'utf8')]);
}

function unpackBundle(buffer) {
  if (!buffer.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('会话包格式不正确');
  const headerLen = buffer.readUInt32BE(MAGIC.length);
  const start = MAGIC.length + 4;
  const header = JSON.parse(buffer.subarray(start, start + headerLen).toString('utf8'));
  return { ...header, jsonl: buffer.subarray(start + headerLen).toString('utf8') };
}

function rewriteJsonl(raw, { fromSessionId, toSessionId, toCwd }) {
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) {
      out.push(line);
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      out.push(line);
      continue;
    }
    if (!entry || typeof entry !== 'object') {
      out.push(line);
      continue;
    }
    if (typeof entry.cwd === 'string' && toCwd) entry.cwd = toCwd;
    for (const key of ['sessionId', 'session_id', 'continuedInSessionId']) {
      if (entry[key] === fromSessionId && toSessionId) entry[key] = toSessionId;
    }
    if (entry.attachment && entry.attachment.type === 'environment' && entry.attachment.snapshot) {
      if (typeof entry.attachment.snapshot.workingDirectory === 'string' && toCwd) {
        entry.attachment.snapshot.workingDirectory = toCwd;
      }
    }
    out.push(JSON.stringify(entry));
  }
  return out.join('\n');
}

function buildUpload({ file, session, key, chunkBytes = DEFAULT_CHUNK }) {
  const jsonl = fs.readFileSync(file, 'utf8');
  const bundle = packBundle({
    sessionId: session.sessionId,
    cwd: session.cwd,
    title: session.title,
    customTitle: session.title,
    jsonl,
  });
  const rawSha256 = sha256Hex(bundle);
  const compressed = gzip(bundle);
  let stored = compressed;
  let iv = '';
  let tag = '';
  let encoding = 'gzip';
  if (key) {
    const enc = encryptAesGcm(compressed, key, `default|${session.sessionId}|${rawSha256}`);
    stored = enc.data;
    iv = enc.iv.toString('base64');
    tag = enc.tag.toString('base64');
    encoding = enc.encoding;
  }
  const storedSha256 = sha256Hex(stored);
  const chunkCount = Math.max(1, Math.ceil(stored.length / chunkBytes));
  return {
    meta: {
      sessionId: session.sessionId,
      projectKey: session.projectKey,
      cwd: session.cwd,
      title: session.title,
      createdAtMs: session.createdAtMs,
      modifiedAtMs: Math.round(session.mtimeMs),
      lastEntryAtMs: Math.round(session.mtimeMs),
      rawSha256,
      storedSha256,
      encoding,
      iv,
      tag,
      rawSize: bundle.length,
      storedSize: stored.length,
      chunkCount,
      chunkBytes,
      syncProfile: 'full',
      bundleVersion: 1,
      includesSubagents: false,
    },
    stored,
    chunkCount,
  };
}

function decodeDownload({ stored, meta, key }) {
  if (sha256Hex(stored) !== meta.storedSha256) throw new Error('下载内容校验失败（storedSha）');
  let buffer = stored;
  if (meta.encoding === 'gzip+aes-256-gcm') {
    if (!key) throw new Error('该会话已加密，请先配置同步密钥');
    buffer = decryptAesGcm(buffer, {
      iv: Buffer.from(meta.iv, 'base64'),
      tag: Buffer.from(meta.tag, 'base64'),
    }, key, `default|${meta.sessionId}|${meta.rawSha256}`);
  }
  if (meta.encoding === 'gzip' || meta.encoding === 'gzip+aes-256-gcm') {
    buffer = gunzip(buffer);
  }
  if (sha256Hex(buffer) !== meta.rawSha256) throw new Error('下载内容校验失败（rawSha）');
  return unpackBundle(buffer);
}

function writeImportedSession({ home, projectKey, sessionId, jsonl, overwrite = false }) {
  const dir = path.join(home, '.claude', 'projects', projectKey);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${sessionId}.jsonl`);
  let existed = false;
  if (fs.existsSync(file)) {
    existed = true;
    if (!overwrite) return { file, existed: true, written: false };
    const backup = `${file}.bak-${Date.now()}`;
    fs.renameSync(file, backup);
  }
  const tmp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, jsonl, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  return { file, existed, written: true };
}

module.exports = {
  UUID_RE,
  assertUuid,
  encodeProjectDir,
  javaHash32,
  sha256Hex,
  gzip,
  gunzip,
  encryptAesGcm,
  decryptAesGcm,
  parseKeyBase64,
  generateKeyBase64,
  scanLocalSessions,
  packBundle,
  unpackBundle,
  rewriteJsonl,
  buildUpload,
  decodeDownload,
  writeImportedSession,
  DEFAULT_CHUNK,
};
