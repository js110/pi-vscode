# pi-vscode 优化机会：pi SDK 1.5 → 1.6 与同类插件动向

- 研究日期：2026-11-24
- 范围：`@earendil-works/pi-coding-agent` **1.5.0 → 1.6.0**（本仓库依赖仍为 `^1.4.0`），以及 VS Code 原生 agent、Claude Code / Codex / Cline / Roo / Kilo 的 IDE 侧近期更新、pi 社区的 VS Code 实现
- 性质：research-only，未修改任何源码；本文是 `pi-post-1.0-features.md`（1.0 → 1.4 差距分析）的续篇
- 上一份分析中 §4.1–4.5（codemode 入口、excludeTools、程序状态、API 审计）均已实现，本文不再重复

---

## 0. 结论速览（按优先级）

| # | 建议 | 依据 | 工作量 |
|---|---|---|---|
| 1 | 依赖升到 `^1.6.0`，修复 canary 分支滞后 | `check-pi-api.mjs` 对 **1.6.0 实测全部通过**；undici 8.12.4 含 6 个安全公告修复 | S |
| 2 | 接入 `AgentSessionRuntime.takeUnreportedDiagnostics()`，在侧栏显示可关闭的诊断横幅 | 1.6.0 新 API，专供 SDK 宿主；目前 `new/resume/fork/import` 后的加载失败、模型回退、`enabledModels` 警告在侧栏**全部静默** | S |
| 3 | 新增 **Network 设置组**：`httpProxy` / `httpIdleTimeoutMs` / `websocketConnectTimeoutMs` / `transport` | pi 1.5+ 设置表的整组新设置，扩展一个都没暴露；与今天 Orca 终端里 `ECONNREFUSED 127.0.0.1:57599` 的事故直接相关（见 §2.3） | S–M |
| 4 | 费用显示区分**计费值 vs 估算值**，消息显示 `responseModel` | 1.5.0 新增 `Usage.cost.totalFromProvider` 与 `AssistantMessage.responseModel`；状态栏目前只显示 `stats.cost` | S |
| 5 | `/resume` 到已不存在目录的会话：捕获 `MissingSessionCwdError`，给出 Continue / Fork / Cancel | 1.5.2 新行为；`loadSession()` 目前只有笼统错误处理 | S |
| 6 | 设置项 `pi-agent.thinkingLevel` 枚举补 `xhigh` / `max` | pi 设置表已有 7 档；`package.json` 枚举只有 5 档（选择器本身已通过 SDK 动态取档，不受影响） | S |
| 7 | 对齐 pi 的 `steeringMode` / `followUpMode`、`compaction.*`、`retry.*`、`showCacheMissNotices` | 扩展已支持 steer/follow-up 队列与上下文表，但投递策略、压缩阈值、重试策略不可配 | M |
| 8 | 会话列表：自动命名 / 分组 / 未读 / 书签；多草稿（Drafts） | Claude Code [VSCode] 2.1.331、VS Code 1.147、pi 社区 `pi-rename` | M |
| 9 | 模型对比（同一 prompt 扇出到 N 个 tab）与模型路由（兼容 `~/.agents/model-routers/*.yaml`） | VS Code 1.147 的 Model comparison / Decision model routers；pi 1.5.1 的 `models.classify()` 可做决策模型 | M |
| 10 | 战略：**分离式会话宿主**（agent 进程不随窗口关闭 / Remote-SSH 断开而终止），进而支持 Send Later 定时发送 | `pi-mux-for-vscode`（RPC 模式）已验证可行；VS Code 1.147 "Keep chat sessions across Dev Container rebuilds"；本仓库 `legacy-rpc-prototype/` 即早期 RPC 原型 | L |

---

## 1. 现状快照

