'use strict';

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

class SyncClientError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'SyncClientError';
    this.code = options.code || '';
    this.status = options.status || 0;
    this.data = options.data || null;
  }
}

function httpRequest({ method = 'GET', url, headers = {}, body, timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      reject(new SyncClientError(`地址无效：${error.message}`));
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const options = {
      method,
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      headers,
      timeout: timeoutMs,
    };
    if (isHttps && headers.Host) options.servername = headers.Host;
    const req = transport.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('timeout', () => req.destroy(new SyncClientError('请求超时', { code: 'timeout' })));
    req.on('error', (error) => reject(new SyncClientError(error.message, { code: 'network' })));
    if (body && body.length) req.write(body);
    req.end();
  });
}

class SyncClient {
  constructor({
    baseUrl,
    hostHeader = '',
    token = '',
    allowHttp = false,
    timeoutMs = 30000,
    request = httpRequest,
  }) {
    this.baseUrl = String(baseUrl || '').trim();
    this.hostHeader = String(hostHeader || '').trim();
    this.token = String(token || '');
    this.allowHttp = Boolean(allowHttp);
    this.timeoutMs = timeoutMs;
    this.request = request;
    if (!this.baseUrl) throw new SyncClientError('未配置同步地址');
    const url = new URL(this.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new SyncClientError('同步地址只支持 http/https');
    if (url.username || url.password) throw new SyncClientError('同步地址不要带账号密码');
    if (url.protocol === 'http:' && !this.allowHttp) {
      throw new SyncClientError('当前是 HTTP 连接，请在设置里显式允许 HTTP');
    }
  }

  _url(action, query = {}) {
    const params = new URLSearchParams({ action, ...query });
    const sep = this.baseUrl.includes('?') ? '&' : '?';
    return `${this.baseUrl}${sep}${params.toString()}`;
  }

  _headers(extra = {}, bodyLength = 0) {
    const headers = {
      'X-Sync-Token': this.token,
      'Content-Length': String(bodyLength),
    };
    if (this.hostHeader) headers.Host = this.hostHeader;
    return { ...headers, ...extra };
  }

  async _json(action, query = {}, body = null) {
    const payload = body === null ? null : Buffer.from(body, 'utf8');
    const headers = this._headers(
      payload ? { 'Content-Type': 'application/json; charset=utf-8' } : {},
      payload ? payload.length : 0
    );
    const res = await this.request({
      method: 'POST',
      url: this._url(action, query),
      headers,
      body: payload,
      timeoutMs: this.timeoutMs,
    });
    const text = res.body.toString('utf8');
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new SyncClientError(`响应不是 JSON（HTTP ${res.status}）`, {
        status: res.status,
        data: text.slice(0, 300),
      });
    }
    if (res.status >= 400 || data.ok === false) {
      throw new SyncClientError(data.error || `HTTP ${res.status}`, {
        code: data.code || 'http_error',
        status: res.status,
        data,
      });
    }
    return data;
  }

  async _raw(action, query = {}, body = null) {
    const payload = body === null ? null : body;
    const headers = this._headers(
      payload ? { 'Content-Type': 'application/octet-stream' } : {},
      payload ? payload.length : 0
    );
    return this.request({
      method: payload ? 'POST' : 'GET',
      url: this._url(action, query),
      headers,
      body: payload,
      timeoutMs: this.timeoutMs,
    });
  }

  ping() {
    return this._json('ping');
  }

  stats() {
    return this._json('stats');
  }

  list(options = {}) {
    return this._json('list', options);
  }

  putInit(meta) {
    return this._json('put-init', {}, JSON.stringify(meta));
  }

  async putChunk(uploadId, index, buffer) {
    const sha = crypto.createHash('sha256').update(buffer).digest('hex');
    const headers = this._headers(
      {
        'Content-Type': 'application/octet-stream',
        'X-Sync-Chunk-Sha256': sha,
      },
      buffer.length
    );
    const res = await this.request({
      method: 'POST',
      url: this._url('put-chunk', { uploadId, index: String(index) }),
      headers,
      body: buffer,
      timeoutMs: this.timeoutMs,
    });
    const data = JSON.parse(res.body.toString('utf8') || '{}');
    if (res.status >= 400 || data.ok === false) {
      throw new SyncClientError(data.error || `HTTP ${res.status}`, {
        code: data.code || 'http_error',
        status: res.status,
        data,
      });
    }
    return data;
  }

  putFinish(uploadId) {
    return this._json('put-finish', {}, JSON.stringify({ uploadId }));
  }

  putAbort(uploadId) {
    return this._json('put-abort', {}, JSON.stringify({ uploadId }));
  }

  getMeta(sessionId) {
    return this._json('get-meta', { sessionId });
  }

  async getChunk(sessionId, index) {
    const res = await this._raw('get-chunk', { sessionId, index: String(index) });
    if (res.status >= 400) {
      let data = null;
      try {
        data = JSON.parse(res.body.toString('utf8'));
      } catch {
        /* 非 JSON 错误 */
      }
      throw new SyncClientError(data?.error || `HTTP ${res.status}`, {
        code: data?.code || 'http_error',
        status: res.status,
        data,
      });
    }
    return {
      body: res.body,
      sha256: String(res.headers['x-sync-chunk-sha256'] || ''),
    };
  }

  delete(sessionIds, options = {}) {
    const payload = JSON.stringify({
      sessionIds,
      deviceId: options.deviceId || '',
      note: options.note || '',
    });
    return this._json('delete', {}, payload);
  }

  prune() {
    return this._json('prune');
  }

  async upload({ meta, stored, chunkBytes, onProgress }) {
    const init = await this.putInit(meta);
    if (init.unchanged) return { unchanged: true, revision: init.revision };
    const uploadId = init.uploadId;
    const size = chunkBytes || meta.chunkBytes;
    const total = Math.max(1, Math.ceil(stored.length / size));
    try {
      for (let index = 0; index < total; index += 1) {
        const start = index * size;
        const chunk = stored.subarray(start, start + size);
        await this.putChunk(uploadId, index, chunk);
        if (onProgress) onProgress({ index: index + 1, total, bytes: chunk.length });
      }
      const finished = await this.putFinish(uploadId);
      return { ...finished, uploadId };
    } catch (error) {
      try {
        await this.putAbort(uploadId);
      } catch {
        /* abort 失败不影响原错误 */
      }
      throw error;
    }
  }

  async download(meta, { onProgress } = {}) {
    const parts = [];
    const total = Math.max(1, Number(meta.chunkCount) || 1);
    for (let index = 0; index < total; index += 1) {
      const chunk = await this.getChunk(meta.sessionId, index);
      parts.push(chunk.body);
      if (onProgress) onProgress({ index: index + 1, total, bytes: chunk.body.length });
    }
    return Buffer.concat(parts);
  }
}

module.exports = {
  SyncClient,
  SyncClientError,
  httpRequest,
};
