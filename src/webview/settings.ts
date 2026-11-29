import type { ApprovalRuleInfo, SettingsClientMessage, SettingsServerMessage, SettingsData, SkillInfo } from '../shared/protocol';
import { t, setLang } from '../shared/i18n';
import { el, escHtml } from './dom';
import { escAttr } from '../shared/webview-text';
import { showToast as presentToast } from './toast';

declare function acquireVsCodeApi(): {
    postMessage(message: SettingsClientMessage): void;
    getState(): any;
    setState(state: any): void;
};

const vscode = acquireVsCodeApi();

let currentSettings: SettingsData | null = null;
let loadedSkills: SkillInfo[] = [];
let approvalRules: ApprovalRuleInfo[] = [];

window.addEventListener('message', (event) => {
    const msg = event.data as SettingsServerMessage;
    switch (msg.type) {
        case 'settings':
            currentSettings = msg.data;
            render(msg.data);
            break;
        case 'settingChanged':
            if (currentSettings) {
                (currentSettings as any)[msg.key] = msg.value;
                render(currentSettings);
            }
            break;
        case 'skills':
            loadedSkills = msg.skills;
            renderSkillsSection();
            break;
        case 'approvalRules':
            approvalRules = msg.rules;
            renderApprovalSection();
            break;
        case 'langChanged':
            setLang(msg.lang);
            if (currentSettings) render(currentSettings);
            renderApprovalSection();
            break;
        case 'error':
            showToast(msg.message, 'error');
            break;
    }
});

/**
 * The field the user is mid-edit in, captured before a render wipes the DOM.
 * Config changes arrive asynchronously (the host re-sends the whole snapshot
 * on onDidChangeConfiguration), so a debounced keystroke or slider drag would
 * otherwise be silently discarded and the caret lost. Only the focused field
 * is preserved: untouched fields always take the fresh snapshot.
 */
function captureFocusedField(): { key: string; value: string } | null {
    const active = document.activeElement as HTMLInputElement | null;
    const key = active?.dataset?.key;
    if (!active || !key) return null;
    if (!active.classList.contains('setting-input') && !active.classList.contains('setting-range')) return null;
    return { key, value: active.value };
}

function restoreFocusedField(saved: { key: string; value: string } | null): void {
    if (!saved) return;
    const node = document.querySelector<HTMLInputElement>(`.setting-input[data-key="${saved.key}"], .setting-range[data-key="${saved.key}"]`);
    if (!node) return;
    node.value = saved.value;
    if (node.classList.contains('setting-range')) {
        const label = document.getElementById(`range-val-${saved.key}`);
        if (label) label.textContent = `${saved.value}${node.dataset.unit ?? '%'}`;
    }
    node.focus();
    if (typeof node.setSelectionRange === 'function') {
        node.setSelectionRange(saved.value.length, saved.value.length);
    }
}

