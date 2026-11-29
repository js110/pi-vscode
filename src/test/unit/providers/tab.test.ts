import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PiSessionManager } from '../../../pi/session';
import { TabManager, type Tab, type TabFactory, type TabManagerAdapters, type TransportAdapter, type WorkspaceAdapter, type UIAdapter, type AgentCapabilities } from '../../../providers/tab';
import { EventRouter } from '../../../pi/events';
import { DiffManager } from '../../../providers/diff';
import { CheckpointManager } from '../../../providers/checkpoint';
import { refreshPiConfig } from '../../../pi/config';
import { t } from '../../../shared/i18n';
import type { DropResolveResult, PiConfigSnapshot, QueuedMessage, SerializedAgentState } from '../../../shared/protocol';

vi.mock('../../../pi/config', () => ({
    ensureConfigDiscovered: vi.fn(async () => CONFIG_SNAPSHOT),
    refreshPiConfig: vi.fn(async () => CONFIG_SNAPSHOT),
}));

const CONFIG_SNAPSHOT: PiConfigSnapshot = {
    status: 'ok',
    agentDir: '/home/u/.pi/agent',
    agentDirExists: true,
    providers: ['deepseek'],
    models: [{ provider: 'deepseek', id: 'deepseek-chat' }],
    skills: [],
    errors: [],
    discoveredAt: 1_000,
};

function makeTab(overrides: Partial<Tab['session']> = {}): Tab {
    const events = new EventRouter();
    // Stand-in for Pi's steering + follow-up queues so the host-side queue
    // view (and edit/remove/cancel) can be exercised end to end.
    const queue: { text: string; kind: QueuedMessage['kind']; images?: any }[] = [];
    const session = {
        events,
        session: undefined,
        serializeState: () => ({
            messages: [],
            isStreaming: false,
            tools: [],
        }),
        getSessionId: () => undefined,
        getSessionName: () => undefined,
        getContextUsage: () => undefined,
        getMessages: () => [],
        setMessages: () => {},
        getModels: () => [],
        getCurrentModel: () => undefined,
        getThinkingLevel: () => undefined,
        getAvailableThinkingLevels: () => [],
        supportsThinking: () => false,
        getSessionStats: () => undefined,
        setModel: vi.fn(async () => {}),
        setThinkingLevel: () => {},
        prompt: vi.fn(async () => {}),
        supportsImages: () => false,
        newSession: vi.fn(async () => {}),
        loadSession: vi.fn(async () => {}),
        setToolApprovalHandler: () => {},
        steer: vi.fn(async (text: string, images?: any) => {
            queue.push({ text, kind: 'steer', images });
        }),
        followUp: vi.fn(async (text: string, images?: any) => {
            queue.push({ text, kind: 'followUp', images });
        }),
        getQueuedMessages: () => queue.map(({ text, kind }) => ({ text, kind })),
        replaceQueuedMessages: vi.fn(async (next: QueuedMessage[]) => {
            queue.length = 0;
            for (const entry of next) queue.push({ text: entry.text, kind: entry.kind, images: entry.images });
            return [];
        }),
        isStreaming: false,
        abort: vi.fn(async () => {}),
        showModelPicker: vi.fn(async () => {}),
        cycleThinkingLevel: () => 'off',
        compact: vi.fn(async () => {}),
        getSkills: () => [],
        getCommands: () => [],
        getCurrentSessionPath: () => undefined,
        executeBuiltinCommand: vi.fn(async () => ({})),
        getSessionTree: vi.fn(() => []),
        navigateSessionTree: vi.fn(async () => ({})),
        labelSessionTree: vi.fn(),
        dispose: vi.fn(async () => {}),
        ...overrides,
    } as any;
    // Mirror the SDK's streaming truth: agent_start ⇒ streaming until the
    // run settles. The queue guards read the session flag, not the host's.
    events.onAll((event: any) => {
        if (event?.type === 'agent_start') session.isStreaming = true;
        if (event?.type === 'agent_settled') session.isStreaming = false;
    });
    const checkpointManager = new CheckpointManager();
    const diffManager = new DiffManager(session, checkpointManager);
    return {
        id: '',
        name: 'New Agent',
        session,
        diffManager,
        checkpointManager,
    };
}

function makeAdapters(overrides: { transport?: Partial<TransportAdapter>; workspace?: Partial<WorkspaceAdapter>; ui?: Partial<UIAdapter>; agent?: Partial<AgentCapabilities> } = {}): TabManagerAdapters {
    return {
        transport: {
            post: vi.fn(),
            setContext: vi.fn(),
            ...overrides.transport,
        },
        workspace: {
            openFile: vi.fn(),
            getCwd: vi.fn(() => '/work'),
            searchFiles: vi.fn(async () => []),
            searchSymbols: vi.fn(async () => []),
            resolveMentionPath: vi.fn(async () => null),
            readTextFile: vi.fn(async () => null),
            resolveDroppedFiles: vi.fn(async () => []),
            ...overrides.workspace,
        },
        ui: {
            showMessage: vi.fn(),
            confirmDialog: vi.fn(async () => false),
            openSettings: vi.fn(),
            writeClipboard: vi.fn(async () => {}),
            ...overrides.ui,
        },
        agent: {
            applyPreview: vi.fn(async () => ({
                previewId: 'ap-1',
                targetPath: '/work/a.ts',
                isNew: false,
                diff: '+code',
                addedLines: 1,
                removedLines: 0,
                code: 'code',
            })),
            applyConfirm: vi.fn(async () => ({ ok: true })),
            applyCancel: vi.fn(),
            getCompactionThreshold: vi.fn(() => 80),
            ...overrides.agent,
        },
    };
}

