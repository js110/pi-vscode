import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

/**
 * Diagnostic probe, not a regression test: opt in with PI_FOCUS_PROBE=<dir>.
 * It opens the Pi panel exactly the way `Pi: Focus Chat` does and then keeps the
 * host alive so an external CDP client can inspect where the workbench put the
 * view and the keyboard focus (see .cache/ui-audit/e2e-cdp.cjs).
 */
if (process.env.PI_FOCUS_PROBE) {
    const dir = process.env.PI_FOCUS_PROBE;
    suite('Focus probe', () => {
        test('focus chat, then wait for the inspector', async () => {
            const ext = vscode.extensions.getExtension('jiangsheng666.piByue');
            await ext?.activate();
            await new Promise((resolve) => setTimeout(resolve, 1500));
            // An open editor: the editor-title π entry only renders next to a real editor.
            const doc = await vscode.workspace.openTextDocument({ language: 'plaintext', content: 'probe' });
            await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false });
            await new Promise((resolve) => setTimeout(resolve, 800));
            await vscode.commands.executeCommand('pi-agent.focusChat');
            fs.writeFileSync(path.join(dir, 'probe-focused'), String(Date.now()));
            await new Promise((resolve) => setTimeout(resolve, 12000));
            assert.ok(true);
        });
    });
}