function render(data: SettingsData): void {
    const focused = captureFocusedField();
    const app = document.getElementById('settings-app')!;
    app.innerHTML = '';
    document.documentElement.dataset.skin = data.skin;
    // The custom image var may start absent (another skin was active when
    // the shell was built) — keep it in sync on every render so switching
    // the dropdown to "custom" shows the image immediately.
    const rootStyle = document.documentElement.style;
    if (data.customSkinUrl) {
        rootStyle.setProperty('--custom-skin-image', `url("${data.customSkinUrl.replace(/["\\]/g, '')}")`);
    } else {
        rootStyle.removeProperty('--custom-skin-image');
    }
    rootStyle.setProperty('--custom-skin-opacity', (Math.min(80, Math.max(5, data.customSkinOpacity ?? 40)) / 100).toFixed(2));

    const container = el('div', 'settings-container');

    const header = el('div', 'settings-header');
    header.innerHTML = `<h1>${escHtml(t('settings.title'))}</h1>`;
    container.appendChild(header);

    container.appendChild(buildSection(t('settings.section.api'), [
        buildSelect('apiProvider', t('settings.provider'), data.apiProvider, [
            { value: '', label: t('settings.autoDetect') },
            { value: 'anthropic', label: 'Anthropic' },
            { value: 'openai', label: 'OpenAI' },
            { value: 'google', label: 'Google Gemini' },
            { value: 'deepseek', label: 'DeepSeek' },
        ], t('settings.providerDesc')),
        buildApiKeyField(data),
        buildAuthIndicator(data.authMethod),
    ]));

    container.appendChild(buildSection(t('settings.section.model'), [
        buildTextInput('defaultModel', t('settings.defaultModel'), data.defaultModel,
            t('settings.defaultModelDesc')),
        buildSelect('thinkingLevel', t('settings.thinkingLevel'), data.thinkingLevel, [
            { value: 'off', label: t('settings.think.off') },
            { value: 'minimal', label: t('settings.think.minimal') },
            { value: 'low', label: t('settings.think.low') },
            { value: 'medium', label: t('settings.think.medium') },
            { value: 'high', label: t('settings.think.high') },
            { value: 'xhigh', label: t('settings.think.xhigh') },
            { value: 'max', label: t('settings.think.max') },
        ], t('settings.thinkingLevelDesc')),
        buildSelect('cacheWarming', t('settings.cacheWarming'), data.cacheWarming, [
            { value: 'off', label: t('settings.warm.off') },
            { value: 'streaming', label: t('settings.warm.streaming') },
            { value: 'idle', label: t('settings.warm.idle') },
        ], t('settings.cacheWarmingDesc')),
        buildSelect('sessionShareDestination', t('settings.shareDestination'), data.sessionShareDestination, [
            { value: 'auto', label: t('settings.share.auto') },
            { value: 'gist', label: t('settings.share.gist') },
            { value: 'radius', label: t('settings.share.radius') },
        ], t('settings.shareDestinationDesc')),
    ]));

    container.appendChild(buildSection(t('settings.section.appearance'), [
        buildSelect('skin', t('settings.skin'), data.skin, [
            { value: 'default', label: t('settings.skin.default') },
            { value: 'aurora', label: t('settings.skin.aurora') },
            { value: 'graphite', label: t('settings.skin.graphite') },
            { value: 'sunset', label: t('settings.skin.sunset') },
            // Only selectable once an image actually exists.
            ...(data.customSkinUrl ? [{ value: 'custom', label: t('settings.skin.custom') }] : []),
        ], t('settings.skinDesc')),
        buildCustomSkinRow(data),
        buildAvatarRow('pi', data),
        buildAvatarRow('user', data),
        ...(data.customSkinUrl
            ? [buildRange('customSkinOpacity', t('settings.customSkinOpacity'), data.customSkinOpacity, 5, 80,
                t('settings.customSkinOpacityDesc'), '%')]
            : []),
        buildRange('fontSize', t('settings.fontSize'), data.fontSize, 9, 26,
            t('settings.fontSizeDesc'), 'px'),
    ]));

    container.appendChild(buildSection(t('settings.section.panel'), [
        buildSelect('panelLocation', t('settings.panelLocation'), data.panelLocation, [
            { value: 'secondary', label: t('settings.panelLocation.secondary') },
            { value: 'primary', label: t('settings.panelLocation.primary') },
        ], t('settings.panelLocationDesc')),
        buildSelect('sendKey', t('settings.sendKey'), data.sendKey, [
            { value: 'enter', label: t('settings.sendKey.enter') },
            { value: 'modEnter', label: t('settings.sendKey.modEnter') },
            { value: 'smart', label: t('settings.sendKey.smart') },
        ], t('settings.sendKeyDesc')),
        buildSelect('followUpDelivery', t('settings.followUpDelivery'), data.followUpDelivery, [
            { value: 'steer', label: t('settings.followUpDelivery.steer') },
            { value: 'queue', label: t('settings.followUpDelivery.queue') },
        ], t('settings.followUpDeliveryDesc')),
    ]));

    container.appendChild(buildSection(t('settings.section.tools'), [
        buildToggle('autoApproveTools', t('settings.autoApprove'), data.autoApproveTools,
            t('settings.autoApproveDesc')),
        buildToggle('enableCodemode', t('settings.enableCodemode'), data.enableCodemode,
            t('settings.enableCodemodeDesc')),
        buildToggle('enableToolSearch', t('settings.enableToolSearch'), data.enableToolSearch,
            t('settings.enableToolSearchDesc')),
        buildTextField('allowedTools', t('settings.allowedTools'), data.allowedTools.join(', '),
            t('settings.allowedToolsDesc'), t('settings.allowedToolsPlaceholder')),
        buildTextField('excludeTools', t('settings.excludeTools'), data.excludeTools.join(', '),
            t('settings.excludeToolsDesc'), t('settings.excludeToolsPlaceholder')),
    ]));

    const approvalSection = buildSection(t('settings.section.approval'), [buildApprovalPlaceholder()]);
    approvalSection.id = 'approval-section';
    container.appendChild(approvalSection);

    container.appendChild(buildSection(t('settings.section.session'), [
        buildToggle('autoSaveSessions', t('settings.autoSave'), data.autoSaveSessions,
            t('settings.autoSaveDesc')),
        buildTextInput('sessionStoragePath', t('settings.sessionPath'), data.sessionStoragePath,
            t('settings.sessionPathDesc')),
        buildRange('contextUsageWarningThreshold', t('settings.contextWarning'), data.contextUsageWarningThreshold, 0, 100,
            t('settings.contextWarningDesc', { n: data.contextUsageWarningThreshold })),
    ]));

    const skillsSection = buildSection(t('settings.section.skills'), [buildSkillsPlaceholder()], true);
    skillsSection.id = 'skills-section';
    container.appendChild(skillsSection);

    app.appendChild(container);
    bindEvents();
    renderSkillsSection();
    restoreFocusedField(focused);
}