| 项目 | 值 | 来源 |
|---|---|---|
| 扩展版本 | 1.1.1（`837806e fix: 全量评审修复 + 打包运行时资产`） | `package.json`，`git log` |
| 捆绑 SDK | `^1.4.0`（`node_modules` 实装 1.4.0） | `package.json` / `package-lock.json` |
| 全局 pi（运行时优先加载） | **1.6.0**（2026-11-20 发布） | `npm root -g` 下 `package.json` |
| 1.6.0 API 面审计 | **全部通过**（`Pi SDK API audit (installed version 1.6.0): all required APIs present.`） | 在 `%TEMP%\pi16-check` 临时安装 1.6.0 后运行 `scripts/check-pi-api.mjs` |
| canary | 工作流每周一/四 03:00 UTC；远端 `deps/pi-sdk-canary-upgrade` 分支停在 `^1.5.2`（11-20 的 1.6.0 尚未进入） | `.github/workflows/pi-canary.yml`，`git fetch` |
| 上游 Zetaphor/pi-vscode-extension | 钉住 `526df5e`（2026-05-08），**此后 0 次提交** | GitHub API `commits?since=` |
| 上游 pithings/pi-vscode | 钉住 `8761b3c` v0.0.9（2026-04-24），**此后 0 次提交** | 同上 |
| earendil-works 官方 | **没有** VS Code 扩展仓库；相关官方扩展有 `pi-review`（593★）、`pi-voice`（330★，11-11 更新）、`gondolin`（沙箱，2471★） | GitHub API `orgs/earendil-works/repos` |

结论：两个上游已停更半年，本仓库是这条血脉上唯一活跃的实现；1.5 → 1.6 的全部变化对扩展都是"新东西"。

---

## 2. pi 1.5.0 → 1.6.0：与本扩展的差距

来源：全局安装包 `CHANGELOG.md`（1.5.0 @ L216，1.5.1 @ L100，1.5.2 @ L85，1.6.0 @ L3）、`docs/settings.md`、`dist/core/*.d.ts`；扩展侧用 `src/` 全量 grep 核对。

### 2.1 可直接接入的 SDK 新能力

| 能力 | pi 侧事实 | 本扩展现状 | 建议 |
|---|---|---|---|
| `AgentSessionRuntime.takeUnreportedDiagnostics()` | 1.6.0 新增：返回尚未上报的 `{type: info\|warning\|error, message}` 诊断，每条只返回一次。changelog 明说 "SDK hosts can call … at startup and after each replacement"。覆盖：项目扩展加载失败、`enabledModels` 无匹配、`Could not restore model <p/m>. Using <fallback>`（1.6.0 起在**所有模式**都上报） | 全仓无引用；`loadSession()` 等只做笼统 catch | 在 `PiSessionManager` 的 `initialize / newSession / loadSession / fork / import` 之后调用，推成 `ServerMessage`，webview 用现有 config-banner 样式渲染可关闭横幅；`scripts/check-pi-api.mjs` 加 `checkProto('AgentSessionRuntime','takeUnreportedDiagnostics')` 并放进 ≥1.6.0 版本门 |
| `MissingSessionCwdError` + `getMissingSessionCwdOptions()` | 1.5.2：会话原目录已移动/删除时，TUI 提供 Continue（在当前目录继续）/ Fork / Cancel；`dist/core/session-cwd.d.ts` 导出 `SessionCwdIssue { sessionCwd, fallbackCwd }`、`MissingSessionCwdChoice = "continue" \| "fork"`；`importFromJsonl(path, cwdOverride?)` 文档注明会抛此错 | `src/pi/session.ts:331` `loadSession()` 直接 `runtime.switchSession()`，无针对处理 | 捕获后用扩展 UI 桥的 selector 让用户三选一；`continue` → 以当前 cwd 打开，`fork` → 走现有 fork 流程；补单测 |
| `Usage.cost.totalFromProvider` | 1.5.0：区分 provider 实际计费与目录估算，只有全部组成部分都是 provider 上报时才标记 | `status-bar.ts:77` 只显示 `stats.cost` | 状态栏/`/session` 显示 `$x (billed)` / `$x (est.)`，两者都有时并列 |
| `AssistantMessage.responseModel` | 1.5.0：provider 实际响应的模型名（含虚拟模型、`~anthropic/claude-*-latest` 别名、Radius 等 pi-messages provider） | 无引用 | 消息元数据在请求模型 ≠ 响应模型时显示 "served by …"；模型对比功能（§4）也依赖它 |
| `cache_warming_decision` 事件 / idle 预热 | 1.5.1：`cacheWarming` 默认改为 `"idle"`，缓存最多保温 30 分钟；扩展事件 `cache_warming_decision` | `session.ts:127` 用 `inspect()` 仅在用户显式设置时应用——**不会覆盖新默认值，正确** | 可选：监听事件在上下文表旁显示 "cache warm" 小点；`showCacheMissNotices` 的等价通知（缓存未命中、压缩用量、provider 恢复）可在侧栏以 toast 呈现 |
| `ctx.ui.custom()` 的 `blocked` 选项 | 1.5.0：内联组件可声明"等待用户输入" | `extension-ui.ts` 已把扩展 UI 桥接到 webview，程序状态五态已实现 | 核对 `blocked` 组件是否映射到 `blocked` 状态（`program-status.ts`），避免状态栏误显示 working |
| `pi.registerMarkdownTransformer({ messageTypes })` | 1.5.1：可作用于 custom / summary 等 Markdown 面 | 侧栏自带 markdown 渲染（marked + highlight.js + katex），不走 TUI 渲染 | 低优先级；但注意扩展作者的 transformer 在侧栏不生效，可在文档说明 |
| `pi.exec()` 的 `maxBuffer` / `truncated` | 1.5.0 | 扩展的 IDE 桥工具不走 `pi.exec` | 无需处理 |

