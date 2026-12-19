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
    ConversationDetails,
    ConversationSummary,
    MediaPayload,
    MessageRecord,
    RuntimeEvent,
    RuntimeStatus,
    ThreemaRuntime,
} from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

class BackNavMockRuntime implements ThreemaRuntime {
    public conversations: ConversationSummary[] = [
        {
            chatId: 'contact:ALICE001',
            type: 'contact',
            displayName: 'Alice Example',
            unreadCount: 0,
            totalMessageCount: 1,
            pinned: false,
            archived: false,
            isTyping: false,
            lastMessagePreview: 'Hallo von Alice',
            lastActivityAt: '2026-12-16T18:00:00.000Z',
        },
        {
            chatId: 'contact:BOB00002',
            type: 'contact',
            displayName: 'Bob Example',
            unreadCount: 0,
            totalMessageCount: 1,
            pinned: false,
            archived: false,
            isTyping: false,
            lastMessagePreview: 'Hallo von Bob',
            lastActivityAt: '2026-12-16T18:05:00.000Z',
        },
        {
            chatId: 'contact:CAROL003',
            type: 'contact',
            displayName: 'Carol Example',
            unreadCount: 0,
            totalMessageCount: 1,
            pinned: false,
            archived: false,
            isTyping: false,
            lastMessagePreview: 'Hallo von Carol',
            lastActivityAt: '2026-12-16T18:10:00.000Z',
        },
        {
            chatId: 'group:uid:42',
            type: 'group',
            displayName: 'Projektgruppe',
            unreadCount: 0,
            totalMessageCount: 1,
            pinned: false,
            archived: false,
            isTyping: false,
            lastMessagePreview: 'Gruppennachricht',
            lastActivityAt: '2026-12-16T18:15:00.000Z',
        },
    ];

    public messagesByChat: Record<string, MessageRecord[]> = {
        'contact:ALICE001': [
            {
                id: '1001',
                chatId: 'contact:ALICE001',
                ordinal: 1,
                kind: 'regular',
                direction: 'inbound',
                sender: { type: 'contact', identity: 'ALICE001', name: 'Alice Example' },
                text: 'Hallo von Alice',
                status: { createdAt: '2026-12-16T18:00:00.000Z' },
            },
        ],
        'contact:BOB00002': [
            {
                id: '2001',
                chatId: 'contact:BOB00002',
                ordinal: 1,
                kind: 'regular',
                direction: 'inbound',
                sender: { type: 'contact', identity: 'BOB00002', name: 'Bob Example' },
                text: 'Hallo von Bob',
                status: { createdAt: '2026-12-16T18:05:00.000Z' },
            },
        ],
        'contact:CAROL003': [
            {
                id: '3001',
                chatId: 'contact:CAROL003',
                ordinal: 1,
                kind: 'regular',
                direction: 'inbound',
                sender: { type: 'contact', identity: 'CAROL003', name: 'Carol Example' },
                text: 'Hallo von Carol',
                status: { createdAt: '2026-12-16T18:10:00.000Z' },
            },
        ],
        'group:uid:42': [
            {
                id: '4001',
                chatId: 'group:uid:42',
                ordinal: 1,
                kind: 'regular',
                direction: 'inbound',
                sender: { type: 'contact', identity: 'BOB00002', name: 'Bob Example' },
                text: 'Gruppennachricht',
                status: { createdAt: '2026-12-16T18:15:00.000Z' },
            },
        ],
    };

    private _nextId = 5000;
    private readonly _listeners = new Set<(ev: RuntimeEvent) => void>();