function buildSection(title: string, children: HTMLElement[], collapsed = false): HTMLElement {
    const section = el('div', 'settings-section');
    if (collapsed) { section.classList.add('collapsed'); }
    const heading = el('h2', 'section-title');
    heading.textContent = title;
    if (collapsed) {
        heading.classList.add('section-title-collapsible');
        heading.addEventListener('click', () => {
            section.classList.toggle('collapsed');
        });
    }
    section.appendChild(heading);
    for (const child of children) {
        section.appendChild(child);
    }
    return section;
}

function buildSelect(key: string, label: string, value: string, options: { value: string; label: string }[], description: string): HTMLElement {
    const row = el('div', 'setting-row');
    row.innerHTML = `
        <div class="setting-label-row">
            <label for="setting-${key}">${escHtml(label)}</label>
        </div>
        <select id="setting-${key}" class="setting-select" data-key="${key}">
            ${options.map(o => `<option value="${escAttr(o.value)}" ${o.value === value ? 'selected' : ''}>${escHtml(o.label)}</option>`).join('')}
        </select>
        <p class="setting-description">${escHtml(description)}</p>
    `;
    return row;
}

function buildTextInput(key: string, label: string, value: string, description: string): HTMLElement {
    const row = el('div', 'setting-row');
    row.innerHTML = `
        <div class="setting-label-row">
            <label for="setting-${key}">${escHtml(label)}</label>
        </div>
        <input type="text" id="setting-${key}" class="setting-input" data-key="${key}" value="${escAttr(value)}" placeholder="${escHtml(description.split('.')[0])}">
        <p class="setting-description">${escHtml(description)}</p>
    `;
    return row;
}

function buildTextField(key: string, label: string, value: string, description: string, placeholder = t('settings.allowedToolsPlaceholder')): HTMLElement {
    const row = el('div', 'setting-row');
    row.innerHTML = `
        <div class="setting-label-row">
            <label for="setting-${key}">${escHtml(label)}</label>
        </div>
        <input type="text" id="setting-${key}" class="setting-input" data-key="${key}" value="${escAttr(value)}" placeholder="${escAttr(placeholder)}">
        <p class="setting-description">${escHtml(description)}</p>
    `;
    return row;
}

function buildToggle(key: string, label: string, value: boolean, description: string): HTMLElement {
    const row = el('div', 'setting-row');
    row.innerHTML = `
        <div class="setting-toggle-row">
            <label class="toggle-label" for="setting-${key}">
                <span class="toggle-switch">
                    <input type="checkbox" id="setting-${key}" data-key="${key}" ${value ? 'checked' : ''}>
                    <span class="toggle-slider"></span>
                </span>
                <span>${escHtml(label)}</span>
            </label>
        </div>
        <p class="setting-description">${escHtml(description)}</p>
    `;
    return row;
}

