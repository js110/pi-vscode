import type { ClientMessage, ServerMessage, SerializedAgentState, FileChangeInfo, TabInfo, ToolCallPendingInfo, SkillInfo, CommandInfo, PiConfigSnapshot, ApprovalScope, ApplyPreviewInfo, MentionSymbolItem, SessionOccupancy, SelectionContextInfo, CacheWarmingStatusInfo, CacheWarmingDecisionInfo, QueuedMessage, CheckpointNavInfo, UiCommand } from '../shared/protocol';;
import { buildOccupancyBannerHtml } from './render/occupancy';
import { buildSessionTreePanel, buildExtensionDialog } from './render/native-panels';
import { buildToolOutput, formatDuration, buildWelcomeStarters, type WelcomeStarters } from './render/messages';
import { getRunOutcome } from '../shared/run-outcome';
import type { ComposerSendMode, ExtensionUiState, FollowUpDelivery, SessionTreeEntryInfo, UiCommandArgs } from '../shared/protocol';
import { MAX_IMAGES_PER_PROMPT, MAX_IMAGE_BYTES } from '../shared/image-input';
import { normalizeImageFile } from './image-resize';
import { matchesModelFilter, shortenModelName } from '../shared/model-filter';
import { rankSlashMenuItems } from '../shared/slash-commands';
import { t, setLang, thinkingLevelLabel, type TextKey } from '../shared/i18n';
import { hasMentionToken } from '../shared/mention';
import { parseCodeDropUris, parseUriList, MAX_DROPPED_FILES } from '../shared/drop-files';
import { splitAttachments, MAX_ATTACH_FILE_BYTES, looksBinary, type AttachFileEntry } from '../shared/attach';
import { escAttr, formatTokenCount, truncate, tryParseJSON, getToolLabel, extractText } from '../shared/webview-text';
import { isQuoteTooLarge, MAX_QUOTE_CHARS } from '../shared/quote';
import { el, escHtml } from './dom';
import { showToast } from './toast';
import { ClipboardBridge } from './clipboard';
import { transcriptSelectionText, rememberLiveTranscriptSelection, copyTargetText, clearTranscriptMark, installTranscriptMarkGuard } from './transcript-mark';
import { buildTranscriptClipboardHtml } from './transcript-clipboard';
import { buildDiffCard, buildToolCardHeader, buildMessageTree, buildToolApprovalCard, buildApplyPreviewCard, buildChangedFilesSection, buildConfigBanner, applyMemoryBadge, buildReadOnlyBadgeHtml, resetCodeBlockIds, buildModelItem, buildStreamingSkeleton, updateStreamingThinking, reconcileStreamingText, prepareMarkdown, setAvatarImages } from './render/messages';

declare function acquireVsCodeApi(): {
    postMessage(message: ClientMessage): void;
    getState(): any;
    setState(state: any): void;
};

const vscode = acquireVsCodeApi();
let focusView = vscode.getState()?.focusView === true;
let editorFilePath: string | null = null;
let editorFileDisplayPath: string | undefined;
const clipboardBridge = new ClipboardBridge(
    (text, requestId) => vscode.postMessage({ type: 'copyText', text, requestId }),
    (message) => showToast({ containerId: activeToastContainerId(), className: 'notice-toast',
        message: t('clipboard.writeFailed', { message: message ?? '' }), durationMs: 4000 }),
);
// ── State ──

const state: {
    messages: any[];
    isStreaming: boolean;
    model?: { provider: string; id: string; name?: string };
    thinkingLevel?: string;
    availableThinkingLevels?: string[];
    supportsThinking?: boolean;
    tools: string[];
    sessionId?: string;
    sessionName?: string;
    streamingText: string;
    streamingThinking: string;
    isThinking: boolean;
    thinkingStartTime: number;
    streamingThinkingDuration: number;
    contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
    fileChanges: FileChangeInfo[];
    rollbackPoint: number | null;
    /** ◀ ▶ timeline of the active tab's checkpoints (host-computed). */
    checkpointNav?: CheckpointNavInfo;
    /** Active tools their server declares read-only (MCP `readOnlyHint`). */
    readOnlyTools: Set<string>;
    availableModels: any[];
    recentModels: { provider: string; id: string; name?: string }[];
    tabs: TabInfo[];
    activeTabId: string;
    skills: SkillInfo[];
    commands: CommandInfo[];
    queuedMessages: QueuedMessage[];
    config?: PiConfigSnapshot;
    approvalTraces: Map<string, ApprovalScope>;
    pendingApprovals: ToolCallPendingInfo[];
    applyPreviews: ApplyPreviewInfo[];
    compactionPrompt: number | null;
    compactionBusy: boolean;
    pendingImages: string[];
    pendingAttachments: AttachFileEntry[];
    supportsImages: boolean;
    mentions: string[];
    selection: SelectionContextInfo | null;
    /** Text marked inside the chat transcript (selectionchange): rides the
     *  next non-slash prompt as a fenced quote, one-shot like the editor
     *  selection chip. Pure webview state — the host only sees quotedText. */
    quotedSelection: { text: string } | null;
    occupancy: SessionOccupancy | null;
    cacheWarmingStatus?: CacheWarmingStatusInfo;
    cacheWarmingDecision?: CacheWarmingDecisionInfo;
    /** assetId → dataUrl, fed by stateSync.images (T16 image separation). */
    imageCache: Record<string, string>;
    /** Bumped whenever new image assets land; comparing a number keeps the
     *  per-frame tree-input check off an O(n) Object.keys walk. */
    imageCacheVersion: number;
    extensionUi?: ExtensionUiState;
    runOutcome?: SerializedAgentState['runOutcome'];
} = {
    messages: [],
    isStreaming: false,
    tools: [],
    streamingText: '',
    streamingThinking: '',
    isThinking: false,
    thinkingStartTime: 0,
    streamingThinkingDuration: 0,
    availableModels: [],
    recentModels: [],
    fileChanges: [],
    rollbackPoint: null,
    readOnlyTools: new Set<string>(),
    tabs: [],
    activeTabId: '',
    skills: [],
    commands: [],
    queuedMessages: [],
    approvalTraces: new Map<string, ApprovalScope>(),
    pendingApprovals: [],
    applyPreviews: [],
    compactionPrompt: null,
    compactionBusy: false,
    pendingImages: [],
    pendingAttachments: [],
    supportsImages: false,
    mentions: [],
    selection: null,
    quotedSelection: null,
    occupancy: null,
    imageCache: {},
    imageCacheVersion: 0,
};

let sessionSearchQuery = '';
let sessionSearchRequestId = 0;
let sessionSearchTimer = 0;
let fullSessionList: any[] = [];
let currentSessionId: string | undefined;
let treeOpen = false;
let treeEntries: SessionTreeEntryInfo[] = [];
const composerDrafts = new Map<string, string>();
const collapsedTreeEntries = new Set<string>();
let treeQuery = '';

function mountNativePanel(panel: HTMLElement): void {
    const header = document.querySelector('#app > .header');
    if (header) header.after(panel);
    else document.getElementById('app')?.prepend(panel);
}

function renderSessionTree(): void {
    const previous = document.getElementById('tree-panel');
    if (!treeOpen) { previous?.remove(); return; }
    const focused = previous?.querySelector('input[type=search]') === document.activeElement;
    const checked = (previous?.querySelector('#tree-summarize') as HTMLInputElement | null)?.checked;
    const instructions = (previous?.querySelector('#tree-instructions') as HTMLTextAreaElement | null)?.value;
    const optionsOpen = previous?.querySelector<HTMLDetailsElement>('.tree-controls')?.open ?? false;
    const scrollTop = document.getElementById('session-panel')?.scrollTop ?? 0;
    const panel = buildSessionTreePanel(treeEntries, treeQuery, collapsedTreeEntries);
    let browser = document.getElementById('session-panel');
    if (!browser) { browser = el('div', 'session-panel'); browser.id = 'session-panel'; mountNativePanel(browser); }
    const back = el('button', 'native-option'); back.textContent = t('sessions.back');
    back.addEventListener('click', () => openSessionList());
    panel.querySelector('.native-panel-header')?.prepend(back);
    browser.replaceChildren(panel);
    browser.scrollTop = scrollTop;
    panel.querySelector<HTMLDetailsElement>('.tree-controls')!.open = optionsOpen;
    const search = panel.querySelector<HTMLInputElement>('input[type=search]')!;
    if (checked) panel.querySelector<HTMLInputElement>('#tree-summarize')!.checked = true;
    if (instructions) panel.querySelector<HTMLTextAreaElement>('#tree-instructions')!.value = instructions;
    if (focused) { search.focus(); search.setSelectionRange(search.value.length, search.value.length); }
    search.addEventListener('input', () => { treeQuery = search.value; renderSessionTree(); });
    panel.addEventListener('click', event => {
        const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
        if (!button) return;
        if (button.dataset.action === 'close') { treeOpen = false; browser.remove(); return; }
        if (button.dataset.action === 'refresh') { vscode.postMessage({ type: 'getSessionTree' }); return; }
        const row = button.closest<HTMLElement>('[data-entry-id]');
        if (!row?.dataset.entryId) return;
        const entryId = row.dataset.entryId;
        if (button.dataset.action === 'fold') {
            if (collapsedTreeEntries.has(entryId)) collapsedTreeEntries.delete(entryId); else collapsedTreeEntries.add(entryId);
            renderSessionTree(); return;
        }
        if (button.dataset.action === 'navigate') {
            historyReplacePending = { from: state.sessionId, rewrite: true };
            vscode.postMessage({ type: 'navigateSessionTree', entryId, summarize: panel.querySelector<HTMLInputElement>('#tree-summarize')!.checked,
                instructions: panel.querySelector<HTMLTextAreaElement>('#tree-instructions')!.value || undefined });
        } else {
            const input = el('input', 'native-search') as HTMLInputElement; input.value = treeEntries.find(entry => entry.id === entryId)?.label ?? '';
            input.setAttribute('aria-label', t('tree.label')); row.replaceChildren(input); input.focus();
            const restore = (): void => renderSessionTree();
            input.addEventListener('keydown', event => {
                event.stopPropagation();
                if ((event as KeyboardEvent).isComposing) return;
                if (event.key === 'Enter') { vscode.postMessage({ type: 'labelSessionTree', entryId, label: input.value }); restore(); }
                else if (event.key === 'Escape') restore();
            });
            // Clicking anywhere else reads as "give up": restore the row
            // instead of leaving the input embedded forever.
            input.addEventListener('blur', restore);
        }
    });
}

function updateNativeUi(): void {
    const ui = state.extensionUi;
    const inputContainer = document.querySelector('.input-container');
    for (const placement of ['aboveEditor', 'belowEditor'] as const) {
        const id = `extension-widgets-${placement}`;
        let widgets = document.getElementById(id);
        if (!widgets) { widgets = el('div', 'extension-widgets'); widgets.id = id; if (placement === 'aboveEditor') inputContainer?.prepend(widgets); else inputContainer?.append(widgets); }
        const lines = Object.values(ui?.widgets ?? {}).filter(widget => widget.placement === placement).map(widget => widget.lines.join('\n'));
        widgets.textContent = lines.join('\n'); widgets.hidden = !lines.length;
    }
    const dialog = ui?.dialog;
    let dialogPanel = document.getElementById('extension-dialog');
    if (!dialog) dialogPanel?.remove();
    else if (dialogPanel?.dataset.requestId !== dialog.id) {
        dialogPanel?.remove(); dialogPanel = buildExtensionDialog(dialog); mountNativePanel(dialogPanel);
        const panel = dialogPanel;
        const respond = (value?: string, cancelled?: boolean) => vscode.postMessage({ type: 'extensionUiResponse', id: dialog.id, value, cancelled });
        panel.addEventListener('click', event => {
            const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
            if (!button) return;
            if (button.dataset.value !== undefined) respond(button.dataset.value);
            else if (button.dataset.action === 'cancel') respond(undefined, true);
            else respond(dialog.kind === 'confirm' ? 'yes' : panel.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea')?.value);
        });
        panel.addEventListener('keydown', event => {
            if (event.key === 'Escape') { event.preventDefault(); respond(undefined, true); }
            else if (event.key === 'Enter' && dialog.kind !== 'editor' && dialog.kind !== 'select') { event.preventDefault(); respond(dialog.kind === 'confirm' ? 'yes' : panel.querySelector<HTMLInputElement>('input')?.value); }
        });
        panel.querySelector<HTMLElement>('input, textarea, button')?.focus();
    }
    const custom = ui?.custom;
    let customPanel = document.getElementById('extension-custom');
    if (!custom) customPanel?.remove();
    else {
        if (customPanel?.dataset.requestId !== custom.id) {
            customPanel?.remove(); customPanel = el('section', 'native-panel extension-custom'); customPanel.id = 'extension-custom'; customPanel.dataset.requestId = custom.id; customPanel.tabIndex = 0; customPanel.setAttribute('aria-label', custom.title);
            const panel = customPanel;
            const header = el('strong', 'native-panel-header'); header.textContent = custom.title; panel.appendChild(header);
            const lines = el('pre', 'native-terminal'); lines.setAttribute('aria-live', 'polite'); panel.appendChild(lines);
            const input = el('input', 'native-search') as HTMLInputElement; input.placeholder = t('native.input'); input.setAttribute('aria-label', t('native.input')); panel.appendChild(input);
            const send = (data: string) => vscode.postMessage({ type: 'extensionUiInput', id: custom.id, data, width: Math.max(20, Math.floor(panel.clientWidth / 8)) });
            const actions = el('div', 'native-actions');
            for (const [label, data] of [['↑', '\x1b[A'], ['↓', '\x1b[B'], [t('native.enter'), '\r'], [t('native.back'), '\x1b']] as const) {
                const button = el('button', 'native-option'); button.textContent = label; button.addEventListener('click', () => send(data)); actions.appendChild(button);
            }
            const submit = el('button', 'native-option'); submit.textContent = t('native.send'); submit.addEventListener('click', () => { if (input.value) { send(`\x1b[200~${input.value}\x1b[201~`); input.value = ''; send('\r'); } }); actions.appendChild(submit); panel.appendChild(actions);
            panel.addEventListener('keydown', event => {
                const codes: Record<string, string> = { ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowLeft: '\x1b[D', ArrowRight: '\x1b[C', Enter: '\r', Escape: '\x1b', Tab: '\t', Backspace: '\x7f' };
                if (event.target === input && event.key !== 'Enter' && event.key !== 'Escape') return;
                const data = codes[event.key] ?? (event.key.length === 1 ? event.key : undefined);
                if (!data) return;
                event.preventDefault();
                if (event.target === input && event.key === 'Enter' && input.value) { send(`\x1b[200~${input.value}\x1b[201~`); input.value = ''; }
                send(data);
            });
            mountNativePanel(panel); panel.focus();
        }
        customPanel.querySelector('pre')!.textContent = custom.lines.join('\n');
    }
    if (ui?.toolsExpanded !== undefined) document.querySelectorAll<HTMLDetailsElement>('.tool-expandable').forEach(card => { card.open = ui.toolsExpanded!; });
}

// ── Message handling ──

window.addEventListener('message', (event) => {
    handleMessage(event.data as ServerMessage);
});

/** Put the caret in the composer. Used by the host's `Pi: Focus Chat` command
 *  (palette / keybinding / editor-title icon) — an explicit request to type,
 *  unlike a bare panel reveal. */
function focusComposer(): void {
    const input = document.getElementById('input') as HTMLTextAreaElement | null;
    if (!input) return;
    input.focus();
    // The host focuses this view and posts the command back-to-back. If the
    // document has not received focus yet, take it as soon as it does (and
    // only then — the listener is dropped if nothing arrives).
    if (document.hasFocus()) return;
    const take = (): void => input.focus();
    window.addEventListener('focus', take, { once: true });
    window.setTimeout(() => window.removeEventListener('focus', take), 3000);
}

/** Compact view: keep the prompts and answers, fold tool calls and other
 *  in-progress activity away (each card stays one click away). Driven by the
 *  header button and by the host's `Pi: Toggle Focus View` command. */
function setFocusView(next: boolean): void {
    focusView = next;
    vscode.setState({ ...(vscode.getState() ?? {}), focusView });
    document.getElementById('btn-focus-view')?.setAttribute('aria-pressed', String(focusView));
    const streaming = document.getElementById('streaming-message');
    if (streaming) {
        if (focusView) {
            streaming.querySelectorAll<HTMLElement>(':scope > .tool-card, :scope > .diff-card, :scope > .tool-card-wrapper').forEach(node => {
                const nextSibling = node.nextSibling;
                streaming.insertBefore(foldActivity(node), nextSibling);
            });
        } else {
            streaming.querySelectorAll<HTMLElement>(':scope > .focus-activity').forEach(wrapper => wrapper.replaceWith(...Array.from(wrapper.children).slice(1)));
        }
    }
    if (focusView) document.querySelectorAll<HTMLDetailsElement>('.thinking-block[open]').forEach(block => { block.open = false; });
    void updateMessages(true);
}

/** Host-initiated UI actions (view/title menus, panel-scoped keybindings). */
function runUiCommand(command: UiCommand, args?: UiCommandArgs): void {
    switch (command) {
        case 'focusComposer':
            focusComposer();
            break;
        case 'sessions':
            openSessionList();
            break;
        case 'toggleFocusView':
            setFocusView(!focusView);
            break;
        case 'switchTab':
            switchTabFromShortcut(args);
            break;
        case 'cycleThinking':
            cycleThinkingLevel(typeof args?.delta === 'number' ? args.delta : 1);
            break;
        case 'slashMenu':
            openCommandMenu();
            break;
        case 'insertText':
            if (typeof args?.text === 'string' && args.text) insertComposerText(args.text);
            break;
    }
}

/** "Add to chat" entry points (current file, terminal output, a file's diff, a
 *  problem) put context into the composer at the caret; the user adds the
 *  question and sends. Whitespace-safe on both sides of the insertion. */
function insertComposerText(text: string): void {
    const input = document.getElementById('input') as HTMLTextAreaElement | null;
    if (!input || input.disabled) return;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const before = input.value.slice(0, start);
    const after = input.value.slice(end);
    const lead = before !== '' && !/\s$/.test(before) ? ' ' : '';
    const tail = after !== '' && !/^\s/.test(after) ? ' ' : '';
    const insert = lead + text + tail;
    input.value = before + insert + after;
    const pos = start + insert.length;
    input.setSelectionRange(pos, pos);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
}

/** Ctrl/Cmd+1…9 (absolute) and Ctrl/Cmd+Alt+←→ (relative, wrapping) while the
 *  panel has focus. Resolved here because only the panel holds the tab list;
 *  the host relays the keybinding's args. */
function switchTabFromShortcut(args?: UiCommandArgs): void {
    const tabs = state.tabs;
    if (tabs.length < 2) return;
    const current = Math.max(0, tabs.findIndex((tab) => tab.isActive));
    let target: number | undefined;
    if (typeof args?.index === 'number') {
        target = args.index >= 0 && args.index < tabs.length ? args.index : undefined;
    } else if (typeof args?.delta === 'number') {
        target = (current + args.delta + tabs.length) % tabs.length;
    }
    if (target === undefined || target === current) return;
    vscode.postMessage({ type: 'switchTab', tabId: tabs[target].id });
}

/** Level requested by the last Ctrl+. press, not yet echoed by the host. */
let pendingThinkingLevel: string | null = null;
let pendingThinkingAt = 0;

/** Ctrl/Cmd+. (down) / Ctrl/Cmd+Shift+. (up): step through the model's
 *  thinking levels the way the model picker lists them. */
function cycleThinkingLevel(delta: number): void {
    const levels = state.supportsThinking ? state.availableThinkingLevels ?? [] : [];
    if (levels.length < 2) return;
    // The host confirms a change asynchronously (modelChanged). Until then,
    // step from the level just requested so repeated presses keep moving.
    if (pendingThinkingLevel !== null && (state.thinkingLevel === pendingThinkingLevel || Date.now() - pendingThinkingAt > 3000)) {
        pendingThinkingLevel = null;
    }
    const current = Math.max(0, levels.indexOf(pendingThinkingLevel ?? state.thinkingLevel ?? ''));
    const next = levels[(current + delta + levels.length) % levels.length];
    if (next === state.thinkingLevel && pendingThinkingLevel === null) return;
    pendingThinkingLevel = next;
    pendingThinkingAt = Date.now();
    vscode.postMessage({ type: 'setThinkingLevel', level: next });
    // Confirm the new level the way the palette command does — but without
    // showNotice's scroll-to-bottom, which would yank the transcript.
    showToast({ containerId: activeToastContainerId(), className: 'notice-toast', message: t('command.thinkingChanged', { level: thinkingLevelLabel(next) }), durationMs: 1800 });
}

/** Ctrl/Cmd+K: the slash-command / skill menu. Opens on an empty composer;
 *  with a draft it just puts the caret there (the menu keys off a leading "/"). */
function openCommandMenu(): void {
    const input = document.getElementById('input') as HTMLTextAreaElement | null;
    if (!input || input.disabled) return;
    input.focus();
    if (input.value !== '') return;
    input.value = '/';
    input.setSelectionRange(1, 1);
    input.dispatchEvent(new Event('input', { bubbles: true }));
}

function handleMessage(msg: ServerMessage): void {
    switch (msg.type) {
        case 'themeKindChanged':
            document.documentElement.dataset.vscodeThemeKind = msg.kind;
            break;
        case 'composerSettingsChanged':
            sendKey = msg.sendKey;
            followUpDelivery = msg.followUpDelivery;
            break;
        case 'uiCommand':
            runUiCommand(msg.command, msg.args);
            break;
        case 'sessionTree':
            if (msg.tabId === state.activeTabId) { treeEntries = msg.entries; treeOpen = true; renderSessionTree(); }
            break;
        case 'composerText': {
            composerDrafts.set(msg.tabId, msg.text);
            if (msg.tabId !== state.activeTabId) break;
            const input = document.querySelector<HTMLTextAreaElement>('#input');
            if (input) { input.value = msg.text; input.dispatchEvent(new Event('input')); input.focus(); }
            break;
        }
        case 'ready':
            // Liveness signal only — the getState/getSkills handshake runs at
            // script init (bottom of file), so re-issuing it here would just
            // double the full-snapshot cost on every panel open.
            break;
        case 'stateSync':
            if (msg.images) {
                const before = state.imageCacheVersion;
                let added = 0;
                for (const [id, dataUrl] of Object.entries(msg.images)) {
                    if (state.imageCache[id] !== dataUrl) {
                        state.imageCache[id] = dataUrl;
                        added++;
                    }
                }
                if (added > 0) state.imageCacheVersion = before + added;
            }
            applyStateSync(msg.state);
            break;
        case 'selectionChanged':
            state.selection = msg.selection;
            updateSelectionChip();
            break;
        case 'editorFileChanged':
            editorFilePath = msg.path;
            editorFileDisplayPath = msg.displayPath;
            updateEditorFileChip();
            break;
        case 'agentEvent':
            handleAgentEvent(msg.event);
            break;
        case 'clipboardResult':
            clipboardBridge.resolve(msg.requestId, msg.ok, msg.message);
            break;
        case 'models':
            state.availableModels = msg.models ?? [];
            state.availableThinkingLevels = msg.availableThinkingLevels ?? [];
            state.supportsThinking = msg.supportsThinking ?? false;
            if (msg.current) {
                state.model = msg.current;
                addToRecentModels(msg.current.provider, msg.current.id, msg.current.name);
            }
            if (msg.thinkingLevel) state.thinkingLevel = msg.thinkingLevel;
            updateFooterModel();
            if (pendingModelPicker) {
                pendingModelPicker = false;
                showModelPicker();
            }
            break;
        case 'modelChanged':
            // Follow-up/steer model switches arrive without a full 'models'
            // snapshot; keep the footer consumer (composer picker label,
            // approval card) in sync with the running turn.
            state.model = msg.model;
            if (msg.thinkingLevel) state.thinkingLevel = msg.thinkingLevel;
            updateFooterModel();
            break;
        case 'sessions':
            if (sessionSearchQuery.trim()) break;
            if (!sessionSearchQuery) fullSessionList = msg.sessions;
            currentSessionId = msg.currentSessionId ?? currentSessionId;
            // Refresh only when the user already opened the panel; a
            // background 'sessions' push (e.g. auto-rename after a turn)
            // must never mount it on its own.
            if (document.getElementById('session-panel') && !treeOpen) {
                renderSessionList(msg.sessions, msg.currentSessionId);
            }
            break;
        case 'sessionSearchResults':
            if (msg.tabId !== state.activeTabId || msg.requestId !== sessionSearchRequestId || !sessionSearchQuery.trim()) break;
            if (document.getElementById('session-panel') && !treeOpen) renderSessionList(msg.sessions, msg.currentSessionId);
            break;
        case 'hunksApplied':
            if (msg.ok) {
                showToast({
                    containerId: 'messages',
                    className: 'notice-toast',
                    message: t('diff.applied'),
                    durationMs: 4000,
                });
                scrollToBottom();
            } else {
                const known: readonly string[] = [
                    'diff.noChange', 'diff.noOriginal', 'diff.noHunks',
                    'diff.noHunksSelected', 'diff.writeFailed', 'diff.fileDrifted',
                    'diff.applyFailed',
                ];
                const key = (
                    msg.message && known.includes(msg.message) ? msg.message : 'diff.applyFailed'
                ) as TextKey;
                showError(t(key), ERROR_HINT_MS);
            }
            break;
        case 'fileChange':
            state.fileChanges.push(msg.change);
            renderChangedFilesBar();
            renderInlineFileChange(msg.change);
            break;
        case 'confirmResult':
            handleConfirmResult(msg.action, msg.confirmed, msg.payload);
            break;
        case 'toolCallPending':
            renderToolApprovalCard(msg.pending);
            break;
        case 'toolCallResolved':
            removeToolApprovalCard(msg.toolCallId);
            break;
        case 'approvalTrace': {
            const traces = state.approvalTraces;
            if (traces.size >= 200) {
                const oldest = traces.keys().next().value;
                if (oldest !== undefined) traces.delete(oldest);
            }
            traces.set(msg.toolCallId, msg.scope);
            applyMemoryBadge(document.getElementById(`tool-${msg.toolCallId}`) as HTMLElement | null, msg.toolCallId, state.approvalTraces);
            break;
        }
        case 'skills':
            state.skills = msg.skills;
            state.commands = msg.commands ?? [];
            break;
        case 'configState':
            state.config = msg.config;
            updateStatusChip();
            if (document.getElementById('model-picker')) {
                showModelPicker();
            }
            break;
        case 'skinChanged': {
            // Swap the shell attribute; skins.css repaints the art layer live.
            document.documentElement.dataset.skin = msg.skin;
            // Refresh the custom image var: set on upload/replace, dropped
            // when cleared or when `custom` degraded to the default skin.
            const rootStyle = document.documentElement.style;
            if (msg.customSkinUrl) {
                rootStyle.setProperty('--custom-skin-image', `url("${msg.customSkinUrl.replace(/["\\]/g, '')}")`);
            } else {
                rootStyle.removeProperty('--custom-skin-image');
            }
            const opacity = msg.customSkinOpacity ?? 40;
            rootStyle.setProperty('--custom-skin-opacity', (Math.min(80, Math.max(5, opacity)) / 100).toFixed(2));
            break;
        }
        case 'avatarChanged': {
            // Uploaded/cleared in the settings panel: swap the rail markers
            // and user chips by re-rendering the message tree, and sync the
            // streaming marker directly — it is a CSS pseudo-element, so the
            // tree re-render never touches it.
            piAvatarUrl = msg.piAvatarUrl;
            setAvatarImages({ pi: msg.piAvatarUrl, user: msg.userAvatarUrl });
            applyStreamingAvatar(document.getElementById('streaming-message'));
            void updateMessages(true);
            break;
        }
        case 'langChanged': {
            setLang(msg.lang);
            closeModelPicker();
            // Capture before render(): render() replaces the shell, so the
            // pre-render node is detached by the time it could be restored.
            const draft = (document.getElementById('input') as HTMLTextAreaElement | null)?.value ?? '';
            render();
            const nextInput = document.getElementById('input') as HTMLTextAreaElement | null;
            if (nextInput && draft) {
                nextInput.value = draft;
                autosizeInput(nextInput);
            }
            for (const pending of state.pendingApprovals) {
                renderToolApprovalCard(pending);
            }
            for (const preview of state.applyPreviews) {
                renderApplyPreviewCard(preview);
            }
            if (state.isStreaming) {
                ensurePreparingPlaceholder();
            }
            renderStreamingContent();
            break;
        }
        case 'applyPreviewResult':
            if (msg.tabId === state.activeTabId) renderApplyPreviewCard(msg.preview);
            else vscode.postMessage({ type: 'applyCancel', previewId: msg.preview.previewId });
            break;
        case 'applyResult': {
            removeApplyPreviewCard(msg.previewId);
            if (msg.message) {
                if (msg.ok) {
                    showNotice(msg.message);
                } else {
                    showError(msg.message);
                }
            }
            break;
        }
        case 'compactionResult':
            state.compactionBusy = false;
            if (msg.ok) {
                showNotice(t('compact.done'));
            } else if (msg.benign) {
                showNotice(msg.message ?? t('compact.nothingToCompact'));
            } else {
                showError(msg.message ?? t('compact.failed'), 5000);
            }
            updateCompactionBanner();
            break;
        case 'mentionResults':
            if (msg.requestId !== mentionPendingRequestId) break;
            mentionFiles = msg.files;
            mentionSymbols = msg.symbols;
            {
                const input = document.getElementById('input') as HTMLTextAreaElement | null;
                if (input && getMentionFragment(input)) renderMentionMenu();
            }
            break;
        case 'dropResolved':
            if (!dropPendingRequestIds.delete(msg.requestId)) break;
            {
                let invalid = 0;
                for (const result of msg.results) {
                    if (result.status === 'path' && result.path) {
                        // Copilot routing: image files become image attachments,
                        // directories become path references, files become
                        // attachment chips the host reads at send time.
                        if (result.image) attachHostImage(result.path, result.image);
                        else if (result.directory) insertDroppedPathAtCursor(result.path);
                        else attachPathChip(result.path);
                    } else if (result.status === 'limit') {
                        showNotice(t('attach.dropLimit', { n: MAX_DROPPED_FILES }));
                    } else if (result.status === 'invalid') {
                        invalid++;
                    }
                }
                if (invalid > 0) showError(t('mention.dropInvalid'));
            }
            break;
        case 'error':
            // A failed dispatch (e.g. corrupt session file) may mean the frame
            // a pending replace-marker waits for never arrives; drop it so a
            // later unrelated frame can't yank the view to the bottom.
            historyReplacePending = null;
            showError(msg.message);
            break;
    }
}

function handleConfirmResult(action: string, confirmed: boolean, payload?: any): void {
    if (!confirmed) return;
    switch (action) {
        case 'restoreCheckpoint':
            if (payload?.messageIndex !== undefined) {
                historyReplacePending = { from: state.sessionId, rewrite: true };
                vscode.postMessage({ type: 'restoreCheckpoint', messageIndex: payload.messageIndex });
            }
            break;
        case 'redoCheckpoint':
            historyReplacePending = { from: state.sessionId, rewrite: true };
            vscode.postMessage({ type: 'redoCheckpoint' });
            break;
    }
}

// Set when the webview initiates something that replaces the whole message
// history (load/restore/redo/startup getState): the resolving stateSync must
// land the view on the newest message. "load" resolves on a different session
// id only — a same-id frame may be an interim streaming frame, and scrolling
// it would yank the user; checkpoint rewrites and the startup getState never
// change the session, so they resolve on the first messages frame.
let historyReplacePending: { from: string | undefined; rewrite: boolean; preserveScroll?: boolean } | null = null;

// Turn currently being edited in the composer; null when not editing.
let editingTurn: number | null = null;

// Per-session recall history for the composer (Up/Down arrows browse it).
const messageHistories = new Map<string, string[]>();
const MAX_MESSAGE_HISTORY = 100;
// Index into the recalled list while browsing; -1 = composer shows the draft.
let historyCursor = -1;
// The draft saved when browsing started; restored when arrowing past the end.
let historyDraft = '';

function currentHistory(): string[] {
    const id = state.sessionId ?? '';
    let list = messageHistories.get(id);
    if (!list) {
        list = [];
        messageHistories.set(id, list);
    }
    return list;
}

function rememberMessage(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const list = currentHistory();
    if (list[list.length - 1] === trimmed) return;
    list.push(trimmed);
    if (list.length > MAX_MESSAGE_HISTORY) {
        list.splice(0, list.length - MAX_MESSAGE_HISTORY);
    }
}

function autosizeInput(input: HTMLTextAreaElement): void {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 200) + 'px';
}

