/** Model picker filter (AC-FN-18): case-insensitive substring match. */
export function matchesModelFilter(name: string | undefined, query: string): boolean {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    if (!name) return false;
    return name.toLowerCase().includes(q);
}

/** Vendor words a model name may be prefixed with. They are dropped only when
 *  the full name does not fit its chip and the remainder still names the model
 *  unambiguously ("Claude Sonnet 4.5" → "Sonnet 4.5"). Family words stay put:
 *  "Gemini 3 Pro" and "DeepSeek V3" would lose their meaning. */
const VENDOR_PREFIXES = new Set(['claude', 'anthropic', 'openai']);

/** Shorter display form of a model name for tight layouts. Idempotent, and a
 *  no-op for anything that is already a single word (ids such as
 *  "claude-sonnet-4-5" are left untouched). */
export function shortenModelName(name: string): string {
    const words = name.trim().split(/\s+/);
    if (words.length < 2) return name;
    if (!VENDOR_PREFIXES.has(words[0].toLowerCase())) return name;
    return words.slice(1).join(' ');
}