    public getStatus(): RuntimeStatus {
        return { state: 'ready', connected: true, ready: true, pinsLoaded: true, pinCount: 4 };
    }
    public async listConversations(): Promise<ConversationSummary[]> {
        return this.conversations;
    }
    public async getConversation(chatId: string): Promise<ConversationSummary | null> {
        return this.conversations.find((c) => c.chatId === chatId) ?? null;
    }
    public async getConversationDetails(chatId: string): Promise<ConversationDetails | null> {
        if (chatId === 'group:uid:42') {
            return {
                chatId,
                type: 'group',
                displayName: 'Projektgruppe',
                totalMessageCount: 1,
                unreadCount: 0,
                pinned: false,
                archived: false,
                memberCount: 2,
                members: [
                    {
                        type: 'contact',
                        identity: 'ALICE001',
                        chatId: 'contact:ALICE001',
                        displayName: 'Alice Example',
                        isSelf: false,
                        isCreator: true,
                    },
                    {
                        type: 'contact',
                        identity: 'BOB00002',
                        chatId: 'contact:BOB00002',
                        displayName: 'Bob Example',
                        isSelf: false,
                        isCreator: false,
                    },
                ],
            };
        }
        const conv = this.conversations.find((c) => c.chatId === chatId);
        if (!conv) return null;
        return {
            chatId: conv.chatId,
            type: 'contact',
            displayName: conv.displayName,
            identity: conv.chatId.replace(/^contact:/, ''),
            verificationLevel: 'verified',
            totalMessageCount: conv.totalMessageCount,
            unreadCount: conv.unreadCount,
            pinned: conv.pinned,
            archived: conv.archived,
        };
    }
    public async getMessages(chatId: string, opts: { readonly before?: string; readonly limit: number }): Promise<MessageRecord[]> {
        if (opts.before) return [];
        return (this.messagesByChat[chatId] ?? []).slice(-opts.limit);
    }
    public async sendTextMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: String(++this._nextId) };
    }
    public async sendFileMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: String(++this._nextId) };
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
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-back-nav-'));
    const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
    const webToken = 'webgui-token-backnav-secret';
    const auth = new AuthEngine({
        profile: 'alex',
        profileKind: 'personal',
        tokens: [{ id: 'web', scope: 'webgui', tokenSha256Hex: sha256Hex(webToken) }],
    });
    const runtime = new BackNavMockRuntime();
    const server = new ThreemaCoreServer({
        host: '127.0.0.1',
        port: 0,
        auth,
        meta,
        runtime,
        webDir: path.join(repoRoot, 'web'),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    return { tmpDir, meta, runtime, server, webToken };
}

describe('Back navigation invariants (always returns to chat list, never another chat)', () => {
    it('returns to chat list on UI #back-btn and browser Back after deep-link, notification hash jumps, and group member jumps', async () => {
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

        try {
            // Narrow single-pane viewport (matches mobile & narrow desktop window with #back-btn visible)
            const context = await browser.newContext({ viewport: { width: 520, height: 820 } });
            // 0. Authenticate once so the session cookie is present in the context
            const authPage = await context.newPage();
            await authPage.goto(`${base}/`, { waitUntil: 'networkidle' });
            await authPage.fill('#token-input', h.webToken);
            await authPage.click('#login-submit');
            await authPage.waitForSelector('.chat-row[data-chat-id="contact:ALICE001"]');
            await authPage.close();

            // 1. Fresh tab cold-boot directly on a deep-linked chat (#chat=contact:ALICE001)
            const page = await context.newPage();
            page.on('pageerror', (err: Error) => pageErrors.push(err.message));
            await page.goto(`${base}/#chat=${encodeURIComponent('contact:ALICE001')}`, { waitUntil: 'networkidle' });
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:ALICE001"]');

            // UI #back-btn from deep-linked chat -> chat list (clean URL without #chat=)
            await page.click('#back-btn');
            await page.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));
            await page.waitForFunction(() => location.hash === '');

            // Open Bob -> click #back-btn -> must go to chat list, NOT bounce back to Alice!
            await page.click('.chat-row[data-chat-id="contact:BOB00002"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:BOB00002"]');
            await page.click('#back-btn');
            await page.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));
            await page.waitForTimeout(80);
            assert.equal(
                await page.evaluate(() => document.getElementById('app-view')?.classList.contains('has-open-chat')),
                false,
                '#back-btn from Bob after deep-link Alice must stay on chat list',
            );
            assert.equal(await page.evaluate(() => location.hash), '');

            // 2. External fragment navigations (simulating Desktop Toast -> existing.navigate('#chat=...'))
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:ALICE001"]');
            await page.evaluate(() => {
                window.location.hash = '#chat=' + encodeURIComponent('contact:BOB00002');
            });
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:BOB00002"]');
            await page.waitForFunction(() => history.state?.view === 'chat' && history.state?.chatId === 'contact:BOB00002');

            // Chain a second notification jump Bob -> Carol
            await page.evaluate(() => {
                window.location.hash = '#chat=' + encodeURIComponent('contact:CAROL003');
            });
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:CAROL003"]');
            await page.waitForFunction(() => history.state?.view === 'chat' && history.state?.chatId === 'contact:CAROL003');

            // UI #back-btn from Carol -> chat list (NOT Bob, NOT Alice)
            await page.click('#back-btn');
            await page.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));
            await page.waitForTimeout(80);
            assert.equal(
                await page.evaluate(() => document.getElementById('app-view')?.classList.contains('has-open-chat')),
                false,
                '#back-btn after chained notification hash jumps must return to chat list',
            );

            // Repeat with browser/mouse Back (history.back()) after notification hash jump
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:ALICE001"]');
            await page.evaluate(() => {
                window.location.hash = '#chat=' + encodeURIComponent('contact:BOB00002');
            });
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:BOB00002"]');
            await page.waitForFunction(() => history.state?.view === 'chat' && history.state?.chatId === 'contact:BOB00002');
            await page.evaluate(() => history.back());
            await page.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));
            await page.waitForTimeout(80);
            assert.equal(
                await page.evaluate(() => document.getElementById('app-view')?.classList.contains('has-open-chat')),
                false,
                'browser Back after notification hash jump must return to chat list, not Alice',
            );

            // 3. Group Chat Info -> click member -> #back-btn AND browser Back must return to chat list (NOT group)
            await page.click('.chat-row[data-chat-id="group:uid:42"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="group:uid:42"]');
            await page.click('#chat-header-info-btn');
            await page.waitForSelector('#chat-info-dialog[open] .info-member-row');
            await page.locator('#chat-info-dialog .info-member-row', { hasText: 'Bob Example' }).click();
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:BOB00002"]');
            await page.waitForFunction(() => history.state?.view === 'chat' && history.state?.chatId === 'contact:BOB00002');

            await page.click('#back-btn');
            await page.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));
            await page.waitForTimeout(80);
            assert.equal(
                await page.evaluate(() => document.getElementById('app-view')?.classList.contains('has-open-chat')),
                false,
                '#back-btn after Group Info -> member jump must return to chat list, not group',
            );

            // Same Group Info -> member jump, then browser Back
            await page.click('.chat-row[data-chat-id="group:uid:42"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="group:uid:42"]');
            await page.click('#chat-header-info-btn');
            await page.waitForSelector('#chat-info-dialog[open] .info-member-row');
            await page.locator('#chat-info-dialog .info-member-row', { hasText: 'Alice Example' }).click();
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:ALICE001"]');
            await page.waitForFunction(() => history.state?.view === 'chat' && history.state?.chatId === 'contact:ALICE001');

            await page.evaluate(() => history.back());
            await page.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));
            await page.waitForTimeout(80);
            assert.equal(
                await page.evaluate(() => document.getElementById('app-view')?.classList.contains('has-open-chat')),
                false,
                'browser Back after Group Info -> member jump must return to chat list, not group',
            );

            // 4. Overlay Back stays intact: Chat Info -> Back closes dialog (stays in chat) -> Back returns to chat list
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:ALICE001"]');
            await page.click('#chat-header-info-btn');
            await page.waitForSelector('#chat-info-dialog[open]');
            await page.evaluate(() => history.back());
            await page.waitForFunction(() => !document.getElementById('chat-info-dialog')?.hasAttribute('open'));
            assert.equal(
                await page.evaluate(() => document.getElementById('chat-pane')?.dataset.activeChatId),
                'contact:ALICE001',
                'first Back from Chat Info should stay in Alice',
            );
            await page.evaluate(() => history.back());
            await page.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));

            // 5. External notification hash while Chat Info is open unwinds overlay and returns to chat list on Back
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:ALICE001"]');
            await page.click('#chat-header-info-btn');
            await page.waitForSelector('#chat-info-dialog[open]');
            await page.goto(`${base}/#chat=${encodeURIComponent('contact:CAROL003')}`, { waitUntil: 'domcontentloaded' });
            await page.waitForFunction(() => !document.getElementById('chat-info-dialog')?.hasAttribute('open'));
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:CAROL003"]');
            await page.waitForFunction(() => history.state?.view === 'chat' && history.state?.chatId === 'contact:CAROL003');
            await page.click('#back-btn');
            await page.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));
            await page.waitForTimeout(80);
            assert.equal(
                await page.evaluate(() => document.getElementById('app-view')?.classList.contains('has-open-chat')),
                false,
                '#back-btn after notification jump over open Chat Info must return to chat list',
            );

            // 6. Desktop sidebar switches (Alice -> Bob -> Carol) then resize narrow -> #back-btn goes to chat list
            await page.setViewportSize({ width: 1280, height: 800 });
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:ALICE001"]');
            await page.click('.chat-row[data-chat-id="contact:BOB00002"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:BOB00002"]');
            await page.click('.chat-row[data-chat-id="contact:CAROL003"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:CAROL003"]');
            await page.setViewportSize({ width: 520, height: 820 });
            await page.click('#back-btn');
            await page.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));
            await page.waitForTimeout(80);
            assert.equal(
                await page.evaluate(() => document.getElementById('app-view')?.classList.contains('has-open-chat')),
                false,
                '#back-btn after desktop chat switches must return to chat list',
            );

            // 7. Browser Back directly from cold-booted deep-link stays in app and lands on chat list (not about:blank)
            const deepPage = await context.newPage();
            deepPage.on('pageerror', (err: Error) => pageErrors.push(err.message));
            await deepPage.goto(`${base}/#chat=${encodeURIComponent('contact:BOB00002')}`, { waitUntil: 'networkidle' });
            await deepPage.waitForSelector('#chat-pane[data-active-chat-id="contact:BOB00002"]');
            await deepPage.evaluate(() => history.back());
            await deepPage.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));
            assert.equal(new URL(deepPage.url()).pathname, '/');
            assert.equal(new URL(deepPage.url()).hash, '');
            await deepPage.close();

            // 8. Settings overlay over active chat: Back closes Settings (stays in chat), second Back returns to chat list
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:ALICE001"]');
            await page.setViewportSize({ width: 1280, height: 800 });
            await page.click('#settings-btn');
            await page.waitForSelector('#settings-dialog[open]');
            await page.evaluate(() => history.back());
            await page.waitForFunction(() => !document.getElementById('settings-dialog')?.hasAttribute('open'));
            assert.equal(
                await page.evaluate(() => document.getElementById('chat-pane')?.dataset.activeChatId),
                'contact:ALICE001',
                'first Back from Settings should stay in Alice',
            );
            await page.evaluate(() => history.back());
            await page.waitForFunction(() => !document.getElementById('app-view')?.classList.contains('has-open-chat'));

            assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
        } finally {
            await browser.close();
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });
});
