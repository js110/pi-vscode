import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { resolveWorkspacePath } from '../utils/paths';

interface CheckpointEntry {
    filesBefore: Map<string, string | null>;
}

interface SuspendedEntry {
    filesBefore: Map<string, string | null>;
    filesAfter: Map<string, string | null>;
}

/** Turns kept for rollback. Each entry holds the pre-edit content of every
 *  file the turn touched, so an unbounded map grows with the whole session
 *  history. 200 turns is far beyond any realistic undo walk. */
const MAX_RETAINED_TURNS = 200;

export class CheckpointManager implements vscode.Disposable {
    private _checkpoints = new Map<number, CheckpointEntry>();
    private _suspended = new Map<number, SuspendedEntry>();
    private _currentTurn = -1;
    private _rollbackPoint: number | null = null;

    get rollbackPoint(): number | null {
        return this._rollbackPoint;
    }

    startTurn(messageIndex: number): void {
        if (this._rollbackPoint !== null) {
            this.discardSuspended();
        }
        this._currentTurn = messageIndex;
        if (!this._checkpoints.has(messageIndex)) {
            this._checkpoints.set(messageIndex, { filesBefore: new Map() });
            this._trimOldest();
        }
    }

    /** Drop the oldest turns once retention is exceeded. Keyed by turn index,
     *  not insertion order: redoCheckpoint re-inserts older turns, so the
     *  smallest index is the one to forget. */
    private _trimOldest(): void {
        while (this._checkpoints.size > MAX_RETAINED_TURNS) {
            let oldest = Infinity;
            for (const idx of this._checkpoints.keys()) {
                if (idx < oldest) oldest = idx;
            }
            if (!Number.isFinite(oldest)) return;
            this._checkpoints.delete(oldest);
        }
    }

    recordFileState(filePath: string, content: string | null): void {
        if (this._currentTurn < 0) return;
        const entry = this._checkpoints.get(this._currentTurn);
        if (!entry) return;
        const absPath = this._resolveAbsolute(filePath);
        if (!entry.filesBefore.has(absPath)) {
            entry.filesBefore.set(absPath, content);
        }
    }

    async restoreCheckpoint(messageIndex: number): Promise<string[]> {
        const restoredFiles: string[] = [];
        const turnsToUndo = [...this._checkpoints.keys()]
            .filter(idx => idx > messageIndex)
            .sort((a, b) => a - b);

        const filesToRestore = new Map<string, string | null>();

        for (const turnIdx of turnsToUndo) {
            const entry = this._checkpoints.get(turnIdx);
            if (!entry) continue;
            for (const [filePath, content] of entry.filesBefore) {
                if (!filesToRestore.has(filePath)) {
                    filesToRestore.set(filePath, content);
                }
            }
        }

        // Capture current on-disk state before restoring, so we can redo later
        for (const turnIdx of turnsToUndo) {
            const entry = this._checkpoints.get(turnIdx);
            if (!entry) continue;

            const filesAfter = new Map<string, string | null>();
            for (const [filePath] of entry.filesBefore) {
                filesAfter.set(filePath, await readFileOrNull(filePath));
            }

            this._suspended.set(turnIdx, {
                filesBefore: entry.filesBefore,
                filesAfter,
            });
            this._checkpoints.delete(turnIdx);
        }

        // Restore files to their pre-edit state
        for (const [filePath, content] of filesToRestore) {
            try {
                if (content === null) {
                    if (await exists(filePath)) {
                        await fs.promises.unlink(filePath);
                        restoredFiles.push(filePath);
                    }
                } else {
                    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
                    await fs.promises.writeFile(filePath, content, 'utf-8');
                    restoredFiles.push(filePath);
                }
            } catch {
                // best-effort
            }
        }

        this._rollbackPoint = messageIndex;
        return restoredFiles;
    }

    /** Re-apply suspended turns. Without `target` every suspended turn returns
     *  (the Redo button); with it only turns ≤ `target`, so the step controls
     *  can walk forward one checkpoint at a time while the rest stays suspended. */
    async redoCheckpoint(target?: number): Promise<string[]> {
        if (this._rollbackPoint === null) return [];

        const redoneFiles: string[] = [];
        const turnsToRedo = [...this._suspended.keys()]
            .filter(idx => target === undefined || idx <= target)
            .sort((a, b) => a - b);
        if (turnsToRedo.length === 0 && target !== undefined) {
            // No file state to bring back for these turns; the conversation still
            // moves forward, so the rollback point follows the target.
            this._rollbackPoint = target;
            return redoneFiles;
        }

        for (const turnIdx of turnsToRedo) {
            const entry = this._suspended.get(turnIdx)!;

            // Write back the "after" state
            for (const [filePath, content] of entry.filesAfter) {
                try {
                    if (content === null) {
                        if (await exists(filePath)) {
                            await fs.promises.unlink(filePath);
                            redoneFiles.push(filePath);
                        }
                    } else {
                        await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
                        await fs.promises.writeFile(filePath, content, 'utf-8');
                        redoneFiles.push(filePath);
                    }
                } catch {
                    // best-effort
                }
            }

            // Move back to active checkpoints
            this._checkpoints.set(turnIdx, { filesBefore: entry.filesBefore });
            this._suspended.delete(turnIdx);
        }

        if (this._suspended.size === 0) {
            this._rollbackPoint = null;
        } else if (target !== undefined) {
            this._rollbackPoint = target;
        }
        return redoneFiles;
    }

    discardSuspended(): void {
        this._suspended.clear();
        this._rollbackPoint = null;
    }

    getCheckpointTurns(): number[] {
        return [...this._checkpoints.keys()].sort((a, b) => a - b);
    }

    /** Turns currently undone (available to Redo), ascending. */
    getSuspendedTurns(): number[] {
        return [...this._suspended.keys()].sort((a, b) => a - b);
    }

    clearAll(): void {
        this._checkpoints.clear();
        this._suspended.clear();
        this._currentTurn = -1;
        this._rollbackPoint = null;
    }

    dispose(): void {
        this.clearAll();
    }

    private _resolveAbsolute(filePath: string): string {
        return resolveWorkspacePath(filePath);
    }
}

/** Split a suspended message tail (what `rollbackTo` cut: it starts at the
 *  first user message after the rollback point) into one chunk per user turn;
 *  a turn's assistant and tool messages stay with the user message that began
 *  it, so step-forward can re-attach whole turns. */
export function splitSuspendedByTurn(messages: any[]): any[][] {
    const chunks: any[][] = [];
    let lead: any[] = [];
    for (const message of messages) {
        if (message?.role === 'user') {
            chunks.push([...lead, message]);
            lead = [];
        } else if (chunks.length === 0) {
            lead.push(message);
        } else {
            chunks[chunks.length - 1].push(message);
        }
    }
    if (lead.length > 0) chunks.push(lead);
    return chunks;
}

async function exists(filePath: string): Promise<boolean> {
    try {
        await fs.promises.access(filePath);
        return true;
    } catch {
        return false;
    }
}

async function readFileOrNull(filePath: string): Promise<string | null> {
    try {
        return await fs.promises.readFile(filePath, 'utf-8');
    } catch {
        return null;
    }
}
