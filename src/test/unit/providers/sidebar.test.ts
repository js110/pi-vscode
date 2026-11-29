import { describe, it, expect, vi, afterEach } from 'vitest';
import { SidebarProvider, currentThemeKind, supportsSecondarySidebarContribution } from '../../../providers/sidebar';
import type { ClientMessage, ServerMessage } from '../../../shared/protocol';
import * as vscode from 'vscode';

function makeTabManager() {
    return {
        onStateChange: vi.fn(() => () => {}),
        getSnapshot: vi.fn(() => ({
            state: { messages: [{ role: 'user', content: 'hi' }], isStreaming: false, tools: [] },
            images: undefined,
        })),
        getState: vi.fn(() => ({ messages: [], isStreaming: false, tools: [] })),
        initialize: vi.fn(async () => {}),
        postConfigSnapshot: vi.fn(async () => {}),
        dispatch: vi.fn(async () => {}),
        dispose: vi.fn(),
    } as any;
}

function makeWebviewView() {
    const disposeCbs: (() => void)[] = [];
    const visibilityCbs: (() => void)[] = [];
    const posted: ServerMessage[] = [];
    const view = {
        visible: true,
        webview: {
            options: {},
            html: '',
            cspSource: 'test-csp',
            asWebviewUri: vi.fn((u: unknown) => u),
            onDidReceiveMessage: vi.fn(),
            postMessage: vi.fn(async (msg: ServerMessage) => {
                posted.push(msg);
                return true;
            }),
        },
        onDidDispose: vi.fn((cb: () => void) => {
            disposeCbs.push(cb);
            return { dispose: () => {} };
        }),
        onDidChangeVisibility: vi.fn((cb: () => void) => {
            visibilityCbs.push(cb);
            return { dispose: () => {} };
        }),
    } as any;
    return {
        view,
        posted,
        fireDispose: () => disposeCbs.forEach((cb) => cb()),
        fireVisibility: (visible: boolean) => {
            view.visible = visible;
            visibilityCbs.forEach((cb) => cb());
        },
    };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function makeSelectionTracker(overrides: Partial<{
    current: unknown;
    consumePrompt: (text: string) => string | null;
}> = {}) {
    return {
        current: overrides.current ?? null,
        consumePrompt: overrides.consumePrompt ?? vi.fn(() => null),
        dismiss: vi.fn(),
        reinstate: vi.fn(),
    } as any;
}

describe('SidebarProvider webview lifecycle', () => {
    it('posts selection updates without stealing focus from the editor', () => {
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        const { view, posted } = makeWebviewView();
        view.visible = true;
        view.show = vi.fn();
        provider.resolveWebviewView(view, {} as any, {} as any);
        const selection = { path: 'src/a.ts', startLine:  1, endLine: 2 };
        provider.post({ type: 'selectionChanged', selection });
        expect(posted).toContainEqual({ type: 'selectionChanged', selection });
        expect(view.show).not.toHaveBeenCalled();
        provider.post({ type: 'selectionChanged', selection: null });
        expect(view.show).not.toHaveBeenCalled();
    });
    it('serves HTML with katex styles and an https-friendly image CSP', () => {
        // Markdown chat can embed remote https images and KaTeX fonts; the
        // CSP and the katex stylesheet link must stay in place (regression guard).
        const tm = makeTabManager();
        const provider = new SidebarProvider({} as any, tm, makeSelectionTracker());
        const { view } = makeWebviewView();

        provider.resolveWebviewView(view, {} as any, {} as any);

        const html = (view.webview as any).html as string;
        expect(html).toContain('katex.min.css');
        expect(html).toMatch(/img-src [^;"]*https:/);
    });

    it('does not tear down the TabManager when the webview is disposed', () => {
        // VS Code destroys sidebar webviews whenever the view is hidden; the
        // TabManager (and its sessions) must survive hide/show cycles.
        const tm = makeTabManager();
        const provider = new SidebarProvider({} as any, tm, makeSelectionTracker());
        const { view, fireDispose } = makeWebviewView();

        provider.resolveWebviewView(view, {} as any, {} as any);
        fireDispose();

        expect(tm.dispose).not.toHaveBeenCalled();
    });

    it('re-posts the full conversation state when the view is re-resolved', async () => {
        const tm = makeTabManager();
        const provider = new SidebarProvider({} as any, tm, makeSelectionTracker());
        const first = makeWebviewView();
        provider.resolveWebviewView(first.view, {} as any, {} as any);
        await flush();
        first.fireDispose();

        const second = makeWebviewView();
        provider.resolveWebviewView(second.view, {} as any, {} as any);
        await flush();

        expect(tm.initialize).toHaveBeenCalledTimes(2);
        const syncs = second.posted.filter((m) => m.type === 'stateSync');
        expect(syncs.length).toBeGreaterThanOrEqual(1);
        const last = syncs.at(-1) as Extract<ServerMessage, { type: 'stateSync' }>;
        expect(last.state.messages).toHaveLength(1);
    });

    it('routes webview messages to the TabManager dispatcher', async () => {
        const tm = makeTabManager();
        const provider = new SidebarProvider({} as any, tm, makeSelectionTracker());
        const { view } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);

        const handler = view.webview.onDidReceiveMessage.mock.calls[0][0] as (m: ClientMessage) => void;
        handler({ type: 'prompt', text: 'hello' });
        await flush();

        expect(tm.dispatch).toHaveBeenCalledWith({ type: 'prompt', text: 'hello' });
    });

    it('resends editor context when the webview requests its initial state', () => {
        const tracker = makeSelectionTracker({ current: { path: 'src/a.ts', startLine: 1, endLine: 2 } });
        const provider = new SidebarProvider({} as any, makeTabManager(), tracker);
        const { view, posted } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        posted.length = 0;
        const handler = view.webview.onDidReceiveMessage.mock.calls[0][0] as (m: ClientMessage) => void;
        handler({ type: 'getState' });
        expect(posted).toContainEqual({ type: 'selectionChanged', selection: tracker.current });
        expect(posted).toContainEqual({ type: 'editorFileChanged', path: null, displayPath: undefined });
    });

    it('wraps a plain prompt with the active selection', async () => {
        const tm = makeTabManager();
        const tracker = makeSelectionTracker({
            current: { path: 'src/a.ts', startLine: 2, endLine: 3 },
            consumePrompt: vi.fn((text: string) => `SELECTION\n\n${text}`),
        });
        const provider = new SidebarProvider({} as any, tm, tracker);
        const { view } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);

        const handler = view.webview.onDidReceiveMessage.mock.calls[0][0] as (m: ClientMessage) => void;
        handler({ type: 'prompt', text: 'explain this' });
        await flush();

        expect(tracker.consumePrompt).toHaveBeenCalledWith('explain this');
        expect(tm.dispatch).toHaveBeenCalledWith({ type: 'prompt', text: 'SELECTION\n\nexplain this' });
    });

    it('does not wrap prompts that carry explicit @-mentions', async () => {
        const tm = makeTabManager();
        const tracker = makeSelectionTracker({
            consumePrompt: vi.fn(() => 'SHOULD NOT APPEAR'),
        });
        const provider = new SidebarProvider({} as any, tm, tracker);
        const { view } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);

        const handler = view.webview.onDidReceiveMessage.mock.calls[0][0] as (m: ClientMessage) => void;
        handler({ type: 'prompt', text: 'look at @src/a.ts', mentions: ['src/a.ts'] });
        await flush();

        expect(tracker.consumePrompt).not.toHaveBeenCalled();
        expect(tm.dispatch).toHaveBeenCalledWith({ type: 'prompt', text: 'look at @src/a.ts', mentions: ['src/a.ts'] });
    });

    it('wraps queued messages with the active selection too', async () => {
        const tm = makeTabManager();
        const tracker = makeSelectionTracker({
            consumePrompt: vi.fn((text: string) => `SELECTION\n\n${text}`),
        });
        const provider = new SidebarProvider({} as any, tm, tracker);
        const { view } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);

        const handler = view.webview.onDidReceiveMessage.mock.calls[0][0] as (m: ClientMessage) => void;
        handler({ type: 'queueMessage', text: 'next step' });
        await flush();

        expect(tracker.consumePrompt).toHaveBeenCalledWith('next step');
        expect(tm.dispatch).toHaveBeenCalledWith({ type: 'queueMessage', text: 'SELECTION\n\nnext step' });
    });

    it('reinstates the selection when dispatch rejects', async () => {
        const tm = makeTabManager();
        (tm.dispatch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('still processing'));
        const tracker = makeSelectionTracker({
            current: { path: 'src/a.ts', startLine: 1, endLine: 2 },
            consumePrompt: vi.fn((text: string) => `SELECTION\n\n${text}`),
        });
        const provider = new SidebarProvider({} as any, tm, tracker);
        const { view } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);

        const handler = view.webview.onDidReceiveMessage.mock.calls[0][0] as (m: ClientMessage) => void;
        handler({ type: 'prompt', text: 'explain this' });
        await flush();

        expect(tracker.reinstate).toHaveBeenCalledWith({ path: 'src/a.ts', startLine: 1, endLine: 2 });
    });

    it('wraps a prompt carrying a conversation quote and leaves the editor chip alone', async () => {
        // The quote is an explicit mark for THIS question: it wins over the
        // editor selection, which must not be consumed underneath it.
        const tm = makeTabManager();
        const tracker = makeSelectionTracker({
            current: { path: 'src/a.ts', startLine: 1, endLine: 2 },
            consumePrompt: vi.fn((text: string) => `SELECTION\n\n${text}`),
        });
        const provider = new SidebarProvider({} as any, tm, tracker);
        const { view } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);

        const handler = view.webview.onDidReceiveMessage.mock.calls[0][0] as (m: ClientMessage) => void;
        handler({ type: 'prompt', text: 'what does this mean', quotedText: 'marked passage' });
        await flush();

        expect(tracker.consumePrompt).not.toHaveBeenCalled();
        const dispatched = (tm.dispatch as ReturnType<typeof vi.fn>).mock.calls[0][0] as ClientMessage;
        expect(dispatched.type).toBe('prompt');
        expect((dispatched as any).text).toContain('marked passage');
        expect((dispatched as any).text).toContain('what does this mean');
        expect((dispatched as any).text.indexOf('marked passage')).toBeLessThan((dispatched as any).text.indexOf('what does this mean'));
    });

    it('never wraps a slash command with a quote', async () => {
        const tm = makeTabManager();
        const provider = new SidebarProvider({} as any, tm, makeSelectionTracker());
        const { view } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);

        const handler = view.webview.onDidReceiveMessage.mock.calls[0][0] as (m: ClientMessage) => void;
        handler({ type: 'prompt', text: '/model', quotedText: 'marked passage' });
        await flush();

        expect(tm.dispatch).toHaveBeenCalledWith({ type: 'prompt', text: '/model', quotedText: 'marked passage' });
    });

    it('wraps queued messages and steers with a quote too', async () => {
        const tm = makeTabManager();
        const provider = new SidebarProvider({} as any, tm, makeSelectionTracker());
        const { view } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);

        const handler = view.webview.onDidReceiveMessage.mock.calls[0][0] as (m: ClientMessage) => void;
        handler({ type: 'queueMessage', text: 'next step', quotedText: 'passage' });
        handler({ type: 'steer', text: 'go on', quotedText: 'passage2' });
        await flush();

        const queued = (tm.dispatch as ReturnType<typeof vi.fn>).mock.calls[0][0] as any;
        expect(queued.text).toContain('passage');
        const steered = (tm.dispatch as ReturnType<typeof vi.fn>).mock.calls[1][0] as any;
        expect(steered.text).toContain('passage2');
    });

    it('routes dismissSelection to the tracker without dispatching', async () => {
        const tm = makeTabManager();
        const tracker = makeSelectionTracker();
        const provider = new SidebarProvider({} as any, tm, tracker);
        const { view } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);

        const handler = view.webview.onDidReceiveMessage.mock.calls[0][0] as (m: ClientMessage) => void;
        handler({ type: 'dismissSelection' });
        await flush();

        expect(tracker.dismiss).toHaveBeenCalledTimes(1);
        expect(tm.dispatch).not.toHaveBeenCalled();
    });

    it('restores the selection chip when the view is re-resolved', async () => {
        const tm = makeTabManager();
        const tracker = makeSelectionTracker({
            current: { path: 'src/a.ts', startLine: 2, endLine: 3 },
        });
        const provider = new SidebarProvider({} as any, tm, tracker);
        const { view, posted } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        await flush();

        const selMsgs = posted.filter((m) => m.type === 'selectionChanged');
        expect(selMsgs).toContainEqual({
            type: 'selectionChanged',
            selection: { path: 'src/a.ts', startLine: 2, endLine: 3 },
        });
    });

    it('skips stateSync frames identical to the last posted one', () => {
        const tm = makeTabManager();
        const provider = new SidebarProvider({} as any, tm, makeSelectionTracker());
        const { view, posted } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        const cb = tm.onStateChange.mock.calls[0][0] as () => void;

        cb();
        const shared = posted.filter((m) => m.type === 'stateSync').length;
        // A second emission with identical content must be swallowed.
        cb();
        expect(posted.filter((m) => m.type === 'stateSync').length).toBe(shared);

        tm.getSnapshot.mockReturnValue({
            state: { messages: [{ role: 'assistant', content: 'diff' }], isStreaming: false, tools: [] },
            images: undefined,
        });
        cb();
        expect(posted.filter((m) => m.type === 'stateSync').length).toBe(shared + 1);
        expect(tm.getSnapshot).toHaveBeenCalledTimes(3);
    });
});

