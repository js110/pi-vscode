import * as vscode from 'vscode';
import type { ClientMessage, ComposerSendMode, FollowUpDelivery, ServerMessage, SelectionContextInfo, ThemeKind } from '../shared/protocol';
import { TabManager } from './tab';
import { SelectionContextTracker } from './selection-context';
import { resolveDisplayLang } from './lang';
import { clampFontSize, clampOpacity } from './settings-panel';
import { effectiveSkin, type SkinId } from '../shared/skins';
import { customSkinPathSync } from '../utils/custom-skin';
import { avatarInfoSync, type AvatarSlot } from '../utils/custom-avatar';
import { t } from '../shared/i18n';
import { buildQuotePrompt, isQuoteTooLarge, MAX_QUOTE_CHARS } from '../shared/quote';
import { humanizeErrorMessage } from '../shared/error-copy';

/** Keybinding `args` are untyped at the command boundary; keep only the two
 *  numbers the panel understands. */
function uiCommandArgs(args: unknown): { index?: number; delta?: number; text?: string } {
    if (!args || typeof args !== 'object') return {};
    const { index, delta, text } = args as { index?: unknown; delta?: unknown; text?: unknown };
    return {
        ...(typeof index === 'number' && Number.isInteger(index) ? { index } : {}),
        ...(typeof delta === 'number' ? { delta } : {}),
        ...(typeof text === 'string' ? { text } : {}),
    };
}

/** Composer key behavior, read from settings at the moments the panel needs them
 *  (resolve handshake, configuration change). Unknown values fall back to the
 *  documented defaults so a hand-edited setting can never break the composer. */
function composerSettings(): { sendKey: ComposerSendMode; followUpDelivery: FollowUpDelivery } {
    const cfg = vscode.workspace.getConfiguration('pi-agent');
    const sendKey = cfg.get<string>('sendKey', 'enter');
    const followUpDelivery = cfg.get<string>('followUpDelivery', 'steer');
    return {
        sendKey: sendKey === 'modEnter' || sendKey === 'smart' ? sendKey : 'enter',
        followUpDelivery: followUpDelivery === 'queue' ? 'queue' : 'steer',
    };
}

/** True when the user gave `pi-agent.fontSize` a value in any scope; when they
 *  did not, the panel follows VS Code's own `window.fontSize`. */
function hasExplicitFontSize(): boolean {
    const cfg = vscode.workspace.getConfiguration('pi-agent');
    // Unit-test doubles have no `inspect`; treat that as "keep the default".
    if (typeof cfg.inspect !== 'function') return true;
    const inspected = cfg.inspect<number>('fontSize');
    return inspected?.globalValue !== undefined
        || inspected?.workspaceValue !== undefined
        || inspected?.workspaceFolderValue !== undefined;
}

/** The first VS Code release that lets extensions contribute a view container
 *  to the Secondary Side Bar. Older workbenches drop such a container and park
 *  its views in the Explorer, so the panel uses the Activity Bar there instead
 *  (the views' `when` clauses and `reveal()` agree on this). */
const SECONDARY_SIDEBAR_CONTRIBUTION_MIN = 101;

export function supportsSecondarySidebarContribution(version: string = vscode.version): boolean {
    const match = /^(\d+)\.(\d+)/.exec(version);
    // Unknown or placeholder builds (tests report "0.0.0"): assume current.
    if (!match || Number(match[1]) === 0) return true;
    return Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= SECONDARY_SIDEBAR_CONTRIBUTION_MIN);
}

/** Bucket of the active `ColorThemeKind` for the webview document. Written by
 *  numeric value so a missing mock/stub API can never throw here. */
export function currentThemeKind(): ThemeKind {
    // 1 light, 2 dark, 3 high contrast (dark), 4 high contrast light.
    const kind = vscode.window.activeColorTheme?.kind as number | undefined;
    if (kind === 1) return 'light';
    if (kind === 3) return 'hc-dark';
    if (kind === 4) return 'hc-light';
    return 'dark';
}

/** One live surface of the chat: the side-bar view, or a popout editor tab. */
type Surface = vscode.WebviewView | vscode.WebviewPanel;
type SurfaceKind = 'view' | 'panel';

