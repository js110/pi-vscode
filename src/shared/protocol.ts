import type { ImagePayload } from './image-input';

/** Single-writer session occupancy marker (PRD 9.8, presentation layer only). */
export type SessionOccupancy = 'none' | 'occupiedByOther' | 'releasedByOther' | 'lostLock';

export interface ContextUsageInfo {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
}

/** Cache-warming mode mirror of Pi's CACHE_WARMING_MODES. */
export type CacheWarmingMode = 'off' | 'streaming' | 'idle';

/** The warm/stop decision Pi's cache warmer reached for a turn, surfaced
 *  from the emitCacheWarmingDecision extension hook (mirrors the SDK event). */
export interface CacheWarmingDecisionInfo {
    phase: 'streaming' | 'idle';
    warmCost: number;
    missCost: number;
    continuationProbability: number;
    expectedSavings: number;
    economicsAvailable: boolean;
    action: 'warm' | 'stop';
}

/** Runtime status snapshot of Pi's cache warmer (mirrors the SDK getter). */
export interface CacheWarmingStatusInfo {
    state: 'inactive' | 'scheduled' | 'refreshing';
    reason?: string;
    nextWarmAt?: number;
}

export interface SettingsData {
    apiProvider: string;
    apiKeySet: boolean;
    authMethod: 'env' | 'pi-login' | 'manual' | 'none';
    defaultModel: string;
    thinkingLevel: string;
    autoApproveTools: boolean;
    allowedTools: string[];
    /** Tool denylist applied after `allowedTools` (SDK `excludeTools`). */
    excludeTools: string[];
    /** Enable Pi's codemode tool (`+codemode`) on new sessions. */
    enableCodemode: boolean;
    /** Enable Pi's tool_search tool (`+tool_search`) on new sessions. */
    enableToolSearch: boolean;
    autoSaveSessions: boolean;
    sessionStoragePath: string;
    contextUsageWarningThreshold: number;
    /** Panel type-scale base in px; the whole ramp derives from it (Cline-style). */
    fontSize: number;
    /** Active skin id (see shared/skins.ts). */
    skin: string;
    /** Webview URI of the uploaded custom-skin image, when one exists. */
    customSkinUrl?: string;
    /** Backdrop strength of the uploaded image, 5–80 (percent). */
    customSkinOpacity: number;
    /** Effective cache-warming mode (VS Code config; Pi's native default is
     *  "streaming" and is only overridden here when explicitly set). */
    cacheWarming: string;
    /** Webview URI of the uploaded Pi avatar image, when one exists. */
    piAvatarUrl?: string;
    /** Webview URI of the uploaded user avatar image, when one exists. */
    userAvatarUrl?: string;
    /** Where Pi's `/share` uploads go: `auto`, `gist`, or `radius` (Pi 1.3.0+). */
    sessionShareDestination: string;
    /** `secondary` (Secondary Side Bar) or `primary` (Activity Bar). */
    panelLocation: string;
    /** Which key sends a prompt; see `ComposerSendMode`. */
    sendKey: string;
    /** Enter while Pi is working: `steer` or `queue`; see `FollowUpDelivery`. */
    followUpDelivery: string;
}

export interface ToolCallPendingInfo {
    toolCallId: string;
    toolName: string;
    args: any;
}

export type ApprovalScope = 'session' | 'global';

export type Lang = 'en' | 'zh';

/** Diff preview for applying a chat code block to a file (PRD C3). */
export interface ApplyPreviewInfo {
    previewId: string;
    targetPath: string;
    isNew: boolean;
    diff: string;
    addedLines: number;
    removedLines: number;
    code: string;
}

export interface ApprovalRuleInfo {
    tool: string;
    createdAt: number;
}

/** SecretStorage key namespace for per-provider API keys (upgrade-stable, AC-OP-04). */
export const API_KEY_PREFIX = 'pi-agent.apiKey.';

export interface FileChangeInfo {
    filePath: string;
    toolCallId: string;
    toolName: string;
    isNew: boolean;
    diff?: string;
    addedLines: number;
    removedLines: number;
    turnIndex: number;
}

