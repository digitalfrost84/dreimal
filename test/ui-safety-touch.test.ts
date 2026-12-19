import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AuthEngine } from '../src/auth.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import type { ThreemaRuntime } from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, '../web');
const require = createRequire(import.meta.url);

function loadChromium() {
    const pwPath =
        process.env.PLAYWRIGHT_CORE ||
        path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
    const mod = require(pwPath) as {
        chromium: {
            launch(opts?: { headless?: boolean; executablePath?: string }): Promise<{
                newContext(opts?: Record<string, unknown>): Promise<{
                    newPage(): Promise<any>;
                    close(): Promise<void>;
                }>;
                close(): Promise<void>;
            }>;
        };
    };
    return mod.chromium;
}

function createRuntime(): ThreemaRuntime {
    const now = Date.now();
    const convs = [
        {
            chatId: 'contact:ALICE001',
            type: 'contact' as const,
            identity: 'ALICE001',
            displayName: 'Alice',
            unreadCount: 0,
            pinned: false,
            archived: false,
            lastMessagePreview: 'Hallo Alice',
            lastMessageDirection: 'outbound' as const,
            lastMessageStatus: 'read',
            lastActivityAt: new Date(now - 30_000).toISOString(),
            verificationLevel: 'fully-verified',
            hasAvatar: false,
            color: 'teal',
        },
        {
            chatId: 'contact:BOB00002',
            type: 'contact' as const,
            identity: 'BOB00002',
            displayName: 'Bob',
            unreadCount: 0,
            pinned: false,
            archived: false,
            lastMessagePreview: 'Hi Bob',
            lastMessageDirection: 'inbound' as const,
            lastMessageStatus: 'received',
            lastActivityAt: new Date(now - 60_000).toISOString(),
            verificationLevel: 'server',
            hasAvatar: false,
            color: 'indigo',
        },
    ];
    const messagesByChat: Record<string, Array<Record<string, unknown>>> = {
        'contact:ALICE001': [
            {
                id: '101',
                chatId: 'contact:ALICE001',
                direction: 'outbound',
                kind: 'regular',
                text: 'Alte Nachricht zum Bearbeiten',
                status: {
                    state: 'read',
                    createdAt: new Date(now - 30_000).toISOString(),
                    sentAt: new Date(now - 29_000).toISOString(),
                    deliveredAt: new Date(now - 28_000).toISOString(),
                    readAt: new Date(now - 27_000).toISOString(),
                },
            },
        ],
        'contact:BOB00002': [
            {
                id: '201',
                chatId: 'contact:BOB00002',
                direction: 'inbound',
                kind: 'regular',
                text: 'Hallo von Bob',
                status: { state: 'received', createdAt: new Date(now - 60_000).toISOString() },
            },
        ],
    };

    return {
        getStatus: () => ({
            state: 'ready',
            connected: true,
            ready: true,
            pinsLoaded: true,
            pinCount: 1,
            identity: 'ALEX0001',
        }),
        listConversations: async () => convs as never,
        getConversation: async (chatId: string) => (convs.find((c) => c.chatId === chatId) ?? null) as never,
        getMessages: async (chatId: string) => (messagesByChat[chatId] ?? []) as never,
        sendTextMessage: async () => ({ threemaMsgId: `sent-${Date.now()}` }),
        sendFileMessage: async () => ({ threemaMsgId: `file-${Date.now()}` }),
        markRead: async () => undefined,
        getMedia: async () => null,
        onEvent: () => () => undefined,
        close: async () => undefined,
    };
}