### 2.2 设置面对齐：pi `settings.md` vs 扩展 `contributes.configuration`

扩展目前暴露：`apiProvider`、`defaultModel`、`thinkingLevel`、`autoApproveTools`、`allowedTools`、`excludeTools`、`enableCodemode`、`enableToolSearch`、`autoSaveSessions`、`sessionStoragePath`、`contextUsageWarningThreshold`、`cacheWarming`、`sessionShareDestination` 以及 UI 偏好。pi 侧以下设置**对侧栏场景有意义但未暴露**：

| pi 设置 | 默认 | 为何对侧栏有意义 |
|---|---|---|
| **Network**：`httpProxy`（只能写在 agent 目录设置）、`httpIdleTimeoutMs`（300000）、`websocketConnectTimeoutMs`（15000）、`transport`（auto / sse / websocket / websocket-cached） | — | 1.5+ 的 `dist/core/http-dispatcher.js` 统一管理出站 HTTP：`applyHttpProxySettings()` 把 `httpProxy` 写入 `HTTP_PROXY/HTTPS_PROXY`，并**读取环境变量里的 `HTTP_PROXY/HTTPS_PROXY`**。企业代理、Clash 等场景下，侧栏没有入口就只能去改 `~/.pi/agent/settings.json` |
| `steeringMode` / `followUpMode`（all / one-at-a-time，默认 one-at-a-time） | one-at-a-time | 扩展主打"和忙碌中的 agent 对话"，但一次放行全部还是逐条投递不可选 |
| `compaction.enabled / reserveTokens / keepRecentTokens / modelOverrides` | true / 16384 / 20000 | 扩展有上下文表与 `/compact`，但自动压缩阈值不可调 |
| `retry.enabled / maxRetries / baseDelayMs / maxAgentDelayMs / retry.provider.*` | true / 3 / 2000 / 60000 | webview 已渲染 `auto_retry_start/end`（`main.ts:834-837`），但策略不可配 |
| `showCacheMissNotices` | false | 见 §2.1 |
| `hideThinkingBlock` | false | 侧栏有紧凑视图（眼睛按钮），可打通 |
| `enabledModels` | 全部 | 模型选择器过滤；`SettingsManager.setEnabledModels` 已在审计脚本 ≥1.2.0 门内，SDK 已支持 |
| `images.autoResize / blockImages` | true / false | 1.1.0 刚加了拖拽图片缩略图，正好配套 |
| `defaultThinkingLevel` 含 `xhigh` / `max` | medium | `package.json` 的 `pi-agent.thinkingLevel` 枚举只到 `high`；选择器用 `session.getAvailableThinkingLevels()`（`session.ts:625`）动态取档没问题，但**设置页默认值选不到 `xhigh/max`** |

