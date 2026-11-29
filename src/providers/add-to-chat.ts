/**
 * Host-side helpers for the "Add to chat" entry points (terminal, Source
 * Control, Problems), kept free of module-level `vscode` state so each rule is
 * unit-testable with fakes: which clipboard content is really new, which Uri a
 * context menu passed, which problem the user meant.
 */

/** Clipboard + command surface the helpers need (the extension passes VS Code's). */
export interface CopyBridge {
    read(): Promise<string>;
    write(text: string): Promise<void>;
    run(command: string): Promise<unknown>;
}

/**
 * Text a VS Code "copy …" command put on the clipboard, or undefined when it
 * copied nothing.
 *
 * The copy commands return normally even when there was nothing to copy (no
 * selection, no finished command) and then the clipboard still holds whatever
 * the user had there. That stale content must never be mistaken for terminal
 * output, so the clipboard is marked first: after the command, the marker means
 * "nothing copied". The user's clipboard is always restored.
 */
export async function copyCommandText(bridge: CopyBridge, copyCommand: string): Promise<string | undefined> {
    const before = await bridge.read().catch(() => undefined);
    const marker = `pi-agent:clipboard-probe:${Date.now()}:${Math.random()}`;
    const marked = await bridge.write(marker).then(() => true, () => false);
    await bridge.run(copyCommand);
    const text = await bridge.read().catch(() => '');
    if (before !== undefined && text !== before) {
        await bridge.write(before).catch(() => undefined);
    }
    if (marked) return text === marker ? undefined : text;
    // Could not mark the clipboard: only trust a verifiable change.
    return before === undefined || text === before ? undefined : text;
}

/** Anything a context menu may hand a command that names a file: a Uri-like
 *  (`fsPath`), or an object carrying one (`resourceUri` is what the Source
 *  Control view passes; Explorer passes Uris; some menus pass arrays). */
export function uriCandidates(arg: unknown): unknown[] {
    const out: unknown[] = [];
    const visit = (value: unknown, depth: number): void => {
        if (value === null || value === undefined || depth > 2) return;
        if (Array.isArray(value)) {
            for (const item of value) visit(item, depth + 1);
            return;
        }
        if (typeof value === 'object') {
            if (typeof (value as { fsPath?: unknown }).fsPath === 'string') {
                out.push(value);
                return;
            }
            const holder = value as { resourceUri?: unknown; resource?: unknown; uri?: unknown };
            for (const key of ['resourceUri', 'resource', 'uri'] as const) {
                if (holder[key] !== undefined) visit(holder[key], depth + 1);
            }
        }
    };
    visit(arg, 0);
    return out;
}

/** Repository-relative posix path of `uriFsPath` inside `rootFsPath`, or
 *  undefined when the file is outside the repository. The git extension's API
 *  takes exactly this kind of path (`git diff -- <path>`), not a Uri. */
export function relativePathInRepo(rootFsPath: string, uriFsPath: string, pathModule: { relative: (from: string, to: string) => string; isAbsolute: (p: string) => boolean; sep: string }): string | undefined {
    const rel = pathModule.relative(rootFsPath, uriFsPath);
    if (!rel || rel.startsWith('..') || pathModule.isAbsolute(rel)) return undefined;
    return rel.split(pathModule.sep).join('/');
}

/** One problem to fix: the diagnostic and the document it belongs to. */
export interface ProblemTarget {
    /** `source` is a name or a collection depending on the API version; the caller renders it. */
    diag: { range: { start: { line: number }; end: { line: number } }; message: string; source?: unknown };
    uri: unknown;
}

/** Where a command without explicit arguments looks for the problem: the
 *  active document and the diagnostics VS Code reports for it. */
export interface ProblemSource {
    active?: { uri: unknown; caretLine: number };
    diagnostics(uri: unknown): ProblemTarget['diag'][];
    /** Lets the user choose when the caret line carries several problems. */
    pick?(items: Array<{ label: string; description?: string; index: number }>): Promise<{ index: number } | undefined>;
}

export const firstLine = (text: string): string => (text.split('\n')[0] ?? '').trim();

/**
 * The problems a `Fix with Pi` invocation means.
 *
 * - The editor lightbulb passes `{ marker: Diagnostic, resource: Uri }`
 *   objects: use them as they are.
 * - The editor context menu and the Command Palette pass nothing: use the
 *   problems on the caret line of the active document; with several, ask.
 *
 * Returns undefined when there is nothing to fix (or the user cancelled).
 */
export async function resolveProblems(args: unknown[], source: ProblemSource): Promise<ProblemTarget[] | undefined> {
    const explicit: ProblemTarget[] = [];
    for (const arg of args.flatMap((a) => (Array.isArray(a) ? a : [a]))) {
        if (!arg || typeof arg !== 'object') continue;
        const holder = arg as { marker?: unknown; resource?: unknown; uri?: unknown; range?: unknown; message?: unknown };
        const diag = (holder.marker ?? holder) as ProblemTarget['diag'];
        if (!diag || typeof diag !== 'object' || !diag.range || typeof diag.message !== 'string') continue;
        const uri = uriCandidates(holder.resource ?? holder.uri)[0];
        const document = uri ?? source.active?.uri;
        if (document !== undefined) explicit.push({ diag, uri: document });
    }
    if (explicit.length > 0) return explicit;

    const active = source.active;
    if (!active) return undefined;
    const line = active.caretLine;
    const onLine = source.diagnostics(active.uri).filter((d) => d.range.start.line <= line && d.range.end.line >= line);
    if (onLine.length === 0) return undefined;
    if (onLine.length === 1) return [{ diag: onLine[0], uri: active.uri }];
    if (!source.pick) return onLine.map((diag) => ({ diag, uri: active.uri }));
    const chosen = await source.pick(onLine.map((diag, index) => ({
        label: firstLine(diag.message).slice(0, 100),
        description: `Ln ${diag.range.start.line + 1}`,
        index,
    })));
    return chosen === undefined ? undefined : [{ diag: onLine[chosen.index], uri: active.uri }];
}
