import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AuthEngine } from '../src/auth.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import type {
    ContactLookupResult,
    ConversationSummary,
    MediaPayload,
    MessageMutationResult,
    MessageRecord,
    RuntimeEvent,
    RuntimeStatus,
    ThreemaAccountSettings,
    ThreemaAccountSettingsPatch,
    ThreemaRuntime,
} from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

class Slice4MockRuntime implements ThreemaRuntime {
    public conversations: ConversationSummary[] = [
        {
            chatId: 'contact:DOM11111',
            type: 'contact',
            identity: 'DOM11111',
            displayName: 'Alice',
            unreadCount: 0,
            totalMessageCount: 0,
            pinned: false,
            archived: false,
            isTyping: false,
            lastActivityAt: '2026-12-13T16:00:00.000Z',
        },
    ];

    public accountSettings: ThreemaAccountSettings = {
        identity: 'ALEX0001',
        deviceName: 'dreimal-server',
        d2mDeviceId: 'abcdef0123456789',
        nickname: 'Alex',
        sendReadReceipts: true,
        sendTypingIndicator: true,
        blockUnknown: false,
        blockedIdentities: ['SPAM1234'],
    };

    private _nextGroupUid = 100;
    private readonly _listeners = new Set<(ev: RuntimeEvent) => void>();

    public getStatus(): RuntimeStatus {
        return { state: 'ready', connected: true, ready: true, pinsLoaded: true, pinCount: 4, identity: 'ALEX0001' };
    }
    public async listConversations(): Promise<ConversationSummary[]> {
        return this.conversations;
    }
    public async getConversation(chatId: string): Promise<ConversationSummary | null> {
        return this.conversations.find((c) => c.chatId === chatId) ?? null;
    }
    public async getMessages(): Promise<MessageRecord[]> {
        return [];
    }
    public async sendTextMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: '1' };
    }
    public async sendFileMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: '2' };
    }
    public async lookupContact(identity: string): Promise<ContactLookupResult> {
        if (identity === 'ALEX0001') return { identity, status: 'me' };
        if (this.conversations.some((c) => c.identity === identity)) {
            return { identity, status: 'exists-direct', chatId: `contact:${identity}` };
        }
        return { identity, status: 'new' };
    }
    public async createContact(input: {
        readonly identity: string;
        readonly firstName?: string;
        readonly lastName?: string;
    }): Promise<{ readonly ok: boolean; readonly chatId?: string; readonly reason?: string }> {
        const chatId = `contact:${input.identity}`;
        const displayName = [input.firstName, input.lastName].filter(Boolean).join(' ') || input.identity;
        if (!this.conversations.some((c) => c.chatId === chatId)) {
            this.conversations.push({
                chatId,
                type: 'contact',
                identity: input.identity,
                displayName,
                unreadCount: 0,
                totalMessageCount: 0,
                pinned: false,
                archived: false,
                isTyping: false,
                lastActivityAt: new Date().toISOString(),
            });
        }
        return { ok: true, chatId };
    }
    public async editContact(
        chatId: string,
        input: { readonly firstName?: string; readonly lastName?: string },
    ): Promise<MessageMutationResult> {
        const idx = this.conversations.findIndex((c) => c.chatId === chatId);
        if (idx < 0) return { ok: false, reason: 'contact_not_found' };
        const displayName = [input.firstName, input.lastName].filter(Boolean).join(' ') || this.conversations[idx]!.displayName;
        this.conversations[idx] = { ...this.conversations[idx]!, displayName };
        return { ok: true };
    }
    public async createGroup(input: {
        readonly name: string;
        readonly memberIdentities: readonly string[];
    }): Promise<{ readonly ok: boolean; readonly chatId?: string; readonly reason?: string }> {
        const chatId = `group:uid:${++this._nextGroupUid}`;
        this.conversations.push({
            chatId,
            type: 'group',
            displayName: input.name,
            unreadCount: 0,
            totalMessageCount: 0,
            pinned: false,
            archived: false,
            isTyping: false,
            lastActivityAt: new Date().toISOString(),
        });
        return { ok: true, chatId };
    }
    public async updateGroup(
        chatId: string,
        input: { readonly name?: string; readonly memberIdentities?: readonly string[]; readonly removeMemberIdentity?: string },
    ): Promise<MessageMutationResult> {
        const idx = this.conversations.findIndex((c) => c.chatId === chatId && c.type === 'group');
        if (idx < 0) return { ok: false, reason: 'group_not_found' };
        if (input.name) {
            this.conversations[idx] = { ...this.conversations[idx]!, displayName: input.name };
        }
        return { ok: true };
    }
    public async leaveGroup(chatId: string): Promise<MessageMutationResult> {
        return this.conversations.some((c) => c.chatId === chatId) ? { ok: true } : { ok: false, reason: 'group_not_found' };
    }
    public async disbandGroup(chatId: string): Promise<MessageMutationResult> {
        return this.conversations.some((c) => c.chatId === chatId) ? { ok: true } : { ok: false, reason: 'group_not_found' };
    }
    public async deleteLeftGroup(chatId: string): Promise<MessageMutationResult> {
        const idx = this.conversations.findIndex((c) => c.chatId === chatId);
        if (idx < 0) return { ok: false, reason: 'group_not_found' };
        this.conversations.splice(idx, 1);
        return { ok: true };
    }
    public async getAccountSettings(): Promise<ThreemaAccountSettings> {
        return this.accountSettings;
    }
    public async updateAccountSettings(patch: ThreemaAccountSettingsPatch): Promise<ThreemaAccountSettings> {
        this.accountSettings = {
            ...this.accountSettings,
            ...(patch.nickname !== undefined ? { nickname: patch.nickname } : {}),
            ...(patch.deviceName !== undefined ? { deviceName: patch.deviceName } : {}),
            ...(patch.sendReadReceipts !== undefined ? { sendReadReceipts: patch.sendReadReceipts } : {}),
            ...(patch.sendTypingIndicator !== undefined ? { sendTypingIndicator: patch.sendTypingIndicator } : {}),
            ...(patch.blockUnknown !== undefined ? { blockUnknown: patch.blockUnknown } : {}),
            ...(patch.blockedIdentities !== undefined ? { blockedIdentities: patch.blockedIdentities } : {}),
        };
        return this.accountSettings;
    }
    public async markRead(): Promise<void> {}
    public async getMedia(): Promise<MediaPayload | null> {
        return null;
    }
    public onEvent(listener: (ev: RuntimeEvent) => void): () => void {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }
    public async close(): Promise<void> {
        this._listeners.clear();
    }
}

function makeHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-slice4-'));
    const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
    const webToken = 'webgui-token-slice4-secret';
    const assistToken = 'assist-token-slice4-secret';
    const auth = new AuthEngine({
        profile: 'alex',
        profileKind: 'personal',
        tokens: [
            { id: 'web', scope: 'webgui', tokenSha256Hex: sha256Hex(webToken) },
            { id: 'assist', scope: 'assist', tokenSha256Hex: sha256Hex(assistToken), readAllowlist: ['contact:DOM11111'] },
        ],
    });
    const runtime = new Slice4MockRuntime();
    const server = new ThreemaCoreServer({
        host: '127.0.0.1',
        port: 0,
        auth,
        meta,
        runtime,
        webDir: path.join(repoRoot, 'web'),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    return { tmpDir, meta, runtime, server, webToken, assistToken };
}

describe('Slice 4: Contacts, Groups, and Threema Account Settings', () => {
    it('enforces webgui scope and validates contact, group, and account settings APIs', async () => {
        const h = makeHarness();
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const webHdr = { authorization: `Bearer ${h.webToken}`, 'content-type': 'application/json' };
        const assistHdr = { authorization: `Bearer ${h.assistToken}`, 'content-type': 'application/json' };

        try {
            for (const [method, url, body] of [
                ['POST', '/v1/contacts/lookup', { identity: 'NEW12345' }],
                ['POST', '/v1/contacts', { identity: 'NEW12345' }],
                ['POST', '/v1/groups', { name: 'Team', memberIdentities: ['DOM11111'] }],
                ['PATCH', '/v1/conversations/contact:DOM11111/contact', { firstName: 'Dom' }],
                ['GET', '/v1/threema-settings', undefined],
                ['PATCH', '/v1/threema-settings', { nickname: 'Hacker' }],
            ] as const) {
                const res = await fetch(`${base}${url}`, {
                    method,
                    headers: assistHdr,
                    ...(body ? { body: JSON.stringify(body) } : {}),
                });
                assert.equal(res.status, 403, `Expected 403 for assist on ${method} ${url}`);
            }

            assert.equal((await fetch(`${base}/v1/contacts/lookup`, { method: 'POST', headers: webHdr, body: JSON.stringify({ identity: 'SHORT' }) })).status, 400);

            const lkp = await (await fetch(`${base}/v1/contacts/lookup`, { method: 'POST', headers: webHdr, body: JSON.stringify({ identity: 'NEW12345' }) })).json();
            assert.equal(lkp.status, 'new');

            const cRes = await fetch(`${base}/v1/contacts`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({ identity: 'NEW12345', firstName: 'Alice', lastName: 'Test' }),
            });
            assert.equal(cRes.status, 201);

            const gRes = await fetch(`${base}/v1/groups`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({ name: 'Homelab', memberIdentities: ['DOM11111'] }),
            });
            assert.equal(gRes.status, 201);
            const { chatId: gid } = await gRes.json();

            assert.equal((await fetch(`${base}/v1/conversations/${encodeURIComponent(gid)}/group`, { method: 'PATCH', headers: webHdr, body: JSON.stringify({ name: 'Homelab 2' }) })).status, 200);
            assert.equal((await fetch(`${base}/v1/conversations/${encodeURIComponent(gid)}/group/leave`, { method: 'POST', headers: webHdr, body: JSON.stringify({}) })).status, 200);
            assert.equal((await fetch(`${base}/v1/conversations/${encodeURIComponent(gid)}/group`, { method: 'DELETE', headers: webHdr })).status, 200);

            const setRes = await fetch(`${base}/v1/threema-settings`, {
                method: 'PATCH',
                headers: webHdr,
                body: JSON.stringify({ nickname: 'Alex2', blockUnknown: true, blockedIdentities: [] }),
            });
            assert.equal(setRes.status, 200);
            const updated = await setRes.json();
            assert.equal(updated.nickname, 'Alex2');
            assert.equal(updated.blockUnknown, true);
            assert.deepEqual(updated.blockedIdentities, []);
        } finally {
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });

    it('creates contacts & groups, manages groups, and updates Threema settings in Chromium', async () => {
        const pwPath =
            process.env.PLAYWRIGHT_CORE ||
            path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
        if (!fs.existsSync(pwPath)) return;
        const { chromium } = require(pwPath);

        const h = makeHarness();
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const browser = await chromium.launch({ headless: true });
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];

        try {
            const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
            page.on('pageerror', (err: Error) => pageErrors.push(err.message));
            page.on('console', (msg: { type: () => string; text: () => string }) => {
                if (msg.type() === 'error') consoleErrors.push(msg.text());
            });

            await page.goto(base, { waitUntil: 'networkidle' });
            await page.fill('#token-input', h.webToken);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row[data-chat-id="contact:DOM11111"]');
            consoleErrors.length = 0;

            // 1. New contact lookup + create
            await page.click('#new-chat-btn');
            await page.waitForSelector('#new-chat-dialog[open]');
            await page.fill('#new-contact-id', 'NEW98765');
            await page.click('#new-contact-lookup-btn');
            await page.waitForFunction(() =>
                (document.getElementById('new-contact-status')?.textContent || '').includes('gefunden'),
            );
            await page.fill('#new-contact-first', 'Jordan');
            await page.click('#new-contact-submit');
            await page.waitForSelector('.chat-row[data-chat-id="contact:NEW98765"]');

            // 2. New group + rename via Manage Chat dialog
            await page.click('#new-chat-btn');
            await page.waitForSelector('#new-chat-dialog[open]');
            await page.click('#new-tab-group');
            await page.fill('#new-group-name', 'Testgruppe');
            await page.click('#new-group-members-list .forward-row[data-identity="DOM11111"]');
            await page.click('#new-group-submit');
            await page.waitForFunction(() =>
                (document.getElementById('chat-header-name')?.textContent || '') === 'Testgruppe',
            );

            await page.click('#chat-manage-btn');
            await page.waitForSelector('#manage-chat-dialog[open]');
            await page.fill('#manage-group-name', 'Testgruppe Neu');
            await page.click('#manage-chat-dialog button[type="submit"]');
            await page.waitForFunction(() =>
                (document.getElementById('chat-header-name')?.textContent || '') === 'Testgruppe Neu',
            );

            // 3. Threema account settings inside Settings dialog (Konto & Privatsphäre pane)
            await page.click('#settings-btn');
            await page.click('.settings-nav-item[data-settings-nav="account"]');
            await page.waitForSelector('#threema-account-settings:not([hidden])');
            assert.equal(await page.inputValue('#threema-nickname-input'), 'Alex');
            await page.fill('#threema-nickname-input', 'Alex Frost');
            await page.click('#threema-account-save-btn');
            await page.waitForFunction(() => true);
            await new Promise((r) => setTimeout(r, 150));
            assert.equal(h.runtime.accountSettings.nickname, 'Alex Frost');

            assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
            assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);
        } finally {
            await browser.close();
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });
});
