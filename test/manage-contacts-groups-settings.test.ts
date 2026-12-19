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
    ConversationDetails,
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
    public contactMeta = new Map<string, { firstName?: string; lastName?: string; nickname?: string; publicKeyHex?: string }>([
        [
            'contact:DOM11111',
            {
                firstName: 'Alice',
                lastName: 'Example',
                nickname: 'alice',
                publicKeyHex: '2cff5c1209da7aecf57d54485f8564da1cae22f51d10b9d35ff1751eeeb44946',
            },
        ],
    ]);

    public conversations: ConversationSummary[] = [
        {
            chatId: 'contact:DOM11111',
            type: 'contact',
            identity: 'DOM11111',
            displayName: 'Alice Example',
            unreadCount: 0,
            totalMessageCount: 105,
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
    public async getConversationDetails(chatId: string): Promise<ConversationDetails | null> {
        const conv = this.conversations.find((c) => c.chatId === chatId);
        if (!conv) return null;
        if (conv.type === 'contact') {
            const meta = this.contactMeta.get(chatId);
            const isBlocked = Boolean(conv.identity && this.accountSettings.blockedIdentities.includes(conv.identity));
            return {
                chatId: conv.chatId,
                type: 'contact',
                displayName: conv.displayName,
                ...(conv.identity ? { identity: conv.identity } : {}),
                ...(meta?.firstName ? { firstName: meta.firstName } : {}),
                ...(meta?.lastName ? { lastName: meta.lastName } : {}),
                ...(meta?.nickname ? { nickname: meta.nickname } : {}),
                ...(meta?.publicKeyHex ? { publicKeyHex: meta.publicKeyHex } : {}),
                verificationLevel: 'verified',
                isBlocked,
                notificationPolicy: { type: 'default' },
                readReceiptPolicy: 'default',
                typingIndicatorPolicy: 'default',
                hasAvatar: false,
                pinned: conv.pinned,
                archived: conv.archived,
                totalMessageCount: conv.totalMessageCount,
                unreadCount: conv.unreadCount,
                ...(conv.lastActivityAt ? { lastActivityAt: conv.lastActivityAt } : {}),
            };
        }
        return {
            chatId: conv.chatId,
            type: 'group',
            displayName: conv.displayName,
            hasAvatar: false,
            isLeft: Boolean(conv.isLeft),
            creator: { type: 'self', identity: 'ALEX0001', displayName: 'Alex', hasAvatar: false, isSelf: true, isCreator: true },
            members: [
                { type: 'self', identity: 'ALEX0001', displayName: 'Alex', hasAvatar: false, isSelf: true, isCreator: true },
                { type: 'contact', chatId: 'contact:DOM11111', identity: 'DOM11111', displayName: 'Alice Example', hasAvatar: false },
            ],
            memberCount: 2,
            pinned: conv.pinned,
            archived: conv.archived,
            totalMessageCount: conv.totalMessageCount,
            unreadCount: conv.unreadCount,
            ...(conv.lastActivityAt ? { lastActivityAt: conv.lastActivityAt } : {}),
        };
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
            this.contactMeta.set(chatId, {
                ...(input.firstName ? { firstName: input.firstName } : {}),
                ...(input.lastName ? { lastName: input.lastName } : {}),
            });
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
        const prevMeta = this.contactMeta.get(chatId) ?? {};
        const nextFirst = input.firstName?.trim() || undefined;
        const nextLast = input.lastName?.trim() || undefined;
        this.contactMeta.set(chatId, { ...prevMeta, firstName: nextFirst, lastName: nextLast });
        const displayName = [nextFirst, nextLast].filter(Boolean).join(' ') || prevMeta.nickname || this.conversations[idx]!.identity || this.conversations[idx]!.displayName;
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
        const idx = this.conversations.findIndex((c) => c.chatId === chatId);
        if (idx < 0) return { ok: false, reason: 'group_not_found' };
        this.conversations[idx] = { ...this.conversations[idx]!, isLeft: true };
        return { ok: true };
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

            // 0. Unified Kontaktinfo dialog: single entry point, accurate first/last name prefill, disclosure key, honest block toggle
            assert.equal(await page.locator('#chat-manage-btn').count(), 0, 'separate header manage button should be removed');
            assert.equal(await page.locator('#manage-chat-dialog').count(), 0, 'separate manage modal should be removed');

            await page.click('.chat-row[data-chat-id="contact:DOM11111"]');
            await page.click('#chat-header-info-btn');
            await page.waitForSelector('#chat-info-dialog[open]');
            await page.waitForSelector('#chat-info-block-btn');

            const contactText = await page.locator('#chat-info-body').innerText();
            assert.match(contactText, /Öffentlicher Spitzname: alice/);
            assert.doesNotMatch(contactText, /Chat & Einstellungen/);
            assert.equal(await page.locator('#chat-info-body .info-row-label', { hasText: /^Vorname$/ }).count(), 0);
            assert.equal(await page.locator('#chat-info-body .info-row-label', { hasText: /^Spitzname$/ }).count(), 0);
            assert.equal(await page.locator('#chat-info-body details.info-disclosure').getAttribute('open'), null);
            await page.click('#chat-info-body details.info-disclosure summary');
            assert.equal(await page.locator('#chat-info-pubkey-val').isVisible(), true);

            // Inline edit prefills firstName and lastName separately (not combined displayName into firstName)
            await page.click('#chat-info-edit-btn');
            await page.waitForSelector('#chat-info-edit-form');
            const formGeom = await page.locator('#chat-info-edit-form').evaluate((el: HTMLElement) => ({
                height: el.getBoundingClientRect().height,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
            }));
            assert.ok(formGeom.height >= 160, `edit form should not collapse inside flex body (got ${formGeom.height}px)`);
            assert.ok(formGeom.scrollHeight <= formGeom.clientHeight + 2, 'edit form must not clip its own inputs');
            assert.equal(await page.inputValue('#chat-info-first-input'), 'Alice');
            assert.equal(await page.inputValue('#chat-info-last-input'), 'Example');
            await page.fill('#chat-info-first-input', 'Ali');
            await page.fill('#chat-info-last-input', 'E.');
            await page.click('#chat-info-edit-submit');
            await page.waitForFunction(() =>
                (document.getElementById('chat-header-name')?.textContent || '') === 'Ali E.',
            );
            assert.equal(await page.locator('#chat-info-edit-form').count(), 0);

            // Block switch keeps static label and reflects true aria-checked state cleanly
            assert.equal(await page.locator('#chat-info-block-btn').getAttribute('role'), 'switch');
            assert.equal(await page.locator('#chat-info-block-btn').getAttribute('aria-checked'), 'false');
            assert.ok((await page.locator('#chat-info-block-btn').textContent())?.includes('Kontakt blockieren'));
            await page.click('#chat-info-block-btn');
            await page.waitForFunction(() =>
                document.getElementById('chat-info-block-btn')?.getAttribute('aria-checked') === 'true',
            );
            assert.ok((await page.locator('#chat-info-block-btn').textContent())?.includes('Kontakt blockieren'));
            assert.equal(h.runtime.accountSettings.blockedIdentities.includes('DOM11111'), true);
            await page.click('#chat-info-block-btn');
            await page.waitForFunction(() =>
                document.getElementById('chat-info-block-btn')?.getAttribute('aria-checked') === 'false',
            );
            assert.equal(h.runtime.accountSettings.blockedIdentities.includes('DOM11111'), false);
            await page.click('#chat-info-close');
            await page.waitForFunction(() => !document.getElementById('chat-info-dialog')?.hasAttribute('open'));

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

            // 2. New group + rename + state-aware leave/delete inside unified Gruppeninfo dialog
            await page.click('#new-chat-btn');
            await page.waitForSelector('#new-chat-dialog[open]');
            await page.click('#new-tab-group');
            await page.fill('#new-group-name', 'Testgruppe');
            await page.click('#new-group-members-list .forward-row[data-identity="DOM11111"]');
            await page.click('#new-group-submit');
            await page.waitForFunction(() =>
                (document.getElementById('chat-header-name')?.textContent || '') === 'Testgruppe',
            );

            await page.click('#chat-header-info-btn');
            await page.waitForSelector('#chat-info-dialog[open]');
            await page.waitForSelector('#chat-info-group-leave-btn');
            assert.equal(await page.locator('#chat-info-group-disband-btn').count(), 1, 'creator sees disband action');
            assert.equal(await page.locator('#chat-info-group-delete-btn').count(), 0, 'active group hides delete action');

            await page.click('#chat-info-edit-btn');
            await page.waitForSelector('#chat-info-group-name-input');
            await page.fill('#chat-info-group-name-input', 'Testgruppe Neu');
            await page.click('#chat-info-edit-submit');
            await page.waitForFunction(() =>
                (document.getElementById('chat-header-name')?.textContent || '') === 'Testgruppe Neu',
            );

            await page.click('#chat-info-group-leave-btn');
            await page.waitForSelector('#chat-confirm-dialog[open]');
            assert.equal(
                await page.evaluate(() => document.activeElement?.id),
                'chat-confirm-cancel',
                'destructive confirmation must focus safe Cancel by default',
            );
            await page.click('#chat-confirm-ok');
            await page.waitForSelector('#chat-info-group-delete-btn');
            assert.equal(await page.locator('#chat-info-edit-btn').count(), 0, 'left group cannot be renamed');
            assert.equal(await page.locator('#chat-info-group-leave-btn').count(), 0);
            await page.click('#chat-info-close');
            await page.waitForFunction(() => !document.getElementById('chat-info-dialog')?.hasAttribute('open'));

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