describe('TabManager', () => {
    it('initializes with a single active tab and emits initial state', async () => {
        const factory: TabFactory = { create: vi.fn(async () => makeTab()) };
        const adapters = makeAdapters();
        const manager = new TabManager(factory, adapters);
        await manager.initialize();

        expect(factory.create).toHaveBeenCalledTimes(1);
        expect(manager.activeTab).toBeDefined();
        expect(manager.getState().activeTabId).toBe(manager.activeTab!.id);
        expect(manager.getState().tabs).toHaveLength(1);
    });

    it('creates additional tabs on createTab and switches active tab', async () => {
        const factory: TabFactory = { create: vi.fn(async () => makeTab()) };
        const adapters = makeAdapters();
        const manager = new TabManager(factory, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'createTab' });
        expect(factory.create).toHaveBeenCalledTimes(2);
        expect(manager.getState().tabs).toHaveLength(2);

        const firstTabId = manager.getState().tabs![0].id;
        await manager.dispatch({ type: 'switchTab', tabId: firstTabId });
        expect(manager.activeTab!.id).toBe(firstTabId);
    });

    it('fires onStateChange when a state-changing dispatch occurs', async () => {
        const factory: TabFactory = { create: vi.fn(async () => makeTab()) };
        const adapters = makeAdapters();
        const manager = new TabManager(factory, adapters);
        await manager.initialize();

        const listener = vi.fn();
        manager.onStateChange(listener);

        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(listener).toHaveBeenCalled();
    });

    it('does not fire onStateChange for pure query messages', async () => {
        const factory: TabFactory = { create: vi.fn(async () => makeTab()) };
        const adapters = makeAdapters();
        const manager = new TabManager(factory, adapters);
        await manager.initialize();

        const listener = vi.fn();
        manager.onStateChange(listener);

        await manager.dispatch({ type: 'getModels' });
        expect(listener).not.toHaveBeenCalled();
        expect(adapters.transport.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'models' } as any));
    });

    it('dispatches pure UI side effects through the hooks', async () => {
        const factory: TabFactory = { create: vi.fn(async () => makeTab()) };
        const adapters = makeAdapters();
        const manager = new TabManager(factory, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'openFile', filePath: '/tmp/a.txt' });
        expect(adapters.workspace.openFile).toHaveBeenCalledWith('/tmp/a.txt');

        await manager.dispatch({ type: 'openSettings' });
        expect(adapters.ui.openSettings).toHaveBeenCalled();
    });

    it('bridges copyText through the host clipboard and acks the webview', async () => {
        const factory: TabFactory = { create: vi.fn(async () => makeTab()) };
        const adapters = makeAdapters();
        const manager = new TabManager(factory, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'copyText', text: 'copy me', requestId: 7 });
        expect(adapters.ui.writeClipboard).toHaveBeenCalledWith('copy me');
        expect(adapters.transport.post).toHaveBeenCalledWith({ type: 'clipboardResult', requestId: 7, ok: true });
    });

    it('reports a failed copyText ack with the error message', async () => {
        const factory: TabFactory = { create: vi.fn(async () => makeTab()) };
        const adapters = makeAdapters({
            ui: { writeClipboard: vi.fn(async () => { throw new Error('denied'); }) },
        });
        const manager = new TabManager(factory, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'copyText', text: 'copy me', requestId: 7 });
        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'clipboardResult', requestId: 7, ok: false, message: 'denied' }),
        );
    });

    it('gets the current agentEvent to the webview on a message for the active tab', async () => {
        const factory: TabFactory = { create: vi.fn(async () => makeTab()) };
        const adapters = makeAdapters();
        const manager = new TabManager(factory, adapters);
        await manager.initialize();

        manager.activeTab!.session.events.dispatch({ type: 'agent_start' } as any);
        expect(adapters.transport.post).toHaveBeenCalledWith(expect.objectContaining({ type: 'agentEvent' } as any));
        expect(adapters.transport.setContext).toHaveBeenCalledWith('pi-agent.isStreaming', true);
    });

    it('dispose cleans up all tabs and subscriptions', async () => {
        const factory: TabFactory = { create: vi.fn(async () => makeTab()) };
        const adapters = makeAdapters();
        const manager = new TabManager(factory, adapters);
        await manager.initialize();
        await manager.dispatch({ type: 'createTab' });

        manager.dispose();
        expect(manager.getState().tabs).toBeUndefined();
    });

    it('posts the config snapshot and refreshes it on request', async () => {
        const factory: TabFactory = { create: vi.fn(async () => makeTab()) };
        const adapters = makeAdapters();
        const manager = new TabManager(factory, adapters);
        await manager.initialize();

        await manager.postConfigSnapshot();
        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'configState', config: CONFIG_SNAPSHOT } as any),
        );

        vi.mocked(adapters.transport.post).mockClear();
        await manager.dispatch({ type: 'refreshConfig' });
        expect(refreshPiConfig).toHaveBeenCalledWith('/work');
        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'configState', config: CONFIG_SNAPSHOT } as any),
        );
    });

    it('prompts compaction once per stage as usage crosses the threshold', async () => {
        let percent: number = 82;
        const tab = makeTab({
            getContextUsage: () => ({ tokens: 1, contextWindow: 100, percent }) as any,
        });
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(manager.getState().compactionPrompt).toBe(82);

        // Still inside the threshold band: the same prompt persists, no escalation.
        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(manager.getState().compactionPrompt).toBe(82);

        // Crossing 90% escalates to the final prompt.
        percent = 92;
        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(manager.getState().compactionPrompt).toBe(92);
    });

    it('dismisses the compaction banner until the 90% escalation', async () => {
        let percent: number = 85;
        const tab = makeTab({
            getContextUsage: () => ({ tokens: 1, contextWindow: 100, percent }) as any,
        });
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(manager.getState().compactionPrompt).toBe(85);

        await manager.dispatch({ type: 'compactionDismiss' });
        expect(manager.getState().compactionPrompt).toBeNull();

        // Dismissal at the threshold stage does not resurrect; 90% does.
        percent = 86;
        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(manager.getState().compactionPrompt).toBeNull();

        percent = 93;
        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(manager.getState().compactionPrompt).toBe(93);
    });

    it('runs the native compact on accept and reports success', async () => {
        let percent = 85;
        const tab = makeTab({
            getContextUsage: () => ({ tokens: 1, contextWindow: 100, percent }) as any,
            compact: vi.fn(async () => {
                percent = 5;
            }),
        });
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        vi.mocked(adapters.transport.post).mockClear();

        await manager.dispatch({ type: 'compactionAccept' });
        expect(tab.session.compact).toHaveBeenCalled();
        expect(adapters.transport.post).toHaveBeenCalledWith({ type: 'compactionResult', ok: true });
        expect(manager.getState().compactionPrompt).toBeNull();
    });

    it('reports compaction failure without throwing and keeps the re-prompt stage', async () => {
        let percent = 85;
        const tab = makeTab({
            getContextUsage: () => ({ tokens: 1, contextWindow: 100, percent }) as any,
            compact: vi.fn(async () => {
                throw new Error('boom');
            }),
        });
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        vi.mocked(adapters.transport.post).mockClear();

        await expect(manager.dispatch({ type: 'compactionAccept' })).resolves.toBeUndefined();
        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'compactionResult', ok: false, message: expect.stringContaining('boom') }),
        );
        expect(manager.getState().compactionPrompt).toBeNull();

        // The failed threshold compact still escalates at 90%.
        percent = 91;
        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(manager.getState().compactionPrompt).toBe(91);
    });

    it('does not re-prompt right after an accepted compact while usage stays high', async () => {
        let percent = 85;
        const tab = makeTab({
            getContextUsage: () => ({ tokens: 1, contextWindow: 100, percent }) as any,
        });
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(manager.getState().compactionPrompt).toBe(85);

        // compact() succeeds but usage is recomputed lazily and stays high:
        // the banner must not instantly re-appear after an explicit accept.
        await manager.dispatch({ type: 'compactionAccept' });
        expect(manager.getState().compactionPrompt).toBeNull();

        // Once usage falls under the threshold the stage re-arms, so a later
        // climb prompts fresh.
        percent = 40;
        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        percent = 84;
        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(manager.getState().compactionPrompt).toBe(84);
    });

    it('ignores a second accept while a compact is in flight', async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const tab = makeTab({
            getContextUsage: () => ({ tokens: 1, contextWindow: 100, percent: 85 }) as any,
            compact: vi.fn(async () => {
                await gate;
            }),
        });
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        const first = manager.dispatch({ type: 'compactionAccept' });
        const second = manager.dispatch({ type: 'compactionAccept' });
        release();
        await Promise.all([first, second]);
        expect(tab.session.compact).toHaveBeenCalledTimes(1);
    });

    it('keeps the compaction prompt per tab across switches', async () => {
        let call = 0;
        const factory: TabFactory = {
            create: vi.fn(async () =>
                makeTab(
                    call++ === 0
                        ? { getContextUsage: () => ({ tokens: 1, contextWindow: 100, percent: 88 }) as any }
                        : {},
                ),
            ),
        };
        const manager = new TabManager(factory, makeAdapters());
        await manager.initialize();

        const highId = manager.getState().activeTabId!;
        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(manager.getState().compactionPrompt).toBe(88);

        // Creating a tab activates it, so the low-usage tab takes over.
        await manager.dispatch({ type: 'createTab' });
        const lowId = manager.getState().activeTabId!;
        expect(lowId).not.toBe(highId);
        expect(manager.getState().compactionPrompt).toBeNull();

        // The high tab's prompt stays parked per tab and returns on switch.
        await manager.dispatch({ type: 'switchTab', tabId: highId });
        expect(manager.getState().compactionPrompt).toBe(88);

        await manager.dispatch({ type: 'switchTab', tabId: lowId });
        expect(manager.getState().compactionPrompt).toBeNull();
    });

    it('passes prompt images through to the session', async () => {
        const tab = makeTab({ supportsImages: () => true });
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
        await manager.dispatch({ type: 'prompt', text: 'look', images: [png] });

        expect(tab.session.prompt).toHaveBeenCalledWith('look', [
            { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' },
        ]);
    });

    it('rejects prompt images when the model cannot accept them', async () => {
        const tab = makeTab({ supportsImages: () => false });
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
        await manager.dispatch({ type: 'prompt', text: 'look', images: [png] });

        expect(tab.session.prompt).not.toHaveBeenCalled();
        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'error' } as any),
        );
    });

    it('rejects invalid prompt images without starting a turn', async () => {
        const tab = makeTab();
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'prompt', text: 'look', images: ['data:image/png;base64,###'] });

        expect(tab.session.prompt).not.toHaveBeenCalled();
        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'error' } as any),
        );
    });

    it('sends a text-only prompt without an images option', async () => {
        const tab = makeTab();
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'prompt', text: 'plain' });

        expect(tab.session.prompt).toHaveBeenCalledWith('plain', undefined);
    });

    it('appends attached file contents to the prompt text', async () => {
        const tab = makeTab();
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({
            type: 'prompt',
            text: 'review this',
            attachContents: [{ name: 'a.py', content: 'print(1)' }],
        });

        expect(tab.session.prompt).toHaveBeenCalled();
        const [promptText, images] = (tab.session.prompt as any).mock.calls[0];
        expect(images).toBeUndefined();
        expect(promptText).toContain('review this');
        expect(promptText).toContain('[Attached file: a.py]');
        expect(promptText).toContain('print(1)');
    });

    it('does not start a turn for attachments with no usable text', async () => {
        const tab = makeTab();
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({
            type: 'prompt',
            text: '',
            attachContents: [{ name: 'a.md', content: '   \n  ' }],
        });

        expect(tab.session.prompt).not.toHaveBeenCalled();
    });

    it('still starts a turn for an attachment-only prompt', async () => {
        const tab = makeTab();
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({
            type: 'prompt',
            text: '',
            attachContents: [{ name: 'a.md', content: 'body' }],
        });

        expect(tab.session.prompt).toHaveBeenCalled();
        const [promptText] = (tab.session.prompt as any).mock.calls[0];
        expect(promptText).toContain('[Attached file: a.md]');
        expect(promptText).toContain('body');
    });

    it('sendToPi prompts the active tab when it is not streaming', async () => {
        const tab = makeTab();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, makeAdapters());
        await manager.initialize();

        await manager.sendToPi('look at this');

        expect(tab.session.prompt).toHaveBeenCalledWith('look at this', undefined);
        expect(tab.session.followUp).not.toHaveBeenCalled();
    });

    it('sendToPi steers the active tab while it is streaming', async () => {
        const tab = makeTab();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, makeAdapters());
        await manager.initialize();

        manager.activeTab!.session.events.dispatch({ type: 'agent_start' } as any);
        await manager.sendToPi('look at this');

        expect(tab.session.prompt).not.toHaveBeenCalled();
        expect(tab.session.steer).toHaveBeenCalledWith('look at this', undefined);
        expect(manager.getState().queuedMessages).toEqual([
            { text: 'look at this', kind: 'steer' },
        ]);
    });

    it('sendToPi resumes prompting once streaming settles', async () => {
        const tab = makeTab();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, makeAdapters());
        await manager.initialize();

        manager.activeTab!.session.events.dispatch({ type: 'agent_start' } as any);
        manager.activeTab!.session.events.dispatch({ type: 'agent_settled' } as any);
        await manager.sendToPi('look at this');

        expect(tab.session.prompt).toHaveBeenCalledWith('look at this', undefined);
    });

    it('fires onStateChange on agent_settled so the idle frame carries isStreaming=false', async () => {
        const tab = makeTab();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, makeAdapters());
        await manager.initialize();

        // The webview renders streaming-gated UI (turn action buttons)
        // from the state frame; agent_end keeps isStreaming=true on
        // purpose, so the settled frame must be pushed or that UI never
        // comes back.
        let settleEmits = 0;
        manager.onStateChange(() => { settleEmits++; });

        manager.activeTab!.session.events.dispatch({ type: 'agent_start' } as any);
        const afterStart = settleEmits;
        manager.activeTab!.session.events.dispatch({ type: 'agent_settled' } as any);

        expect(settleEmits).toBeGreaterThan(afterStart);
        expect(manager.getState().isStreaming).toBe(false);
    });

    it('sendToPi routes to the active tab in multi-tab setups', async () => {
        const first = makeTab();
        const second = makeTab();
        const factory: TabFactory = {
            create: vi.fn(async () => first),
        };
        const manager = new TabManager(factory, makeAdapters());
        await manager.initialize();
        // Replace the pool with distinct tabs for each create call.
        (factory.create as any).mockImplementation(async () => second);
        await manager.dispatch({ type: 'createTab' });

        await manager.sendToPi('hello');

        expect(second.session.prompt).toHaveBeenCalledWith('hello', undefined);
        expect(first.session.prompt).not.toHaveBeenCalled();
    });

    it('resets the compaction stage on a new session', async () => {
        let percent = 85;
        const tab = makeTab({
            getContextUsage: () => ({ tokens: 1, contextWindow: 100, percent }) as any,
            newSession: vi.fn(async () => {
                percent = 5;
            }),
        });
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(manager.getState().compactionPrompt).toBe(85);

        // A fresh session drops the usage, so no prompt is pending.
        await manager.dispatch({ type: 'newSession' });
        expect(manager.getState().compactionPrompt).toBeNull();

        // When the context fills up again the prompt fires like new.
        percent = 85;
        await manager.dispatch({ type: 'setThinkingLevel', level: 'medium' });
        expect(manager.getState().compactionPrompt).toBe(85);
    });

    it('auto-approves remembered tools and posts a memory trace', async () => {
        let handler: ((id: string, tool: string, args: any) => Promise<boolean>) | undefined;
        const tab = makeTab({
            setToolApprovalHandler: (h: any) => { handler = h; },
        });
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();
        expect(handler).toBeDefined();

        // First call prompts: a pending card is posted.
        const first = handler!('t1', 'write', {});
        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'toolCallPending' } as any),
        );

        // Remember + approve resolves the promise.
        await manager.dispatch({ type: 'rememberToolApproval', toolCallId: 't1', scope: 'session' });
        expect(await first).toBe(true);

        // Second call is auto-approved from memory with a trace, no card.
        vi.mocked(adapters.transport.post).mockClear();
        const second = await handler!('t2', 'write', {});
        expect(second).toBe(true);
        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'approvalTrace', toolCallId: 't2', toolName: 'write', scope: 'session' } as any),
        );
        expect(adapters.transport.post).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: 'toolCallPending' } as any),
        );
    });

    it('restores a background approval in its tab snapshot and rejects it on close', async () => {
        const handlers: Array<(id: string, tool: string, args: any) => Promise<boolean>> = [];
        const manager = new TabManager({ create: vi.fn(async () => makeTab({
            setToolApprovalHandler: (h: any) => { handlers.push(h); },
        })) }, makeAdapters());
        await manager.initialize();
        const firstId = manager.getState().activeTabId!;
        await manager.dispatch({ type: 'createTab' });
        const pending = handlers[0]('approval-1', 'write', { path: 'test.txt' });
        expect(manager.getSnapshot(true).state.pendingApprovals).toEqual([]);
        await manager.dispatch({ type: 'switchTab', tabId: firstId });
        expect(manager.getSnapshot(true).state.pendingApprovals).toEqual([
            { toolCallId: 'approval-1', toolName: 'write', args: { path: 'test.txt' } },
        ]);
        await manager.dispatch({ type: 'closeTab', tabId: firstId });
        expect(await pending).toBe(false);
    });

    it('never auto-approves dangerous tools from memory', async () => {
        let handler: ((id: string, tool: string, args: any) => Promise<boolean>) | undefined;
        const tab = makeTab({
            setToolApprovalHandler: (h: any) => { handler = h; },
        });
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'rememberToolApproval', toolCallId: 'missing', scope: 'global' });

        const pending = handler!('t1', 'bash', {});
        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'toolCallPending' } as any),
        );
        await manager.dispatch({ type: 'rememberToolApproval', toolCallId: 't1', scope: 'global' });
        expect(await pending).toBe(true);

        // Even though remember was requested, bash must prompt again.
        vi.mocked(adapters.transport.post).mockClear();
        handler!('t2', 'bash', {});
        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'toolCallPending' } as any),
        );
    });

    it('answers mention queries through the search hooks without a state change', async () => {
        const adapters = makeAdapters({
            workspace: {
                searchFiles: vi.fn(async () => ['src/a.ts']),
                searchSymbols: vi.fn(async () => [{ name: 'Tab', kind: 'Class', path: 'src/tab.ts', line: 8 }]),
            },
        });
        const manager = new TabManager({ create: vi.fn(async () => makeTab()) }, adapters);
        await manager.initialize();

        const listener = vi.fn();
        manager.onStateChange(listener);
        await manager.dispatch({ type: 'mentionQuery', query: 'tab', requestId: 7 });

        expect(adapters.transport.post).toHaveBeenCalledWith({
            type: 'mentionResults',
            requestId: 7,
            files: ['src/a.ts'],
            symbols: [{ name: 'Tab', kind: 'Class', path: 'src/tab.ts', line: 8 }],
        });
        expect(listener).not.toHaveBeenCalled();
    });

    it('answers dropFiles through the resolution hook without a state change', async () => {
        const adapters = makeAdapters({
            workspace: {
                resolveDroppedFiles: vi.fn(async (): Promise<DropResolveResult[]> => [
                    { status: 'path', path: '/w/src/a.ts' },
                    { status: 'path', path: '/w/img.png' },
                    { status: 'invalid' },
                ]),
            },
        });
        const manager = new TabManager({ create: vi.fn(async () => makeTab()) }, adapters);
        await manager.initialize();

        const listener = vi.fn();
        manager.onStateChange(listener);
        await manager.dispatch({
            type: 'dropFiles',
            uris: ['file:///w/src/a.ts', 'file:///w/img.png', 'file:///w/outside.txt'],
            requestId: 9,
        });

        expect(adapters.workspace.resolveDroppedFiles).toHaveBeenCalledWith([
            'file:///w/src/a.ts', 'file:///w/img.png', 'file:///w/outside.txt',
        ]);
        expect(adapters.transport.post).toHaveBeenCalledWith({
            type: 'dropResolved',
            requestId: 9,
            results: [
                { status: 'path', path: '/w/src/a.ts' },
                { status: 'path', path: '/w/img.png' },
                { status: 'invalid' },
            ],
        });
        expect(listener).not.toHaveBeenCalled();
    });

    it('expands a valid mention with the file content on prompt', async () => {
        const tab = makeTab();
        const adapters = makeAdapters({
            workspace: {
                resolveMentionPath: vi.fn(async (p: string) => (p === 'src/a.ts' ? '/abs/a.ts' : null)),
                readTextFile: vi.fn(async () => 'const a = 1;'),
            },
        });
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'prompt', text: 'explain @src/a.ts please', mentions: ['src/a.ts'] });

        const sent = vi.mocked(tab.session.prompt).mock.calls[0][0];
        expect(sent).toContain('explain @src/a.ts please');
        expect(sent).toContain('@src/a.ts:\n```ts\nconst a = 1;\n```');
    });

    it('strips invalid mentions, reports them, and still prompts', async () => {
        const tab = makeTab();
        const adapters = makeAdapters({
            workspace: {
                resolveMentionPath: vi.fn(async () => null),
            },
        });
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'prompt', text: 'look at @gone.ts now', mentions: ['gone.ts'] });

        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'error' } as any),
        );
        expect(tab.session.prompt).toHaveBeenCalledWith('look at now', undefined);
    });

    it('skips the turn when every mention is invalid and the remaining text is empty', async () => {
        const tab = makeTab();
        const adapters = makeAdapters({
            workspace: {
                resolveMentionPath: vi.fn(async () => null),
            },
        });
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'prompt', text: '@gone.ts', mentions: ['gone.ts'] });

        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'error' } as any),
        );
        expect(tab.session.prompt).not.toHaveBeenCalled();
    });

    it('ignores mentions that no longer appear in the message text', async () => {
        const tab = makeTab();
        const adapters = makeAdapters({
            workspace: {
                resolveMentionPath: vi.fn(async () => '/abs/a.ts'),
                readTextFile: vi.fn(async () => 'A'),
            },
        });
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        // The user deleted the @token from the draft before sending.
        await manager.dispatch({ type: 'prompt', text: 'plain question', mentions: ['src/a.ts'] });

        expect(adapters.workspace.resolveMentionPath).not.toHaveBeenCalled();
        expect(tab.session.prompt).toHaveBeenCalledWith('plain question', undefined);
    });

    it('does not expand a file token that only survives as a symbol-token prefix', async () => {
        const tab = makeTab();
        const adapters = makeAdapters({
            workspace: {
                resolveMentionPath: vi.fn(async () => '/abs/a.ts'),
                readTextFile: vi.fn(async () => 'l1\nl2'),
            },
        });
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        // '@src/a.ts' is not in the draft as a whole token — only
        // '@src/a.ts:42' is. The file ref must not be expanded too.
        await manager.dispatch({
            type: 'prompt',
            text: 'explain @src/a.ts:42',
            mentions: ['src/a.ts', 'src/a.ts:42'],
        });

        expect(adapters.workspace.resolveMentionPath).toHaveBeenCalledTimes(1);
        const sent = vi.mocked(tab.session.prompt).mock.calls[0][0];
        expect(sent).not.toContain('@src/a.ts:\n');
        expect(sent).toContain('@src/a.ts:42:');
    });

    it('steers instead of double-turning when a run starts during mention expansion', async () => {
        const tab = makeTab();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const adapters = makeAdapters({
            workspace: {
                resolveMentionPath: vi.fn(async (p: string) => {
                    await gate;
                    return p === 'src/a.ts' ? '/abs/a.ts' : null;
                }),
                readTextFile: vi.fn(async () => 'A'),
            },
        });
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        const dispatching = manager.dispatch({
            type: 'prompt', text: 'explain @src/a.ts please', mentions: ['src/a.ts'],
        });
        // While the host is expanding mentions, the agent starts streaming
        // (e.g. a queued follow-up drained first).
        manager.activeTab!.session.events.dispatch({ type: 'agent_start' } as any);
        release();
        await dispatching;
        expect(tab.session.prompt).not.toHaveBeenCalled();
        expect(tab.session.steer).toHaveBeenCalledWith(
            expect.stringContaining('explain'),
            undefined,
        );
        expect(manager.getState().queuedMessages).toEqual([
            { text: expect.stringContaining('explain'), kind: 'steer' },
        ]);
    });
});