function buildRange(key: string, label: string, value: number, min: number, max: number, description: string, unit = '%'): HTMLElement {
    const row = el('div', 'setting-row');
    row.innerHTML = `
        <div class="setting-label-row">
            <label for="setting-${key}">${escHtml(label)}</label>
            <span class="range-value" id="range-val-${key}">${value}${unit}</span>
        </div>
        <input type="range" id="setting-${key}" class="setting-range" data-key="${key}" data-unit="${unit}" min="${min}" max="${max}" value="${value}">
        <p class="setting-description">${escHtml(description)}</p>
    `;
    return row;
}

function buildCustomSkinRow(data: SettingsData): HTMLElement {
    const row = el('div', 'setting-row');
    const preview = data.customSkinUrl
        ? `<div class="skin-preview"><img src="${escAttr(data.customSkinUrl)}" alt="${escAttr(t('settings.skin.customImage'))}"></div>`
        : '';
    row.innerHTML = `
        <div class="setting-label-row">
            <label>${escHtml(t('settings.skin.customImage'))}</label>
        </div>
        ${preview}
        <div class="skin-actions">
            <button class="setting-btn secondary" id="btn-upload-skin">${escHtml(
                data.customSkinUrl ? t('settings.skin.replace') : t('settings.skin.upload'),
            )}</button>
            ${data.customSkinUrl
                ? `<button class="setting-btn danger" id="btn-remove-skin">${escHtml(t('settings.remove'))}</button>`
                : ''}
        </div>
        <p class="setting-description">${escHtml(t('settings.skin.customDesc'))}</p>
    `;
    return row;
}

function buildAvatarRow(slot: 'pi' | 'user', data: SettingsData): HTMLElement {
    const url = slot === 'pi' ? data.piAvatarUrl : data.userAvatarUrl;
    const label = t(slot === 'pi' ? 'settings.avatar.pi' : 'settings.avatar.user');
    const desc = t(slot === 'pi' ? 'settings.avatar.piDesc' : 'settings.avatar.userDesc');
    const row = el('div', 'setting-row');
    const preview = url
        ? `<div class="avatar-preview"><img src="${escAttr(url)}" alt="${escAttr(label)}"></div>`
        : '';
    row.innerHTML = `
        <div class="setting-label-row">
            <label>${escHtml(label)}</label>
        </div>
        ${preview}
        <div class="skin-actions">
            <button class="setting-btn secondary" id="btn-avatar-${slot}">${escHtml(
                url ? t('settings.avatar.replace') : t('settings.avatar.upload'),
            )}</button>
            ${url
                ? `<button class="setting-btn danger" id="btn-avatar-${slot}-clear">${escHtml(t('settings.remove'))}</button>`
                : ''}
        </div>
        <p class="setting-description">${escHtml(desc)}</p>
    `;
    return row;
}

function buildApiKeyField(data: SettingsData): HTMLElement {
    const row = el('div', 'setting-row');

    if (data.apiKeySet) {
        row.innerHTML = `
            <div class="setting-label-row">
                <label>${escHtml(t('settings.apiKey'))}</label>
                <span class="key-status set">${escHtml(t('settings.keyStored'))}</span>
            </div>
            <div class="api-key-actions">
                <button class="setting-btn secondary" id="btn-change-key">${escHtml(t('settings.change'))}</button>
                <button class="setting-btn danger" id="btn-clear-key">${escHtml(t('settings.remove'))}</button>
            </div>
            <p class="setting-description">${escHtml(t('settings.keyStoredDesc'))}</p>
        `;
    } else {
        row.innerHTML = `
            <div class="setting-label-row">
                <label for="api-key-input">${escHtml(t('settings.apiKey'))}</label>
                <span class="key-status unset">${escHtml(t('settings.noKey'))}</span>
            </div>
            <div class="api-key-input-row">
                <input type="password" id="api-key-input" class="setting-input" placeholder="${escAttr(t('settings.enterKey'))}">
                <button class="setting-btn primary" id="btn-save-key">${escHtml(t('settings.save'))}</button>
            </div>
            <p class="setting-description">${escHtml(t('settings.keySecureDesc'))}</p>
        `;
    }
    return row;
}

