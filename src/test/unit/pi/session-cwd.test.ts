import { describe, it, expect } from 'vitest';
import {
    isMissingSessionCwdError,
    formatMissingSessionCwdMessage,
    missingSessionCwdOptions,
} from '../../../pi/session-cwd';
import { setLang } from '../../../shared/i18n';

/** Built the way Pi's dist/core/session-cwd.js builds it (class not exported). */
function piError(issue: { sessionFile?: string; sessionCwd: string; fallbackCwd: string }): Error {
    const error = new Error(`Stored session working directory does not exist: ${issue.sessionCwd}`);
    error.name = 'MissingSessionCwdError';
    return Object.assign(error, { issue });
}

describe('session-cwd recovery (Pi 1.5.2 missing-cwd)', () => {
    it('recognises the SDK error structurally, since the class is not exported', () => {
        expect(isMissingSessionCwdError(piError({ sessionCwd: '/gone', fallbackCwd: '/here' }))).toBe(true);
        const withFile = piError({ sessionFile: '/s/x.jsonl', sessionCwd: '/gone', fallbackCwd: '/here' });
        expect(isMissingSessionCwdError(withFile) && withFile.issue.sessionFile).toBe('/s/x.jsonl');

        // Look-alikes must not be mistaken for it.
        expect(isMissingSessionCwdError(new Error('MissingSessionCwdError'))).toBe(false);
        expect(isMissingSessionCwdError({ name: 'MissingSessionCwdError' })).toBe(false);
        expect(isMissingSessionCwdError({ name: 'MissingSessionCwdError', issue: { sessionCwd: '' } })).toBe(false);
        expect(isMissingSessionCwdError(null)).toBe(false);
        expect(isMissingSessionCwdError('MissingSessionCwdError')).toBe(false);
    });

    it('names both folders and offers Continue / Fork / Cancel in Pi order', () => {
        setLang('en');
        const message = formatMissingSessionCwdMessage({ sessionCwd: '/gone', fallbackCwd: '/here' });
        expect(message).toContain('/gone');
        expect(message).toContain('/here');

        const options = missingSessionCwdOptions();
        expect(options.map((o) => o.value)).toEqual(['continue', 'fork', undefined]);
        expect(options[0].label).toBe('Continue Here');
        expect(options[1].label).toBe('Fork Into This Folder');
        expect(options[2].label).toBe('Cancel');

        setLang('zh');
        expect(missingSessionCwdOptions().map((o) => o.label)).toEqual(['在此继续', '分叉到此文件夹', '取消']);
    });
});
