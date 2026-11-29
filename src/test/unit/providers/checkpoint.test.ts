import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CheckpointManager, splitSuspendedByTurn } from '../../../providers/checkpoint';
import { DiffManager } from '../../../providers/diff';
import { EventRouter } from '../../../pi/events';
import type { FileChangeInfo } from '../../../shared/protocol';

let dir: string;
const file = (name: string) => path.join(dir, name);
const write = (p: string, content: string) => fs.promises.writeFile(p, content, 'utf8');
const read = (p: string) => fs.promises.readFile(p, 'utf8');

beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pi-checkpoint-'));
});
afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
});

describe('CheckpointManager', () => {
    it('redoCheckpoint(target) re-applies only turns up to the target and keeps the rest suspended', async () => {
        const a = file('a.txt');
        const b = file('b.txt');
        await write(a, 'a0');
        await write(b, 'b0');

        const manager = new CheckpointManager();
        manager.startTurn(1);
        manager.recordFileState(a, 'a0');
        await write(a, 'a1');
        manager.startTurn(2);
        manager.recordFileState(b, 'b0');
        await write(b, 'b1');

        // Undo everything: both turns are suspended, files are back to before.
        await manager.restoreCheckpoint(0);
        expect(manager.rollbackPoint).toBe(0);
        expect(manager.getCheckpointTurns()).toEqual([]);
        expect(manager.getSuspendedTurns()).toEqual([1, 2]);
        expect(await read(a)).toBe('a0');
        expect(await read(b)).toBe('b0');

        // Step forward to turn 1 only.
        expect(await manager.redoCheckpoint(1)).toEqual([a]);
        expect(await read(a)).toBe('a1');
        expect(await read(b)).toBe('b0');
        expect(manager.rollbackPoint).toBe(1);
        expect(manager.getCheckpointTurns()).toEqual([1]);
        expect(manager.getSuspendedTurns()).toEqual([2]);

        // A target beyond every suspended turn is the head again.
        expect(await manager.redoCheckpoint(2)).toEqual([b]);
        expect(await read(b)).toBe('b1');
        expect(manager.rollbackPoint).toBeNull();
        expect(manager.getCheckpointTurns()).toEqual([1, 2]);
        expect(manager.getSuspendedTurns()).toEqual([]);
    });

    it('moves the rollback point with a target that has no suspended file state', async () => {
        const manager = new CheckpointManager();
        manager.startTurn(1); // edited no file
        manager.startTurn(2);

        expect(await manager.restoreCheckpoint(0)).toEqual([]);
        expect(manager.getSuspendedTurns()).toEqual([1, 2]);

        // Turn 1 has nothing to write back, but the conversation advances to it.
        expect(await manager.redoCheckpoint(1)).toEqual([]);
        expect(manager.rollbackPoint).toBe(1);
        expect(manager.getCheckpointTurns()).toEqual([1]);
        expect(manager.getSuspendedTurns()).toEqual([2]);

        // A target below every suspended turn changes nothing but the point.
        const manager2 = new CheckpointManager();
        manager2.startTurn(3);
        await manager2.restoreCheckpoint(0);
        expect(await manager2.redoCheckpoint(1)).toEqual([]);
        expect(manager2.rollbackPoint).toBe(1);
        expect(manager2.getSuspendedTurns()).toEqual([3]);
    });

    it('still redoes everything when no target is given (the Redo button)', async () => {
        const a = file('a.txt');
        await write(a, 'a0');
        const manager = new CheckpointManager();
        manager.startTurn(1);
        manager.recordFileState(a, 'a0');
        await write(a, 'a1');
        await manager.restoreCheckpoint(0);
        expect(await manager.redoCheckpoint()).toEqual([a]);
        expect(manager.rollbackPoint).toBeNull();
        expect(await read(a)).toBe('a1');
    });
});