建议：`cacheWarming` 已采用"仅在显式设置时应用、绝不覆盖 pi 全局设置"的模式（`session.ts:127-129`、`extension.ts:706-719`），新设置沿用同一模式即可，风险低。

### 2.3 行为变化：不改代码也会影响体验

| 变化 | 影响 |
|---|---|
| **pi 1.6 会读取环境变量 `HTTP_PROXY/HTTPS_PROXY`**（`docs/environment-variables.md:101`），1.4.0 不会 | 同一台机器上，扩展加载**全局 1.6.0** 时会走系统/终端注入的代理，回退到**捆绑 1.4.0** 时不会——两边行为不一致。今天 Orca 终端里的 `Connection error.: connect ECONNREFUSED 127.0.0.1:57599`（`durationMs` 3–12ms）就是 1.6 把请求先连到一个已不存在的本地代理端口；chrome-devtools MCP 的 60s 超时是同一根因。侧栏若在 Network 设置组里显式提供 `httpProxy`，可以把这类问题从"环境变量玄学"变成"设置页可见" |
| find 工具路径模式改为相对搜索目录（`src/*.ts` 不再匹配 `pkg/src/*.ts`） | 只影响 agent 的 `find` 调用习惯；`@`-mention 不受影响 |
| Anthropic message threads 对所有 `api.anthropic.com` 的 provider 默认开启 | 自动受益；压缩或工具列表变化时回退全量请求 |
| OpenAI-compatible 在全部工具禁用时省略 `"tools": []` | 修复 vLLM 0.20+ / LiteLLM 的 400 |
| OpenAI 丢弃 reasoning items 的 transcript 通知（1.6.0，`showCacheMissNotices` 开启时） | 侧栏目前没有等价展示；仅 OpenAI 系模型相关，低优先级 |
| 修复：Esc 中止批量工具调用时未开始的调用补 "Operation aborted"；RPC 模式 `session_start` 双触发；`AgentSession.reload()` 在 `bindExtensions({})` 下不发 `session_start`；扩展 `pi.events` handler 抛错改为经 `extension_error` 上报 | 全部随升级自动获得。最后一条说明 1.6 对"扩展出错"有了正式通道，配合 `takeUnreportedDiagnostics` 一起接 |
| 1.6.0 **Breaking**：TUI 扩展组件 `render()` 返回 `readonly string[]` | 对本扩展**无影响**：`extension-ui.ts:10` 定义的是自有 `Component` 接口，`:72` / `:125` 都 `.map(terminalText)` 复制了数组，没有继承 pi 的 `Container` |

---

## 3. 同类插件在更新什么

> 本机 `web-search` 扩展未配置 Google API key，本节全部来自一手来源：GitHub API（commits / releases / contents）、`code.visualstudio.com/updates/v1_147`、Marketplace 页面。Gemini CLI 的 IDE 文档与 Codex 的 IDE 文档（403）**未能获取**，不作评价。

### 3.1 VS Code 1.147（2026-11-18）—— Copilot / Agents window

- **Agent sessions**：Send Later（把请求定时到某个时刻再发）；Drafts（多个未发送请求并排保存，各带工作区/模型配置）；Keep chat sessions across Dev Container rebuilds。
- **Agent experience**：Decision model-based model routers——路由是 `~/.agents/model-routers/*.yaml`，由决策模型 `gpt-6-luna-decisions` 把请求匹配到路由；Model comparison（同一 prompt 跑多个模型并排评审）；HTML previews and native visuals（agent 回复里的可视化）；Detail panel 可绕编辑器排列。
- **Chat / MCP**：图片 capture + 标注；Inline chat attachment pills（附件以 pill 形式留在 prompt 中的位置）；Skills over MCP 默认开启；browser use（Preview）；需要用户输入的会话有更醒目的标记（琥珀色指示、左边缘标记）。

