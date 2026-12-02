'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFile } = require('node:child_process');
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  safeStorage,
  screen,
  shell,
} = require('electron');

const { Store } = require('./store');
const {
  LibraryStore,
  classifyLibraryPreview,
  PREVIEW_IMAGE_BYTES,
  PREVIEW_TEXT_BYTES,
} = require('./library-store');
const { SessionManager } = require('./session');
const { ScheduleStore } = require('./schedule-store');
const { ScheduleManager } = require('./schedule-manager');
const { THEME_BACKGROUNDS } = require('../renderer/theme.js');
const { resolveAccent } = require('../renderer/accent.js');
const { ProviderStore, buildProviderEnv } = require('./provider-store');
const {
  appendUsage,
  readUsage,
  summarize,
  rangeSince,
  costFromUsage,
  usageFromResult,
  usageFromModelUsage,
  aggregateModelUsage,
  diffUsage,
} = require('./usage-log');
const {
  MODELS_DEV_URL,
  MODELS_DEV_REFRESH_MS,
  ModelsDevPricingStore,
  resolvePricing,
  deepSeekSlot,
} = require('./pricing');
const {
  collectEnvStatus,
  resolveEnvAction,
  buildWingetScript,
  runCommand,
  versionFrom,
  findCcSwitchPath,
  FALLBACK_URLS,
} = require('./env-status');
const { readClaudeMd, writeClaudeMd } = require('./global-rules');
const { withDarwinPath } = require('./platform-path');
const { addMcpServer, removeMcpServer } = require('./mcp-config');
const { findSessionTranscript, readPreCompactPage } = require('./transcript');
const {
  skillsRoot,
  listSkills,
  installSkillFromDir,
  removeSkill,
} = require('./skills');
const { evaluateUpdate, pickNewestCommit } = require('./update-check');
const {
  assertUuid,
  scanLocalSessions,
  buildUpload,
  decodeDownload,
  rewriteJsonl,
  writeImportedSession,
  encodeProjectDir,
  generateKeyBase64,
  parseKeyBase64,
} = require('./session-sync');
const { SyncClient } = require('./sync-client');
const { SyncStore } = require('./sync-config');
const { randomUUID } = require('node:crypto');

const IS_SMOKE =
  process.argv.includes('--smoke') ||
  process.argv.includes('--smoke-chat') ||
  process.argv.includes('--smoke-perm') ||
  process.argv.includes('--smoke-ui') ||
  process.argv.includes('--smoke-plan') ||
  process.argv.includes('--smoke-question') ||
  process.argv.includes('--smoke-bypass') ||
  process.argv.includes('--smoke-steer');
const IS_SMOKE_CHAT = process.argv.includes('--smoke-chat') || process.argv.includes('--smoke-perm');
const IS_SMOKE_PERM = process.argv.includes('--smoke-perm');
const IS_SMOKE_UI = process.argv.includes('--smoke-ui');
const IS_SMOKE_PLAN = process.argv.includes('--smoke-plan');
const IS_SMOKE_QUESTION = process.argv.includes('--smoke-question');
const IS_SMOKE_BYPASS = process.argv.includes('--smoke-bypass');
const IS_SMOKE_STEER = process.argv.includes('--smoke-steer');

const UPDATE_REPO = 'guaigexiaoren/ClaudeDesk';
const UPDATE_BRANCH = 'main';
const UPDATE_API_BASE = `https://api.github.com/repos/${UPDATE_REPO}`;
const UPDATE_BRANCHES_API = `${UPDATE_API_BASE}/branches?per_page=100`;
const UPDATE_COMMIT_API = `${UPDATE_API_BASE}/commits`;
const UPDATE_COMMITS_API = `${UPDATE_COMMIT_API}/${UPDATE_BRANCH}`;
const UPDATE_PACKAGE_API = `${UPDATE_API_BASE}/contents/package.json?ref=${UPDATE_BRANCH}`;
const UPDATE_REPO_URL = `https://github.com/${UPDATE_REPO}`;

function readBuildInfo() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'build-info.json'), 'utf8'));
  } catch {
    return { version: app.getVersion(), commit: '', branch: '', dirty: false, builtAt: '' };
  }
}

const BUILD_INFO = readBuildInfo();

let mainWindow = null;
let quickWindow = null;
let tray = null;
let store = null;
let providerStore = null;
let pricingStore = null;
let libraryStore = null;
let scheduleStore = null;
let scheduleManager = null;
let syncStore = null;
let usageFile = '';
// 多个对话可以同时运行：key 由渲染进程生成，每个 key 对应一个独立的会话进程
const sessions = new Map();
let focusedKey = null;
let isQuitting = false;
let idleTimer = null;
const QUICK_SHORTCUT =
  process.platform === 'darwin'
    ? 'CommandOrControl+Shift+Space'
    : 'CommandOrControl+Alt+Space';
const IDLE_CLOSE_MS = Number(process.env.CLAUDE_DESK_IDLE_MS) || 30 * 60 * 1000;
const IDLE_CHECK_MS = Math.min(60_000, IDLE_CLOSE_MS);

function windowTheme() {
  if (store.get().theme === 'pure') return 'pure';
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

function createWindow() {
  const settings = store.get();
  const bounds = settings.windowBounds || {};
  const isMac = process.platform === 'darwin';
  const theme = windowTheme();

  mainWindow = new BrowserWindow({
    width: bounds.width || 1320,
    height: bounds.height || 880,
    x: bounds.x,
    y: bounds.y,
    minWidth: 960,
    minHeight: 640,
    show: !IS_SMOKE,
    backgroundColor: isMac ? '#00000000' : THEME_BACKGROUNDS[theme],
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 18, y: 18 },
          vibrancy: 'sidebar',
          visualEffectState: 'active',
          transparent: true,
        }
      : {}),
    title: 'ClaudeDesk',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  let rendererLoaded = false;
  mainWindow.webContents.on('did-finish-load', () => {
    rendererLoaded = true;
  });
  // 页面刷新/渲染进程崩溃后，旧会话进程会变成无法关闭的孤儿，这里统一回收
  mainWindow.webContents.on('did-start-loading', () => {
    if (!rendererLoaded) return;
    rendererLoaded = false;
    closeAllSessions();
  });
  mainWindow.webContents.on('render-process-gone', () => {
    rendererLoaded = false;
    closeAllSessions();
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    if (!IS_SMOKE) mainWindow.show();
  });

  if (IS_SMOKE) {
    mainWindow.webContents.on('console-message', (event) => {
      const text = event?.message ?? '';
      const level = event?.level ?? '';
      console.log(`[renderer:${level}] ${text}`);
    });
    mainWindow.webContents.on('did-fail-load', (_event, code, description) => {
      console.error('SMOKE_FAIL_LOAD', code, description);
    });
    mainWindow.webContents.on('render-process-gone', (_event, details) => {
      console.error('SMOKE_RENDERER_GONE', JSON.stringify(details));
    });
  }

  mainWindow.webContents.once('did-finish-load', () => {
    if (!IS_SMOKE) return;
    console.log('SMOKE_OK');
    if (IS_SMOKE_STEER) {
      runSteerSmoke();
      return;
    }
    if (IS_SMOKE_BYPASS) {
      runBypassSmoke();
      return;
    }
    if (IS_SMOKE_QUESTION) {
      runQuestionSmoke();
      return;
    }
    if (IS_SMOKE_PLAN) {
      runPlanSmoke();
      return;
    }
    if (IS_SMOKE_UI) {
      runUiSmoke();
      return;
    }
    if (IS_SMOKE_CHAT) {
      runChatSmoke();
      return;
    }
    setTimeout(async () => {
      try {
        const result = await mainWindow.webContents.executeJavaScript(
          `JSON.stringify({
            hasBridge: typeof window.desk === 'object',
            title: (document.getElementById('session-title') || {}).textContent || null,
            sessionItems: document.querySelectorAll('.session-item').length,
            groups: document.querySelectorAll('.session-group').length,
            trashRows: document.querySelectorAll('#trash-list .trash-modal-row').length,
            accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
            pageBg: getComputedStyle(document.body).backgroundColor,
            hasInput: !!document.getElementById('input'),
            composerButtons: document.querySelectorAll('.composer-row button').length,
            hasWelcome: !!document.querySelector('.welcome'),
            bodySize: [document.body.clientWidth, document.body.clientHeight]
          })`
        );
        console.log('SMOKE_STATE', result);
        const image = await mainWindow.webContents.capturePage();
        const shot = path.join(app.getPath('temp'), 'claudedesk-smoke.png');
        fs.writeFileSync(shot, image.toPNG());
        console.log('SMOKE_SHOT', shot);
      } catch (err) {
        console.error('SMOKE_STATE_ERROR', err.message);
      }
      app.quit();
    }, 2500);
  });

  mainWindow.on('close', (event) => {
    if (!mainWindow) return;
    const b = mainWindow.getBounds();
    store.merge({ windowBounds: { width: b.width, height: b.height, x: b.x, y: b.y } });
    if (!isQuitting && tray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const { protocol } = new URL(url);
      if (protocol === 'http:' || protocol === 'https:') shell.openExternal(url);
    } catch {
      // 非法 URL 直接忽略
    }
    return { action: 'deny' };
  });

  // 对话里的链接用系统浏览器打开，避免整个应用被导航走
  mainWindow.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    try {
      const { protocol } = new URL(url);
      if (protocol === 'http:' || protocol === 'https:') shell.openExternal(url);
    } catch {
      // 非法 URL 直接忽略
    }
  });
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function showMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function emitScheduleChanged() {
  send('schedule:changed', {
    schedules: scheduleStore?.list() || [],
    status: scheduleManager?.status() || { running: false, current: null },
  });
}

function notifySchedule(title, body, scheduleId) {
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title, body });
  notification.on('click', () => {
    showMainWindow();
    send('schedule:open-runs', { scheduleId });
  });
  notification.show();
}

function createQuickWindow() {
  const theme = windowTheme();
  const accent = resolveAccent('claude', theme);
  quickWindow = new BrowserWindow({
    width: 680,
    height: 154,
    frame: false,
    resizable: false,
    show: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: THEME_BACKGROUNDS[theme],
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  quickWindow.loadFile(path.join(__dirname, '..', 'renderer', 'quick.html'), {
    query: { theme, accentColor: accent.color, accentBorder: accent.border },
  });
  quickWindow.on('blur', () => {
    if (quickWindow && !quickWindow.isDestroyed()) quickWindow.hide();
  });
  quickWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    quickWindow.hide();
  });
  quickWindow.webContents.on('will-navigate', (event) => event.preventDefault());
}