export class SidebarProvider implements vscode.WebviewViewProvider {
    private _view?: vscode.WebviewView;
    /** Popout editor tabs (`Pi: Open in Editor Tab`), oldest first. */
    private _panels: vscode.WebviewPanel[] = [];
    /** The surface whose document last reported focus; it owns the
     *  `pi-agent.chatFocused` keybinding context. */
    private _focusedSurface?: Surface;
    /** The surface the user last used (focused, revealed, opened). Actions
     *  that belong to "this chat window" — add to chat, focus the composer,
     *  the view/title icons, panel keybindings — go to one surface, never to
     *  every open one: the side bar and an editor tab hold separate drafts. */
    private _lastActiveSurface?: Surface;
    /** `Pi: Focus Chat` ran before the surface had a live document (first open):
     *  the composer focus is delivered on that surface's getState handshake. */
    private _pendingComposerFocus?: { surface?: Surface };
    private _extensionUri: vscode.Uri;
    private _tabManager: TabManager;

    /** JSON of the last posted stateSync frame; repeated identical snapshots
     *  (several emissions per agent event) are skipped so the webview doesn't
     *  rebuild the message tree for nothing. Ordering of genuinely different
     *  frames is preserved. */
    private _lastSyncPayload = '';
    private _editorPath: string | null = null;
    private _editorDisplayPath: string | undefined;

    constructor(
        extensionUri: vscode.Uri,
        tabManager: TabManager,
        private _selectionTracker?: SelectionContextTracker,
        /** globalStorage subdir holding the uploaded custom-skin image. */
        private _storageDir?: string,
        /** globalStorage subdir holding the uploaded avatar images (pi + user). */
        private _avatarStorageDir?: string,
    ) {
        this._extensionUri = extensionUri;
        this._tabManager = tabManager;
        this.updateEditorFile(vscode.window.activeTextEditor);
        tabManager.onStateChange(() => {
            const { state, images } = this._tabManager.getSnapshot();
            const payload = JSON.stringify({ state, images });
            if (payload === this._lastSyncPayload) return;
            this._lastSyncPayload = payload;
            this.post({ type: 'stateSync', state, images });
        });
    }

    resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken,
    ): void {
        this._view = webviewView;
        this._lastActiveSurface = webviewView;
        // A (re)resolved view is a fresh document: it cannot hold focus. A view
        // that is hidden or disposed while focused never gets to report its
        // blur either, so the keybinding context must not outlive the surface.
        this._focusedSurface = undefined;
        this._setChatFocused(false);
        webviewView.onDidChangeVisibility(() => {
            if (webviewView.visible) this._lastActiveSurface = webviewView;
            else this._surfaceGone(webviewView);
        });
        webviewView.onDidDispose(() => {
            if (this._view === webviewView) this._view = undefined;
            this._surfaceGone(webviewView);
        });
        this._attach(webviewView.webview, 'view', webviewView);

        // VS Code destroys the webview whenever the view is hidden, but the
        // TabManager (and its live sessions) must survive hide/show cycles —
        // it is disposed with the extension via context.subscriptions.
        this._pushInitialState(webviewView.webview);
        void this._tabManager.initialize().then(() => {
            if (this._view !== webviewView) return;
            const { state, images } = this._tabManager.getSnapshot(true);
            this.post({ type: 'stateSync', state, images });
        }, (err: unknown) => {
            if (this._view !== webviewView) return;
            const message = err instanceof Error ? err.message : String(err);
            this.post({ type: 'error', message: t('init.failed', { message }) });
        });
    }

    /** `Pi: Open in Editor Tab`: the same conversation in a full editor area —
     *  for long tasks and big diffs. A second (or further) call reveals the tab
     *  that already exists. Every surface shows the same tabs and state; the
     *  TabManager stays the single owner. */
    openInTab(): void {
        const existing = this._panels[this._panels.length - 1];
        if (existing) {
            existing.reveal(existing.viewColumn, true);
            return;
        }
        const panel = vscode.window.createWebviewPanel('pi-agent.chat', t('welcome.title'), vscode.ViewColumn.Beside, {
            enableScripts: true,
            // Switching tabs must not throw away scroll position, an open menu
            // or a half-written prompt.
            retainContextWhenHidden: true,
            localResourceRoots: [
                this._extensionUri,
                ...(this._storageDir ? [vscode.Uri.file(this._storageDir)] : []),
                ...(this._avatarStorageDir ? [vscode.Uri.file(this._avatarStorageDir)] : []),
            ],
        });
        this._panels.push(panel);
        this._lastActiveSurface = panel;
        this._attach(panel.webview, 'panel', panel);
        panel.onDidDispose(() => {
            this._panels = this._panels.filter((p) => p !== panel);
            this._surfaceGone(panel);
        });
        this._pushInitialState(panel.webview);
    }

    private _attach(webview: vscode.Webview, kind: SurfaceKind, surface: Surface): void {
        webview.options = {
            enableScripts: true,
            localResourceRoots: [
                this._extensionUri,
                ...(this._storageDir ? [vscode.Uri.file(this._storageDir)] : []),
                ...(this._avatarStorageDir ? [vscode.Uri.file(this._avatarStorageDir)] : []),
            ],
        };
        webview.html = this._getHtml(webview, kind);
        webview.onDidReceiveMessage((msg: ClientMessage) => this._handleMessage(msg, surface));
    }

    /** What a fresh chat document needs before its first frame is useful. */
    private _pushInitialState(webview?: vscode.Webview): void {
        this.post({ type: 'ready' });
        this.post({ type: 'langChanged', lang: resolveDisplayLang() });
        this.post({ type: 'editorFileChanged', path: this._editorPath, displayPath: this._editorDisplayPath });
        // Restored uploads must decorate the first render, not wait for a
        // settings-panel interaction.
        this.post({ type: 'avatarChanged', ...this._resolveAvatars(webview) });
        // The view may have been hidden while a selection chip was showing.
        this.post({
            type: 'selectionChanged',
            selection: this._selectionTracker?.current ?? null,
        });
        // SDK loading runs off the activation path; the surface shows the empty
        // state immediately and gets the real state once the first tab exists.
        this.post({ type: 'stateSync', state: this._tabManager.getState() });
    }

    /** A surface went away or was hidden: if it was the one holding the
     *  keybinding context, release it (no blur event will ever come). */
    private _surfaceGone(surface: Surface): void {
        if (this._focusedSurface === surface) {
            this._focusedSurface = undefined;
            this._setChatFocused(false);
        }
        if (this._lastActiveSurface === surface) this._lastActiveSurface = undefined;
    }

    /** The surface an action on "this chat window" belongs to: the one with
     *  focus, else the last one used, else whichever is still open. */
    private _targetSurface(explicit?: Surface): Surface | undefined {
        return explicit ?? this._focusedSurface ?? this._lastActiveSurface ?? this._view ?? this._panels[this._panels.length - 1];
    }

    /** A message for one surface only (see `_lastActiveSurface`). */
    private _postTo(surface: Surface | undefined, message: ServerMessage): void {
        const target = this._targetSurface(surface);
        if (target) void target.webview.postMessage(message);
    }

    /** Every surface mirrors the same conversation, so host posts fan out. */
    post(message: ServerMessage): void {
        this._view?.webview.postMessage(message);
        for (const panel of this._panels) void panel.webview.postMessage(message);
    }

    /** `Pi: Focus Chat` was invoked by name (command palette, keybinding), so
     *  the caret belongs in the composer — not merely somewhere in the view. */
    focusComposer(surface?: Surface): void {
        const target = this._targetSurface(surface);
        if (!target) {
            this._pendingComposerFocus = { surface };
            return;
        }
        this._postTo(target, { type: 'uiCommand', command: 'focusComposer' });
    }

    /** Open the in-panel session list (the `view/title` history action). */
    openSessions(surface?: Surface): void {
        this._postTo(surface, { type: 'uiCommand', command: 'sessions' });
    }

    /** Compact view: prompts and answers only (the `view/title` eye action). */
    toggleFocusView(surface?: Surface): void {
        this._postTo(surface, { type: 'uiCommand', command: 'toggleFocusView' });
    }

    /** Panel-scoped keybindings (package.json, `when: pi-agent.chatFocused`).
     *  The panel owns the tab list and the thinking levels, so the host only
     *  relays the keybinding's `args`. */
    switchTab(args?: unknown): void {
        this._postTo(undefined, { type: 'uiCommand', command: 'switchTab', args: uiCommandArgs(args) });
    }

    cycleThinking(args?: unknown): void {
        this._postTo(undefined, { type: 'uiCommand', command: 'cycleThinking', args: uiCommandArgs(args) });
    }

    /** Ctrl/Cmd+K in the panel: the slash-command / skill menu. */
    openCommandMenu(): void {
        this._postTo(undefined, { type: 'uiCommand', command: 'slashMenu' });
    }

    /** "Add to chat" entry points: context lands in the composer at the caret
     *  of `surface` (the one `reveal()` picked), never in every open draft. */
    insertComposerText(text: string, surface?: Surface): void {
        this._postTo(surface, { type: 'uiCommand', command: 'insertText', args: { text } });
    }

    /** Bring the Pi panel into view. The panel lives in exactly one of two
     *  contributed views — Secondary Side Bar or Activity Bar — selected by
     *  `pi-agent.panelLocation`; only the enabled one has a `.focus` command. */
    /** Bring the Pi panel into view and return the surface that was revealed,
     *  so the caller can address the same surface afterwards. */
    async reveal(): Promise<Surface | undefined> {
        // A popout tab is where the user last chose to read the conversation.
        const panel = this._panels[this._panels.length - 1];
        if (panel) {
            panel.reveal(panel.viewColumn, false);
            this._lastActiveSurface = panel;
            return panel;
        }
        const location = vscode.workspace.getConfiguration('pi-agent').get<string>('panelLocation', 'secondary');
        // Exactly one of the two contributed views is enabled at a time (their
        // `when` clauses mirror this choice), so only that one has a `.focus`.
        const primary = location === 'primary' || !supportsSecondarySidebarContribution();
        const view = this._view;
        await vscode.commands.executeCommand(primary ? 'pi-agent.chatPrimary.focus' : 'pi-agent.chat.focus');
        if (view) this._lastActiveSurface = view;
        return view;
    }

    /** The single writer of the `pi-agent.chatFocused` context key. Only the
     *  webview's real focus events (and the end of its lifetime) move it. */
    private _setChatFocused(focused: boolean): void {
        void vscode.commands.executeCommand('setContext', 'pi-agent.chatFocused', focused);
    }

    /** Retain the last editor when focus moves to the webview. */
    updateEditorFile(editor: vscode.TextEditor | undefined): void {
        if (!editor) return;
        const path = editor.document.uri.scheme === 'file' ? editor.document.uri.fsPath : null;
        if (this._editorPath === path) return;
        this._editorPath = path;
        this._editorDisplayPath = path ? vscode.workspace.asRelativePath(editor.document.uri).replace(/\\/g, '/') : undefined;
        this.post({ type: 'editorFileChanged', path, displayPath: this._editorDisplayPath });
    }

    /** Config change on `pi-agent.skin` (or a new upload): push the effective
     *  skin to the open chat webview so it swaps `data-skin` without a reload. */
    async notifySkinChanged(): Promise<void> {
        const { skin, customSkinUrl } = this._resolveSkin(this._view?.webview);
        const opacity = clampOpacity(
            vscode.workspace.getConfiguration('pi-agent').get<number>('customSkinOpacity', 40),
        );
        this.post({ type: 'skinChanged', skin, customSkinUrl, customSkinOpacity: opacity });
    }

    /** An avatar was uploaded/cleared in the settings panel: push the new
     *  URIs so the chat webview swaps its markers without a reload. */
    async notifyAvatarsChanged(): Promise<void> {
        this.post({ type: 'avatarChanged', ...this._resolveAvatars(this._view?.webview) });
    }

    /** `pi-agent.sendKey` / `pi-agent.followUpDelivery` changed: the composer
     *  reads them from the message, not from the DOM, so push the new values. */
    notifyComposerSettingsChanged(): void {
        this.post({ type: 'composerSettingsChanged', ...composerSettings() });
    }

    /** The color theme changed: keep `<html data-vscode-theme-kind>` in step so
     *  the light/dark-specific token overrides follow without a reload. */
    notifyThemeKindChanged(): void {
        this.post({ type: 'themeKindChanged', kind: currentThemeKind() });
    }

    /** Webview URIs of the uploaded avatars, keyed as the protocol frames
     *  expect. Sync (fs probe) — called while building the initial push. */
    private _resolveAvatars(webview?: vscode.Webview): { piAvatarUrl?: string; userAvatarUrl?: string } {
        const dir = this._avatarStorageDir;
        if (!dir) return {};
        const url = (slot: AvatarSlot) => {
            const info = avatarInfoSync(dir, slot);
            if (!info || !webview) return undefined;
            const base = webview.asWebviewUri(vscode.Uri.file(info.path)).toString();
            // The slot filename is stable across re-uploads; the mtime query
            // busts Chromium's image cache so a replace actually shows.
            return info.version ? `${base}?v=${info.version}` : base;
        };
        return {
            piAvatarUrl: url('pi'),
            userAvatarUrl: url('user'),
        };
    }

    /** Effective skin for the shell: configured value, minus a `custom` that
     *  has no image on disk. Sync (fs probe) — called while building HTML. */
    private _resolveSkin(webview?: vscode.Webview): { skin: SkinId; customSkinUrl?: string } {
        const configured = vscode.workspace.getConfiguration('pi-agent').get<string>('skin', 'default');
        const customPath = this._storageDir ? customSkinPathSync(this._storageDir) : undefined;
        const skin = effectiveSkin(configured, !!customPath);
        const customSkinUrl = skin === 'custom' && customPath && webview
            ? webview.asWebviewUri(vscode.Uri.file(customPath)).toString()
            : undefined;
        return { skin, customSkinUrl };
    }

    private async _handleMessage(msg: ClientMessage, surface?: Surface): Promise<void> {
        try {
            if (msg.type === 'chatFocusChanged') {
                if (msg.focused) {
                    // A hidden view cannot hold focus; ignore a stale report so the
                    // context never claims the panel while an editor has focus.
                    if ((surface as vscode.WebviewView | undefined)?.visible === false) return;
                    this._focusedSurface = surface;
                    this._lastActiveSurface = surface;
                } else if (this._focusedSurface === surface) {
                    this._focusedSurface = undefined;
                }
                this._setChatFocused(this._focusedSurface !== undefined);
                return;
            }
            if (msg.type === 'getState') {
                const pendingFocus = this._pendingComposerFocus;
                if (surface && pendingFocus && (!pendingFocus.surface || pendingFocus.surface === surface)) {
                    // Only an explicit request is honored here; a re-created document must not pull focus into the composer by itself.
                    this._pendingComposerFocus = undefined;
                    this._postTo(surface, { type: 'uiCommand', command: 'focusComposer' });
                }
                this.post({ type: 'editorFileChanged', path: this._editorPath, displayPath: this._editorDisplayPath });
                this.post({ type: 'selectionChanged', selection: this._selectionTracker?.current ?? null });
                this.post({ type: 'composerSettingsChanged', ...composerSettings() });
            }
            if (msg.type === 'dismissSelection') {
                this._selectionTracker?.dismiss();
                return;
            }
            // Config discovery is deferred off the panel-open path; the
            // webview asks for it the first time the model picker needs the
            // config banner.
            if (msg.type === 'getConfig') {
                await this._tabManager.postConfigSnapshot();
                return;
            }
            // Copilot-style auto-attach: a plain text prompt rides the active
            // selection (one-shot). Explicit @-mentions opt out — they already
            // carry their own file context. Built-in slash commands opt out
            // too: prepending a selection would break the host's slash
            // interception and burn the chip on a command message.
            // A conversation quote (text marked inside the chat transcript)
            // takes precedence over the editor selection: the user marked it
            // explicitly for THIS question, so the editor chip stays for a
            // later prompt instead of being consumed underneath it.
            const mentions = msg.type === 'prompt' ? msg.mentions : undefined;
            let carriesQuote = false;
            if (
                (msg.type === 'prompt' || msg.type === 'queueMessage' || msg.type === 'steer' || msg.type === 'followUp')
                && typeof msg.quotedText === 'string'
                && msg.quotedText.length > 0
                && !msg.text.trimStart().startsWith('/')
            ) {
                carriesQuote = true;
                const quoted = msg.quotedText;
                if (isQuoteTooLarge(quoted)) {
                    // Defensive: the webview caps at capture time; a payload
                    // this size only arrives from a tampered/legacy client.
                    this.post({ type: 'error', message: t('quote.tooLarge', { n: MAX_QUOTE_CHARS }) });
                } else {
                    msg = { ...msg, text: `${buildQuotePrompt(quoted)}\n\n${msg.text}` } as typeof msg;
                }
            }
            let wrapped: string | null = null;
            let priorSelection: SelectionContextInfo | null = null;
            if (
                !carriesQuote
                && (msg.type === 'prompt' || msg.type === 'queueMessage')
                && !mentions
                && !msg.text.trimStart().startsWith('/')
                && this._selectionTracker
            ) {
                priorSelection = this._selectionTracker.current;
                wrapped = this._selectionTracker.consumePrompt(msg.text);
                if (wrapped !== null) {
                    msg = { ...msg, text: wrapped } as typeof msg;
                }
            }
            try {
                await this._tabManager.dispatch(msg);
            } catch (err: unknown) {
                // The turn never started — give the chip back so the user can
                // retry without re-selecting.
                if (wrapped !== null) this._selectionTracker?.reinstate(priorSelection);
                throw err;
            }
        } catch (err: unknown) {
            // Raw detail goes to the host console for diagnosis; the panel
            // only ever sees humanized copy (T17).
            console.error('[pi-vscode] dispatch failed:', err);
            const text = humanizeErrorMessage(err);
            if (text) this.post({ type: 'error', message: text });
        }
    }

    async newSession(): Promise<void> {
        await this._tabManager.newSession();
    }

    async abort(): Promise<void> {
        await this._tabManager.abort();
    }

    async selectModel(): Promise<void> {
        await this._tabManager.selectModel();
    }

    async toggleThinking(): Promise<string | undefined> {
        return this._tabManager.toggleThinking();
    }

    async compact(): Promise<void> {
        await this._tabManager.compact();
    }

    private _getHtml(webview: vscode.Webview, kind: SurfaceKind = 'view'): string {
        const scriptUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this._extensionUri, 'out', 'webview', 'main.js')
        );
        const styleUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this._extensionUri, 'out', 'webview', 'styles', 'main.css')
        );
        const skinsUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this._extensionUri, 'out', 'webview', 'styles', 'skins.css')
        );
        const codiconUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this._extensionUri, 'out', 'webview', 'codicon.css')
        );
        const katexUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this._extensionUri, 'out', 'webview', 'katex.min.css')
        );
        const nonce = getNonce();
        const lang = resolveDisplayLang();
        // An explicit `pi-agent.fontSize` pins the panel's type scale; otherwise
        // the stylesheet's `--fs-base: var(--vscode-font-size)` follows VS Code.
        const fontSize = hasExplicitFontSize()
            ? clampFontSize(vscode.workspace.getConfiguration('pi-agent').get<number>('fontSize', 13))
            : undefined;
        const opacity = (clampOpacity(vscode.workspace.getConfiguration('pi-agent').get<number>('customSkinOpacity', 40)) / 100).toFixed(2);
        const { skin, customSkinUrl } = this._resolveSkin(webview);
        const skinVars = customSkinUrl
            ? ` --custom-skin-image: url("${customSkinUrl.replace(/["\\]/g, '')}");`
            : '';

        return `<!DOCTYPE html>
<html lang="${lang}" data-skin="${skin}" data-vscode-theme-kind="${currentThemeKind()}" data-surface="${kind}">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy"
          content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data: https:; font-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource};">
    <link rel="stylesheet" href="${codiconUri}">
    <link rel="stylesheet" href="${katexUri}">
    <link rel="stylesheet" href="${styleUri}">
    <link rel="stylesheet" href="${skinsUri}">
    <style>:root { ${fontSize !== undefined ? `--fs-base: ${fontSize}px;` : ''}--custom-skin-opacity: ${opacity};${skinVars} }</style>
    <title>Pi Agent</title>
</head>
<body>
    <div id="app"></div>
    <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
    }
}

function getNonce(): string {
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}
