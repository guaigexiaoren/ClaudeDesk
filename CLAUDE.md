# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概览

ClaudeDesk 是 Claude Code 的桌面图形客户端：Electron 45 + esbuild + `@anthropic-ai/claude-agent-sdk`。界面负责会话列表、对话流、权限弹窗等，真正的执行仍由随包内置的 Claude Code CLI 完成。

- 复用本机 `~/.claude` 的登录、配置和 MCP；应用自身不管理账号、不保存 API Key。
- 支持多会话并行：会话由渲染进程生成 key，后端每个 key 一个 CLI 进程，事件按 key 路由；侧边栏每个会话有独立状态灯。
- 其他主要能力：图片附件（真实图片块）、文件附件（只记录绝对路径）、四种权限模式、计划审批、工单式侧栏与对话内联审批卡、历史分页、上下文压缩提示、输入框上下文预算提示、托盘与全局快速提问、GitHub 更新检查。
- 主要面向 Windows x64（绿色 zip / 便携 exe）；macOS 可在 Mac 上打包。

## 常用命令

```bash
npm install
npm start                  # 开发运行；prestart 会先执行 build:renderer
npm run build:renderer     # esbuild 构建 bundle.js / bundle.css / highlight.bundle.js
npm test                   # node --test，共 175 项单元测试
node --test tests/format.test.js                                     # 只跑一个测试文件
node --test --test-name-pattern="关键词" tests/session-groups.test.js  # 只跑匹配的用例
node tools/e2e-session.js  # 端到端冒烟：真实拉起 Claude（会消耗少量额度）
npm run pack               # 只生成 release/win-unpacked
npm run dist               # Windows：便携版 + 绿色 zip
npm run dist:zip           # 只出绿色 zip
npm run dist:portable      # 只出便携版 exe
npm run dist:mac           # macOS：dmg + zip（必须在 Mac 上执行）
```

打包时的仓库约束：

- GitHub 不可达时，可复用本地 Electron 缓存：`npx electron-builder --win zip -c.electronDist=<缓存里的 electron-v45*-win32-x64.zip>`。
- 不要改动 `npmRebuild: false`：当前没有需要重编译的原生模块，保留它可以避免 electron-builder 触发 node-gyp。
- 不要移除 `asarUnpack` 里的 `node_modules/@anthropic-ai/**/*`：SDK 的 `claude.exe` 在 asar 内无法执行。
- 当前 `node_modules` 只装了 win32-x64 的 CLI 平台包；在 Mac 上需要重新 `npm install` 才会装 darwin 包。

## 架构

### 主进程（`electron/`，CommonJS）

- `main.js`：窗口、托盘、快速提问窗口、菜单和全部 IPC。`sessions` Map 按 key 管理多个 `SessionManager`；所有推给渲染层的事件都带 key；空闲会话默认 30 分钟回收（`CLAUDE_DESK_IDLE_MS` 可调）。
- `session.js`：`MessageQueue` + `SessionManager`。用流式输入 `query({ prompt: asyncIterable })` 保持一个 CLI 子进程多轮对话；`canUseTool` 按工具名分流：普通工具走 permission，`AskUserQuestion` 走 question，`ExitPlanMode` 走 plan；计划模式下普通工具自动允许，`AskUserQuestion` 仍会弹出问答卡用于和用户对齐需求，只有 `ExitPlanMode` 进入计划审批。`interrupt`、`close`、`_settlePending` 负责收尾，避免权限 Promise 悬挂。
- `preload.cjs`：`contextBridge` 暴露 `window.desk` 白名单接口和事件订阅，渲染层只能通过这些接口访问主进程。
- `store.js`：`app.getPath('userData')/settings.json` 的原子读写（临时文件 + rename）。
- `schedule-cron.js`：定时计划的纯计算，解析 5 段 cron（`*`/列表/范围/步长，本地时区）、计算下一次运行时间和中文摘要。
- `schedule-store.js`：`userData/schedules.json` 的计划与最近 200 条运行记录，原子读写并校验名称、提示词、频率、权限模式和结束时间。
- `schedule-manager.js`：本地调度器，每 5 秒检查到期计划；到期后先推进下一次时间，不做错过补跑；同一时间只运行一个计划，其余到期项记「已跳过」。每次运行创建独立 `SessionManager`，无人值守时自动拒绝权限、跳过提问和计划审批，结束后写运行记录并发系统通知。
- `session-config.js`：模型、effort、上下文档位的归一化和默认 700K 压缩线。
- `project-rules.js`：项目 `CLAUDE.md`/`.claude/CLAUDE.md` 的安全读写，复用全局规范的原子写和备份；只允许写应用打开过的目录。
- `worktree.js`/`worktree-store.js`：Git 工作树的创建、摘要、应用回本地和删除，记录在 `userData/worktrees.json`；工作树默认用于 Git 仓库新会话。
- `expert-store.js`：`userData/experts.json` 的专家预设（提示词、模型、权限、技能白名单）。
- `zip.js`：基于 yauzl 的安全 ZIP 解压，拒绝路径穿越、符号链接和超限压缩包。
- `update-check.js`：比较 GitHub 各分支最新提交/版本与本地构建信息，纯函数可单测；构建时由 `tools/write-build-info.js` 写入 `electron/build-info.json`。

### 渲染层（`renderer/`，ESM 源码）