function buildAuthIndicator(method: SettingsData['authMethod']): HTMLElement {
    const row = el('div', 'setting-row auth-indicator');
    const labels: Record<string, string> = {
        env: t('settings.authEnv'),
        'pi-login': t('settings.authLogin'),
        manual: t('settings.authKey'),
        none: t('settings.authNone'),
    };
    const icons: Record<string, string> = {
        env: '&#10003;',
        'pi-login': '&#10003;',
        manual: '&#10003;',
        none: '&#10007;',
    };
    const cls = method === 'none' ? 'auth-none' : 'auth-ok';
    row.innerHTML = `
        <div class="auth-status ${cls}">
            <span class="auth-icon">${icons[method]}</span>
            <span>${labels[method]}</span>
        </div>
    `;
    return row;
}

function buildSkillsPlaceholder(): HTMLElement {
    const row = el('div', 'setting-row');
    row.id = 'skills-list';
    row.innerHTML = `<p class="setting-description">${escHtml(t('settings.skillsLoading'))}</p>`;
    return row;
}

function buildApprovalPlaceholder(): HTMLElement {
    const row = el('div', 'setting-row');
    row.id = 'approval-rules';
    row.innerHTML = `<p class="setting-description">${escHtml(t('settings.approvalLoading'))}</p>`;
    return row;
}

function renderApprovalSection(): void {
    const container = document.getElementById('approval-rules');
    if (!container) return;

    container.innerHTML = '';

    const description = el('p', 'setting-description');
    description.textContent = t('settings.approvalDesc');
    container.appendChild(description);

    if (approvalRules.length === 0) {
        const empty = el('p', 'setting-description approval-empty');
        empty.textContent = t('settings.approvalEmpty');
        container.appendChild(empty);
        return;
    }

    const list = el('div', 'approval-rules-list');
    for (const rule of approvalRules) {
        const item = el('div', 'approval-rule-item');
        const name = el('span', 'approval-rule-tool');
        name.textContent = rule.tool;
        const date = el('span', 'approval-rule-date');
        date.textContent = t('settings.approvalSince', { date: formatDate(rule.createdAt) });
        const revoke = el('button', 'setting-btn danger approval-rule-revoke');
        revoke.textContent = t('settings.revoke');
        revoke.dataset.tool = rule.tool;
        item.append(name, date, revoke);
        list.appendChild(item);
    }
    container.appendChild(list);

    const clearRow = el('div', 'approval-clear-row');
    const clear = el('button', 'setting-btn secondary');
    clear.id = 'btn-clear-approval-rules';
    clear.textContent = t('settings.clearAll', { n: approvalRules.length });
    clearRow.appendChild(clear);
    container.appendChild(clearRow);

    bindApprovalEvents();
}

function formatDate(ts: number): string {
    try {
        return new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    } catch {
        return '';
    }
}

function bindApprovalEvents(): void {
    document.querySelectorAll('.approval-rule-revoke').forEach((btn) => {
        btn.addEventListener('click', () => {
            const tool = (btn as HTMLElement).dataset.tool!;
            vscode.postMessage({ type: 'revokeApprovalRule', tool });
        });
    });

    const clearBtn = document.getElementById('btn-clear-approval-rules');
    clearBtn?.addEventListener('click', () => {
        vscode.postMessage({ type: 'clearApprovalRules' });
    });
}

function renderSkillsSection(): void {
    const container = document.getElementById('skills-list');
    if (!container) return;

    if (loadedSkills.length === 0) {
        container.innerHTML = `<p class="setting-description">${t('settings.skillsEmpty')}</p>`;
        return;
    }

    container.innerHTML = loadedSkills.map(skill => {
        const invocation = skill.disableModelInvocation
            ? `<span class="skill-badge">${escHtml(t('settings.manualOnly'))}</span>`
            : '';
        return `<div class="skill-card">
            <div class="skill-card-header">
                <span class="skill-card-name">/skill:${escHtml(skill.name)}</span>
                ${invocation}
            </div>
            ${skill.description ? `<p class="skill-card-desc">${escHtml(skill.description)}</p>` : ''}
            <p class="skill-card-path">${escHtml(skill.filePath)}</p>
            ${skill.source ? `<span class="skill-card-source">${escHtml(skill.source)}</span>` : ''}
        </div>`;
    }).join('');
}

