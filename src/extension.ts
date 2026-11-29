import * as vscode from 'vscode';
import * as path from 'path';
import { PiSessionManager } from './pi/session';
import { SidebarProvider, supportsSecondarySidebarContribution } from './providers/sidebar';
import { TabManager, type Tab, type TabFactory, type TabManagerAdapters } from './providers/tab';
import { StatusBarManager } from './providers/status-bar';
import { SettingsPanel } from './providers/settings-panel';
import { resolveDisplayLang } from './providers/lang';
import { extractAssistantText } from './utils/assistant-text';

import { DiffManager, DiffContentProvider } from './providers/diff';
import { CheckpointManager } from './providers/checkpoint';
import { ApplyManager } from './providers/apply';
import { InlineChatManager } from './providers/inline-chat';
import { SelectionContextTracker } from './providers/selection-context';
import { CommitMessageManager, type CommitGitApi } from './providers/commit-message';
import { createNodeLockDeps } from './pi/session-lock';
import { getModelRuntime } from './pi/auth';
import { getModelRegistry, findConfiguredModel } from './pi/models';
import { setLang, t, thinkingLevelLabel } from './shared/i18n';
import { humanizeErrorMessage } from './shared/error-copy';
import { setSdkProbeCacheDir, getSdkSource } from './pi/compat';
import { fuzzyFilterFiles, MAX_MENTION_RESULTS } from './shared/mention';
import {
    buildSelectionPrompt,
    buildFilesPrompt,
    isSelectionTooLarge,
    languageIdForPath,
    selectionLineRange,
    MAX_SELECTION_CHARS,
    buildProblemPrompt,
    buildScmChangePrompt,
    buildTerminalContext,
} from './providers/send-to-pi';
import { createSessionPins } from './utils/session-pins';
import { parseGlobalRules, type GlobalRuleStore } from './pi/approval-memory';
import { createBridge } from './bridge/server';
import type { BridgeContext } from './bridge/types';
import type { MentionSymbolItem, ServerMessage } from './shared/protocol';
import { copyCommandText, firstLine, relativePathInRepo, resolveProblems, uriCandidates, type CopyBridge } from './providers/add-to-chat';
import { resolveDroppedFiles } from './providers/drop-files';

let bridgeContext: BridgeContext | undefined;
/** The sidebar provider once activation created it (module-level helpers reach it). */
let composerTarget: SidebarProvider | undefined;

interface ScmGitApi {
    /** `diffWithHEAD` takes a repository-relative path (or nothing for the whole tree). */
    repositories: Array<{ rootUri: vscode.Uri; diffWithHEAD(resource?: string): Promise<string> }>;
}

const APPROVAL_RULES_KEY = 'pi-agent.approvalRules.global';

/** VS Code's clipboard and command runner, as `copyCommandText` needs them. */
const vsCodeCopyBridge: CopyBridge = {
    read: () => Promise.resolve(vscode.env.clipboard.readText()),
    write: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
    run: (command) => Promise.resolve(vscode.commands.executeCommand(command)),
};

/** Terminal text through VS Code's own copy command; undefined when there was
 *  nothing to copy. A copy command that found nothing leaves the clipboard as
 *  it was, and that stale content is never taken for terminal output. */
async function terminalTextThroughCopy(copyCommand: string): Promise<string | undefined> {
    return vscode.env.clipboard ? copyCommandText(vsCodeCopyBridge, copyCommand) : undefined;
}

/** The Uris a context-menu command received. The Source Control view passes one
 *  `{ resourceUri }` per resource, Explorer passes Uris; some menus pass arrays. */
function urisFromMenuArgs(args: unknown[]): vscode.Uri[] {
    const out: vscode.Uri[] = [];
    for (const candidate of uriCandidates(args)) {
        const uri = candidate instanceof vscode.Uri
            ? candidate
            : vscode.Uri.file((candidate as { fsPath: string }).fsPath);
        if (!out.some((u) => u.toString() === uri.toString())) out.push(uri);
    }
    return out;
}

/** Open the panel and drop context into the composer of the surface that was
 *  revealed — never into every open draft (the side bar and an editor tab hold
 *  separate composers). */
async function addToComposer(text: string): Promise<void> {
    if (!composerTarget) return;
    const surface = await composerTarget.reveal();
    if (!surface) return;
    composerTarget.insertComposerText(text, surface);
}

/** The editor lightbulb: `Fix with Pi` for each problem at the caret and once
 *  for all of them. This is the entry point that works on every supported VS
 *  Code version (the Problems panel has no extension menu). */
class FixWithPiCodeActions implements vscode.CodeActionProvider {
    static readonly metadata: vscode.CodeActionProviderMetadata = { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] };

    provideCodeActions(document: vscode.TextDocument, range: vscode.Range | vscode.Selection): vscode.CodeAction[] {
        const overlaps = (d: vscode.Diagnostic) => d.range.start.isBeforeOrEqual(range.end) && d.range.end.isAfterOrEqual(range.start);
        const diagnostics = vscode.languages.getDiagnostics(document.uri).filter(overlaps);
        const make = (title: string, forDiagnostics: vscode.Diagnostic[]): vscode.CodeAction => {
            const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
            action.diagnostics = forDiagnostics;
            action.command = { command: 'pi-agent.fixProblem', title, arguments: forDiagnostics.map((d) => ({ marker: d, resource: document.uri })) };
            return action;
        };
        const actions = diagnostics.slice(0, 3).map((d) => make(`${t('add.fixWithPi')}: ${firstLine(d.message).slice(0, 80)}`, [d]));
        if (diagnostics.length > 1) actions.push(make(t('add.fixAllWithPi', { n: diagnostics.length }), diagnostics));
        return actions;
    }
}