/** True when the caret sits on the textarea's first *visual* row.
 *  Soft-wrapped lines count: a long first line that wraps into two rows is
 *  still one logical line, and Up must move the caret inside it rather than
 *  swap the draft for a history entry. */
function caretOnFirstVisualRow(textarea: HTMLTextAreaElement): boolean {
    const caret = textarea.selectionStart ?? 0;
    const before = textarea.value.slice(0, caret);
    if (before.includes('\n')) return false; // later logical line
    if (caret === 0) return true; // start of the field is always row 0
    return caretSharesEdgeRow(textarea, caret, 'start');
}

/** True when the caret sits on the textarea's last visual row (mirror of
 *  caretOnFirstVisualRow for Down-arrow history exit). */
function caretOnLastVisualRow(textarea: HTMLTextAreaElement): boolean {
    const caret = textarea.selectionStart ?? 0;
    const after = textarea.value.slice(caret);
    if (after.includes('\n')) return false; // earlier logical line
    if (caret === textarea.value.length) return true; // end is always the last row
    return caretSharesEdgeRow(textarea, caret, 'end');
}

/** Visual-row measurement: a mirror div replicates the textarea's text
 *  layout (fonts, wrapping width), a zero-width marker sits at the caret
 *  inside its logical line, and the marker's offsetTop decides the row.
 *  In test DOMs without layout everything measures as one row, which
 *  degrades to the plain logical-line behavior. */
function caretSharesEdgeRow(textarea: HTMLTextAreaElement, caret: number, edge: 'start' | 'end'): boolean {
    const value = textarea.value;
    const lineStart = value.lastIndexOf('\n', caret - 1) + 1;
    let lineEnd = value.indexOf('\n', caret);
    if (lineEnd === -1) lineEnd = value.length;
    const offsetInLine = caret - lineStart;

    const computed = getComputedStyle(textarea);
    const mirror = document.createElement('div');
    const style = mirror.style;
    style.position = 'absolute';
    style.visibility = 'hidden';
    style.pointerEvents = 'none';
    style.boxSizing = 'content-box';
    style.whiteSpace = 'pre-wrap';
    style.overflowWrap = computed.getPropertyValue('overflow-wrap') || 'break-word';
    style.wordBreak = computed.getPropertyValue('word-break');
    for (const prop of ['font-family', 'font-size', 'font-style', 'font-weight', 'font-variant', 'letter-spacing', 'word-spacing', 'text-indent', 'text-transform', 'line-height', 'tab-size'] as const) {
        style.setProperty(prop, computed.getPropertyValue(prop));
    }
    const paddingL = parseFloat(computed.getPropertyValue('padding-left')) || 0;
    const paddingR = parseFloat(computed.getPropertyValue('padding-right')) || 0;
    // clientWidth is the padding box (borders and scrollbar excluded); the
    // mirror replicates the content box only.
    style.width = Math.max(textarea.clientWidth - paddingL - paddingR, 0) + 'px';

    const lineText = value.slice(lineStart, lineEnd);
    const probe = document.createElement('span');
    probe.textContent = '​';
    const marker = document.createElement('span');
    marker.textContent = '​';
    mirror.append(probe, document.createTextNode(lineText.slice(0, offsetInLine)), marker, document.createTextNode(lineText.slice(offsetInLine)));
    document.body.appendChild(mirror);
    try {
        const rowHeight = parseFloat(computed.getPropertyValue('line-height')) || marker.offsetHeight || 16;
        if (edge === 'start') return Math.abs(marker.offsetTop - probe.offsetTop) < rowHeight / 2;
        // Last row: the mirror's bottom edge is within one row of the marker.
        return mirror.offsetHeight - marker.offsetTop <= rowHeight * 1.5;
    } finally {
        mirror.remove();
    }
}

function applyStateSync(s: SerializedAgentState): void {
    state.extensionUi = s.extensionUi;
    state.runOutcome = s.runOutcome;
    const prevTab = state.activeTabId;
    const prevSession = state.sessionId;
    const previousDraft = document.querySelector<HTMLTextAreaElement>('#input')?.value;
    // Unchanged message lists are omitted from the frame (T16); keep ours.
    state.messages = s.messages ?? state.messages;
    state.isStreaming = s.isStreaming;
    state.model = s.model;
    state.thinkingLevel = s.thinkingLevel;
    state.tools = s.tools ?? [];
    state.sessionId = s.sessionId;
    state.sessionName = s.sessionName;
    state.contextUsage = s.contextUsage;
    state.fileChanges = s.fileChanges ?? [];
    state.rollbackPoint = s.rollbackPoint ?? null;
    state.checkpointNav = s.checkpointNav;
    state.readOnlyTools = new Set(s.readOnlyTools ?? []);
    state.tabs = s.tabs ?? [];
    state.activeTabId = s.activeTabId ?? '';
    state.streamingText = s.streamingText ?? '';
    state.streamingThinking = s.streamingThinking ?? '';
    state.isThinking = s.isThinking ?? false;
    state.thinkingStartTime = s.thinkingStartTime ?? 0;
    state.streamingThinkingDuration = s.streamingThinkingDuration ?? 0;
    state.queuedMessages = s.queuedMessages ?? [];
    state.compactionPrompt = s.compactionPrompt ?? null;
    state.compactionBusy = s.compactionInFlight === true;
    state.supportsImages = s.supportsImages ?? false;
    state.occupancy = s.occupancy ?? null;
    state.cacheWarmingStatus = s.cacheWarmingStatus;
    state.cacheWarmingDecision = s.cacheWarmingDecision;
    if (!state.supportsImages && state.pendingImages.length > 0) {
        // The model can switch under attached images; drop them rather than
        // delivering to a text-only model.
        state.pendingImages = [];
        updateImageChips();
    }
    const tabSwitched = prevTab !== state.activeTabId;
    if (!tabSwitched && prevSession !== state.sessionId) {
        imageReadGeneration++;
        dropPendingRequestIds.clear();
        // The user jumped to another session (list click, tree navigation,
        // /resume): land on the conversation, not on the browser panel.
        // Close the whole session panel (tree or list) — the old behavior of
        // re-opening the session list kept the full-height panel in the way.
        const wasPanelOpen = treeOpen || document.getElementById('session-panel') !== null;
        collapsedTreeEntries.clear();
        treeOpen = false;
        treeEntries = [];
        treeQuery = '';
        document.getElementById('tree-panel')?.remove();
        if (wasPanelOpen) document.getElementById('session-panel')?.remove();
    }

    // Transient cards live in the per-tab streaming area; they are wiped on a
    // tab switch and must not resurrect on a later langChanged.
    if (tabSwitched) {
        imageReadGeneration++;
        sessionSearchRequestId++;
        collapsedTreeEntries.clear();
        if (prevTab && previousDraft !== undefined) composerDrafts.set(prevTab, previousDraft);
        treeOpen = false;
        treeEntries = [];
        state.pendingApprovals = [];
        state.applyPreviews = [];
        state.compactionBusy = false;
        state.pendingImages = [];
        state.pendingAttachments = [];
        state.mentions = [];
        // A quote marks text in THIS tab's transcript; it must not ride a
        // prompt for a different conversation.
        state.quotedSelection = null;
        clearTranscriptMark();
        if (quoteCaptureTimer !== undefined) clearTimeout(quoteCaptureTimer);
        updateQuoteChip();
        hideMentionMenu();
        dropPendingRequestIds.clear();
        cancelEditMode({ keepDraft: true });
    }

    if (tabSwitched || !skeletonBuilt) {
        render();
        if (tabSwitched) {
            const input = document.querySelector<HTMLTextAreaElement>('#input');
            if (input) { input.value = composerDrafts.get(state.activeTabId) ?? ''; input.dispatchEvent(new Event('input')); }
        }
        // Only a frame that actually carries the history can satisfy a
        // pending replace — a message-less tab frame (resolve-time read-mode
        // snapshots and T16-omitted unchanged messages both produce one) must
        // not consume it, or the full frame behind it lands unscrolled at the
        // top.
        if (s.messages !== undefined) historyReplacePending = null;
        holdAutoScroll = false;
        userHasScrolled = false;
        scrollToBottom(true);
        updateScrollButton();
    } else {
        updateTabs();
        renderStreamingContent();
        updateMessages();
        if (historyReplacePending && s.messages !== undefined) {
            const { from, rewrite, preserveScroll } = historyReplacePending;
            if (rewrite || s.sessionId !== from) {
                historyReplacePending = null;
                // A completed history rewrite (tree jump, checkpoint restore,
                // replay) must land on the conversation. Tree jumps rewrite
                // in place and keep the same sessionId, so the session-change
                // branch above never runs — close the full-height panel here
                // instead of leaving it over the rewritten history.
                treeOpen = false;
                document.getElementById('tree-panel')?.remove();
                document.getElementById('session-panel')?.remove();
                if (!preserveScroll) {
                    holdAutoScroll = false;
                    userHasScrolled = false;
                    scrollToBottom(true);
                    updateScrollButton();
                }
            }
        }
        updateInputArea();
        updateChangedFiles();
        updateQueuedMessageBanner();
        updateCompactionBanner();
        updateImageChips();
        updateOccupancyBanner();
        if (state.isStreaming) {
            ensurePreparingPlaceholder();
        }
        updateScrollButton();
    }
    if (s.pendingApprovals) {
        const pendingIds = new Set(s.pendingApprovals.map(p => p.toolCallId));
        for (const pending of [...state.pendingApprovals]) {
            if (!pendingIds.has(pending.toolCallId)) removeToolApprovalCard(pending.toolCallId);
        }
        for (const pending of s.pendingApprovals) renderToolApprovalCard(pending);
    }
    updateNativeUi();
}

function handleAgentEvent(event: any): void {
    switch (event.type) {
        case 'message_update':
            if (event.assistantMessageEvent) {
                handleStreamingDelta(event.assistantMessageEvent);
            }
            break;
        case 'agent_start':
            state.isStreaming = true;
            state.streamingText = '';
            state.streamingThinking = '';
            state.isThinking = false;
            updateInputArea();
            clearStreamingRegion();
            showPreparingPlaceholder();
            break;
        case 'agent_end':
            if (event.willRetry) {
                // SDK will retry — keep streaming UI active
                break;
            }
            // Don't clear isStreaming yet — wait for agent_settled
            clearStreamingState();
            clearStreamingRegion();
            break;
        case 'message_start':
            if (event.message?.role === 'assistant') {
                // One live bubble per assistant message (CLI parity): the
                // previous message's text must not bleed into this one.
                clearStreamingState();
                resetStreamingBubble();
            }
            break;
        case 'message_end':
            if (event.message?.role === 'assistant') {
                // The finished message is now history — the live bubble stands
                // down so the answer isn't rendered twice.
                clearStreamingState();
                resetStreamingBubble();
            }
            break;
        case 'auto_retry_start':
            showRetryPlaceholder(event.attempt, event.maxAttempts, event.delayMs, event.errorMessage);
            break;
        case 'auto_retry_end':
            removeRetryPlaceholder();
            break;
        case 'agent_settled':
            state.runOutcome = getRunOutcome(event.aborted === true, state.messages);
            updateNativeUi();
            state.isStreaming = false;
            clearStreamingState();
            removeRetryPlaceholder();
            clearStreamingRegion();
            // Re-render the tree in its settled form: user heads (the "Me"
            // chip / uploaded avatar) are streaming-gated, and without this
            // they would stay hidden until some later stateSync lands. The
            // settled stateSync push covers the normal path; this guards the
            // push-ordering race where the event arrives last.
            void updateMessages();
            updateInputArea();
            break;
        case 'tool_execution_start':
            removePreparingPlaceholder();
            renderToolStart(event);
            break;
        case 'tool_execution_update':
            renderToolUpdate(event);
            break;
        case 'tool_execution_end':
            renderToolEnd(event);
            showPreparingPlaceholder();
            break;
    }
}

function handleStreamingDelta(ae: any): void {
    switch (ae.type) {
        case 'thinking_start':
            state.isThinking = true;
            state.streamingThinking = '';
            state.thinkingStartTime = Date.now();
            state.streamingThinkingDuration = 0;
            break;
        case 'thinking_delta':
            state.streamingThinking += ae.delta ?? '';
            break;
        case 'thinking_end':
            state.isThinking = false;
            if (state.thinkingStartTime > 0) {
                state.streamingThinkingDuration = Math.round((Date.now() - state.thinkingStartTime) / 1000);
            }
            break;
        case 'text_start':
            break;
        case 'text_delta':
            state.streamingText += ae.delta ?? '';
            break;
        case 'text_end':
            break;
    }
    scheduleStreamingRender();
}

