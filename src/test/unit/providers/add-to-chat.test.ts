import { describe, it, expect } from 'vitest';
import * as nodePath from 'path';
import { copyCommandText, uriCandidates, relativePathInRepo, resolveProblems, type CopyBridge } from '../../../providers/add-to-chat';

/** A clipboard double: `copied` is what the VS Code copy command would put there (undefined = nothing). */
function clipboard(initial: string, copied: string | undefined, opts: { canMark?: boolean } = {}) {
    let current = initial;
    const writes: string[] = [];
    const bridge: CopyBridge = {
        read: async () => current,
        write: async (text) => {
            if (opts.canMark === false) throw new Error('denied');
            current = text;
            writes.push(text);
        },
        run: async () => {
            if (copied !== undefined) current = copied;
        },
    };
    return { bridge, writes, value: () => current };
}

describe('copyCommandText (terminal selection / output)', () => {
    it('returns the copied text and puts the user\'s clipboard back', async () => {
        const c = clipboard('my old note', 'npm test output');
        await expect(copyCommandText(c.bridge, 'workbench.action.terminal.copySelection')).resolves.toBe('npm test output');
        expect(c.value()).toBe('my old note');
    });

    it('never mistakes a stale clipboard for terminal output', async () => {
        // The copy command returns normally and copies nothing (no selection, no finished command).
        const c = clipboard('a password the user copied earlier', undefined);
        await expect(copyCommandText(c.bridge, 'workbench.action.terminal.copyLastCommandOutput')).resolves.toBeUndefined();
        expect(c.value()).toBe('a password the user copied earlier');
    });

    it('only trusts a verifiable change when the clipboard could not be marked', async () => {
        const stale = clipboard('old', undefined, { canMark: false });
        await expect(copyCommandText(stale.bridge, 'copy')).resolves.toBeUndefined();
        const fresh = clipboard('old', 'new', { canMark: false });
        await expect(copyCommandText(fresh.bridge, 'copy')).resolves.toBe('new');
    });
});

describe('uriCandidates (context-menu arguments)', () => {
    it('finds the Uri behind each shape the menus pass', () => {
        const a = { fsPath: '/r/a.ts' };
        const b = { fsPath: '/r/b.ts' };
        expect(uriCandidates(a)).toEqual([a]);
        expect(uriCandidates({ resourceUri: a })).toEqual([a]); // Source Control view
        expect(uriCandidates({ resource: a, marker: { message: 'x' } })).toEqual([a]);
        expect(uriCandidates([a, { resourceUri: b }])).toEqual([a, b]);
        expect(uriCandidates('nonsense')).toEqual([]);
        expect(uriCandidates(undefined)).toEqual([]);
    });
});

describe('relativePathInRepo', () => {
    it('yields the repository-relative posix path the git API expects', () => {
        expect(relativePathInRepo('/r', '/r/src/a.ts', nodePath.win32)).toBe('src/a.ts');
        expect(relativePathInRepo('C:\\r', 'C:\\r\\src\\a.ts', nodePath.win32)).toBe('src/a.ts');
        expect(relativePathInRepo('/r', '/other/a.ts', nodePath.posix)).toBeUndefined();
        expect(relativePathInRepo('/r', '/r', nodePath.posix)).toBeUndefined();
    });
});

describe('resolveProblems', () => {
    const d = (line: number, message: string) => ({ range: { start: { line }, end: { line } }, message });

    it('uses the diagnostics the lightbulb passed', async () => {
        const doc = { fsPath: '/r/a.ts' };
        const out = await resolveProblems([{ marker: d(3, 'boom'), resource: doc }, { marker: d(9, 'bang'), resource: doc }], { diagnostics: () => [] });
        expect(out).toHaveLength(2);
        expect(out![0].diag.message).toBe('boom');
        expect(out![1].uri).toBe(doc);
    });

    it('falls back to the caret line, asking when several problems share it', async () => {
        const doc = { fsPath: '/r/a.ts' };
        const source = { active: { uri: doc, caretLine: 4 }, diagnostics: () => [d(4, 'first'), d(4, 'second'), d(10, 'elsewhere')] };
        expect((await resolveProblems([], { ...source, pick: async () => ({ index: 1 }) }))![0].diag.message).toBe('second');
        expect(await resolveProblems([], { ...source, pick: async () => undefined })).toBeUndefined();
        expect(await resolveProblems([], { ...source, diagnostics: () => [d(10, 'elsewhere')] })).toBeUndefined();
        expect(await resolveProblems([], { diagnostics: () => [d(4, 'x')] })).toBeUndefined();
    });
});