describe('TabManager live streaming and queue bookkeeping', () => {
    async function setup() {
        const tab = makeTab();
        const factory: TabFactory = { create: vi.fn(async () => tab) };
        const adapters = makeAdapters();
        const manager = new TabManager(factory, adapters);
        await manager.initialize();
        return { tab, manager };
    }

    it('clears the live bubble buffers when an assistant message starts', async () => {
        const { tab, manager } = await setup();
        const state = manager.activeTab as any;
        state.agentStartTime = Date.now();
        state.streamingText = 'stale partial';
        state.streamingThinking = 'stale thought';
        state.isThinking = true;

        tab.session.events.dispatch({ type: 'message_start', message: { role: 'assistant' } } as any);
        expect(manager.getState().streamingText).toBe('');
        expect(manager.getState().streamingThinking).toBe('');
        expect(manager.getState().isThinking).toBe(false);
    });

    it('clears the live bubble buffers when an assistant message ends', async () => {
        const { tab, manager } = await setup();
        const state = manager.activeTab as any;
        state.agentStartTime = Date.now();
        state.streamingText = 'final answer';
        state.streamingThinking = 'thought';
        state.isThinking = true;

        tab.session.events.dispatch({ type: 'message_end', message: { role: 'assistant' } } as any);
        expect(manager.getState().streamingText).toBe('');
        expect(manager.getState().streamingThinking).toBe('');
    });

    it('keeps the run duration intact across assistant message boundaries', async () => {
        const { tab, manager } = await setup();
        const state = manager.activeTab as any;
        state.agentStartTime = 1_000;
        tab.session.events.dispatch({ type: 'message_start', message: { role: 'assistant' } } as any);
        tab.session.events.dispatch({ type: 'message_end', message: { role: 'assistant' } } as any);
        expect(state.agentStartTime).toBe(1_000);
    });

    it('does not re-book the turn the prompt already accounted for', async () => {
        const { tab, manager } = await setup();
        const state = manager.activeTab as any;
        state.pendingPromptTurns = [0];
        const startTurn = vi.spyOn(state.checkpointManager, 'startTurn');
        const setCurrentTurn = vi.spyOn(state.diffManager, 'setCurrentTurn');

        tab.session.events.dispatch({ type: 'message_start', message: { role: 'user' } } as any);

        expect(state.turnCounter).toBe(0);
        expect(startTurn).not.toHaveBeenCalled();
        expect(setCurrentTurn).not.toHaveBeenCalled();
        expect(state.pendingPromptTurns).toEqual([]);
    });

    it('books a fresh turn for a queued user message drained mid-run', async () => {
        const { tab, manager } = await setup();
        const state = manager.activeTab as any;
        const startTurn = vi.spyOn(state.checkpointManager, 'startTurn');
        const setCurrentTurn = vi.spyOn(state.diffManager, 'setCurrentTurn');

        tab.session.events.dispatch({ type: 'message_start', message: { role: 'user' } } as any);

        expect(state.turnCounter).toBe(1);
        expect(startTurn).toHaveBeenLastCalledWith(1);
        expect(setCurrentTurn).toHaveBeenLastCalledWith(1);
    });

    it('frees the queued user message path again after the next turn', async () => {
        const { tab, manager } = await setup();
        const state = manager.activeTab as any;
        tab.session.events.dispatch({ type: 'message_start', message: { role: 'user' } } as any);
        state.pendingPromptTurns = [1];
        tab.session.events.dispatch({ type: 'message_start', message: { role: 'user' } } as any);
        expect(state.turnCounter).toBe(1);
    });

    it('shows a retry notice for a compaction-busy refusal on an idle session', async () => {
        // Compaction on an idle session: a follow-up parked on the queue
        // would never drain (idle sessions do not drain queues), so the
        // message is dropped with a humanized notice — not a raw SDK error
        // that renders as a stuck red banner.
        const tab = makeTab({
            prompt: vi.fn(async () => {
                throw new Error(
                    'Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.',
                );
            }),
        } as any);
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) } as TabFactory, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'prompt', text: 'while compacting' } as any);

        expect(tab.session.prompt).toHaveBeenCalled();
        expect(tab.session.followUp).not.toHaveBeenCalled();
        expect(tab.session.steer).not.toHaveBeenCalled();
        expect((manager.activeTab as any).queuedMessages).toEqual([]);
        expect(adapters.ui.showMessage).toHaveBeenCalledWith(t('compact.sendBlocked'));
        expect(adapters.transport.post).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: 'error' }),
        );
    });

    it('steers when a run that started mid-send refuses the prompt', async () => {
        const tab = makeTab({
            prompt: vi.fn(async () => {
                // The SDK saw a run in flight between our check and this call.
                (tab.session as any).isStreaming = true;
                throw new Error(
                    "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
                );
            }),
        } as any);
        const manager = new TabManager({ create: vi.fn(async () => tab) } as TabFactory, makeAdapters());
        await manager.initialize();

        await manager.dispatch({ type: 'prompt', text: 'meanwhile' } as any);

        expect(tab.session.steer).toHaveBeenCalledWith('meanwhile', undefined);
        expect(tab.session.followUp).not.toHaveBeenCalled();
        expect(manager.getState().queuedMessages).toEqual([{ text: 'meanwhile', kind: 'steer' }]);
    });

    it('sends a steer as a fresh prompt when the session is idle', async () => {
        // An idle session never drains its queue — parking a steer there
        // would leave it sitting until the next prompt.
        const tab = makeTab();
        const manager = new TabManager({ create: vi.fn(async () => tab) } as TabFactory, makeAdapters());
        await manager.initialize();

        await manager.dispatch({ type: 'steer', text: 'take over' } as any);

        expect(tab.session.prompt).toHaveBeenCalledWith('take over', undefined);
        expect(tab.session.steer).not.toHaveBeenCalled();
        expect((manager.activeTab as any).queuedMessages).toEqual([]);
    });

    it('rejects a text-less queue entry instead of parking a ghost', async () => {
        // The SDK dequeues by matching the user message text: an entry
        // without text could never be removed from the queue again.
        const tab = makeTab({ supportsImages: () => true });
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) } as TabFactory, adapters);
        await manager.initialize();
        tab.session.events.dispatch({ type: 'agent_start' } as any);

        const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
        await manager.dispatch({ type: 'queueMessage', text: '', images: [png] } as any);

        expect(tab.session.followUp).not.toHaveBeenCalled();
        expect(adapters.transport.post).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'error' }),
        );
        expect((manager.activeTab as any).queuedMessages).toEqual([]);
    });

    it('reports replay failures instead of silently losing edited entries', async () => {
        const tab = makeTab();
        const adapters = makeAdapters();
        const manager = new TabManager({ create: vi.fn(async () => tab) } as TabFactory, adapters);
        await manager.initialize();
        tab.session.events.dispatch({ type: 'agent_start' } as any);
        await manager.dispatch({ type: 'queueMessage', text: 'one' } as any);
        // The view went stale: the entry drained before the replace ran.
        (tab.session as any).replaceQueuedMessages = vi.fn(async () => [
            { text: 'one', kind: 'followUp' },
        ]);

        await manager.dispatch({ type: 'editQueuedMessage', index: 0, text: 'one edited' } as any);

        expect(adapters.ui.showMessage).toHaveBeenCalledWith(
            expect.stringContaining('1'),
        );
    });

    it('releases the turn index when a prompt fails for a real reason', async () => {
        const tab = makeTab({
            prompt: vi.fn(async () => {
                throw new Error('provider exploded');
            }),
        } as any);
        const manager = new TabManager({ create: vi.fn(async () => tab) } as TabFactory, makeAdapters());
        await manager.initialize();
        const startTurn = vi.spyOn(tab.checkpointManager, 'startTurn');

        await expect(manager.dispatch({ type: 'prompt', text: 'boom' } as any)).rejects.toThrow(
            'provider exploded',
        );
        expect((manager.activeTab as any).turnCounter).toBe(0);
        expect(startTurn).toHaveBeenCalledTimes(1);
    });

    it('keeps queued images attached when the queue is edited', async () => {
        const tab = makeTab({ supportsImages: () => true });
        const manager = new TabManager({ create: vi.fn(async () => tab) } as TabFactory, makeAdapters());
        await manager.initialize();
        tab.session.events.dispatch({ type: 'agent_start' } as any);

        const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
        await manager.dispatch({ type: 'queueMessage', text: 'look at this', images: [png] } as any);

        // The state frame is text/kind only; the payload stays host-side.
        expect(manager.getState().queuedMessages).toEqual([{ text: 'look at this', kind: 'followUp' }]);
        expect((manager.activeTab as any).queuedMessages[0].images).toHaveLength(1);

        await manager.dispatch({ type: 'editQueuedMessage', index: 0, text: 'look at that' } as any);

        expect(tab.session.replaceQueuedMessages).toHaveBeenLastCalledWith([
            expect.objectContaining({ text: 'look at that', kind: 'followUp' }),
        ]);
        const queued = (manager.activeTab as any).queuedMessages;
        expect(queued).toHaveLength(1);
        expect(queued[0].text).toBe('look at that');
        expect(queued[0].images).toHaveLength(1);
    });

    it('keeps the other entries intact when one is removed', async () => {
        const tab = makeTab({ supportsImages: () => true });
        const manager = new TabManager({ create: vi.fn(async () => tab) } as TabFactory, makeAdapters());
        await manager.initialize();
        tab.session.events.dispatch({ type: 'agent_start' } as any);

        const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
        await manager.dispatch({ type: 'queueMessage', text: 'first', images: [png] } as any);
        await manager.dispatch({ type: 'queueMessage', text: 'second' } as any);

        await manager.dispatch({ type: 'removeQueuedMessage', index: 0 } as any);

        const queued = (manager.activeTab as any).queuedMessages;
        expect(queued.map((m: QueuedMessage) => m.text)).toEqual(['second']);
        expect(queued[0].images).toBeUndefined();
    });

    it('clears the queue and its images on cancel', async () => {
        const tab = makeTab({ supportsImages: () => true });
        const manager = new TabManager({ create: vi.fn(async () => tab) } as TabFactory, makeAdapters());
        await manager.initialize();
        tab.session.events.dispatch({ type: 'agent_start' } as any);

        const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
        await manager.dispatch({ type: 'queueMessage', text: 'first', images: [png] } as any);
        expect((manager.activeTab as any).queuedMessages).toHaveLength(1);

        await manager.dispatch({ type: 'cancelQueue' } as any);

        expect(tab.session.replaceQueuedMessages).toHaveBeenLastCalledWith([]);
        expect((manager.activeTab as any).queuedMessages).toEqual([]);
    });
});

