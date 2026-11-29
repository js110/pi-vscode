// @vitest-environment happy-dom
//
// Host → panel messages against the REAL chat webview bootstrap
// (src/webview/main.ts). VS Code chrome — the Focus Chat command, view/title
// menus, theme switches — only names an action or a state; this is the proof
// the panel performs it.
//
// One file, sequential tests: main.ts installs its `window` message listener
// on import and ESM caches the module, so only the first boot runs init. Later
// tests reuse the mounted panel.

import { describe, it, expect } from 'vitest';
import type { ServerMessage } from '../../../shared/protocol';

const dispatch = (m: ServerMessage): void => {
    window.dispatchEvent(new MessageEvent('message', { data: m }));
};

/** `setState` payloads written by the webview (persisted UI preferences). */
const persisted: unknown[] = [];
/** Messages the webview posted to the host. */
const posted: Array<Record<string, unknown>> = [];
/** Message types posted while booting (before any test gets to clear `posted`). */
const bootTypes: string[] = [];
let capturingBoot = false;
let booted = false;

/** The message tree is built after the markdown chunk loads, which is async. */
async function waitFor<T>(probe: () => T | null | undefined, timeoutMs = 3000): Promise<T> {
    const start = Date.now();
    for (;;) {
        const value = probe();
        if (value !== null && value !== undefined) return value;
        if (Date.now() - start > timeoutMs) throw new Error('waitFor: timed out');
        await new Promise((r) => setTimeout(r, 20));
    }
}

async function boot(): Promise<void> {
    if (booted) return;
    booted = true;
    document.body.innerHTML = '<div id="app"></div>';
    const snapshot = {
        sessionId: 's1',
        activeTabId: 't1',
        tabs: [
            { id: 't1', name: 'Smoke', isActive: true, isStreaming: false, hasNotification: false },
            { id: 't2', name: 'Second', isActive: false, isStreaming: false, hasNotification: false },
            { id: 't3', name: 'Third', isActive: false, isStreaming: false, hasNotification: false },
        ],
        messages: [] as any[],
        isStreaming: false,
        tools: [] as string[],
    };
    (window as unknown as { acquireVsCodeApi?: () => unknown }).acquireVsCodeApi = () => ({
        setState: (s: unknown) => { persisted.push(s); },
        postMessage: (m: { type: string } & Record<string, unknown>) => {
            if (capturingBoot) bootTypes.push(m.type);
            posted.push(m);
            const reply: Record<string, ServerMessage> = {
                getState: { type: 'stateSync', state: snapshot, images: {} },
                getSkills: { type: 'skills', skills: [], commands: [{ name: 'compact', description: 'Compact context', source: 'builtin' }] },
            };
            const r = reply[m.type];
            if (r) setTimeout(() => dispatch(r), 0);
        },
        getState: () => undefined,
    });
    capturingBoot = true;
    await import('../../../webview/main');
    capturingBoot = false;
    await new Promise((r) => setTimeout(r, 30));
}