function showQuickWindow() {
  if (!quickWindow || quickWindow.isDestroyed()) {
    createQuickWindow();
    quickWindow.once('ready-to-show', () => showQuickWindow());
    return;
  }
  const { workArea } = screen.getPrimaryDisplay();
  const [width] = quickWindow.getSize();
  quickWindow.setPosition(
    Math.round(workArea.x + (workArea.width - width) / 2),
    Math.round(workArea.y + 140)
  );
  quickWindow.show();
  quickWindow.focus();
  const theme = windowTheme();
  const accent = resolveAccent('claude', theme);
  quickWindow.webContents.send('quick:theme', {
    theme,
    color: accent.color,
    border: accent.border,
  });
  quickWindow.webContents.send('quick:focus');
}

function toggleQuickWindow() {
  if (quickWindow && !quickWindow.isDestroyed() && quickWindow.isVisible()) {
    quickWindow.hide();
    return;
  }
  showQuickWindow();
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'build', 'icon.png'));
  const trayIcon =
    process.platform === 'win32'
      ? icon.resize({ width: 16, height: 16 })
      : process.platform === 'darwin'
        ? icon.resize({ width: 18, height: 18 })
        : icon;
  tray = new Tray(trayIcon);
  tray.setToolTip('ClaudeDesk');
  const shortcutLabel =
    process.platform === 'darwin' ? 'Cmd+Shift+Space' : 'Ctrl+Alt+Space';
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示主窗口', click: showMainWindow },
      {
        label: `快速提问（${shortcutLabel}）`,
        click: showQuickWindow,
      },
      {
        label: '新建会话',
        click: () => {
          showMainWindow();
          send('menu:new-session');
        },
      },
      { type: 'separator' },
      {
        label: '退出 ClaudeDesk',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ])
  );
  tray.on('click', showMainWindow);
  tray.on('double-click', showMainWindow);
}

async function runChatSmoke() {
  const wc = mainWindow.webContents;
  const prompt = IS_SMOKE_PERM
    ? '请在当前目录新建一个文件 smoke-perm.txt，内容写 ok。只做这一件事。'
    : '只回复两个字：收到。不要使用任何工具。';

  await new Promise((resolve) => setTimeout(resolve, 2500));

  await wc.executeJavaScript(`(() => {
    const input = document.getElementById('input');
    input.value = ${JSON.stringify(prompt)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('send').click();
    return true;
  })()`);

  const deadline = Date.now() + 90_000;
  let stats = '';
  const seenPermissions = [];
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const permission = await wc.executeJavaScript(`(() => {
      const modal = document.getElementById('permission-modal');
      if (!modal || modal.hidden) return null;
      const title = document.getElementById('perm-title').textContent;
      document.getElementById('perm-allow').click();
      return title;
    })()`);
    if (permission) {
      seenPermissions.push(permission);
      console.log('SMOKE_PERMISSION', permission);
      continue;
    }

    stats = await wc.executeJavaScript(
      `(() => { const nodes = document.querySelectorAll('.turn-stats'); const last = nodes[nodes.length - 1]; return last ? last.textContent : ''; })()`
    );
    if (stats) break;
  }

  const snapshot = await wc.executeJavaScript(
    `(() => {
      const blocks = document.querySelectorAll('.msg.assistant .markdown');
      const last = blocks[blocks.length - 1];
      const err = document.getElementById('error-bar');
      return JSON.stringify({
        reply: last ? last.textContent.trim().slice(0, 200) : '',
        stats: (document.querySelector('.turn-stats') || {}).textContent || '',
        error: err && !err.hidden ? err.textContent : '',
        userBubbles: document.querySelectorAll('.msg.user').length,
        toolCards: document.querySelectorAll('.tool-card').length
      });
    })()`
  );

  console.log('SMOKE_CHAT', snapshot);
  console.log('SMOKE_PERMISSIONS', JSON.stringify(seenPermissions));
  app.quit();
}