function wire2(provider: SidebarProvider) {
    const made = makeWebviewView();
    provider.resolveWebviewView(made.view, {} as any, {} as any);
    const receive = made.view.webview.onDidReceiveMessage.mock.calls[0][0] as (msg: ClientMessage) => Promise<void>;
    return { ...made, receive };
}

describe('panel keybinding context (pi-agent.chatFocused)', () => {
    /** Webview → host messages the way `onDidReceiveMessage` delivers them. */
    function wire(provider: SidebarProvider) {
        const made = makeWebviewView();
        provider.resolveWebviewView(made.view, {} as any, {} as any);
        const receive = made.view.webview.onDidReceiveMessage.mock.calls[0][0] as (msg: ClientMessage) => Promise<void>;
        return { ...made, receive };
    }
    const contextCalls = (spy: { mock: { calls: unknown[][] } }) =>
        spy.mock.calls.filter((c) => c[0] === 'setContext' && c[1] === 'pi-agent.chatFocused').map((c) => c[2]);

    it("starts unfocused and only the webview's real focus reports flip it", async () => {
        const spy = vi.spyOn(vscode.commands, 'executeCommand');
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        const { receive } = wire(provider);
        expect(contextCalls(spy)).toEqual([false]);

        await receive({ type: 'chatFocusChanged', focused: true });
        expect(contextCalls(spy)).toEqual([false, true]);
        await receive({ type: 'chatFocusChanged', focused: false });
        expect(contextCalls(spy)).toEqual([false, true, false]);
        spy.mockRestore();
    });

    it('never reports focus for a hidden view', async () => {
        // A stale report must not let panel-only keybindings fire while the
        // user is typing in an editor.
        const spy = vi.spyOn(vscode.commands, 'executeCommand');
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        const { view, receive } = wire(provider);
        view.visible = false;
        await receive({ type: 'chatFocusChanged', focused: true });
        expect(contextCalls(spy)).toEqual([false]);
        spy.mockRestore();
    });

    it('clears the context when the view is hidden or disposed while focused', async () => {
        // The document gets no blur event when its surface goes away.
        const spy = vi.spyOn(vscode.commands, 'executeCommand');
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        const { view, fireVisibility, fireDispose, receive } = wire(provider);
        await receive({ type: 'chatFocusChanged', focused: true });
        expect(contextCalls(spy).at(-1)).toBe(true);

        fireVisibility(false);
        expect(contextCalls(spy).at(-1)).toBe(false);

        fireVisibility(true);
        await receive({ type: 'chatFocusChanged', focused: true });
        expect(contextCalls(spy).at(-1)).toBe(true);
        fireDispose();
        expect(contextCalls(spy).at(-1)).toBe(false);
        expect(view.onDidChangeVisibility).toHaveBeenCalledTimes(1);
        spy.mockRestore();
    });

    it('Focus Chat asks the webview to put the caret in the composer', () => {
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        const { posted } = wire(provider);
        provider.focusComposer();
        expect(posted).toContainEqual({ type: 'uiCommand', command: 'focusComposer' });
    });
});