// Completion notifications below this many seconds are noise, not signal.
const NOTIFY_MIN_DURATION_SEC = 5;

function formatDurationSec(durationSec: number): string {
    const total = Math.max(1, Math.round(durationSec));
    if (total < 60) return `${total}s`;
    return `${Math.floor(total / 60)}m ${total % 60}s`;
}

/** Markdown preamble for the bug-report summary (SDK copy/version first —
 *  that's what a maintainer needs to reproduce). */
function buildDiagnosticMarkdown(manager: TabManager, summary: string): string {
    const session = manager.activeTab?.session;
    const src = getSdkSource();
    const sdkLine = src
        ? `Pi SDK: ${src.source} v${src.version}${src.reason ? ` (bundled fallback: ${src.reason})` : ''}`
        : 'Pi SDK: unknown';
    const model = session?.getCurrentModel();
    const modelLine = model ? `${model.provider}/${model.id}` : 'none';
    const sessionName = session?.getSessionName();
    const sessionPath = session?.getCurrentSessionPath();
    return [
        `# Pi Diagnostic Summary`,
        '',
        `- Generated: ${new Date().toLocaleString()}`,
        `- Model: ${modelLine}`,
        `- Session: ${sessionName ?? 'Untitled'}${sessionPath ? `\`${sessionPath}\`` : ''}`,
        `- ${sdkLine}`,
        '',
        '---',
        '',
        summary,
        '',
    ].join('\n');
}

// ── @-mention workspace glue (AC-FN-21/22) ──

const MENTION_FILE_TTL_MS = 5000;
const MENTION_FILE_SNAPSHOT_LIMIT = 3000;
const MENTION_SEARCH_EXCLUDE = '**/{node_modules,.git}/**';
const MENTION_READ_HARD_CAP = 5 * 1024 * 1024;

let mentionFileSnapshot: { at: number; files: string[] } | null = null;

/** Full workspace file snapshot for the attachment picker (Copilot's "Add
 *  Context" flow runs the fuzzy match itself inside the QuickPick). */
async function workspaceFileList(): Promise<string[]> {
    if (!mentionFileSnapshot || Date.now() - mentionFileSnapshot.at > MENTION_FILE_TTL_MS) {
        const uris = await vscode.workspace.findFiles(
            '**/*',
            MENTION_SEARCH_EXCLUDE,
            MENTION_FILE_SNAPSHOT_LIMIT,
        );
        mentionFileSnapshot = {
            at: Date.now(),
            files: uris.map((u) => vscode.workspace.asRelativePath(u).replace(/\\/g, '/')),
        };
    }
    return mentionFileSnapshot.files;
}

async function searchWorkspaceFiles(query: string): Promise<string[]> {
    const files = await workspaceFileList();
    return fuzzyFilterFiles(files, query, MAX_MENTION_RESULTS);
}

async function searchWorkspaceSymbols(query: string): Promise<MentionSymbolItem[]> {
    if (!query.trim()) return [];
    try {
        const infos = await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
            'vscode.executeWorkspaceSymbolProvider',
            query,
        );
        if (!Array.isArray(infos)) return [];
        return infos.slice(0, 30).map((si) => ({
            name: si.name,
            kind: vscode.SymbolKind[si.kind] ?? 'Symbol',
            path: vscode.workspace.asRelativePath(si.location.uri).replace(/\\/g, '/'),
            line: si.location.range.start.line + 1,
        }));
    } catch {
        return []; // AC-FN-22: no symbol index → file-only degradation.
    }
}

async function resolveMentionPath(relPath: string): Promise<string | null> {
    const folders = vscode.workspace.workspaceFolders;
    const parts = relPath.split('/');
    if (!folders || parts.includes('..')) return null;
    for (const folder of folders) {
        const uri = vscode.Uri.joinPath(folder.uri, ...parts);
        try {
            const stat = await vscode.workspace.fs.stat(uri);
            if (stat.type === vscode.FileType.File) return uri.fsPath;
        } catch {
            // Not in this workspace root — try the next one.
        }
    }
    // Multi-root workspaces: asRelativePath prefixes the root's name
    // ("root-name/src/a.ts"). Strip that first segment and retry against
    // the folder whose name matches.
    if (parts.length > 1) {
        const root = folders.find((f) => f.name === parts[0]);
        if (root) {
            const uri = vscode.Uri.joinPath(root.uri, ...parts.slice(1));
            try {
                const stat = await vscode.workspace.fs.stat(uri);
                if (stat.type === vscode.FileType.File) return uri.fsPath;
            } catch {
                // Root-name prefix guessed wrong — give up.
            }
        }
    }
    return null;
}

async function readMentionFile(fsPath: string): Promise<string | null> {
    try {
        const data = await vscode.workspace.fs.readFile(vscode.Uri.file(fsPath));
        // Hard cap only; the mention module applies the user-facing limit + note.
        return Buffer.from(data.subarray(0, MENTION_READ_HARD_CAP)).toString('utf-8');
    } catch {
        return null;
    }
}

// ── Drag-and-drop file references (AC-FN-21) ──


export async function activate(context: vscode.ExtensionContext) {
    const outputChannel = vscode.window.createOutputChannel('Pi Agent');
    context.subscriptions.push(outputChannel);
    // Version self-identification: every activation logs the running build so
    // diagnostics never have to guess whether a reload picked up a new vsix.
    const runningVersion = (require('../package.json') as { version: string }).version;
    outputChannel.appendLine(`Pi Agent extension v${runningVersion} activating...`);

    // Persist the SDK system-probe result under global storage so repeat
    // launches skip `where/which pi` and `npm root -g`.
    setSdkProbeCacheDir(context.globalStorageUri.fsPath);

    // The IDE bridge is an optional capability: a port-bind failure must not
    // take the whole sidebar down with it. Without a bridge the chat still
    // works — the agent just loses the vscode_* tools.
    let bridgeExtensionPath: string | undefined;
    try {
        bridgeContext = await createBridge(context);
        process.env.PI_VSCODE_BRIDGE_URL = bridgeContext.url;
        process.env.PI_VSCODE_BRIDGE_TOKEN = bridgeContext.token;
        bridgeExtensionPath = context.asAbsolutePath('bridge/pi-vscode-bridge.js');
    } catch (err: any) {
        outputChannel.appendLine(`IDE bridge unavailable, continuing without it: ${err?.message ?? err}`);
        bridgeContext = undefined;
    }

    try {
        const secrets = context.secrets;

        let providerRef: SidebarProvider | undefined;
        let tabManagerRef: TabManager | undefined;

        // Global (all-tabs) approval memory rules, persisted in global state.
        const globalRuleStore: GlobalRuleStore = {
            load: () => parseGlobalRules(context.globalState.get<unknown>(APPROVAL_RULES_KEY)),
            save: (rules) => {
                void context.globalState.update(APPROVAL_RULES_KEY, rules);
            },
        };

        // Shared i18n dictionary drives host-side strings too (apply flow).
        setLang(resolveDisplayLang());

        const applyManager = new ApplyManager((tabId, filePath, content) => {
            tabManagerRef?.recordFileSnapshot(tabId, filePath, content);
        });

        const transport = {
            post: (msg: ServerMessage) => providerRef?.post(msg),
            setContext: (key: string, value: unknown) => { void vscode.commands.executeCommand('setContext', key, value); },
        };

        const workspace = {
            openFile: (filePath: string) => {
                const uri = vscode.Uri.file(filePath);
                void vscode.workspace.openTextDocument(uri).then(
                    (doc) => vscode.window.showTextDocument(doc, { preview: true }),
                    () => { /* file may not exist */ },
                );
            },
            getCwd: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd(),
            searchFiles: (query: string) => searchWorkspaceFiles(query),
            searchSymbols: (query: string) => searchWorkspaceSymbols(query),
            resolveMentionPath: (path: string) => resolveMentionPath(path),
            readTextFile: (fsPath: string) => readMentionFile(fsPath),
            resolveDroppedFiles: (uris: string[]) => resolveDroppedFiles(uris),
            resolveAttachmentPaths: (paths: string[]) =>
                resolveDroppedFiles(paths.map((p) => vscode.Uri.file(p).toString())),
        };

        const ui = {
            showMessage: (message: string) => void vscode.window.showInformationMessage(message),
            confirmDialog: (message: string) => {
                const yes = t('common.yes');
                return Promise.resolve(
                    vscode.window.showWarningMessage(message, { modal: true }, yes),
                ).then((answer): boolean => answer === yes);
            },
            /** Modal choice for Pi 1.5.2's missing-cwd recovery. Esc/close is
             *  the same as picking the cancel entry: both resolve undefined. */
            chooseOption: async <T extends string>(
                message: string,
                options: Array<{ label: string; value: T | undefined }>,
            ): Promise<T | undefined> => {
                const answer = await vscode.window.showWarningMessage(message, { modal: true }, ...options.map((o) => o.label));
                if (answer === undefined) return undefined;
                return options.find((o) => o.label === answer)?.value as T | undefined;
            },
            openSettings: () => void vscode.commands.executeCommand('pi-agent.openSettings'),
            writeClipboard: async (text: string) => {
                await vscode.env.clipboard.writeText(text);
            },
            /** Copilot "Add Context" flow: fuzzy workspace file search in a
             *  multi-select QuickPick, with an OS browse entry as fallback. */
            pickAttachments: async (): Promise<string[]> => {
                const files = await workspaceFileList();
                const items: Array<vscode.QuickPickItem & { pickedPath?: string; browse?: boolean }> = [
                    ...files.map((f) => ({ label: f, pickedPath: f })),
                    { label: `$(folder-opened) ${t('attach.browse')}`, browse: true, alwaysShow: true },
                ];
                const picked = await vscode.window.showQuickPick(items, {
                    canPickMany: true,
                    placeHolder: t('attach.searchPlaceholder'),
                    matchOnDescription: true,
                    matchOnDetail: true,
                });
                if (!picked || picked.length === 0) return [];
                const paths: string[] = [];
                for (const item of picked) {
                    if (item.browse) {
                        const selected = await vscode.window.showOpenDialog({
                            canSelectFiles: true,
                            canSelectFolders: true,
                            canSelectMany: true,
                            openLabel: t('attach.selectFile'),
                        });
                        paths.push(...(selected?.filter((uri) => uri.scheme === 'file').map((uri) => uri.fsPath) ?? []));
                    } else if (item.pickedPath) {
                        const abs = await resolveMentionPath(item.pickedPath);
                        if (abs) paths.push(abs);
                    }
                }
                return paths;
            },
            chooseDroppedPaths: async (kinds: ('file' | 'directory' | 'unknown')[]) => {
                const paths: string[] = [];
                for (const kind of [...new Set(kinds)]) {
                    let resolvedKind: 'file' | 'directory' = kind === 'directory' ? 'directory' : 'file';
                    if (kind === 'unknown') {
                        const choice = await vscode.window.showQuickPick([
                            { label: t('attach.chooseFile'), pathKind: 'file' as const },
                            { label: t('attach.chooseFolder'), pathKind: 'directory' as const },
                        ], { placeHolder: t('attach.chooseType') });
                        if (!choice) continue;
                        resolvedKind = choice.pathKind;
                    }
                    const directory = resolvedKind === 'directory';
                    const selected = await vscode.window.showOpenDialog({ canSelectFiles: !directory, canSelectFolders: directory, canSelectMany: true, openLabel: t(directory ? 'attach.selectFolder' : 'attach.selectFile') });
                    paths.push(...(selected?.filter(uri => uri.scheme === 'file').map(uri => uri.fsPath) ?? []));
                }
                return paths;
            },
        };

        const agent = {
            applyPreview: (code: string, lang: string, tabId: string) => applyManager.buildPreview(code, lang, tabId),
            applyConfirm: (previewId: string) => applyManager.confirm(previewId),
            applyCancel: (previewId: string) => applyManager.cancel(previewId),
            getCompactionThreshold: () => {
                const raw = Number(
                    vscode.workspace
                        .getConfiguration('pi-agent')
                        .get<number>('contextUsageWarningThreshold', 80),
                );
                return Number.isFinite(raw) ? Math.max(1, Math.min(100, raw)) : 80;
            },
            exportSession: async (content: string, suggestedName: string) => {
                const folder = vscode.workspace.workspaceFolders?.[0];
                const defaultUri = folder
                    ? vscode.Uri.joinPath(folder.uri, suggestedName)
                    : vscode.Uri.file(suggestedName);
                const target = await vscode.window.showSaveDialog({
                    defaultUri,
                    saveLabel: t('export.save'),
                    filters: { Markdown: ['md'] },
                });
                if (!target) return;
                await vscode.workspace.fs.writeFile(target, Buffer.from(content, 'utf8'));
                const open = await vscode.window.showInformationMessage(
                    t('export.success', { path: target.fsPath }),
                    t('export.open'),
                );
                if (open) {
                    void vscode.workspace.openTextDocument(target).then((doc) =>
                        vscode.window.showTextDocument(doc, { preview: true }),
                    );
                }
            },
            notifyAgentDone: (tabName: string, durationSec: number, isTabActive: boolean) => {
                if (!vscode.workspace.getConfiguration('pi-agent').get('notifyOnCompletion', true)) return;
                if (durationSec < NOTIFY_MIN_DURATION_SEC) return;
                if (isTabActive && vscode.window.state.focused) return;
                void vscode.window.showInformationMessage(
                    t('notify.done', { name: tabName, duration: formatDurationSec(durationSec) }),
                );
            },
            autoNameSession: async (transcript: string) => {
                const registry = await getModelRegistry();
                const runtime = await getModelRuntime();
                const sessionModel = tabManagerRef?.activeTab?.session.session?.model as
                    | { provider?: string; id?: string }
                    | undefined;
                const cfg = vscode.workspace.getConfiguration('pi-agent');
                const configured = findConfiguredModel(
                    registry,
                    cfg.get<string>('apiProvider', ''),
                    cfg.get<string>('defaultModel', ''),
                );
                const model =
                    (sessionModel
                        ? findConfiguredModel(registry, sessionModel.provider ?? '', sessionModel.id ?? '')
                        : undefined)
                    ?? configured
                    ?? runtime.getAvailableSnapshot()[0];
                if (!model) return undefined;
                const reply = await runtime.completeSimple(model as any, [
                    {
                        role: 'system',
                        content:
                            'You summarize conversations into short chat titles. Reply with ONLY a ' +
                            'concise title (2-10 words) in the same language as the conversation. It must ' +
                            'describe the task being worked on. No quotes, no prefix, no period at the end.',
                    },
                    { role: 'user', content: transcript },
                ] as any, {} as any);
                // completeSimple resolves to an AssistantMessage whose text
                // lives in content[] text blocks, not a plain string.
                const raw = extractAssistantText(reply).trim();
                const cleaned = raw.replace(/^["'“”«»「」]+|["'“”«»「」]+$/g, '').trim();
                const short = cleaned.split(/\s+/).slice(0, 10).join(' ');
                return short.length > 0 ? short.slice(0, 100) : undefined;
            },
        };

        const adapters: TabManagerAdapters = { transport, workspace, ui, agent };

        const factory: TabFactory = {
            async create(options): Promise<Tab> {
                const session = new PiSessionManager(outputChannel, bridgeExtensionPath, secrets);
                await session.initialize({ cwd: options?.cwd });
                const checkpointManager = new CheckpointManager();
                const diffManager = new DiffManager(session, checkpointManager);
                return { id: '', name: 'New Agent', session, diffManager, checkpointManager };
            },
        };

        const lockDeps = createNodeLockDeps(
            path.join(context.globalStorageUri.fsPath, 'locks'),
        );
        const sessionPins = createSessionPins(
            path.join(context.globalStorageUri.fsPath, 'session-pins.json'),
        );
        const tabManager = new TabManager(factory, adapters, globalRuleStore, lockDeps, sessionPins);
        tabManagerRef = tabManager;
        // T16: SDK loading + session creation run off the activation critical
        // path; consumers (webview, commands) await initialize() themselves.
        void tabManager.initialize().catch((err: any) => {
            outputChannel.appendLine(`[pi-vscode] initialization failed: ${err?.message ?? err}`);
        });

        const diffContentProvider = new DiffContentProvider();
        const statusBar = new StatusBarManager(tabManager);

        const inlineChat = new InlineChatManager({
            getTabManager: () => tabManagerRef,
            showMessage: (message) => void vscode.window.showInformationMessage(message),
            confirmDialog: (message) => {
                const yes = t('common.yes');
                return Promise.resolve(
                    vscode.window.showWarningMessage(message, { modal: true }, yes),
                ).then((answer): boolean => answer === yes);
            },
            setContext: (key, value) =>
                void vscode.commands.executeCommand('setContext', key, value),
        });

        const selectionTracker = new SelectionContextTracker(
            (msg) => providerRef?.post(msg),
            (message) => void vscode.window.showInformationMessage(message),
        );

        // Uploaded custom-skin image lives in global storage (survives
        // extension updates, which wipe the install dir).
        const skinStorageDir = path.join(context.globalStorageUri.fsPath, 'skin');
        const avatarStorageDir = path.join(context.globalStorageUri.fsPath, 'avatars');
        const sidebarProvider = new SidebarProvider(context.extensionUri, tabManager, selectionTracker, skinStorageDir, avatarStorageDir);
        providerRef = sidebarProvider;
        composerTarget = sidebarProvider;
        // Which of the two contributed views is enabled mirrors this (see
        // `reveal()`): workbenches that cannot host extension views in the
        // Secondary Side Bar get the Activity Bar instead of a silent fallback
        // into the Explorer.
        void vscode.commands.executeCommand('setContext', 'pi-agent.secondarySidebarUnsupported', !supportsSecondarySidebarContribution());

        const commitMessage = new CommitMessageManager({
            getGitApi: (): CommitGitApi | undefined => {
                const git = vscode.extensions.getExtension<{ getAPI?: (version: 1) => unknown }>('vscode.git');
                if (!git?.isActive) return undefined;
                return (git.exports?.getAPI?.(1) as CommitGitApi | undefined) ?? undefined;
            },
            // The active tab's model follows what the user picked in the UI.
            getSessionModel: async () => tabManagerRef?.activeTab?.session.session?.model,
            getConfiguredModel: async () => {
                const cfg = vscode.workspace.getConfiguration('pi-agent');
                const provider = cfg.get<string>('apiProvider', '');
                const modelId = cfg.get<string>('defaultModel', '');
                if (!modelId) return undefined;
                // Same availability-checked resolution new sessions use.
                const registry = await getModelRegistry();
                return findConfiguredModel(registry, provider, modelId);
            },
            getFallbackModel: async () => {
                const runtime = await getModelRuntime();
                return runtime.getAvailableSnapshot()[0];
            },
            complete: async (model, context, options) => {
                const runtime = await getModelRuntime();
                return runtime.completeSimple(model as any, context as any, options as any);
            },
            showMessage: (message) => void vscode.window.showErrorMessage(message),
        });

        context.subscriptions.push(
            // One provider, two mutually exclusive views (see pi-agent.panelLocation).
            vscode.window.registerWebviewViewProvider('pi-agent.chat', sidebarProvider),
            vscode.window.registerWebviewViewProvider('pi-agent.chatPrimary', sidebarProvider),
            vscode.languages.registerCodeActionsProvider(
                [{ scheme: 'file' }, { scheme: 'untitled' }],
                new FixWithPiCodeActions(),
                FixWithPiCodeActions.metadata,
            ),
            vscode.window.onDidChangeActiveTextEditor(editor => sidebarProvider.updateEditorFile(editor)),
            // Skin changes (and the custom-image strength slider) repaint
            // the open chat webview in place.
            vscode.workspace.onDidChangeConfiguration((e) => {
                if (e.affectsConfiguration('pi-agent.skin') || e.affectsConfiguration('pi-agent.customSkinOpacity')) {
                    void sidebarProvider.notifySkinChanged();
                }
            }),
            // Light and dark themes get different token tuning; VS Code swaps
            // the --vscode-* variables live, the kind attribute follows here.
            vscode.window.onDidChangeActiveColorTheme(() => sidebarProvider.notifyThemeKindChanged()),
            vscode.workspace.onDidChangeConfiguration((e) => {
                if (e.affectsConfiguration('pi-agent.sendKey') || e.affectsConfiguration('pi-agent.followUpDelivery')) {
                    sidebarProvider.notifyComposerSettingsChanged();
                }
            }),
            vscode.workspace.registerTextDocumentContentProvider('pi-diff', diffContentProvider),
            tabManager,
            statusBar,
            inlineChat,
            selectionTracker,

            vscode.commands.registerCommand('pi-agent.inlineChat', () => {
                void inlineChat.start();
            }),

            vscode.commands.registerCommand('pi-agent.inlineAccept', () => {
                inlineChat.accept();
            }),

            vscode.commands.registerCommand('pi-agent.inlineDiscard', () => {
                void inlineChat.discard();
            }),

            // Development-only: the manifest no longer contributes this
            // command, so it must not be registered in a released build
            // either. Removed for real when T09 lands the worktree entry.
            ...(context.extensionMode === vscode.ExtensionMode.Production ? [] : [
                vscode.commands.registerCommand('pi-agent.prototypeSecondCwd', async () => {
                    // T07 prototype (wayfinder): spawn a tab pinned to a scratch
                    // cwd to verify multi-SessionManager concurrency in F5.
                    if (!tabManagerRef) return;
                    const protoDir = vscode.Uri.joinPath(context.globalStorageUri, 'proto-cwd');
                    await vscode.workspace.fs.createDirectory(protoDir);
                    await tabManagerRef.createTabInCwd({ cwd: protoDir.fsPath, name: 'Proto ⌗' });
                }),
            ]),
            vscode.commands.registerCommand('pi-agent.newChat', async () => {
                await sidebarProvider.newSession();
            }),

            vscode.commands.registerCommand('pi-agent.abort', async () => {
                await sidebarProvider.abort();
            }),

            vscode.commands.registerCommand('pi-agent.selectModel', async () => {
                await sidebarProvider.selectModel();
            }),

            vscode.commands.registerCommand('pi-agent.toggleThinking', async () => {
                const level = await sidebarProvider.toggleThinking();
                if (level) {
                    vscode.window.showInformationMessage(
                        t('command.thinkingChanged', { level: thinkingLevelLabel(level) }),
                    );
                }
            }),

            vscode.commands.registerCommand('pi-agent.compact', async () => {
                // TabManager reports success/failure (and the benign
                // "nothing to compact" case) itself — a second unconditional
                // toast here would claim success for a failed compaction.
                await sidebarProvider.compact();
            }),

            vscode.commands.registerCommand('pi-agent.sendToPi', async () => {
                const editor = vscode.window.activeTextEditor;
                if (!editor || editor.selection.isEmpty) {
                    vscode.window.showInformationMessage(t('sendToPi.noSelection'));
                    return;
                }
                const selection = editor.selection;
                const code = editor.document.getText(selection);
                if (code.trim().length === 0) {
                    vscode.window.showInformationMessage(t('sendToPi.noSelection'));
                    return;
                }
                if (isSelectionTooLarge(code)) {
                    vscode.window.showWarningMessage(
                        t('sendToPi.tooLarge', { n: MAX_SELECTION_CHARS }),
                    );
                    return;
                }
                const { start, end } = selectionLineRange(
                    selection.start.line,
                    selection.end.line,
                    selection.end.character,
                );
                const promptText = buildSelectionPrompt({
                    // Untitled / out-of-workspace documents fall back to their
                    // label or absolute path — a stable label, not a resolvable one.
                    displayPath: vscode.workspace.asRelativePath(editor.document.uri),
                    startLine: start,
                    endLine: end,
                    languageId: editor.document.languageId,
                    code,
                });
                // Reveal the panel first so the turn lands in a visible surface.
                void sidebarProvider.reveal();
                try {
                    await tabManagerRef?.sendToPi(promptText);
                } catch (err) {
                    const text = humanizeErrorMessage(err);
                    if (text) vscode.window.showErrorMessage(text);
                }
            }),

            vscode.commands.registerCommand('pi-agent.focusChat', async () => {
                const surface = await sidebarProvider.reveal();
                // The user asked for the chat by name: put the caret in the
                // composer of the surface that was revealed.
                sidebarProvider.focusComposer(surface);
            }),

            // The other half of the Ctrl/Cmd+Shift+L toggle: the same chord
            // hands focus back to the editor while the panel has it.
            vscode.commands.registerCommand('pi-agent.blurChat', () =>
                vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup'),
            ),

            vscode.commands.registerCommand('pi-agent.sendFilesToPi', async (arg?: unknown) => {
                let uris: vscode.Uri[] = [];
                if (Array.isArray(arg)) {
                    uris = arg.filter((u): u is vscode.Uri => u instanceof vscode.Uri);
                } else if (arg instanceof vscode.Uri) {
                    uris = [arg];
                }
                if (uris.length === 0) {
                    vscode.window.showInformationMessage(t('sendFiles.noFiles'));
                    return;
                }
                if (uris.length > 10) {
                    uris = uris.slice(0, 10);
                    vscode.window.showWarningMessage(t('sendFiles.tooMany', { n: 10 }));
                }
                const files: { displayPath: string; languageId: string; content: string }[] = [];
                for (const uri of uris) {
                    try {
                        const bytes = await vscode.workspace.fs.readFile(uri);
                        const full = Buffer.from(bytes).toString('utf-8');
                        const content = full.length > MAX_SELECTION_CHARS
                            ? full.slice(0, MAX_SELECTION_CHARS)
                            : full;
                        if (content.trim().length === 0) continue;
                        const displayPath = vscode.workspace.asRelativePath(uri);
                        files.push({
                            displayPath,
                            languageId: languageIdForPath(uri.fsPath),
                            content,
                        });
                    } catch { /* unreadable file — skip */ }
                }
                if (files.length === 0) {
                    vscode.window.showInformationMessage(t('sendFiles.noFiles'));
                    return;
                }
                const promptText = buildFilesPrompt(files);
                void sidebarProvider.reveal();
                try {
                    await tabManagerRef?.sendToPi(promptText);
                } catch (err) {
                    const text = humanizeErrorMessage(err);
                    if (text) vscode.window.showErrorMessage(text);
                }
            }),

            vscode.commands.registerCommand('pi-agent.generateCommitMessage', (target?: unknown) => {
                void commitMessage.generateIntoInputBox(target);
            }),

            // ── "Add to chat" entry points ──────────────────────────────────
            // Each puts context into the composer of the revealed surface
            // (never sends by itself): the user adds the question.
            vscode.commands.registerCommand('pi-agent.addCurrentFile', async () => {
                const editor = vscode.window.activeTextEditor;
                if (!editor || editor.document.uri.scheme !== 'file') {
                    vscode.window.showInformationMessage(t('add.noFile'));
                    return;
                }
                await addToComposer(`"${editor.document.uri.fsPath.replace(/"/g, '\\"')}"`);
            }),

            vscode.commands.registerCommand('pi-agent.addTerminalSelection', async () => {
                const text = (await terminalTextThroughCopy('workbench.action.terminal.copySelection'))?.trimEnd();
                if (!text?.trim()) {
                    vscode.window.showInformationMessage(t('add.noTerminalSelection'));
                    return;
                }
                await addToComposer(buildTerminalContext(t('add.terminalSelection'), text));
            }),

            vscode.commands.registerCommand('pi-agent.addTerminalOutput', async () => {
                const text = (await terminalTextThroughCopy('workbench.action.terminal.copyLastCommandOutput'))?.trimEnd();
                if (!text?.trim()) {
                    vscode.window.showInformationMessage(t('add.noTerminalOutput'));
                    return;
                }
                await addToComposer(buildTerminalContext(t('add.terminalOutput'), text));
            }),

            vscode.commands.registerCommand('pi-agent.addScmChange', async (...args: unknown[]) => {
                const uris = urisFromMenuArgs(args);
                if (uris.length === 0) return;
                const git = vscode.extensions.getExtension<{ getAPI?: (version: 1) => unknown }>('vscode.git');
                const api = git?.isActive ? (git.exports?.getAPI?.(1) as ScmGitApi | undefined) : undefined;
                if (!api) {
                    vscode.window.showInformationMessage(t('add.gitUnavailable'));
                    return;
                }
                const entries: Array<{ displayPath: string; diff: string }> = [];
                for (const uri of uris) {
                    const repo = api.repositories.find((r) => uri.fsPath === r.rootUri.fsPath || uri.fsPath.startsWith(r.rootUri.fsPath + path.sep));
                    if (!repo) continue;
                    // The git API takes a repository-relative path ("git diff --
                    // <path>"); a Uri makes it throw, and that used to read as
                    // "no changes". Errors now surface through the command.
                    const relative = relativePathInRepo(repo.rootUri.fsPath, uri.fsPath, path);
                    if (!relative) continue;
                    const diff = (await repo.diffWithHEAD(relative)).trimEnd();
                    if (diff) entries.push({ displayPath: vscode.workspace.asRelativePath(uri).replace(/\\/g, '/'), diff });
                }
                if (entries.length === 0) {
                    vscode.window.showInformationMessage(t('add.noScmDiff'));
                    return;
                }
                await addToComposer(buildScmChangePrompt(entries));
            }),

            // Invoked from the editor lightbulb (with diagnostics), the editor
            // context menu and the palette (without: the caret line's problems).
            vscode.commands.registerCommand('pi-agent.fixProblem', async (...args: unknown[]) => {
                const editor = vscode.window.activeTextEditor;
                const targets = await resolveProblems(args, {
                    active: editor ? { uri: editor.document.uri, caretLine: editor.selection.active.line } : undefined,
                    diagnostics: (uri) => (uri instanceof vscode.Uri ? vscode.languages.getDiagnostics(uri) : []),
                    pick: async (items) => {
                        const chosen = await vscode.window.showQuickPick(
                            items.map((i) => ({ label: i.label, description: i.description, index: i.index })),
                            { title: t('add.pickProblem') },
                        );
                        return chosen ? { index: chosen.index } : undefined;
                    },
                });
                const prompts: string[] = [];
                for (const { diag, uri } of targets ?? []) {
                    if (!(uri instanceof vscode.Uri)) continue;
                    const displayPath = vscode.workspace.asRelativePath(uri).replace(/\\/g, '/');
                    let excerpt = '';
                    let languageId = '';
                    try {
                        const doc = await vscode.workspace.openTextDocument(uri);
                        languageId = doc.languageId;
                        const from = Math.max(0, diag.range.start.line - 2);
                        const to = Math.min(doc.lineCount - 1, diag.range.end.line + 2);
                        excerpt = doc.getText(new vscode.Range(from, 0, to, Number.MAX_SAFE_INTEGER));
                    } catch {
                        // The problem text alone is still useful without the excerpt.
                    }
                    prompts.push(buildProblemPrompt({
                        displayPath,
                        line: diag.range.start.line + 1,
                        message: diag.message,
                        source: typeof diag.source === 'string' ? diag.source : (diag.source as { name?: string } | undefined)?.name,
                        languageId,
                        excerpt,
                    }));
                }
                if (prompts.length === 0) {
                    vscode.window.showInformationMessage(t('add.noProblem'));
                    return;
                }
                await addToComposer(prompts.join('\n\n'));
            }),

            vscode.commands.registerCommand('pi-agent.generateDiagnosticSummary', async () => {
                const manager = tabManagerRef;
                if (!manager) return;
                if (manager.activeTab && manager.isTabStreaming(manager.activeTab.id)) {
                    vscode.window.showWarningMessage(t('diagnostic.busy'));
                    return;
                }
                const controller = new AbortController();
                let summary: string | undefined;
                try {
                    summary = await vscode.window.withProgress(
                        {
                            location: vscode.ProgressLocation.Notification,
                            title: t('diagnostic.generating'),
                            cancellable: true,
                        },
                        (_progress, token) => {
                            token.onCancellationRequested(() => controller.abort());
                            return manager.generateDiagnosticSummary({ signal: controller.signal });
                        },
                    );
                } catch (err: any) {
                    if (controller.signal.aborted || err?.name === 'AbortError') {
                        vscode.window.showInformationMessage(t('diagnostic.cancelled'));
                    } else {
                        const text = humanizeErrorMessage(err) ?? err?.message ?? String(err);
                        vscode.window.showErrorMessage(t('diagnostic.failed', { message: text }));
                    }
                    return;
                }
                if (!summary || !summary.trim()) {
                    vscode.window.showInformationMessage(t('diagnostic.empty'));
                    return;
                }
                const doc = await vscode.workspace.openTextDocument({
                    content: buildDiagnosticMarkdown(manager, summary),
                    language: 'markdown',
                });
                await vscode.window.showTextDocument(doc, { preview: true });
            }),

            vscode.commands.registerCommand('pi-agent.openInTab', () => {
                sidebarProvider.openInTab();
            }),

            vscode.commands.registerCommand('pi-agent.openSessions', () => {
                sidebarProvider.openSessions();
            }),

            vscode.commands.registerCommand('pi-agent.toggleFocusView', () => {
                sidebarProvider.toggleFocusView();
            }),

            // Keybinding targets while the panel has focus; `args` come from
            // the keybinding contribution (tab index / direction).
            vscode.commands.registerCommand('pi-agent.switchTab', (args?: unknown) => {
                sidebarProvider.switchTab(args);
            }),

            vscode.commands.registerCommand('pi-agent.cycleThinking', (args?: unknown) => {
                sidebarProvider.cycleThinking(args);
            }),

            vscode.commands.registerCommand('pi-agent.openCommandMenu', () => {
                sidebarProvider.openCommandMenu();
            }),

            vscode.commands.registerCommand('pi-agent.openSettings', () => {
                SettingsPanel.show(
                    context.extensionUri,
                    secrets,
                    globalRuleStore,
                    async (provider, key) => {
                        const runtime = await getModelRuntime();
                        if (key) {
                            await runtime.setRuntimeApiKey(provider, key);
                        } else {
                            await runtime.removeRuntimeApiKey(provider);
                        }
                    },
                    skinStorageDir,
                    // Upload/clear may not change the config value (re-upload
                    // while already on custom), so notify directly too.
                    () => void sidebarProvider.notifySkinChanged(),
                    avatarStorageDir,
                    // Avatars have no config value at all — direct notify only.
                    () => void sidebarProvider.notifyAvatarsChanged(),
                );
            }),

            vscode.workspace.onDidChangeConfiguration((e) => {
                if (e.affectsConfiguration('pi-agent.displayLanguage')) {
                    const lang = resolveDisplayLang();
                    setLang(lang);
                    sidebarProvider.post({ type: 'langChanged', lang });
                    SettingsPanel.notifyLanguage(lang);
                    statusBar.refresh();
                }
                if (e.affectsConfiguration('pi-agent.cacheWarming')) {
                    // Only an explicitly-set value may override Pi's native
                    // mode (the SDK default or a CLI-set one survives resets).
                    const inspected = vscode.workspace
                        .getConfiguration('pi-agent')
                        .inspect<string>('cacheWarming');
                    if (
                        inspected?.globalValue !== undefined ||
                        inspected?.workspaceValue !== undefined ||
                        inspected?.workspaceFolderValue !== undefined
                    ) {
                        const mode = vscode.workspace
                            .getConfiguration('pi-agent')
                            .get<string>('cacheWarming', 'streaming');
                        tabManagerRef?.setCacheWarmingMode(mode);
                    }
                }
            }),
        );

        outputChannel.appendLine('Pi Agent extension activated.');
    } catch (err: any) {
        outputChannel.appendLine(`Failed to activate: ${err.message}`);
        vscode.window.showErrorMessage(`Pi Agent failed to activate: ${err.message}`);
    }
}

export async function deactivate() {
    await PiSessionManager.disposeGlobal();
    await bridgeContext?.dispose();
    bridgeContext = undefined;
    // The token is a workspace-write capability; do not leave it readable in
    // a process-wide env var after the bridge that accepted it is gone.
    delete process.env.PI_VSCODE_BRIDGE_URL;
    delete process.env.PI_VSCODE_BRIDGE_TOKEN;
}