export interface TabInfo {
    id: string;
    name: string;
    isActive: boolean;
    isStreaming: boolean;
    hasNotification: boolean;
    /** A dialog, tool approval or compaction prompt waits for the user while
     *  the tab is in the background (Pi's `blocked` program status). */
    needsAttention?: boolean;
}

/** How Pi will deliver a message that was submitted while a run is in flight.
 *  Mirrors the SDK queue: `steer` lands after the current tool batch (before
 *  the next LLM call), `followUp` waits for the whole run to finish. */
export type QueuedMessageKind = 'steer' | 'followUp';

export interface QueuedMessage {
    text: string;
    kind: QueuedMessageKind;
    /** Prepared image attachments. Stays host-side: only `text`/`kind`
     *  are copied into the state frame (base64 payloads are too large). */
    images?: ImagePayload[];
}

/** Checkpoint timeline for the step controls: `position` of `total` turns are
 *  applied (0 = everything undone, total = head), so ◀ works while position > 0
 *  and ▶ while position < total. */
export interface CheckpointNavInfo {
    position: number;
    total: number;
}

export interface SerializedAgentState {
    runOutcome?: 'completed' | 'cancelled' | 'failed';
    extensionUi?: ExtensionUiState;
    /** Omitted when unchanged since the last frame (T16 incremental stateSync). */
    messages?: any[];
    model?: { provider: string; id: string; name?: string };
    thinkingLevel?: string;
    isStreaming: boolean;
    streamingMessage?: any;
    errorMessage?: string;
    tools: string[];
    /** Active tools whose server declares them read-only (MCP `readOnlyHint`). */
    readOnlyTools?: string[];
    sessionId?: string;
    sessionName?: string;
    contextUsage?: ContextUsageInfo;
    fileChanges?: FileChangeInfo[];
    rollbackPoint?: number | null;
    checkpointNav?: CheckpointNavInfo;
    tabs?: TabInfo[];
    activeTabId?: string;
    streamingText?: string;
    streamingThinking?: string;
    isThinking?: boolean;
    thinkingStartTime?: number;
    streamingThinkingDuration?: number;
    queuedMessages?: QueuedMessage[];
    compactionPrompt?: number | null;
    /** True while a compaction run (manual /compact or accepted prompt) is in
     *  flight — drives the in-progress banner in the webview. */
    compactionInFlight?: boolean;
    supportsImages?: boolean;
    occupancy?: SessionOccupancy;
    cacheWarmingStatus?: CacheWarmingStatusInfo;
    cacheWarmingDecision?: CacheWarmingDecisionInfo;
    pendingApprovals?: ToolCallPendingInfo[];
}

export interface SessionTreeEntryInfo {
    id: string;
    parentId: string | null;
    depth: number;
    kind: string;
    text: string;
    label?: string;
    timestamp?: string;
    current: boolean;
}

export interface ExtensionUiDialog {
    id: string;
    kind: 'select' | 'confirm' | 'input' | 'editor';
    title: string;
    message?: string;
    options?: string[];
    value?: string;
}
export interface ExtensionUiState {
    statuses: Record<string, string>;
    widgets: Record<string, { lines: string[]; placement: 'aboveEditor' | 'belowEditor' }>;
    workingMessage?: string;
    workingVisible?: boolean;
    title?: string;
    toolsExpanded?: boolean;
    dialog?: ExtensionUiDialog;
    custom?: { id: string; lines: string[]; title: string };
}

export interface ModelInfo {
    provider: string;
    id: string;
    name?: string;
    supportsImages?: boolean;
}

export interface SkillInfo {
    name: string;
    description: string;
    filePath: string;
    source: string;
    disableModelInvocation: boolean;
}

export interface CommandInfo {
    name: string;
    description: string;
    source: 'extension' | 'builtin' | 'skill' | 'prompt';
    /** Display label for slash menu (e.g. "/skill:name" or "/tree"). Falls back to "/{name}". */
    label?: string;
}

export interface SessionInfo {
    id: string;
    name?: string;
    path: string;
    lastModified?: number;
    /** Session pinned to the top of the panel by the user. */
    pinned?: boolean;
    /** Content-match excerpt when this list is a full-text search result. */
    snippet?: string;
}

