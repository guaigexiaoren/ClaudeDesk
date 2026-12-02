'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_CONFIG = {
  version: 1,
  deviceId: '',
  baseUrl: '',
  hostHeader: '',
  allowHttp: false,
  encryption: true,
  tokenCipher: null,
  keyCipher: null,
  lastCheckAt: 0,
};

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function normalizeBaseUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const url = new URL(text);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('同步地址只支持 http/https');
  if (url.username || url.password) throw new Error('同步地址不要带账号密码');
  return text;
}

function normalizeHostHeader(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (/[\r\n]/.test(text) || !/^[A-Za-z0-9.-]+(?::\d+)?$/.test(text)) {
    throw new Error('Host 头格式不正确');
  }
  return text;
}

class SyncStore {
  constructor({ dir, encrypt = null, decrypt = null }) {
    this.dir = dir;
    this.encrypt = encrypt;
    this.decrypt = decrypt;
    this.file = path.join(dir, 'sync.json');
    this.stateFile = path.join(dir, 'sync-state.json');
    fs.mkdirSync(dir, { recursive: true });
  }

  _read() {
    return { ...DEFAULT_CONFIG, ...readJson(this.file, {}) };
  }

  status() {
    const cfg = this._read();
    return {
      configured: Boolean(cfg.baseUrl),
      baseUrl: cfg.baseUrl,
      hostHeader: cfg.hostHeader,
      deviceId: cfg.deviceId,
      hasToken: Boolean(cfg.tokenCipher),
      hasKey: Boolean(cfg.keyCipher),
      encryption: Boolean(cfg.encryption),
      allowHttp: Boolean(cfg.allowHttp),
      lastCheckAt: Number(cfg.lastCheckAt) || 0,
    };
  }

  saveConfig(input = {}) {
    const cfg = this._read();
    if (input.baseUrl !== undefined) cfg.baseUrl = normalizeBaseUrl(input.baseUrl);
    if (input.hostHeader !== undefined) cfg.hostHeader = normalizeHostHeader(input.hostHeader);
    if (input.allowHttp !== undefined) cfg.allowHttp = Boolean(input.allowHttp);
    if (input.encryption !== undefined) cfg.encryption = Boolean(input.encryption);
    if (!cfg.deviceId) cfg.deviceId = crypto.randomUUID();

    const needsEncrypt = (input.token !== undefined && input.token !== '') ||
      (input.key !== undefined && input.key !== '');
    if (needsEncrypt && !this.encrypt) throw new Error('当前系统不支持安全存储');

    if (input.clearToken) cfg.tokenCipher = null;
    if (input.token !== undefined && input.token !== '') cfg.tokenCipher = this.encrypt(String(input.token));
    if (input.clearKey) cfg.keyCipher = null;
    if (input.key !== undefined && input.key !== '') cfg.keyCipher = this.encrypt(String(input.key));
    if (input.token !== undefined || input.key !== undefined) cfg.lastCheckAt = Date.now();

    writeJsonAtomic(this.file, cfg);
    return this.status();
  }

  getCredentials() {
    const cfg = this._read();
    if (!cfg.baseUrl) throw new Error('还未配置同步地址');
    if (!this.decrypt) throw new Error('无法读取同步凭据');
    return {
      baseUrl: cfg.baseUrl,
      hostHeader: cfg.hostHeader,
      token: cfg.tokenCipher ? this.decrypt(cfg.tokenCipher) : '',
      key: cfg.keyCipher ? this.decrypt(cfg.keyCipher) : '',
      encryption: Boolean(cfg.encryption),
      allowHttp: Boolean(cfg.allowHttp),
      deviceId: cfg.deviceId,
    };
  }

  setLastCheck(ms) {
    const cfg = this._read();
    cfg.lastCheckAt = Number(ms) || Date.now();
    writeJsonAtomic(this.file, cfg);
  }

  _readState() {
    return readJson(this.stateFile, { sessions: {} });
  }

  getSessionState(sessionId) {
    return this._readState().sessions[sessionId] || null;
  }

  listSessionState() {
    return this._readState().sessions || {};
  }

  setSessionState(sessionId, patch) {
    const state = this._readState();
    state.sessions = state.sessions || {};
    state.sessions[sessionId] = {
      ...(state.sessions[sessionId] || {}),
      ...patch,
      syncedAt: Date.now(),
    };
    writeJsonAtomic(this.stateFile, state);
  }

  removeSessionState(sessionId) {
    const state = this._readState();
    if (state.sessions) delete state.sessions[sessionId];
    writeJsonAtomic(this.stateFile, state);
  }
}

module.exports = {
  SyncStore,
  normalizeBaseUrl,
  normalizeHostHeader,
};
