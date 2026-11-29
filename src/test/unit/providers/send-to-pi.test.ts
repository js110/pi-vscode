import { describe, it, expect } from 'vitest';
import { buildSelectionPrompt, buildFilesPrompt, languageIdForPath, isSelectionTooLarge, selectionLineRange, MAX_SELECTION_CHARS, buildTerminalContext, buildScmChangePrompt, buildProblemPrompt, clampContextText, MAX_ADD_CONTEXT_CHARS } from '../../../providers/send-to-pi';

describe('buildSelectionPrompt', () => {
    it('includes path, line range, and a fenced code block', () => {
        const text = buildSelectionPrompt({
            displayPath: 'src/a.ts',
            startLine: 10,
            endLine: 12,
            languageId: 'typescript',
            code: 'const a = 1;\nconst b = 2;\nconst c = 3;',
        });

        expect(text).toContain('src/a.ts');
        expect(text).toContain('10-12');
        expect(text).toContain('```typescript\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```');
    });

    it('uses the single line number for a one-line selection', () => {
        const text = buildSelectionPrompt({
            displayPath: 'src/a.ts',
            startLine: 7,
            endLine: 7,
            languageId: 'python',
            code: 'x = 1',
        });

        expect(text).toContain('7');
        expect(text).not.toContain('7-7');
    });

    it('falls back to a bare fence when the language id is empty', () => {
        const text = buildSelectionPrompt({
            displayPath: 'notes.txt',
            startLine: 1,
            endLine: 2,
            languageId: '',
            code: 'hello\nworld',
        });

        expect(text).toContain('```\nhello\nworld\n```');
    });

    it('does not swallow leading whitespace in the code', () => {
        const text = buildSelectionPrompt({
            displayPath: 'a.py',
            startLine: 3,
            endLine: 4,
            languageId: 'python',
            code: '  if x:\n    pass',
        });

        expect(text).toContain('```python\n  if x:\n    pass\n```');
    });

    it('lengthens the fence when the code contains triple backticks', () => {
        const text = buildSelectionPrompt({
            displayPath: 'README.md',
            startLine: 1,
            endLine: 3,
            languageId: 'markdown',
            code: '```js\nvar x = 1\n```',
        });

        expect(text).toContain('````markdown\n```js\nvar x = 1\n```\n````');
    });
});

describe('selectionLineRange', () => {
    it('converts 0-based editor lines to 1-based display lines', () => {
        expect(selectionLineRange(9, 11, 5)).toEqual({ start: 10, end: 12 });
    });

    it('drops the end line when the selection ends at its column 0', () => {
        expect(selectionLineRange(9, 11, 0)).toEqual({ start: 10, end: 11 });
    });

    it('keeps a single-line selection intact', () => {
        expect(selectionLineRange(6, 6, 4)).toEqual({ start: 7, end: 7 });
    });
});

describe('isSelectionTooLarge', () => {
    it('is false within the cap and true beyond it', () => {
        expect(isSelectionTooLarge('x'.repeat(MAX_SELECTION_CHARS))).toBe(false);
        expect(isSelectionTooLarge('x'.repeat(MAX_SELECTION_CHARS + 1))).toBe(true);
    });
});

describe('buildFilesPrompt', () => {
    it('bundles several files with headers and fenced contents', () => {
        const text = buildFilesPrompt([
            { displayPath: 'src/a.ts', languageId: 'typescript', content: 'const a = 1;' },
            { displayPath: 'src/b.json', languageId: 'json', content: '{"k":1}' },
        ]);
        expect(text).toContain('src/a.ts');
        expect(text).toContain('```typescript\nconst a = 1;\n```');
        expect(text).toContain('src/b.json');
        expect(text).toContain('```json\n{"k":1}\n```');
    });
});

describe('languageIdForPath', () => {
    it('maps common extensions to language ids', () => {
        expect(languageIdForPath('/x/src/a.tsx')).toBe('tsx');
        expect(languageIdForPath('C:\\proj\\main.go')).toBe('go');
        expect(languageIdForPath('notes.md')).toBe('markdown');
    });

    it('returns an empty string for unknown extensions', () => {
        expect(languageIdForPath('file.unknownext')).toBe('');
        expect(languageIdForPath('README')).toBe('');
    });
});

describe('"add to chat" prompt builders', () => {
    it('wraps terminal text and a file diff in fences and clamps very long context', () => {
        const term = buildTerminalContext('Output:', 'line 1\nline 2');
        expect(term).toContain('Output:');
        expect(term).toContain('```\nline 1\nline 2\n```');

        const diff = buildScmChangePrompt([{ displayPath: 'src/a.ts', diff: '@@ -1 +1 @@\n-old\n+new' }]);
        expect(diff).toContain('`src/a.ts`');
        expect(diff).toContain('```diff\n@@ -1 +1 @@\n-old\n+new\n```');

        // Multi-select in the Source Control view: one entry per file.
        const many = buildScmChangePrompt([
            { displayPath: 'src/a.ts', diff: '+a' },
            { displayPath: 'src/b.ts', diff: '+b' },
        ]);
        expect(many).toContain('2 files');
        expect(many).toContain('### src/a.ts\n```diff\n+a\n```');
        expect(many).toContain('### src/b.ts\n```diff\n+b\n```');

        const long = 'x'.repeat(MAX_ADD_CONTEXT_CHARS + 500);
        const clamped = clampContextText(long);
        expect(clamped.length).toBeLessThan(long.length);
        expect(clamped).toContain('500');
        expect(clampContextText('  short \r\n')).toBe('  short');
    });

    it('builds a fix-it prompt with the code excerpt around the problem', () => {
        const prompt = buildProblemPrompt({ displayPath: 'src/a.ts', line: 3, message: 'Cannot find x.', source: 'ts', languageId: 'typescript', excerpt: 'a\nb\nc' });
        expect(prompt).toContain('`src/a.ts`');
        expect(prompt).toContain('line 3');
        expect(prompt).toContain('Cannot find x.');
        expect(prompt).toContain('```typescript\na\nb\nc\n```');
        expect(buildProblemPrompt({ displayPath: 'a.ts', line: 1, message: 'm' })).toContain('the editor');
    });
});