describe('TabManager built-in slash command dispatch', () => {
    async function setup(overrides: Partial<Tab['session']> = {}, adapterOverrides: { transport?: Partial<TransportAdapter>; workspace?: Partial<WorkspaceAdapter>; ui?: Partial<UIAdapter>; agent?: Partial<AgentCapabilities> } = {}) {
        const tab = makeTab(overrides);
        const adapters = makeAdapters(adapterOverrides);
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();
        return { tab, adapters, manager };
    }

    it('runs SDK compaction for /compact instead of prompting', async () => {
        const { tab, adapters, manager } = await setup();
        await manager.dispatch({ type: 'prompt', text: '/compact' });
        expect(tab.session.compact).toHaveBeenCalledWith(undefined);
        expect(tab.session.prompt).not.toHaveBeenCalled();
        const result = vi.mocked(adapters.transport.post).mock.calls.find(
            (call) => (call[0] as any).type === 'compactionResult',
        );
        expect((result?.[0] as any)?.ok).toBe(true);
    });

    it('passes /compact arguments as custom instructions', async () => {
        const { tab, manager } = await setup();
        await manager.dispatch({ type: 'prompt', text: '/compact   keep the plan and todos' });
        expect(tab.session.compact).toHaveBeenCalledWith('keep the plan and todos');
        expect(tab.session.prompt).not.toHaveBeenCalled();
    });

    it('rejects /compact while streaming without compacting or prompting', async () => {
        const { tab, adapters, manager } = await setup();
        (manager.activeTab as any).isStreaming = true;
        await manager.dispatch({ type: 'prompt', text: '/compact' });
        expect(tab.session.compact).not.toHaveBeenCalled();
        expect(tab.session.prompt).not.toHaveBeenCalled();
        expect(adapters.ui.showMessage).toHaveBeenCalled();
    });

    it('starts a new session for /new', async () => {
        const { tab, manager } = await setup();
        await manager.dispatch({ type: 'prompt', text: '/new' });
        expect(tab.session.newSession).toHaveBeenCalled();
        expect(tab.session.prompt).not.toHaveBeenCalled();
    });

    it('opens the model picker for /model', async () => {
        const { tab, manager } = await setup();
        await manager.dispatch({ type: 'prompt', text: '/model' });
        expect(tab.session.showModelPicker).toHaveBeenCalled();
        expect(tab.session.prompt).not.toHaveBeenCalled();
    });

    it('renames the session for /name <args> and reports usage without args', async () => {
        const { tab, manager } = await setup({
            setSessionName: vi.fn(),
            getCurrentSessionPath: vi.fn(() => undefined),
            getSessions: vi.fn(async () => []),
        });
        await manager.dispatch({ type: 'prompt', text: '/name My Session' });
        expect(tab.session.setSessionName).toHaveBeenCalledWith('My Session');
        await manager.dispatch({ type: 'prompt', text: '/name' });
        expect(tab.session.setSessionName).toHaveBeenCalledTimes(1);
    });

    it('posts the sessions list for /resume', async () => {
        const { adapters, manager } = await setup({
            getSessions: vi.fn(async () => []),
        });
        await manager.dispatch({ type: 'prompt', text: '/resume' });
        const sent = vi.mocked(adapters.transport.post).mock.calls.find(
            (call) => (call[0] as any).type === 'sessions',
        );
        expect(sent).toBeDefined();
    });

    it('opens settings for /settings and dispatches native login separately', async () => {
        const { tab, adapters, manager } = await setup();
        await manager.dispatch({ type: 'prompt', text: '/settings' });
        expect(adapters.ui.openSettings).toHaveBeenCalledTimes(1);
        await manager.dispatch({ type: 'prompt', text: '/login' });
        expect(adapters.ui.openSettings).toHaveBeenCalledTimes(1);
        expect(tab.session.executeBuiltinCommand).toHaveBeenCalledWith('login', '');
    });

    it('copies the last assistant reply for /copy', async () => {
        const { adapters, manager } = await setup({
            getMessages: vi.fn(() => [
                { role: 'assistant', content: [{ type: 'text', text: 'the answer' }] },
            ]),
        });
        await manager.dispatch({ type: 'prompt', text: '/copy' });
        expect(adapters.ui.writeClipboard).toHaveBeenCalledWith('the answer');
        expect(adapters.ui.showMessage).toHaveBeenCalled();
    });

    it('reports an empty clipboard source for /copy without replies', async () => {
        const { adapters, manager } = await setup();
        await manager.dispatch({ type: 'prompt', text: '/copy' });
        expect(adapters.ui.writeClipboard).not.toHaveBeenCalled();
        expect(adapters.ui.showMessage).toHaveBeenCalled();
    });

    it('executes tree natively instead of prompting', async () => {
        const { tab, adapters, manager } = await setup();
        await manager.dispatch({ type: 'prompt', text: '/tree' });
        expect(tab.session.prompt).not.toHaveBeenCalled();
        expect(adapters.transport.post).toHaveBeenCalledWith({ type: 'sessionTree', tabId: manager.activeTab!.id, entries: [] });
    });

    it.each(['prompt', 'steer', 'followUp', 'queueMessage'] as const)('intercepts reload on the %s entry point', async type => {
        const { tab, manager } = await setup();
        await manager.dispatch({ type, text: '/reload' });
        expect(tab.session.executeBuiltinCommand).toHaveBeenCalledWith('reload', '');
        expect(tab.session.prompt).not.toHaveBeenCalled();
        expect(tab.session.steer).not.toHaveBeenCalled();
        expect(tab.session.followUp).not.toHaveBeenCalled();
    });

    it('refreshes the transcript, command menu, and draft after tree navigation', async () => {
        const { adapters, manager } = await setup({ navigateSessionTree: vi.fn(async () => ({ changed: true, editorText: 'branch draft' })) });
        const stateChanged = vi.fn();
        manager.onStateChange(stateChanged);
        await manager.dispatch({ type: 'navigateSessionTree', entryId: 'branch', summarize: false });
        expect(stateChanged).toHaveBeenCalled();
        expect(adapters.transport.post).toHaveBeenCalledWith({ type: 'skills', skills: [], commands: [] });
        expect(adapters.transport.post).toHaveBeenCalledWith({ type: 'composerText', tabId: expect.any(String), text: 'branch draft' });
    });
    it('opens the selected session tree only after a successful resume', async () => {
        const { adapters, manager, tab } = await setup({ loadSession: vi.fn(async () => true) });
        await manager.dispatch({ type: 'loadSession', sessionPath: '/selected.jsonl', openTree: true });
        expect(adapters.transport.post).toHaveBeenCalledWith({ type: 'sessionTree', tabId: manager.activeTab!.id, entries: [] });
        vi.mocked(adapters.transport.post).mockClear();
        vi.mocked(tab.session.loadSession).mockResolvedValueOnce(false);
        await manager.dispatch({ type: 'loadSession', sessionPath: '/cancelled.jsonl', openTree: true });
        expect(adapters.transport.post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'sessionTree' }));
    });

    it('falls through to the normal prompt for unknown slash commands', async () => {
        const { tab, manager } = await setup();
        await manager.dispatch({ type: 'prompt', text: '/nope' });
        expect(tab.session.prompt).toHaveBeenCalled();
    });

    it('executes a queued builtin immediately instead of queueing it as text', async () => {
        const { tab, manager } = await setup();
        (manager.activeTab as any).isStreaming = true;
        await manager.dispatch({ type: 'queueMessage', text: '/model' });
        expect(tab.session.showModelPicker).toHaveBeenCalled();
        expect(tab.session.followUp).not.toHaveBeenCalled();
    });

    it('still queues plain text while streaming', async () => {
        const { tab, manager } = await setup();
        tab.session.events.dispatch({ type: 'agent_start' } as any);
        await manager.dispatch({ type: 'queueMessage', text: 'hello' });
        expect(tab.session.followUp).toHaveBeenCalledWith('hello', undefined);
        expect(manager.getState().queuedMessages).toEqual([
            { text: 'hello', kind: 'followUp' },
        ]);
    });

    it('intercepts a builtin sent through the followUp channel', async () => {
        const { tab, manager } = await setup();
        await manager.dispatch({ type: 'followUp', text: '/model' });
        expect(tab.session.showModelPicker).toHaveBeenCalled();
        expect(tab.session.followUp).not.toHaveBeenCalled();
    });

    it('rejects /compact and /new queued while streaming', async () => {
        const { tab, adapters, manager } = await setup();
        (manager.activeTab as any).isStreaming = true;
        await manager.dispatch({ type: 'queueMessage', text: '/compact' });
        await manager.dispatch({ type: 'queueMessage', text: '/new' });
        expect(tab.session.compact).not.toHaveBeenCalled();
        expect(tab.session.newSession).not.toHaveBeenCalled();
        expect(tab.session.followUp).not.toHaveBeenCalled();
        expect(adapters.ui.showMessage).toHaveBeenCalledTimes(2);
    });

    it('rejects /compact on a read-only locked tab', async () => {
        const { tab, adapters, manager } = await setup();
        (manager.activeTab as any).lock = { occupancy: 'read-only' };
        await manager.dispatch({ type: 'prompt', text: '/compact' });
        expect(tab.session.compact).not.toHaveBeenCalled();
        expect(adapters.ui.showMessage).toHaveBeenCalled();
    });

    it('rejects /compact while another compaction is in flight', async () => {
        const { tab, adapters, manager } = await setup();
        (manager.activeTab as any).compactionInFlight = true;
        await manager.dispatch({ type: 'prompt', text: '/compact' });
        expect(tab.session.compact).not.toHaveBeenCalled();
        expect(adapters.ui.showMessage).toHaveBeenCalled();
    });

    it('rejects /compact via steer but executes /model', async () => {
        const { tab, manager } = await setup({ steer: vi.fn(async () => {}) });
        (manager.activeTab as any).isStreaming = true;
        await manager.dispatch({ type: 'steer', text: '/compact' });
        expect(tab.session.compact).not.toHaveBeenCalled();
        expect(tab.session.steer).not.toHaveBeenCalled();
        await manager.dispatch({ type: 'steer', text: '/model' });
        expect(tab.session.showModelPicker).toHaveBeenCalled();
        expect(tab.session.steer).not.toHaveBeenCalled();
    });

    it('refuses editing a queue item into a builtin command', async () => {
        const { tab, adapters, manager } = await setup();
        (manager.activeTab as any).queuedMessages = [{ text: 'hello', kind: 'steer' }];
        await manager.dispatch({ type: 'editQueuedMessage', index: 0, text: '/new' });
        expect(tab.session.replaceQueuedMessages).not.toHaveBeenCalled();
        expect(adapters.ui.showMessage).toHaveBeenCalled();
    });

    it('applies an explicit thinking level with an argument', async () => {
        const { tab, manager } = await setup({
            setThinkingLevel: vi.fn(),
            getAvailableThinkingLevels: vi.fn(() => ['off', 'medium', 'high']),
            cycleThinkingLevel: vi.fn(() => 'off'),
        });
        await manager.dispatch({ type: 'prompt', text: '/thinking high' });
        expect(tab.session.setThinkingLevel).toHaveBeenCalledWith('high');
        expect(tab.session.cycleThinkingLevel).not.toHaveBeenCalled();
    });

    it('renames via /name without opening the sessions panel', async () => {
        const { adapters, manager } = await setup({
            setSessionName: vi.fn(),
            getCurrentSessionPath: vi.fn(() => undefined),
            getSessions: vi.fn(async () => []),
        });
        await manager.dispatch({ type: 'prompt', text: '/name Renamed' });
        const sent = vi.mocked(adapters.transport.post).mock.calls.find(
            (call) => (call[0] as any).type === 'sessions',
        );
        expect(sent).toBeUndefined();
    });

    it('reports nothing-to-compact distinctly when the session is too small', async () => {
        const { adapters, manager } = await setup({
            compact: vi.fn(async () => {
                throw new Error('Nothing to compact (session too small)');
            }),
        });
        await manager.dispatch({ type: 'prompt', text: '/compact' });
        const result = vi.mocked(adapters.transport.post).mock.calls.find(
            (call) => (call[0] as any).type === 'compactionResult',
        );
        expect((result?.[0] as any)?.ok).toBe(false);
        expect((result?.[0] as any)?.message).toBe(t('compact.nothingToCompact'));
        expect((result?.[0] as any)?.benign).toBe(true);
    });

    it('includes the underlying detail for real compaction failures', async () => {
        const { adapters, manager } = await setup({
            compact: vi.fn(async () => {
                throw new Error('provider 500: boom');
            }),
        });
        await manager.dispatch({ type: 'prompt', text: '/compact' });
        const result = vi.mocked(adapters.transport.post).mock.calls.find(
            (call) => (call[0] as any).type === 'compactionResult',
        );
        expect((result?.[0] as any)?.ok).toBe(false);
        expect(((result?.[0] as any)?.message as string)).toContain('boom');
        expect((result?.[0] as any)?.benign).toBe(false);
    });
});