async function runPlanSmoke() {
  const wc = mainWindow.webContents;
  const dir = path.join(app.getPath('temp'), 'claudedesk-plan-smoke');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'note.txt'), 'hello\n', 'utf8');

  await new Promise((resolve) => setTimeout(resolve, 2500));

  // 通过渲染层发消息，确保计划卡内联在当前会话，而不是后台会话
  await wc.executeJavaScript(`(() => {
    document.getElementById('permission-button').click();
    const plan = document.querySelector('.permission-option[data-mode="plan"]');
    if (plan) plan.click();
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 300));

  const notePath = path.join(dir, 'note.txt');
  const prompt = `请先列出一个计划：把 ${notePath} 的内容改成 hello claude。只做计划，不要修改文件，完成后调用 ExitPlanMode 把计划提交给我确认。`;
  await wc.executeJavaScript(`(() => {
    const input = document.getElementById('input');
    input.value = ${JSON.stringify(prompt)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('send').click();
  })()`);
  console.log('SMOKE_PLAN_SENT');

  const deadline = Date.now() + 120_000;
  let planText = '';
  let approved = false;
  let stats = '';

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const permission = await wc.executeJavaScript(`(() => {
      const modal = document.getElementById('permission-modal');
      if (!modal || modal.hidden) return null;
      const title = document.getElementById('perm-title').textContent;
      document.getElementById('perm-allow').click();
      return title;
    })()`);
    if (permission) {
      console.log('SMOKE_PLAN_PERMISSION', permission);
      continue;
    }

    if (!approved) {
      const plan = await wc.executeJavaScript(`(() => {
        const card = document.querySelector('.plan-inline');
        const approve = card && card.querySelector('[data-plan-action="approve"]');
        if (!approve) return null;
        const actions = approve.closest('.plan-inline-actions');
        if (actions && actions.hidden) return null;
        const text = card.querySelector('.plan-inline-body')?.textContent || '';
        approve.click();
        return text;
      })()`);
      if (plan) {
        planText = plan;
        approved = true;
        console.log('SMOKE_PLAN_APPROVED', JSON.stringify(plan.slice(0, 200)));
        continue;
      }
    }

    stats = await wc.executeJavaScript(
      `(() => { const nodes = document.querySelectorAll('.turn-stats'); const last = nodes[nodes.length - 1]; return last ? last.textContent : ''; })()`
    );
    if (stats && approved) break;
  }

  let content = '';
  try {
    content = fs.readFileSync(path.join(dir, 'note.txt'), 'utf8').trim();
  } catch {
    content = '(读取失败)';
  }

  console.log(
    'SMOKE_PLAN_RESULT',
    JSON.stringify({ approved, planText: planText.slice(0, 120), stats, content })
  );
  app.quit();
}

async function runUiSmoke() {
  const wc = mainWindow.webContents;
  await new Promise((resolve) => setTimeout(resolve, 2500));

  // 启动一个空会话，拿到 init 消息里的斜杠命令列表
  const started = await wc.executeJavaScript(
    `window.desk.startSession({ key: 'smoke', cwd: ${JSON.stringify(process.cwd())}, model: 'default', permissionMode: 'default' })`
  );
  console.log('SMOKE_UI_START', JSON.stringify(started));
  await new Promise((resolve) => setTimeout(resolve, 3000));

  const slash = await wc.executeJavaScript(`(() => {
    const input = document.getElementById('input');
    input.value = '/';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const palette = document.getElementById('slash-palette');
    return JSON.stringify({ visible: !palette.hidden, items: palette.children.length });
  })()`);

  wc.send('session:question', {
    key: 'smoke',
    request: {
      id: 'smoke-question',
      toolName: 'AskUserQuestion',
      questions: [
        {
          question: '用哪个 Markdown 库？',
          header: '库',
          options: [
            { label: 'marked', description: '轻量、快' },
            { label: 'remark', description: '插件生态大' },
          ],
        },
      ],
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 600));

  const question = await wc.executeJavaScript(`(() => {
    const panel = document.getElementById('question-review');
    const options = document.querySelectorAll('#question-list .option').length;
    const first = document.querySelector('#question-list input[type=radio]');
    if (first) first.checked = true;
    return JSON.stringify({ visible: !panel.hidden, options });
  })()`);
  await wc.executeJavaScript(`document.getElementById('question-submit').click()`);
  await new Promise((resolve) => setTimeout(resolve, 300));

  // 后台会话的计划请求：不弹窗、不建卡、不打断当前输入
  await wc.executeJavaScript(`document.getElementById('input').value = '正在输入的内容'`);
  wc.send('session:plan', {
    key: 'smoke',
    request: {
      id: 'smoke-plan',
      toolUseId: 'smoke-plan-tool',
      toolName: 'ExitPlanMode',
      plan: '# 测试计划\n\n1. 第一步\n2. 第二步',
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 500));

  const plan = await wc.executeJavaScript(`(() => JSON.stringify({
    modalGone: !document.getElementById('plan-modal'),
    cards: document.querySelectorAll('.plan-inline').length,
    inputKept: document.getElementById('input').value === '正在输入的内容',
  }))()`);
  await wc.executeJavaScript(`document.getElementById('input').value = ''`);

  // 内联计划卡本身由 --smoke-plan（真实会话）验证
  const planFeedback = JSON.stringify({ skipped: true, reason: 'background plan does not render' });

  const accent = await wc.executeJavaScript(`(async () => {
    const read = () => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    const before = read();
    const swatches = document.querySelectorAll('.swatch');
    if (swatches.length < 2) return JSON.stringify({ skipped: true });
    swatches[1].click();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const after = read();
    swatches[0].click();
    return JSON.stringify({ before, after, restored: read() });
  })()`);

  const trash = await wc.executeJavaScript(`(async () => {
    const count = () => document.querySelectorAll('#trash-list .trash-modal-row').length;
    const item = document.querySelector('.session-item');
    if (!item) return JSON.stringify({ skipped: true });
    const rect = item.getBoundingClientRect();
    item.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + 20,
        clientY: rect.top + 20,
      })
    );
    const button = document.querySelector('#session-menu [data-action="trash"]');
    if (!button) return JSON.stringify({ skipped: true });
    const before = count();
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = count();
    document.getElementById('open-trash').click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const modalOpen = !document.getElementById('trash-modal').hidden;
    const rows = document.querySelectorAll('#trash-list .trash-modal-row').length;
    const restore = document.querySelector(
      '#trash-list .trash-modal-row:last-child button[data-trash-action="restore"]'
    );
    if (restore) restore.click();
    await new Promise((resolve) => setTimeout(resolve, 600));
    return JSON.stringify({ before, after, modalOpen, rows, restored: count() });
  })()`);

  const mcp = await wc.executeJavaScript(`(async () => {
    document.getElementById('open-settings').click();
    await new Promise((resolve) => setTimeout(resolve, 900));
    const items = document.querySelectorAll('#mcp-list .mcp-item').length;
    const first = (document.querySelector('#mcp-list .mcp-item') || {}).textContent || '';
    document.getElementById('settings-close').click();
    return JSON.stringify({ items, first: first.trim() });
  })()`);

  console.log('SMOKE_UI_SLASH', slash);
  console.log('SMOKE_UI_QUESTION', question);
  console.log('SMOKE_UI_PLAN', plan);
  console.log('SMOKE_UI_PLAN_FEEDBACK', planFeedback);
  console.log('SMOKE_UI_ACCENT', accent);
  console.log('SMOKE_UI_TRASH', trash);
  console.log('SMOKE_UI_MCP', mcp);
  const about = await wc.executeJavaScript(`(() => {
    document.getElementById('open-settings').click();
    const tab = document.querySelector('.settings-tab[data-settings-tab="about"]');
    if (tab) tab.click();
    return JSON.stringify({
      button: !!document.getElementById('check-update'),
      detail: !document.getElementById('update-detail').hidden,
      text: (document.getElementById('update-detail').textContent || '').slice(0, 40),
    });
  })()`);
  console.log('SMOKE_UI_ABOUT', about);
  try {
    const update = await wc.executeJavaScript(`window.desk.checkUpdate()`);
    console.log(
      'SMOKE_UI_UPDATE',
      JSON.stringify({
        ok: update?.ok,
        hasUpdate: update?.hasUpdate,
        current: update?.current?.version,
        remote: update?.remote?.sha ? update.remote.sha.slice(0, 7) : '',
        branch: update?.remote?.branch || '',
        remoteVersion: update?.remote?.version || '',
        error: update?.error || '',
      })
    );
  } catch (error) {
    console.log('SMOKE_UI_UPDATE_ERROR', error?.message || String(error));
  }
  app.quit();
}

async function runQuestionSmoke() {
  const wc = mainWindow.webContents;
  const dir = path.join(app.getPath('temp'), 'claudedesk-plan-smoke');

  await new Promise((resolve) => setTimeout(resolve, 2500));

  const started = await wc.executeJavaScript(
    `window.desk.startSession({ key: 'smoke', cwd: ${JSON.stringify(dir)}, model: 'default', permissionMode: 'default' })`
  );
  console.log('SMOKE_Q_START', JSON.stringify(started));
  await new Promise((resolve) => setTimeout(resolve, 3000));

  await wc.executeJavaScript(
    `window.desk.send('请用 AskUserQuestion 工具问我一个问题：Markdown 库选 marked 还是 remark？给出这两个选项。等我回答后，用一句话复述我选的库。')`
  );

  const deadline = Date.now() + 120_000;
  let asked = false;
  let chosen = '';
  let stats = '';

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1500));

    if (!asked) {
      const info = await wc.executeJavaScript(`(() => {
        const panel = document.getElementById('question-review');
        if (!panel || panel.hidden) return null;
        const options = document.querySelectorAll('#question-list input[type=radio]');
        const labels = [...options].map((option) => option.value);
        if (options[0]) options[0].checked = true;
        document.getElementById('question-submit').click();
        return JSON.stringify({ labels });
      })()`);
      if (info) {
        asked = true;
        chosen = JSON.parse(info).labels[0] || '';
        console.log('SMOKE_Q_ASKED', info);
        continue;
      }
    }

    stats = await wc.executeJavaScript(
      `(() => { const nodes = document.querySelectorAll('.turn-stats'); const last = nodes[nodes.length - 1]; return last ? last.textContent : ''; })()`
    );
    if (stats && asked) break;
  }

  const reply = await wc.executeJavaScript(`(() => {
    const blocks = document.querySelectorAll('.msg.assistant .markdown');
    const last = blocks[blocks.length - 1];
    return last ? last.textContent.trim().slice(0, 200) : '';
  })()`);

  console.log('SMOKE_Q_RESULT', JSON.stringify({ asked, chosen, stats, reply }));
  app.quit();
}

async function runSteerSmoke() {
  const wc = mainWindow.webContents;
  const dir = path.join(app.getPath('temp'), 'claudedesk-steer-smoke');
  fs.mkdirSync(dir, { recursive: true });

  await new Promise((resolve) => setTimeout(resolve, 2500));

  const started = await wc.executeJavaScript(
    `window.desk.startSession({ key: 'smoke', cwd: ${JSON.stringify(dir)}, model: 'default', permissionMode: 'default' })`
  );
  console.log('SMOKE_STEER_START', JSON.stringify(started));
  await new Promise((resolve) => setTimeout(resolve, 3000));

  await wc.executeJavaScript(
    `window.desk.send('请运行命令：ping -n 10 127.0.0.1。等命令执行完，告诉我是否成功。')`
  );

  const startedAt = Date.now();
  let steered = false;
  let steerAt = 0;
  let badges = 0;
  let stats = '';

  while (Date.now() - startedAt < 120_000) {
    await new Promise((resolve) => setTimeout(resolve, 700));

    const permission = await wc.executeJavaScript(`(() => {
      const modal = document.getElementById('permission-modal');
      if (!modal || modal.hidden) return null;
      const title = document.getElementById('perm-title').textContent;
      document.getElementById('perm-allow').click();
      return title;
    })()`);
    if (permission) {
      console.log('SMOKE_STEER_PERMISSION', permission);
      continue;
    }

    if (!steered && Date.now() - startedAt > 4000) {
      badges = await wc.executeJavaScript(`(async () => {
        const input = document.getElementById('input');
        input.value = '另外，请在最终回复的最后一行写出当前工作目录的完整路径。';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('send').click();
        await new Promise((resolve) => setTimeout(resolve, 300));
        return document.querySelectorAll('.bubble-badge').length;
      })()`);
      steered = true;
      steerAt = Date.now() - startedAt;
      continue;
    }

    stats = await wc.executeJavaScript(
      `(() => { const nodes = document.querySelectorAll('.turn-stats'); const last = nodes[nodes.length - 1]; return last ? last.textContent : ''; })()`
    );
    if (stats) break;
  }

  const snapshot = await wc.executeJavaScript(`(() => {
    const blocks = document.querySelectorAll('.msg.assistant .markdown');
    const last = blocks[blocks.length - 1];
    return JSON.stringify({
      reply: last ? last.textContent.trim().slice(-400) : '',
      userBubbles: document.querySelectorAll('.msg.user').length,
      badgesLeft: document.querySelectorAll('.bubble-badge').length,
      turnCount: document.querySelectorAll('.turn-stats').length
    });
  })()`);

  console.log('SMOKE_STEER', JSON.stringify({ steered, steerAt, badges, stats }));
  console.log('SMOKE_STEER_SNAPSHOT', snapshot);
  app.quit();
}

async function runBypassSmoke() {
  const wc = mainWindow.webContents;
  const dir = path.join(app.getPath('temp'), 'claudedesk-bypass-smoke');
  fs.mkdirSync(dir, { recursive: true });

  await new Promise((resolve) => setTimeout(resolve, 2500));
  await wc.executeJavaScript(
    `window.desk.startSession({ key: 'smoke', cwd: ${JSON.stringify(dir)}, model: 'default', permissionMode: 'default' })`
  );
  await new Promise((resolve) => setTimeout(resolve, 3000));

  const applied = await wc.executeJavaScript(`window.desk.setPermissionMode('bypassPermissions')`);
  console.log('SMOKE_BYPASS_SET', JSON.stringify(applied));

  await wc.executeJavaScript(
    `window.desk.send('在当前目录创建 bypass-smoke.txt，内容写 ok。不要做别的事。')`
  );

  const deadline = Date.now() + 90_000;
  let permissionShown = '';
  let stats = '';

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1500));

    permissionShown = await wc.executeJavaScript(`(() => {
      const modal = document.getElementById('permission-modal');
      if (!modal || modal.hidden) return '';
      return document.getElementById('perm-title').textContent;
    })()`);
    if (permissionShown) break;

    stats = await wc.executeJavaScript(
      `(() => { const nodes = document.querySelectorAll('.turn-stats'); const last = nodes[nodes.length - 1]; return last ? last.textContent : ''; })()`
    );
    if (stats) break;
  }

  const fileCreated = fs.existsSync(path.join(dir, 'bypass-smoke.txt'));
  console.log('SMOKE_BYPASS', JSON.stringify({ permissionShown, stats, fileCreated }));

  try {
    fs.unlinkSync(path.join(dir, 'bypass-smoke.txt'));
  } catch {
    /* 忽略 */
  }
  app.quit();
}

function resolveClaudeExecutable() {
  if (!app.isPackaged) return null;
  const binary = process.platform === 'win32' ? 'claude.exe' : 'claude';
  return path.join(
    process.resourcesPath,
    'app.asar.unpacked',
    'node_modules',
    '@anthropic-ai',
    `claude-agent-sdk-${process.platform}-${process.arch}`,
    binary
  );
}

async function fetchJsonWithTimeout(url, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await net.fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': `ClaudeDesk/${app.getVersion()}`,
      },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchModelsDevRaw() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await net.fetch(MODELS_DEV_URL, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`models.dev 返回 HTTP ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

async function syncModelsDevPricing(force = false) {
  if (!pricingStore) return { ok: false, error: '价格模块尚未就绪' };
  if (!force && pricingStore.isFresh(MODELS_DEV_REFRESH_MS)) {
    return { ok: true, skipped: true, status: pricingStore.status() };
  }
  try {
    const status = await pricingStore.sync(fetchModelsDevRaw);
    return { ok: true, skipped: false, status };
  } catch (error) {
    return {
      ok: false,
      error: error?.message || String(error),
      status: pricingStore.status(),
    };
  }
}

// 自定义供应商常把 Claude 模型名映射到 1M 上下文模型（如 deepseek-flash）。
// CLI 不认识这些模型名，自动压缩窗口会贴着 1M 硬上限；长回合里的工具结果可能在
// 两次压缩检查之间把请求顶过硬上限。显式压到 700K，给 32K completion 和长回合留足余量；
// 模型窗口更小时 CLI 会自动截断。
const PROVIDER_AUTO_COMPACT_WINDOW = 700_000;