// ── Streaming render pipeline ──

// Deltas can arrive faster than frames — coalesce to one render per frame.
let streamRenderQueued = false;

function scheduleStreamingRender(): void {
    if (streamRenderQueued) return;
    streamRenderQueued = true;
    requestAnimationFrame(() => {
        streamRenderQueued = false;
        renderStreamingContent();
    });
}

// ── Rendering ──

let skeletonBuilt = false;

/** Latest uploaded Pi avatar URL (webview URI), pushed by the host. The
 *  streaming rail marker is a CSS pseudo-element — not a DOM node — so the
 *  uploaded image cannot go through applyAvatarImage; instead it is swapped
 *  in via the --stream-av custom property + .av-image class on the streaming
 *  container. Settled turns keep using buildTurnMarker. */
let piAvatarUrl: string | undefined;

/** Apply the uploaded Pi avatar to a streaming container, or restore the
 *  default π glyph when none is set. Idempotent; safe on a missing node. */
function applyStreamingAvatar(container: HTMLElement | null): void {
    if (!container) return;
    if (piAvatarUrl) {
        container.style.setProperty('--stream-av', `url("${piAvatarUrl.replace(/["\\]/g, '')}")`);
        container.classList.add('av-image');
    } else {
        container.style.removeProperty('--stream-av');
        container.classList.remove('av-image');
    }
}

function render(): void {
    const app = document.getElementById('app')!;
    app.innerHTML = '';
    skeletonBuilt = false;
    historyCursor = -1;

    // Header: brand row (mark + name + tabs) + rail row (status chip + actions)
    const header = el('div', 'header');
    const brandRow = el('div', 'brand-row');
    const brand = el('div', 'brand');
    brand.innerHTML = `<span class="brand-mark">&pi;</span><span class="brand-name">${escHtml(t('welcome.title'))}</span>`;
    brandRow.appendChild(brand);
    const tabStrip = el('div', 'tab-strip');
    brandRow.appendChild(tabStrip);
    header.appendChild(brandRow);
    const railRow = el('div', 'rail-row');
    const statusChip = el('span', 'status-chip');
    statusChip.id = 'status-chip';
    statusChip.innerHTML = '<span class="status-dot"></span><span class="status-label"></span>';
    railRow.appendChild(statusChip);
    const headerActions = el('div', 'header-right');
    headerActions.innerHTML = `
        <button class="icon-btn" id="btn-focus-view" title="${escAttr(t('focus.toggle'))}" aria-label="${escAttr(t('focus.toggle'))}" aria-pressed="${focusView}">
            <span class="codicon codicon-eye"></span>
        </button>
        <button class="icon-btn" id="btn-new-tab" title="${escHtml(t('header.newAgent'))}" aria-label="${escAttr(t('header.newAgent'))}">
            <span class="codicon codicon-add"></span>
        </button>
        <button class="icon-btn" id="btn-sessions" title="${escHtml(t('header.sessions'))}" aria-label="${escAttr(t('header.sessions'))}">
            <span class="codicon codicon-list-unordered"></span>
        </button>
        <button class="icon-btn" id="btn-settings" title="${escHtml(t('header.settings'))}" aria-label="${escAttr(t('header.settings'))}">
            <span class="codicon codicon-gear"></span>
        </button>
    `;
    railRow.appendChild(headerActions);
    header.appendChild(railRow);
    app.appendChild(header);

    // Messages container (persistent, children managed by updateMessages)
    const messagesContainer = el('div', 'messages');
    messagesContainer.id = 'messages';
    // The live region is the streaming bubble, not the transcript: rebuilding
    // the message tree per turn would re-announce the whole history. aria-busy
    // is toggled with the run so the answer is spoken when it settles rather
    // than on every token.
    messagesContainer.setAttribute('role', 'log');
    messagesContainer.setAttribute('aria-live', 'off');
    messagesContainer.setAttribute('aria-label', t('welcome.title'));
    const streamingContainer = el('div', 'streaming-message message-group-assistant');
    streamingContainer.id = 'streaming-message';
    streamingContainer.setAttribute('role', 'status');
    streamingContainer.setAttribute('aria-live', 'polite');
    streamingContainer.setAttribute('aria-atomic', 'false');
    streamingContainer.setAttribute('aria-busy', String(state.isStreaming));
    applyStreamingAvatar(streamingContainer); // render() rebuilds the shell; keep the avatar on the fresh container
    messagesContainer.appendChild(streamingContainer);
    const spacer = el('div', 'messages-spacer');
    messagesContainer.appendChild(spacer);
    app.appendChild(messagesContainer);

    // Scroll-to-bottom button (static)
    const scrollWrap = el('div', 'scroll-btn-wrap');
    const scrollBtn = el('button', 'scroll-bottom-btn');
    scrollBtn.id = 'btn-scroll-bottom';
    scrollBtn.title = t('header.scrollToBottom');
    scrollBtn.innerHTML = '<span class="codicon codicon-chevron-down"></span>';
    scrollWrap.appendChild(scrollBtn);
    app.appendChild(scrollWrap);

    // Input container: changed-files slot + occupancy banner + compaction banner + queued section + slash menu + input-area (persistent textarea) + footer
    const inputContainer = el('div', 'input-container');
    const occupancyBanner = el('div', 'compaction-banner occupancy-banner');
    occupancyBanner.id = 'occupancy-banner';
    occupancyBanner.style.display = 'none';
    inputContainer.appendChild(occupancyBanner);
    const editBanner = el('div', 'edit-banner');
    editBanner.id = 'edit-banner';
    editBanner.style.display = 'none';
    inputContainer.appendChild(editBanner);
    const compactionBanner = el('div', 'compaction-banner');
    compactionBanner.id = 'compaction-banner';
    compactionBanner.style.display = 'none';
    inputContainer.appendChild(compactionBanner);
    const queuedSection = document.createElement('details');
    queuedSection.className = 'queued-section';
    queuedSection.id = 'queued-section';
    queuedSection.style.display = 'none';
    // The user's expand/collapse choice lasts for the current queue only.
    queuedSection.addEventListener('toggle', () => { queueUserOpen = queuedSection.open; });
    inputContainer.appendChild(queuedSection);
    const slashMenu = el('div', 'slash-menu');
    slashMenu.id = 'slash-menu';
    slashMenu.style.display = 'none';
    inputContainer.appendChild(slashMenu);
    const mentionMenu = el('div', 'mention-menu');
    mentionMenu.id = 'mention-menu';
    mentionMenu.style.display = 'none';
    inputContainer.appendChild(mentionMenu);
    const editorChip = el('div', 'selection-chip');
    editorChip.id = 'editor-file-chip';
    editorChip.style.display = 'none';
    inputContainer.appendChild(editorChip);
    const selectionChip = el('div', 'selection-chip');
    selectionChip.id = 'selection-chip';
    selectionChip.style.display = 'none';
    inputContainer.appendChild(selectionChip);
    const quoteChip = el('div', 'selection-chip quote-chip');
    quoteChip.id = 'quote-chip';
    quoteChip.style.display = 'none';
    inputContainer.appendChild(quoteChip);
    const imageChips = el('div', 'image-chips');
    imageChips.id = 'image-chips';
    imageChips.style.display = 'none';
    inputContainer.appendChild(imageChips);
    const attachChips = el('div', 'attach-chips');
    attachChips.id = 'attach-chips';
    attachChips.style.display = 'none';
    inputContainer.appendChild(attachChips);
    const area = el('div', 'input-area');
    area.innerHTML = `<textarea id="input" placeholder="${escHtml(t('input.ask'))}" rows="1"></textarea>`;
    inputContainer.appendChild(area);
    const footer = el('div', 'input-footer cstrip');
    inputContainer.appendChild(footer);
    app.appendChild(inputContainer);

    // Bind stable event listeners (these elements persist for the lifetime of the skeleton)
    bindStableEvents();
    bindScrollListener();
    updateEditBanner();
    scrollBtn.addEventListener('click', () => {
        holdAutoScroll = false;
        userHasScrolled = false;
        scrollToBottomAnimated();
        updateScrollButton();
    });

    skeletonBuilt = true;

    // Populate all dynamic sections
    updateTabs();
    updateStatusChip();
    updateMessages(true);
    updateInputArea();
    updateChangedFiles();
    updateCompactionBanner();
    updateSelectionChip();
    updateEditorFileChip();
    updateImageChips();
    updateOccupancyBanner();
    if (treeOpen) renderSessionTree();
    updateNativeUi();
    scrollToBottom();
}

// ── Composer key behavior (pi-agent.sendKey / pi-agent.followUpDelivery) ──
let sendKey: ComposerSendMode = 'enter';
let followUpDelivery: FollowUpDelivery = 'steer';

/** Whether this Enter press sends the draft. In "enter" mode it always does;
 *  in "modEnter" only with Ctrl/Cmd; in "smart" mode Enter sends a one-line
 *  draft and the modifier is what sends once the draft has several lines. */
function enterSends(mod: boolean): boolean {
    if (sendKey === 'modEnter') return mod;
    if (sendKey === 'smart') return mod || !(composerText().includes('\n'));
    return true;
}

function composerText(): string {
    return (document.getElementById('input') as HTMLTextAreaElement | null)?.value ?? '';
}

// ── Empty-session starters ─────────────────────────────────────────────
// The welcome screen offers one-click starts derived from live editor state
// (active file, selection). The builders live in render/messages.ts; this is
// the state read, the click, and the in-place refresh when that state moves.

function welcomeStarters(): WelcomeStarters {
    // The chip shows the file name; the prompt (runStarter) carries the full path.
    const label = editorFileDisplayPath ?? editorFilePath;
    return {
        fileLabel: label ? (label.split('/').pop() || label) : undefined,
        hasSelection: state.selection != null,
    };
}

/** A click sends at once: like the suggestion chips of Copilot / ChatGPT, a
 *  starter is a request, not a template. The file starter names the path the
 *  same quoted way the composer's "add current file" chip does. */
function runStarter(kind: string): void {
    const input = document.getElementById('input') as HTMLTextAreaElement | null;
    if (!input || input.disabled) return;
    const quotedFile = editorFilePath ? `"${editorFilePath.replace(/"/g, '\\"')}"` : undefined;
    let prompt: string | undefined;
    if (kind === 'explainFile' && quotedFile) {
        prompt = `${t('welcome.start.explainFile.prompt')}\n\n${quotedFile}`;
    } else if (kind === 'useSelection') {
        // Plain text on purpose: the host attaches the editor selection to a
        // mention-free prompt (Copilot-style, one shot).
        prompt = t('welcome.start.useSelection.prompt');
    } else if (kind === 'findTodos') {
        prompt = t('welcome.start.findTodos.prompt');
    } else if (kind === 'overview') {
        prompt = t('welcome.start.overview.prompt');
    }
    if (!prompt) return;
    // A starter is a one-click start for an *empty* composer. With a draft (or
    // pending attachments) already in it, sending would replace the user's
    // words and ship their attachments unasked: add to the draft instead.
    const hasDraft = input.value.trim() !== '' || state.pendingImages.length > 0 || state.pendingAttachments.length > 0;
    if (hasDraft) {
        insertComposerText(prompt);
        return;
    }
    input.value = prompt;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    sendMessage();
}

function bindWelcomeStarters(root: ParentNode = document): void {
    root.querySelectorAll<HTMLElement>('.w-starter').forEach((btn) => {
        btn.addEventListener('click', () => runStarter(btn.dataset.starter ?? ''));
    });
}

/** The editor file / selection changed while the welcome screen is up: swap
 *  the starter group only, and only when the offered set actually changed. */
function refreshWelcomeStarters(): void {
    const host = document.querySelector<HTMLElement>('.welcome .w-starters');
    if (!host) return;
    const next = buildWelcomeStarters(welcomeStarters());
    if (next.dataset.key === host.dataset.key) return;
    host.replaceWith(next);
    bindWelcomeStarters(next);
}

// ── Message tree render input tracking ──
// updateMessages() rebuilds the whole tree, which destroys the user's text
// selection mid-drag and any hover/flash state on the old nodes. Idle
// stateSync frames (context usage, session name, queue cosmetics…) carry no
// tree-visible change, so the rebuild is skipped unless one of the tree's
// inputs actually moved. Explicit re-renders (render(), avatarChanged) pass
// force=true.

interface TreeInputs {
    messages: any[];
    isStreaming: boolean;
    rollbackPoint: number | null;
    fileChangesCount: number;
    approvalTracesSize: number;
    imageCacheVersion: number;
}

let lastTreeInputs: TreeInputs | undefined;

/** In compact view, keep each tool result accessible behind a disclosure. */
function foldActivity(node: HTMLElement): HTMLDetailsElement {
    const details = document.createElement('details');
    details.className = 'focus-activity';
    const summary = document.createElement('summary');
    summary.textContent = t('focus.activity');
    details.append(summary, node);
    return details;
}

function currentTreeInputs(): TreeInputs {
    return {
        messages: state.messages,
        isStreaming: state.isStreaming,
        rollbackPoint: state.rollbackPoint,
        fileChangesCount: state.fileChanges.length,
        approvalTracesSize: state.approvalTraces.size,
        imageCacheVersion: state.imageCacheVersion,
    };
}

function treeInputsChanged(next: TreeInputs): boolean {
    const last = lastTreeInputs;
    if (!last) return true;
    // Reference identity for messages is the T16 contract: the host ships a
    // fresh array whenever the history changed and omits the field (keeping
    // our previous reference) when it did not. The remaining inputs are
    // mutated in place on the webview side (fileChanges entries, approval
    // traces, image cache), so they fall back to cardinality checks; the
    // events that mutate them always land alongside a new messages array.
    return last.messages !== next.messages
        || last.isStreaming !== next.isStreaming
        || last.rollbackPoint !== next.rollbackPoint
        || last.fileChangesCount !== next.fileChangesCount
        || last.approvalTracesSize !== next.approvalTracesSize
        || last.imageCacheVersion !== next.imageCacheVersion;
}

async function updateMessages(force = false): Promise<void> {
    const inputs = currentTreeInputs();
    if (!force && !treeInputsChanged(inputs)) return;
    lastTreeInputs = inputs;
    // First call loads the markdown chunk; later calls resolve immediately.
    // A frame that cannot load the engine falls back to plain-escaped message
    // rendering rather than stalling the whole conversation view.
    try {
        await prepareMarkdown();
    } catch (err) {
        console.error('[pi-vscode] markdown engine failed to load:', err);
    }

    // Re-query after the await: a concurrent render() may have replaced the
    // tree while we waited, so pre-await references can be stale. The await
    // can also outlive the DOM: when a test host tears down its environment
    // between dispatch and resume, `document` is gone — bail instead of
    // throwing an unhandled rejection. A real webview always has a document.
    if (typeof document === 'undefined') return;
    const container = document.getElementById('messages');
    if (!container) return;

    const streamingEl = document.getElementById('streaming-message');
    const savedScrollTop = userHasScrolled ? container.scrollTop : null;

    // Remove all children before #streaming-message (the message nodes)
    while (container.firstChild && container.firstChild !== streamingEl) {
        container.removeChild(container.firstChild);
    }

    resetCodeBlockIds();

    const nodes = buildMessageTree({
        messages: state.messages,
        isStreaming: state.isStreaming,
        fileChanges: state.fileChanges,
        imageCache: state.imageCache,
        rollbackPoint: state.rollbackPoint,
        approvalTraces: state.approvalTraces,
        readOnlyTools: state.readOnlyTools,
        welcome: welcomeStarters(),
    });
    for (const node of nodes) {
        container.insertBefore(focusView && node.classList.contains('tool-card-wrapper') ? foldActivity(node) : node, streamingEl!);
    }
    if (savedScrollTop !== null) container.scrollTop = savedScrollTop;

    bindWelcomeStarters();
    bindCopyButtons();
    bindCodeBlockActions();
    bindMessageCopyButtons();
    bindCheckpointButtons();
    bindMessageActionButtons();
    bindRedoButtons();
    bindDiffButtons();
    bindHunkApplyButtons();
    bindToolClickable();

    // The first content render happens asynchronously (after the markdown
    // chunk resolves), so the caller's own scrollToBottom may have run against
    // an empty container. Take the scroll here when the user hasn't claimed it.
    if (!userHasScrolled) {
        scrollToBottom();
        updateScrollButton();
    }
}

function updateTabs(): void {
    const tabStrip = document.querySelector('.tab-strip');
    if (!tabStrip) return;
    tabStrip.innerHTML = '';

    for (const tab of state.tabs) {
        const tabEl = el('div', `tab${tab.isActive ? ' tab-active' : ''}${tab.isStreaming ? ' tab-streaming' : ''}${tab.needsAttention && !tab.isActive ? ' tab-attention' : ''}`);
        tabEl.dataset.tabId = tab.id;

        const icon = el('span', 'tab-icon');
        if (tab.isStreaming) {
            icon.innerHTML = '<span class="tab-spinner"></span>';
        } else if (tab.needsAttention && !tab.isActive) {
            // A dialog, approval or compaction prompt waits on this background
            // tab — the amber marker VS Code's Agents window uses for the same.
            icon.innerHTML = '<span class="codicon codicon-bell-dot codicon-sm"></span>';
            tabEl.title = t('header.tabNeedsAttention');
        } else if (tab.hasNotification) {
            icon.innerHTML = `<span class="codicon codicon-bell codicon-sm"></span>`;
        } else {
            icon.innerHTML = `<span class="codicon codicon-comment codicon-sm"></span>`;
        }

        const name = el('span', 'tab-name');
        // No JS truncation: .tab-name ellipsizes at the CSS max-width, and the
        // full name already lives in the title tooltip.
        name.textContent = tab.name;
        name.title = tab.name;

        tabEl.appendChild(icon);
        tabEl.appendChild(name);

        if (state.tabs.length > 1) {
            const closeBtn = el('button', 'tab-close');
            closeBtn.innerHTML = '<span class="codicon codicon-close"></span>';
            closeBtn.title = t('header.closeTab');
            closeBtn.dataset.tabId = tab.id;
            tabEl.appendChild(closeBtn);
        }

        tabStrip.appendChild(tabEl);
    }

    bindTabEvents();
    fitTabs();
}

/** A narrow side bar cannot show every session tab with a readable label.
 *  Keep the active tab and as many others as fit, and fold the rest behind a
 *  "+N" button that lists them (the browser tab-search affordance). Re-run on
 *  resize because "fits" is a width. */
