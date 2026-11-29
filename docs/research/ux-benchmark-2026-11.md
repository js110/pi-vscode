# Pi for VS Code — UI/UX 对标研究与提升清单

> 调研日期：2026-11-28。对象：`jiangsheng666.piByue` v1.1.1。
> 证据来源：① Marketplace Gallery API 实时榜单；② 真实下载并解包 16 个 vsix（共 1.17 GB，见文末「本地资料」）；③ 把本项目**真实编译产物** `out/webview` 放进 headless Chromium，用本机 VS Code 1.148 的 `dark_modern` / `light_modern` 主题 token 渲染 7 个界面状态 × 3 种宽度，做 DOM 度量（溢出、字号、点击目标、对比度、焦点环、纵向占比）。脚本与截图在 `.cache/ui-audit/`。

---

## 0. 一句话结论

**功能深度已经在前沿**（队列编辑、检查点步进、审批记忆、引用选段、会话树、皮肤、双语、IDE 桥……很多是 Cline / Roo / Kilo 都没有的）。
**差距不在「有没有」，而在五个面**：

1. **外壳集成** — 入口少、菜单项少、没有把动作挂到 VS Code 原生的标题栏 / 编辑器标题 / 右键菜单 / 终端 / SCM / 测试上。
2. **可发现性** — 没有引导（walkthrough / 空状态 CTA），空状态是一句口号。
3. **键盘效率** — 面板内几乎只有 Enter / Esc；而 3 个全局快捷键里有 2 个**覆盖了 VS Code 内置默认键**，1 个 Esc 未限定焦点。
4. **信息密度与可读性** — 7 类 10px 小字、18–21px 的点击目标、窄宽度下关键信息被截断、流式状态下固定 UI 占掉 39–45% 的高度。
5. **打磨细节** — `<summary>` 无焦点环、文本按钮对比度 3.07:1、无 trust / 虚拟工作区声明。

下面的问题都带实测数字，按优先级排。

---

## 1. 对标总表（数据取自各 vsix 的 package.json）

| 插件 | 安装量 | 视图容器 | `view/title` 原生动作 | `editor/title` 入口图标 | 弹出为编辑器 Tab / 窗口 | 快捷键数 | 设置项 | Walkthrough | Trust 声明 |
|---|---|---|---|---|---|---|---|---|---|
| GitHub Copilot Chat | 7,950 万 | 活动栏 | ✓ | ✓ | ✓（原生） | 4 | 177 | ✓ | ✗ |
| Claude Code | 3,120 万 | 活动栏 + 副侧栏 | ✗ | ✓ | ✓ Tab / 编辑器 / 新窗口 | 9 | 28 | ✓ | ✓ |
| Codex | 1,720 万 | 活动栏 + 副侧栏 | ✗ | ✓ | ✓（customEditor） | 1 | 8 | ✗ | ✗ |
| Cline | 606 万 | 活动栏 | ✓ | ✗ | — | 3 | 0（全在自带设置页） | ✓ | ✗ |
| Continue | 463 万 | 活动栏 + 面板 | ✓ | ✓ | ✓ 新窗口 | 21 | 12 | ✗ | ✗ |
| Blackbox Agent | 293 万 | 活动栏 | ✓ | ✓ | ✓ | 1 | 2 | ✓ | ✗ |
| Qoder / Lingma | 278 万 | 活动栏 | ✓ | ✓ | — | 8 | 20 | ✗ | ✗ |
| Roo Code | 212 万 | 活动栏 | ✓ | ✓ | ✓ | 2 | 18 | ✗ | ✗ |
| Amazon Q | 190 万 | 活动栏 + 面板 | ✓ | ✗ | — | 23 | 30 | ✓ | ✗ |
| Kilo Code | 177 万 | 活动栏 | ✓ | ✓ | ✓ | 41 | 41 | ✗ | ✗ |
| Antigravity | 110 万 | 活动栏 | ✓ | ✓ | — | 36 | 13 | ✗ | ✗ |
| Augment | 79 万 | 活动栏 | ✓ | ✗ | — | 26 | 10 | ✗ | ✗ |
| Kimi Code | 65 万 | 活动栏 | ✓ | ✗ | — | 2 | 7 | ✗ | ✓ |
| Chat for Claude Code | 60 万 | 活动栏 | ✓ | ✓ | ✓ | 1 | 10 | ✗ | ✗ |
| Amp | 11 万 | 活动栏 | ✗ | ✗ | 审查面板 | 18 | 31 | ✗ | ✓ |
| **Pi（本项目）** | — | **仅副侧栏** | **✗** | **✗** | **✗** | 6 | 18 | **✗** | **✗** |

观察：
- **16 家全部贡献活动栏容器**；Claude Code / Codex 虽默认副侧栏，但同时贡献活动栏容器（用 `doesNotSupportSecondarySidebar` 上下文键互斥），并在 **编辑器标题栏放 logo** 作为常驻入口。本项目的副侧栏容器没有活动栏图标，目前是用**状态栏项**补偿（`statusBar.openPanel`）。
- **`view/title` 原生动作**（New / History / Settings / Account）是 Cline 系的标准做法：图标在 webview 之外的 VS Code 标题栏里，面板未聚焦也能点，且省掉面板内一整行。
- **面板内快捷键体系**：Kilo 41 个、Antigravity 36 个、Augment 26 个，全部用 `when` 限定「面板聚焦」上下文键。

---

## 2. 问题清单（按优先级）

### P0 — Bug 级，改动很小

#### P0-1 全局快捷键覆盖了 VS Code 内置默认键

