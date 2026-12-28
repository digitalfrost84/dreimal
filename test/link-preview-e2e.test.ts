import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AuthEngine } from '../src/auth.ts';
import { LinkPreviewService } from '../src/link-preview.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import type {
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

class PreviewE2eRuntime implements ThreemaRuntime {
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
            lastMessagePreview: 'Hi',
            lastActivityAt: '2026-12-19T12:00:00.000Z',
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
            lastMessagePreview: 'Hey',
            lastActivityAt: '2026-12-19T11:55:00.000Z',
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
                text: 'Hi',
                status: { createdAt: '2026-12-19T12:00:00.000Z' },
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
                text: 'Hey',
                status: { createdAt: '2026-12-19T11:55:00.000Z' },
            },
        ],
    };

    public sentMessages: Array<{ readonly chatId: string; readonly text: string }> = [];
    private _nextId = 3000;
    private readonly _listeners = new Set<(ev: RuntimeEvent) => void>();

    public getStatus(): RuntimeStatus {
        return { state: 'ready', connected: true, ready: true, pinsLoaded: true, pinCount: 2 };
    }
    public async listConversations(): Promise<ConversationSummary[]> {
        return this.conversations;
    }
    public async getConversation(chatId: string): Promise<ConversationSummary | null> {
        return this.conversations.find((c) => c.chatId === chatId) ?? null;
    }
    public async getMessages(chatId: string, opts: { readonly before?: string; readonly limit: number }): Promise<MessageRecord[]> {
        if (opts.before) return [];
        return (this.messagesByChat[chatId] ?? []).slice(-opts.limit);
    }
    public async sendTextMessage(
        chatId: string,
        input: { readonly text: string; readonly quoteMessageId?: string },
    ): Promise<{ readonly threemaMsgId: string }> {
        const id = String(++this._nextId);
        this.sentMessages.push({ chatId, text: input.text });
        const list = this.messagesByChat[chatId] ?? (this.messagesByChat[chatId] = []);
        list.push({
            id,
            chatId,
            ordinal: list.length + 1,
            kind: 'regular',
            direction: 'outbound',
            sender: { type: 'self', name: 'Me' },
            text: input.text,
            status: { createdAt: new Date().toISOString(), sentAt: new Date().toISOString() },
        });
        return { threemaMsgId: id };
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

describe('Link preview client cache & fast-send E2E', () => {
    it('keeps cached preview on instant paste+Enter in second chat, respects dismiss, and uses bounded grace-wait', async () => {
        const pwPath =
            process.env.PLAYWRIGHT_CORE ||
            path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
        if (!fs.existsSync(pwPath)) return;
        const { chromium } = require(pwPath);

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-link-preview-e2e-'));
        const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
        const webToken = 'link-preview-e2e-token-123456';
        const auth = new AuthEngine({
            profile: 'test',
            profileKind: 'personal',
            tokens: [{ id: 'web', scope: 'webgui', tokenSha256Hex: sha256Hex(webToken) }],
        });
        const runtime = new PreviewE2eRuntime();
        const serverFetchCountByPath: Record<string, number> = {};

        const linkPreview = new LinkPreviewService({
            resolveAddresses: async () => [{ address: '93.184.216.34', family: 4 as const }],
            customFetch: async (url) => {
                serverFetchCountByPath[url.pathname] = (serverFetchCountByPath[url.pathname] ?? 0) + 1;
                if (url.pathname === '/fast-grace') {
                    await new Promise((r) => setTimeout(r, 90));
                } else if (url.pathname === '/slow-warmup') {
                    await new Promise((r) => setTimeout(r, 650));
                }
                return {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8' },
                    body: Buffer.from(
                        `<html><head><meta property="og:title" content="Artikel ${url.pathname}"><meta property="og:site_name" content="TestNews"></head></html>`,
                    ),
                };
            },
        });

        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime,
            linkPreview,
            webDir: path.join(repoRoot, 'web'),
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        });
        const { port } = await server.start();
        const base = `http://127.0.0.1:${port}`;
        const browser = await chromium.launch({ headless: true });
        const pageErrors: string[] = [];

        try {
            const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
            const page = await context.newPage();
            page.on('pageerror', (err: Error) => pageErrors.push(err.message));

            let httpPreviewRequests = 0;
            page.on('request', (req: { url: () => string; method: () => string }) => {
                if (req.method() === 'POST' && req.url().endsWith('/v1/link-preview')) {
                    httpPreviewRequests++;
                }
            });

            await page.goto(base, { waitUntil: 'networkidle' });
            await page.fill('#token-input', webToken);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row[data-chat-id="contact:ALICE001"]');

            // Helper to simulate a real clipboard paste into #composer-input
            const pasteText = async (text: string) => {
                await page.evaluate((value: string) => {
                    const input = document.getElementById('composer-input') as HTMLTextAreaElement;
                    input.focus();
                    const dt = new DataTransfer();
                    dt.setData('text/plain', value);
                    const pasteEvent = new ClipboardEvent('paste', {
                        clipboardData: dt,
                        bubbles: true,
                        cancelable: true,
                    });
                    const allowed = input.dispatchEvent(pasteEvent);
                    if (allowed) {
                        input.value = value;
                        input.dispatchEvent(
                            new InputEvent('input', {
                                inputType: 'insertFromPaste',
                                data: value,
                                bubbles: true,
                            }),
                        );
                    }
                }, text);
            };

            // 1. Chat A: paste URL, wait for preview bar, send
            const sharedUrl = 'https://news.example.com/shared-story';
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:ALICE001"]');
            await pasteText(sharedUrl);
            await page.waitForSelector('#link-preview-bar:not([hidden]):not(.is-loading)');
            assert.equal(httpPreviewRequests, 1);

            await page.press('#composer-input', 'Enter');
            await page.waitForFunction(() => (document.getElementById('composer-input') as HTMLTextAreaElement).value === '');
            await page.waitForTimeout(50);
            assert.equal(runtime.sentMessages.length, 1);
            assert.equal(runtime.sentMessages[0]!.chatId, 'contact:ALICE001');
            assert.match(runtime.sentMessages[0]!.text, /\*Artikel \/shared-story\* \(TestNews\)\nhttps:\/\/news\.example\.com\/shared-story/);

            // 2. Chat B: paste the EXACT same URL and hit Enter IMMEDIATELY (0ms delay)
            // Must hit synchronous client cache -> 0 extra /v1/link-preview HTTP requests AND preview attached!
            await page.click('.chat-row[data-chat-id="contact:BOB00002"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:BOB00002"]');
            await page.evaluate((value: string) => {
                const input = document.getElementById('composer-input') as HTMLTextAreaElement;
                input.focus();
                const dt = new DataTransfer();
                dt.setData('text/plain', value);
                const pasteEvent = new ClipboardEvent('paste', {
                    clipboardData: dt,
                    bubbles: true,
                    cancelable: true,
                });
                const allowed = input.dispatchEvent(pasteEvent);
                if (allowed) {
                    input.value = value;
                    input.dispatchEvent(
                        new InputEvent('input', {
                            inputType: 'insertFromPaste',
                            data: value,
                            bubbles: true,
                        }),
                    );
                }
                // Immediately trigger submit in the very same turn without waiting!
                const form = document.getElementById('composer-form') as HTMLFormElement;
                form.requestSubmit();
            }, sharedUrl);

            await page.waitForFunction(() => (document.getElementById('composer-input') as HTMLTextAreaElement).value === '');
            await page.waitForTimeout(100);
            assert.equal(httpPreviewRequests, 1, 'repeat URL in second chat must use client cache with 0 network calls');
            assert.equal(runtime.sentMessages.length, 2);
            assert.equal(runtime.sentMessages[1]!.chatId, 'contact:BOB00002');
            assert.match(runtime.sentMessages[1]!.text, /\*Artikel \/shared-story\* \(TestNews\)\nhttps:\/\/news\.example\.com\/shared-story/);

            // 3. Explicit dismiss (x button) on a cached URL must NEVER re-attach preview on send
            await pasteText(sharedUrl);
            await page.waitForSelector('#link-preview-bar:not([hidden]):not(.is-loading)');
            await page.click('#link-preview-clear');
            await page.waitForSelector('#link-preview-bar[hidden]', { state: 'attached' });
            await page.press('#composer-input', 'Enter');
            await page.waitForTimeout(100);
            assert.equal(runtime.sentMessages.length, 3);
            assert.equal(runtime.sentMessages[2]!.text, sharedUrl, 'dismissed preview must not be re-attached from cache');

            // 4. Draft restore on chat switch restores cached preview bar with 0 extra HTTP calls
            await pasteText(sharedUrl);
            await page.waitForSelector('#link-preview-bar:not([hidden]):not(.is-loading)');
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:ALICE001"]');
            await page.click('.chat-row[data-chat-id="contact:BOB00002"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:BOB00002"]');
            await page.waitForSelector('#link-preview-bar:not([hidden]):not(.is-loading)');
            assert.equal(httpPreviewRequests, 1, 'draft restore should reuse client cache');
            // Clear Bob's draft before next scenario
            await page.fill('#composer-input', '');

            // 5. Cold URL resolving within 350ms grace window (90ms) + immediate Enter -> preview included!
            const graceUrl = 'https://news.example.com/fast-grace';
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:ALICE001"]');
            await pasteText(graceUrl);
            await page.press('#composer-input', 'Enter');
            await page.waitForTimeout(220);
            assert.equal(runtime.sentMessages.length, 4);
            assert.match(runtime.sentMessages[3]!.text, /\*Artikel \/fast-grace\* \(TestNews\)\nhttps:\/\/news\.example\.com\/fast-grace/);

            // 6. Slow URL (650ms > 350ms grace) + immediate Enter -> sends bare URL promptly,
            //    while decoupled fetch finishes in background so Chat B gets an instant cache hit!
            const slowUrl = 'https://news.example.com/slow-warmup';
            await pasteText(slowUrl);
            await page.press('#composer-input', 'Enter');
            await page.waitForTimeout(450);
            assert.equal(runtime.sentMessages.length, 5);
            assert.equal(runtime.sentMessages[4]!.text, slowUrl, 'slow fetch > grace window must not block send');

            // Wait for background fetch to finish warming the client cache (total ~650ms)
            await page.waitForTimeout(350);
            const requestsBeforeBobSlow = httpPreviewRequests;
            await page.click('.chat-row[data-chat-id="contact:BOB00002"]');
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:BOB00002"]');
            await pasteText(slowUrl);
            await page.waitForSelector('#link-preview-bar:not([hidden]):not(.is-loading)');
            assert.equal(
                httpPreviewRequests,
                requestsBeforeBobSlow,
                'background-warmed slow URL must hit client cache in second chat without re-fetching',
            );

            assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
        } finally {
            await browser.close();
            await server.close();
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