function getProviderRuntime() {
  const active = providerStore ? providerStore.getActive() : null;
  if (!active) {
    return {
      envOverrides: {},
      envUnset: [],
      providerName: '系统 / CC Switch',
      providerPricing: null,
      providerMultiplier: 1,
      providerProfile: null,
      providerSettings: null,
    };
  }
  const env = buildProviderEnv(active.profile, active.key);
  return {
    envOverrides: env.overrides,
    envUnset: env.unset,
    providerName: active.profile.name,
    providerPricing: active.profile.pricing,
    providerMultiplier: active.profile.costMultiplier,
    providerProfile: {
      name: active.profile.name,
      baseUrl: active.profile.baseUrl,
      models: active.profile.models,
    },
    // --settings/SDK 的 flag 层优先级高于用户 settings.json，用同一份 env 覆盖 CC Switch 配置
    providerSettings: {
      env: env.overrides,
      autoCompactWindow: PROVIDER_AUTO_COMPACT_WINDOW,
    },
  };
}

function usageTokenTotal(usage) {
  return (
    (Number(usage?.input) || 0) +
    (Number(usage?.output) || 0) +
    (Number(usage?.cacheRead) || 0) +
    (Number(usage?.cacheWrite) || 0)
  );
}

/** 每个回合的 result 消息记一条本地用量日志。 */
function recordUsage(key, manager, message) {
  if (!message || message.type !== 'result') return;
  try {
    const durationMs = Number(message.duration_ms) || 0;
    // 按回合开始时间判断 DeepSeek 峰谷，和 Codex 的 trace 起点一致
    const at = Date.now() - Math.max(0, durationMs);
    const resultUsage = usageFromResult(message.usage);
    const current = aggregateModelUsage(message.modelUsage);
    const modelUsage = message.modelUsage || {};
    const modelKeys = Object.keys(modelUsage);
    const primaryModel = manager.model || modelKeys[0] || 'unknown';
    const currentByModel = {};
    for (const [modelId, value] of Object.entries(modelUsage)) {
      if (!value || typeof value !== 'object') continue;
      currentByModel[modelId] = usageFromModelUsage(value);
    }

    let tokens;
    let deltaByModel = {};
    let partial = false;
    if (manager.modelUsagePrev === undefined) {
      manager.modelUsagePrev = current;
      for (const [modelId, value] of Object.entries(currentByModel)) {
        manager.modelUsagePrevByModel.set(modelId, value);
      }
      if (manager.resumed) {
        // 恢复会话的第一条 result 是累计值；这一回合只能用主循环的 per-turn usage
        tokens = resultUsage;
        deltaByModel = { [primaryModel]: { ...resultUsage } };
        partial = true;
      } else {
        tokens = current;
        deltaByModel = { ...currentByModel };
      }
    } else {
      tokens = diffUsage(current, manager.modelUsagePrev);
      for (const [modelId, value] of Object.entries(currentByModel)) {
        const previous = manager.modelUsagePrevByModel.get(modelId);
        deltaByModel[modelId] = previous ? diffUsage(value, previous) : { ...value };
        manager.modelUsagePrevByModel.set(modelId, value);
      }
      manager.modelUsagePrev = current;
    }
    if (usageTokenTotal(tokens) === 0 && usageTokenTotal(resultUsage) > 0) {
      // 兼容不返回 modelUsage 的旧版本/异常结果
      tokens = resultUsage;
      deltaByModel = { [primaryModel]: { ...resultUsage } };
    }

    let costUsd = null;
    let priceSource = null;
    let timeSlot = null;
    let priceDiscount = null;
    if (manager.providerProfile || manager.providerPricing) {
      let totalCost = 0;
      let pricedModels = 0;
      let complete = true;
      let firstResolved = null;
      for (const [modelId, delta] of Object.entries(deltaByModel)) {
        if (usageTokenTotal(delta) <= 0) continue;
        let resolved = resolvePricing({
          provider: manager.providerProfile,
          modelId,
          at,
          store: pricingStore,
          manualPricing: manager.providerPricing,
        });
        const canonicalModel = modelUsage[modelId]?.canonicalModel;
        if (!resolved && canonicalModel) {
          resolved = resolvePricing({
            provider: manager.providerProfile,
            modelId: canonicalModel,
            at,
            store: pricingStore,
            manualPricing: manager.providerPricing,
          });
        }
        if (!firstResolved) firstResolved = resolved;
        if (!resolved) {
          complete = false;
          continue;
        }
        const cost = costFromUsage(delta, resolved.pricing, manager.providerMultiplier);
        if (cost === null) {
          complete = false;
          continue;
        }
        totalCost += cost;
        pricedModels += 1;
      }
      if (pricedModels > 0) costUsd = complete ? totalCost : null;
      if (firstResolved) {
        priceSource = firstResolved.source;
        timeSlot = firstResolved.slot || null;
        priceDiscount = firstResolved.discount ?? null;
      }
    } else {
      const total = Number(message.total_cost_usd);
      if (Number.isFinite(total)) {
        if (manager.costBaseline === undefined) {
          // 恢复会话时，累计成本包含恢复前的历史，只建立基线不记这一次
          manager.costBaseline = total;
          costUsd = manager.resumed ? null : total;
        } else {
          costUsd = Math.max(0, total - manager.costBaseline);
          manager.costBaseline = total;
        }
      }
      priceSource = 'sdk';
    }

    appendUsage(usageFile, {
      t: Date.now(),
      sessionId: manager.sessionId || '',
      key,
      provider: manager.providerName || '系统 / CC Switch',
      model: primaryModel,
      input: tokens.input,
      output: tokens.output,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      partial,
      costUsd,
      priceSource,
      timeSlot,
      priceDiscount,
      durationMs,
      ttftMs: Number.isFinite(Number(message.ttft_ms)) ? Number(message.ttft_ms) : null,
      ok: !message.is_error,
    });
  } catch (err) {
    console.error('[usage] 记录用量失败:', err);
  }
}

function scheduleTempCleanup(dir, attempts = 6) {
  const timer = setTimeout(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
    } catch (err) {
      if (attempts > 1) scheduleTempCleanup(dir, attempts - 1);
      else console.error('[skills] 清理临时目录失败:', err?.message || err);
    }
  }, 800);
  timer.unref?.();
}

function runGit(args, timeout = 180_000) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      timeout,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      env: withDarwinPath(process.env),
    }, (err, stdout, stderr) => {
      if (err) {
        const text = String(stderr || err.message || '')
          .replace(/https:\/\/[^\s]+@/g, 'https://***@')
          .trim()
          .slice(-500);
        reject(new Error(text || 'git 命令执行失败'));
        return;
      }
      resolve(stdout);
    });
  });
}

function createSessionManager(key) {
  const manager = new SessionManager({ claudeExecutable: resolveClaudeExecutable() });
  manager.lastActiveAt = Date.now();
  const touch = () => {
    manager.lastActiveAt = Date.now();
  };

  manager.on('state', (state) => {
    touch();
    send('session:state', { key, ...state });
  });
  manager.on('message', (message) => {
    touch();
    recordUsage(key, manager, message);
    send('session:event', { key, message });
  });
  manager.on('permission', (request) => {
    touch();
    send('session:permission', { key, request });
  });
  manager.on('question', (request) => {
    touch();
    send('session:question', { key, request });
  });
  manager.on('plan', (request) => {
    touch();
    send('session:plan', { key, request });
  });
  manager.on('commands', (commands) => send('session:commands', { key, commands }));
  manager.on('error', (err) => send('session:error', { key, message: err?.message || String(err) }));
  manager.on('stderr', (data) => {
    if (process.env.CLAUDE_DESK_DEBUG) console.error(`[claude:${key}]`, data);
    send('session:stderr', { key, text: String(data || '') });
  });

  sessions.set(key, manager);
  return manager;
}

function getSessionManager(key) {
  return key ? sessions.get(key) || null : null;
}

function closeAllSessions() {
  for (const manager of sessions.values()) {
    manager.closedByUser = true;
    manager.close().catch(() => {});
  }
  sessions.clear();
  focusedKey = null;
}

/** 后台空闲会话定时回收，避免每个对话一直占着一个 CLI 进程。 */
function startIdleReaper() {
  if (idleTimer) return;
  idleTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, manager] of [...sessions]) {
      if (key === focusedKey) continue;
      if (manager.starting || manager.status === 'running') continue;
      if (manager.pendingPermissions.size > 0) continue;
      if (now - (manager.lastActiveAt || 0) < IDLE_CLOSE_MS) continue;
      sessions.delete(key);
      manager.closedByUser = true;
      manager.close().catch(() => {});
      send('session:released', { key });
    }
  }, IDLE_CHECK_MS);
  idleTimer.unref?.();
}

async function closeSessionManager(key) {
  const manager = sessions.get(key);
  sessions.delete(key);
  if (!manager) return { ok: true };
  manager.closedByUser = true;
  await manager.close();
  if (focusedKey === key) focusedKey = null;
  return { ok: true };
}

const MAX_HISTORY_TEXT = 8000;

/** 工具输出在界面上本来就只显示 8000 字，历史回传前先截断，减少传输和内存。 */
function trimHistoryText(text) {
  return typeof text === 'string' && text.length > MAX_HISTORY_TEXT
    ? `${text.slice(0, MAX_HISTORY_TEXT)}\n…（已截断）`
    : text;
}