### 3.2 Claude Code 2.1.331（`[VSCode]` 条目）

- 编辑器标题栏与 Source Control 的 Merge Changes 组新增 **Resolve Merge Conflicts**。
- 会话管理：Rename、Mark as Unread、Add to Group、Bookmarks；从历史恢复的 tab 不再误报 "still connecting"。
- **Side question 面板**（不打断主对话的追问）；**语音听写**（tap-mode，15s 无语音/2 分钟自动停止，连接丢失有明确提示）。
- 权限模式按会话记忆（bypass 被设置禁用时回退到 Auto mode）；MCP / Hooks / Memory 对话框；插件图片；Add MCP server 表单。
- 修了一系列**焦点劫持**问题（Escape 误停 Claude、重命名后键盘输入丢失）和**面板卡死**（CSS 代码块、大 diff）。

### 3.3 Cline 4.1.24 → 4.1.27

- **Cloud tasks**：在托管沙箱里对指定 GitHub 仓库 + 分支跑任务，开始/恢复有进度卡片。
- MCP 工具卡显示 **read-only 徽章**（server 声明只读的工具）。
- 保存 API key / base URL 后模型列表立即刷新，刷新失败在**模型选择器里直接报错**。
- 推理档位按模型能力自动收敛（`max` / Extra High 不再被 GPT-5.x / o 系列拒绝）；`read_files` 不再截到 8k；流式中断最多重试 3 次；自动压缩在上下文上限未知时不触发、不会反复触发。
- "Starting a command no longer moves keyboard focus into the terminal"——**启动命令不再抢焦点**。

### 3.4 Roo Code 3.53.0 / Kilo Code 7.8.x / Codex rust-v0.172.0

- Roo：**上一/下一 checkpoint 导航控件**（#12138）；新增 Poe / xAI Responses API 等提供商。
- Kilo：遥测偏好移到 About 页；JetBrains 侧 Cloud workspace diffs。
- Codex：sidebar 文件预览错误更可操作；TUI 内打开 Codex thread 链接；Guardian 审查计数。

### 3.5 pi 生态里的 VS Code 实现（GitHub 搜索 `"pi coding agent" vscode`，39 个仓库）

| 项目 | 要点 | 对本扩展的意义 |
|---|---|---|
| `aureleon/pi-mux-for-vscode`（11-24 更新） | 用 **RPC 模式启动本机 `pi`**，同时支持 ACP 代理（Kiro、Antigravity）；**会话在 VS Code 关闭或 Remote-SSH 断开后继续运行**；⌘F 聊天内查找；context pill 点击即压缩；`!cmd` 直接执行 shell | 证明了"agent 进程与窗口解耦"的可行性与卖点（§4 战略项） |
| `cdervis/Pendant`（226★） | 独立桌面 workbench + VS Code Marketplace + **Open VSX**；Pi 内置；编辑器上下文；编辑实时 diff；通过语言服务器做代码导航；**渲染 Pi 扩展的对话框/组件/自定义视图** | 功能面与本扩展高度重合，但多了桌面端和 Open VSX 分发 |
| `frostime/pi-vscode-ui`（FrostPi，42★） | Marketplace + Open VSX + Windows 桌面版（实验）；强调"用你自己的 Pi" | 分发渠道覆盖 Cursor / VSCodium 用户 |
| `LynPtl/pi-pt-vscode-focus` | 只做一件事：把当前文件、光标行、选区告诉 pi | 本扩展的 selection-context 已覆盖 |
| `ShaneLevs/pi-rename` | 首轮后自动命名会话，`/rename` 从最近 5 条消息取名 | 会话自动命名的参考实现 |
| 官方 `pi-review` / `pi-voice` / `gondolin` | 代码评审扩展 / 语音转写 / Linux microvm 沙箱 | 可直接作为依赖或入口集成的官方扩展 |