| 本项目绑定 | `when` | 被覆盖的内置命令（已在本机 VS Code 1.148 键表中确认） |
|---|---|---|
| `Ctrl/Cmd+Shift+N` → `pi-agent.newChat` | 无 | `workbench.action.newWindow`（**新建窗口**） |
| `Ctrl/Cmd+Shift+L` → `pi-agent.focusChat` | 无 | `editor.action.selectHighlights`（**选中所有匹配项**，多光标常用键） |
| `Esc` → `pi-agent.abort` | `pi-agent.isStreaming`（全局上下文，不限定焦点） | 编辑器里 Esc 的所有默认行为（关建议、清选区、关查找…） |

扩展贡献的键绑定在 `when` 成立时**优先于内置默认键**。也就是说：装上插件后，任何窗口里 `Ctrl+Shift+N` 不再新建窗口、编辑器里 `Ctrl+Shift+L` 不再多光标；Pi 在跑的时候，在编辑器里按 Esc 会中断 Agent。

> 请用 F5 花 1 分钟确认：打开编辑器按 `Ctrl+Shift+L`。

**对标做法**（全部限定焦点上下文键）：
- Claude Code：`focus` = `Ctrl+Esc` when `editorTextFocus`；`blur` = 同键 when `!editorTextFocus` —— **同一个键在编辑器和面板之间来回切**。
- Kilo / Roo：`ctrl+shift+a focusChatInput`（无冲突的键位）。
- Continue / Amp / Augment / Antigravity：`Ctrl+L`（Antigravity 还提供 `keybindingScheme` 设置让用户换方案）。
- Codex：`ctrl+n newChat` when `chatgpt.supportsNewChatKeyShortcut`（仅在面板内）。

**改法**：
1. 给三个键加 `when`，需要新增一个上下文键 `pi-agent.chatFocused`（webview `focus`/`blur` 时 `postMessage` → 宿主 `setContext`）。
2. `newChat` 改成仅在面板内生效（`pi-agent.chatFocused`），全局用 Command Palette。
3. `focusChat` 换键或改成双向：`Ctrl+Esc`（或保留 `Ctrl+Shift+L` 但 `when: !editorTextFocus`）。
4. `abort` 的 Esc：`when: pi-agent.isStreaming && pi-agent.chatFocused`（面板内 webview 已自己处理 Esc）。

#### P0-2 `<summary>` 没有可见焦点环（键盘不可达）

实测：`.thinking-summary`、`.changed-files-summary`、`.queued-summary` 聚焦后 `outline: none` 且无 `box-shadow`。这三个是工具活动 / 改动文件 / 队列的唯一展开入口。

对标：Claude Code 的 CSS 里 `focus-visible` 出现 38 处、`forced-colors: active` 5 处；本项目 `focus-visible` 6 处、`forced-colors` 0 处。

**改法**：统一加一条
```css
summary:focus-visible, [role="button"]:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
@media (forced-colors: active) { …用系统色 }
```

---

### P1 — 体验明显

#### P1-1 入口与可发现性

现状：
- 视图只在副侧栏；没有活动栏图标；没有 `editor/title` 常驻入口。
- 没有 `view/title` 动作；新建 / 会话 / 设置 / 精简视图 4 个图标放在面板内第二行（34px 高，图标 26×26）。
- 没有 walkthrough；没有 `viewsWelcome`。

对标：
- **Claude Code** 的 walkthrough 4 步，带 `completionEvents`（打开面板即标记完成）；并贡献 `claudeCode.preferredLocation`（panel / sidebar / editor，**用户在哪里打开就自动记住**）。
- **Cline** walkthrough 第一句是「Start with a Goal, Not Just a Prompt」，最后一句是「You're Always in Control —— Review plans and diffs. Approve changes before they happen.」—— 先讲心智模型，再讲功能。
- **Codex** 的 `chatgpt.openSidebar` 就是 `editor/title` 里的 logo。

**改法**：
1. `package.json`：同时贡献 `activitybar` 容器（设置 `pi-agent.defaultLocation: secondary | primary`，或用上下文键二选一）。
2. `editor/title` 加 `$(pi)` 打开面板图标（`navigation` 组）。
3. `view/title` 加 4 个带图标命令：New Agent / Sessions / Settings / Focus view；面板内第二行只保留状态。
4. 加 3–4 步 walkthrough + 空状态 CTA（见 P1-4）。

#### P1-2 面板内没有键盘体系

现状（`main.ts` 的 keydown 处理）：`Enter` 发送、`Shift+Enter` 换行、`Ctrl/Cmd+Enter`（流式时 steer/queue 切换）、`Esc` 中断/取消编辑、上下方向键翻历史、菜单内导航。**没有**：聚焦切换、面板内新建、切标签、会话内查找、命令面板、循环思考级别等。

对标（面板聚焦时）：

