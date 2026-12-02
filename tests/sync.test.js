'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  encodeProjectDir,
  javaHash32,
  packBundle,
  unpackBundle,
  rewriteJsonl,
  buildUpload,
  decodeDownload,
  scanLocalSessions,
  writeImportedSession,
  parseKeyBase64,
  generateKeyBase64,
} = require('../electron/session-sync');

test('encodeProjectDir 与 SDK 的短路径规则一致', () => {
  assert.equal(
    encodeProjectDir('/Users/admin/Desktop/codex项目/ClaudeDesk'),
    '-Users-admin-Desktop-codex---ClaudeDesk'
  );
  assert.equal(encodeProjectDir('C:\\Users\\me\\work'), 'C--Users-me-work');
});

test('encodeProjectDir 超长路径截断并加 hash', () => {
  const long = `/Users/admin/Desktop/${'a'.repeat(250)}`;
  const dir = encodeProjectDir(long);
  const hash = Math.abs(javaHash32(long)).toString(36);
  assert.equal(dir.length, 200 + 1 + hash.length);
  assert.equal(dir[200], '-');
  assert.equal(dir.slice(201), hash);
});

test('packBundle / unpackBundle 往返', () => {
  const sessionId = crypto.randomUUID();
  const jsonl = '{"type":"user","message":"hello"}\n{"type":"assistant"}\n';
  const packed = packBundle({
    sessionId,
    cwd: '/tmp/demo',
    title: '测试',
    customTitle: '测试',
    jsonl,
  });
  const out = unpackBundle(packed);
  assert.equal(out.sessionId, sessionId);
  assert.equal(out.cwd, '/tmp/demo');
  assert.equal(out.jsonl, jsonl);
});

test('rewriteJsonl 只改 cwd 和会话 ID，不动正文', () => {
  const raw = [
    JSON.stringify({ type: 'user', cwd: '/old', sessionId: 'old-id', message: '保留 /old 文字' }),
    JSON.stringify({ type: 'assistant', session_id: 'old-id', continuedInSessionId: 'old-id' }),
  ].join('\n');
  const out = rewriteJsonl(raw, {
    fromSessionId: 'old-id',
    toSessionId: 'new-id',
    toCwd: '/new/cwd',
  });
  const lines = out.split('\n').map((line) => JSON.parse(line));
  assert.equal(lines[0].cwd, '/new/cwd');
  assert.equal(lines[0].sessionId, 'new-id');
  assert.equal(lines[0].message, '保留 /old 文字');
  assert.equal(lines[1].session_id, 'new-id');
  assert.equal(lines[1].continuedInSessionId, 'new-id');
});

test('buildUpload / decodeDownload 在 gzip 和 AES-GCM 下往返', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cdsync-'));
  const projectKey = '-tmp-demo';
  const projectDir = path.join(home, '.claude', 'projects', projectKey);
  fs.mkdirSync(projectDir, { recursive: true });
  const sessionId = crypto.randomUUID();
  const jsonl = `${JSON.stringify({ type: 'user', cwd: '/tmp/demo', message: '你好' })}\n`;
  const file = path.join(projectDir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, jsonl);
  const session = {
    sessionId,
    projectKey,
    cwd: '/tmp/demo',
    title: '测试会话',
    createdAtMs: Date.now(),
    mtimeMs: Date.now(),
    size: Buffer.byteLength(jsonl),
    file,
  };

  const plain = buildUpload({ file, session, key: null });
  assert.equal(plain.meta.encoding, 'gzip');
  assert.equal(decodeDownload({ stored: plain.stored, meta: plain.meta, key: null }).jsonl, jsonl);

  const key = parseKeyBase64(generateKeyBase64());
  const encrypted = buildUpload({ file, session, key });
  assert.equal(encrypted.meta.encoding, 'gzip+aes-256-gcm');
  assert.equal(
    decodeDownload({ stored: encrypted.stored, meta: encrypted.meta, key }).jsonl,
    jsonl
  );
  assert.throws(() =>
    decodeDownload({ stored: encrypted.stored, meta: encrypted.meta, key: Buffer.alloc(32) })
  );

  fs.rmSync(home, { recursive: true, force: true });
});

