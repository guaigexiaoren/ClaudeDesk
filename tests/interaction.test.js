'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SessionManager } = require('../electron/session');

const QUESTIONS = [
  {
    question: '用哪个 Markdown 库？',
    header: '库',
    options: [
      { label: 'marked', description: '轻量' },
      { label: 'remark', description: '插件多' },
    ],
  },
];

test('AskUserQuestion 返回原始问题与用户答案', async () => {
  const session = new SessionManager();
  let request = null;
  session.on('question', (payload) => {
    request = payload;
  });

  const pending = session._askPermission('AskUserQuestion', { questions: QUESTIONS }, {});
  assert.ok(request, '应该发出 question 事件');

  session.respondQuestion(request.id, { answers: { '用哪个 Markdown 库？': 'marked' } });
  const result = await pending;

  assert.equal(result.behavior, 'allow');
  assert.deepEqual(result.updatedInput.questions, QUESTIONS);
  assert.deepEqual(result.updatedInput.answers, { '用哪个 Markdown 库？': 'marked' });
});

test('AskUserQuestion 跳过时回传 response', async () => {
  const session = new SessionManager();
  let request = null;
  session.on('question', (payload) => {
    request = payload;
  });

  const pending = session._askPermission('AskUserQuestion', { questions: QUESTIONS }, {});
  session.respondQuestion(request.id, { response: '用户跳过了这些问题。' });
  const result = await pending;

  assert.equal(result.updatedInput.response, '用户跳过了这些问题。');
  assert.equal(result.updatedInput.answers, undefined);
});

test('ExitPlanMode 批准后带回计划原文', async () => {
  const session = new SessionManager();
  let request = null;
  session.on('plan', (payload) => {
    request = payload;
  });

  const input = { plan: '# 计划\n1. 改 A', planFilePath: 'C:/x/plan.md' };
  const pending = session._askPermission('ExitPlanMode', input, { toolUseID: 'tu-1' });
  assert.equal(request.plan, '# 计划\n1. 改 A');
  assert.equal(request.toolUseId, 'tu-1');

  session.respondPlan(request.id, 'approve');
  const result = await pending;

  assert.equal(result.behavior, 'allow');
  assert.equal(result.updatedInput.plan, '# 计划\n1. 改 A');
});

test('ExitPlanMode 拒绝时提示继续修改', async () => {
  const session = new SessionManager();
  let request = null;
  session.on('plan', (payload) => {
    request = payload;
  });

  const pending = session._askPermission('ExitPlanMode', { plan: '草案' }, {});
  session.respondPlan(request.id, 'reject');
  const result = await pending;

  assert.equal(result.behavior, 'deny');
  assert.match(result.message, /计划/);
});

test('ExitPlanMode 没有 toolUseID 时为空字符串', async () => {
  const session = new SessionManager();
  let request = null;
  session.on('plan', (payload) => {
    request = payload;
  });

  const pending = session._askPermission('ExitPlanMode', { plan: '草案' }, {});
  assert.equal(request.toolUseId, '');
  session.respondPlan(request.id, 'reject');
  await pending;
});

test('普通工具仍然走权限回调', async () => {
  const session = new SessionManager();
  let request = null;
  session.on('permission', (payload) => {
    request = payload;
  });

  const pending = session._askPermission('Bash', { command: 'echo 1' }, { suggestions: [] });
  assert.equal(request.toolName, 'Bash');

  session.respondPermission(request.id, 'allow');
  const result = await pending;

  assert.equal(result.behavior, 'allow');
  assert.equal(result.updatedInput, undefined);
});

test('计划模式下普通工具自动允许，不再弹权限', async () => {
  const session = new SessionManager();
  session.permissionMode = 'plan';
  let request = null;
  session.on('permission', (payload) => {
    request = payload;
  });

  const result = await session._askPermission('Bash', { command: 'echo 1' }, {});
  assert.equal(result.behavior, 'allow');
  assert.equal(request, null);
});