---

## 4. 优化建议

工作量：S ≈ 半天内，M ≈ 1–3 天，L ≈ 一周级。

### A. 立即可做（S）

1. **升级与 canary**：`package.json` 依赖改 `^1.6.0`，`npm ci` 后跑 `npm run check`（含 `check-pi-api.mjs`）。1.6.0 的 API 面已实测通过；顺带拿到 undici 8.12.4 的 6 个安全修复。远端 `deps/pi-sdk-canary-upgrade`（`^1.5.2`）已过期，可直接关掉让它重跑。
2. **诊断横幅**：`takeUnreportedDiagnostics()` → `ServerMessage` → webview 横幅（现有 config-banner / compaction banner 样式）。重点覆盖 `Could not restore model`、项目扩展加载失败、`enabledModels` 无匹配。
3. **Network 设置组**：`pi-agent.httpProxy`（写入 agent 目录设置，文档注明限制）、`pi-agent.httpIdleTimeout`（30s/1m/2m/5m/disabled，复用 pi 的 `HTTP_IDLE_TIMEOUT_CHOICES`）、`pi-agent.transport`。沿用 `cacheWarming` 的 inspect 模式。
4. **费用与实际模型**：`totalFromProvider` 决定 billed/est. 标注；`responseModel` ≠ 请求模型时显示 served-by。
5. **MissingSessionCwdError**：三选一 selector + 单测。
6. **`pi-agent.thinkingLevel` 枚举**补 `xhigh`、`max`。
7. **来自 Cline / Roo 的小功能**：MCP 工具 read-only 徽章（审批卡片与工具卡）；checkpoint ◀ ▶ 快捷导航（已有 checkpoint 域，纯 UI）；后台任务面板给"等待输入"的 tab 加醒目标记（VS Code 1.147 的做法）。
8. **焦点审计**：Claude Code 与 Cline 这期都在修"启动命令/重命名/关对话框抢焦点"，本仓库 1.1.1 刚修过"编辑器选区被抢入输入框"，建议把同类路径（终端打开、工具卡展开、对话框关闭）列一个检查清单。
9. **仓库卫生**：`legacy-rpc-prototype/`（含 `pi-vscode-0.0.1.vsix`）与根目录 `piByue-0.7.1.vsix`（2.7MB）应移出仓库或归档；`.cache/` 被 README 定义为"本地草稿空间"，但有 3 个文件被 git 跟踪（`git ls-files .cache`）；`.upstream/` 两个上游已停更，保留本地副本即可（当前未被跟踪，正确），`THIRD_PARTY_NOTICES.md` 的署名已足够。

### B. 中期（M）

10. **Drafts**：每个 tab 保留多份未发送 prompt（含附件），窗口重载后恢复——对标 VS Code 1.147 Drafts。
11. **会话列表升级**：首轮后自动命名（`pi-rename` 的思路：从最近 5 条消息提炼）、分组、未读、书签——对标 Claude Code [VSCode]。本仓库已有 `session-pins.ts`，在其上扩展。
12. **Side question 面板**：基于当前选区/诊断开一个不写入主会话树的轻量子会话——对标 Claude Code [VSCode]。
13. **模型对比**：一个命令把同一 prompt（含附件）扇出到 N 个 tab（每个 tab 本就是独立 Pi 会话），结果区提供并排视图与 `responseModel` 标注——对标 VS Code 1.147 Model comparison，本架构天然适合。
14. **模型路由**：读取 `~/.agents/model-routers/*.yaml`（VS Code 1.147 已把该目录变成跨厂商约定），用 pi 1.5.1 的 `models.classify()`（GitHub Copilot 分类器）做决策，命中后自动切换 tab 模型——对标 Decision model-based model routers。
15. **语音输入**：composer 加麦克风按钮，转写走官方 `pi-voice` 扩展或本地转写——对标 Claude Code [VSCode] 语音听写。
16. **Resolve Merge Conflicts**：在编辑器标题栏 / SCM Merge Changes 组加命令，预填冲突文件路径与"解决冲突"提示——对标 Claude Code [VSCode]，实现成本低。
17. **"Review my changes"**：命令调用官方 `pi-review` 扩展对工作区 diff 做评审，结果进侧栏——与现有 Generate Commit Message 同一入口家族。
18. **HTML 预览 / 原生可视化**：`write` 工具产出的 `.html`/SVG 在 webview 内沙箱预览——对标 VS Code 1.147 HTML previews。
19. **附件 pill 内联**：1.1.0 的 Add Context 已有缩略图，进一步把附件作为 pill 留在 prompt 中的插入位置——对标 Inline chat attachment pills。
20. **pi 设置项 continued**：`steeringMode` / `followUpMode` / `compaction.*` / `retry.*` / `showCacheMissNotices` / `hideThinkingBlock` / `enabledModels` / `images.*`，统一沿用 inspect 模式。