describe('host → panel messages, ' + __filename.split(/[\\/]/).pop()!, () => {
    it('focusComposer puts the caret in the composer', async () => {
        await boot();
        const input = document.getElementById('input') as HTMLTextAreaElement | null;
        expect(input, 'composer should be mounted').not.toBeNull();
        expect(document.activeElement).not.toBe(input);

        dispatch({ type: 'uiCommand', command: 'focusComposer' });

        expect(document.activeElement).toBe(input);
    });

    it('themeKindChanged lands on <html data-vscode-theme-kind> without a reload', async () => {
        await boot();
        expect(document.documentElement.dataset.vscodeThemeKind).toBeUndefined();

        dispatch({ type: 'themeKindChanged', kind: 'light' });
        expect(document.documentElement.dataset.vscodeThemeKind).toBe('light');

        dispatch({ type: 'themeKindChanged', kind: 'dark' });
        expect(document.documentElement.dataset.vscodeThemeKind).toBe('dark');
    });

    it('toggleFocusView (view/title eye action) flips the compact view and persists it', async () => {
        await boot();
        const btn = document.getElementById('btn-focus-view') as HTMLButtonElement;
        expect(btn.getAttribute('aria-pressed')).toBe('false');

        dispatch({ type: 'uiCommand', command: 'toggleFocusView' });
        expect(btn.getAttribute('aria-pressed')).toBe('true');
        expect(persisted.at(-1)).toMatchObject({ focusView: true });

        dispatch({ type: 'uiCommand', command: 'toggleFocusView' });
        expect(btn.getAttribute('aria-pressed')).toBe('false');
        expect(persisted.at(-1)).toMatchObject({ focusView: false });
    });

    it('a welcome starter sends its prompt at once and follows the editor state', async () => {
        await boot();
        const kinds = (): string[] => Array.from(document.querySelectorAll<HTMLElement>('.w-starter')).map((b) => b.dataset.starter ?? '');
        // No file, no selection: only the workspace-wide starters.
        await waitFor(() => (document.querySelector('.w-starter') ? kinds() : null));
        expect(kinds()).toEqual(['findTodos', 'overview']);

        // The active editor file appears → its starter is offered in place.
        dispatch({ type: 'editorFileChanged', path: '/work/src/a.ts', displayPath: 'src/a.ts' });
        expect(kinds()).toEqual(['explainFile', 'findTodos', 'overview']);

        (document.querySelector<HTMLElement>('.w-starter[data-starter="explainFile"]'))!.click();
        const sent = posted.find((m) => m.type === 'prompt');
        expect(sent).toBeTruthy();
        expect(String(sent!.text)).toContain('/work/src/a.ts');
        expect((document.getElementById('input') as HTMLTextAreaElement).value).toBe('');
    });

    it('the header status chip only stays for a config problem (the sidebar title bar shows the name)', async () => {
        await boot();
        const chip = document.getElementById('status-chip') as HTMLElement;
        // Config not discovered yet: nothing to say.
        expect(chip.classList.contains('status-issue')).toBe(false);

        const config = (status: string) => ({
            type: 'configState',
            config: { status, agentDir: '/pi', agentDirExists: true, providers: ['a'], models: [], skills: [], errors: [], discoveredAt: 1 },
        }) as ServerMessage;
        dispatch(config('ok'));
        expect(chip.classList.contains('status-ok')).toBe(true);
        expect(chip.classList.contains('status-issue')).toBe(false);

        dispatch(config('not-found'));
        expect(chip.classList.contains('status-issue')).toBe(true);
    });

    it('panel keybindings: switch tabs by position and direction', async () => {
        await boot();
        const switches = (): string[] => posted.filter((m) => m.type === 'switchTab').map((m) => String(m.tabId));

        dispatch({ type: 'uiCommand', command: 'switchTab', args: { index: 1 } });
        expect(switches()).toEqual(['t2']);

        // Relative moves wrap around the tab list; the out-of-range index is ignored.
        dispatch({ type: 'uiCommand', command: 'switchTab', args: { delta: -1 } });
        dispatch({ type: 'uiCommand', command: 'switchTab', args: { delta: 99 } });
        dispatch({ type: 'uiCommand', command: 'switchTab', args: {} });
        expect(switches()).toEqual(['t2', 't3']);
    });

    it('panel keybindings: cycle the thinking level and confirm it', async () => {
        await boot();
        dispatch({ type: 'models', models: [], availableThinkingLevels: ['off', 'low', 'high'], supportsThinking: true } as ServerMessage);

        dispatch({ type: 'uiCommand', command: 'cycleThinking', args: { delta: 1 } });
        dispatch({ type: 'uiCommand', command: 'cycleThinking', args: { delta: 1 } });
        const levels = posted.filter((m) => m.type === 'setThinkingLevel').map((m) => String(m.level));
        expect(levels).toEqual(['low', 'high']);
        expect(document.body.textContent).toContain('Thinking level: High');
    });

    it('panel keybindings: Ctrl+K opens the command menu on an empty composer', async () => {
        await boot();
        const input = document.getElementById('input') as HTMLTextAreaElement;
        expect(input.value).toBe('');
        document.getElementById('slash-menu')!.style.display = 'none';

        dispatch({ type: 'uiCommand', command: 'slashMenu' });
        expect(document.activeElement).toBe(input);
        expect(input.value).toBe('/');
        expect(document.getElementById('slash-menu')!.style.display).toBe('');
        expect(document.querySelector('.slash-item-name')?.textContent).toBe('/compact');

        // A draft is left alone: the menu keys off a leading "/" and the user's text wins.
        input.value = 'finish this thought';
        input.dispatchEvent(new Event('input', { bubbles: true })); // as typing would
        dispatch({ type: 'uiCommand', command: 'slashMenu' });
        expect(input.value).toBe('finish this thought');
        expect(document.getElementById('slash-menu')!.style.display).toBe('none');
    });

    const press = (key: string, mods: KeyboardEventInit = {}): void => {
        document.getElementById('input')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods }));
    };
    const sentTypes = (): string[] => posted.filter((m) => m.type === 'prompt' || m.type === 'steer' || m.type === 'queueMessage').map((m) => String(m.type));
    const composer = (): HTMLTextAreaElement => document.getElementById('input') as HTMLTextAreaElement;

    it('Enter follows pi-agent.sendKey; Shift+Enter is always a new line', async () => {
        await boot();
        posted.length = 0;
        // Default "enter": Enter sends.
        composer().value = 'one line';
        press('Enter');
        expect(sentTypes()).toEqual(['prompt']);
        expect(composer().value).toBe('');

        // "modEnter": Enter is a new line, the modifier sends.
        dispatch({ type: 'composerSettingsChanged', sendKey: 'modEnter', followUpDelivery: 'steer' });
        composer().value = 'needs a modifier';
        press('Enter');
        expect(sentTypes()).toEqual(['prompt']);
        expect(composer().value).toBe('needs a modifier');
        press('Enter', { ctrlKey: true });
        expect(sentTypes()).toEqual(['prompt', 'prompt']);

        // "smart": Enter sends a one-line draft, the modifier a multi-line one.
        dispatch({ type: 'composerSettingsChanged', sendKey: 'smart', followUpDelivery: 'steer' });
        composer().value = 'single';
        press('Enter');
        expect(sentTypes().length).toBe(3);
        composer().value = 'first\nsecond';
        press('Enter');
        expect(sentTypes().length).toBe(3);
        press('Enter', { metaKey: true });
        expect(sentTypes().length).toBe(4);

        composer().value = 'x';
        press('Enter', { shiftKey: true });
        expect(sentTypes().length).toBe(4);
    });

    it('Enter while streaming follows pi-agent.followUpDelivery; the modifier picks the other', async () => {
        await boot();
        posted.length = 0;
        dispatch({ type: 'stateSync', state: { isStreaming: true, messages: [], tools: [] } } as ServerMessage);
        await new Promise((r) => setTimeout(r, 20));

        dispatch({ type: 'composerSettingsChanged', sendKey: 'enter', followUpDelivery: 'queue' });
        composer().value = 'after this';
        press('Enter');
        composer().value = 'right now';
        press('Enter', { ctrlKey: true });

        dispatch({ type: 'composerSettingsChanged', sendKey: 'enter', followUpDelivery: 'steer' });
        composer().value = 'steer by default';
        press('Enter');
        composer().value = 'queue with the modifier';
        press('Enter', { ctrlKey: true });

        expect(sentTypes()).toEqual(['queueMessage', 'steer', 'steer', 'queueMessage']);
    });

    it('"Add to chat" (insertText) drops context into the composer at the caret, whitespace-safe', async () => {
        await boot();
        const input = composer();
        input.value = '';
        dispatch({ type: 'uiCommand', command: 'insertText', args: { text: '"C:/w/a.ts"' } });
        expect(input.value).toBe('"C:/w/a.ts"');

        input.value = 'why does';
        input.setSelectionRange(9, 9);
        dispatch({ type: 'uiCommand', command: 'insertText', args: { text: '"C:/w/a.ts"' } });
        expect(input.value).toBe('why does "C:/w/a.ts"');
        expect(input.selectionStart).toBe(input.value.length);

        input.value = 'see here break';
        input.setSelectionRange(8, 8);
        dispatch({ type: 'uiCommand', command: 'insertText', args: { text: '"C:/w/a.ts"' } });
        expect(input.value).toBe('see here "C:/w/a.ts" break');

        // Non-string text is ignored rather than inserting "undefined".
        input.value = 'x';
        dispatch({ type: 'uiCommand', command: 'insertText', args: { text: 42 } as never });
        expect(input.value).toBe('x');
    });

    it('a welcome starter never replaces a draft (it joins it instead) and does not send', async () => {
        await boot();
        const promptsBefore = posted.filter((m) => m.type === 'prompt').length;
        // Earlier tests left a run streaming; a starter lives on the empty, idle screen.
        dispatch({ type: 'stateSync', state: { isStreaming: false, messages: [], tools: [] } });
        const input = composer();
        input.value = '';
        await waitFor(() => (document.querySelector('.w-starter') ? true : null));

        input.value = 'my half-written question';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        (document.querySelector<HTMLElement>('.w-starter[data-starter="overview"]'))!.click();

        expect(posted.filter((m) => m.type === 'prompt').length).toBe(promptsBefore);
        expect(input.value.startsWith('my half-written question')).toBe(true);
        expect(input.value.length).toBeGreaterThan('my half-written question'.length);
    });

    it('asks for the model list at boot so the thinking-level shortcut works before the picker is ever opened', async () => {
        expect(bootTypes).toContain('getModels');
    });

    it('sessions (view/title history action) opens the session panel', async () => {
        await boot();
        expect(document.getElementById('session-panel')).toBeNull();

        dispatch({ type: 'uiCommand', command: 'sessions' });
        expect(document.getElementById('session-panel')).not.toBeNull();
    });
});
