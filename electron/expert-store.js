'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { normalizeSessionPrefs } = require('./session-config');

const PERMISSION_MODES = new Set(['default', 'plan', 'auto', 'bypassPermissions']);

function clean(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

class ExpertStore {
  constructor({ dir } = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'experts.json');
    this.data = { experts: [] };
    this._load();
  }

  _load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && Array.isArray(parsed.experts)) this.data = { experts: parsed.experts };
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

  _clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  list() {
    return this._clone(this.data.experts);
  }

  get(id) {
    const found = this.data.experts.find((item) => item.id === id);
    return found ? this._clone(found) : null;
  }

  save(input = {}) {
    const name = clean(input.name, 80);
    if (!name) throw new Error('请填写专家名称');
    const prompt = clean(input.prompt, 20_000);
    if (!prompt) throw new Error('请填写专家提示词');
    const skills = Array.isArray(input.skills)
      ? input.skills.map((item) => clean(item, 80)).filter(Boolean).slice(0, 30)
      : [];
    const current = input.id
      ? this.data.experts.find((item) => item.id === input.id) || null
      : null;
    const expert = {
      id: current?.id || randomUUID(),
      name,
      description: clean(input.description, 500),
      prompt,
      model: clean(input.model, 120) || 'default',
      effortLevel: normalizeSessionPrefs({ effortLevel: input.effortLevel }).effortLevel,
      permissionMode: PERMISSION_MODES.has(input.permissionMode)
        ? input.permissionMode
        : 'auto',
      skills,
      createdAt: Number(current?.createdAt) || Date.now(),
      updatedAt: Date.now(),
    };
    const index = this.data.experts.findIndex((item) => item.id === expert.id);
    if (index >= 0) this.data.experts[index] = expert;
    else this.data.experts.push(expert);
    this._save();
    return this._clone(expert);
  }

  remove(id) {
    const before = this.data.experts.length;
    this.data.experts = this.data.experts.filter((item) => item.id !== id);
    if (this.data.experts.length === before) return false;
    this._save();
    return true;
  }
}

module.exports = { ExpertStore };