describe('UI safety, draft persistence, and touch ergonomics (Chromium E2E)', () => {
    it('persists drafts across reload, preserves draft during edit-switch, validates modals inline, and enforces touch target & non-nested button contracts', async () => {
        const token = 'wave1-ui-invariants-token-12345';
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-wave1-'));
        const meta = new CoreMetaStore(':memory:');
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [{ id: 'gui', scope: 'webgui', tokenSha256Hex: sha256Hex(token) }],
        });
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime: createRuntime(),
            webDir,
            displayName: 'Alex',
        });

        const addr = await server.start();
        const baseUrl = `http://127.0.0.1:${addr.port}`;
        const browser = await loadChromium().launch({
            headless: true,
            ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
        });
        const pageErrors: string[] = [];

        try {
            // --- Desktop checks ---
            const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
            const page = await desktopCtx.newPage();
            page.on('pageerror', (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));

            await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#token-input', { state: 'visible' });
            await page.fill('#token-input', token);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row[data-chat-id="contact:ALICE001"]', { state: 'visible' });

            // 1. Zero nested <button> elements in chat list
            const nestedBtns = await page.evaluate(() => document.querySelectorAll('button button').length);
            assert.equal(nestedBtns, 0, 'DOM must never nest <button> inside <button>');

            // 2. Draft persistence across reload
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('#composer-input', { state: 'visible' });
            await page.fill('#composer-input', 'Mein wichtiger Entwurf');
            await page.reload({ waitUntil: 'domcontentloaded' });
            await page.waitForSelector('.chat-row[data-chat-id="contact:ALICE001"]', { state: 'visible' });
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('.msg-row[data-message-id="101"]', { state: 'visible' });
            assert.equal(await page.inputValue('#composer-input'), 'Mein wichtiger Entwurf', 'draft must survive reload');

            // 3. Switching chats while inline-editing a message must NOT clobber the original saved draft
            await page.hover('.msg-row[data-message-id="101"]');
            await page.click('.msg-row[data-message-id="101"] .msg-hover-btn-more');
            await page.waitForSelector('#msg-context-popover:popover-open');
            await page.click('#msg-context-items button[data-action="edit"]');
            assert.equal(await page.inputValue('#composer-input'), 'Alte Nachricht zum Bearbeiten');
            await page.fill('#composer-input', 'Geaenderte alte Nachricht');
            await page.click('.chat-row[data-chat-id="contact:BOB00002"]');
            await page.waitForSelector('.msg-row[data-message-id="201"]', { state: 'visible' });
            await page.click('.chat-row[data-chat-id="contact:ALICE001"]');
            await page.waitForSelector('.msg-row[data-message-id="101"]', { state: 'visible' });
            assert.equal(
                await page.inputValue('#composer-input'),
                'Mein wichtiger Entwurf',
                'switching chats during inline edit must preserve original draft, not edited message text',
            );

            // 4. Delete confirmation defaults focus to safe Cancel
            await page.hover('.msg-row[data-message-id="101"]');
            await page.click('.msg-row[data-message-id="101"] .msg-hover-btn-more');
            await page.waitForSelector('#msg-context-popover:popover-open');
            await page.click('#msg-context-items button[data-action="delete"]');
            await page.waitForSelector('#msg-delete-dialog[open]');
            assert.equal(
                await page.evaluate(() => document.activeElement?.id),
                'msg-delete-cancel-btn',
                '#msg-delete-dialog must default focus to Abbrechen',
            );
            await page.click('#msg-delete-cancel-btn');

            // 5. Modal inline validation error inside #poll-create-dialog (visible inside modal, focuses invalid input)
            await page.click('#poll-btn');
            await page.waitForSelector('#poll-create-dialog[open]');
            await page.evaluate(() => {
                // Submit bypassing native required bubble to verify JS inline validation
                document.getElementById('poll-create-form')?.dispatchEvent(new Event('submit', { cancelable: true }));
            });
            const pollErr = await page.evaluate(() => ({
                hidden: document.getElementById('poll-create-error')?.hidden,
                text: document.getElementById('poll-create-error')?.textContent?.trim(),
                activeId: document.activeElement?.id,
                ariaInvalid: document.getElementById('poll-question-input')?.getAttribute('aria-invalid'),
            }));
            assert.equal(pollErr.hidden, false, '#poll-create-error must be shown inline inside modal');
            assert.ok((pollErr.text || '').length > 5);
            assert.equal(pollErr.activeId, 'poll-question-input');
            assert.equal(pollErr.ariaInvalid, 'true');
            await page.click('#poll-create-cancel');

            // 6. Logout opens destructive confirmation with safe Cancel focus
            await page.click('#settings-btn');
            await page.waitForSelector('#settings-dialog[open]');
            await page.click('#settings-nav-logout');
            await page.waitForSelector('#chat-confirm-dialog[open]');
            assert.equal(
                await page.evaluate(() => document.activeElement?.id),
                'chat-confirm-cancel',
                'logout confirmation must focus Abbrechen by default',
            );
            await page.click('#chat-confirm-cancel');
            await page.click('#settings-close');
            await desktopCtx.close();

            // --- Mobile touch checks (390x844, coarse pointer) ---
            const mobileCtx = await browser.newContext({
                viewport: { width: 390, height: 844 },
                hasTouch: true,
                isMobile: true,
            });
            const mPage = await mobileCtx.newPage();
            mPage.on('pageerror', (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));

            await mPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await mPage.waitForSelector('#token-input', { state: 'visible' });
            await mPage.fill('#token-input', token);
            await mPage.click('#login-submit');
            await mPage.waitForSelector('.chat-row[data-chat-id="contact:ALICE001"]', { state: 'visible' });

            const rowMenuGeom = await mPage.evaluate(() => {
                const btn = document.querySelector('.chat-row[data-chat-id="contact:ALICE001"] .chat-row-menu-btn') as HTMLElement | null;
                if (!btn) return null;
                const cs = getComputedStyle(btn);
                const r = btn.getBoundingClientRect();
                return { display: cs.display, opacity: cs.opacity, width: r.width, height: r.height };
            });
            assert.ok(rowMenuGeom, '.chat-row-menu-btn must exist on touch');
            assert.notEqual(rowMenuGeom.display, 'none', '.chat-row-menu-btn must remain visible on touch');
            assert.ok(rowMenuGeom.width >= 44 && rowMenuGeom.height >= 44, `row menu touch target ${rowMenuGeom.width}x${rowMenuGeom.height} < 44x44`);

            // Open chat and verify mobile composer buttons are >= 44x44 with + overflow popover
            await mPage.click('.chat-row[data-chat-id="contact:ALICE001"] .chat-row-main');
            await mPage.waitForSelector('#composer-more-btn', { state: 'visible' });

            const composerGeom = await mPage.evaluate(() => {
                const more = document.getElementById('composer-more-btn')!.getBoundingClientRect();
                const send = document.getElementById('send-btn')!.getBoundingClientRect();
                const pillStyle = getComputedStyle(document.querySelector('.composer-pill')!);
                const formStyle = getComputedStyle(document.getElementById('composer-form')!);
                return {
                    moreW: more.width,
                    moreH: more.height,
                    sendW: send.width,
                    sendH: send.height,
                    pillGap: parseFloat(pillStyle.columnGap || pillStyle.gap || '0'),
                    formGap: parseFloat(formStyle.columnGap || formStyle.gap || '0'),
                };
            });
            assert.ok(composerGeom.moreW >= 44 && composerGeom.moreH >= 44, `+ trigger ${composerGeom.moreW}x${composerGeom.moreH} < 44x44`);
            assert.ok(composerGeom.sendW >= 44 && composerGeom.sendH >= 44, `send btn ${composerGeom.sendW}x${composerGeom.sendH} < 44x44`);
            assert.ok(composerGeom.pillGap >= 8, `composer-pill gap ${composerGeom.pillGap} < 8px`);
            assert.ok(composerGeom.formGap >= 8, `composer-form gap ${composerGeom.formGap} < 8px`);

            await mPage.click('#composer-more-btn');
            await mPage.waitForSelector('#composer-more-popover:popover-open');
            const itemHeight = await mPage.evaluate(() =>
                document.querySelector('#composer-more-popover [data-composer-more="poll"]')?.getBoundingClientRect().height ?? 0,
            );
            assert.ok(itemHeight >= 44, `overflow popover item height ${itemHeight} < 44px`);
            await mobileCtx.close();

            assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
        } finally {
            await browser.close();
            await server.close();
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