| 动作 | Claude Code | Codex | Kilo | Antigravity | Augment | Amp |
|---|---|---|---|---|---|---|
| 编辑器 ⇄ 面板 | `Ctrl+Esc` 双向 | — | `Ctrl+Shift+A` | `Ctrl+L` / `Ctrl+I` toggleChatFocus | `Ctrl+L` | `Ctrl+I` |
| 新会话 | `Ctrl+N`（可选） | `Ctrl+N` | `Ctrl+T` | `Ctrl+Shift+L` | `Ctrl+N` | `Ctrl+L` |
| 切会话/标签 | `Cmd+Shift+T` 重开关闭的 | — | `Ctrl+Alt+←/→`、`Ctrl+1..9` | `Alt+↑/↓` / `Ctrl+[ ]` | `Ctrl+]` / `Ctrl+[` | `Ctrl+K` switcher |
| 会话内查找 | — | — | `Ctrl+F` | `Ctrl+F` | — | `Ctrl+F` |
| 循环模式/模型 | — | Command Menu `Ctrl+K` | `Ctrl+.` | `Ctrl+/` | `Ctrl+.` | `Ctrl+Shift+M` |
| 选区加入对话 | `Alt+K` | 右键 Add to Codex Chat | `Ctrl+K Ctrl+A` | `Ctrl+L` / 终端内同键 | — | — |
| 自动批准开关 | — | — | `Ctrl+Alt+A` | — | `Ctrl+Shift+Enter` allow | — |
| 撤销/重做行内 diff | — | — | — | `Ctrl+Z` / `Ctrl+Y` | — | — |

**改法**：用 `pi-agent.chatFocused` 限定，先加最常用的 8 个：
`Ctrl+L`（编辑器⇄面板双向聚焦）、`Ctrl+N`（面板内新 Agent）、`Ctrl+1..9` / `Ctrl+Alt+←→`（切标签）、`Ctrl+F`（会话内查找——可直接用 VS Code webview 的 `enableFindWidget`，零成本）、`Ctrl+K`（斜杠命令菜单，替代输入 `/`）、`Ctrl+.`（循环思考级别）、`Ctrl+Shift+V` 无需。并在设置里加「显示快捷键提示」（Kilo 的 `showShortcutHints`）。

#### P1-3 纵向空间：固定 UI 太高

实测（高度 760px，默认字号 13px）：

| 状态 | 头部 | 输入区 | 合计占高 |
|---|---|---|---|
| 空闲 | 64.6px | 89px（输入框 1 行 22px + 底栏 44px） | **20%** |
| 有改动文件 | 64.6 | 148（改动条 53px，600px 宽时 40px） | 26–28% |
| 流式 + 队列 2 条 + 改动 | 64.6 | 277（改动 53 + 队列 98 + 底栏在 ≤360px 时折成 2 行 75） | **39–45%** |
| 压缩提示 | 64.6 | 258 | 38–42% |
| 斜杠菜单展开 | 64.6 | 348 | 53–54% |

在笔记本上（webview 实际高度常常只有 ~600px）流式时一半以上是固定 UI。

对标：
- Claude Code：`contextUsageThreshold` 默认 **50%**，低于阈值**不显示**上下文指示器；`focusView` 把工具调用折叠成一行「当前正在运行：X」。
- Codex：composer 底栏单行；队列消息有完整操作（编辑 / 删除可撤销 / 转 side chat / 中断后「Queue paused because you interrupted」+ Clear queue）。
- Copilot：输入框默认多行高，其余收进一行底栏。

**改法**：
1. 队列 `<details>` 默认折叠为一行摘要（`2 pending · Steer`），新增消息时短暂展开再收起。
2. 改动文件条压到 32px（图标 + 文件名 + 计数），步进器和 Review 收进 `…` 或悬停显示。
3. 上下文指示器：低于 50% 只留细进度条或隐藏数字（窄宽下 `18.9k / 200.0k · 9%` 被截断 48px，本来就不可读）。
4. 面板头部合并为一行（品牌 + 标签 + 状态），动作图标移到 `view/title`（见 P1-1）。
5. ≤360px 的流式底栏：Stop 做成通栏主按钮，steer/send 图标并入输入框右侧，不要第二行。
6. 输入框默认 2–3 行高（`rows` 自适应的最小高度从 22px 提到 ~44px），这对「写长 prompt 的 Agent 面板」很重要。

#### P1-4 空状态：「Just do it.」

现状：空会话是 π + 「Just / do it.」+ `/ skills @ mention`（占 441px 高）+ 配置统计横幅（`Read from Pi: N providers · N models · N skills` + Re-check）。**没有任何可点的下一步**。
- 「Just Do It」是 Nike 的注册口号，用在产品首屏有商标风险。
- 配置状态是有的，但「能做什么 / 第一步是什么」没有；未登录时只有一句 `/login` 提示文案。

对标：
- **Claude Code**：`Welcome to Claude Code` → 引导清单（可配置 `hideOnboarding`）→ 示例 prompt（「Update or create a helpful README」「What does this code do?」「Does this look right?」）→ 模型/effort/模式切换提示（「Press … to switch modes」）。
- **Copilot**：首屏给建议 prompt。
- **Cline**：walkthrough 承担「能做什么」的说明（面板首屏保持极简）。

**改法**：空状态改成
1. 一句定位（如「和 Pi 一起读代码、改代码」）；
2. 配置状态行（`✓ 3 providers · 12 models`，或 `未登录 → /login` 按钮）；
3. 4 个**可点的**示例/上下文动作：「解释当前文件」「为选区写测试」「找 TODO 并修」「总结这个仓库」——点了直接填入输入框并发送；
4. 快捷键提示一行。

#### P1-5 小字与小目标

实测字号（默认 13px 基准，`--fs-micro` = 10px）：
`message-footer`、用户头像「Me」、`turn-no`、`changed-files-position`、`meter-label`、`queued-item-kind`、`tool-status.pending` —— **7 类都是 10px**。
对标：VS Code 自身 UI 的标签字号普遍是 11px；Claude Code 的主体字号全部跟随 `--vscode-chat-font-size`（即用户的 `chat.editor.fontSize`）。

实测点击目标（WCAG 2.2 AA 建议 ≥ 24px，VS Code 控件最小 22px）：
- 队列项 编辑/删除 **18×18**
- 消息悬停 再生成 **28×20**（且 `opacity: 0` 到悬停才出现）
- 检查点步进 ◀ ▶ **38×21**