export type ConfigStatus = 'not-found' | 'ok' | 'partial' | 'error';

export type ConfigSource = 'agentDir' | 'models' | 'skills';

export interface ConfigIssue {
    source: ConfigSource;
    message: string;
}

/** Read-only discovery of the user's Pi configuration (~/.pi/agent). */
export interface PiConfigSnapshot {
    status: ConfigStatus;
    agentDir: string;
    agentDirExists: boolean;
    providers: string[];
    models: ModelInfo[];
    skills: SkillInfo[];
    errors: ConfigIssue[];
    discoveredAt: number;
}

// Webview -> Extension messages
/** Which key sends a prompt from the composer (`pi-agent.sendKey`). */
export type ComposerSendMode = 'enter' | 'modEnter' | 'smart';

/** What Enter does while a run is in flight (`pi-agent.followUpDelivery`). The
 *  modifier key picks the other one for that single message. */
export type FollowUpDelivery = 'steer' | 'queue';

/** Host-initiated UI actions. The webview owns the DOM, so VS Code chrome
 *  (view/title menus, keybindings scoped to `pi-agent.chatFocused`, the
 *  command palette) only names the action and the panel performs it. */
export type UiCommand = 'focusComposer' | 'sessions' | 'toggleFocusView' | 'switchTab' | 'cycleThinking' | 'slashMenu' | 'insertText';

/** Arguments of the parameterized UI commands (keybindings pass them through
 *  `args`; see `pi-agent.switchTab` / `pi-agent.cycleThinking`). */
export interface UiCommandArgs {
    /** `switchTab`: 0-based position of the tab to activate. */
    index?: number;
    /** `switchTab`: relative move (+1 next, −1 previous, wrapping). `cycleThinking`: direction. */
    delta?: number;
    /** `insertText`: text to add to the composer at the caret ("Add to chat" entry points). */
    text?: string;
}

/** Coarse bucket of `ColorThemeKind`, mirrored onto the webview document so CSS
 *  can tune values that depend on the theme being light or dark (VS Code's own
 *  extensions set the same attribute on their webviews). */
export type ThemeKind = 'dark' | 'light' | 'hc-dark' | 'hc-light';