describe('splitSuspendedByTurn', () => {
    it('cuts one chunk per user message, keeping the turn in front of it', () => {
        const u1 = { role: 'user' };
        const a1 = { role: 'assistant' };
        const u2 = { role: 'user' };
        const t1 = { role: 'toolResult', toolCallId: 'x' };
        const a2 = { role: 'assistant' };
        expect(splitSuspendedByTurn([u1, a1, u2, t1, a2])).toEqual([[u1, a1], [u2, t1, a2]]);
    });

    it('attaches leading non-user messages to the first turn and handles an empty tail', () => {
        const lead = { role: 'custom' };
        const u1 = { role: 'user' };
        expect(splitSuspendedByTurn([lead, u1])).toEqual([[lead, u1]]);
        expect(splitSuspendedByTurn([])).toEqual([]);
    });
});

describe('DiffManager suspend/redo', () => {
    function change(name: string, turnIndex: number): FileChangeInfo {
        return { filePath: file(name), toolCallId: `c${turnIndex}`, toolName: 'edit', isNew: true, addedLines: 1, removedLines: 0, turnIndex };
    }

    it('keeps the already suspended tail when stepping further back, and redo(target) restores only that part', () => {
        const session = { events: new EventRouter() } as any;
        const diff = new DiffManager(session, new CheckpointManager()) as any;
        diff._fileChanges = [change('a', 1), change('b', 2), change('c', 3)];
        diff._originalContents = new Map([[file('a'), 'a0'], [file('b'), null], [file('c'), null]]);

        diff.suspendChangesAfter(2); // turn 3 leaves
        diff.suspendChangesAfter(1); // turn 2 leaves; turn 3 must stay behind it
        expect(diff._fileChanges.map((c: FileChangeInfo) => c.turnIndex)).toEqual([1]);
        expect(diff._suspendedChanges.map((c: FileChangeInfo) => c.turnIndex)).toEqual([2, 3]);
        expect([...diff._suspendedOriginals.keys()].sort()).toEqual([file('b'), file('c')].sort());
        expect(diff._originalContents.has(file('a'))).toBe(true);

        diff.redoChanges(2);
        expect(diff._fileChanges.map((c: FileChangeInfo) => c.turnIndex)).toEqual([1, 2]);
        expect(diff._suspendedChanges.map((c: FileChangeInfo) => c.turnIndex)).toEqual([3]);
        expect(diff._originalContents.get(file('b'))).toBeNull();
        expect(diff._originalContents.has(file('c'))).toBe(false);

        diff.redoChanges();
        expect(diff._fileChanges.map((c: FileChangeInfo) => c.turnIndex)).toEqual([1, 2, 3]);
        expect(diff._suspendedChanges).toEqual([]);
        expect(diff._suspendedOriginals.size).toBe(0);
        expect(diff._originalContents.has(file('c'))).toBe(true);
    });

    it('a partial redo of a file touched on both sides of the point keeps one original', () => {
        const session = { events: new EventRouter() } as any;
        const diff = new DiffManager(session, new CheckpointManager()) as any;
        // a.ts edited in turn 1 and again in turn 3; b.ts only in turn 3.
        diff._fileChanges = [change('a', 1), change('a', 3), change('b', 3)];
        diff._originalContents = new Map([[file('a'), 'a0'], [file('b'), null]]);

        diff.suspendChangesAfter(2);
        expect(diff._suspendedChanges.map((c: FileChangeInfo) => c.turnIndex)).toEqual([3, 3]);
        expect(diff._originalContents.get(file('a'))).toBe('a0');
        expect(diff._suspendedOriginals.has(file('b'))).toBe(true);

        diff.redoChanges(3);
        expect(diff._fileChanges.map((c: FileChangeInfo) => c.turnIndex)).toEqual([1, 3, 3]);
        expect(diff._originalContents.get(file('a'))).toBe('a0');
        expect(diff._originalContents.has(file('b'))).toBe(true);
        expect(diff._suspendedOriginals.size).toBe(0);
    });
});