**改法**：`--fs-micro` 下限 11px（或 `max(11px, calc(var(--fs-base) - 2px))`）；图标按钮统一 `min-width/min-height: 24px`（视觉图标可以仍是 16px，用 padding 撑开）。

#### P1-6 窄宽度下关键信息被截断

实测 287px（副侧栏常见宽度）：

| 元素 | 被截掉 | 说明 |
|---|---|---|
| 标签名（2 个标签） | 95px / 94px | 每个标签只剩约 100px 可读 |
| 上下文 `18.9k / 200.0k · 9%` | 48px | 剩 `18.9k / 2…` |
| 模型名 `Claude Sonnet 4.5` | 33px | 剩 `Claude S…`（360px 下仍截 4px） |
| 斜杠菜单项描述 | 81px | 描述几乎不可见 |
| 审批卡标题里的命令 | 76px | 参数区有全文（`pre-wrap`，最高 120px），但标题先被截 |

**改法**：
- 标签：≤320px 时只显示序号/头像 + 活动点，名字放 `title`；或标签最小宽度 72px + 横向滚动。
- 模型名：显示短名（去掉厂商前缀），窄宽只显示模型族。
- 上下文：窄宽只显示 `9%`，完整数字放 tooltip。
- 斜杠菜单：窄宽隐藏描述，只留命令名。
- 审批卡：标题行允许换行；命令全文放在参数区顶部（等宽、`white-space: pre-wrap`）。

#### P1-7 对比度

`Review` 按钮（`changed-files-review-btn`，12px，强调色文字 + 10% 底色）：暗色 **3.07:1**，亮色 3.59:1，均低于 WCAG AA 正文 4.5:1。
对标：VS Code 自己的文字按钮用 `--vscode-button-foreground` / `textLink-foreground`，且 ≥ 11px。

**改法**：文字按钮用 `--vscode-textLink-foreground` 或 `color-mix(in srgb, var(--accent) 85%, white)` 提亮；或改成 secondary button（`button.secondaryBackground`）。

---

### P2 — 增强（对标里最值得抄的功能）

#### P2-1 弹出为编辑器 Tab / 新窗口
Cline 系（Roo / Kilo / Blackbox）、Continue、Claude Code、Codex、Copilot 都支持把面板拖到编辑器区或独立窗口。审阅长任务、看大 diff 时副侧栏太窄。
**改法**：同一个 webview bundle + 同一套 `ClientMessage/ServerMessage` 协议再挂一个 `WebviewPanel`（`pi-agent.openInTab`）；`TabManager` 已经是按 tab 隔离的，只需把 `stateSync` 广播给所有 webview，并让消息带 `tabId`。`editor/title` 加 `$(link-external)` / `openInTab`。

#### P2-2 设置项：把「习惯」交给用户
对标里高频、本项目没有的：

| 设置 | 来源 | 作用 |
|---|---|---|
| `composerEnterBehavior`: `enter` / `cmdIfMultiline` / `cmdAlways` | Codex；Claude Code `useCtrlEnterToSend` | Enter 换行还是发送 |
| `followUpQueueMode`: `queue` / `steer` / `interrupt`（修饰键临时反转） | Codex | 流式时默认 steer 还是排队（现在固定 steer，Ctrl+Enter 排队） |
| `scrollToBottomOnSend` | Claude Code | 发送后是否滚到底 |
| `pinPrompt` | Claude Code | 滚动长回复时把用户提问吸顶 |
| `showMessageTimestamps`（跨天加日期分隔线） | Claude Code | 现在每条消息都有时间戳 footer（10px），可改为按需 |
| `contextUsageThreshold` | Claude Code | 低于阈值不显示上下文指示器 |
| `attention.notifications / sound / OSNotifications` | Kilo `attention.*` | 后台完成时提示音 / 系统通知 |
| `showTokenThroughput`、`showTaskTimeline`、`showShortcutHints` | Kilo | 信息密度自选 |
| `fontSize` 跟随 `workbench.chat.editor.fontSize` | Claude Code（`--vscode-chat-font-size`） | 与 Copilot 面板视觉一致 |
| `keybindingScheme` | Antigravity | 让用户在「无冲突键位」和「Claude Code 同款键位」间切换 |

#### P2-3 审批卡
现状：Approve / Remember ▾（This session / All tabs）/ Reject，参数 `pre-wrap` 120px。基础很好。可抄：
- **Codex**：`Allow once`（主按钮）/ `Always allow` + **作用域下拉**（`Allow this conversation` / `Allow for this repository` / `Allow for this site`）+ `Deny`；卡片上有 **Reason** 区（Agent 为什么需要这次调用）。
- **Claude Code**：`Yes, allow` / `Yes, allow access to …`（动词里写清对象）；「Details of the request」「Why Claude Code asks」两个折叠区；规则保存范围写成 `this project (just you)` / `all projects` / `this project (shared)`。
- **Chat for Claude Code**：权限对话框带命令预览，按常用工具（`npm`、`git`、`docker`）做命令模式匹配的 Always Allow。

**改法**：
1. 按钮文案带对象：`Allow · bash`；记忆菜单改「本次会话 / 永远（所有标签页）」并把当前已记住的状态显示在卡片上（现在有 `memory-badge`，但按钮文案是「Remember ▾」不直观）。
2. `bash` 卡片：命令全文等宽显示 + 工作目录一行 + 危险词高亮（`rm -rf`、`sudo`、`>` 重定向、`curl | sh`）。
3. 参数区默认展开全部参数的「键: 值」树（长参数折叠）。