describe('TabManager cache warming + bug report (SDK 0.86+)', () => {
    async function setup(overrides: Partial<Tab['session']> = {}) {
        const tab = makeTab(overrides);
        const manager = new TabManager({ create: vi.fn(async () => tab) }, makeAdapters());
        await manager.initialize();
        return { tab, manager };
    }

    it('propagates a cache_warming_decision to the state frame and fires onStateChange', async () => {
        const { manager } = await setup();
        const listener = vi.fn();
        manager.onStateChange(listener);

        manager.activeTab!.session.events.dispatch({
            type: 'cache_warming_decision',
            phase: 'idle',
            warmCost: 10,
            missCost: 100,
            continuationProbability: 0.5,
            expectedSavings: 45,
            economicsAvailable: true,
            action: 'warm',
        } as any);

        expect(listener).toHaveBeenCalled();
        expect(manager.getState().cacheWarmingDecision).toEqual(
            expect.objectContaining({ action: 'warm', expectedSavings: 45 }),
        );
    });

    it('leaves the last decision off snapshots once the session restarts', async () => {
        const { manager } = await setup();
        manager.activeTab!.session.events.dispatch({
            type: 'cache_warming_decision',
            action: 'stop',
        } as any);
        expect(manager.getState().cacheWarmingDecision).toBeDefined();

        await manager.dispatch({ type: 'newSession' });
        expect(manager.getState().cacheWarmingDecision).toBeUndefined();
    });

    it('setCacheWarmingMode delegates to the active session', async () => {
        const { tab, manager } = await setup({
            setCacheWarmingMode: vi.fn(),
        });
        manager.setCacheWarmingMode('idle');
        expect(tab.session.setCacheWarmingMode).toHaveBeenCalledWith('idle');
    });

    it('generateDiagnosticSummary delegates to the session', async () => {
        const signal = new AbortController().signal;
        const { tab, manager } = await setup({
            summarizeForBugReport: vi.fn(async () => '# summary'),
        });
        await expect(manager.generateDiagnosticSummary({ signal })).resolves.toBe('# summary');
        expect(tab.session.summarizeForBugReport).toHaveBeenCalledWith({ signal });
    });

    it('generateDiagnosticSummary rejects while a turn is streaming', async () => {
        const { manager } = await setup({
            summarizeForBugReport: vi.fn(async () => '# summary'),
        });
        (manager.activeTab as any).isStreaming = true;
        await expect(
            manager.generateDiagnosticSummary({ signal: new AbortController().signal }),
        ).rejects.toThrow(t('diagnostic.busy'));
    });

    it('generateDiagnosticSummary rejects when the installed SDK lacks the API', async () => {
        const { manager } = await setup();
        await expect(
            manager.generateDiagnosticSummary({ signal: new AbortController().signal }),
        ).rejects.toThrow(t('diagnostic.unsupported'));
    });
});

