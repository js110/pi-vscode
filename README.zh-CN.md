# pi Agent By js

> [English](README.md) | [简体中文](README.zh-CN.md)

**pi Agent By js**（扩展 ID `jiangsheng666.piByue`）把 [Pi 编码代理](https://github.com/earendil-works/pi)装进一个原生的 VS Code 面板。它没有另起炉灶实现一套模型/代理协议：面板直接运行 Pi 官方 SDK，因此认证、模型注册表、会话、技能、工具、事件流、追问队列与上下文压缩的行为和 Pi CLI 完全一致——因为它们本来就是 Pi 本身。

![穿上自定义照片皮肤的 Pi 面板](media/panel-custom-skin-demo.png)

## 特色

- **真·Pi 内核，不是套壳** —— 认证、模型注册表、会话、技能、上下文压缩与追问队列就是 Pi SDK 本身；`~/.pi/agent` 的配置、登录态与会话和 Pi CLI 完全共享。
- **面板随你打扮** —— 跟随 VS Code 主题，或选内置皮肤（Aurora / Graphite / Sunset），或上传自己的图片做可调透明度、等比裁切的背景；你和 Pi 的头像都可以自定义。
- **每个标签页都是完整的 Pi 会话** —— 多个独立代理并排运行，各自的模型、历史、diff 与检查点互不干扰。
- **边跑边说** —— 对正在执行的轮次转向（steer），或在流式输出时排队追问；队列状态来自 Pi 原生事件。
- **代理看得见你的 IDE** —— localhost 令牌桥接把选区、诊断、符号、定义、引用、Code Action 等以 Pi 工具的形式暴露给代理。
- **审查级变更工具** —— 每个文件变更进入原生 VS Code diff、支持逐文件撤销；按轮次的检查点可回滚/重做；内联聊天在状态栏走接受/丢弃流程。
- **中英文界面** —— 默认跟随 VS Code，也可通过 `pi-agent.displayLanguage` 固定。

面板从编辑器标题栏的 π 图标或 VS Code 侧边栏打开（默认在**右侧辅助栏** Secondary Side Bar，也可改为活动栏——**Pi: Panel Location**），可拖拽到其他位置；`Pi: Open in Editor Tab` 可把同一场对话放进完整的编辑器区域。UI 派生自 [Zetaphor/pi-vscode-extension](https://github.com/Zetaphor/pi-vscode-extension)，IDE 桥接派生自 [pithings/pi-vscode](https://github.com/pithings/pi-vscode)。两个上游项目均为 MIT 协议，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 功能

### 对话

- **侧边栏聊天**：流式回答、可折叠思考块、可展开的工具调用卡片。
- **多标签页会话**——每个标签页都是独立的 Pi 会话，拥有各自的模型、历史、diff 与检查点。
- **模型选择与思考级别**直接来自 Pi 的注册表——除了已有的 Pi 登录态，无需为各提供商单独配钥匙。默认思考级别设置覆盖 Pi 的全部档位（`off` … `xhigh`、`max`，以模型支持为准）。
- **与忙碌的代理对话**：可以转向（steer）当前轮次，或在 Pi 还在流式输出时排队追问；队列状态来自 Pi 原生事件。
- **斜杠命令**：`/compact`、`/new`、`/model`、`/thinking`、`/name`、`/resume`、`/copy`、`/session`、`/export`、`/settings`、`/login` 都能在输入框使用；`/skill:name` 技能与提示词模板通过 SDK 展开。仅 CLI 可用的内建命令（如 `/tree`、`/fork`）会明确提示面板中不可用，不会漏给模型。
- **`@` 提及**文件与符号（带模糊补全）；拖入或选择文件、文件夹，将路径加入输入框。从访达拖入时 VS Code 可能要求按住 Shift；若它无法提供拖放路径，可在选择器中确认位置，具体读取方式由 Pi 决定。
- 输入区显示当前编辑器文件；点击加号可将路径加入消息。编辑器选区显示为可移除的上下文，并自动聚焦输入框。
- 顶部眼睛按钮切换精简视图，将工具活动折叠为可展开的条目。发送消息后保持当前阅读位置，点击向下按钮恢复跟随最新内容。
- **编辑历史**：悬停任意更早的轮次即可编辑重发（会话回滚到该处），或按原提示词与图片重新生成该轮。
- **会话管理**：历史、加载、命名、`/export` 导出 Markdown（渲染思考块、工具输出与图片）、自定义会话目录。恢复一个原文件夹已移动/删除的会话时，可**在此继续**（下次仍会询问）或**分叉到此文件夹**（新会话，原会话保留），与 Pi CLI 1.5.2+ 的行为一致。
- **完成通知**：面板在后台且该轮耗时至少 5 秒时提醒。
- **有用的空状态**：根据当前打开的内容生成一键起点——解读当前文件、处理选中的代码、找出工作区里的 TODO、概览仓库。
- **随处「加入对话」**：当前文件、终端选区或上一条命令的输出、文件未提交的 diff（源代码管理）、或「问题」面板里的某条问题（**Fix with Pi**）都会作为上下文进入输入框，你只需补上问题。
- **不碍事的队列**：排队中的消息在输入框下方折叠成一行（预览下一条），展开即可编辑或移除；新消息入队只闪烁一次，不会把对话顶上去。
- **在编辑器标签页中打开**：同样的标签页、检查点与审批，放进全宽的编辑器区域，居中的可读列宽，与侧边栏保持同步。

### 键盘快捷键

标注 *面板* 的快捷键只在 Pi 面板获得焦点时生效，不会在别处覆盖 VS Code 自身的按键。

| 按键 | 作用 |
|---|---|
| `Ctrl/Cmd+Shift+L` | 从编辑器以外任何地方跳到 Pi 输入框；再按一次回到编辑器 |
| `Ctrl/Cmd+N`、`Ctrl/Cmd+Shift+N` | 新建 Agent *（面板）* |
| `Ctrl/Cmd+1` … `9`、`Ctrl/Cmd+Alt+←/→` | 切换会话标签页 *（面板）* |
| `Ctrl/Cmd+K` | 命令与技能菜单 *（面板）* |
| `Ctrl/Cmd+.`、`Ctrl/Cmd+Shift+.` | 下一个 / 上一个思考级别 *（面板）* |
| `Esc` | 停止当前这轮 *（面板）* |
| `Ctrl/Cmd+F` | 在对话中查找（VS Code 自带的查找挂件） |
| `Enter` / `Shift+Enter` | 发送 / 换行——可配置 |

输入框设置：**Pi: Send With**（`enter`、`Ctrl/Cmd+Enter`，或 *smart*：单行用 Enter，多行后用修饰键），以及 **Pi: Enter While Pi Is Working**（`steer` 或 `queue`；按住修饰键可对单条消息改用另一种）。
- **中英文界面**——默认跟随 VS Code，也可通过 `pi-agent.displayLanguage` 固定。

### 外观

![使用自定义皮肤与自定义头像的 Pi 面板](media/panel-custom-skin.png)

- **面板皮肤**：可完全跟随 VS Code 主题，也可选 Aurora、Graphite、Sunset，或上传自定义图片作为皮肤（透明度可调，等比裁切、绝不拉伸变形）。
- **自定义头像**：在「设置 > 外观」中可分别上传你自己的头像与 Pi 代理的头像，聊天消息旁会显示；重新上传立即生效。

### 代码变更与审查

- 每个文件变更都是**原生 VS Code diff 视图**，支持逐文件撤销。
- **检查点（checkpoint）**：按轮次快照文件，可回滚或重做某一轮的改动。变更文件栏里的 **◀ 位置/总数 ▶** 步进器可逐轮前后移动，无需确认——反向一步即可恢复。
- **内联聊天**：从 quick-input 发起，逐轮变更高亮，状态栏提供接受/丢弃的审查流程。
- **选区感知**：在编辑器中选中代码后，下一条消息自动携带该选区（类 Copilot，一次性，可关闭）。

### 编辑器与 SCM 集成

- 右键菜单**把选区发送给 Pi**（在 **Pi** 子菜单里）；从资源管理器**把文件发送**到活动标签页；**把当前文件加入对话**。
- **终端**：右键选区或终端任意位置，把选区或上一条命令的输出加入对话。
- **源代码管理**：右键某个已修改的文件，把它未提交的 diff 加入对话。
- **问题**：在有问题的那一行点击灯泡（或用编辑器右键菜单 / 命令面板），选择 **用 Pi 修复**。
- 从工作树 diff **生成提交信息**，直接写入 SCM 输入框。

### 信任与控制

- **工具审批卡片**：Pi 执行工具前先过目；可用 `pi-agent.autoApproveTools` / `pi-agent.allowedTools` 自动批准或设置白名单。Shell 审批会在标题下单独展示**完整命令**，并高亮破坏性片段（`rm -rf`、`sudo`、`curl … | sh`、强制推送等）；**总是允许**可把决定记到本次会话或所有标签页。所在服务器声明为只读（`readOnlyHint`）的 MCP 工具，在工具卡与审批卡上带有**只读**徽章。
- **密钥留在本地**：凭据来自 Pi 自己的配置（`~/.pi/agent`），可选 VS Code SecretStorage 覆盖——绝不写入 `settings.json`。
- **上下文可见**：输入框上方的实时上下文仪表、告警阈值（`pi-agent.contextUsageWarningThreshold`）与一键 `/compact`。
- **后台任务面板**：每标签页实时活动、占用横幅、单写者会话锁与工具取消；等待你输入（对话框、审批或压缩提示）的标签页会显示琥珀色标记。

### 代理能看到你工作区的什么

一个 IDE 桥接（localhost + 随机令牌）把 VS Code 的编辑器知识以 Pi 工具的形式暴露给代理：当前选区、诊断、打开的编辑器、符号查找、定义、类型定义、实现、声明、悬停信息、引用、工作区符号、Code Action、格式化、保存、WorkspaceEdit 与通知。

## 快速开始

1. 点击编辑器标题栏右上角的 π 图标，或在侧边栏打开 **Pi Agent**。其余步骤见 **欢迎: Pi Agent** 演练（帮助 → 欢迎）。
2. 在输入框用 `/login` 登录，或在扩展设置面板中配置提供商 API Key。
3. 选个模型开始提问。已有的 Pi 配置（`~/.pi/agent`）、技能与会话会自动加载。

## 环境要求

- VS Code 1.100 或更高。
- Node.js 22.19 或更高。
- 为 Pi 配置了某个提供商。

扩展优先使用系统级 Pi 安装：启动时探测全局安装（PATH 中的 `pi` 可执行文件、`npm root -g` 或常见全局目录），验证其 API 面后兼容即用；若未找到系统 Pi——或升级后不兼容——扩展会自动回退到内置 SDK 副本并记录原因，保证两种情况下都能正常使用。安装 CLI 依然是登录并管理这套原生配置的最简单方式（设置 `PI_VSCODE_SDK_PATH` 可强制指定 SDK 副本）：

```powershell
npm install -g @earendil-works/pi-coding-agent
pi
```

## 架构

```text
VS Code Webview
    │ typed postMessage 协议
    ▼
SidebarProvider ── TabManager（每标签页状态）── PiSessionManager ── Pi SDK
                                                       ▲
    │ diff/checkpoint（每标签页）                      ├─ ModelRuntime / ModelRegistry
    │                                                   ├─ SessionManager / 技能 / 压缩
    │                                                   └─ 原生 agent + 工具事件流
    ▼
VS Code IDE 桥接（127.0.0.1 + 随机令牌）
    └─ 以 VS Code 语言/编辑器 API 支撑的 Pi 扩展工具
```

Pi 仍是后端。VS Code 负责呈现、审批、编辑器状态、语言服务动作与审查 UI。

## 开发与测试

```powershell
npm install
npm run compile
npm run test:unit
npm run test:integration
```

`test:integration` 启动一个固定版本的 VS Code **1.100.0**（扩展支持的最旧版本，首次运行下载到 `.vscode-test/`），使用临时配置目录：不会碰你正在运行的 VS Code 窗口和日常配置。

手动测试：按 `F5` 选择 **Run Extension**，或运行：

```powershell
code --new-window --extensionDevelopmentPath="$PWD" "$PWD"
```

## 打包

```powershell
npm run package
```

生成的 VSIX 已排除源码、测试、规划文档与设计原型、开发脚本、本地临时目录（`.cache/`）与本地测试配置。

## 源码研究

被评估的项目、选择依据、上游确切提交以及各自被复用的部分，见 [RESEARCH.md](RESEARCH.md)。