#### P2-4 编辑器集成点（对标都有、本项目没有的菜单）
| 位置 | 命令 | 来源 |
|---|---|---|
| `terminal/context` | 把终端**选区 / 输出**加入对话 | Antigravity `insertTerminalSnippet` / `insertTerminalOutput`；Continue `terminal/context` |
| `scm/resourceState/context` | 把这个文件的改动加入对话 | Claude Code `addToChat` |
| `scm/inputBox` / `scm/title` | 生成 commit message（已有）| Kilo `scm/input` |
| `testing/message/context` | 「用 Pi 修复这个失败的测试」 | Claude Code `fixTestFailure` |
| `editor/title` | 打开面板 | Copilot / Claude / Codex |
| `notebook/cell/title` | 把 cell 加入对话 | Claude Code |
| CodeLens | TODO 注释上方「Implement with Pi」 | Codex `commentCodeLensEnabled` |
| `webview/context` | 面板内右键：复制 / 引用 / 重开关闭的标签 | Claude Code |
| `comments/*` | 让 Agent 在代码行上留评论（审查意见） | Claude Code、Antigravity |

#### P2-5 工作区信任与虚拟工作区声明
现在没有 `capabilities`。Claude Code 的写法值得直接抄（把「为什么」告诉用户）：
```json
"capabilities": {
  "untrustedWorkspaces": { "supported": false, "description": "Pi can run commands and use settings from this folder, so it stays off until you trust the folder." },
  "virtualWorkspaces": { "supported": false, "description": "Pi needs the local file system and a terminal." }
}
```
（Amp 还用 `restrictedConfigurations` 在受限模式下只禁 `mcpServers` 等敏感设置。）

#### P2-6 完成提醒
现状：面板在后台且回合 ≥5 秒时发通知。可加 Kilo 式的 `attention.sound`（提示音）与「等待输入」时的持续标记（现在标签页有 amber 点，但没有窗口级/任务栏级提示——可考虑 `window.setStatusBarMessage` 闪烁或 `vscode.window.showErrorMessage` 级别的 attention）。

---

### P3 — 细节打磨

- **`forced-colors`**：0 处。Windows 高对比模式下强调色/边框会丢。
- **动效**：已有 `prefers-reduced-motion` 2 处，OK；Claude Code 3 处 + `forced-colors` 5 处。
- **图标**：15 个命令里 14 个没有 `icon`，`view/title` 需要图标才能显示。
- ~~**`enableFindWidget`**：webview 没开~~ → **更正**：VS Code 1.49 起查找挂件对 webview 默认开启，面板里 `Ctrl+F` 本来就可用；初稿这条是错的。
- **`retainContextWhenHidden`**：没开（设置页开了）。副侧栏被隐藏时 webview 销毁，回来要重新 `getState`；有 `composerText` 恢复草稿，但滚动位置/展开状态会丢。
- **术语一致性**：UI 里同时出现「Agent」（New Agent）、「Tab」（close tab）、「Session」（Sessions 面板）三个词指同一个东西；对标多用「会话 / thread / chat」。建议对外统一叫「会话」，Tab 只用于界面标签。
- **Welcome 文案 i18n**：`buildWelcome` 里 `Just` / `do it.` 没走 i18n（中文界面也是英文口号）。

---

## 3. 各家最值得学的 3 件事

**Claude Code（官方，3,120 万）**
1. *多个落点*：同一面板可在 副侧栏 / 编辑器 Tab / 主编辑器 / 新窗口 / 终端 打开，并记住用户偏好（`preferredLocation` 自动更新）。
2. *减少噪音的开关*：`focusView`、`contextUsageThreshold=50`、`promptSuggestions`、`spinnerVerbs`（用户自定义「思考中」动词）。
3. *主题一致性*：字号跟随 `chat.editor.fontSize`；116 个 `--app-*` 语义 token 全部映射到 VS Code 主题变量；`forced-colors`、`prefers-reduced-motion`、`max-width: 249/259px` 窄屏断点。

**Codex（1,720 万）**
1. *极简*：只有 8 个设置、9 个命令，其余都在应用内 Command Menu；配置不散落在 VS Code 设置里。
2. *队列的完整交互*：每条可编辑 / 删除（可撤销）/ 转 side chat；中断后显示「Queue paused because you interrupted」+ Clear queue。
3. *审批的作用域*：Allow once / Always allow + 作用域下拉 / Deny + Reason 区。

**Cline（606 万）**
1. *walkthrough 文案*：先讲「目标而非提示」「你始终在控制」，建立信任。
2. `view/title` 原生动作 + `Ctrl+'` 加入对话。
3. 代码块、diff、终端输出都在卡片内可读（本项目的 diff 卡 + hunk 级 Apply 已经更好）。

**Kilo / Roo（177 万 / 212 万）**
1. 41 个带 `when` 的快捷键 + `showShortcutHints`。
2. `attention.*`（通知 / 声音 / 系统通知）、`showTokenThroughput`、`showTaskTimeline`。
3. `chat.shiftTabCyclesVariant`：`Shift+Tab` 循环切换（Cursor 用户习惯）。

**Antigravity（110 万）**
1. 终端 → 对话：`Ctrl+L` 在终端里把选区/输出送进面板。
2. `keybindingScheme`：提供两套键位方案避免冲突。
3. 行内 diff 的 `Alt+Enter` / `Alt+Shift+Enter` 逐 hunk 接受 / 拒绝 + `Ctrl+Z/Y`。