function fitTabs(): void {
    const strip = document.querySelector<HTMLElement>('.tab-strip');
    if (!strip) return;
    closeTabOverflowMenu();
    strip.querySelector('.tab-overflow')?.remove();
    const tabs = Array.from(strip.querySelectorAll<HTMLElement>('.tab'));
    for (const tab of tabs) tab.hidden = false;
    if (tabs.length < 2 || strip.clientWidth === 0) return; // no layout engine (tests): nothing to fit
    if (strip.scrollWidth <= strip.clientWidth + 1) return;

    const reserve = 44; // room for the "+N" button
    let hidden = 0;
    for (const tab of [...tabs].reverse()) {
        if (tab.classList.contains('tab-active')) continue;
        if (tabs.length - hidden <= 1) break; // never fold every tab away
        tab.hidden = true;
        hidden++;
        if (strip.scrollWidth <= strip.clientWidth - reserve) break;
    }
    if (hidden === 0) return;

    const more = el('button', 'tab-overflow tab') as HTMLButtonElement;
    more.type = 'button';
    more.innerHTML = `<span class="codicon codicon-ellipsis" aria-hidden="true"></span><span class="tab-overflow-count">${hidden}</span>`;
    more.title = t('header.moreTabs', { n: hidden });
    more.setAttribute('aria-label', more.title);
    more.setAttribute('aria-haspopup', 'menu');
    more.addEventListener('click', (e) => {
        e.stopPropagation();
        openTabOverflowMenu(more, tabs.filter((tab) => tab.hidden));
    });
    strip.appendChild(more);
    strip.querySelector('.tab-active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

let closeTabOverflowMenu = (): void => {};

/** Lists the folded tabs under the "+N" button. Appended to #app rather than
 *  the strip, whose horizontal scrolling would clip a dropdown. */
function openTabOverflowMenu(anchor: HTMLElement, tabs: HTMLElement[]): void {
    closeTabOverflowMenu();
    if (tabs.length === 0) return;
    const app = document.getElementById('app');
    if (!app) return;
    const menu = el('div', 'tab-overflow-menu');
    menu.setAttribute('role', 'menu');
    for (const tab of tabs) {
        const item = el('button', 'tab-overflow-item') as HTMLButtonElement;
        item.type = 'button';
        item.setAttribute('role', 'menuitem');
        const name = tab.querySelector('.tab-name')?.textContent ?? '';
        item.innerHTML = `<span class="tab-icon">${tab.querySelector('.tab-icon')?.innerHTML ?? ''}</span><span class="tab-name">${escHtml(name)}</span>`;
        const tabId = tab.dataset.tabId ?? '';
        item.addEventListener('click', () => {
            closeTabOverflowMenu();
            vscode.postMessage({ type: 'switchTab', tabId });
        });
        menu.appendChild(item);
    }
    app.appendChild(menu);
    const rect = anchor.getBoundingClientRect();
    const appRect = app.getBoundingClientRect();
    menu.style.top = `${rect.bottom - appRect.top + 4}px`;
    menu.style.right = `${Math.max(0, appRect.right - rect.right)}px`;
    const onKey = (e: KeyboardEvent): void => {
        if (e.key === 'Escape') { e.stopPropagation(); closeTabOverflowMenu(); anchor.focus(); }
    };
    const onPointer = (e: MouseEvent): void => {
        if (menu.contains(e.target as Node) || anchor.contains(e.target as Node)) return;
        closeTabOverflowMenu();
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onPointer, true);
    menu.addEventListener('focusout', () => {
        // Leaving the menu dismisses it, like a native dropdown.
        queueMicrotask(() => {
            if (!menu.contains(document.activeElement) && !anchor.contains(document.activeElement)) closeTabOverflowMenu();
        });
    });
    closeTabOverflowMenu = (): void => {
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('mousedown', onPointer, true);
        menu.remove();
    };
    menu.querySelector<HTMLElement>('.tab-overflow-item')?.focus();
}

function updateStatusChip(): void {
    const chip = document.getElementById('status-chip');
    if (!chip) return;
    const cfg = state.config;
    const ok = cfg?.status === 'ok';
    chip.classList.toggle('status-ok', ok);
    // "Ready" is the non-event; only a missing/partial config deserves a
    // permanent chip once the view title bar carries the panel's name.
    chip.classList.toggle('status-issue', cfg !== undefined && !ok);
    const label = chip.querySelector('.status-label');
    if (!label) return;
    if (!cfg) {
        label.textContent = '';
        chip.title = t('config.discovering');
        return;
    }
    const statusText =
        cfg.status === 'ok' ? t('header.ready') :
        cfg.status === 'not-found' ? t('config.notFoundShort') :
        t('config.partialShort');
    label.textContent = statusText;
    chip.title = t('header.readyTitle', { providers: cfg.providers.length, models: cfg.models.length });
}

/** Footer chip for Pi's cache warmer (SDK 0.86+): state label, plus the
 *  estimated per-refresh saving while a refresh is in flight. */
function buildWarmChipHtml(): string {
    const status = state.cacheWarmingStatus;
    if (!status) return '';
    const decision = state.cacheWarmingDecision;
    let label: string;
    let title: string;
    switch (status.state) {
        case 'refreshing':
            label = t('warm.state.refreshing');
            title = decision?.economicsAvailable && decision.expectedSavings != null
                ? t('warm.savings', { amount: formatUsd(decision.expectedSavings) })
                : label;
            break;
        case 'scheduled':
            label = t('warm.state.scheduled');
            title = status.nextWarmAt
                ? t('warm.scheduledAt', { time: new Date(status.nextWarmAt).toLocaleTimeString() })
                : label;
            break;
        default:
            // Idle warmer renders nothing: the "warm off" pill is pure noise
            // in the footer's narrowest slot and crowded the transport buttons.
            return '';
    }
    return `<span class="warm-chip${status.state === 'refreshing' ? ' warm-chip-active' : ''}" title="${escAttr(title)}">${escHtml(label)}</span>`;
}

function formatUsd(value: number): string {
    return `$${value.toFixed(2)}`;
}

// Footer state that actually changes its markup. Every stateSync used to
// rewrite the whole strip (and rebind its buttons) even when nothing moved,
// which also clobbered a queued-message edit in progress.
let lastFooterKey = '';
/** The footer element the cached key describes. render() rebuilds the shell,
 *  so a new element always forces a fresh paint even when the state matches. */
let lastFooterEl: Element | null = null;

function updateInputArea(): void {
    const input = document.getElementById('input') as HTMLTextAreaElement | null;
    const readOnly = isSessionReadOnly();
    {
        const inputHint = readOnly
            ? t('occupancy.readOnlyBlocked')
            : state.isStreaming ? t('input.queue') : t('input.ask');
        if (input) {
            input.placeholder = inputHint;
            input.title = inputHint;
            input.setAttribute('aria-label', inputHint);
            input.disabled = readOnly;
        }
    }

    const footer = document.querySelector('.input-footer');
    if (!footer) return;
    footer.classList.toggle('input-footer-streaming', state.isStreaming);

    const cu = state.contextUsage;
    const footerKey = JSON.stringify([
        state.isStreaming,
        readOnly,
        state.model?.provider ?? '',
        state.model?.id ?? '',
        state.model?.name ?? '',
        cu?.tokens ?? null,
        cu?.contextWindow ?? null,
        cu?.percent ?? null,
        state.cacheWarmingStatus?.state ?? '',
        // The warm chip's tooltip also reads these two, so leaving them out
        // would freeze the savings estimate / next-warm time on screen.
        state.cacheWarmingStatus?.nextWarmAt ?? '',
        state.cacheWarmingDecision?.action ?? '',
        state.cacheWarmingDecision?.economicsAvailable ?? false,
        state.cacheWarmingDecision?.expectedSavings ?? null,
    ]);
    if (footerKey === lastFooterKey && footer === lastFooterEl) {
        // Nothing the strip renders moved; leave its DOM (and any focused
        // child) alone.
        updateQueuedMessageBanner();
        return;
    }
    lastFooterKey = footerKey;
    lastFooterEl = footer;

    const modelName = state.model?.name ?? state.model?.id ?? '';

    // The composer becomes a status-bar-style strip: left = model + context
    // meter (the "instrument"), right = transport controls (abort/steer/attach/send).
    const meterHtml = (() => {
        if (!state.contextUsage) return '';
        const cu = state.contextUsage;
        const tokensK = cu.tokens != null ? formatTokenCount(cu.tokens) : null;
        const windowK = formatTokenCount(cu.contextWindow);
        const pct = cu.percent != null ? Math.round(cu.percent) : null;
        if (tokensK !== null && pct !== null) {
            return `<span class="meter" title="${escAttr(t('input.contextTooltip', { tokens: tokensK, window: windowK, percent: pct }))}">
                <span class="meter-track"><span class="meter-fill" style="width:${pct}%"></span></span>
                <span class="meter-label"><span class="meter-detail">${escHtml(tokensK)} / ${escHtml(windowK)} &middot; </span><span class="meter-percent">${pct}%</span></span>
            </span>`;
        }
        return `<span class="footer-context" title="${escAttr(t('input.contextWindowTooltip', { window: windowK }))}">${escHtml(windowK)}</span>`;
    })();

    // Always visible (like the paperclip in Copilot/Claude Code): attaching on a
    // non-vision model surfaces image.unsupported instead of hiding the affordance.
    const attachBtnHtml = `<button id="btn-attach" class="attach-btn" title="${escHtml(t('image.attach'))}" aria-label="${escAttr(t('image.attach'))}"><span class="codicon codicon-attach codicon-sm" aria-hidden="true"></span></button>`;

    footer.innerHTML = `
        <div class="cstrip-left">
            <span class="footer-model" role="button" tabindex="0" title="${escAttr(t('models.selectPlaceholder'))}" aria-label="${escAttr(t('models.selectPlaceholder'))}">${escHtml(modelName)}</span>
            ${meterHtml}
            ${buildWarmChipHtml()}
        </div>
        <div class="cstrip-right">
        ${state.isStreaming ? `<button id="btn-abort" class="abort-btn" title="${escHtml(t('input.stop'))}" aria-label="${escAttr(t('input.stop'))}">&#9632;<span class="abort-label">${escHtml(t('input.stop'))}</span></button>` : ''}
        ${attachBtnHtml}
        <button id="btn-send" class="send-btn" title="${escHtml(state.isStreaming ? t('input.steer') : t('input.send'))}" aria-label="${escAttr(state.isStreaming ? t('input.steer') : t('input.send'))}"><span class="codicon codicon-send" aria-hidden="true"></span></button>
        </div>
    `;
    fitFooterModel();

    // Rebind the dynamic footer elements
    const sendBtn = document.getElementById('btn-send');
    sendBtn?.addEventListener('click', () => {
        if (state.isStreaming) {
            sendWhileStreaming(false, { allowAbort: true });
        } else {
            sendMessage();
        }
    });

    const abortBtn = document.getElementById('btn-abort');
    abortBtn?.addEventListener('click', () => vscode.postMessage({ type: 'abort' }));

    const attachBtn = document.getElementById('btn-attach');
    attachBtn?.addEventListener('click', () => {
        // Copilot "Add Context" flow: fuzzy workspace search in a QuickPick.
        requestAttachmentPicker();
    });

    document.querySelector('.footer-model')?.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleModelPicker();
    });

    updateQueuedMessageBanner();
}

let queuedEditingIndex = -1;

let lastQueuedKey = '';
/** null: follow the default (folded) for a fresh queue; true/false: the user's last choice for the current queue. */
let queueUserOpen: boolean | null = null;
let lastQueuedCount = 0;

function updateQueuedMessageBanner(): void {
    const section = document.getElementById('queued-section') as HTMLDetailsElement | null;
    if (!section) return;

    if (state.queuedMessages.length === 0) {
        section.style.display = 'none';
        section.innerHTML = '';
        queuedEditingIndex = -1;
        lastQueuedKey = '';
        queueUserOpen = null;
        lastQueuedCount = 0;
        return;
    }

    section.style.display = '';
    // One summary line unless the user opened this queue: the list is for
    // editing, and a permanently open list cost ~100px under the composer.
    section.open = queueUserOpen === true;
    const grew = state.queuedMessages.length > lastQueuedCount;
    lastQueuedCount = state.queuedMessages.length;

    // A rebuild while the user is typing would recreate the edit input from
    // the ORIGINAL queued text. Patch the row list only when something else
    // changed, and never touch the focused edit box.
    const editKey = JSON.stringify([
        state.queuedMessages.length,
        queuedEditingIndex,
        state.queuedMessages.map(m => `${m.kind}:${m.text}`),
    ]);
    if (editKey === lastQueuedKey && section.querySelector('.queued-list')) {
        const live = section.querySelector<HTMLInputElement>('.queued-edit-input');
        if (queuedEditingIndex < 0 || live) return;
    }
    lastQueuedKey = editKey;

    // A rebuild recreates the edit input from the ORIGINAL queued text, so a
    // keystroke in flight is lost whenever the list itself changes (another
    // message queued, an item removed). Carry the live value across.
    const draftEl = section.querySelector<HTMLInputElement>('.queued-edit-input');
    const draft = queuedEditingIndex >= 0 && draftEl && document.activeElement === draftEl
        ? { index: queuedEditingIndex, value: draftEl.value }
        : null;

    const count = state.queuedMessages.length;
    const kindLabel = (kind: QueuedMessage['kind']) =>
        `<span class="queued-item-kind queued-item-kind-${kind}">${escHtml(t(kind === 'steer' ? 'queue.kindSteer' : 'queue.kindFollowUp'))}</span>`;
    section.innerHTML = `
        <summary class="queued-summary" title="${escAttr(t('queue.summaryTitle'))}">
            <span class="queued-chevron codicon codicon-chevron-right codicon-xs"></span>
            <span class="queued-count">${escHtml(t('queue.count', { n: count }))}</span>
            <span class="queued-preview">${escHtml(state.queuedMessages[0].text)}</span>
        </summary>
        <div class="queued-list">
            ${state.queuedMessages.map((msg, i) => {
                if (i === queuedEditingIndex) {
                    return `<div class="queued-item queued-item-editing" data-index="${i}">
                        ${kindLabel(msg.kind)}
                        <input class="queued-edit-input" data-index="${i}" type="text" value="${escAttr(msg.text)}">
                        <button class="queued-edit-save" data-index="${i}" title="${escHtml(t('queue.save'))}">&#10003;</button>
                        <button class="queued-edit-cancel" data-index="${i}" title="${escHtml(t('queue.cancel'))}">&#10005;</button>
                    </div>`;
                }
                return `<div class="queued-item" data-index="${i}">
                    ${kindLabel(msg.kind)}
                    <span class="queued-item-text">${escHtml(msg.text)}</span>
                    <span class="queued-item-actions">
                        <button class="queued-item-btn queued-item-edit" data-index="${i}" title="${escHtml(t('queue.edit'))}"><span class="codicon codicon-edit codicon-xs"></span></button>
                        <button class="queued-item-btn queued-item-delete" data-index="${i}" title="${escHtml(t('queue.remove'))}"><span class="codicon codicon-trash codicon-xs"></span></button>
                    </span>
                </div>`;
            }).join('')}
        </div>
    `;

    bindQueuedItemEvents(section);
    // A message joining a folded queue must not land silently: blink the
    // summary once so the row is noticed without being forced open.
    if (grew && !section.open) {
        const summary = section.querySelector<HTMLElement>('.queued-summary');
        if (summary) {
            summary.classList.remove('queued-summary-flash');
            void summary.offsetWidth; // restart the animation
            summary.classList.add('queued-summary-flash');
            summary.addEventListener('animationend', () => summary.classList.remove('queued-summary-flash'), { once: true });
        }
    }

    if (draft && draft.index === queuedEditingIndex) {
        const restored = section.querySelector<HTMLInputElement>(`.queued-edit-input[data-index="${draft.index}"]`);
        if (restored) {
            restored.value = draft.value;
            restored.focus();
            restored.setSelectionRange(restored.value.length, restored.value.length);
        }
    }
}

function updateCompactionBanner(): void {
    const banner = document.getElementById('compaction-banner');
    if (!banner) return;
    // A manual /compact runs with compactionPrompt == null: the busy banner
    // must show on its own, or the run is completely silent until the result.
    // Order matters — the busy branch returns first so the null check below
    // can narrow compactionPrompt to number.
    if (state.compactionBusy) {
        banner.style.display = '';
        banner.innerHTML = `
            <span class="compaction-banner-title">${escHtml(t('compact.compacting'))}</span>
            <span class="compaction-banner-actions">
                <button class="compaction-btn compaction-dismiss" id="compaction-dismiss">${escHtml(t('compact.dismiss'))}</button>
            </span>
        `;
        document.getElementById('compaction-dismiss')?.addEventListener('click', () => {
            state.compactionPrompt = null;
            state.compactionBusy = false;
            updateCompactionBanner();
            vscode.postMessage({ type: 'compactionDismiss' });
        });
        return;
    }
    if (state.compactionPrompt == null) {
        banner.style.display = 'none';
        banner.innerHTML = '';
        return;
    }
    banner.style.display = '';
    banner.innerHTML = `
        <span class="compaction-banner-title">${escHtml(t('compact.bannerTitle', { n: Math.round(state.compactionPrompt) }))}</span>
        <span class="compaction-banner-hint">${escHtml(t('compact.bannerHint'))}</span>
        <span class="compaction-banner-actions">
            <button class="compaction-btn compaction-accept" id="compaction-accept">${escHtml(t('compact.accept'))}</button>
            <button class="compaction-btn compaction-dismiss" id="compaction-dismiss">${escHtml(t('compact.dismiss'))}</button>
        </span>
    `;
    document.getElementById('compaction-accept')?.addEventListener('click', () => {
        state.compactionBusy = true;
        updateCompactionBanner();
        vscode.postMessage({ type: 'compactionAccept' });
    });
    document.getElementById('compaction-dismiss')?.addEventListener('click', () => {
        state.compactionPrompt = null;
        updateCompactionBanner();
        vscode.postMessage({ type: 'compactionDismiss' });
    });
}

// ── Single-writer occupancy banner (PRD 9.8) ──

function isSessionReadOnly(): boolean {
    return state.occupancy === 'occupiedByOther'
        || state.occupancy === 'releasedByOther'
        || state.occupancy === 'lostLock';
}

function updateOccupancyBanner(): void {
    updateInputArea();

    const banner = document.getElementById('occupancy-banner');
    if (!banner) { return; }
    if (!state.occupancy || state.occupancy === 'none') {
        banner.style.display = 'none';
        banner.innerHTML = '';
        return;
    }
    banner.style.display = '';
    banner.innerHTML = buildOccupancyBannerHtml(state.occupancy);
    document.getElementById('occupancy-takeover')?.addEventListener('click', () => {
        vscode.postMessage({ type: 'sessionTakeover' });
    });
}

function bindQueuedItemEvents(section: HTMLElement): void {
    section.querySelectorAll('.queued-item-delete').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const idx = parseInt((btn as HTMLElement).dataset.index ?? '-1', 10);
            if (idx >= 0) {
                if (queuedEditingIndex === idx) queuedEditingIndex = -1;
                else if (queuedEditingIndex > idx) queuedEditingIndex--;
                vscode.postMessage({ type: 'removeQueuedMessage', index: idx });
            }
        });
    });

    section.querySelectorAll('.queued-item-edit').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const idx = parseInt((btn as HTMLElement).dataset.index ?? '-1', 10);
            if (idx >= 0) {
                queuedEditingIndex = idx;
                updateQueuedMessageBanner();
                const input = section.querySelector(`.queued-edit-input[data-index="${idx}"]`) as HTMLInputElement | null;
                if (input) {
                    input.focus();
                    input.setSelectionRange(input.value.length, input.value.length);
                }
            }
        });
    });

    section.querySelectorAll('.queued-edit-save').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const idx = parseInt((btn as HTMLElement).dataset.index ?? '-1', 10);
            const input = section.querySelector(`.queued-edit-input[data-index="${idx}"]`) as HTMLInputElement | null;
            if (idx >= 0 && input && input.value.trim()) {
                queuedEditingIndex = -1;
                vscode.postMessage({ type: 'editQueuedMessage', index: idx, text: input.value.trim() });
            }
        });
    });

    section.querySelectorAll('.queued-edit-cancel').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            queuedEditingIndex = -1;
            updateQueuedMessageBanner();
        });
    });

    section.querySelectorAll('.queued-edit-input').forEach((input) => {
        input.addEventListener('keydown', (e) => {
            const ke = e as KeyboardEvent;
            if (ke.isComposing || ke.keyCode === 229) return;
            const idx = parseInt((input as HTMLElement).dataset.index ?? '-1', 10);
            if (ke.key === 'Enter') {
                ke.preventDefault();
                const val = (input as HTMLInputElement).value.trim();
                if (idx >= 0 && val) {
                    queuedEditingIndex = -1;
                    vscode.postMessage({ type: 'editQueuedMessage', index: idx, text: val });
                }
            }
            if (ke.key === 'Escape') {
                ke.preventDefault();
                queuedEditingIndex = -1;
                updateQueuedMessageBanner();
            }
        });
    });
}
function clearStreamingState(): void {
    state.streamingText = '';
    state.streamingThinking = '';
    state.isThinking = false;
}

// ── Changed Files section ──

// The section is an O(n) DOM build (up to 500 files), and a stateSync lands on
// every turn/tool boundary. Skip the rebuild unless its inputs actually moved.
let lastChangedFilesKey = '';
let lastChangedFilesEl: Element | null = null;

function changedFilesKey(): string {
    return JSON.stringify([
        state.fileChanges.length,
        state.rollbackPoint,
        state.checkpointNav?.position ?? null,
        state.checkpointNav?.total ?? null,
        // Identity of the newest entry plus its status catches in-place
        // mutation without hashing every change on every frame.
        state.fileChanges.at(-1)?.filePath ?? '',
        state.fileChanges.at(-1)?.toolCallId ?? '',
        state.fileChanges.at(-1)?.addedLines ?? 0,
        state.fileChanges.at(-1)?.removedLines ?? 0,
    ]);
}

function updateChangedFiles(): void {
    const container = document.querySelector('.input-container');
    if (!container) return;

    const existing = document.getElementById('changed-files-bar') as HTMLDetailsElement | null;
    const wasOpen = existing?.open ?? false;

    // With every change suspended (stepped back to the first checkpoint) the
    // list is empty, but the bar must stay so ▶ stays reachable.
    const hasTimeline = (state.checkpointNav?.total ?? 0) > 0;
    if (state.fileChanges.length === 0 && !hasTimeline) {
        existing?.remove();
        lastChangedFilesKey = '';
        lastChangedFilesEl = null;
        return;
    }

    const key = changedFilesKey();
    if (existing && key === lastChangedFilesKey && existing === lastChangedFilesEl) return;
    lastChangedFilesKey = key;

    const newSection = buildChangedFilesSection(state.fileChanges, state.rollbackPoint, state.checkpointNav);
    if (wasOpen) {
        (newSection as HTMLDetailsElement).open = true;
    }

    if (existing) {
        existing.replaceWith(newSection);
    } else {
        container.insertBefore(newSection, container.firstChild);
    }
    lastChangedFilesEl = newSection;

    bindChangedFileItems();

    const undoBtn = document.getElementById('btn-undo');
    undoBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        let lastUserTurn = 0;
        for (const msg of state.messages) {
            if ((msg.role ?? 'unknown') === 'user') lastUserTurn++;
        }
        if (lastUserTurn < 1) return;
        vscode.postMessage({
            type: 'confirmAction',
            action: 'restoreCheckpoint',
            message: t('files.undoConfirm'),
            payload: { messageIndex: lastUserTurn - 1 },
        });
    });

    const redoBtn = document.getElementById('btn-redo');
    redoBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        vscode.postMessage({
            type: 'confirmAction',
            action: 'redoCheckpoint',
            message: t('files.redoConfirm'),
        });
    });

    // Stepping keeps every undone turn suspended (the opposite step brings it
    // back), so unlike Undo / Redo it needs no confirmation dialog.
    for (const [id, direction] of [['btn-cp-prev', 'prev'], ['btn-cp-next', 'next']] as const) {
        document.getElementById(id)?.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            vscode.postMessage({ type: 'stepCheckpoint', direction });
        });
    }

    const reviewBtn = document.getElementById('btn-review-all');
    reviewBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        const seen = new Set<string>();
        for (const change of state.fileChanges) {
            if (!seen.has(change.filePath)) {
                seen.add(change.filePath);
                vscode.postMessage({ type: 'openDiff', filePath: change.filePath, toolCallId: change.toolCallId });
            }
        }
    });
}

function renderChangedFilesBar(): void {
    const existing = document.getElementById('changed-files-bar');
    if (existing) {
        const fileMap = new Map<string, FileChangeInfo>();
        for (const c of state.fileChanges) {
            fileMap.set(c.filePath, c);
        }
        const count = fileMap.size;
        const countEl = existing.querySelector('.changed-files-count');
        if (countEl) {
            countEl.textContent = t(count === 1 ? 'files.countOne' : 'files.countMany', { n: count });
        }
    }
}

function renderInlineFileChange(change: FileChangeInfo): void {
    const container = document.getElementById('streaming-message');
    if (!container) return;

    const existing = document.getElementById(`diff-${change.toolCallId}`);
    if (existing) return;

    const card = buildDiffCard(change);

    const loadingCard = document.getElementById(`tool-${change.toolCallId}`);
    if (loadingCard) {
        loadingCard.replaceWith(card);
    } else {
        container.appendChild(focusView ? foldActivity(card) : card);
    }

    bindDiffButtons();
    bindHunkApplyButtons();
    scrollToBottom();
}

// ── Inline diff card ──

// ── Message rendering ──

function removePreparingPlaceholder(): void {
    document.getElementById('preparing-placeholder')?.remove();
}

function showPreparingPlaceholder(): void {
    if (state.extensionUi?.workingVisible === false) return;
    const container = document.getElementById('streaming-message');
    if (!container) return;
    if (document.getElementById('preparing-placeholder')) return;
    const ph = el('div', 'preparing-placeholder');
    ph.id = 'preparing-placeholder';
    ph.textContent = state.extensionUi?.workingMessage ?? t('stream.preparing');
    container.appendChild(ph);
    scrollToBottom();
}

function ensurePreparingPlaceholder(): void {
    const container = document.getElementById('streaming-message');
    if (!container) return;
    const hasRunningTool = container.querySelector('.tool-status.running');
    if (!hasRunningTool) {
        showPreparingPlaceholder();
    }
}

function showRetryPlaceholder(attempt: number, maxAttempts: number, _delayMs: number, errorMessage: string): void {
    removePreparingPlaceholder();
    removeRetryPlaceholder();
    const container = document.getElementById('streaming-message');
    if (!container) return;
    const ph = el('div', 'preparing-placeholder retry-placeholder');
    ph.id = 'retry-placeholder';
    ph.textContent = t('stream.retrying', { attempt, max: maxAttempts, error: truncate(errorMessage, 80) });
    container.appendChild(ph);
    scrollToBottom();
}

function removeRetryPlaceholder(): void {
    document.getElementById('retry-placeholder')?.remove();
}

// The streaming region reconciles against streaming state: frames and deltas
// hit the same seam, so a frame can never wipe the block-diff cache or blank a
// live assistant message. `clearStreamingRegion` remains only for the honest
// turn boundaries (start/end/settle) where the region must be emptied.
function renderStreamingContent(): void {
    const container = document.getElementById('streaming-message');
    if (!container) return;

    container.setAttribute('aria-busy', String(state.isStreaming));
    if (!state.isStreaming) {
        container.innerHTML = '';
        return;
    }

    const hasContent = state.streamingText !== '' || state.streamingThinking !== '';
    if (!hasContent) return; // keep transient tool/approval cards and placeholders

    removePreparingPlaceholder();

    if (!container.querySelector(':scope > .message')) {
        // Tool cards already in the region are this run's progress, and the
        // bubble trails them — append instead of wiping.
        const bubble = buildStreamingSkeleton();
        if (focusView) {
            const thinking = bubble.querySelector<HTMLDetailsElement>('.thinking-block');
            if (thinking) thinking.open = false;
        }
        container.appendChild(bubble);
    }

    const thinkingEl = document.getElementById('streaming-thinking');
    updateStreamingThinking(thinkingEl, {
        thinking: state.streamingThinking,
        isThinking: state.isThinking,
        collapseActive: focusView,
        // While actively thinking, compute elapsed seconds live from the local
        // start timestamp so the rotating verb label advances even though host
        // stateSync only carries the final duration at thinking_end.
        durationSec: state.isThinking && state.thinkingStartTime > 0
            ? Math.round((Date.now() - state.thinkingStartTime) / 1000)
            : state.streamingThinkingDuration,
    });

    const textEl = document.getElementById('streaming-text');
    if (textEl) {
        reconcileStreamingText(textEl, state.streamingText);
    }

    // Scoped to the live region: a whole-document selector walk per frame
    // also re-scanned the entire settled transcript.
    bindCopyButtons(container);
    bindCodeBlockActions(container);
    scrollToBottom();
}

function clearStreamingRegion(): void {
    const container = document.getElementById('streaming-message');
    if (!container) return;
    container.innerHTML = '';
}

/**
 * Empties the live assistant bubble and moves it below the tool cards of the
 * assistant messages that already ended, so the running message always reads
 * last. Tool cards stay: they are the run's progress, not its text.
 */
function resetStreamingBubble(): void {
    const container = document.getElementById('streaming-message');
    if (!container) return;
    const bubble = container.querySelector(':scope > .message') as HTMLElement | null;
    if (!bubble) return;
    const textEl = bubble.querySelector('#streaming-text') as HTMLElement | null;
    if (textEl) reconcileStreamingText(textEl, '');
    const thinkingEl = bubble.querySelector('#streaming-thinking') as HTMLElement | null;
    if (thinkingEl) {
        updateStreamingThinking(thinkingEl, { thinking: '', isThinking: false, durationSec: 0 });
    }
    container.appendChild(bubble);
}

// ── Tool rendering ──

function renderToolStart(event: any): void {
    let container = document.getElementById('streaming-message');
    if (!container) return;
    if (event.parentToolCallId) {
        const parent = document.getElementById(`tool-${event.parentToolCallId}`);
        if (parent) {
            let nested = parent.querySelector<HTMLElement>(':scope > .nested-tools, :scope > .tool-body > .nested-tools');
            if (!nested) { nested = el('div', 'nested-tools'); (parent.querySelector('.tool-body') ?? parent).appendChild(nested); }
            container = nested;
        }
    }

    if ((event.toolName === 'edit' || event.toolName === 'write') && event.args?.path) {
        const card = el('div', 'diff-card loading');
        card.id = `tool-${event.toolCallId}`;
        const fileName = (event.args.path as string).split('/').pop() ?? event.args.path;
        card.innerHTML = `
            <div class="diff-file-header">
                <span class="diff-file-icon">&#9998;</span>
                <span class="diff-file-name">${escHtml(fileName)}</span>
                <span class="tool-status running">${escHtml(t('tool.running'))}</span>
            </div>
        `;
        container.appendChild(focusView && container.id === 'streaming-message' ? foldActivity(card) : card);
        applyMemoryBadge(card, event.toolCallId, state.approvalTraces);
        scrollToBottom();
        return;
    }

    const parsedArgs = typeof event.args === 'string' ? tryParseJSON(event.args) : event.args;
    const nameLower = (event.toolName ?? '').toLowerCase();
    const isRead = nameLower === 'read';
    const filePath = parsedArgs?.path ?? parsedArgs?.file_path ?? '';

    const card = el('div', `tool-card${isRead ? ' tool-clickable' : ''}`);
    card.id = `tool-${event.toolCallId}`;
    card.dataset.toolName = event.toolName;
    if (isRead && filePath) card.dataset.filepath = filePath;

    card.appendChild(buildToolCardHeader(
        event.toolName,
        getToolLabel(event.toolName, parsedArgs),
        `<span class="tool-status running">${escHtml(t('tool.running'))}</span>`,
        state.readOnlyTools.has(event.toolName) ? buildReadOnlyBadgeHtml() : '',
    ));

    container.appendChild(focusView && container.id === 'streaming-message' ? foldActivity(card) : card);
    applyMemoryBadge(card, event.toolCallId, state.approvalTraces);
    bindToolClickable();
    scrollToBottom();
}

function renderToolUpdate(event: any): void {
    const card = document.getElementById(`tool-${event.toolCallId}`);
    if (!card) return;
    if (card.classList.contains('diff-card')) return;
    const output = buildToolOutput(event.partialResult, state.imageCache);
    const previous = card.querySelector(':scope > .tool-output');
    if (previous) previous.replaceWith(output); else card.appendChild(output);
    bindToolClickable();
    scrollToBottom();
}

function renderToolEnd(event: any): void {
    const card = document.getElementById(`tool-${event.toolCallId}`);
    if (!card) return;
    if (typeof event.durationMs === 'number') {
        const duration = el('span', 'tool-duration'); duration.textContent = formatDuration(event.durationMs); duration.title = t('tool.duration', { time: formatDuration(event.durationMs) });
        card.querySelector('.tool-header, .diff-file-header')?.appendChild(duration);
    }

    if (card.classList.contains('diff-card')) {
        const statusEl = card.querySelector('.tool-status');
        if (statusEl) {
            statusEl.textContent = event.isError ? t('tool.error') : t('tool.done');
            statusEl.className = `tool-status ${event.isError ? 'error' : 'done'}`;
        }
        return;
    }

    const toolName = (card as HTMLElement).dataset.toolName ?? '';
    const isBash = toolName.toLowerCase() === 'bash';
    const output = buildToolOutput(event.result, state.imageCache);
    const nested = card.querySelector<HTMLElement>(':scope > .nested-tools');
    const hasBody = !!(output.children.length || isBash || nested);

    if (hasBody) {
        const details = document.createElement('details');
        details.className = card.className.replace('tool-card', 'tool-card tool-expandable');
        details.id = card.id;
        details.dataset.toolName = toolName;
        if (card.dataset.filepath) details.dataset.filepath = card.dataset.filepath;

        const headerEl = card.querySelector('.tool-header');
        const nameHtml = headerEl?.innerHTML ?? '';

        details.innerHTML = `<summary class="tool-header">${nameHtml}</summary>`;

        const statusEl = details.querySelector('.tool-status');
        if (statusEl) {
            if (event.isError) {
                statusEl.textContent = t('tool.error');
                statusEl.className = 'tool-status error';
            } else {
                statusEl.remove();
            }
        }

        const arrow = el('span', 'tool-expand-arrow');
        arrow.innerHTML = '<span class="codicon codicon-chevron-right"></span>';
        details.querySelector('summary')?.appendChild(arrow);

        const body = el('div', 'tool-body');
        if (!output.children.length && !nested) { const empty = el('pre', 'tool-result empty'); empty.textContent = t('tool.noOutput'); output.appendChild(empty); }
        body.appendChild(output);
        if (nested) body.appendChild(nested);
        details.appendChild(body);

        card.replaceWith(details);
        applyMemoryBadge(details, event.toolCallId, state.approvalTraces);
        bindToolClickable();
    } else {
        const statusEl = card.querySelector('.tool-status');
        if (statusEl) {
            if (event.isError) {
                statusEl.textContent = t('tool.error');
                statusEl.className = 'tool-status error';
            } else {
                statusEl.remove();
            }
        }
    }
}

// ── Tool approval cards ──

function renderToolApprovalCard(pending: ToolCallPendingInfo): void {
    const container = document.getElementById('streaming-message');
    if (!container) return;

    removePreparingPlaceholder();

    const existing = document.getElementById(`approval-${pending.toolCallId}`);
    if (existing) return;

    if (!state.pendingApprovals.some(p => p.toolCallId === pending.toolCallId)) {
        state.pendingApprovals.push(pending);
    }

    const card = buildToolApprovalCard(pending, { readOnly: state.readOnlyTools.has(pending.toolName) });

    container.appendChild(card);
    bindApprovalButtons();
    bindRememberButtons(card);
    // Put the keyboard on the decision that is blocking the agent.
    card.querySelector<HTMLButtonElement>('.approval-btn.approve')?.focus();
    scrollToBottom();
}

function bindRememberButtons(card: HTMLElement): void {
    const rememberBtn = card.querySelector('.approval-btn.remember');
    const menu = card.querySelector('.remember-menu') as HTMLElement | null;
    if (!rememberBtn || !menu) return;

    rememberBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        menu.hidden = !menu.hidden;
    });

    card.querySelectorAll('.remember-option').forEach((option) => {
        option.addEventListener('click', (e) => {
            e.stopPropagation();
            const el0 = option as HTMLElement;
            const toolCallId = el0.dataset.toolcallid;
            const scope = el0.dataset.scope as ApprovalScope;
            if (!toolCallId || !scope) return;
            vscode.postMessage({ type: 'rememberToolApproval', toolCallId, scope });
            removeToolApprovalCard(toolCallId);
        });
    });
}

function removeToolApprovalCard(toolCallId: string): void {
    const card = document.getElementById(`approval-${toolCallId}`);
    // The card takes focus when it appears; removing it while focus is inside
    // would drop the caret on <body> and the next keystroke would go nowhere.
    const hadFocus = card !== null && card.contains(document.activeElement);
    card?.remove();
    state.pendingApprovals = state.pendingApprovals.filter(p => p.toolCallId !== toolCallId);
    if (hadFocus) document.getElementById('input')?.focus();
}

function bindApprovalButtons(): void {
    document.querySelectorAll('.approval-btn:not([data-bound])').forEach((btn) => {
        btn.setAttribute('data-bound', '1');
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const toolCallId = (btn as HTMLElement).dataset.toolcallid;
            if (!toolCallId) return;
            if (btn.classList.contains('approve')) {
                vscode.postMessage({ type: 'approveToolCall', toolCallId });
            } else {
                vscode.postMessage({ type: 'rejectToolCall', toolCallId });
            }
            removeToolApprovalCard(toolCallId);
        });
    });
}

// ── Apply preview cards (code block → file) ──

function renderApplyPreviewCard(preview: ApplyPreviewInfo): void {
    const container = document.getElementById('streaming-message');
    if (!container) return;

    removePreparingPlaceholder();

    if (document.getElementById(`apply-preview-${preview.previewId}`)) return;
    if (!state.applyPreviews.some(p => p.previewId === preview.previewId)) {
        state.applyPreviews.push(preview);
    }

    const card = buildApplyPreviewCard(preview);

    container.appendChild(card);

    card.querySelector('.apply-confirm')?.addEventListener('click', () => {
        vscode.postMessage({ type: 'applyConfirm', previewId: preview.previewId });
        removeApplyPreviewCard(preview.previewId);
    });
    card.querySelector('.apply-cancel')?.addEventListener('click', () => {
        vscode.postMessage({ type: 'applyCancel', previewId: preview.previewId });
        removeApplyPreviewCard(preview.previewId);
    });

    scrollToBottom();
}

function removeApplyPreviewCard(previewId: string): void {
    document.getElementById(`apply-preview-${previewId}`)?.remove();
    state.applyPreviews = state.applyPreviews.filter(p => p.previewId !== previewId);
}

function showNotice(message: string): void {
    showToast({ containerId: activeToastContainerId(), className: 'notice-toast', message, durationMs: 4000 });
    scrollToBottom();
}

// ── Thinking block ──

// ── Model picker popup ──

let pendingModelPicker = false;
let configRequested = false;

function toggleModelPicker(): void {
    const existing = document.getElementById('model-picker');
    if (existing) {
        existing.remove();
        pendingModelPicker = false;
        return;
    }

    // Config discovery (agent dir + models + skills scan) is deferred off the
    // panel-open path; request the snapshot the first time the picker needs it.
    if (!state.config && !configRequested) {
        configRequested = true;
        vscode.postMessage({ type: 'getConfig' });
    }

    if (state.availableModels.length === 0) {
        pendingModelPicker = true;
        vscode.postMessage({ type: 'getModels' });
        return;
    }

    showModelPicker();
}

function addToRecentModels(provider: string, id: string, name?: string): void {
    state.recentModels = state.recentModels.filter(
        m => !(m.id === id && m.provider === provider)
    );
    state.recentModels.unshift({ provider, id, name });
    if (state.recentModels.length > 5) {
        state.recentModels = state.recentModels.slice(0, 5);
    }
}

function showModelPicker(): void {
    const existing = document.getElementById('model-picker');
    if (existing) existing.remove();

    const container = document.querySelector('.input-container');
    if (!container) return;

    const picker = el('div', 'model-picker');
    picker.id = 'model-picker';

    const searchInput = document.createElement('input');
    searchInput.className = 'model-search';
    searchInput.placeholder = t('models.search');
    searchInput.type = 'text';
    picker.appendChild(searchInput);

    const configBanner = buildConfigBanner(state.config);
    if (configBanner) {
        picker.appendChild(configBanner);
        configBanner.querySelector('.config-refresh')?.addEventListener('click', (e) => {
            e.stopPropagation();
            vscode.postMessage({ type: 'refreshConfig' });
        });
    }

    const list = el('div', 'model-list');

    if (state.recentModels.length > 0) {
        const recentHeader = el('div', 'model-section-header');
        recentHeader.textContent = t('models.recent');
        list.appendChild(recentHeader);

        for (const r of state.recentModels) {
            const full = state.availableModels.find(
                m => m.id === r.id && m.provider === r.provider
            );
            if (full) {
                list.appendChild(buildModelItem(full, state.model));
            }
        }

        const allHeader = el('div', 'model-section-header');
        allHeader.textContent = t('models.all');
        list.appendChild(allHeader);
    }

    for (const m of state.availableModels) {
        list.appendChild(buildModelItem(m, state.model));
    }
    picker.appendChild(list);

    const thinkingRow = el('div', 'thinking-chips');
    const thinkingCaption = el('span', 'thinking-label');
    thinkingCaption.textContent = t('models.thinking');
    thinkingRow.appendChild(thinkingCaption);
    const supported = state.supportsThinking && (state.availableThinkingLevels?.length ?? 0) > 0;
    if (supported) {
        for (const level of state.availableThinkingLevels!) {
            const chip = el('button', `thinking-chip${level === state.thinkingLevel ? ' active' : ''}`);
            chip.textContent = level.charAt(0).toUpperCase() + level.slice(1);
            chip.dataset.level = level;
            thinkingRow.appendChild(chip);
        }
    } else {
        thinkingRow.style.display = 'none';
    }
    picker.appendChild(thinkingRow);

    container.appendChild(picker);

    searchInput.focus();

    const visibleModels = () => Array.from(list.querySelectorAll<HTMLElement>('.model-item'))
        .filter(item => item.style.display !== 'none');

    let activeIndex = -1;
    const setActive = (next: number) => {
        const items = visibleModels();
        if (items.length === 0) return;
        activeIndex = Math.max(0, Math.min(next, items.length - 1));
        items.forEach((item, i) => item.classList.toggle('keyboard-active', i === activeIndex));
        items[activeIndex].scrollIntoView({ block: 'nearest' });
    };

    searchInput.addEventListener('input', () => {
        const q = searchInput.value;
        list.querySelectorAll('.model-item').forEach((item) => {
            const name = (item as HTMLElement).dataset.name ?? '';
            (item as HTMLElement).style.display = matchesModelFilter(name, q) ? '' : 'none';
        });
        list.querySelectorAll('.model-section-header').forEach((hdr) => {
            (hdr as HTMLElement).style.display = q ? 'none' : '';
        });
        activeIndex = -1;
        list.querySelectorAll('.model-item.keyboard-active').forEach(item => item.classList.remove('keyboard-active'));
    });

    // Keyboard parity with the slash/mention menus: arrows move, Enter picks,
    // Escape closes. The search box keeps focus the whole time.
    searchInput.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            closeModelPicker();
            return;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setActive(activeIndex + (event.key === 'ArrowDown' ? 1 : -1));
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            const items = visibleModels();
            const item = activeIndex >= 0 ? items[activeIndex] : items[0];
            item?.click();
        }
    });

    list.addEventListener('click', (e) => {
        const item = (e.target as HTMLElement).closest('.model-item') as HTMLElement | null;
        if (!item) return;
        const provider = item.dataset.provider!;
        const modelId = item.dataset.modelId!;
        vscode.postMessage({ type: 'setModel', provider, modelId });
        const matched = state.availableModels.find(m => m.id === modelId && m.provider === provider);
        if (matched) {
            state.model = { provider, id: modelId, name: matched.name ?? modelId };
            addToRecentModels(provider, modelId, matched.name ?? modelId);
        }
        updateFooterModel();
        closeModelPicker();
    });

    thinkingRow.addEventListener('click', (e) => {
        const chip = (e.target as HTMLElement).closest('.thinking-chip') as HTMLElement | null;
        if (!chip) return;
        vscode.postMessage({ type: 'setThinkingLevel', level: chip.dataset.level! });
        thinkingRow.querySelectorAll('.thinking-chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        state.thinkingLevel = chip.dataset.level;
    });

    setTimeout(() => {
        document.addEventListener('click', onClickOutsidePicker);
    }, 0);
}

function onClickOutsidePicker(e: MouseEvent): void {
    const picker = document.getElementById('model-picker');
    if (picker && !picker.contains(e.target as Node)) {
        closeModelPicker();
    }
}

function closeModelPicker(): void {
    const open = document.getElementById('model-picker') !== null;
    document.getElementById('model-picker')?.remove();
    document.removeEventListener('click', onClickOutsidePicker);
    // Escape/outside-click must hand focus back, not drop it on <body>.
    if (open) document.querySelector<HTMLElement>('.footer-model')?.focus();
}

/** The model chip shows the full name whenever it fits. In a narrow side
 *  bar it falls back to the name without its vendor word ("Claude Sonnet 4.5"
 *  → "Sonnet 4.5") rather than an ellipsis; the tooltip and accessible name
 *  always carry the full name. Re-run on resize because "fits" is a width. */
function fitFooterModel(): void {
    const el = document.querySelector<HTMLElement>('.footer-model');
    if (!el) return;
    const full = state.model?.name ?? state.model?.id ?? '';
    el.textContent = full;
    if (el.scrollWidth <= el.clientWidth + 1) return;
    el.textContent = shortenModelName(full);
}

function updateFooterModel(): void {
    fitFooterModel();
}

// ── Session list ──

/** User-opened session panel: show cached data (if any) and refresh. */
function openSessionList(): void {
    treeOpen = false;
    renderSessionList(fullSessionList, state.sessionId ?? currentSessionId);
    vscode.postMessage({ type: 'getSessions' });
}

function renderSessionList(sessions: any[], currentId?: string): void {
    let panel = document.getElementById('session-panel');
    if (!panel) {
        panel = el('div', 'session-panel');
        panel.id = 'session-panel';
        mountNativePanel(panel);
    }

    if (sessions.length === 0) {
        panel.innerHTML = `
            <div class="session-header">
                <span>${escHtml(t('sessions.title'))}</span>
                <button class="native-option" id="btn-current-tree">${escHtml(t('sessions.branches'))}</button>
                <button class="icon-btn" id="btn-close-sessions" title="${escHtml(t('sessions.close'))}"><span class="codicon codicon-close"></span></button>
            </div>
            <div class="session-empty">${escHtml(t('sessions.empty'))}</div>
        `;
        document.getElementById('btn-close-sessions')?.addEventListener('click', () => {
            panel?.remove();
            document.getElementById('btn-sessions')?.focus();
        });
        document.getElementById('btn-current-tree')?.addEventListener('click', () => vscode.postMessage({ type: 'getSessionTree' }));
        return;
    }

    const query = (sessionSearchQuery ?? '').toLowerCase();
    // Full-text results arrive pre-filtered (name or snippet); sort only the
    // full list. Pinned sessions always lead, then newest first.
    const sorted = query
        ? sessions
        : [...sessions].sort((a, b) => {
              const pa = a.pinned ? 1 : 0;
              const pb = b.pinned ? 1 : 0;
              if (pa !== pb) return pb - pa;
              return (b.lastModified ?? 0) - (a.lastModified ?? 0);
          });
    const filtered = query
        ? sorted.filter((s) => (s.name ?? s.id ?? '').toLowerCase().includes(query) || s.snippet)
        : sorted;

    panel.innerHTML = `
        <div class="session-header">
            <span>${escHtml(t('sessions.title'))}</span>
            <button class="native-option" id="btn-current-tree">${escHtml(t('sessions.branches'))}</button>
            <button class="icon-btn" id="btn-close-sessions" title="${escHtml(t('sessions.close'))}"><span class="codicon codicon-close"></span></button>
        </div>
        <div class="session-search">
            <span class="codicon codicon-search codicon-sm session-search-icon"></span>
            <input type="text" id="session-search-input" placeholder="${escHtml(t('sessions.search'))}" value="${escAttr(sessionSearchQuery ?? '')}" aria-label="${escHtml(t('sessions.search'))}">
        </div>
        <div class="session-list">
            ${filtered.length === 0
                ? `<div class="session-empty">${escHtml(t('sessions.noMatch'))}</div>`
                : filtered.map(s => {
                    const name = s.name ?? s.id ?? '';
                    const snippet = s.snippet
                        ? `<div class="session-item-snippet">${escHtml(s.snippet)}</div>`
                        : '';
                    return `
                        <div class="session-item ${s.id === currentId ? 'active' : ''}" data-path="${escAttr(s.path)}">
                            <div class="session-item-main">
                                <span class="session-item-name" title="${escAttr(name)}">${escHtml(name)}</span>
                                ${snippet}
                            </div>
                            <div class="session-item-actions">
                                <button class="session-item-tree" title="${escHtml(t('sessions.viewBranches'))}" aria-label="${escHtml(t('sessions.viewBranches'))}"><span class="codicon codicon-git-branch codicon-sm"></span></button>
                                <button class="session-item-pin" title="${escHtml(t('sessions.pinTitle'))}" data-pinned="${s.pinned ? '1' : '0'}"><span class="codicon ${s.pinned ? 'codicon-pin' : 'codicon-circle-filled'} codicon-sm"></span></button>
                                <button class="session-item-rename" title="${escHtml(t('header.renameSession'))}"><span class="codicon codicon-edit codicon-sm"></span></button>
                                <button class="session-item-delete" title="${escHtml(t('sessions.deleteTitle'))}"><span class="codicon codicon-trash codicon-sm"></span></button>
                            </div>
                        </div>
                    `;
                }).join('')}
        </div>
    `;

    const closePanel = () => {
        panel?.remove();
        document.getElementById('btn-sessions')?.focus();
    };
    document.getElementById('btn-close-sessions')?.addEventListener('click', closePanel);
    document.getElementById('btn-current-tree')?.addEventListener('click', () => vscode.postMessage({ type: 'getSessionTree' }));
    panel.querySelectorAll<HTMLButtonElement>('.session-item-tree').forEach(button => button.addEventListener('click', event => {
        event.stopPropagation();
        const row = button.closest<HTMLElement>('.session-item');
        if (row?.classList.contains('active')) vscode.postMessage({ type: 'getSessionTree' });
        else if (row?.dataset.path) {
            historyReplacePending = { from: state.sessionId, rewrite: false };
            vscode.postMessage({ type: 'loadSession', sessionPath: row.dataset.path, openTree: true });
        }
    }));
    const searchInput = document.getElementById('session-search-input') as HTMLInputElement | null;
    const searchHadFocus = document.activeElement === searchInput;
    if (searchInput && !searchHadFocus && !panel.dataset.focusedOnce) {
        panel.dataset.focusedOnce = '1';
        searchInput.focus();
    }
    searchInput?.addEventListener('input', () => {
        sessionSearchQuery = searchInput.value;
        const requestId = ++sessionSearchRequestId;
        renderSessionList(sessionSearchQuery ? sessions : fullSessionList, currentId);
        clearTimeout(sessionSearchTimer);
        const q = searchInput.value.trim();
        sessionSearchTimer = window.setTimeout(() => {
            vscode.postMessage(
                q ? { type: 'searchSessions', query: q, requestId } : { type: 'getSessions' },
            );
        }, 250);
        const input = document.getElementById('session-search-input') as HTMLInputElement | null;
        if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
    });

    panel.querySelectorAll('.session-item-pin').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const item = (btn.closest('.session-item') as HTMLElement | null);
            const sessionPath = item?.dataset.path;
            if (sessionPath) {
                vscode.postMessage({ type: 'togglePinSession', sessionPath });
            }
        });
    });
    panel.querySelectorAll('.session-item-delete').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const item = (btn.closest('.session-item') as HTMLElement | null);
            const sessionPath = item?.dataset.path;
            if (sessionPath) {
                vscode.postMessage({ type: 'deleteSession', sessionPath });
            }
        });
    });

    panel.querySelectorAll('.session-item').forEach((item) => {
        const renameBtn = item.querySelector('.session-item-rename') as HTMLElement | null;
        item.addEventListener('click', (ev) => {
            if (renameBtn && (renameBtn.contains(ev.target as Node) || ev.target === renameBtn)) return;
            const sessionPath = (item as HTMLElement).dataset.path;
            if (sessionPath) {
                historyReplacePending = { from: state.sessionId, rewrite: false };
                vscode.postMessage({ type: 'loadSession', sessionPath });
            }
        });
        renameBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            const sessionPath = (item as HTMLElement).dataset.path;
            const isCurrent = item.classList.contains('active');
            const nameSpan = item.querySelector('.session-item-name') as HTMLElement | null;
            const originalName = nameSpan?.textContent ?? '';
            const key = isCurrent ? '' : sessionPath ?? '';
            if (!sessionPath || item.querySelector('.session-item-rename-input')) return;
            if (nameSpan) { nameSpan.style.display = 'none'; }
            renameBtn.style.display = 'none';
            const input = document.createElement('input');
            input.className = 'session-item-rename-input';
            input.type = 'text';
            input.maxLength = 100;
            input.value = originalName;
            input.setAttribute('aria-label', t('header.renameSession'));
            item.appendChild(input);
            input.focus();
            input.select();

            const commit = (): void => {
                const value = input.value.trim();
                if (value && value !== originalName) {
                    const payload: { type: 'renameSession'; name: string; sessionPath?: string } = { type: 'renameSession', name: value };
                    if (key) { payload.sessionPath = key; }
                    vscode.postMessage(payload);
                }
                input.remove();
                if (nameSpan) { nameSpan.style.display = ''; }
                renameBtn.style.display = '';
            };
            const cancel = (): void => {
                input.remove();
                if (nameSpan) { nameSpan.style.display = ''; }
                renameBtn.style.display = '';
            };
            input.addEventListener('keydown', (e) => {
                e.stopPropagation();
                if ((e as KeyboardEvent).isComposing || (e as KeyboardEvent).keyCode === 229) return;
                if (e.key === 'Enter') { commit(); }
                else if (e.key === 'Escape') { cancel(); }
            });
            input.addEventListener('blur', () => { commit(); });
        });
    });
}

/** Input-validation hints dismiss themselves quickly; dispatch/agent errors
 *  linger longer but never forever — the old persistent variant had no timer
 *  and no dismiss path, so a red banner sat on the transcript until the next
 *  full re-render. Toasts anchor to the session panel while it covers the
 *  transcript — an error behind a full-height panel reads as "click did
 *  nothing". */
const ERROR_HINT_MS = 5000;
const ERROR_PERSIST_MS = 10_000;

function activeToastContainerId(): string {
    return document.getElementById('session-panel') ? 'session-panel' : 'messages';
}

function showError(message: string, durationMs?: number): void {
    const containerId = activeToastContainerId();
    if (!document.getElementById(containerId)) return;
    showToast({
        containerId,
        className: 'error-message',
        message,
        durationMs: durationMs ?? ERROR_PERSIST_MS,
    });
    scrollToBottom();
}

// ── Events ──

// Document-level listeners are process-global: render() replaces the DOM but
// never the document, so re-running these on every tab switch / language
// change would stack duplicate handlers (N clipboards per Cmd+C, N quote
// captures per selection). Bound once, at init.
let documentEventsBound = false;

function bindDocumentEvents(): void {
    if (documentEventsBound) return;
    documentEventsBound = true;

    // Transcript selections become quote context (debounced; see capture)
    // and are snapshotted synchronously for the copy defense.
    document.addEventListener('pointerdown', event => {
        if (event.button === 0 && (event.target as Element | null)?.closest?.('.message-content')) {
            transcriptPointerDown = true;
            if (quoteCaptureTimer !== undefined) clearTimeout(quoteCaptureTimer);
        }
    });
    document.addEventListener('pointerup', () => {
        if (!transcriptPointerDown) return;
        transcriptPointerDown = false;
        scheduleQuoteCapture();
    });
    document.addEventListener('pointercancel', () => { transcriptPointerDown = false; });
    document.addEventListener('selectionchange', () => {
        rememberLiveTranscriptSelection();
        scheduleQuoteCapture();
    });
    // Copy defense: make Cmd/Ctrl+C and right-click Copy actually copy the
    // transcript selection despite VS Code's focus restoration (see above).
    installCopyDefense();
}

function bindStableEvents(): void {
    const input = document.getElementById('input') as HTMLTextAreaElement | null;
    const newTabBtn = document.getElementById('btn-new-tab');
    const sessionsBtn = document.getElementById('btn-sessions');
    const settingsBtn = document.getElementById('btn-settings');
    const focusBtn = document.getElementById('btn-focus-view');

    bindDocumentEvents();
    bindTranscriptContextMenu();

    input?.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (isMentionMenuVisible()) {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                const items = buildMentionMenuItems();
                mentionMenuIndex = Math.min(mentionMenuIndex + 1, items.length - 1);
                renderMentionMenu();
                return;
            }
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                mentionMenuIndex = Math.max(mentionMenuIndex - 1, 0);
                renderMentionMenu();
                return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                selectMentionItem(mentionMenuIndex);
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                hideMentionMenu();
                return;
            }
        }
        if (isSlashMenuVisible()) {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                slashMenuIndex = Math.min(slashMenuIndex + 1, slashMenuItems.length - 1);
                const menu = document.getElementById('slash-menu');
                if (menu) renderSlashMenu(menu);
                return;
            }
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                slashMenuIndex = Math.max(slashMenuIndex - 1, 0);
                const menu = document.getElementById('slash-menu');
                if (menu) renderSlashMenu(menu);
                return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                selectSlashItem(slashMenuIndex);
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                hideSlashMenu();
                return;
            }
        }

        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            const list = currentHistory();
            // Multi-line editing: arrows move the caret first. History
            // navigation only binds at the field's *visual* edge — Up on the
            // first row, Down on the last — so editing line 2 of a draft, or
            // inside a soft-wrapped line, never swaps the whole input for an
            // older message.
            if (list.length === 0) {
                historyCursor = -1;
            } else if (e.key === 'ArrowUp' && caretOnFirstVisualRow(input)) {
                e.preventDefault();
                if (historyCursor === -1) {
                    historyDraft = input.value;
                    historyCursor = list.length - 1;
                } else if (historyCursor > 0) {
                    historyCursor--;
                }
                input.value = list[historyCursor];
                autosizeInput(input);
                input.setSelectionRange(input.value.length, input.value.length);
            } else if (e.key === 'ArrowDown' && historyCursor !== -1 && caretOnLastVisualRow(input)) {
                e.preventDefault();
                if (historyCursor >= list.length - 1) {
                    historyCursor = -1;
                    input.value = historyDraft;
                } else {
                    historyCursor++;
                    input.value = list[historyCursor];
                }
                autosizeInput(input);
                input.setSelectionRange(input.value.length, input.value.length);
            }
        }

        if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
            const mod = e.ctrlKey || e.metaKey;
            if (state.isStreaming) {
                e.preventDefault();
                if (editingTurn !== null) {
                    showError(t('edit.blockedStreaming'), ERROR_HINT_MS);
                    return;
                }
                // Enter follows pi-agent.followUpDelivery (steer by default, as
                // in the Pi CLI); the modifier picks the other one for this message.
                sendWhileStreaming(mod ? followUpDelivery === 'steer' : followUpDelivery === 'queue');
            } else if (enterSends(mod)) {
                e.preventDefault();
                sendMessage();
            }
        }
        if (e.key === 'Escape' && editingTurn !== null && !state.isStreaming) {
            e.preventDefault();
            cancelEditMode();
            return;
        }
        if (e.key === 'Escape' && state.isStreaming) {
            e.preventDefault();
            vscode.postMessage({ type: 'abort' });
        }
    });

    input?.addEventListener('input', () => {
        if (!input) return;
        if (historyCursor !== -1) {
            historyCursor = -1;
            historyDraft = input.value;
        }
        autosizeInput(input);
        updateSlashMenu(input);
        updateMentionMenu(input);
        vscode.postMessage({ type: 'composerChanged', text: input.value });
    });

    newTabBtn?.addEventListener('click', () => vscode.postMessage({ type: 'createTab' }));
    sessionsBtn?.addEventListener('click', () => openSessionList());
    settingsBtn?.addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
    focusBtn?.addEventListener('click', () => setFocusView(!focusView));

    input?.addEventListener('paste', (e) => {
        const items = Array.from(e.clipboardData?.items ?? []);
        // Text supplied by the clipboard must retain the native paste path.
        if (items.some(item => item.kind === 'string' && item.type === 'text/plain')) return;
        const images = items.filter(item => item.kind === 'file' && item.type.startsWith('image/'))
            .map(item => item.getAsFile()).filter((file): file is File => !!file);
        if (images.length) { e.preventDefault(); addClipboardImages(images); return; }
        // Copilot-style: a file on the clipboard (e.g. copied in the OS file
        // manager) becomes an attachment chip, not a re-pick through a dialog.
        const files = items.filter(item => item.kind === 'file')
            .map(item => item.getAsFile()).filter((file): file is File => !!file);
        if (files.length) { e.preventDefault(); addClipboardFiles(files); }
    });

    const inputContainer = document.querySelector('.input-container');
    const dropSurface = document.getElementById('app');
    let dragDepth = 0;
    // Some hosts do not expose drag types until the drop event. Accept that
    // provisional state so the browser can deliver the eventual drop.
    const acceptsDrop = (e: DragEvent): boolean => {
        if (!e.dataTransfer) return false;
        const types = Array.from(e.dataTransfer.types ?? []);
        return types.length === 0 || types.some(type => ['files', 'text/uri-list', 'application/vnd.code.uri-list', 'resourceurls', 'codefiles'].includes(type.toLowerCase()));
    };
    if (dropSurface) dropSurface.ondragenter = (e) => {
        if (!acceptsDrop(e)) return;
        e.preventDefault();
        dragDepth++;
        inputContainer?.classList.add('drag-over');
    };
    if (dropSurface) dropSurface.ondragover = (e) => {
        if (!acceptsDrop(e)) return;
        e.preventDefault();
    };
    if (dropSurface) dropSurface.ondragleave = () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) inputContainer?.classList.remove('drag-over');
    };
    if (dropSurface) dropSurface.ondrop = (e) => {
        if (!acceptsDrop(e)) return;
        dragDepth = 0;
        inputContainer?.classList.remove('drag-over');
        const dt = e.dataTransfer;
        const uris = parseCodeDropUris(dt?.getData('application/vnd.code.uri-list') ?? '', dt?.getData('ResourceURLs') ?? '', dt?.getData('CodeFiles') ?? '');
        if (!uris.length) uris.push(...parseUriList(dt?.getData('text/uri-list') ?? '').filter(uri => /^file:\/\//i.test(uri)));
        const hasFiles = Array.from(dt?.types ?? []).includes('Files')
            || Array.from(dt?.items ?? []).some(item => item.kind === 'file')
            || (dt?.files?.length ?? 0) > 0;
        if (!uris.length && !hasFiles) return;
        e.preventDefault();
        // A drag can expose both representations; process it only once.
        if (uris.length > 0) {
            const requestId = ++mentionQuerySeq;
            dropPendingRequestIds.add(requestId);
            vscode.postMessage({ type: 'dropFiles', uris, requestId });
            return;
        }
        const items = Array.from(dt?.items ?? []).filter(item => item.kind === 'file');
        const entries = items.map(item => item.webkitGetAsEntry?.());
        const kinds: ('file' | 'directory' | 'unknown')[] = [];
        if (entries.some(entry => entry?.isDirectory)) kinds.push('directory');
        if (entries.some(entry => entry?.isFile)) kinds.push('file');
        if (entries.some(entry => !entry) || !items.length) kinds.push('unknown');
        if (kinds.length) {
            showNotice(t('attach.dropPickerHint'));
            requestPathPicker(kinds);
        }
    };
}

function bindTabEvents(): void {
    document.querySelectorAll<HTMLDivElement>('.tab').forEach((tabEl) => {
        tabEl.addEventListener('click', (e) => {
            const target = e.target as HTMLElement;
            if (target.closest('.tab-close')) return;
            const tabId = tabEl.dataset.tabId;
            if (tabId && tabId !== state.activeTabId) {
                vscode.postMessage({ type: 'switchTab', tabId });
            }
        });
        tabEl.addEventListener('dblclick', (e) => {
            const target = e.target as HTMLElement;
            if (target.closest('.tab-close')) return;
            const tabId = tabEl.dataset.tabId;
            if (!tabId) return;
            const tab = state.tabs.find((t) => t.id === tabId);
            if (!tab) return;
            startTabRename(tabEl, tab);
        });
    });

    document.querySelectorAll('.tab-close').forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const tabId = (btn as HTMLElement).dataset.tabId;
            if (tabId) {
                vscode.postMessage({ type: 'closeTab', tabId });
            }
        });
    });
}

function startTabRename(tabEl: HTMLElement, tab: any): void {
    if (tabEl.querySelector('.tab-rename-input')) return;
    stopClickPropagation(tabEl);
    const nameSpan = tabEl.querySelector('.tab-name') as HTMLElement | null;
    const input = document.createElement('input');
    input.className = 'tab-rename-input';
    input.type = 'text';
    input.maxLength = 100;
    input.value = tab.name;
    input.setAttribute('aria-label', t('header.renameSession'));
    stopClickPropagation(input);
    const original = tab.name;

    const commit = (): void => {
        const value = input.value.trim();
        if (value && value !== original) {
            vscode.postMessage({ type: 'renameSession', name: value });
        } else {
            input.remove();
            if (nameSpan) { nameSpan.style.display = ''; }
        }
    };
    const cancel = (): void => {
        input.remove();
        if (nameSpan) { nameSpan.style.display = ''; }
    };

    if (nameSpan) { nameSpan.style.display = 'none'; }
    tabEl.appendChild(input);
    input.focus();
    input.select();

    input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { commit(); }
        else if (e.key === 'Escape') { cancel(); }
    });
    input.addEventListener('blur', () => { commit(); });
}

function stopClickPropagation(el: HTMLElement): void {
    el.addEventListener('click', (e) => e.stopPropagation());
}

function bindCheckpointButtons(): void {
    document.querySelectorAll('.checkpoint-btn:not([data-bound])').forEach((btn) => {
        btn.setAttribute('data-bound', '1');
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const turn = parseInt((btn as HTMLElement).dataset.turn ?? '-1', 10);
            if (turn < 1) return;
            vscode.postMessage({
                type: 'confirmAction',
                action: 'restoreCheckpoint',
                message: t('checkpoint.discardConfirm'),
                payload: { messageIndex: turn - 1 },
            });
        });
    });
}

function bindRedoButtons(): void {
    document.querySelectorAll('.redo-btn:not([data-bound])').forEach((btn) => {
        btn.setAttribute('data-bound', '1');
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            vscode.postMessage({
                type: 'confirmAction',
                action: 'redoCheckpoint',
                message: t('files.redoConfirm'),
            });
        });
    });
}

// ── Edit / regenerate (replayTurn) ──

function findUserMessageByTurn(turn: number): any | null {
    let count = 0;
    for (const msg of state.messages) {
        if ((msg.role ?? '') === 'user') {
            count++;
            if (count === turn) return msg;
        }
    }
    return null;
}

/** dataUrls of a persisted user message's images, recovered via assetId. */
function extractUserMessageImages(msg: any): string[] {
    if (!Array.isArray(msg.content)) return [];
    const sources: string[] = [];
    for (const c of msg.content) {
        if ((c.type !== 'image' && c.type !== 'image_url') || c.assetId == null) continue;
        const dataUrl = state.imageCache[c.assetId];
        if (dataUrl) sources.push(dataUrl);
    }
    return sources;
}

function bindMessageActionButtons(): void {
    document.querySelectorAll('.regen-btn:not([data-bound])').forEach((btn) => {
        btn.setAttribute('data-bound', '1');
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const turn = parseInt((btn as HTMLElement).dataset.turn ?? '-1', 10);
            const msg = turn >= 1 ? findUserMessageByTurn(turn) : null;
            if (!msg) return;
            if (state.isStreaming) {
                showError(t('edit.blockedStreaming'), ERROR_HINT_MS);
                return;
            }
            cancelEditMode();
            historyReplacePending = { from: state.sessionId, rewrite: true };
            vscode.postMessage({
                type: 'replayTurn',
                turn,
                text: extractText(msg),
                images: extractUserMessageImages(msg),
            });
        });
    });
    document.querySelectorAll('.edit-btn:not([data-bound])').forEach((btn) => {
        btn.setAttribute('data-bound', '1');
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const turn = parseInt((btn as HTMLElement).dataset.turn ?? '-1', 10);
            const msg = turn >= 1 ? findUserMessageByTurn(turn) : null;
            if (!msg) return;
            enterEditMode(turn, extractText(msg), extractUserMessageImages(msg));
        });
    });
}

function enterEditMode(turn: number, text: string, images: string[]): void {
    editingTurn = turn;
    const input = document.getElementById('input') as HTMLTextAreaElement | null;
    state.pendingImages = [...images];
    updateImageChips();
    if (input) {
        input.value = text;
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 200) + 'px';
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
    }
    updateEditBanner();
}

function cancelEditMode(opts: { keepDraft?: boolean } = {}): void {
    if (editingTurn === null) return;
    editingTurn = null;
    updateEditBanner();
    const input = document.getElementById('input') as HTMLTextAreaElement | null;
    state.pendingImages = [];
    updateImageChips();
    if (input && !opts.keepDraft) {
        input.value = '';
        input.style.height = 'auto';
    }
}

function updateEditBanner(): void {
    const banner = document.getElementById('edit-banner');
    if (!banner) return;
    if (editingTurn === null) {
        banner.style.display = 'none';
        banner.innerHTML = '';
        return;
    }
    banner.style.display = '';
    banner.innerHTML = `
        <span class="edit-banner-label">&#9998; ${escHtml(t('edit.banner', { n: editingTurn }))}</span>
        <button class="edit-banner-cancel" title="${escHtml(t('edit.cancelTitle'))}">&#10005;</button>
    `;
    banner.querySelector('.edit-banner-cancel')?.addEventListener('click', () => cancelEditMode());
}

function bindDiffButtons(): void {
    document.querySelectorAll('.diff-file-header:not([data-bound])').forEach((header) => {
        header.setAttribute('data-bound', '1');
        header.addEventListener('click', () => {
            const filePath = (header as HTMLElement).dataset.filepath;
            const toolCallId = (header as HTMLElement).dataset.toolcallid;
            if (filePath && toolCallId) {
                vscode.postMessage({ type: 'openDiff', filePath, toolCallId });
            }
        });
    });
}

function bindHunkApplyButtons(): void {
    document.querySelectorAll('.btn-apply-hunks:not([data-bound])').forEach((btn) => {
        const applyBtn = btn as HTMLButtonElement;
        applyBtn.setAttribute('data-bound', '1');
        applyBtn.addEventListener('click', () => {
            const card = applyBtn.closest('.diff-card') as HTMLElement | null;
            const filePath = applyBtn.dataset.filepath;
            const toolCallId = applyBtn.dataset.toolcallid;
            if (!card || !filePath || !toolCallId) return;
            const checks = card.querySelectorAll<HTMLInputElement>('.hunk-check');
            const indices = [...checks]
                .filter((c) => c.checked)
                .map((c) => parseInt(c.dataset.hunk ?? '-1', 10))
                .filter((i) => i >= 0);
            if (indices.length === 0) return;
            applyBtn.disabled = true;
            applyBtn.textContent = t('diff.applying');
            vscode.postMessage({
                type: 'applyHunks',
                filePath,
                toolCallId,
                hunkIndices: indices,
            });
        });
    });
}

function bindToolClickable(): void {
    document.querySelectorAll<HTMLButtonElement>('.tool-full-output:not([data-click-bound])').forEach(button => {
        button.dataset.clickBound = '1';
        button.addEventListener('click', () => { if (button.dataset.filepath) vscode.postMessage({ type: 'openFile', filePath: button.dataset.filepath }); });
    });
    document.querySelectorAll('.tool-clickable:not([data-click-bound])').forEach((card) => {
        card.setAttribute('data-click-bound', '1');
        const headerEl = card.querySelector('.tool-header') as HTMLElement | null;
        if (!headerEl) return;
        const nameEl = headerEl.querySelector('.tool-name') as HTMLElement | null;
        if (!nameEl) return;
        nameEl.style.cursor = 'pointer';
        nameEl.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const filePath = (card as HTMLElement).dataset.filepath;
            if (filePath) {
                vscode.postMessage({ type: 'openFile', filePath });
            }
        });
    });
}

function bindChangedFileItems(): void {
    document.querySelectorAll('.changed-file-item:not([data-bound])').forEach((item) => {
        item.setAttribute('data-bound', '1');
        item.addEventListener('click', () => {
            const filePath = (item as HTMLElement).dataset.filepath;
            const toolCallId = (item as HTMLElement).dataset.toolcallid;
            if (filePath && toolCallId) {
                vscode.postMessage({ type: 'openDiff', filePath, toolCallId });
            }
        });
    });
}

/**
 * Submit while a run is in flight. Mirrors the CLI: `queue` false steers the
 * run in flight (Pi picks the message up after the current tool batch),
 * `queue` true defers it until the run finishes. An empty composer is a
 * no-op unless `allowAbort` turns the send button into a stop button.
 */
function sendWhileStreaming(queue: boolean, opts: { allowAbort?: boolean } = {}): void {
    const input = document.getElementById('input') as HTMLTextAreaElement | null;
    if (!input) return;
    const text = input.value.trim();
    const hasImages = state.pendingImages.length > 0;
    if (!text && !hasImages) {
        if (opts.allowAbort) vscode.postMessage({ type: 'abort' });
        return;
    }
    // Text attachments need the host to read the file, which only happens on
    // the prompt path — keep the draft instead of dropping the context.
    if (state.pendingAttachments.length > 0) {
        showError(t('attach.streamingUnsupported'), ERROR_HINT_MS);
        return;
    }
    // A queue entry without text can never drain: the SDK dequeues by
    // matching the user message text, so it would park forever.
    if (!text && hasImages) {
        showError(t('image.queueNeedsText'), ERROR_HINT_MS);
        return;
    }
    if (hasImages && !state.supportsImages) {
        showError(t('image.unsupported'), ERROR_HINT_MS);
        return;
    }
    const images = hasImages ? [...state.pendingImages] : undefined;
    const quotedText = consumeQuoteForSend(text);
    if (queue) {
        vscode.postMessage({ type: 'queueMessage', text, images, quotedText });
    } else {
        vscode.postMessage({ type: 'steer', text, images, quotedText });
    }
    imageReadGeneration++;
    dropPendingRequestIds.clear();
    input.value = '';
    input.style.height = 'auto';
    state.pendingImages = [];
    updateImageChips();
    // Sending must not yank the viewport: a user reading history (or asking
    // about a marked passage up-thread) keeps their scroll position. At the
    // bottom userHasScrolled is already false, so live-following is unchanged.
    updateScrollButton();
    rememberMessage(text);
    holdScrollAfterSend();
    input.focus({ preventScroll: true });
}

function sendMessage(): void {
    const input = document.getElementById('input') as HTMLTextAreaElement | null;
    if (!input) return;
    if (editingTurn !== null) {
        const replayText = input.value.trim();
        if (!replayText) return;
        if (state.isStreaming) {
            showError(t('edit.blockedStreaming'), ERROR_HINT_MS);
            return;
        }
        const turn = editingTurn;
        const images = state.pendingImages.length > 0 ? [...state.pendingImages] : undefined;
        cancelEditMode();
        holdScrollAfterSend();
        updateScrollButton();
        historyReplacePending = { from: state.sessionId, rewrite: true, preserveScroll: true };
        vscode.postMessage({ type: 'replayTurn', turn, text: replayText, images });
        rememberMessage(replayText);
        input.focus({ preventScroll: true });
        return;
    }
    if (state.isStreaming) {
        // Streaming may have started after the composer was rendered — steer
        // the run in flight instead of starting a second one.
        sendWhileStreaming(false);
        return;
    }
    const text = input.value.trim();
    if (!text && state.pendingImages.length === 0 && state.pendingAttachments.length === 0) return;
    const images = state.pendingImages.length > 0 ? [...state.pendingImages] : undefined;
    // Chips split by read location: the webview read pasted files directly
    // (content), picked/dropped ones only carry a path for the host to read.
    const { contents: attachContents, paths: attachPaths } = splitAttachments(state.pendingAttachments);
    const attachments = attachContents.length > 0 ? attachContents : undefined;
    const attachmentPaths = attachPaths.length > 0 ? attachPaths : undefined;
    // Only refs still present in the draft as whole tokens are real; the rest
    // were deleted by the user while editing.
    const mentions = state.mentions.filter((tok) => hasMentionToken(text, tok));
    const quotedText = consumeQuoteForSend(text);
    state.mentions = [];
    hideMentionMenu();
    imageReadGeneration++;
    dropPendingRequestIds.clear();
    input.value = '';
    input.style.height = 'auto';
    state.pendingImages = [];
    state.pendingAttachments = [];
    updateImageChips();
    updateAttachChips();
    // Sending must not yank the viewport: a user reading history (or asking
    // about a marked passage up-thread) keeps their scroll position. At the
    // bottom userHasScrolled is already false, so live-following is unchanged.
    updateScrollButton();
    rememberMessage(text);
    holdScrollAfterSend();
    vscode.postMessage({
        type: 'prompt',
        text,
        images,
        mentions: mentions.length > 0 ? mentions : undefined,
        attachContents: attachments,
        attachPaths: attachmentPaths,
        quotedText,
    });
    input.focus({ preventScroll: true });
}

let imageReadGeneration = 0;

/** Decode a base64 data: URL back into a File (host-read images arrive
 *  this way); atob keeps this dependency-free and testable. */
function dataUrlToFile(dataUrl: string, name: string): File | null {
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl);
    if (!match) return null;
    try {
        const binary = atob(match[2]);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new File([bytes], name, { type: match[1] });
    } catch {
        return null;
    }
}

/** Attach a host-read image (data URL) as a thumbnail chip, resizing it like
 *  a pasted image. Picked/dropped image files become image attachments —
 *  Copilot's route — rather than unreadable path text. */
function attachHostImage(path: string, dataUrl: string): void {
    if (!state.supportsImages) {
        showNotice(t('image.unsupported'));
        return;
    }
    if (state.pendingImages.length >= MAX_IMAGES_PER_PROMPT) {
        showError(t('image.tooMany', { n: MAX_IMAGES_PER_PROMPT }), ERROR_HINT_MS);
        return;
    }
    const gen = imageReadGeneration;
    void (async () => {
        let res: { ok: true; dataUrl: string } | { ok: false; reason: 'tooLarge' | 'invalid' };
        const file = dataUrlToFile(dataUrl, path.split('/').pop() ?? 'image');
        if (!file) {
            res = { ok: false, reason: 'invalid' };
        } else {
            res = await normalizeImageFile(file);
        }
        if (gen !== imageReadGeneration) return;
        if (!res.ok) {
            showError(t(res.reason === 'tooLarge' ? 'image.tooLarge' : 'image.invalid'), ERROR_HINT_MS);
            return;
        }
        // Concurrent host reads can race past the cap; re-check like the
        // clipboard-image path does.
        if (state.pendingImages.length >= MAX_IMAGES_PER_PROMPT) {
            showError(t('image.tooMany', { n: MAX_IMAGES_PER_PROMPT }), ERROR_HINT_MS);
            return;
        }
        state.pendingImages.push(res.dataUrl);
        updateImageChips();
    })();
}

/** Copilot-style file chip: picked/dropped files attach by path; the host
 *  reads their content when the prompt is sent. */
function attachPathChip(path: string): void {
    if (state.pendingAttachments.length >= MAX_DROPPED_FILES) {
        showNotice(t('attach.dropLimit', { n: MAX_DROPPED_FILES }));
        return;
    }
    if (state.pendingAttachments.some((a) => a.path === path)) return;
    state.pendingAttachments.push({ name: path.split('/').pop() ?? path, path });
    updateAttachChips();
}

/** A non-image file on the clipboard becomes a content attachment: text
 *  files are read here in the webview, binary ones are refused inline. */
function addClipboardFiles(files: File[]): void {
    const gen = imageReadGeneration;
    for (const file of files.slice(0, MAX_DROPPED_FILES)) {
        if (file.size > MAX_ATTACH_FILE_BYTES) {
            showError(t('attach.tooLarge', { name: file.name }), ERROR_HINT_MS);
            continue;
        }
        void file.arrayBuffer().then((buf) => {
            if (gen !== imageReadGeneration) return;
            if (looksBinary(buf)) {
                showError(t('attach.binaryUnsupported', { name: file.name }), ERROR_HINT_MS);
                return;
            }
            state.pendingAttachments.push({ name: file.name, content: new TextDecoder().decode(buf) });
            updateAttachChips();
        });
    }
}

function addClipboardImages(files: File[]): void {
    if (!state.supportsImages) {
        showNotice(t('image.unsupported'));
        return;
    }
    const candidates = files;
    const slots = MAX_IMAGES_PER_PROMPT - state.pendingImages.length;
    if (candidates.length > slots) {
        showError(t('image.tooMany', { n: MAX_IMAGES_PER_PROMPT }), ERROR_HINT_MS);
    }
    const gen = imageReadGeneration;
    for (const file of candidates.slice(0, Math.max(0, slots))) {
        void normalizeImageFile(file).then((res) => {
            if (gen !== imageReadGeneration) return;
            if (!res.ok) {
                showError(
                    t(res.reason === 'tooLarge' ? 'image.tooLarge' : 'image.invalid'),
                    ERROR_HINT_MS,
                );
                return;
            }
            if (state.pendingImages.length >= MAX_IMAGES_PER_PROMPT) {
                showError(t('image.tooMany', { n: MAX_IMAGES_PER_PROMPT }), ERROR_HINT_MS);
                return;
            }
            if (file.size > MAX_IMAGE_BYTES) {
                showNotice(t('image.resized', { name: file.name }));
            }
            state.pendingImages.push(res.dataUrl);
            updateImageChips();
        });
    }
}

/** Copilot-style chip showing which editor selection rides the next prompt. */
function updateEditorFileChip(): void {
    const chip = document.getElementById('editor-file-chip');
    if (!chip) return;
    if (!editorFilePath) { chip.style.display = 'none'; chip.replaceChildren(); return; }
    chip.style.display = '';
    chip.title = t('editor.notAttached');
    chip.innerHTML = `<span class="codicon codicon-file codicon-xs selection-chip-icon"></span>
        <span class="selection-chip-label">${escHtml(t('editor.notAttached'))}: ${escHtml(editorFileDisplayPath ?? editorFilePath)}</span>
        <button class="selection-chip-close" title="${escAttr(t('editor.addFile'))}" aria-label="${escAttr(t('editor.addFile'))}">+</button>`;
    chip.querySelector('button')?.addEventListener('click', () => {
        if (editorFilePath) insertDroppedPathAtCursor(editorFilePath);
    });
    refreshWelcomeStarters();
}

function updateSelectionChip(): void {
    const chip = document.getElementById('selection-chip');
    if (!chip) return;
    const sel = state.selection;
    if (!sel) {
        chip.style.display = 'none';
        chip.innerHTML = '';
        return;
    }
    const range = sel.startLine === sel.endLine ? `${sel.startLine}` : `${sel.startLine}-${sel.endLine}`;
    chip.style.display = '';
    chip.title = t('selection.attached');
    chip.innerHTML = `
        <span class="codicon codicon-code codicon-xs selection-chip-icon"></span>
        <span class="selection-chip-label">${escHtml(sel.path)}:${escHtml(range)}</span>
        <button class="selection-chip-close" title="${escHtml(t('selection.detach'))}">&#10005;</button>
    `;
    chip.querySelector('.selection-chip-close')?.addEventListener('click', () => {
        vscode.postMessage({ type: 'dismissSelection' });
    });
    refreshWelcomeStarters();
}

// ── Conversation quote (text marked inside the transcript) ──
// Mirrors the editor-selection chip: mark text in a chat message, a chip
// above the composer shows what rides the next prompt, and the send path
// attaches it one-shot as quotedText (the host wraps it into a fenced
// block). Collapse (clicking elsewhere) keeps the last mark — only an
// explicit dismiss, a new mark, or sending consumes it.

const QUOTE_CAPTURE_DEBOUNCE_MS = 250;
const QUOTE_PREVIEW_CHARS = 60;
let quoteCaptureTimer: ReturnType<typeof setTimeout> | undefined;
let transcriptPointerDown = false;

// The transcript selection mark (snapshot of the last live selection) lives
// in ./transcript-mark, alongside its abandonment listeners.
/** Debounced selectionchange handler: capture a non-collapsed selection that
 *  lives entirely inside the transcript's message content. */
function scheduleQuoteCapture(): void {
    if (transcriptPointerDown) return;
    const text = transcriptSelectionText();
    if (!text) return;
    if (quoteCaptureTimer !== undefined) clearTimeout(quoteCaptureTimer);
    quoteCaptureTimer = setTimeout(() => captureQuoteFromSelection(text), QUOTE_CAPTURE_DEBOUNCE_MS);
}

function captureQuoteFromSelection(text: string): void {
    quoteCaptureTimer = undefined;
    if (isQuoteTooLarge(text)) {
        showToast({
            containerId: activeToastContainerId(),
            className: 'notice-toast',
            message: t('quote.tooLarge', { n: MAX_QUOTE_CHARS }),
            durationMs: 4000,
        });
        return;
    }
    if (state.quotedSelection?.text === text) return; // same mark, no churn
    state.quotedSelection = { text };
    updateQuoteChip();
    // Only pull focus into the composer while the webview still owns it. If
    // the user already clicked away (editor, another view), this deferred
    // focus() would steal keyboard focus back from that surface — and a
    // follow-up Cmd/Ctrl+C would land here instead of copying over there.
    if (document.hasFocus()) {
        document.querySelector<HTMLTextAreaElement>('#input:not(:disabled)')?.focus({ preventScroll: true });
    }
}

/** Chip preview: first line-ish slice of the marked text. */
function quotePreview(text: string): string {
    const singleLine = text.replace(/\s+/g, ' ').trim();
    return singleLine.length > QUOTE_PREVIEW_CHARS
        ? `${singleLine.slice(0, QUOTE_PREVIEW_CHARS)}…`
        : singleLine;
}

function updateQuoteChip(): void {
    const chip = document.getElementById('quote-chip');
    if (!chip) return;
    const quote = state.quotedSelection;
    if (!quote) {
        chip.style.display = 'none';
        chip.innerHTML = '';
        return;
    }
    chip.style.display = '';
    chip.innerHTML = `
        <span class="codicon codicon-quote codicon-xs selection-chip-icon"></span>
        <span class="selection-chip-label" title="${escAttr(quotePreview(quote.text))}">${escHtml(quotePreview(quote.text))}</span>
        <button class="selection-chip-close" title="${escHtml(t('quote.detach'))}">&#10005;</button>
    `;
    chip.querySelector('.selection-chip-close')?.addEventListener('click', () => {
        if (quoteCaptureTimer !== undefined) clearTimeout(quoteCaptureTimer);
        quoteCaptureTimer = undefined;
        state.quotedSelection = null;
        updateQuoteChip();
    });
}

/** One-shot consume for the send paths: slash commands never carry the
 *  quote (the host would refuse to intercept them behind a wrap); every
 *  other send drains it. Returns undefined when nothing should ride. */
function consumeQuoteForSend(text: string): string | undefined {
    const quote = state.quotedSelection;
    if (!quote) return undefined;
    if (text.trimStart().startsWith('/')) return undefined;
    if (quoteCaptureTimer !== undefined) clearTimeout(quoteCaptureTimer);
    quoteCaptureTimer = undefined;
    state.quotedSelection = null;
    updateQuoteChip();
    return quote.text;
}

// ── Copy defense for transcript selections ──
// VS Code intercepts Cmd/Ctrl+C (and the context menu's Copy) while a webview
// view has focus and afterwards restores focus to the webview's last focused
// element — the composer input. Focusing the input COLLAPSES the document
// selection, so by the time any copy command runs the transcript selection
// is already gone. Four layers, all inside the webview, make the copy work:
//   1. a 'copy' event hook forces the transcript text into any copy command
//      that reaches the iframe while the selection is still alive,
//   2. a capture-phase Cmd/Ctrl+C hook performs the copy ourselves — the
//      live selection wins, and the last captured mark (the quote snapshot,
//      alive until a new click or until focus leaves the webview) stands in
//      once VS Code has already collapsed the selection onto the input,
//   3. a small in-page context menu offers a Copy action that cannot be
//      intercepted (right-click on the transcript with a mark present),
//   4. everything falls back to the host clipboard bridge, which works in
//      the webview iframe no matter what.

function notifyCopied(): void {
    showToast({
        containerId: activeToastContainerId(),
        className: 'notice-toast',
        message: t('msg.copied'),
        durationMs: 1500,
    });
}

function installCopyDefense(): void {
    // Mark abandonment (left-click) clears the mark and cancels the pending
    // quote-capture debounce — see transcript-mark.ts for why there is
    // deliberately no window-blur clearing.
    installTranscriptMarkGuard(() => {
        if (quoteCaptureTimer !== undefined) {
            clearTimeout(quoteCaptureTimer);
            quoteCaptureTimer = undefined;
        }
    });
    // A selection inside the composer wins: the user is explicitly editing
    // there. Only when the focused field has nothing selected do we take over
    // on behalf of the (still alive) transcript selection.
    const focusedFieldHasSelection = (target: EventTarget | null): boolean => {
        const el0 = target as HTMLElement | null;
        const tag = el0?.tagName;
        if (tag !== 'TEXTAREA' && tag !== 'INPUT') return false;
        const start = (el0 as HTMLTextAreaElement).selectionStart;
        const end = (el0 as HTMLTextAreaElement).selectionEnd;
        return start != null && end != null && start !== end;
    };

    // Layer 1, Copilot-style (chatListWidget.handleCopy): while the selection
    // is alive, rewrite the native copy so the paste keeps its shape. The
    // plain flavor skips non-selectable chrome; the rich flavor is a cleaned
    // clone that also strips hover toolbars and reduces webview-only link
    // targets to the labels the reader saw.
    document.addEventListener('copy', (event) => {
        if (focusedFieldHasSelection(event.target)) return;
        const selection = document.getSelection();
        const text = transcriptSelectionText();
        if (!text || !event.clipboardData || !selection) return;
        const transcriptRoot = document.getElementById('messages');
        if (!transcriptRoot) return;
        event.clipboardData.setData('text/plain', text);
        const html = buildTranscriptClipboardHtml(selection, transcriptRoot);
        if (html) event.clipboardData.setData('text/html', html);
        event.preventDefault();
    });

    // Layer 2: only once VS Code's focus restoration has already collapsed
    // the selection does the captured mark stand in. With a live selection
    // the native path runs and layer 1 carries both flavors, so the keydown
    // hook must not preempt it.
    document.addEventListener('keydown', (event) => {
        if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
        if (event.key.toLowerCase() !== 'c') return;
        if (focusedFieldHasSelection(event.target)) return;
        if (transcriptSelectionText()) return;
        const text = copyTargetText();
        if (!text) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        copyText(text, notifyCopied);
    }, true);

}

// Copilot ChatContext parity: the transcript context menu is always
// available. "Copy" copies the selection when one is alive, otherwise the
// response under the cursor (CopyItemAction semantics). Bound to #messages,
// which render() recreates — so this belongs to the per-render path, not the
// once-per-document listener set.
function bindTranscriptContextMenu(): void {
    const messages = document.getElementById('messages');
    if (!messages || messages.dataset.ctxBound === '1') return;
    messages.dataset.ctxBound = '1';
    messages.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        const me = event as MouseEvent;
        const target = me.target as HTMLElement | null;
        const turn = target?.closest?.('.turn-assistant') as HTMLElement | null;
        const idx = parseInt(turn?.querySelector('[data-msg-index]')?.getAttribute('data-msg-index') ?? '-1', 10);
        const responseText = idx >= 0 && state.messages[idx] ? extractText(state.messages[idx]).trim() : '';
        showTranscriptContextMenu(me.clientX, me.clientY, {
            selection: transcriptSelectionText(),
            responseText,
        });
    });
}

let transcriptMenu: HTMLElement | null = null;

function hideTranscriptContextMenu(): void {
    transcriptMenu?.remove();
    transcriptMenu = null;
}

function showTranscriptContextMenu(x: number, y: number, ctx: { selection: string | null; responseText: string }): void {
    hideTranscriptContextMenu();
    const menu = el('div', 'ctx-menu');
    menu.setAttribute('role', 'menu');
    // "Copy" is smart, like Copilot's CopyItemAction: the live selection
    // wins; a dead-selection right-click copies the response under the cursor.
    const copyPayload = ctx.selection ?? (ctx.responseText || null);
    const entries: Array<{ label: string; icon: string; enabled: boolean; run: () => void }> = [
        {
            label: t('ctx.copy'),
            icon: 'codicon-copy',
            enabled: !!copyPayload,
            run: () => { if (copyPayload) copyText(copyPayload, notifyCopied); },
        },
        {
            label: t('ctx.copyAll'),
            icon: 'codicon-copy',
            enabled: state.messages.some((m) => extractText(m).trim()),
            run: () => {
                const all = state.messages.map((m) => extractText(m).trim()).filter(Boolean).join('\n\n');
                if (all) copyText(all, notifyCopied);
            },
        },
    ];
    for (const entry of entries) {
        const item = el('button', 'ctx-menu-item') as HTMLButtonElement;
        item.type = 'button';
        item.setAttribute('role', 'menuitem');
        if (!entry.enabled) item.disabled = true;
        item.innerHTML = `<span class="codicon codicon-${entry.icon} codicon-xs"></span><span>${escHtml(entry.label)}</span>`;
        item.addEventListener('click', (e) => {
            e.stopPropagation();
            entry.run();
            hideTranscriptContextMenu();
        });
        menu.appendChild(item);
    }
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    if (x + rect.width > window.innerWidth - 4) x = Math.max(4, x - rect.width);
    if (y + rect.height > window.innerHeight - 4) y = Math.max(4, y - rect.height);
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    transcriptMenu = menu;
    // Dismiss on any pointerdown outside the menu, on Escape, on scroll, and
    // on resize — the menu is ephemeral by design.
    const onDown = (e: Event): void => {
        if (!transcriptMenu?.contains(e.target as Node)) hideTranscriptContextMenu();
    };
    const onKey = (e: KeyboardEvent): void => {
        if (e.key === 'Escape') hideTranscriptContextMenu();
    };
    const onHide = (): void => hideTranscriptContextMenu();
    setTimeout(() => {
        document.addEventListener('pointerdown', onDown, true);
        document.addEventListener('keydown', onKey, true);
        document.getElementById('messages')?.addEventListener('scroll', onHide);
        window.addEventListener('resize', onHide);
    });
    const cleanup = (): void => {
        document.removeEventListener('pointerdown', onDown, true);
        document.removeEventListener('keydown', onKey, true);
        document.getElementById('messages')?.removeEventListener('scroll', onHide);
        window.removeEventListener('resize', onHide);
    };
    const originalRemove = menu.remove.bind(menu);
    menu.remove = (): void => { cleanup(); originalRemove(); };
}

function updateImageChips(): void {
    const container = document.getElementById('image-chips');
    if (!container) return;
    if (state.pendingImages.length === 0) {
        container.style.display = 'none';
        container.innerHTML = '';
        return;
    }
    container.style.display = '';
    container.innerHTML = state.pendingImages
        .map(
            (src, i) => `
        <span class="image-chip">
            <img class="image-chip-thumb" src="${escAttr(src)}" alt="">
            <button class="image-chip-remove" data-index="${i}" title="${escHtml(t('image.remove'))}">&#10005;</button>
        </span>
    `,
        )
        .join('');
    container.querySelectorAll('.image-chip-remove').forEach((btn) => {
        btn.addEventListener('click', () => {
            const idx = parseInt((btn as HTMLElement).dataset.index ?? '-1', 10);
            if (idx >= 0) {
                state.pendingImages.splice(idx, 1);
                updateImageChips();
            }
        });
    });
}

function updateAttachChips(): void {
    const container = document.getElementById('attach-chips');
    if (!container) return;
    if (state.pendingAttachments.length === 0) {
        container.style.display = 'none';
        container.innerHTML = '';
        return;
    }
    container.style.display = '';
    container.innerHTML = state.pendingAttachments
        .map(
            (a, i) => `
        <span class="attach-chip">
            <span class="codicon codicon-file codicon-xs attach-chip-icon"></span>
            <span class="attach-chip-name" title="${escAttr(a.name)}">${escHtml(a.name)}</span>
            <button class="attach-chip-remove" data-index="${i}" title="${escHtml(t('image.remove'))}" aria-label="${escAttr(t('image.remove'))}">&#10005;</button>
        </span>
    `,
        )
        .join('');
    container.querySelectorAll('.attach-chip-remove').forEach((btn) => {
        btn.addEventListener('click', () => {
            const idx = parseInt((btn as HTMLElement).dataset.index ?? '-1', 10);
            if (idx >= 0) {
                state.pendingAttachments.splice(idx, 1);
                updateAttachChips();
            }
        });
    });
}

// ── Clipboard ──

function copyText(text: string, onCopied: () => void): void {
    clipboardBridge.copy(text, onCopied);
}

const TRANSIENT_FEEDBACK_MS = 1500;

/** Flash a "copied" state, then restore the resting label/icon. Shared by the
 *  code-block and whole-reply copy actions so the timing cannot drift apart. */
function flashTransientFeedback(apply: () => void, restore: () => void): void {
    apply();
    setTimeout(restore, TRANSIENT_FEEDBACK_MS);
}

function bindCopyButtons(root: ParentNode = document): void {
    root.querySelectorAll('.copy-btn:not([data-bound])').forEach((btn) => {
        btn.setAttribute('data-bound', '1');
        btn.addEventListener('click', () => {
            const id = (btn as HTMLElement).dataset.codeId;
            if (!id) return;
            const codeEl = document.getElementById(id);
            if (!codeEl) return;
            copyText(codeEl.textContent ?? '', () => {
                // Copilot's copy feedback: the icon swaps to a check for a beat.
                const icon = btn.querySelector('.codicon');
                if (!icon) return;
                flashTransientFeedback(
                    () => { icon.className = 'codicon codicon-check codicon-xs'; },
                    () => { icon.className = 'codicon codicon-copy codicon-xs'; },
                );
            });
        });
    });
}

/** Whole-reply copy: the hover action on each assistant turn head. The raw
 *  markdown comes from state.messages (the rendered DOM would carry syntax
 * spans and diff markers). */
function bindMessageCopyButtons(): void {
    document.querySelectorAll('.msg-copy-btn:not([data-bound])').forEach((btn) => {
        btn.setAttribute('data-bound', '1');
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const idx = parseInt((btn as HTMLElement).dataset.msgIndex ?? '-1', 10);
            const msg = state.messages[idx];
            const text = msg ? extractText(msg).trim() : '';
            if (!text) return;
            copyText(text, () => {
                const icon = btn.querySelector('.codicon');
                if (!icon) return;
                flashTransientFeedback(
                    () => {
                        icon.className = 'codicon codicon-check codicon-xs';
                        btn.setAttribute('title', t('msg.copied'));
                    },
                    () => {
                        icon.className = 'codicon codicon-copy codicon-xs';
                        btn.setAttribute('title', t('msg.copy'));
                    },
                );
            });
        });
    });
}

const APPLY_DEBOUNCE_MS = 5000;

function bindCodeBlockActions(root: ParentNode = document): void {
    root.querySelectorAll('.apply-btn:not([data-bound])').forEach((btn) => {
        btn.setAttribute('data-bound', '1');
        btn.addEventListener('click', () => {
            const el0 = btn as HTMLElement;
            const id = el0.dataset.applyId;
            if (!id) return;
            const codeEl = document.getElementById(id);
            if (!codeEl) return;
            // 5s debounce: silently ignore repeated clicks (PRD 11.2).
            if (el0.hasAttribute('disabled')) return;
            el0.setAttribute('disabled', '');
            setTimeout(() => { el0.removeAttribute('disabled'); }, APPLY_DEBOUNCE_MS);
            vscode.postMessage({
                type: 'applyPreview',
                code: codeEl.textContent ?? '',
                lang: el0.dataset.applyLang ?? '',
            });
        });
    });

    root.querySelectorAll('.code-block-toggle:not([data-bound])').forEach((btn) => {
        btn.setAttribute('data-bound', '1');
        btn.addEventListener('click', () => {
            const el0 = btn as HTMLElement;
            const id = el0.dataset.toggleId;
            if (!id) return;
            const wrapper = document.getElementById(id)?.closest('.code-block-wrapper');
            if (!wrapper) return;
            const collapsed = wrapper.classList.toggle('code-block-collapsed');
            el0.textContent = collapsed ? t('code.showMore') : t('code.showLess');
        });
    });
}

// ── Slash command menu ──

let slashMenuIndex = 0;
let slashMenuItems: CommandInfo[] = [];

function updateSlashMenu(input: HTMLTextAreaElement): void {
    const menu = document.getElementById('slash-menu');
    if (!menu) return;

    const text = input.value;
    const cursorPos = input.selectionStart;

    const beforeCursor = text.slice(0, cursorPos);
    const slashMatch = beforeCursor.match(/(?:^|\s)(\/\S*)$/);

    const allItems = buildSlashMenuItems();
    if (!slashMatch || allItems.length === 0) {
        hideSlashMenu();
        return;
    }

    const query = slashMatch[1].slice(1).toLowerCase();
    slashMenuItems = rankSlashMenuItems(allItems, query);

    if (slashMenuItems.length === 0) {
        hideSlashMenu();
        return;
    }

    slashMenuIndex = Math.min(slashMenuIndex, slashMenuItems.length - 1);
    renderSlashMenu(menu);
    menu.style.display = '';
}

function buildSlashMenuItems(): CommandInfo[] {
    const items: CommandInfo[] = [];
    // Skills first
    for (const s of state.skills) {
        items.push({
            name: s.name,
            description: s.description,
            source: 'skill',
            label: `/skill:${s.name}`,
        });
    }
    // Then commands
    for (const c of state.commands) {
        items.push({
            ...c,
            label: c.label ?? `/${c.name}`,
        });
    }
    return items;
}

function renderSlashMenu(menu: HTMLElement): void {
    menu.innerHTML = slashMenuItems.map((item, i) => {
        const active = i === slashMenuIndex ? ' slash-item-active' : '';
        const desc = item.description
            ? `<span class="slash-item-desc" title="${escAttr(item.description)}">${escHtml(item.description)}</span>`
            : '';
        return `<div class="slash-item${active}" data-index="${i}">
            <span class="slash-item-name">${escHtml(item.label ?? `/${item.name}`)}</span>
            ${desc}
        </div>`;
    }).join('');

    menu.querySelectorAll('.slash-item').forEach((item) => {
        item.addEventListener('mousedown', (e) => {
            e.preventDefault();
            const idx = parseInt((item as HTMLElement).dataset.index ?? '0', 10);
            selectSlashItem(idx);
        });
    });

    scrollActiveIntoView(menu, '.slash-item-active');
}

function selectSlashItem(index: number): void {
    const input = document.getElementById('input') as HTMLTextAreaElement | null;
    if (!input) return;

    const item = slashMenuItems[index];
    if (!item) return;

    const text = input.value;
    const cursorPos = input.selectionStart;
    const beforeCursor = text.slice(0, cursorPos);
    const slashMatch = beforeCursor.match(/(?:^|\s)(\/\S*)$/);

    if (slashMatch) {
        const matchStart = beforeCursor.length - slashMatch[1].length;
        const replacement = `${item.label ?? `/${item.name}`} `;
        input.value = text.slice(0, matchStart) + replacement + text.slice(cursorPos);
        const newPos = matchStart + replacement.length;
        input.setSelectionRange(newPos, newPos);
    }

    hideSlashMenu();
    input.focus();
}

function hideSlashMenu(): void {
    const menu = document.getElementById('slash-menu');
    if (menu) {
        menu.style.display = 'none';
        menu.innerHTML = '';
    }
    slashMenuItems = [];
    slashMenuIndex = 0;
}

function isSlashMenuVisible(): boolean {
    const menu = document.getElementById('slash-menu');
    return !!menu && menu.style.display !== 'none' && slashMenuItems.length > 0;
}

// ── @-mention completion menu ──

interface MentionMenuItem {
    token: string;
    label: string;
    desc: string;
}

let mentionMenuIndex = 0;
let mentionFiles: string[] = [];
let mentionSymbols: MentionSymbolItem[] = [];
let mentionAnchor = -1;
let mentionQuerySeq = 0;
let mentionPendingRequestId = -1;
const dropPendingRequestIds = new Set<number>();

function requestPathPicker(kinds: ('file' | 'directory' | 'unknown')[]): void {
    const requestId = ++mentionQuerySeq;
    dropPendingRequestIds.add(requestId);
    vscode.postMessage({ type: 'chooseDroppedPaths', kinds, requestId });
}

/** Copilot "Add Context": the paperclip opens the host's fuzzy workspace
 *  file picker (multi-select, browse fallback). Results arrive as a
 *  dropResolved batch, reusing the drop routing. */
function requestAttachmentPicker(): void {
    const requestId = ++mentionQuerySeq;
    dropPendingRequestIds.add(requestId);
    vscode.postMessage({ type: 'pickAttachments', requestId });
}
let mentionDebounce: ReturnType<typeof setTimeout> | undefined;

/** The active `@query` fragment ending at the caret, or null. */
function getMentionFragment(input: HTMLTextAreaElement): { anchor: number; query: string } | null {
    const cursor = input.selectionStart ?? input.value.length;
    const beforeCursor = input.value.slice(0, cursor);
    const match = beforeCursor.match(/(?:^|\s)@([^\s@]*)$/);
    if (!match) return null;
    return { anchor: beforeCursor.length - match[1].length - 1, query: match[1] };
}

function updateMentionMenu(input: HTMLTextAreaElement): void {
    const fragment = getMentionFragment(input);
    if (!fragment) {
        cancelMentionQuery();
        hideMentionMenu();
        return;
    }
    mentionAnchor = fragment.anchor;
    if (mentionDebounce) clearTimeout(mentionDebounce);
    const seq = ++mentionQuerySeq;
    mentionDebounce = setTimeout(() => {
        mentionPendingRequestId = seq;
        vscode.postMessage({ type: 'mentionQuery', query: fragment.query, requestId: seq });
    }, 120);
}

function cancelMentionQuery(): void {
    if (mentionDebounce) clearTimeout(mentionDebounce);
    mentionDebounce = undefined;
    mentionPendingRequestId = -1;
    mentionAnchor = -1;
}

function buildMentionMenuItems(): MentionMenuItem[] {
    const files = mentionFiles.map((p) => ({ token: p, label: p, desc: '' }));
    const symbols = mentionSymbols.map((s) => ({
        token: `${s.path}:${s.line}`,
        label: s.name,
        desc: `${s.kind} · ${s.path}:${s.line}`,
    }));
    return [...files, ...symbols];
}

function renderMentionMenu(): void {
    const menu = document.getElementById('mention-menu');
    if (!menu) return;
    const items = buildMentionMenuItems();
    if (items.length === 0) {
        menu.innerHTML = `<div class="mention-item-empty">${escHtml(t('mention.noResults'))}</div>`;
        mentionMenuIndex = 0;
        menu.style.display = '';
        return;
    }
    mentionMenuIndex = Math.min(mentionMenuIndex, items.length - 1);
    const renderRange = (list: MentionMenuItem[], offset: number) =>
        list.map((item, i) => renderMentionItem(item, offset + i)).join('');
    const fileGroup = mentionFiles.length > 0
        ? `<div class="mention-group">${escHtml(t('mention.groupFiles'))}</div>`
        : '';
    const symbolGroup = mentionSymbols.length > 0
        ? `<div class="mention-group">${escHtml(t('mention.groupSymbols'))}</div>`
        : '';
    menu.innerHTML =
        fileGroup +
        renderRange(items.slice(0, mentionFiles.length), 0) +
        symbolGroup +
        renderRange(items.slice(mentionFiles.length), mentionFiles.length);
    menu.querySelectorAll('.mention-item').forEach((node) => {
        node.addEventListener('mousedown', (e) => {
            e.preventDefault();
            const idx = parseInt((node as HTMLElement).dataset.index ?? '0', 10);
            selectMentionItem(idx);
        });
    });
    menu.style.display = '';

    scrollActiveIntoView(menu, '.mention-item-active');
}

/** Scroll the menu's own scroll container just enough to reveal the item. */
function scrollActiveIntoView(menu: HTMLElement, selector: string): void {
    menu.querySelector(selector)?.scrollIntoView({ block: 'nearest' });
}

function renderMentionItem(item: MentionMenuItem, i: number): string {
    const active = i === mentionMenuIndex ? ' mention-item-active' : '';
    const desc = item.desc ? `<span class="mention-item-desc">${escHtml(item.desc)}</span>` : '';
    return `<div class="mention-item${active}" data-index="${i}">
        <span class="mention-item-name">@${escHtml(item.label)}</span>
        ${desc}
    </div>`;
}

function selectMentionItem(index: number): void {
    const input = document.getElementById('input') as HTMLTextAreaElement | null;
    if (!input) return;
    // The anchor may be stale if the caret moved since the popup opened
    // (e.g. a click elsewhere). Revalidate against the live fragment.
    const fragment = getMentionFragment(input);
    if (!fragment) {
        cancelMentionQuery();
        hideMentionMenu();
        return;
    }
    mentionAnchor = fragment.anchor;
    const item = buildMentionMenuItems()[index];
    if (!item) return;
    const cursor = input.selectionStart ?? input.value.length;
    const replacement = `@${item.token} `;
    input.value = input.value.slice(0, mentionAnchor) + replacement + input.value.slice(cursor);
    const newPos = mentionAnchor + replacement.length;
    input.setSelectionRange(newPos, newPos);
    if (!state.mentions.includes(item.token)) state.mentions.push(item.token);
    cancelMentionQuery();
    hideMentionMenu();
    input.focus();
}

/** Insert a filesystem path as ordinary prompt text. */
function insertDroppedPathAtCursor(path: string): void {
    const input = document.querySelector<HTMLTextAreaElement>('#input');
    if (!input || input.disabled) return;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const prefix = start > 0 && !/\s/.test(input.value[start - 1]) ? ' ' : '';
    // A bare absolute path such as /new could otherwise be dispatched as a
    // slash command when it is the first item in the composer.
    const value = `"${path.replace(/"/g, '\\"')}"`;
    const replacement = `${prefix}${value} `;
    input.value = input.value.slice(0, start) + replacement + input.value.slice(end);
    input.setSelectionRange(start + replacement.length, start + replacement.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
}
function hideMentionMenu(): void {
    const menu = document.getElementById('mention-menu');
    if (menu) {
        menu.style.display = 'none';
        menu.innerHTML = '';
    }
    mentionFiles = [];
    mentionSymbols = [];
    mentionMenuIndex = 0;
}

function isMentionMenuVisible(): boolean {
    const menu = document.getElementById('mention-menu');
    // A "no results" hint must not swallow Enter — only real items do.
    return !!menu && menu.style.display !== 'none' && buildMentionMenuItems().length > 0;
}

// ── Helpers ──

let userHasScrolled = false;
let isProgrammaticScroll = false;
let holdAutoScroll = false;
let scrollIntentDown = false;

function holdScrollAfterSend(): void {
    holdAutoScroll = true;
    userHasScrolled = true;
    updateScrollButton();
}

function scrollToBottom(force = false): void {
    if (userHasScrolled && !force) return;
    const messages = document.getElementById('messages');
    if (messages) {
        isProgrammaticScroll = true;
        // Following the stream is not an animated journey: forced jumps
        // (open/load/switch) and per-frame auto-scroll both land instantly.
        // Smooth is reserved for the explicit "scroll to bottom" button.
        messages.scrollTo({ top: messages.scrollHeight, behavior: 'instant' });
    }
}

/** User-intent jump: the one path that animates. */
function scrollToBottomAnimated(): void {
    const messages = document.getElementById('messages');
    if (!messages) return;
    isProgrammaticScroll = true;
    messages.scrollTo({ top: messages.scrollHeight, behavior: 'smooth' });
}

function isNearBottom(): boolean {
    const messages = document.getElementById('messages');
    if (!messages) return true;
    return messages.scrollHeight - messages.scrollTop - messages.clientHeight < 50;
}

function updateScrollButton(): void {
    const btn = document.getElementById('btn-scroll-bottom');
    if (!btn) return;
    if (userHasScrolled) {
        btn.classList.add('visible');
    } else {
        btn.classList.remove('visible');
    }
}

function bindScrollListener(): void {
    const messages = document.getElementById('messages');
    if (!messages) return;

    // Detect user-initiated scroll intent immediately
    messages.addEventListener('wheel', (e) => {
        isProgrammaticScroll = false;
        scrollIntentDown = e.deltaY > 0;
        if (e.deltaY < 0) {
            userHasScrolled = true;
            updateScrollButton();
        } else if (e.deltaY > 0 && isNearBottom()) {
            holdAutoScroll = false;
            userHasScrolled = false;
            updateScrollButton();
        }
    }, { passive: true });

    messages.addEventListener('touchstart', () => {
        isProgrammaticScroll = false;
        scrollIntentDown = true;
        userHasScrolled = true;
        updateScrollButton();
    }, { passive: true });
    messages.addEventListener('pointerdown', event => {
        if (event.target === messages) {
            isProgrammaticScroll = false;
            scrollIntentDown = true;
        }
    });

    // The scroll event handles both taking control and resetting.
    // Manual scrolling must always beat auto-scroll: the instant the user
    // moves away from the bottom, auto-scroll cedes priority.
    messages.addEventListener('scroll', () => {
        if (isProgrammaticScroll) {
            isProgrammaticScroll = false;
            return;
        }
        if (isNearBottom() && (!holdAutoScroll || scrollIntentDown)) {
            holdAutoScroll = false;
            userHasScrolled = false;
        } else {
            userHasScrolled = true;
        }
        scrollIntentDown = false;
        updateScrollButton();
    });
}

// ── Init ──
// Preload the markdown engine chunk in parallel with the shell render so the
// first content frame can highlight immediately.
void prepareMarkdown();
render();
// The host pushes the full snapshot when it resolves the view, but those
// posts race the document reload whenever VS Code re-creates the webview
// (hide/show) and can be lost entirely — leaving a welcome screen with no
// conversation until the next state change. The webview knows when its own
// script is live, so it asks for the snapshot itself; marking it as a
// history replace lands the restoring frame on the newest message.
historyReplacePending = { from: state.sessionId, rewrite: true };
vscode.postMessage({ type: 'getState' });
vscode.postMessage({ type: 'getSkills' });
// The model list carries the thinking levels; without it the panel-scoped
// Ctrl/Cmd+. shortcut had nothing to cycle until the model picker was opened once.
vscode.postMessage({ type: 'getModels' });
// Keyboard context: the host scopes panel-only keybindings (new chat, Esc to
// stop, …) on `pi-agent.chatFocused`. Only real focus events flip it, so the
// context can never claim the panel while an editor has focus.
const reportFocus = (): void => {
    vscode.postMessage({ type: 'chatFocusChanged', focused: document.hasFocus() });
};
window.addEventListener('focus', reportFocus);
window.addEventListener('blur', reportFocus);
window.addEventListener('resize', () => { fitFooterModel(); fitTabs(); });
