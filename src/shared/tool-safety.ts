/**
 * Shared tool-safety classification, used by both the extension host
 * (approval memory) and the webview (hiding the "Remember" action) so the
 * dangerous-tool rule cannot drift between the two bundles.
 */

const DANGEROUS_TOOLS = new Set(['bash', 'powershell']);

/** Shell-execution tools must never be auto-approved from memory. */
export function isDangerousTool(toolName: string): boolean {
    const name = String(toolName ?? '').trim().toLowerCase();
    return DANGEROUS_TOOLS.has(name) || name.includes('shell');
}

/** The command string of a shell-like tool call, when it carries one. */
export function shellCommandOf(toolName: string, args: unknown): string | undefined {
    const name = String(toolName ?? '').trim().toLowerCase();
    if (!isDangerousTool(name) && name !== 'exec' && name !== 'terminal') return undefined;
    const command = (args as { command?: unknown } | null | undefined)?.command;
    return typeof command === 'string' && command.trim() !== '' ? command : undefined;
}

/** Destructive or privilege-escalating fragments that deserve a second look
 *  before a shell command is approved. Deliberately conservative: a false
 *  highlight only makes the user look twice. */
const DANGER_PATTERNS: RegExp[] = [
    /\brm\s+-[a-zA-Z]*[rf]/i,
    /\b(?:sudo|doas)\b/,
    /\bsu\s+-?\w*\s/,
    /\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba|z|da|k)?sh\b/,
    /\bmkfs(?:\.\w+)?\b/,
    /\bdd\s+if=/,
    />\s*\/dev\/(?:sd|nvme|disk|hd)/,
    /\bchmod\s+(?:-R\s+)?[0-7]*777\b/,
    /\bchown\s+-R\b/,
    /\b(?:shutdown|reboot|poweroff|halt)\b/,
    /\bgit\s+push\b[^\n|;&]*(?:--force(?:-with-lease)?\b|\s-f\b)/,
    /\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f|checkout\s+--\s+\.|restore\s+\.)/,
    /\bdrop\s+(?:table|database|schema)\b/i,
    /\btruncate\s+table\b/i,
    /\bgit\s+push\b[^\n|;&]*--no-verify/,
    /\bnpm\s+publish\b/,
    /\bcrontab\s+-r\b/,
    /:\(\)\s*\{[^}]*\};\s*:\(\)/,
];

/** Non-overlapping spans of `command` that match a danger pattern. */
export function findDangerousFragments(command: string): Array<{ start: number; end: number }> {
    const spans: Array<{ start: number; end: number }> = [];
    for (const literal of DANGER_PATTERNS) {
        // matchAll requires the global flag; the literals stay shareable.
        const pattern = literal.global ? literal : new RegExp(literal.source, literal.flags + 'g');
        for (const m of command.matchAll(pattern)) {
            const start = m.index ?? 0;
            spans.push({ start, end: start + m[0].length });
        }
    }
    spans.sort((a, b) => a.start - b.start);
    const merged: Array<{ start: number; end: number }> = [];
    for (const span of spans) {
        const last = merged[merged.length - 1];
        if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
        else merged.push({ ...span });
    }
    return merged;
}

function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

/** HTML for a shell command in an approval card: the command escaped, with
 *  each danger fragment wrapped in `<mark class="cmd-danger">`. The caller
 *  inserts it as innerHTML; everything outside the marks is escaped text. */
export function renderCommandWithDanger(command: string): string {
    const spans = findDangerousFragments(command);
    if (spans.length === 0) return escapeHtml(command);
    let html = '';
    let cursor = 0;
    for (const span of spans) {
        html += escapeHtml(command.slice(cursor, span.start));
        html += `<mark class="cmd-danger">${escapeHtml(command.slice(span.start, span.end))}</mark>`;
        cursor = span.end;
    }
    return html + escapeHtml(command.slice(cursor));
}