**Augment（79 万）/ Amp（11 万）**
- Augment：`Ctrl+/` enhance prompt、`Ctrl+Shift+Enter` allow tool、`Ctrl+]` 切会话、view title 菜单入口。
- Amp：`ctrl+;` 打开审查面板、`ctrl+k` 线程切换器、`showCosts`、`submitOnEnter`、`ui.zoomLevel`；信任声明里用 `restrictedConfigurations` 精确限制。

**Chat for Claude Code（60 万，和本项目同类：CLI Agent + 自研 vanilla DOM 面板）**
- 卖点写得很直白：Restore Checkpoints / MCP、Skills、Plugins 市场 / 行内 diff + 一键打开 VS Code Diff / 权限对话框带命令预览与模式匹配。
- 它的面板也在活动栏、`view/title` + `editor/title` 都有、支持弹出（60 万安装量说明这类「CLI Agent + 自研面板」有真实需求）。

**技术栈**：Claude Code 用 Preact + Radix + codicon（65 个主题 token）；Cline / Roo / Kilo / Continue / Codex / Kimi / Qoder 全是 React + Tailwind；Codex / Qoder / Kimi **完全不读 VS Code 主题变量**，自带设计体系。本项目的 vanilla DOM + 语义 token 层（55 个自有变量 → 43 个 VS Code 变量）与 Claude Code 思路一致，**不需要换框架**。

---

## 4. 建议的实施顺序

| 批次 | 内容 | 规模 | 验证 |
|---|---|---|---|
| **① P0** | 快捷键加 `when` + 新增 `pi-agent.chatFocused`；`summary` 焦点环 | ~40 行 | 现有单测 + F5：编辑器里按 `Ctrl+Shift+L` 应仍是多光标 |
| **② P1-5/6/7 + P0 细节** | 字号下限 11px、目标 ≥24px、窄宽截断策略、Review 对比度、`forced-colors` | 纯 CSS ~120 行 | 跑 `.cache/ui-audit/audit.cjs`：smallText / targets / clipped / contrastFail 归零 |
| **③ P1-1** | 活动栏容器 + `editor/title` 图标 + `view/title` 动作 + walkthrough | package.json + 2 个命令 | F5 + `npm run typecheck` |
| **④ P1-4** | 空状态重做（定位 + 配置状态 + 4 个可点示例） | ~150 行 | 审计 `welcome` 场景 + 单测 |
| **⑤ P1-3** | 队列折叠、改动条压扁、头部合一、输入框 2 行、窄宽底栏单行 | CSS + 少量 TS | 审计 `streaming` 场景 chrome 占比 < 30% |
| **⑥ P1-2** | 面板内 8 个快捷键 + `enableFindWidget` + 快捷键提示 | ~120 行 | F5 |
| **⑦ P2** | 弹出为编辑器 Tab → 审批卡增强 → 终端/SCM/测试右键菜单 → 设置项 → trust 声明 | 分 PR | 集成测试 |

`.cache/ui-audit/audit.cjs` 可以直接改成 Playwright 回归（AGENTS.md 也建议这么做）：把 smallText / targets / clipped / contrastFail / noFocusRing 的阈值断言化，改 CSS 后一条命令看回归。

---

## 5. 落地记录（2026-11-28，批次 ①–⑦ 全部完成）

每批都跑了 `npm run typecheck` + 相关单测，并重新用 `.cache/ui-audit/audit.cjs` 在真实 Chromium 里度量。没有执行任何 git 提交。

| 批次 | 做了什么 | 主要文件 |
|---|---|---|
| ① P0 | 三个快捷键全部加 `when`；新增 `pi-agent.chatFocused` 上下文键（只跟随 webview 的真实 focus/blur，隐藏/销毁时清零）；`Ctrl+Shift+L` 在编辑器 ⇄ 面板之间双向切换；Focus Chat 把光标放进输入框；`<summary>`/按钮补 `:focus-visible` 主题焦点环 + `forced-colors` | `package.json`、`protocol.ts`、`sidebar.ts`、`extension.ts`、`main.ts`、`main.css` |
| ② CSS 打磨 | 字阶下限 11px；点击目标 ≥24px（小图标按钮用 `::after` 扩大热区）；`Review` 等强调色按钮按主题分别向背景/前景混色；`--faint`/`--muted`/状态色/亮色语法色按明暗主题分别调到 WCAG AA；新增 `data-vscode-theme-kind`（主题切换实时推送）；窄宽下上下文只留百分比、模型名放不下时去掉厂商前缀；斜杠描述两行截断；审批卡标题换行 | `main.css`、`model-filter.ts`、`sidebar.ts`、`main.ts` |
| ③ 入口 | 活动栏 + 副侧栏两个容器，`pi-agent.panelLocation` 二选一即时切换；`editor/title` 常驻 π 图标；`view/title` 四个原生动作（新会话/会话列表/精简视图/设置）；4 步 walkthrough（中英文 `package.nls*.json`，4 张线性风格 SVG 插图） | `package.json`、`package.nls*.json`、`media/walkthrough/`、`extension.ts`、`sidebar.ts` |
| ④ 空状态 | 标语改为「What are we / building?」（中文：今天想 / 做点什么？）；由当前状态生成的一键起点：解读当前文件、处理选中代码、找出 TODO、概览仓库（点击即发送；编辑器状态变化时原地刷新） | `render/messages.ts`、`main.ts`、`i18n.ts`、`main.css` |
| ⑤ 纵向空间 | 侧栏视图里头部合并为一行（品牌名与四个按钮交给 VS Code 标题栏）；队列默认折叠成一行并预览下一条，入队闪烁一次，用户展开的选择在本次队列内保留；改动文件条单行 40px（窄宽变图标按钮）；标签放不下时折到「+N」菜单；输入框默认两行；≤340px 流式底栏单行 | `main.ts`、`render/messages.ts`、`main.css` |
| ⑥ 键盘 | 面板内：`Ctrl/Cmd+1..9`、`Ctrl/Cmd+Alt+←→` 切标签，`Ctrl/Cmd+K` 命令菜单，`Ctrl/Cmd+.` / `+Shift+.` 切思考级别（带提示）；空状态提示里写出 `Ctrl K` | `package.json`、`protocol.ts`、`sidebar.ts`、`extension.ts`、`main.ts` |
| ⑦ 增强 | **弹出为编辑器 Tab**（同一 Provider 的第二个 surface，880px 居中可读列，与侧栏同步）；**「加入对话」**：当前文件、终端选区/上一条输出、SCM 文件 diff、问题面板「Fix with Pi」；编辑器右键收进 **Pi** 子菜单；**审批卡**：Shell 命令完整展示并高亮破坏性片段（`rm -rf`、`sudo`、`curl | sh`、强推…），「Remember」改为「Always allow ▾ …for this session / …for all tabs」；设置 **Send With**（enter / modEnter / smart）与 **Enter While Pi Is Working**（steer / queue），进了设置页；`pi-agent.fontSize` 未显式设置时跟随 VS Code 字号；`capabilities`（受限模式/虚拟工作区声明）；README 中英更新 | `sidebar.ts`、`extension.ts`、`send-to-pi.ts`、`tool-safety.ts`、`settings.ts`、`settings-panel.ts`、`package.json`、`README*.md` |