export type ClientMessage =
    /** The chat document gained or lost focus. Mirrors the
     *  `pi-agent.chatFocused` context key so panel-only keybindings never fire
     *  while an editor has focus. Driven by real focus events only. */
    | { type: 'chatFocusChanged'; focused: boolean }
    | { type: 'getSessionTree' }
    | { type: 'navigateSessionTree'; entryId: string; summarize: boolean; instructions?: string }
    | { type: 'labelSessionTree'; entryId: string; label: string }
    | { type: 'extensionUiResponse'; id: string; value?: string; cancelled?: boolean }
    | { type: 'extensionUiInput'; id: string; data: string; width?: number }
    | { type: 'extensionUiClose'; id: string }
    | { type: 'composerChanged'; text: string }
    | { type: 'prompt'; text: string; images?: string[]; mentions?: string[]; attachContents?: { name: string; content: string }[]; attachPaths?: string[]; bypassSlashCommands?: boolean; quotedText?: string }
    /** Roll the session back to the start of `turn` (user-turn ordinal) and
     *  send `text` as the replacement prompt (edit / regenerate). */
    | { type: 'replayTurn'; turn: number; text: string; images?: string[] }
    | { type: 'steer'; text: string; images?: string[]; quotedText?: string }
    | { type: 'followUp'; text: string; images?: string[]; quotedText?: string }
    | { type: 'abort' }
    | { type: 'getModels' }
    /** Lazily ask the host to run Pi config discovery (model picker banner).
     *  Discovery is deferred off the panel-open path. */
    | { type: 'getConfig' }
    | { type: 'setModel'; provider: string; modelId: string }
    | { type: 'setThinkingLevel'; level: string }
    | { type: 'newSession' }
    | { type: 'loadSession'; sessionPath: string; openTree?: boolean }
    | { type: 'renameSession'; name: string; sessionPath?: string }
    | { type: 'getSessions' }
    | { type: 'deleteSession'; sessionPath: string }
    | { type: 'togglePinSession'; sessionPath: string }
    | { type: 'searchSessions'; query: string; requestId: number }
    | { type: 'chooseDroppedPaths'; kinds: ('file' | 'directory' | 'unknown')[]; requestId: number }
    /** Copilot-style "Add Context" picker: fuzzy workspace file search plus
     *  a browse entry, multi-select. Results arrive via `dropResolved`. */
    | { type: 'pickAttachments'; requestId: number }
    | { type: 'getState' }
    | { type: 'approveToolCall'; toolCallId: string }
    | { type: 'rejectToolCall'; toolCallId: string }
    | { type: 'rememberToolApproval'; toolCallId: string; scope: ApprovalScope }
    | { type: 'openFile'; filePath: string }
    | { type: 'openDiff'; filePath: string; toolCallId: string }
    | { type: 'undoFileChange'; filePath: string; toolCallId: string }
    | { type: 'applyHunks'; filePath: string; toolCallId: string; hunkIndices: number[] }
    | { type: 'restoreCheckpoint'; messageIndex: number }
    | { type: 'redoCheckpoint' }
    | { type: 'stepCheckpoint'; direction: 'prev' | 'next' }
    | { type: 'confirmAction'; action: string; message: string; payload?: any }
    | { type: 'createTab' }
    | { type: 'closeTab'; tabId: string }
    | { type: 'switchTab'; tabId: string }
    | { type: 'openSettings' }
    | { type: 'getSkills' }
    | { type: 'queueMessage'; text: string; images?: string[]; quotedText?: string }
    | { type: 'editQueuedMessage'; index: number; text: string }
    | { type: 'removeQueuedMessage'; index: number }
    | { type: 'cancelQueue' }
    | { type: 'refreshConfig' }
    | { type: 'applyPreview'; code: string; lang: string }
    | { type: 'applyConfirm'; previewId: string }
    | { type: 'applyCancel'; previewId: string }
    | { type: 'compactionAccept' }
    | { type: 'compactionDismiss' }
    | { type: 'mentionQuery'; query: string; requestId: number }
    | { type: 'dropFiles'; uris: string[]; requestId: number }
    | { type: 'sessionTakeover' }
    | { type: 'dismissSelection' }
    /** Clipboard write routed through the extension host: navigator.clipboard
     *  is rejected/absent inside VS Code's cross-origin webview iframe
     *  (microsoft/vscode#182642), so the webview falls back to this bridge
     *  where vscode.env.clipboard always works. */
    | { type: 'copyText'; text: string; requestId: number };

// Settings webview -> Extension messages
export type SettingsClientMessage =
    | { type: 'getSettings' }
    | { type: 'updateSetting'; key: string; value: any }
    | { type: 'setApiKey'; provider: string; key: string }
    | { type: 'clearApiKey'; provider: string }
    | { type: 'getSkills' }
    | { type: 'getApprovalRules' }
    | { type: 'revokeApprovalRule'; tool: string }
    | { type: 'clearApprovalRules' }
    /** Open the OS picker and store the chosen image as the custom skin. */
    | { type: 'setCustomSkin' }
    /** Delete the uploaded image and fall back to the default skin. */
    | { type: 'clearCustomSkin' }
    /** Open the OS picker and store the chosen image as the Pi avatar. */
    | { type: 'setPiAvatar' }
    /** Delete the uploaded Pi avatar and fall back to the default π marker. */
    | { type: 'clearPiAvatar' }
    /** Open the OS picker and store the chosen image as the user avatar. */
    | { type: 'setUserAvatar' }
    /** Delete the uploaded user avatar and fall back to the "Me" chip. */
    | { type: 'clearUserAvatar' };

// Extension -> Webview messages
export interface MentionSymbolItem {
    name: string;
    kind: string;
    path: string;
    line: number;
}

/** Per-URI outcome of a drag-and-drop or attachment-pick resolution. */
export interface DropResolveResult {
    status: 'path' | 'invalid' | 'limit';
    /** Absolute filesystem path. */
    path?: string;
    /** True when `path` names a directory (attached as a path reference). */
    directory?: boolean;
    /** data: URL for an image file the host already read (thumbnail chip). */
    image?: string;
}

