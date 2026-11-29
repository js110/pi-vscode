/**
 * Recovery for resuming a session whose stored working directory no longer
 * exists (Pi 1.5.2+).
 *
 * `AgentSessionRuntime.switchSession()` opens the session manager and then
 * calls `assertSessionCwdExists(sessionManager, cwd)`, which throws a
 * `MissingSessionCwdError` carrying a `SessionCwdIssue`. The CLI answers with
 * a three-way prompt: Continue (open in the current cwd once — the stored cwd
 * is not rewritten, so it asks again next time), Fork (a new session ID in the
 * current cwd; the original is kept), or Cancel.
 *
 * The error class is not exported from the SDK index, so it is recognised
 * structurally; `switchSession(path, { cwdOverride })` and `fork()` are the
 * runtime calls that implement the two recovery choices.
 */
import { t } from '../shared/i18n';

export interface SessionCwdIssue {
    sessionFile?: string;
    sessionCwd: string;
    fallbackCwd: string;
}

export type MissingSessionCwdChoice = 'continue' | 'fork';

export interface ChoiceOption<T> {
    label: string;
    /** `undefined` is the cancel entry (mirrors pi's own option list). */
    value: T | undefined;
}

export interface MissingSessionCwdErrorShape {
    name: 'MissingSessionCwdError';
    message: string;
    issue: SessionCwdIssue;
}

/** Structural check for Pi's `MissingSessionCwdError` (not exported publicly). */
export function isMissingSessionCwdError(error: unknown): error is MissingSessionCwdErrorShape {
    if (typeof error !== 'object' || error === null) return false;
    const candidate = error as { name?: unknown; issue?: { sessionCwd?: unknown } };
    return candidate.name === 'MissingSessionCwdError'
        && typeof candidate.issue?.sessionCwd === 'string'
        && candidate.issue.sessionCwd.length > 0;
}

/** Headline shown before the choice; names both folders like the CLI prompt. */
export function formatMissingSessionCwdMessage(issue: SessionCwdIssue): string {
    return t('sessions.missingCwd.prompt', {
        sessionCwd: issue.sessionCwd,
        cwd: issue.fallbackCwd,
    });
}

/** Continue / Fork / Cancel, in that order. Labels stay button-sized: the
 *  folders are already named by `formatMissingSessionCwdMessage`. */
export function missingSessionCwdOptions(): Array<ChoiceOption<MissingSessionCwdChoice>> {
    return [
        { label: t('sessions.missingCwd.continue'), value: 'continue' },
        { label: t('sessions.missingCwd.fork'), value: 'fork' },
        { label: t('sessions.missingCwd.cancel'), value: undefined },
    ];
}