/** 设置页展示 MCP 命令时隐藏参数里的常见密钥。 */
function maskMcpArg(value) {
  let text = String(value ?? '');
  text = text.replace(
    /(--?[a-z0-9_-]*(?:api[-_]?key|token|secret|password|passwd|auth)[a-z0-9_-]*=)([^\s]+)/gi,
    '$1***'
  );
  text = text.replace(/(Bearer\s+)[^\s"']+/gi, '$1***');
  text = text.replace(/((?:x-api-key|authorization)\s*:\s*)[^\s"']+/gi, '$1***');
  text = text.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '***');
  return text;
}

function trimHistoryMessage(item) {
  const content = item?.message?.content;
  if (!Array.isArray(content)) return item;
  let changed = false;
  const blocks = content.map((block) => {
    if (!block || block.type !== 'tool_result') return block;
    if (typeof block.content === 'string') {
      const trimmed = trimHistoryText(block.content);
      if (trimmed === block.content) return block;
      changed = true;
      return { ...block, content: trimmed };
    }
    if (Array.isArray(block.content)) {
      let innerChanged = false;
      const inner = block.content.map((part) => {
        if (part?.type !== 'text') return part;
        const trimmed = trimHistoryText(part.text);
        if (trimmed === part.text) return part;
        innerChanged = true;
        return { ...part, text: trimmed };
      });
      if (!innerChanged) return block;
      changed = true;
      return { ...block, content: inner };
    }
    return block;
  });
  if (!changed) return item;
  return { ...item, message: { ...item.message, content: blocks } };
}

/** 读取资料库文件预览：图片转 data URL，文本截断，其他交给系统程序。 */
async function readLibraryPreview(item) {
  let stat = null;
  try {
    stat = await fs.promises.stat(item.path);
  } catch {
    return { kind: 'missing' };
  }
  if (!stat.isFile()) return { kind: 'missing' };

  const info = classifyLibraryPreview(item.name || item.path);
  if (info.kind === 'image') {
    if (stat.size > PREVIEW_IMAGE_BYTES) {
      return { kind: 'unsupported', size: stat.size, reason: '图片超过 5MB，无法预览' };
    }
    const data = await fs.promises.readFile(item.path);
    return {
      kind: 'image',
      size: stat.size,
      mediaType: info.mediaType,
      dataUrl: `data:${info.mediaType};base64,${data.toString('base64')}`,
    };
  }

  if (info.kind === 'text') {
    const length = Math.min(stat.size, PREVIEW_TEXT_BYTES);
    const handle = await fs.promises.open(item.path, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, 0);
      return {
        kind: 'text',
        size: stat.size,
        truncated: stat.size > PREVIEW_TEXT_BYTES,
        text: buffer.subarray(0, bytesRead).toString('utf8'),
      };
    } finally {
      await handle.close();
    }
  }

  return { kind: 'unsupported', size: stat.size, reason: '暂不支持预览此格式' };
}

function registerIpc() {
  const lastEnvActionAt = new Map();

  function openFixedUrl(url) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error('仅允许打开 https 页面');
    return shell.openExternal(url);
  }

  function waitForSpawn(child, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => finish(resolve), timeoutMs);
      child.once('spawn', () => finish(resolve));
      child.once('error', (error) => finish(reject, error));
    });
  }

  async function spawnVisiblePowerShell(script) {
    const powershell = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    const child = spawn(
      powershell,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-Command', script],
      { detached: true, windowsHide: false, stdio: 'ignore' }
    );
    await waitForSpawn(child);
    child.unref();
  }

  async function spawnDetached(exe) {
    const child = spawn(exe, [], { detached: true, windowsHide: false, stdio: 'ignore' });
    await waitForSpawn(child);
    child.unref();
  }

  async function probeWingetNow() {
    const result = await runCommand('winget', ['--version'], 3000);
    const version = versionFrom(result.stdout || result.stderr);
    return { available: result.ok && Boolean(version), version };
  }

  function resolveBundledClaudeForEnv() {
    const packaged = resolveClaudeExecutable();
    if (packaged) return packaged;
    try {
      const sdkEntry = require.resolve('@anthropic-ai/claude-agent-sdk');
      const binary = process.platform === 'win32' ? 'claude.exe' : 'claude';
      return path.join(
        path.dirname(sdkEntry),
        '..',
        `claude-agent-sdk-${process.platform}-${process.arch}`,
        binary
      );
    } catch {
      return null;
    }
  }

  const safe = (handler) => async (event, ...args) => {
    try {
      return await handler(...args);
    } catch (err) {
      console.error('[ipc]', err);
      return { ok: false, error: err?.message || String(err) };
    }
  };

  ipcMain.handle(
    'app:get-state',
    safe(async () => {
      const settings = store.get();
      return {
        ok: true,
        settings,
        version: app.getVersion(),
        build: BUILD_INFO,
        electron: process.versions.electron,
        homeDir: app.getPath('home'),
        defaultCwd: settings.cwd || app.getPath('home'),
        platform: process.platform,
      };
    })
  );

  ipcMain.handle(
    'app:save-settings',
    safe(async (patch) => {
      const settings = store.merge(patch);
      if (patch?.theme !== undefined) {
        const theme = windowTheme();
        if (process.platform !== 'darwin' && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setBackgroundColor(THEME_BACKGROUNDS[theme]);
        }
        if (quickWindow && !quickWindow.isDestroyed()) {
          quickWindow.setBackgroundColor(THEME_BACKGROUNDS[theme]);
        }
      }
      return { ok: true, settings };
    })
  );

  ipcMain.handle(
    'update:check',
    safe(async () => {
      let latest = null;
      let networkError = null;
      try {
        const branchList = await fetchJsonWithTimeout(UPDATE_BRANCHES_API);
        const branches = Array.isArray(branchList) ? branchList.slice(0, 15) : [];
        const shas = new Map();
        for (const item of branches) {
          const sha = item?.commit?.sha;
          if (!sha) continue;
          if (!shas.has(sha)) shas.set(sha, []);
          if (item.name) shas.get(sha).push(item.name);
        }
        const keys = [...shas.keys()];
        const results = await Promise.allSettled(
          keys.map((sha) => fetchJsonWithTimeout(`${UPDATE_COMMIT_API}/${sha}`))
        );
        const commits = [];
        for (let i = 0; i < keys.length; i += 1) {
          const result = results[i];
          if (result.status !== 'fulfilled') continue;
          const raw = result.value;
          commits.push({
            branch: (shas.get(keys[i]) || []).join(' / '),
            sha: raw?.sha || keys[i],
            date: raw?.commit?.committer?.date || raw?.commit?.author?.date || '',
            message: String(raw?.commit?.message || '').split('\n')[0],
            htmlUrl: raw?.html_url || '',
          });
        }
        latest = pickNewestCommit(commits);
      } catch (error) {
        networkError = error;
        // 分支列表不可用时退回 main
      }

      if (!latest) {
        try {
          const raw = await fetchJsonWithTimeout(UPDATE_COMMITS_API);
          latest = {
            branch: UPDATE_BRANCH,
            sha: raw?.sha || '',
            date: raw?.commit?.committer?.date || raw?.commit?.author?.date || '',
            message: String(raw?.commit?.message || '').split('\n')[0],
            htmlUrl: raw?.html_url || '',
          };
        } catch (error) {
          networkError = error;
        }
      }

      let remoteVersion = '';
      try {
        const payload = await fetchJsonWithTimeout(UPDATE_PACKAGE_API);
        const content = String(payload?.content || '').replace(/\s+/g, '');
        remoteVersion =
          JSON.parse(Buffer.from(content, 'base64').toString('utf8'))?.version || '';
      } catch {
        // 版本号读不到时按提交判断
      }

      if (!latest?.sha && !remoteVersion) {
        throw new Error(networkError?.message || '无法获取 GitHub 最新提交');
      }

      let comparison = null;
      if (BUILD_INFO.commit && latest.sha && latest.sha !== BUILD_INFO.commit) {
        try {
          const raw = await fetchJsonWithTimeout(
            `${UPDATE_API_BASE}/compare/${BUILD_INFO.commit}...${latest.sha}`
          );
          comparison = {
            status: raw?.status || '',
            aheadBy: Number(raw?.ahead_by) || 0,
          };
        } catch {
          // compare 失败时退回提交时间
        }
      }

      const evaluation = evaluateUpdate({
        currentVersion: BUILD_INFO.version || app.getVersion(),
        buildTime: BUILD_INFO.builtAt || '',
        buildCommit: BUILD_INFO.commit || '',
        remoteVersion,
        remoteCommit: latest,
        comparison,
      });
      return {
        ok: true,
        current: {
          version: BUILD_INFO.version || app.getVersion(),
          commit: BUILD_INFO.commit || '',
          branch: BUILD_INFO.branch || '',
          dirty: Boolean(BUILD_INFO.dirty),
          builtAt: BUILD_INFO.builtAt || '',
        },
        remote: { version: remoteVersion, ...latest },
        hasUpdate: evaluation.hasUpdate,
        reason: evaluation.reason,
        url: latest.htmlUrl || UPDATE_REPO_URL,
        checkedAt: new Date().toISOString(),
      };
    })
  );

  ipcMain.handle(
    'dialog:pick-directory',
    safe(async () => {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '选择工作目录',
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: store.get().cwd || app.getPath('home'),
      });
      if (result.canceled || result.filePaths.length === 0) return { ok: true, path: null };
      return { ok: true, path: result.filePaths[0] };
    })
  );

  ipcMain.handle(
    'dialog:pick-attachments',
    safe(async () => {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '选择图片或文件',
        properties: ['openFile', 'multiSelections'],
      });
      return { ok: true, paths: result.canceled ? [] : result.filePaths };
    })
  );

  ipcMain.handle(
    'file:describe',
    safe(async ({ path: target } = {}) => {
      if (!target) return { ok: false, error: '缺少文件路径' };
      const stat = await fs.promises.stat(target);
      if (!stat.isFile()) return { ok: false, error: '只能添加文件' };
      const name = path.basename(target);
      const ext = path.extname(target).toLowerCase();
      const imageTypes = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
      };
      const mediaType = imageTypes[ext];
      if (mediaType) {
        if (stat.size > 5 * 1024 * 1024) return { ok: false, error: '图片不能超过 5MB' };
        const data = (await fs.promises.readFile(target)).toString('base64');
        return { ok: true, kind: 'image', path: target, name, size: stat.size, mediaType, data };
      }
      return { ok: true, kind: 'file', path: target, name, size: stat.size };
    })
  );

  ipcMain.handle(
    'library:list',
    safe(async () => {
      return { ok: true, items: await libraryStore.list() };
    })
  );

  ipcMain.handle(
    'library:add-files',
    safe(async () => {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '添加文件到资料库',
        properties: ['openFile', 'multiSelections'],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { ok: true, canceled: true, added: 0, skipped: 0, items: await libraryStore.list() };
      }
      const added = await libraryStore.addFiles(result.filePaths);
      return { ok: true, canceled: false, ...added };
    })
  );

  ipcMain.handle(
    'library:save-snippet',
    safe(async ({ id, title, content } = {}) => {
      const saved = await libraryStore.saveSnippet({ id, title, content });
      return { ok: true, ...saved };
    })
  );

  ipcMain.handle(
    'library:remove',
    safe(async ({ id } = {}) => {
      const removed = await libraryStore.remove(String(id || ''));
      return { ok: true, ...removed };
    })
  );

  ipcMain.handle(
    'library:preview',
    safe(async ({ id } = {}) => {
      const item = libraryStore.get(String(id || ''));
      if (!item || item.kind !== 'file') return { ok: false, error: '文件不存在' };
      return { ok: true, preview: await readLibraryPreview(item) };
    })
  );

  ipcMain.handle(
    'library:open',
    safe(async ({ id } = {}) => {
      const item = libraryStore.get(String(id || ''));
      if (!item || item.kind !== 'file') return { ok: false, error: '文件不存在' };
      try {
        await fs.promises.access(item.path, fs.constants.R_OK);
      } catch {
        return { ok: false, error: '原文件已丢失' };
      }
      const error = await shell.openPath(item.path);
      return error ? { ok: false, error } : { ok: true };
    })
  );

  ipcMain.handle(
    'library:reveal',
    safe(async ({ id } = {}) => {
      const item = libraryStore.get(String(id || ''));
      if (!item || item.kind !== 'file') return { ok: false, error: '文件不存在' };
      if (!fs.existsSync(item.path)) return { ok: false, error: '原文件已丢失' };
      shell.showItemInFolder(item.path);
      return { ok: true };
    })
  );

  ipcMain.handle(
    'dialog:save-text',
    safe(async ({ defaultPath, content } = {}) => {
      const result = await dialog.showSaveDialog(mainWindow, {
        title: '导出会话',
        defaultPath: defaultPath || 'claude-session.md',
        filters: [
          { name: 'Markdown', extensions: ['md'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (result.canceled || !result.filePath) return { ok: true, path: null };
      fs.writeFileSync(result.filePath, String(content ?? ''), 'utf8');
      return { ok: true, path: result.filePath };
    })
  );

  ipcMain.handle(
    'file:read-markdown',
    safe(async ({ path: target } = {}) => {
      const filePath = String(target || '');
      if (!/\.(md|markdown)$/i.test(filePath)) return { ok: false, error: '只能读取 Markdown 文件' };
      const stat = await fs.promises.lstat(filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) return { ok: false, error: '只能读取普通文件' };
      if (stat.size > 2 * 1024 * 1024) return { ok: false, error: '文件超过 2MB' };
      return {
        ok: true,
        text: await fs.promises.readFile(filePath, 'utf8'),
        size: stat.size,
        modifiedAt: stat.mtimeMs,
      };
    })
  );

  ipcMain.handle(
    'file:save-markdown',
    safe(async ({ path: target, content } = {}) => {
      const filePath = String(target || '');
      if (!/\.(md|markdown)$/i.test(filePath)) return { ok: false, error: '只能保存 Markdown 文件' };
      const stat = await fs.promises.lstat(filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) return { ok: false, error: '只能保存普通文件' };
      const data = String(content ?? '');
      if (Buffer.byteLength(data, 'utf8') > 2 * 1024 * 1024) {
        return { ok: false, error: '内容超过 2MB' };
      }
      const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
      try {
        await fs.promises.writeFile(tmp, data, 'utf8');
        await fs.promises.rename(tmp, filePath);
      } finally {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
      }
      return { ok: true, size: Buffer.byteLength(data, 'utf8') };
    })
  );

  ipcMain.handle(
    'app:open-dir',
    safe(async ({ dir } = {}) => {
      const target = String(dir || '').trim();
      if (!target) return { ok: false, error: '缺少目录路径' };
      let stat = null;
      try {
        stat = await fs.promises.stat(target);
      } catch {
        return { ok: false, error: '目录不存在' };
      }
      if (!stat.isDirectory()) return { ok: false, error: '不是目录' };
      const error = await shell.openPath(target);
      return error ? { ok: false, error } : { ok: true };
    })
  );

  ipcMain.handle(
    'quick:submit',
    safe(async ({ text } = {}) => {
      const value = String(text || '').trim();
      if (!value) return { ok: false, error: '内容为空' };
      quickWindow?.hide();
      showMainWindow();
      send('quick:send', { text: value });
      return { ok: true };
    })
  );

  ipcMain.handle(
    'quick:hide',
    safe(async () => {
      quickWindow?.hide();
      return { ok: true };
    })
  );

  ipcMain.handle(
    'session:list',
    safe(async ({ dir } = {}) => {
      const { listSessions } = await import('@anthropic-ai/claude-agent-sdk');
      const list = await listSessions({ dir: dir || undefined, limit: 300 });
      const mapped = list.map((s) => ({
        sessionId: s.sessionId,
        title: s.customTitle || s.summary || s.firstPrompt || '未命名会话',
        lastModified: s.lastModified,
        createdAt: s.createdAt,
        cwd: s.cwd,
        gitBranch: s.gitBranch,
      }));
      return { ok: true, sessions: mapped };
    })
  );

  ipcMain.handle(
    'session:history-precompact',
    safe(async ({ sessionId, offset = 0, limit = 100 } = {}) => {
      const found = findSessionTranscript(app.getPath('home'), sessionId);
      if (!found) {
        return {
          ok: true,
          available: false,
          total: 0,
          messages: [],
          hasMore: false,
          nextOffset: 0,
        };
      }
      const page = readPreCompactPage(found.file, { offset, limit });
      return {
        ok: true,
        available: true,
        ...page,
        messages: page.messages.map(trimHistoryMessage),
      };
    })
  );

  ipcMain.handle(
    'session:history',
    safe(async ({ sessionId, dir }) => {
      const { getSessionMessages } = await import('@anthropic-ai/claude-agent-sdk');
      const messages = await getSessionMessages(sessionId, {
        dir: dir || undefined,
        includeSystemMessages: true,
      });
      // 只传完整对话和压缩标记，并截断过长的工具输出
      const kept = messages
        .filter((item) => item.type === 'system' || !item.parent_tool_use_id)
        .map(trimHistoryMessage);
      return { ok: true, messages: kept };
    })
  );

  ipcMain.handle(
    'session:delete',
    safe(async ({ sessionId, dir }) => {
      const { deleteSession } = await import('@anthropic-ai/claude-agent-sdk');
      await deleteSession(sessionId, { dir: dir || undefined });
      return { ok: true };
    })
  );

  ipcMain.handle(
    'session:fork',
    safe(async ({ sessionId, dir, upToMessageId, title } = {}) => {
      if (!sessionId) return { ok: false, error: '缺少会话 ID' };
      const { forkSession } = await import('@anthropic-ai/claude-agent-sdk');
      const forked = await forkSession(sessionId, {
        dir: dir || undefined,
        upToMessageId: upToMessageId || undefined,
        title: title || undefined,
      });
      return { ok: true, sessionId: forked.sessionId };
    })
  );

  ipcMain.handle(
    'session:rewind',
    safe(async ({ key, userMessageId, dryRun } = {}) => {
      if (!userMessageId) return { ok: false, error: '缺少消息 ID' };
      const manager = getSessionManager(key);
      if (!manager) return { ok: false, error: '会话尚未启动' };
      const result = await manager.rewindFiles(userMessageId, { dryRun: Boolean(dryRun) });
      return { ok: true, result };
    })
  );

  ipcMain.handle(
    'mcp:list',
    safe(async () => {
      const configPath = path.join(app.getPath('home'), '.claude.json');
      let config = {};
      try {
        config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      } catch {
        config = {};
      }

      const toEntry = (name, server, scope) => ({
        name,
        scope,
        type: server.type || 'stdio',
        command: maskMcpArg(server.command || server.url || ''),
        args: Array.isArray(server.args) ? server.args.map(maskMcpArg) : [],
      });

      const servers = Object.entries(config.mcpServers || {}).map(([name, server]) =>
        toEntry(name, server, 'user')
      );

      const normalize = (target) => {
        const resolved = path.resolve(target || '');
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      const cwdKey = normalize(store.get().cwd || '');
      let project = null;
      for (const [key, value] of Object.entries(config.projects || {})) {
        if (normalize(key) === cwdKey) {
          project = value;
          break;
        }
      }
      for (const [name, server] of Object.entries(project?.mcpServers || {})) {
        servers.push(toEntry(name, server, 'project'));
      }

      return { ok: true, servers, configPath };
    })
  );

  ipcMain.handle(
    'mcp:add',
    safe(async ({ name, type, command, args, url, env, headers } = {}) => {
      const result = addMcpServer(app.getPath('home'), {
        name,
        type,
        command,
        args,
        url,
        env,
        headers,
      });
      return { ok: true, ...result };
    })
  );

  ipcMain.handle(
    'mcp:remove',
    safe(async ({ name } = {}) => {
      const result = removeMcpServer(app.getPath('home'), name);
      return { ok: true, ...result };
    })
  );

  ipcMain.handle(
    'skills:list',
    safe(async () => ({
      ok: true,
      skills: listSkills(app.getPath('home')),
      root: skillsRoot(app.getPath('home')),
    }))
  );

  ipcMain.handle(
    'skills:add',
    safe(async ({ repoUrl, subpath } = {}) => {
      const url = String(repoUrl || '').trim();
      if (!/^https:\/\/\S+$/i.test(url) && !/^git@[^:\s]+:\S+$/i.test(url)) {
        return { ok: false, error: '只支持 https:// 或 git@ 开头的 Git 仓库地址' };
      }
      if (/^https:\/\//i.test(url)) {
        const parsed = new URL(url);
        if (parsed.username || parsed.password) {
          return { ok: false, error: '仓库地址不要包含用户名或密码' };
        }
      }
      const tempDir = fs.mkdtempSync(path.join(app.getPath('temp'), 'claudedesk-skill-'));
      try {
        await runGit(['clone', '--depth', '1', '--', url, tempDir]);
        const installed = installSkillFromDir(app.getPath('home'), tempDir, subpath || '');
        return { ok: true, ...installed };
      } finally {
        // Windows 上 git 刚结束时可能还占着目录；异步多试几次，别阻塞安装结果
        scheduleTempCleanup(tempDir);
      }
    })
  );

  ipcMain.handle(
    'skills:remove',
    safe(async ({ name } = {}) => {
      const result = removeSkill(app.getPath('home'), name);
      return { ok: true, ...result };
    })
  );

  ipcMain.handle(
    'provider:list',
    safe(async () => {
      if (!providerStore) return { ok: true, activeId: '', profiles: [] };
      return { ok: true, ...providerStore.list() };
    })
  );

  ipcMain.handle(
    'provider:save',
    safe(async ({ profile, key, clearKey } = {}) => {
      if (!providerStore) return { ok: false, error: '供应商模块尚未就绪' };
      const saved = providerStore.save(profile, { key, clearKey: Boolean(clearKey) });
      return { ok: true, profile: saved, ...providerStore.list() };
    })
  );

  ipcMain.handle(
    'provider:remove',
    safe(async ({ id } = {}) => {
      if (!providerStore) return { ok: false, error: '供应商模块尚未就绪' };
      if (!id) return { ok: false, error: '缺少供应商 ID' };
      return { ok: true, ...providerStore.remove(id) };
    })
  );

  ipcMain.handle(
    'provider:activate',
    safe(async ({ id } = {}) => {
      if (!providerStore) return { ok: false, error: '供应商模块尚未就绪' };
      return { ok: true, ...providerStore.activate(id || '') };
    })
  );

  function getSyncClient() {
    if (!syncStore) throw new Error('同步模块尚未就绪');
    const creds = syncStore.getCredentials();
    const client = new SyncClient({
      baseUrl: creds.baseUrl,
      hostHeader: creds.hostHeader,
      token: creds.token,
      allowHttp: creds.allowHttp,
    });
    // 密钥只要保存过就用于解密；是否加密上传由 encryption 开关在 export 中决定
    const key = creds.key ? parseKeyBase64(creds.key) : null;
    return { client, creds, key };
  }

  function syncProgress(payload) {
    send('sync:progress', payload);
  }

  ipcMain.handle(
    'sync:status',
    safe(async () => ({
      ok: true,
      status: syncStore ? syncStore.status() : { configured: false },
      state: syncStore ? syncStore.listSessionState() : {},
    }))
  );

  ipcMain.handle(
    'sync:save-config',
    safe(async (payload = {}) => {
      if (!syncStore) return { ok: false, error: '同步模块尚未就绪' };
      if (payload.key) parseKeyBase64(payload.key);
      return { ok: true, status: syncStore.saveConfig(payload) };
    })
  );

  ipcMain.handle('sync:keygen', safe(async () => ({ ok: true, key: generateKeyBase64() })));

  ipcMain.handle(
    'sync:test',
    safe(async () => {
      const { client } = getSyncClient();
      const ping = await client.ping();
      syncStore.setLastCheck(Date.now());
      return { ok: true, ping };
    })
  );

  ipcMain.handle(
    'sync:scan',
    safe(async () => {
      if (!syncStore) return { ok: false, error: '同步模块尚未就绪' };
      return {
        ok: true,
        sessions: scanLocalSessions(app.getPath('home')),
        state: syncStore.listSessionState(),
      };
    })
  );

  ipcMain.handle(
    'sync:list',
    safe(async (options = {}) => {
      const { client } = getSyncClient();
      const data = await client.list({
        includeDeleted: '1',
        limit: options.limit || 200,
        ...(options.projectKey ? { projectKey: options.projectKey } : {}),
      });
      return { ok: true, ...data };
    })
  );

  ipcMain.handle(
    'sync:export',
    safe(async ({ sessionIds = [], force = false } = {}) => {
      if (!syncStore) return { ok: false, error: '同步模块尚未就绪' };
      const { client, creds, key } = getSyncClient();
      if (creds.encryption && !key) {
        return { ok: false, error: '已开启加密，但还没有配置同步密钥' };
      }
      const uploadKey = creds.encryption ? key : null;
      const all = scanLocalSessions(app.getPath('home'));
      const byId = new Map(all.map((session) => [session.sessionId, session]));
      const ids = sessionIds.length ? sessionIds : all.map((session) => session.sessionId);
      const results = [];
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i];
        const session = byId.get(id);
        if (!session) {
          results.push({ sessionId: id, ok: false, error: '本地会话不存在' });
          continue;
        }
        try {
          syncProgress({
            phase: 'upload',
            sessionId: id,
            index: i,
            total: ids.length,
            message: `准备 ${session.title}`,
          });
          const built = buildUpload({ file: session.file, session, key: uploadKey });
          const state = syncStore.getSessionState(id);
          const meta = {
            ...built.meta,
            baseRevision: state?.revision || 0,
            force: Boolean(force),
            deviceId: creds.deviceId,
            appVersion: app.getVersion(),
          };
          const uploaded = await client.upload({
            meta,
            stored: built.stored,
            chunkBytes: built.meta.chunkBytes,
            onProgress: (p) =>
              syncProgress({
                phase: 'upload',
                sessionId: id,
                index: i,
                total: ids.length,
                percent: Math.round((p.index / p.total) * 100),
                message: `上传 ${session.title}`,
              }),
          });
          syncStore.setSessionState(id, {
            localSha: meta.rawSha256,
            remoteSha: meta.rawSha256,
            revision: uploaded.revision || meta.baseRevision + 1,
          });
          results.push({
            sessionId: id,
            ok: true,
            unchanged: Boolean(uploaded.unchanged),
            revision: uploaded.revision,
          });
        } catch (error) {
          results.push({
            sessionId: id,
            ok: false,
            error: error?.message || String(error),
            code: error?.code || '',
            status: error?.status || 0,
          });
        }
      }
      syncProgress({ phase: 'done', message: '导出完成' });
      return { ok: true, results };
    })
  );

  ipcMain.handle(
    'sync:import',
    safe(async ({ sessionId, mode = 'original', targetCwd = '', overwrite = false } = {}) => {
      if (!syncStore) return { ok: false, error: '同步模块尚未就绪' };
      if (!sessionId) return { ok: false, error: '缺少会话 ID' };
      try {
        assertUuid(sessionId);
      } catch {
        return { ok: false, error: '非法会话 ID' };
      }
      const { client, key } = getSyncClient();
      const metaResp = await client.getMeta(sessionId);
      const meta = { ...metaResp.session, ...metaResp.blob };
      syncProgress({ phase: 'download', sessionId, message: '下载会话' });
      const stored = await client.download(meta, {
        onProgress: (p) =>
          syncProgress({
            phase: 'download',
            sessionId,
            percent: Math.round((p.index / p.total) * 100),
            message: '下载会话',
          }),
      });
      const bundle = decodeDownload({ stored, meta, key });
      const home = app.getPath('home');
      const mapped = mode === 'mapped';
      const target = mapped
        ? String(targetCwd || '').trim()
        : String(bundle.cwd || meta.cwd || '').trim();
      if (!target) {
        return { ok: false, error: '原样导入需要远程会话记录了 cwd；请改用映射导入' };
      }
      const projectKey = encodeProjectDir(target);
      const nextId = mapped ? randomUUID() : sessionId;
      const jsonl = mapped
        ? rewriteJsonl(bundle.jsonl, { fromSessionId: sessionId, toSessionId: nextId, toCwd: target })
        : bundle.jsonl;
      const result = writeImportedSession({
        home,
        projectKey,
        sessionId: nextId,
        jsonl,
        overwrite: Boolean(overwrite),
      });
      if (result.existed && !result.written) {
        return {
          ok: false,
          code: 'exists',
          error: '本机已存在同 ID 会话，是否覆盖？',
          sessionId: nextId,
        };
      }
      syncStore.setSessionState(nextId, {
        remoteSha: meta.rawSha256,
        revision: meta.revision,
        localSha: meta.rawSha256,
      });
      send('sync:changed', { imported: [{ sessionId: nextId, cwd: target, mode }] });
      syncProgress({ phase: 'done', sessionId: nextId, message: '导入完成' });
      return {
        ok: true,
        sessionId: nextId,
        cwd: target,
        projectKey,
        mode,
        file: result.file,
        rewritten: mapped,
      };
    })
  );

  ipcMain.handle(
    'sync:delete',
    safe(async ({ sessionIds = [] } = {}) => {
      const { client, creds } = getSyncClient();
      const data = await client.delete(sessionIds, { deviceId: creds.deviceId });
      for (const id of sessionIds) syncStore.removeSessionState(id);
      return { ok: true, ...data };
    })
  );

  ipcMain.handle(
    'sync:state',
    safe(async () => ({ ok: true, state: syncStore ? syncStore.listSessionState() : {} }))
  );

  ipcMain.handle(
    'pricing:status',
    safe(async () => ({
      ok: true,
      status: pricingStore
        ? pricingStore.status()
        : { fetchedAt: 0, count: 0, lastError: null, syncing: false, deepseek: deepSeekSlot(Date.now()) },
    }))
  );

  ipcMain.handle('pricing:sync', safe(async () => syncModelsDevPricing(true)));

  ipcMain.handle(
    'usage:last-turn',
    safe(async ({ sessionId } = {}) => {
      if (!sessionId) return { ok: true, turn: null };
      const entries = readUsage(usageFile).filter(
        (entry) => entry.sessionId === sessionId && Number(entry.durationMs) > 0
      );
      const last = entries.reduce(
        (latest, entry) => (!latest || entry.t > latest.t ? entry : latest),
        null
      );
      return {
        ok: true,
        turn: last
          ? {
              durationMs: Number(last.durationMs),
              t: last.t,
              model: last.model || '',
              costUsd: typeof last.costUsd === 'number' ? last.costUsd : null,
            }
          : null,
      };
    })
  );

  ipcMain.handle(
    'usage:stats',
    safe(async ({ range, start, end } = {}) => {
      const normalized = ['today', '7d', '30d', 'all', 'custom'].includes(range)
        ? range
        : '7d';
      let since = rangeSince(normalized);
      let until = Infinity;
      if (normalized === 'custom') {
        since = Number(start);
        until = Number(end);
        if (!Number.isFinite(since) || !Number.isFinite(until) || until < since) {
          return { ok: false, error: '时间范围不合法' };
        }
      }
      const entries = readUsage(usageFile, { since, until });
      entries.sort((a, b) => a.t - b.t);
      return {
        ok: true,
        range: normalized,
        summary: summarize(entries),
        entries: entries.slice(-200).reverse(),
      };
    })
  );

  ipcMain.handle(
    'env:status',
    safe(async () => {
      const providerList = providerStore
        ? providerStore.list()
        : { activeId: '', profiles: [] };
      const active = providerList.profiles.find((item) => item.id === providerList.activeId);
      const activeProvider = active
        ? {
            name: active.name,
            baseUrl: active.baseUrl,
            hasKey: active.hasKey,
          }
        : null;
      return collectEnvStatus({
        home: app.getPath('home'),
        cwd: store.get().cwd || app.getPath('home'),
        platform: process.platform,
        isPackaged: app.isPackaged,
        env: process.env,
        activeProvider,
        localAppData: process.env.LOCALAPPDATA,
        programFiles: process.env.ProgramFiles,
        programFilesX86: process.env['ProgramFiles(x86)'],
        resolveBundledClaude: resolveBundledClaudeForEnv,
      });
    })
  );

  ipcMain.handle(
    'env:action',
    safe(async ({ actionId } = {}) => {
      const action = resolveEnvAction(actionId);
      if (!action) return { ok: false, error: '不支持的操作' };

      const now = Date.now();
      const last = lastEnvActionAt.get(actionId) || 0;
      if (now - last < 30_000) return { ok: false, error: '操作太频繁，请稍后再试' };
      lastEnvActionAt.set(actionId, now);

      if (action.kind === 'download' || action.kind === 'docs') {
        await openFixedUrl(action.url);
        return { ok: true, kind: action.kind, message: '已打开官方页面' };
      }

      if (action.kind === 'install') {
        const winget = await probeWingetNow();
        if (process.platform !== 'win32' || !winget.available) {
          const url = FALLBACK_URLS[action.tool];
          if (!url) return { ok: false, error: '未知组件' };
          await openFixedUrl(url);
          return {
            ok: true,
            kind: 'download',
            degraded: true,
            message: '本机 winget 不可用，已打开官方下载页',
          };
        }
        const script = buildWingetScript(action.tool, 'winget');
        if (!script) return { ok: false, error: '未知组件' };
        await spawnVisiblePowerShell(script);
        return {
          ok: true,
          kind: 'install',
          message: '已打开安装窗口，安装完成后请点“重新检查”',
        };
      }

      if (action.kind === 'launch-ccswitch') {
        const exe = findCcSwitchPath({
          env: withDarwinPath(process.env),
          localAppData:
            process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local'),
          programFiles: process.env.ProgramFiles || 'C:\\Program Files',
        });
        if (!exe) {
          await openFixedUrl(FALLBACK_URLS.ccswitch);
          return { ok: true, kind: 'download', message: '未找到 CC Switch，已打开下载页' };
        }
        await spawnDetached(exe);
        return { ok: true, kind: 'launch', message: '正在启动 CC Switch' };
      }

      return { ok: false, error: '不支持的操作' };
    })
  );

  ipcMain.handle(
    'global-rules:get',
    safe(async () => ({ ok: true, ...readClaudeMd(app.getPath('home')) }))
  );

  ipcMain.handle(
    'global-rules:save',
    safe(async ({ content } = {}) => {
      const result = writeClaudeMd(app.getPath('home'), content);
      return { ok: true, ...result };
    })
  );

  ipcMain.handle(
    'session:start',
    safe(async ({ key, ...payload } = {}) => {
      if (!key) return { ok: false, error: '缺少会话标识' };
      let manager = sessions.get(key);
      if (!manager) manager = createSessionManager(key);
      else await manager.close();
      focusedKey = key;
      const runtime = getProviderRuntime();
      const result = await manager.start({ ...payload, ...runtime });
      const patch = { cwd: payload?.cwd || store.get().cwd };
      if (payload?.model) patch.model = payload.model;
      if (payload?.permissionMode) patch.permissionMode = payload.permissionMode;
      store.merge(patch);
      return result;
    })
  );

  ipcMain.handle(
    'session:resume',
    safe(async ({ key, sessionId, cwd, model, permissionMode } = {}) => {
      if (!key) return { ok: false, error: '缺少会话标识' };
      let manager = sessions.get(key);
      if (!manager) manager = createSessionManager(key);
      else await manager.close();
      focusedKey = key;
      const runtime = getProviderRuntime();
      const result = await manager.start({
        cwd,
        model,
        permissionMode,
        resume: sessionId,
        ...runtime,
      });
      store.merge({ cwd: cwd || store.get().cwd, lastSessionId: sessionId });
      return result;
    })
  );

  ipcMain.handle(
    'session:send',
    safe(async ({ key, text, content, steer } = {}) => {
      const manager = getSessionManager(key);
      if (!manager) return { ok: false, error: '会话尚未启动' };
      focusedKey = key;
      return manager.send(content ?? text, { priority: steer ? 'next' : undefined });
    })
  );

  ipcMain.handle(
    'session:set-permission-mode',
    safe(async ({ key, mode } = {}) => {
      const manager = getSessionManager(key);
      if (manager) {
        const result = await manager.setPermissionMode(mode);
        if (!result?.ok) return result;
      }
      store.merge({ permissionMode: mode });
      return { ok: true };
    })
  );

  ipcMain.handle('session:close', safe(async ({ key } = {}) => closeSessionManager(key)));

  ipcMain.handle(
    'session:interrupt',
    safe(async ({ key } = {}) => {
      const manager = getSessionManager(key);
      return manager ? manager.interrupt() : { ok: true };
    })
  );

  ipcMain.handle(
    'schedule:list',
    safe(async () => ({
      ok: true,
      schedules: scheduleStore.list(),
      status: scheduleManager?.status() || { running: false, current: null },
    }))
  );

  ipcMain.handle(
    'schedule:save',
    safe(async (payload = {}) => {
      const schedule = scheduleStore.save(payload);
      emitScheduleChanged();
      return { ok: true, schedule };
    })
  );

  ipcMain.handle(
    'schedule:remove',
    safe(async ({ id } = {}) => {
      const removed = scheduleStore.remove(id);
      emitScheduleChanged();
      return removed ? { ok: true } : { ok: false, error: '计划不存在' };
    })
  );

  ipcMain.handle(
    'schedule:toggle',
    safe(async ({ id, enabled } = {}) => {
      const schedule = scheduleStore.toggle(id, Boolean(enabled));
      if (!schedule) return { ok: false, error: '计划不存在' };
      emitScheduleChanged();
      return { ok: true, schedule };
    })
  );

  ipcMain.handle(
    'schedule:run-now',
    safe(async ({ id } = {}) => {
      if (!scheduleManager) return { ok: false, error: '定时计划尚未就绪' };
      return scheduleManager.runNow(id);
    })
  );

  ipcMain.handle(
    'schedule:runs',
    safe(async ({ scheduleId = '', limit = 50 } = {}) => ({
      ok: true,
      runs: scheduleStore.listRuns({ scheduleId, limit }),
    }))
  );

  ipcMain.handle(
    'session:focus',
    safe(async ({ key } = {}) => {
      const manager = getSessionManager(key);
      if (!manager) return { ok: true, attached: false };
      focusedKey = key;
      manager.lastActiveAt = Date.now();
      return { ok: true, attached: true };
    })
  );

  ipcMain.handle(
    'permission:respond',
    safe(async ({ key, id, decision } = {}) => {
      const manager = getSessionManager(key);
      if (!manager) return { ok: false, error: '会话已关闭' };
      return manager.respondPermission(id, decision);
    })
  );

  ipcMain.handle(
    'question:respond',
    safe(async ({ key, id, answers, response } = {}) => {
      const manager = getSessionManager(key);
      if (!manager) return { ok: false, error: '会话已关闭' };
      return manager.respondQuestion(id, { answers, response });
    })
  );

  ipcMain.handle(
    'plan:respond',
    safe(async ({ key, id, decision, editedPlan, feedback } = {}) => {
      const manager = getSessionManager(key);
      if (!manager) return { ok: false, error: '会话已关闭' };
      return manager.respondPlan(id, decision, editedPlan, feedback);
    })
  );
}

function buildMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '新建会话',
          accelerator: 'CmdOrCtrl+N',
          click: () => send('menu:new-session'),
        },
        {
          label: '打开工作目录…',
          accelerator: 'CmdOrCtrl+O',
          click: () => send('menu:pick-directory'),
        },
        {
          label: '导出当前对话…',
          accelerator: 'CmdOrCtrl+E',
          click: () => send('menu:export'),
        },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        {
          label: '页内查找',
          accelerator: 'CmdOrCtrl+F',
          click: () => send('menu:find'),
        },
        { role: 'reload', label: '重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于 ClaudeDesk',
          click: () => {
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: '关于 ClaudeDesk',
              message: 'ClaudeDesk',
              detail: `版本 ${app.getVersion()}\n基于 Claude Agent SDK 的桌面工作台。`,
              buttons: ['好的'],
            });
          },
        },
      ],
    },
  ];

  if (process.platform === 'darwin') {
    template.unshift({
      label: 'ClaudeDesk',
      submenu: [
        { role: 'about', label: '关于 ClaudeDesk' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 ClaudeDesk' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '显示全部' },
        { type: 'separator' },
        { role: 'quit', label: '退出 ClaudeDesk' },
      ],
    });
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const gotLock = IS_SMOKE ? true : app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('com.yymy.claudedesk');
    store = new Store(app.getPath('userData'));
    libraryStore = new LibraryStore(app.getPath('userData'));
    providerStore = new ProviderStore({
      dir: app.getPath('userData'),
      encrypt: (value) => {
        if (!safeStorage.isEncryptionAvailable()) {
          throw new Error('当前系统不支持安全存储，无法保存 API Key');
        }
        return safeStorage.encryptString(value).toString('base64');
      },
      decrypt: (value) => {
        if (!safeStorage.isEncryptionAvailable()) {
          throw new Error('当前系统不支持安全存储，无法读取 API Key');
        }
        return safeStorage.decryptString(Buffer.from(value, 'base64'));
      },
    });
    usageFile = path.join(app.getPath('userData'), 'usage.jsonl');
    pricingStore = new ModelsDevPricingStore(app.getPath('userData'));
    scheduleStore = new ScheduleStore({ dir: app.getPath('userData') });
    scheduleManager = new ScheduleManager({
      store: scheduleStore,
      createSessionManager: () =>
        new SessionManager({ claudeExecutable: resolveClaudeExecutable() }),
      getProviderRuntime,
      notify: notifySchedule,
      onChanged: emitScheduleChanged,
      onRunFinished: (run) => send('schedule:run-finished', { run }),
    });
    syncStore = new SyncStore({
      dir: app.getPath('userData'),
      encrypt: (value) => {
        if (!safeStorage.isEncryptionAvailable()) {
          throw new Error('当前系统不支持安全存储，无法保存同步令牌');
        }
        return safeStorage.encryptString(value).toString('base64');
      },
      decrypt: (value) => {
        if (!safeStorage.isEncryptionAvailable()) {
          throw new Error('当前系统不支持安全存储，无法读取同步令牌');
        }
        return safeStorage.decryptString(Buffer.from(value, 'base64'));
      },
    });
    registerIpc();
    buildMenu();
    createWindow();
    startIdleReaper();
    scheduleManager.start();
    if (!IS_SMOKE) {
      setTimeout(() => {
        syncModelsDevPricing(false).catch(() => {});
      }, 1500).unref?.();
      const pricingTimer = setInterval(() => {
        syncModelsDevPricing(false).catch(() => {});
      }, MODELS_DEV_REFRESH_MS);
      pricingTimer.unref?.();
    }

    if (!IS_SMOKE) {
      try {
        createTray();
      } catch (err) {
        console.error('[tray] 创建托盘失败:', err);
      }
      globalShortcut.register(QUICK_SHORTCUT, toggleQuickWindow);
      if (!globalShortcut.isRegistered(QUICK_SHORTCUT)) {
        console.error('[shortcut] 快速提问快捷键注册失败，可能被其他程序占用');
      }
    }
  });

  app.on('activate', () => {
    if (mainWindow) showMainWindow();
  });

  app.on('window-all-closed', () => {
    // 有托盘时常驻后台；没有托盘（冒烟测试或托盘创建失败）就正常退出
    if (!tray) app.quit();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    globalShortcut.unregisterAll();
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    scheduleManager?.stop();
    closeAllSessions();
  });
}