/** Display info for the active editor selection (Copilot-style chip). */
export interface SelectionContextInfo {
    /** Workspace-relative posix display path. */
    path: string;
    /** 1-based inclusive bounds. */
    startLine: number;
    endLine: number;
}

export type ServerMessage =
    | { type: 'sessionTree'; tabId: string; entries: SessionTreeEntryInfo[] }
    | { type: 'composerText'; tabId: string; text: string }
    | { type: 'ready' }
    | { type: 'stateSync'; state: SerializedAgentState; images?: Record<string, string> }
    | { type: 'selectionChanged'; selection: SelectionContextInfo | null }
    | { type: 'editorFileChanged'; path: string | null; displayPath?: string }
    | { type: 'agentEvent'; event: any }
    | { type: 'models'; models: ModelInfo[]; current?: ModelInfo; thinkingLevel?: string; availableThinkingLevels?: string[]; supportsThinking?: boolean }
    | { type: 'modelChanged'; model: ModelInfo; thinkingLevel?: string }
    | { type: 'sessions'; sessions: SessionInfo[]; currentSessionId?: string }
    | { type: 'sessionSearchResults'; tabId: string; requestId: number; sessions: SessionInfo[]; currentSessionId?: string }
    /** User applied a subset of a diff's hunks in the chat panel. */
    | { type: 'hunksApplied'; toolCallId: string; ok: boolean; message?: string }
    | { type: 'sessionChanged'; sessionId: string }
    | { type: 'fileChange'; change: FileChangeInfo }
    | { type: 'confirmResult'; action: string; confirmed: boolean; payload?: any }
    | { type: 'toolCallPending'; pending: ToolCallPendingInfo }
    | { type: 'toolCallResolved'; toolCallId: string }
    | { type: 'approvalTrace'; toolCallId: string; toolName: string; scope: ApprovalScope }
    | { type: 'skills'; skills: SkillInfo[]; commands?: CommandInfo[] }
    | { type: 'configState'; config: PiConfigSnapshot }
    | { type: 'langChanged'; lang: Lang }
    /** The user picked another skin; swap `data-skin` without reloading. */
    | { type: 'skinChanged'; skin: string; customSkinUrl?: string; customSkinOpacity?: number }
    /** An avatar (re)uploaded or cleared; swap the CSS variables live. */
    | { type: 'avatarChanged'; piAvatarUrl?: string; userAvatarUrl?: string }
    | { type: 'applyPreviewResult'; tabId: string; preview: ApplyPreviewInfo }
    | { type: 'applyResult'; previewId: string; ok: boolean; message?: string }
    | { type: 'compactionResult'; ok: boolean; message?: string; benign?: boolean }
    | { type: 'mentionResults'; requestId: number; files: string[]; symbols: MentionSymbolItem[] }
    | { type: 'dropResolved'; requestId: number; results: DropResolveResult[] }
    | { type: 'uiCommand'; command: UiCommand; args?: UiCommandArgs }
    /** The active color theme changed; `kind` is one of dark / light /
     *  hc-dark / hc-light and lands on `<html data-vscode-theme-kind>`. */
    | { type: 'themeKindChanged'; kind: ThemeKind }
    /** Composer key behavior settings changed (also re-sent on the getState handshake). */
    | { type: 'composerSettingsChanged'; sendKey: ComposerSendMode; followUpDelivery: FollowUpDelivery }
    /** Result of a host-side copyText write; ok=false carries the reason. */
    | { type: 'clipboardResult'; requestId: number; ok: boolean; message?: string }
    | { type: 'error'; message: string };

// Extension -> Settings webview messages
export type SettingsServerMessage =
    | { type: 'settings'; data: SettingsData }
    | { type: 'settingChanged'; key: string; value: any }
    | { type: 'skills'; skills: SkillInfo[] }
    | { type: 'approvalRules'; rules: ApprovalRuleInfo[] }
    | { type: 'langChanged'; lang: Lang }
    | { type: 'error'; message: string };
