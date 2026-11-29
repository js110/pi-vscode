import * as assert from 'assert';
import * as vscode from 'vscode';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(pred: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (await pred()) return;
        await sleep(150);
    }
    assert.fail('condition not met in time');
}

/** Both contributed views own a generated `.focus` command whether or not
 *  their `when` clause is satisfied, so the probe is behavior: Focus Chat must
 *  resolve for either value of `pi-agent.panelLocation`. */
suite('Entry points', () => {
    suiteSetup(async () => {
        const ext = vscode.extensions.getExtension('jiangsheng666.piByue');
        await ext?.activate();
    });

    test('view/title actions and the editor-title entry command are registered', async () => {
        const commands = await vscode.commands.getCommands(true);
        for (const id of ['pi-agent.openSessions', 'pi-agent.toggleFocusView', 'pi-agent.openSettings', 'pi-agent.newChat', 'pi-agent.blurChat', 'pi-agent.switchTab', 'pi-agent.cycleThinking', 'pi-agent.openCommandMenu', 'pi-agent.openInTab', 'pi-agent.addCurrentFile', 'pi-agent.addScmChange', 'pi-agent.fixProblem', 'pi-agent.chat.focus', 'pi-agent.chatPrimary.focus']) {
            assert.ok(commands.includes(id), `${id} should exist`);
        }
    });

    test('Focus Chat resolves from both panel locations', async () => {
        const cfg = vscode.workspace.getConfiguration('pi-agent');
        const original = cfg.get<string>('panelLocation');
        try {
            for (const location of ['primary', 'secondary']) {
                await cfg.update('panelLocation', location, vscode.ConfigurationTarget.Global);
                await sleep(400);
                await vscode.commands.executeCommand('pi-agent.focusChat');
            }
        } finally {
            await cfg.update('panelLocation', original, vscode.ConfigurationTarget.Global);
        }
    });
});