describe('supportsSecondarySidebarContribution', () => {
    it('follows the VS Code version that introduced the contribution point', () => {
        expect(supportsSecondarySidebarContribution('1.100.0')).toBe(false);
        expect(supportsSecondarySidebarContribution('1.100.2')).toBe(false);
        expect(supportsSecondarySidebarContribution('1.101.0')).toBe(true);
        expect(supportsSecondarySidebarContribution('1.101.0-insider')).toBe(true);
        expect(supportsSecondarySidebarContribution('1.148.0')).toBe(true);
        expect(supportsSecondarySidebarContribution('2.0.0')).toBe(true);
        expect(supportsSecondarySidebarContribution('0.0.0')).toBe(true); // placeholder (tests): assume current
    });
});

describe('theme kind attribute (data-vscode-theme-kind)', () => {
    it('buckets ColorThemeKind by numeric value and defaults to dark', () => {
        const win = vscode.window as unknown as { activeColorTheme?: { kind: number } };
        const original = win.activeColorTheme;
        try {
            delete win.activeColorTheme;
            expect(currentThemeKind()).toBe('dark');
            for (const [kind, expected] of [[1, 'light'], [2, 'dark'], [3, 'hc-dark'], [4, 'hc-light']] as const) {
                win.activeColorTheme = { kind };
                expect(currentThemeKind()).toBe(expected);
            }
        } finally {
            win.activeColorTheme = original;
        }
    });

    it('is written into the shell HTML and pushed again when the theme changes', () => {
        const win = vscode.window as unknown as { activeColorTheme?: { kind: number } };
        const original = win.activeColorTheme;
        try {
            win.activeColorTheme = { kind: 1 };
            const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
            const { view, posted } = makeWebviewView();
            provider.resolveWebviewView(view, {} as any, {} as any);
            expect((view.webview as any).html).toContain('data-vscode-theme-kind="light"');

            win.activeColorTheme = { kind: 2 };
            provider.notifyThemeKindChanged();
            expect(posted).toContainEqual({ type: 'themeKindChanged', kind: 'dark' });
        } finally {
            win.activeColorTheme = original;
        }
    });
});