### 度量：之前 → 之后（同一套审计，暗色 760px 高）

| 指标 | 之前 | 之后 |
|---|---|---|
| 头部高度 | 64.6px | **30.6px** |
| 固定 UI 占高（空闲 / 有改动 / 流式+队列） | 20% / 26–28% / **39–45%** | 18% / 24% / **29–34%** |
| 流式时输入区高度（287 / 360 / 600px 宽） | 277 / 277 / 233px | **219 / 188 / 188px** |
| 字号 < 11px 的元素类 | 7 类（都是 10px） | **0** |
| 点击目标 < 22px | 18×18、28×20、38×21 | **0**（正文内联链接除外） |
| 对比度不达标（暗 / 亮） | 1 / 多处（faint 文字 2.25、状态色 ~3.1–3.4、语法色 2.9–3.4） | **0 / 0** |
| 无焦点环的可聚焦元素 | 3 个 `<summary>` | **0** |
| 287px 下的截断 | 模型名 33px、上下文 48px、标签名 95px、改动条 58px、斜杠描述 81px、审批标题 76px | 仅标签名（有 tooltip，其余折进「+N」） |
| JS 运行错误（48 次渲染） | 0 | 0 |

测试：单测 846 → **883**（+37），集成测试 2 → **4**，`vsce package` 通过。

### 还需要你在 VS Code 里（F5）亲眼确认的

这些是 DOM 度量和单测覆盖不到的：

1. 编辑器里按 `Ctrl+Shift+L` 应仍是「选中所有匹配项」，`Ctrl+Shift+N` 仍是「新建窗口」；面板内按才生效。
2. **Pi: Panel Location** 切到 `primary`：Pi 图标出现在活动栏，视图跟着过去；切回 `secondary` 同理。
3. 编辑器右上角的 π 图标、视图标题栏的四个图标、Help → Welcome 里的 **Pi Agent** 演练（含中英文）。
4. 终端 / 源代码管理 / 问题面板右键里的 Pi 菜单项；终端选区依赖 VS Code 的「复制选区」命令，输出依赖 Shell 集成。
5. **Pi: Open in Editor Tab**：同一场对话出现在编辑器标签页里，且和侧栏保持同步；`Ctrl/Cmd+1..9`、`Ctrl/Cmd+K`、`Ctrl/Cmd+.` 在面板内生效。
6. 切换亮/暗主题时面板即时跟随（`data-vscode-theme-kind`）。
### 评审修复（2026-11-29，针对「评审 pi-vscode 最近完成的开发」的 4 项 P1 + 3 项 P2）

