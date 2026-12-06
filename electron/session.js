'use strict';

const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { withDarwinPath } = require('./platform-path');
const {
  DEFAULT_AUTO_COMPACT_WINDOW,
  normalizeEffortLevel,
  normalizeAutoCompactWindow,
} = require('./session-config');

/**
 * 一个可以被异步 for-await 消费的消息队列，用来把界面发来的消息喂给 SDK。
 */
class MessageQueue {
  constructor() {
    this.items = [];
    this.waiters = [];
    this.closed = false;
  }

  push(item) {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close() {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift();
        continue;
      }
      if (this.closed) return;
      const next = await new Promise((resolve) => this.waiters.push(resolve));
      if (next.done) return;
      yield next.value;
    }
  }
}

/**
 * 封装 Agent SDK：负责启动/恢复会话、发送消息、权限回调、中断和关闭。
 * 对外只抛事件，不直接碰窗口。
 */
class SessionManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.claudeExecutable = options.claudeExecutable || null;
    this.query = null;
    this.queue = null;
    this.controller = null;
    this.sessionId = null;
    this.cwd = null;
    this.model = null;
    this.effortLevel = '';
    this.autoCompactWindow = DEFAULT_AUTO_COMPACT_WINDOW;
    this.permissionMode = 'default';
    this.status = 'idle';
    this.pendingPermissions = new Map();
    // 新版 CLI 的 ExitPlanMode 不再传计划正文，需要从写计划文件的工具调用里补
    this.lastPlanFile = null;
    this.starting = false;
    this.cancelStart = false;
    this.closedByUser = false;
    // 用量记录用的供应商快照：会话启动后不随设置页切换而改变
    this.providerName = '系统 / CC Switch';
    this.providerPricing = null;
    this.providerMultiplier = 1;
    this.providerProfile = null;
    this.resumed = false;
    this.costBaseline = undefined;
    this.modelUsagePrev = undefined;
    this.modelUsagePrevByModel = new Map();
  }

  _emitState(extra = {}) {
    this.emit('state', {
      status: this.status,
      sessionId: this.sessionId,
      cwd: this.cwd,
      model: this.model,
      ...extra,
    });
  }

  async start({
    cwd,
    model,
    effortLevel,
    autoCompactWindow,
    expertPrompt,
    expertSkills,
    permissionMode,
    resume,
    envOverrides,
    envUnset,
    providerName,
    providerPricing,
    providerMultiplier,
    providerProfile,
    providerSettings,
  } = {}) {
    if (this.starting) throw new Error('会话正在启动中');
    if (this.closedByUser) return { ok: false, error: '会话已关闭' };
    this.starting = true;
    this.cancelStart = false;
    try {
      await this._reset();
      // 启动期间被 session:close / 窗口重载关闭：不要再拉起新进程
      if (this.cancelStart) return { ok: false, error: '会话已关闭' };

      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      if (this.cancelStart) return { ok: false, error: '会话已关闭' };

      this.cwd = cwd || process.cwd();
      this.model = model && model !== 'default' ? model : null;
      this.effortLevel = normalizeEffortLevel(effortLevel);
      this.autoCompactWindow = normalizeAutoCompactWindow(autoCompactWindow);
      this.permissionMode = permissionMode || 'default';
      this.sessionId = resume || null;
      this.status = 'starting';
      this.queue = new MessageQueue();
      this.controller = new AbortController();
      this.providerName = providerName || '系统 / CC Switch';
      this.providerPricing = providerPricing || null;
      this.providerMultiplier = Number(providerMultiplier) || 1;
      this.providerProfile = providerProfile || null;
      this.resumed = Boolean(resume);
      this.costBaseline = undefined;
      this.modelUsagePrev = undefined;
      this.modelUsagePrevByModel = new Map();

      const baseEnv = {
        ...process.env,
        CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
        CLAUDE_AGENT_SDK_CLIENT_APP: 'claude-desk/1.0.0',
      };
      for (const name of envUnset || []) delete baseEnv[name];

      const options = {
        cwd: this.cwd,
        permissionMode: permissionMode || 'default',
        includePartialMessages: true,
        enableFileCheckpointing: true,
        abortController: this.controller,
        settingSources: ['user', 'project', 'local'],
        env: withDarwinPath({ ...baseEnv, ...(envOverrides || {}) }),
        stderr: (data) => this.emit('stderr', data),
        canUseTool: (toolName, input, opts) => this._askPermission(toolName, input, opts),
      };
      if (this.model) options.model = this.model;
      if (this.effortLevel) options.effort = this.effortLevel;
      if (typeof expertPrompt === 'string' && expertPrompt.trim()) {
        options.systemPrompt = {
          type: 'preset',
          preset: 'claude_code',
          append: expertPrompt.trim(),
          snapshot: true,
        };
      }
      if (Array.isArray(expertSkills) && expertSkills.length > 0) {
        options.skills = expertSkills;
      }
      if (resume) options.resume = resume;
      // flag 设置层优先于用户 ~/.claude/settings.json，避免 CC Switch 的 env 覆盖供应商配置
      options.settings = {
        ...(providerSettings && typeof providerSettings === 'object' ? providerSettings : {}),
        autoCompactWindow: this.autoCompactWindow,
      };
      if (this.effortLevel) options.settings.effortLevel = this.effortLevel;
      if (this.claudeExecutable) options.pathToClaudeCodeExecutable = this.claudeExecutable;
      // 始终允许切换到「全部放行」：不传这个标志时，会话中途 setPermissionMode('bypassPermissions') 会被 CLI 忽略
      options.allowDangerouslySkipPermissions = true;

      try {
        this.query = query({ prompt: this.queue, options });
      } catch (err) {
        this.queue?.close();
        this.queue = null;
        this.controller?.abort();
        this.controller = null;
        this.status = 'idle';
        throw err;
      }
      const activeQuery = this.query;
      try {
        this.query
          .initializationResult()
          .then((info) => {
            if (this.query !== activeQuery) return;
            if (info?.commands?.length) this.emit('commands', info.commands);
          })
          .catch(() => {});
      } catch {
        // 老版本 CLI 可能不支持，忽略即可
      }
      this._pump(activeQuery);
      this._emitState();
      return { ok: true, sessionId: this.sessionId };
    } finally {
      this.starting = false;
    }
  }

  async _pump(activeQuery) {
    const isCurrent = () => this.query === activeQuery;
    try {
      for await (const message of activeQuery) {
        if (!isCurrent()) return;
        if (message.type === 'system' && message.subtype === 'init') {
          this.sessionId = message.session_id;
          this.model = message.model || this.model;
          this.cwd = message.cwd || this.cwd;
          if (this.status !== 'running') this.status = 'idle';
          this._emitState({ tools: message.tools, claudeCodeVersion: message.claude_code_version });
        }
        if (message.type === 'assistant') {
          this.status = 'running';
          this._trackPlanWrite(message);
        }
        if (message.type === 'result') {
          this.status = 'idle';
          this._emitState({ costUsd: message.total_cost_usd, durationMs: message.duration_ms });
        }
        this.emit('message', message);
      }
      if (!isCurrent()) return;
      this.status = 'idle';
      this._settlePending('会话已结束。');
      this.query = null;
      if (this.queue) {
        this.queue.close();
        this.queue = null;
      }
      this._emitState({ ended: true });
    } catch (err) {
      if (!isCurrent()) return;
      const aborted = Boolean(this.controller?.signal.aborted);
      this._settlePending(aborted ? '会话已中断。' : '会话异常结束。');
      this.status = 'idle';
      this.query = null;
      if (this.queue) {
        this.queue.close();
        this.queue = null;
      }
      if (aborted) {
        this._emitState();
      } else {
        this.emit('error', err);
        this._emitState({ ended: true });
      }
    }
  }

  send(content, options = {}) {
    if (!this.queue || !this.query) throw new Error('会话尚未启动');
    const hasContent =
      typeof content === 'string'
        ? content.trim().length > 0
        : Array.isArray(content) && content.length > 0;
    if (!hasContent) return { ok: false };

    const message = {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      uuid: randomUUID(),
      origin: { kind: 'human' },
    };
    if (options.priority) message.priority = options.priority;

    this.status = 'running';
    this._emitState();
    this.queue.push(message);
    return { ok: true, uuid: message.uuid };
  }

  /** 记录 ~/.claude/plans 的计划文件路径与最近一次写入内容。 */
  _trackPlanWrite(message) {
    const content = message?.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block?.type !== 'tool_use') continue;
      const filePath = block.input?.file_path;
      if (typeof filePath !== 'string') continue;
      if (!/[\\/]\.claude[\\/]plans[\\/][^\\/]+\.md$/i.test(filePath)) continue;
      if (block.name === 'Write' && typeof block.input?.content === 'string') {
        this.lastPlanFile = { plan: block.input.content, planFilePath: filePath };
      } else if (block.name === 'Edit' || block.name === 'MultiEdit') {
        // 计划文件被追加编辑时，路径仍要记住；正文在 ExitPlanMode 时从磁盘读取。
        this.lastPlanFile = { ...(this.lastPlanFile || {}), planFilePath: filePath };
      }
    }
  }

  _askPermission(toolName, input, opts = {}) {
    // 计划模式下普通工具自动允许；AskUserQuestion 仍走问答事件，允许模型先和用户对齐需求。
    // ExitPlanMode 走计划审批，计划模式下的普通工具不打断用户。
    if (
      this.permissionMode === 'plan' &&
      toolName !== 'ExitPlanMode' &&
      toolName !== 'AskUserQuestion'
    ) {
      return Promise.resolve({ behavior: 'allow' });
    }
    return new Promise((resolve) => {
      const id = randomUUID();
      this.pendingPermissions.set(id, { resolve, input, suggestions: opts.suggestions });

      if (toolName === 'AskUserQuestion') {
        this.emit('question', {
          id,
          toolName,
          questions: Array.isArray(input?.questions) ? input.questions : [],
        });
        return;
      }

      if (toolName === 'ExitPlanMode') {
        const captured = this.lastPlanFile || {};
        const planFilePath = input?.planFilePath || captured.planFilePath || '';
        let plan =
          typeof input?.plan === 'string' && input.plan ? input.plan : captured.plan || '';
        // 计划文件可能在 Write 之后又被 Edit/MultiEdit 修改，直接读磁盘保证长度与文件一致。
        if (planFilePath) {
          try {
            const text = fs.readFileSync(planFilePath, 'utf8');
            if (text.trim()) plan = text;
          } catch {
            // 文件不可读时保留 input/captured 的内容
          }
        }
        this.emit('plan', {
          id,
          toolUseId: typeof opts.toolUseID === 'string' ? opts.toolUseID : '',
          toolName,
          plan,
          planFilePath,
        });
        return;
      }

      this.emit('permission', {
        id,
        toolName,
        input,
        title: opts.title,
        displayName: opts.displayName,
        description: opts.description,
        decisionReason: opts.decisionReason,
        blockedPath: opts.blockedPath,
        canAlwaysAllow: Array.isArray(opts.suggestions) && opts.suggestions.length > 0,
      });
    });
  }

  respondQuestion(id, { answers, response } = {}) {
    const entry = this.pendingPermissions.get(id);
    if (!entry) return { ok: false };
    this.pendingPermissions.delete(id);

    const updatedInput = { ...entry.input, questions: entry.input?.questions ?? [] };
    if (answers && Object.keys(answers).length > 0) updatedInput.answers = answers;
    if (response) updatedInput.response = response;

    entry.resolve({ behavior: 'allow', updatedInput });
    return { ok: true };
  }

  respondPlan(id, decision, editedPlan, feedback) {
    const entry = this.pendingPermissions.get(id);
    if (!entry) return { ok: false };
    this.pendingPermissions.delete(id);
    this.lastPlanFile = null;

    if (decision !== 'approve') {
      const note = typeof feedback === 'string' ? feedback.trim() : '';
      entry.resolve({
        behavior: 'deny',
        message: note
          ? `用户拒绝了计划，并提出了修改意见：${note}`
          : '用户没有批准这个计划，请继续完善计划后再提交。',
      });
      return { ok: true };
    }

    const updatedInput = { ...entry.input };
    if (typeof editedPlan === 'string' && editedPlan.trim()) updatedInput.plan = editedPlan;
    entry.resolve({ behavior: 'allow', updatedInput });
    return { ok: true };
  }

  respondPermission(id, decision) {
    const entry = this.pendingPermissions.get(id);
    if (!entry) return { ok: false };
    this.pendingPermissions.delete(id);
    if (decision === 'deny') {
      entry.resolve({ behavior: 'deny', message: '用户拒绝了这次操作。' });
    } else if (decision === 'allow-session') {
      entry.resolve({ behavior: 'allow', updatedPermissions: entry.suggestions });
    } else if (decision === 'allow') {
      entry.resolve({ behavior: 'allow' });
    } else {
      entry.resolve({ behavior: 'deny', message: '未知的权限决定，已拒绝。' });
    }
    return { ok: true };
  }

  async interrupt() {
    if (!this.query) return { ok: false };
    this._settlePending('用户停止了当前回合。');
    await this.query.interrupt();
    return { ok: true };
  }

  async stopTask(taskId) {
    if (!this.query || !taskId) return { ok: false };
    await this.query.stopTask(taskId);
    return { ok: true };
  }

  async getContextUsage() {
    if (!this.query || typeof this.query.getContextUsage !== 'function') return null;
    try {
      return await this.query.getContextUsage({ detail: 'summary' });
    } catch {
      return null;
    }
  }

  /** 运行中切换模型、思考强度和自动压缩窗口；失败时让调用方提示重开会话。 */
  async configure({ model, effortLevel, autoCompactWindow } = {}) {
    if (!this.query) {
      return { ok: false, error: '会话尚未启动', needsRestart: true };
    }
    try {
      if (model !== undefined) {
        const next = model && model !== 'default' ? model : undefined;
        await this.query.setModel(next);
        this.model = next || null;
      }
      const settings = {};
      if (effortLevel !== undefined) {
        this.effortLevel = normalizeEffortLevel(effortLevel);
        settings.effortLevel = this.effortLevel || null;
      }
      if (autoCompactWindow !== undefined) {
        this.autoCompactWindow = normalizeAutoCompactWindow(autoCompactWindow);
        settings.autoCompactWindow = this.autoCompactWindow;
      }
      if (Object.keys(settings).length > 0) {
        await this.query.applyFlagSettings(settings);
      }
      return {
        ok: true,
        model: this.model || 'default',
        effortLevel: this.effortLevel,
        autoCompactWindow: this.autoCompactWindow,
      };
    } catch (error) {
      return {
        ok: false,
        error: error?.message || String(error),
        needsRestart: true,
      };
    }
  }

  async setPermissionMode(mode) {
    if (!this.query) throw new Error('会话尚未启动');
    const next = mode || 'default';
    await this.query.setPermissionMode(next);
    this.permissionMode = next;
    return { ok: true };
  }

  async rewindFiles(userMessageId, options = {}) {
    if (!this.query) throw new Error('会话尚未启动');
    return this.query.rewindFiles(userMessageId, options);
  }

  _settlePending(message) {
    for (const [, entry] of this.pendingPermissions) {
      entry.resolve({ behavior: 'deny', message });
    }
    this.pendingPermissions.clear();
  }

  async close() {
    // 启动过程中被关闭：让 start() 在下一个检查点放弃拉起 CLI
    if (this.starting) this.cancelStart = true;
    return this._reset();
  }

  async _reset() {
    this._settlePending('会话已关闭。');
    if (this.queue) {
      this.queue.close();
      this.queue = null;
    }
    if (this.query) {
      try {
        this.query.close();
      } catch (err) {
        console.error('[session] 关闭查询失败:', err);
      }
      this.query = null;
    }
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
    }
    this.status = 'idle';
    return { ok: true };
  }
}

module.exports = { SessionManager, MessageQueue };