/** A stand-in for `vscode.window.createWebviewPanel`. */
function makePanel() {
    const disposeCbs: (() => void)[] = [];
    const posted: ServerMessage[] = [];
    const panel = {
        viewColumn: 2,
        reveal: vi.fn(),
        webview: {
            options: {},
            html: '',
            cspSource: 'test-csp',
            asWebviewUri: vi.fn((u: unknown) => u),
            onDidReceiveMessage: vi.fn(),
            postMessage: vi.fn(async (msg: ServerMessage) => { posted.push(msg); return true; }),
        },
        onDidDispose: vi.fn((cb: () => void) => { disposeCbs.push(cb); return { dispose: () => {} }; }),
    } as any;
    return { panel, posted, fireDispose: () => disposeCbs.forEach((cb) => cb()) };
}

describe('popout editor tab (a second surface of the same conversation)', () => {
    afterEach(() => vi.restoreAllMocks());

    it('opens once, mirrors the state to every surface, and reveals the tab', async () => {
        const exec = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
        const made = makePanel();
        const create = vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(made.panel);
        const tm = makeTabManager();
        const provider = new SidebarProvider({} as any, tm, makeSelectionTracker());
        const view = makeWebviewView();
        provider.resolveWebviewView(view.view, {} as any, {} as any);
        await flush();

        provider.openInTab();
        expect(create).toHaveBeenCalledTimes(1);
        expect((made.panel.webview as any).html).toContain('data-surface="panel"');
        // The tab boots with the same first frame the view gets.
        expect(made.posted.some((m) => m.type === 'stateSync')).toBe(true);
        expect(made.posted.some((m) => m.type === 'langChanged')).toBe(true);

        // A state change reaches both surfaces.
        const emit = tm.onStateChange.mock.calls[0][0] as () => void;
        tm.getSnapshot.mockReturnValue({ state: { messages: [{ role: 'user', content: 'x' }], isStreaming: false, tools: [] }, images: undefined });
        emit();
        expect(view.posted.some((m) => m.type === 'stateSync' && (m.state as any).messages?.[0]?.content === 'x')).toBe(true);
        expect(made.posted.some((m) => m.type === 'stateSync' && (m.state as any).messages?.[0]?.content === 'x')).toBe(true);

        // A second call reveals the existing tab instead of opening another; Focus Chat prefers it too.
        provider.openInTab();
        expect(create).toHaveBeenCalledTimes(1);
        expect(made.panel.reveal).toHaveBeenCalled();
        await provider.reveal();
        expect(exec).not.toHaveBeenCalledWith('pi-agent.chat.focus');
        expect(made.panel.reveal).toHaveBeenCalledTimes(2);

        // Closing the tab returns Focus Chat to the side-bar view.
        made.fireDispose();
        await provider.reveal();
        expect(exec).toHaveBeenLastCalledWith('pi-agent.chat.focus');
    });

    it('tracks which surface holds the keybinding context', async () => {
        const spy = vi.spyOn(vscode.commands, 'executeCommand');
        const made = makePanel();
        vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(made.panel);
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        const view = makeWebviewView();
        provider.resolveWebviewView(view.view, {} as any, {} as any);
        provider.openInTab();
        const receiveView = view.view.webview.onDidReceiveMessage.mock.calls[0][0] as (msg: ClientMessage) => Promise<void>;
        const receivePanel = made.panel.webview.onDidReceiveMessage.mock.calls[0][0] as (msg: ClientMessage) => Promise<void>;
        const calls = () => spy.mock.calls.filter((c) => c[0] === 'setContext' && c[1] === 'pi-agent.chatFocused').map((c) => c[2]);

        await receivePanel({ type: 'chatFocusChanged', focused: true });
        expect(calls().at(-1)).toBe(true);
        // The side bar being hidden must not steal the context from the focused tab.
        view.fireVisibility(false);
        expect(calls().at(-1)).toBe(true);
        // But the tab going away while focused does release it.
        made.fireDispose();
        expect(calls().at(-1)).toBe(false);
    });
});

