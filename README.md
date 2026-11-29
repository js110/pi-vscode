# pi Agent By js

> [English](README.md) | [简体中文](README.zh-CN.md)

**pi Agent By js** (extension ID `jiangsheng666.piByue`) puts the [Pi coding agent](https://github.com/earendil-works/pi) into a native VS Code panel. It is not another model/agent protocol: the panel runs Pi's own SDK, so authentication, the model registry, sessions, skills, tools, event streaming, follow-up queueing, and context compaction all behave exactly like the Pi CLI — because they *are* Pi.

![Pi panel wearing a custom photo skin](media/panel-custom-skin-demo.png)

## Highlights

- **A real Pi kernel, not a wrapper** — auth, model registry, sessions, skills, compaction, and the follow-up queue are the Pi SDK itself; your `~/.pi/agent` config, login, and sessions are shared with the Pi CLI.
- **A panel you can make your own** — follow the VS Code theme, pick a built-in skin (Aurora / Graphite / Sunset), or upload your own image as a dimmable, cover-cropped backdrop; set custom avatars for yourself and Pi.
- **Every tab is a full Pi session** — run several independent agents side by side, each with its own model, history, diffs, and checkpoints.
- **Talk to a busy agent** — steer the turn in flight or queue follow-ups while Pi is still streaming; queue state comes from Pi's native events.
- **The agent can see your IDE** — a localhost token bridge exposes selection, diagnostics, symbols, definitions, references, Code Actions, and more as Pi tools.
- **Review-grade change tooling** — every edit lands in a native VS Code diff with per-file undo; per-turn checkpoints roll changes back or forward; inline chat gets an accept/discard flow in the status bar.
- **English & 简体中文 UI** — follows VS Code by default, pinnable via `pi-agent.displayLanguage`.

The panel opens from the π icon in the editor title bar or from VS Code's side bar (Secondary Side Bar by default, or the Activity Bar — **Pi: Panel Location**) and can be dragged anywhere; `Pi: Open in Editor Tab` shows the same conversation in a full editor area. UI derived from [Zetaphor/pi-vscode-extension](https://github.com/Zetaphor/pi-vscode-extension); IDE bridge derived from [pithings/pi-vscode](https://github.com/pithings/pi-vscode). Both upstreams are MIT licensed — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Features

### Chat

- **Sidebar chat** with streamed answers, collapsible thinking blocks, and expandable tool-call cards.
- **Multiple sessions in tabs** — every tab is an independent Pi session with its own model, history, diffs, and checkpoints.
- **Model picker and thinking levels** straight from Pi's registry — no key setup per provider beyond your existing Pi login. The default level setting covers all of Pi's levels (`off` … `xhigh`, `max`) as the model allows.
- **Talk to a busy agent**: steer the current turn, or queue follow-ups while Pi is still streaming; queue state comes from Pi's native events.
- **Slash commands**: `/compact`, `/new`, `/model`, `/thinking`, `/name`, `/resume`, `/copy`, `/session`, `/export`, `/settings`, `/login` work in the prompt; `/skill:name` skills and prompt templates expand through the SDK. CLI-only builtins (e.g. `/tree`, `/fork`) say so instead of leaking into the model.
- **`@`-mention** files and symbols with fuzzy completion; drag or select files and folders to add their paths to the prompt. VS Code may require holding Shift when dragging from Finder; if it cannot expose a dragged path, select it in the file dialog. Pi decides how to read each path.
- The composer shows the current editor file; use its plus button to insert the path. Editor selections appear as removable context and focus the composer.
- The eye button toggles a compact view with expandable tool activity. Sending keeps your reading position; use the down button to resume following new content.
- **Edit history**: hover any earlier turn to edit and resend (the conversation rolls back to that point), or regenerate a turn with its original prompt and images.
- **Session management**: history, load, naming, `/export` to Markdown (thinking, tool output, and images rendered), custom session directories. Resuming a session whose folder was moved or deleted offers **Continue here** (asks again next time) or **Fork into this folder** (new session, original kept), like the Pi CLI since 1.5.2.
- **Completion notifications** when the panel is in the background and the turn took at least 5 seconds.
- **A useful empty state**: one-click starters built from what is open right now — explain the current file, work with the selected code, find the TODOs in the workspace, or get an overview of the repo.
- **"Add to chat" from anywhere**: the current file, a terminal selection or the last command's output, a file's uncommitted diff (Source Control), or a problem from the Problems panel (**Fix with Pi**) land in the composer as context; you add the question.
- **A queue that stays out of the way**: messages queued for a running turn fold into one line under the composer (with a preview of the next one); expand it to edit or remove entries. A new entry blinks once instead of pushing the conversation up.
- **Open in an editor tab**: the same tabs, checkpoints, and approvals in a full-width editor area, in a readable centered column, in sync with the side bar.

### Keyboard shortcuts

Shortcuts marked *panel* apply only while the Pi panel has focus and never override VS Code's own keys elsewhere.

| Keys | Action |
|---|---|
| `Ctrl/Cmd+Shift+L` | Jump to the Pi composer from anywhere outside the editor; the same chord hands focus back |
| `Ctrl/Cmd+N`, `Ctrl/Cmd+Shift+N` | New agent *(panel)* |
| `Ctrl/Cmd+1` … `9`, `Ctrl/Cmd+Alt+←/→` | Switch session tab *(panel)* |
| `Ctrl/Cmd+K` | Command and skill menu *(panel)* |
| `Ctrl/Cmd+.`, `Ctrl/Cmd+Shift+.` | Next / previous thinking level *(panel)* |
| `Esc` | Stop the running turn *(panel)* |
| `Ctrl/Cmd+F` | Find in the conversation (VS Code's find widget) |
| `Enter` / `Shift+Enter` | Send / new line — configurable |

Composer settings: **Pi: Send With** (`enter`, `Ctrl/Cmd+Enter`, or *smart*: Enter for one line, the modifier once the draft has several), and **Pi: Enter While Pi Is Working** (`steer` or `queue`; the modifier does the other for that one message).
- **English & 简体中文** UI — follows VS Code by default, pinnable via `pi-agent.displayLanguage`.

### Appearance

![Pi panel with a custom skin and custom avatar](media/panel-custom-skin.png)

- **Panel skins**: follow the VS Code theme, or pick Aurora, Graphite, Sunset, or a custom image you upload (with adjustable opacity, cover-cropped so it never stretches).
- **Custom avatars**: upload your own avatar and one for the Pi agent in Settings > Appearance; both show up next to chat messages, and re-uploading takes effect immediately.

### Code changes and review

- Every file change is a **native VS Code diff view** with per-file undo.
- **Checkpoints**: per-turn file snapshots let you roll a turn's changes back or forward. The **◀ position/total ▶** stepper in the changed-files bar walks them one turn at a time without a confirmation — the opposite step brings everything back.
- **Inline chat** from a quick-input prompt, with per-turn change highlighting and an accept/discard review flow in the status bar.
- **Selection awareness**: select code in the editor and the next message carries it automatically (Copilot-style, one-shot, dismissible).

### Editor and SCM integration

- **Send selection to Pi** from the editor context menu (under **Pi**); **send files** to the active tab from Explorer; **Add Current File to Chat**.
- **Terminal**: right-click a selection or anywhere in a terminal to add the selection or the last command's output to the chat.
- **Source Control**: right-click a changed file to add its uncommitted diff to the chat.
- **Problems**: click the lightbulb (or open the editor context menu / Command Palette) on a line with a problem and choose **Fix with Pi**.
- **Commit message generation** from the working-tree diff, written straight into the SCM input box.

### Trust and control

- **Tool approval cards** before Pi executes a tool call; optionally auto-approve or restrict with `pi-agent.autoApproveTools` / `pi-agent.allowedTools`. A shell approval shows the **full command** set apart under the header, with destructive fragments (`rm -rf`, `sudo`, `curl … | sh`, forced pushes, …) highlighted; **Always allow** remembers a decision for the session or for all tabs. MCP tools whose server declares them read-only (`readOnlyHint`) carry a **Read-only** badge on tool and approval cards.
- **Secrets stay local**: credentials come from Pi's own config (`~/.pi/agent`), with optional VS Code SecretStorage overrides — never `settings.json`.
- **Context awareness**: live context meter in the composer plus a warning threshold (`pi-agent.contextUsageWarningThreshold`) and one-click `/compact`.
- **Background task panel** with per-tab activity, occupancy banners, a single-writer session lock, tool cancellation, and an amber marker on tabs that wait for your input (dialog, approval, or compaction prompt).

### What the agent can see in your workspace

An IDE bridge (localhost + random token) exposes VS Code editor knowledge to the agent as Pi tools: current selection, diagnostics, open editors, symbol lookup, definitions, type definitions, implementations, declarations, hover info, references, workspace symbols, Code Actions, formatting, saves, WorkspaceEdits, and notifications.

## Getting started

1. Click the π icon in the editor title bar (top right) or open **Pi Agent** in the side bar. The **Welcome: Pi Agent** walkthrough (Help → Welcome) walks through the rest.
2. Sign in with `/login` in the chat input, or set a provider API key in the extension's settings panel.
3. Pick a model and prompt. Existing Pi configuration (`~/.pi/agent`), skills, and sessions are picked up automatically.

## Requirements

- VS Code 1.100 or newer.
- Node.js 22.19 or newer.
- A provider configured for Pi.

The extension prefers your system-wide Pi installation: at startup it detects the global install (the `pi` binary on PATH, `npm root -g`, or common global locations), validates its API surface, and uses it when compatible. If no system Pi is found — or an upgrade makes it incompatible — the extension automatically falls back to its bundled SDK copy and logs the reason, so it keeps working either way. Installing the CLI is still the easiest way to log in and manage the same native configuration used by the extension (set `PI_VSCODE_SDK_PATH` to force a specific SDK copy):

```powershell
npm install -g @earendil-works/pi-coding-agent
pi
```

## Architecture

```text
VS Code Webview
    │ typed postMessage protocol
    ▼
SidebarProvider ── TabManager (per-tab state) ── PiSessionManager ── Pi SDK
                                                       ▲
    │ diff/checkpoint (per tab)                        ├─ ModelRuntime / ModelRegistry
    │                                                   ├─ SessionManager / skills / compaction
    │                                                   └─ native agent + tool event stream
    ▼
VS Code IDE bridge (127.0.0.1 + random token)
    └─ Pi extension tools backed by VS Code language/editor APIs
```

Pi remains the backend. VS Code supplies presentation, approvals, editor state, language-service actions, and review UI.

## Develop and test

```powershell
npm install
npm run compile
npm run test:unit
npm run test:integration
```

`test:integration` launches a pinned VS Code **1.100.0** — the oldest version the extension supports — downloaded once into `.vscode-test/`, with a throwaway profile: your running VS Code windows and normal profile are never touched.

For manual testing, press `F5` and choose **Run Extension**, or run:

```powershell
code --new-window --extensionDevelopmentPath="$PWD" "$PWD"
```

## Package

```powershell
npm run package
```

The generated VSIX excludes sources, tests, planning documents and design prototypes, dev scripts, local scratch space (`.cache/`), and the local test profiles.

## Source research

See [RESEARCH.md](RESEARCH.md) for the evaluated projects, the selection rationale, exact upstream commits, and the parts reused from each implementation.