describe('TabManager checkpoint stepping and tab attention', () => {
    const userTurn = (text: string) => ({ role: 'user', content: text });
    const assistantTurn = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] });
    // Host-side tab state beyond the factory contract (the manager's TabState view).
    type LiveTab = Tab & {
        suspendedMessages: any[];
        pendingApprovals: Map<string, { resolve: (ok: boolean) => void; toolName: string; args: string }>;
        compactionPrompt: number | null;
    };

    it('walks the checkpoint timeline one turn at a time and keeps the whole tail redoable', async () => {
        const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pi-steps-'));
        try {
            const a = path.join(dir, 'a.txt');
            const b = path.join(dir, 'b.txt');
            await fs.promises.writeFile(a, 'a0', 'utf8');
            await fs.promises.writeFile(b, 'b0', 'utf8');
            let store: any[] = [userTurn('1'), assistantTurn('1'), userTurn('2'), assistantTurn('2'), userTurn('3'), assistantTurn('3')];
            const tab = makeTab({
                getMessages: () => [...store],
                setMessages: (messages: any[]) => { store = [...messages]; },
                // Same cutoff math as the real adapter (PiSessionManager.rollbackTo).
                rollbackTo: (messageIndex: number) => {
                    const cutoff = PiSessionManager.findCutoffIndex(store, messageIndex);
                    if (cutoff < 0 || cutoff >= store.length) return { cutoff, suspended: [] };
                    const suspended = store.slice(cutoff);
                    store = store.slice(0, cutoff);
                    return { cutoff, suspended };
                },
            });
            tab.checkpointManager.startTurn(1);
            tab.checkpointManager.recordFileState(a, 'a0');
            tab.checkpointManager.startTurn(2);
            tab.checkpointManager.recordFileState(b, 'b0');
            await fs.promises.writeFile(a, 'a1', 'utf8');
            await fs.promises.writeFile(b, 'b1', 'utf8');
            // Turn 3 edited nothing: it has no checkpoint and belongs to the head.

            const manager = new TabManager({ create: vi.fn(async () => tab) }, makeAdapters());
            await manager.initialize();
            const active = manager.activeTab as LiveTab;
            expect(manager.getState().checkpointNav).toEqual({ position: 2, total: 2 });

            await manager.dispatch({ type: 'stepCheckpoint', direction: 'next' }); // already at the head
            expect(active.checkpointManager.rollbackPoint).toBeNull();

            await manager.dispatch({ type: 'stepCheckpoint', direction: 'prev' });
            expect(active.checkpointManager.rollbackPoint).toBe(1);
            expect(await fs.promises.readFile(b, 'utf8')).toBe('b0');
            expect(await fs.promises.readFile(a, 'utf8')).toBe('a1');
            expect(store.map((m) => m.role)).toEqual(['user', 'assistant']);
            expect(manager.getState().checkpointNav).toEqual({ position: 1, total: 2 });

            await manager.dispatch({ type: 'stepCheckpoint', direction: 'prev' });
            expect(active.checkpointManager.rollbackPoint).toBe(0);
            expect(await fs.promises.readFile(a, 'utf8')).toBe('a0');
            expect(store).toEqual([]);
            // Stepping back twice must not lose the tail cut by the first step.
            expect(active.suspendedMessages).toHaveLength(6);
            expect(manager.getState().checkpointNav).toEqual({ position: 0, total: 2 });

            await manager.dispatch({ type: 'stepCheckpoint', direction: 'prev' }); // before the first checkpoint
            expect(active.checkpointManager.rollbackPoint).toBe(0);
            expect(active.suspendedMessages).toHaveLength(6);

            await manager.dispatch({ type: 'stepCheckpoint', direction: 'next' });
            expect(active.checkpointManager.rollbackPoint).toBe(1);
            expect(await fs.promises.readFile(a, 'utf8')).toBe('a1');
            expect(await fs.promises.readFile(b, 'utf8')).toBe('b0');
            expect(store.map((m) => m.role)).toEqual(['user', 'assistant']);
            expect(active.suspendedMessages).toHaveLength(4);

            // The last step lands on the head, which carries the turn without a checkpoint.
            await manager.dispatch({ type: 'stepCheckpoint', direction: 'next' });
            expect(active.checkpointManager.rollbackPoint).toBeNull();
            expect(await fs.promises.readFile(b, 'utf8')).toBe('b1');
            expect(store).toHaveLength(6);
            expect(active.suspendedMessages).toEqual([]);
            expect(manager.getState().checkpointNav).toEqual({ position: 2, total: 2 });
        } finally {
            await fs.promises.rm(dir, { recursive: true, force: true });
        }
    });

    it('flags only the background tab that waits for the user', async () => {
        const created: Tab[] = [];
        const factory: TabFactory = { create: vi.fn(async () => { const tab = makeTab(); created.push(tab); return tab; }) };
        const manager = new TabManager(factory, makeAdapters());
        await manager.initialize();
        await manager.dispatch({ type: 'createTab' });
        // Approvals and prompts live on the manager's per-tab state, not the factory tab.
        const live = (id: string) => (manager as any)._tabs.get(id) as LiveTab;
        const [first, second] = manager.getState().tabs!.map((info) => live(info.id));
        expect(manager.getState().tabs!.map((info) => info.needsAttention)).toEqual([false, false]);

        // An approval waits on the background tab; the active one is where the user already is.
        first.pendingApprovals.set('call-1', { resolve: vi.fn(), toolName: 'bash', args: '{}' });
        expect(manager.getState().tabs!.map((info) => info.needsAttention)).toEqual([true, false]);
        second.pendingApprovals.set('call-2', { resolve: vi.fn(), toolName: 'bash', args: '{}' });
        expect(manager.getState().tabs!.map((info) => info.needsAttention)).toEqual([true, false]);
        first.pendingApprovals.clear();
        second.pendingApprovals.clear();
        expect(manager.getState().tabs!.map((info) => info.needsAttention)).toEqual([false, false]);

        // A compaction prompt is user input too, so it blocks the program status.
        first.compactionPrompt = 3;
        expect(manager.getState().tabs![0].needsAttention).toBe(true);
        expect(manager.getProgramStatus()).toBe('idle');
        second.compactionPrompt = 3;
        expect(manager.getProgramStatus()).toBe('blocked');
    });
});