describe('entry points (batch: panel location + view/title actions)', () => {
    afterEach(() => vi.restoreAllMocks());

    it('reveals the view that the panelLocation setting enables', async () => {
        // Only the enabled one of the two contributed views has a `.focus`
        // command; the other is hidden by its `when` clause.
        const exec = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
        const cfg = vi.spyOn(vscode.workspace, 'getConfiguration');
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());

        cfg.mockReturnValue({ get: (_key: string, fallback: unknown) => fallback } as any);
        await provider.reveal();
        expect(exec).toHaveBeenLastCalledWith('pi-agent.chat.focus');

        cfg.mockReturnValue({ get: (key: string, fallback: unknown) => (key === 'panelLocation' ? 'primary' : fallback) } as any);
        await provider.reveal();
        expect(exec).toHaveBeenLastCalledWith('pi-agent.chatPrimary.focus');
    });

    it('relays only the numbers a keybinding may pass (tab index / direction)', () => {
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        const { view, posted } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);

        provider.switchTab({ index: 2 });
        provider.switchTab({ delta: -1 });
        provider.cycleThinking({ delta: 1 });
        provider.switchTab('nonsense');
        provider.cycleThinking({ index: 1.5, delta: 'up' });
        provider.openCommandMenu();

        expect(posted).toContainEqual({ type: 'uiCommand', command: 'switchTab', args: { index: 2 } });
        expect(posted).toContainEqual({ type: 'uiCommand', command: 'switchTab', args: { delta: -1 } });
        expect(posted).toContainEqual({ type: 'uiCommand', command: 'cycleThinking', args: { delta: 1 } });
        expect(posted).toContainEqual({ type: 'uiCommand', command: 'switchTab', args: {} });
        expect(posted).toContainEqual({ type: 'uiCommand', command: 'cycleThinking', args: {} });
        expect(posted).toContainEqual({ type: 'uiCommand', command: 'slashMenu' });
    });

    it('hands the composer settings to the panel (handshake + change), falling back on unknown values', async () => {
        const cfg = vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({
            get: (key: string, fallback: unknown) => ({ sendKey: 'smart', followUpDelivery: 'bogus' } as Record<string, unknown>)[key] ?? fallback,
        } as any);
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        const { posted, receive } = wire2(provider);

        provider.notifyComposerSettingsChanged();
        expect(posted).toContainEqual({ type: 'composerSettingsChanged', sendKey: 'smart', followUpDelivery: 'steer' });

        cfg.mockReturnValue({ get: (key: string, fallback: unknown) => ({ sendKey: 'nope', followUpDelivery: 'queue' } as Record<string, unknown>)[key] ?? fallback } as any);
        await receive({ type: 'getState' });
        expect(posted).toContainEqual({ type: 'composerSettingsChanged', sendKey: 'enter', followUpDelivery: 'queue' });
        cfg.mockRestore();
    });

    it('pins the panel type scale only when pi-agent.fontSize was set explicitly', () => {
        const cfg = vi.spyOn(vscode.workspace, 'getConfiguration');
        const htmlFor = (inspect: () => unknown): string => {
            cfg.mockReturnValue({ get: (key: string, fallback: unknown) => (key === 'fontSize' ? 15 : fallback), inspect } as any);
            const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
            const { view } = makeWebviewView();
            provider.resolveWebviewView(view, {} as any, {} as any);
            return (view.webview as any).html as string;
        };
        // Unset in every scope: follow VS Code's own font size.
        expect(htmlFor(() => ({ globalValue: undefined, workspaceValue: undefined, workspaceFolderValue: undefined }))).not.toContain('--fs-base:');
        // Set by the user: pin the panel's scale.
        expect(htmlFor(() => ({ globalValue: 15, workspaceValue: undefined, workspaceFolderValue: undefined }))).toContain('--fs-base: 15px;');
        cfg.mockRestore();
    });

    it('insertComposerText forwards the text verbatim', () => {
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        const { posted } = wire2(provider);
        provider.insertComposerText('```\nnpm test\n```');
        expect(posted).toContainEqual({ type: 'uiCommand', command: 'insertText', args: { text: '```\nnpm test\n```' } });
    });

    it('addresses one surface: the focused one, never every open draft', async () => {
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        const view = makeWebviewView();
        provider.resolveWebviewView(view.view, {} as any, {} as any);
        const pop = makePanel();
        vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(pop.panel);
        provider.openInTab();
        const receivePanel = pop.panel.webview.onDidReceiveMessage.mock.calls[0][0] as (msg: ClientMessage) => Promise<void>;

        // Keyboard focus sits in the editor tab: "add to chat" must land there only.
        await receivePanel({ type: 'chatFocusChanged', focused: true });
        provider.insertComposerText('terminal output');
        provider.switchTab({ delta: 1 });
        expect(pop.posted.filter((m) => m.type === 'uiCommand').length).toBe(2);
        expect(view.posted.filter((m) => m.type === 'uiCommand').length).toBe(0);

        // An explicit surface always wins (Focus Chat addresses what it revealed).
        provider.focusComposer(view.view);
        expect(view.posted.filter((m) => m.type === 'uiCommand')).toEqual([{ type: 'uiCommand', command: 'focusComposer' }]);

        // Blur: the last-used surface (the tab) keeps receiving, the side bar still does not.
        await receivePanel({ type: 'chatFocusChanged', focused: false });
        provider.openSessions();
        expect(pop.posted.filter((m) => (m as any).command === 'sessions').length).toBe(1);
        expect(view.posted.filter((m) => (m as any).command === 'sessions').length).toBe(0);
    });

    it('uses the Activity Bar view on VS Code versions without Secondary Side Bar contributions', async () => {
        const exec = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
        const original = vscode.version;
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        const { view } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        try {
            (vscode as unknown as { version: string }).version = '1.100.0';
            await provider.reveal();
            expect(exec).toHaveBeenLastCalledWith('pi-agent.chatPrimary.focus');

            (vscode as unknown as { version: string }).version = '1.101.0';
            await provider.reveal();
            expect(exec).toHaveBeenLastCalledWith('pi-agent.chat.focus');
            // reveal() names the surface it showed so the caller can address it.
            const surface = await provider.reveal();
            expect(surface).toBe(view);
        } finally {
            (vscode as unknown as { version: string }).version = original;
            exec.mockRestore();
        }
    });

    it('delivers a Focus Chat asked before the document existed on its getState handshake — and nothing else does', async () => {
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        // No live document yet (first open): the request waits for the handshake,
        // where the composer is guaranteed to exist.
        provider.focusComposer();
        const first = makeWebviewView();
        provider.resolveWebviewView(first.view, {} as any, {} as any);
        const receive = first.view.webview.onDidReceiveMessage.mock.calls[0][0] as (msg: ClientMessage) => Promise<void>;
        await receive({ type: 'getState' });
        expect(first.posted).toContainEqual({ type: 'uiCommand', command: 'focusComposer' });

        // Later handshakes (view re-created after being hidden) must not steal focus.
        await receive({ type: 'getState' });
        expect(first.posted.filter((m) => (m as any).command === 'focusComposer').length).toBe(1);
    });

    it('forwards the view/title actions to the panel', () => {
        const provider = new SidebarProvider({} as any, makeTabManager(), makeSelectionTracker());
        const { view, posted } = makeWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        provider.openSessions();
        provider.toggleFocusView();
        expect(posted).toContainEqual({ type: 'uiCommand', command: 'sessions' });
        expect(posted).toContainEqual({ type: 'uiCommand', command: 'toggleFocusView' });
    });
});