function bindEvents(): void {
    document.querySelectorAll('.setting-select').forEach((select) => {
        select.addEventListener('change', () => {
            const key = (select as HTMLSelectElement).dataset.key!;
            const value = (select as HTMLSelectElement).value;
            vscode.postMessage({ type: 'updateSetting', key, value });
        });
    });

    document.querySelectorAll('.setting-input[data-key]').forEach((input) => {
        let debounce: ReturnType<typeof setTimeout>;
        input.addEventListener('input', () => {
            clearTimeout(debounce);
            debounce = setTimeout(() => {
                const key = (input as HTMLInputElement).dataset.key!;
                let value: any = (input as HTMLInputElement).value;
                if (key === 'allowedTools' || key === 'excludeTools') {
                    value = value.split(',').map((s: string) => s.trim()).filter(Boolean);
                }
                vscode.postMessage({ type: 'updateSetting', key, value });
            }, 500);
        });
    });

    document.querySelectorAll('input[type="checkbox"][data-key]').forEach((cb) => {
        cb.addEventListener('change', () => {
            const key = (cb as HTMLInputElement).dataset.key!;
            const value = (cb as HTMLInputElement).checked;
            vscode.postMessage({ type: 'updateSetting', key, value });
        });
    });

    document.querySelectorAll('.setting-range').forEach((range) => {
        range.addEventListener('input', () => {
            const key = (range as HTMLInputElement).dataset.key!;
            const unit = (range as HTMLInputElement).dataset.unit ?? '%';
            const value = parseInt((range as HTMLInputElement).value, 10);
            const label = document.getElementById(`range-val-${key}`);
            if (label) label.textContent = `${value}${unit}`;
        });
        range.addEventListener('change', () => {
            const key = (range as HTMLInputElement).dataset.key!;
            const value = parseInt((range as HTMLInputElement).value, 10);
            vscode.postMessage({ type: 'updateSetting', key, value });
        });
    });

    const saveKeyBtn = document.getElementById('btn-save-key');
    saveKeyBtn?.addEventListener('click', () => {
        const input = document.getElementById('api-key-input') as HTMLInputElement;
        const key = input?.value?.trim();
        const provider = currentSettings?.apiProvider || '';
        if (!provider) {
            showToast(t('settings.toastSelectProvider'), 'error');
            return;
        }
        if (!key) {
            showToast(t('settings.toastEnterKey'), 'error');
            return;
        }
        vscode.postMessage({ type: 'setApiKey', provider, key });
    });

    const changeKeyBtn = document.getElementById('btn-change-key');
    changeKeyBtn?.addEventListener('click', () => {
        if (currentSettings) {
            currentSettings.apiKeySet = false;
            render(currentSettings);
        }
    });

    const clearKeyBtn = document.getElementById('btn-clear-key');
    clearKeyBtn?.addEventListener('click', () => {
        const provider = currentSettings?.apiProvider || '';
        if (provider) {
            vscode.postMessage({ type: 'clearApiKey', provider });
        }
    });

    const keybindingsLink = document.getElementById('btn-open-keybindings');
    keybindingsLink?.addEventListener('click', (e) => {
        e.preventDefault();
    });

    document.getElementById('btn-upload-skin')?.addEventListener('click', () => {
        vscode.postMessage({ type: 'setCustomSkin' });
    });
    document.getElementById('btn-remove-skin')?.addEventListener('click', () => {
        vscode.postMessage({ type: 'clearCustomSkin' });
    });
    document.getElementById('btn-avatar-pi')?.addEventListener('click', () => {
        vscode.postMessage({ type: 'setPiAvatar' });
    });
    document.getElementById('btn-avatar-pi-clear')?.addEventListener('click', () => {
        vscode.postMessage({ type: 'clearPiAvatar' });
    });
    document.getElementById('btn-avatar-user')?.addEventListener('click', () => {
        vscode.postMessage({ type: 'setUserAvatar' });
    });
    document.getElementById('btn-avatar-user-clear')?.addEventListener('click', () => {
        vscode.postMessage({ type: 'clearUserAvatar' });
    });
}

function showToast(message: string, type: 'error' | 'info' = 'info'): void {
    presentToast({
        reuseId: 'toast',
        className: `toast toast-${type}`,
        hideClass: 'visible',
        message,
        durationMs: 3000,
    });
}

vscode.postMessage({ type: 'getSettings' });
vscode.postMessage({ type: 'getSkills' });
vscode.postMessage({ type: 'getApprovalRules' });