test('buildUpload 对未变的会话生成相同 rawSha256（去重依赖）', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cdsync-sha-'));
  const projectKey = '-tmp-sha';
  const projectDir = path.join(home, '.claude', 'projects', projectKey);
  fs.mkdirSync(projectDir, { recursive: true });
  const sessionId = crypto.randomUUID();
  const jsonl = `${JSON.stringify({ type: 'user', message: '不变' })}\n`;
  const file = path.join(projectDir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, jsonl);
  const session = {
    sessionId,
    projectKey,
    cwd: '/tmp/sha',
    title: '标题',
    createdAtMs: 1,
    mtimeMs: 2,
    size: Buffer.byteLength(jsonl),
    file,
  };
  const first = buildUpload({ file, session, key: null });
  const second = buildUpload({ file, session, key: null });
  assert.equal(first.meta.rawSha256, second.meta.rawSha256);
  fs.rmSync(home, { recursive: true, force: true });
});

test('scanLocalSessions 读取会话子目录的 custom-title.json', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cdsync-title-'));
  const projectKey = '-tmp-title';
  const projectDir = path.join(home, '.claude', 'projects', projectKey);
  fs.mkdirSync(projectDir, { recursive: true });
  const sessionId = crypto.randomUUID();
  fs.writeFileSync(
    path.join(projectDir, `${sessionId}.jsonl`),
    `${JSON.stringify({ type: 'user', cwd: '/tmp/title', message: { content: '第一条消息' } })}\n`
  );
  fs.mkdirSync(path.join(projectDir, sessionId), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, sessionId, 'custom-title.json'),
    JSON.stringify({ customTitle: '自定义标题' })
  );
  const sessions = scanLocalSessions(home);
  assert.equal(sessions[0].title, '自定义标题');
  fs.rmSync(home, { recursive: true, force: true });
});

test('scanLocalSessions 扫描项目目录并读取标题/cwd', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cdsync-scan-'));
  const projectKey = '-tmp-scan';
  const projectDir = path.join(home, '.claude', 'projects', projectKey);
  fs.mkdirSync(projectDir, { recursive: true });
  const sessionId = crypto.randomUUID();
  fs.writeFileSync(
    path.join(projectDir, `${sessionId}.jsonl`),
    `${JSON.stringify({ type: 'user', cwd: '/tmp/scan', message: { content: '第一条消息' }, timestamp: new Date().toISOString() })}\n`
  );
  const sessions = scanLocalSessions(home);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionId, sessionId);
  assert.equal(sessions[0].cwd, '/tmp/scan');
  assert.equal(sessions[0].title, '第一条消息');
  fs.rmSync(home, { recursive: true, force: true });
});

test('writeImportedSession 写入指定项目目录，冲突时不覆盖', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cdsync-write-'));
  const sessionId = crypto.randomUUID();
  const jsonl = '{"type":"user"}\n';
  const first = writeImportedSession({
    home,
    projectKey: '-tmp-write',
    sessionId,
    jsonl,
  });
  assert.equal(first.written, true);
  assert.equal(fs.readFileSync(first.file, 'utf8'), jsonl);

  const second = writeImportedSession({
    home,
    projectKey: '-tmp-write',
    sessionId,
    jsonl: '{"type":"assistant"}\n',
  });
  assert.equal(second.existed, true);
  assert.equal(second.written, false);
  assert.equal(fs.readFileSync(first.file, 'utf8'), jsonl);

  const third = writeImportedSession({
    home,
    projectKey: '-tmp-write',
    sessionId,
    jsonl: '{"type":"assistant"}\n',
    overwrite: true,
  });
  assert.equal(third.written, true);
  assert.equal(fs.readFileSync(first.file, 'utf8'), '{"type":"assistant"}\n');
  fs.rmSync(home, { recursive: true, force: true });
});