### C. 战略（L）

21. **分离式会话宿主**：当前 SDK 内嵌在扩展宿主，窗口关闭 / 重载 / Remote-SSH 断开即终止。`pi-mux-for-vscode` 用 `pi --mode rpc` 证明了解耦可行；本仓库 `legacy-rpc-prototype/` 正是早期 RPC 原型（sidebar、diff review、tree view、permission prompt 都做过）。建议把它从"遗留原型"重新定位为"会话宿主 v2"的起点：扩展宿主只做 UI 与 IDE 桥，agent 跑在独立 Node 子进程（SDK 或 RPC），窗口重连时 `switchSession` 回挂。这也是 **Send Later**（定时发送）、**Dev Container 重建保留会话**（VS Code 1.147）的前提。
22. **沙箱化执行**：对标 Cline Cloud tasks、官方 `gondolin`、社区 `container-for-pi-dev`；可作为 per-tab 选项（"在此 tab 中沙箱运行工具"）。
23. **分发**：Pendant 与 FrostPi 都同时上架 Marketplace + Open VSX；本扩展 publisher 为 `jiangsheng666`，建议补 Open VSX 以覆盖 Cursor / VSCodium 用户，并在 README 的 Requirements 处写明"捆绑 1.6.0 / 优先系统安装"。

---

## 5. 验证方法与可信度

- **pi 侧**：所有条目来自全局安装包 1.6.0 的 `CHANGELOG.md`、`docs/settings.md`、`docs/environment-variables.md`、`docs/sdk.md`、`dist/core/{agent-session-runtime,agent-session-services,session-cwd,extensions/types}.d.ts`；1.6.0 API 审计为实测（临时目录安装 + `scripts/check-pi-api.mjs`）。
- **扩展侧**：`src/` 全量 grep + 关键文件（`session.ts`、`extension-ui.ts`、`main.ts`、`status-bar.ts`、`extension.ts`）定点阅读；行号以 1.1.1（`837806e`）为准。
- **同类插件**：VS Code 1.147 发布说明（原文）；Claude Code CHANGELOG 经 GitHub Blob API 解码 1.4MB 原文后筛 `[VSCode]` 条目；Cline / Roo 取自各自仓库 `CHANGELOG.md`；Codex / Kilo 取自 GitHub Releases；pi 社区项目取自 GitHub Search API 与 README。
- **未能获取**：Gemini CLI IDE 文档（`geminicli.com` 不通）、Codex IDE 文档（403）、Kilo 的 CHANGELOG（404）、Continue 的 Marketplace 页面；`web_search` 因缺少 Google API key 不可用。本机 `raw.githubusercontent.com` 与 `cdn.jsdelivr.net` 在当前网络下不通，故全部改走 `api.github.com`。
- **未验证的推断**：`switchSession()` 是否对缺失 cwd 抛 `MissingSessionCwdError`——d.ts 只在 `importFromJsonl` 上注明 `@throws`，`session-cwd.d.ts` 的 `assertSessionCwdExists()` 存在；建议在升级到 1.6.0 后用单测确认，再决定 §4 A-5 的实现细节。