- `app.js` 是唯一 UI 源码，由 esbuild 打包成 `bundle.js` / `bundle.css`；`highlight-entry.js` 生成按需加载的懒加载包；`quick.html` + `quick.js` 是快速提问窗口；`session-groups.js`、`format.js`、`ticket-facts.js`、`theme.js`、`accent.js`、`context-budget.js` 是可直接测试的纯函数模块。
- 渲染层默认 `uiMode: 'ticket'`：权限审批以对话内联卡呈现，提问和计划审批在输入框上方的 `#approval-dock` 呈现；计划「拒绝并反馈」复用主输入框的反馈模式。侧栏目录可折叠并显示待审批数量；旧的 `#question-review` 面板和计划 dock 只保留为兼容路径。
- 侧栏底部「回收站」打开与设置同风格的弹窗，可单个或勾选多个会话恢复、清空所选，也可全部清空；清空会调用 SDK 彻底删除会话文件，操作前二次确认。
- 侧栏底部「任务中心」打开同类弹窗，分「任务」「待审批」「定时计划」「运行记录」四页；任务页汇总 TodoWrite、子代理、后台任务和工具进度，定时计划支持一次/每天/每周/间隔/cron、立即运行、暂停、编辑、删除。完成/失败/超时会通过系统通知和 `schedule:run-finished` 事件刷新侧栏会话列表。
- 输入框上方「模型」菜单切换模型、思考强度（low–max）和自动压缩窗口（200K/400K/700K/1M）；运行中优先通过 SDK 的 `setModel`/`applyFlagSettings` 热更新，失败时提示重开会话。
- 每条用户消息的「本轮变更」打开 diff 弹窗：从工具结果和 transcript 读取逐文件 patch，回滚前用 `rewindFiles(dryRun:true)` 预览。
- 设置页新增「项目规范」（当前 cwd 的 `CLAUDE.md`/`.claude/CLAUDE.md`）和「专家预设」；技能支持 Git、本地目录、ZIP 三种来源，WorkBuddy/Claude 的 `SKILL.md` 结构直接兼容，专用变量会提示。
- 输入框左下角的上下文预算扇形通过 `session:context-usage` 读取 SDK 的 `getContextUsage({ detail: 'summary' })`，按系统/工具/记忆/对话/预留分类展示占比；SDK 不支持时只显示灰色轨道。
- Git 仓库新会话默认在 `userData/worktrees/<repoHash>/<slug>` 的独立工作树运行，侧栏归到仓库分组并标注「工作树」；会话菜单可应用回本地或删除工作树。定时计划仍在本目录运行，不自动建工作树。
- 关键状态集中在 `app.js` 顶部的 `state`：`activeKey`、`keyToSession/sessionKeys`、`sessionStatus`、`commandsByKey/metaByKey/modeByKey`、`historyCache/historyView`、`pendingEvents`、`switchToken`。
- 事件流：主进程 `session:event/state/permission/question/plan/error` → preload 订阅 → `handleSessionEvent`。非当前会话只更新状态灯和后台活动计时，不渲染；当前会话才进入 `handleEvent`。
- 切换会话用 `switchToken` 丢弃过期结果；历史只保留最近 5 个会话的内存缓存，每次只渲染最近 50 条，顶部「加载更早」按需追加。

### 历史与上下文

- 主进程 `session:history` 调用 `getSessionMessages(sessionId, { includeSystemMessages: true })`，过滤 sidechain 消息，并把 `tool_result` 内容截到 8000 字再通过 IPC 回传。
- 渲染层识别 `system` 历史条目为压缩边界并显示提示；实时压缩通过 `system/status`（compacting）和 `system/compact_boundary` 显示进度与 token 变化。
- 历史文件由 Claude Code 写在 `~/.claude/projects/<编码后的目录>/*.jsonl`，应用只读；不要自己拼编码目录，交给 SDK 的 `listSessions`/`getSessionMessages`。

### 运行时与鉴权

- 打包时 `main.js` 的 `resolveClaudeExecutable()` 把 `pathToClaudeCodeExecutable` 指到 `resources/app.asar.unpacked/node_modules/@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude.exe`；开发时返回 null，由 SDK 从 `node_modules` 解析。
- 应用不处理登录：会话启动时传 `settingSources: ['user', 'project', 'local']` 并继承 `process.env`，由 CLI 自己读取 `~/.claude` 的凭证或环境变量（API Key、中转代理等）。换机器必须重新登录或配置同一通道。
- 新会话首次运行前，`~/.claude` 里需要有可用的登录/配置；否则错误会经 `session:error` 显示在界面的红色错误栏。

### 测试

`tests/` 使用 Node 内置 runner，覆盖纯逻辑：消息队列、权限/问答/计划的回填、中断收尾、会话分组、会话状态机、耗时格式、cron 解析、定时计划存储与调度（假时钟/假会话）。测试不启动 Electron；界面改动用 `npm start` 和 `tools/e2e-session.js` 验证。

## 仓库特有的注意事项

- `renderer/bundle.js`、`bundle.css`、`highlight.bundle.js` 是生成物且已 gitignore：不要手改，改源码后执行 `npm run build:renderer`。
- 渲染进程处于沙箱（`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`）。需要新能力时在 `preload.cjs` 增加白名单接口，不要在渲染层直接引 Node。
- 新增会话事件通道时，需同时更新 `preload.cjs` 的订阅、`main.js` 的发送端和 `app.js` 的处理器；事件必须带 key。
- UI 文案保持中文；颜色和字号走 `styles.css` 的 CSS 变量，不要写死颜色。
- `DESIGN.md` 是早期的 v1 设计草案，部分内容已过时（如多会话、zip 打包、权限模式）；与当前实现冲突时以代码和 `package.json` 为准。