describe('TabManager missing-cwd recovery', () => {
    const missingCwdError = (sessionPath: string) => Object.assign(new Error('gone'), {
        name: 'MissingSessionCwdError',
        issue: { sessionFile: sessionPath, sessionCwd: '/gone', fallbackCwd: '/work' },
    });

    it('offers Continue / Fork / Cancel and forks into the current folder when chosen', async () => {
        const calls: Array<[string, { cwdOverride?: string } | undefined]> = [];
        const tab = makeTab({
            getCwd: () => '/work',
            getCurrentSessionPath: () => '/work/sessions/forked.jsonl',
            loadSession: vi.fn(async (sessionPath: string, options?: { cwdOverride?: string }) => {
                calls.push([sessionPath, options]);
                if (!options?.cwdOverride) throw missingCwdError(sessionPath);
            }),
            forkCurrent: vi.fn(async () => true),
        });
        const chooseOption = vi.fn(async (_message: string, _options: unknown) => 'fork' as const);
        const adapters = makeAdapters({ ui: { chooseOption: chooseOption as unknown as UIAdapter['chooseOption'] } });
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'loadSession', sessionPath: '/work/sessions/old.jsonl' });

        expect(calls).toEqual([
            ['/work/sessions/old.jsonl', undefined],
            ['/work/sessions/old.jsonl', { cwdOverride: '/work' }],
        ]);
        expect(tab.session.forkCurrent).toHaveBeenCalledTimes(1);
        expect(chooseOption).toHaveBeenCalledTimes(1);
        expect(chooseOption.mock.calls[0][0]).toContain('/gone');
        expect(chooseOption.mock.calls[0][0]).toContain('/work');
        expect(adapters.ui.showMessage).toHaveBeenCalledWith(t('sessions.missingCwd.forked', { cwd: '/work' }));
        expect(adapters.ui.showMessage).not.toHaveBeenCalledWith(t('sessions.loadFailed', { path: '/work/sessions/old.jsonl' }));
    });

    it('continues in the current folder without forking when chosen', async () => {
        const tab = makeTab({
            getCwd: () => '/work',
            loadSession: vi.fn(async (_path: string, options?: { cwdOverride?: string }) => {
                if (!options?.cwdOverride) throw missingCwdError(_path);
            }),
            forkCurrent: vi.fn(async () => true),
        });
        const adapters = makeAdapters({ ui: { chooseOption: vi.fn(async (_message: string, _options: unknown) => 'continue' as const) as unknown as UIAdapter['chooseOption'] } });
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'loadSession', sessionPath: '/work/sessions/old.jsonl' });

        expect(tab.session.loadSession).toHaveBeenCalledTimes(2);
        expect(tab.session.forkCurrent).not.toHaveBeenCalled();
        expect(adapters.ui.showMessage).not.toHaveBeenCalledWith(t('sessions.missingCwd.forked', { cwd: '/work' }));
    });

    it('leaves the tab untouched and says so when the prompt is dismissed', async () => {
        const tab = makeTab({
            getCwd: () => '/work',
            loadSession: vi.fn(async (sessionPath: string) => { throw missingCwdError(sessionPath); }),
            forkCurrent: vi.fn(async () => true),
        });
        const adapters = makeAdapters({ ui: { chooseOption: vi.fn(async (_message: string, _options: unknown) => undefined) as unknown as UIAdapter['chooseOption'] } });
        const manager = new TabManager({ create: vi.fn(async () => tab) }, adapters);
        await manager.initialize();

        await manager.dispatch({ type: 'loadSession', sessionPath: '/work/sessions/old.jsonl' });

        expect(tab.session.loadSession).toHaveBeenCalledTimes(1);
        expect(tab.session.forkCurrent).not.toHaveBeenCalled();
        expect(adapters.ui.showMessage).toHaveBeenCalledWith(t('sessions.missingCwd.cancelled'));
        expect(adapters.ui.showMessage).not.toHaveBeenCalledWith(t('sessions.loadFailed', { path: '/work/sessions/old.jsonl' }));
    });

    it('still surfaces other load failures as before', async () => {
        const tab = makeTab({ loadSession: vi.fn(async () => { throw new Error('boom'); }) });
        const manager = new TabManager({ create: vi.fn(async () => tab) }, makeAdapters());
        await manager.initialize();
        await expect(manager.dispatch({ type: 'loadSession', sessionPath: '/x.jsonl' })).rejects.toThrow('boom');
    });
});