| 发现 | 根因（已核实） | 修法 | 验证 |
|---|---|---|---|
| P1 终端入口可能把旧剪贴板内容插入对话 | VS Code 的复制命令在没有选区/输出时**正常返回且不写剪贴板**，我的实现只比较了前后值就把旧内容当成输出 | 先往剪贴板写一个随机标记再执行复制：读回仍是标记 = 什么都没复制；用户剪贴板始终还原；无法写标记时只接受可验证的变化（`add-to-chat.ts` 的 `copyCommandText`） | `add-to-chat.test.ts`：旧剪贴板（含"password"）绝不返回；正常复制返回并还原 |
| P1 SCM「加入对话」取不到补丁 | SCM 右键传的是 `{ resourceUri }`（我只读了 `resource`/`uri`）；且 Git API 的 `diffWithHEAD` 内部对参数调用 `path.isAbsolute()`，传 `Uri` 必抛错，又被我 `.catch(() => '')` 吞掉显示成「没有改动」 | 识别 `resourceUri` 与多选参数；传**仓库相对 posix 路径**；不再吞错；多文件合并 | `uriCandidates` / `relativePathInRepo` 单测；`buildScmChangePrompt` 多文件 |
| P1 1.100 的 Problems 右键没有「Fix with Pi」 | `problems/context` 在 1.100 **和 1.148** 的工作台代码里都不存在——这条菜单贡献本来就是无效的 | 删掉该菜单；改为 **编辑器灯泡**（`CodeActionProvider`，每条问题一个 + 全部修复）、编辑器右键 **Pi** 子菜单与命令面板（按光标行定位，多个问题时 QuickPick） | `resolveProblems` 单测；集成测试命令注册 |
| P1 欢迎页快捷动作覆盖已有草稿 | `runStarter` 直接 `input.value = prompt` 并 `sendMessage()`，连带待发附件一起发 | 输入框有草稿或待发附件时改为**插入**到草稿，不发送 | `main-ui-command.test.ts`：先写草稿再点起点 → 0 条 prompt，草稿保留且追加 |
| P2 侧栏与编辑器 Tab 同时打开时动作投递给两边 | `post()` 对 `uiCommand` 广播 | 动作一律投递到**单个界面**：有焦点的 → 上次使用的 → 仍打开的；`reveal()` 返回它揭示的界面，`Add to chat` / Focus Chat 定向投递；键位快捷键作用于有焦点的界面 | `sidebar.test.ts`「addresses one surface」：面板聚焦时侧栏 0 条 uiCommand |
| P2 冷启动后思考级别快捷键无效 | 可用级别只在模型选择器请求 `getModels` 时才有 | 启动握手时一并请求 `getModels` | `main-ui-command.test.ts`：启动即发出 `getModels` |
| P2 默认副侧栏位置在 1.100 回退到资源管理器 | **1.100 的工作台只认 `activitybar`/`panel` 两个容器贡献位置**，`secondarySidebar` 贡献是后来的版本才支持；宿主日志：`View container 'pi-agent' does not exist and all views registered to it will be added to 'Explorer'` | 两个视图的 `when` 加上扩展在激活时设置的 `pi-agent.secondarySidebarUnsupported`（按版本 ≥ 1.101 判定）；`reveal()` 同步选择；设置描述说明旧版自动改用活动栏 | 真实 1.100 宿主 + CDP 读 DOM：活动栏有「Pi Agent」、侧栏标题「Pi Agent」带 5 个原生按钮、焦点在输入框、编辑器标题栏有 π 入口（`.cache/ui-audit/e2e-cdp.cjs`，6/6） |

附带修掉：首次打开面板时 `Focus Chat` 的聚焦消息可能在 webview 就绪前丢失 → 改在该界面的 `getState` 握手上补发，且**只**补发被明确请求的那一次（面板重建不会自己抢焦点）。

结果：类型检查 ✔；单测 883 → **896**；集成测试 4（+ 探针）✔；`vsce package` ✔；48 次渲染审计 0 JS 错误 / 0 对比度 / 0 焦点环缺口；1.100 端到端 6/6。

说明：在 1.100 上宿主仍会打印一行 `View container 'pi-agent' does not exist…`——那是 VS Code 在注册副侧栏视图时的固定提示，激活后该视图被 `when` 隐藏，用户看到的是活动栏里的 Pi（已由 CDP 验证）。宿主日志里的 `dispatch failed: TypeError … reading 'bind'` 来自会话初始化路径（`src/pi/session.ts`，属 SDK 1.7 适配 WIP，且仅在无可用模型的隔离配置下出现），本次未改动。


### 后续调整（2026-11-29）

- **移除代码块的「Apply」**：它的实际行为是「按代码块语言在工作区找同后缀文件 → 选择 → 用代码块**整个替换**该文件」，
  在一个自己会改文件（带原生 diff、逐文件撤销、检查点）的 Agent 面板里既多余又易误操作。代码块只保留 Copy；
  diff 卡上对 Agent 改动按块应用的「应用所选」是另一回事，保留。随之删除 ApplyManager、预览卡片、相关协议消息与文案。
- **清理**：删除竞品 vsix 与解包产物（4.4 GB）、`.upstream/` 上游快照（可按 RESEARCH.md 的提交号重新拉取）、
  旧的 `.design-qa/` 与 `design-qa.md`、过时的 `.vscode-test-local/` 测试配置；`.vscodeignore` 去掉失效条目，
  并把一直被误打进 VSIX 的 `RESEARCH.md`、`skills-lock.json` 排除。

### 有意没做的

- TODO 注释上方的 CodeLens、让 Agent 在代码行上留评论、notebook cell 入口、完成提示音（需要音频素材）：价值/风险比不如上面这些，留给下一轮。
- 标签关闭按钮改为悬停显示、压缩提示横幅再压扁：收益小。
- `main-copy-defense.test.ts` 在全量并行跑时偶发失败（固定 `pause()` 时序），改动前后都如此，单跑稳定通过。

---

## 本地资料（`.cache/`，已 gitignore）

- `.cache/market-research/`（16 个 vsix 与解包产物，共 4.4 GB）：**已于 2026-11-29 删除**，结论都在本文里；需要复现可按第 1 节的榜单重新下载。
- `.cache/ui-audit/audit.cjs`：渲染 + 度量脚本（`NODE_PATH="$(npm root -g)" node .cache/ui-audit/audit.cjs --shots`）
- `.cache/ui-audit/report.json`：全部度量数据
- `.cache/ui-audit/shots/*.png`：截图（8 状态 × 3 宽度 × 明暗主题，以及 walkthrough 插图预览）
- `.cache/ui-audit/e2e-cdp.cjs`：在真实 VS Code（1.100 或 `PI_E2E_VSCODE=<Code.exe>`）里跑端到端探针并用 CDP 读工作台 DOM（视图位置、标题栏按钮、输入框焦点）