test('计划模式下提问走问答事件并可回填答案', async () => {
  const session = new SessionManager();
  session.permissionMode = 'plan';

  let question = null;
  session.on('question', (payload) => {
    question = payload;
  });
  const questionPending = session._askPermission(
    'AskUserQuestion',
    { questions: QUESTIONS },
    {}
  );
  assert.ok(question, '计划模式下应该发出 question 事件');
  session.respondQuestion(question.id, {
    answers: { '用哪个 Markdown 库？': 'marked' },
  });
  const questionResult = await questionPending;
  assert.equal(questionResult.behavior, 'allow');
  assert.deepEqual(questionResult.updatedInput.answers, { '用哪个 Markdown 库？': 'marked' });

  let plan = null;
  session.on('plan', (payload) => {
    plan = payload;
  });
  const planPending = session._askPermission('ExitPlanMode', { plan: '草案' }, {});
  assert.ok(plan);
  session.respondPlan(plan.id, 'approve');
  assert.equal((await planPending).behavior, 'allow');
});

test('切换权限模式失败时保留旧模式', async () => {
  const session = new SessionManager();
  session.permissionMode = 'plan';
  session.query = {
    setPermissionMode: async () => {
      throw new Error('切换失败');
    },
  };

  await assert.rejects(() => session.setPermissionMode('default'), /切换失败/);
  assert.equal(session.permissionMode, 'plan');
});

test('interrupt 会拒绝挂起的权限并中断查询', async () => {
  const session = new SessionManager();
  let request = null;
  session.on('permission', (payload) => {
    request = payload;
  });
  const pending = session._askPermission('Bash', { command: 'echo 1' }, {});
  assert.ok(request);

  let interrupted = false;
  session.query = {
    interrupt: async () => {
      interrupted = true;
    },
  };

  const result = await session.interrupt();
  assert.equal(result.ok, true);
  assert.equal(interrupted, true);

  const settled = await pending;
  assert.equal(settled.behavior, 'deny');
  assert.match(settled.message, /停止/);
});

test('没有活动查询时 interrupt 返回 false', async () => {
  const session = new SessionManager();
  const result = await session.interrupt();
  assert.equal(result.ok, false);
});

test('新版 ExitPlanMode 从计划文件写入中回填计划正文', async () => {
  const session = new SessionManager();
  session._trackPlanWrite({
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          name: 'Write',
          input: {
            file_path: '/Users/me/.claude/plans/example.md',
            content: '# 计划\n1. 改 A\n2. 改 B',
          },
        },
      ],
    },
  });

  let request = null;
  session.on('plan', (payload) => {
    request = payload;
  });
  const pending = session._askPermission('ExitPlanMode', {}, { toolUseID: 'tu-plan' });
  assert.equal(request.plan, '# 计划\n1. 改 A\n2. 改 B');
  assert.equal(request.planFilePath, '/Users/me/.claude/plans/example.md');

  session.respondPlan(request.id, 'approve');
  await pending;
  assert.equal(session.lastPlanFile, null, '计划结算后清空缓存的计划正文');
});

test('ExitPlanMode 从计划文件读取最新正文，长度与文件一致', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-plan-'));
  const plans = path.join(dir, '.claude', 'plans');
  fs.mkdirSync(plans, { recursive: true });
  const file = path.join(plans, 'plan.md');
  const finalPlan = '# 最终计划\n\n1. 第一步\n2. 第二步\n3. 第三步\n';
  fs.writeFileSync(file, finalPlan);

  const session = new SessionManager();
  session._trackPlanWrite({
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          name: 'Write',
          input: { file_path: file, content: '# 旧计划（已过期）' },
        },
      ],
    },
  });

  let request = null;
  session.on('plan', (payload) => {
    request = payload;
  });
  const pending = session._askPermission('ExitPlanMode', {}, {});
  assert.equal(request.plan, finalPlan);
  assert.equal(request.planFilePath, file);

  session.respondPlan(request.id, 'approve');
  await pending;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('普通文件写入不会被当成计划文件', async () => {
  const session = new SessionManager();
  session._trackPlanWrite({
    type: 'assistant',
    message: {
      content: [
        { type: 'tool_use', name: 'Write', input: { file_path: '/tmp/note.md', content: 'x' } },
        { type: 'tool_use', name: 'Read', input: { file_path: '/Users/me/.claude/plans/a.md' } },
      ],
    },
  });
  assert.equal(session.lastPlanFile, null);
});
