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

function createRuntime(): { runtime: ThreemaRuntime; readCalls: string[] } {
    const now = Date.now();
    const readCalls: string[] = [];
    const convs = Array.from({ length: 24 }, (_, idx) => {
        const id = `USER${String(idx + 1).padStart(4, '0')}`;
        return {
            chatId: `contact:${id}`,
            type: 'contact' as const,
            identity: id,
            displayName: idx === 0 ? 'Alpha' : idx === 1 ? 'Beta' : idx === 2 ? 'Gamma' : `Kontakt ${String(idx + 1).padStart(2, '0')}`,
            unreadCount: idx === 1 ? 3 : 0,
            pinned: idx === 0,
            archived: false,
            lastMessagePreview: `Vorschau ${idx + 1}`,
            lastMessageDirection: 'inbound' as const,
            lastMessageStatus: 'received',
            lastActivityAt: new Date(now - idx * 60_000).toISOString(),
            verificationLevel: 'fully-verified',
            hasAvatar: false,
            color: 'teal',
        };
    });

    const alphaMessages = Array.from({ length: 40 }, (_, i) => ({
        id: String(5000 + i),
        chatId: 'contact:USER0001',
        direction: i % 2 === 0 ? 'inbound' : 'outbound',
        kind: 'regular',
        text: `Nachricht Nummer ${i + 1} — genug Text für saubere Scroll-Höhe im Test.`,
        status: {
            state: 'read',
            createdAt: new Date(now - (40 - i) * 60_000).toISOString(),
        },
    }));

    const runtime: ThreemaRuntime = {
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
        getConversationDetails: async (chatId: string) => {
            const c = convs.find((x) => x.chatId === chatId);
            if (!c) return null;
            return {
                chatId: c.chatId,
                type: 'contact',
                identity: c.identity,
                displayName: c.displayName,
                firstName: c.displayName,
                lastName: '',
                pinned: c.pinned,
                archived: c.archived,
                isBlocked: false,
                verificationLevel: 'fully-verified',
                totalMessageCount: 40,
                lastActivityAt: c.lastActivityAt,
            } as never;
        },
        getMessages: async (chatId: string) => (chatId === 'contact:USER0001' ? alphaMessages : []) as never,
        sendTextMessage: async () => ({ threemaMsgId: `sent-${Date.now()}` }),
        sendFileMessage: async () => ({ threemaMsgId: `file-${Date.now()}` }),
        markRead: async (chatId: string) => {
            readCalls.push(chatId);
        },
        lookupContact: async (identity: string) => ({ status: identity === 'JSUF7EHX' ? 'new' : 'invalid' }) as never,
        getMedia: async () => null,
        onEvent: () => () => undefined,
        close: async () => undefined,
    };
    return { runtime, readCalls };
}

describe('Workspace state memory, ARIA keyboard navigation, and focus invariants (Chromium E2E)', () => {
    it('enforces restart^2 Software Memory, overlay stack isolation, ARIA APG contracts, focus preservation, static labels, and Postel ID normalization', async () => {
        const token = 'wave2-ui-invariants-token-12345';
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-wave2-'));
        const meta = new CoreMetaStore(':memory:');
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [{ id: 'gui', scope: 'webgui', tokenSha256Hex: sha256Hex(token) }],
        });
        const { runtime, readCalls } = createRuntime();
        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime,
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
            const ctx = await browser.newContext({ viewport: { width: 1280, height: 760 } });
            const page = await ctx.newPage();
            page.on('pageerror', (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err)));

            await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#token-input', { state: 'visible' });
            await page.fill('#token-input', token);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row[data-chat-id="contact:USER0001"]', { state: 'visible' });

            // 1. ARIA Listbox side-effect-free keyboard navigation (roving tabindex, ArrowDown does NOT mark read)
            await page.focus('.chat-row[data-chat-id="contact:USER0001"] .chat-row-main');
            await page.keyboard.press('ArrowDown');
            const afterArrowDown = await page.evaluate(() => ({
                focusedChat: document.activeElement?.closest('.chat-row')?.getAttribute('data-chat-id'),
                tabIndex0Count: document.querySelectorAll('#chat-list .chat-row-main[tabindex="0"]').length,
                activeChat: document.getElementById('chat-pane')?.getAttribute('data-active-chat-id'),
            }));
            assert.equal(afterArrowDown.focusedChat, 'contact:USER0002', 'ArrowDown moves listbox focus to Beta');
            assert.equal(afterArrowDown.tabIndex0Count, 1, 'listbox must keep exactly one roving tabindex=0');
            assert.equal(afterArrowDown.activeChat, null, 'moving listbox focus must not open chat');
            assert.equal(readCalls.includes('contact:USER0002'), false, 'moving listbox focus must not mark read');

            // 2. Sidebar tablist ArrowRight switches tab + preserves roving tabindex
            await page.focus('#tab-chats');
            await page.keyboard.press('ArrowRight');
            assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-contacts');
            assert.equal(await page.locator('#tab-contacts').getAttribute('aria-selected'), 'true');
            await page.keyboard.press('ArrowLeft');
            assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-chats');

            // 3. Overlay stack isolation: scroll sidebar -> search -> Escape restores exact pre-search scrollTop
            await page.evaluate(() => {
                const sc = document.getElementById('chat-list-scroll')!;
                sc.scrollTop = 320;
                sc.dispatchEvent(new Event('scroll'));
            });
            await page.waitForTimeout(60);
            const preSearchTop = await page.evaluate(() => document.getElementById('chat-list-scroll')!.scrollTop);
            assert.ok(preSearchTop >= 250, `expected scrolled sidebar >=250, got ${preSearchTop}`);

            await page.click('#search-toggle');
            await page.fill('#search-input', 'Gamma');
            await page.waitForTimeout(80);
            await page.press('#search-input', 'Escape');
            await page.waitForTimeout(80);
            const postSearch = await page.evaluate(() => ({
                scrollTop: document.getElementById('chat-list-scroll')!.scrollTop,
                activeTag: document.activeElement?.tagName,
            }));
            assert.ok(Math.abs(postSearch.scrollTop - preSearchTop) <= 8, `overlay stack must restore pre-search scroll (${postSearch.scrollTop} vs ${preSearchTop})`);
            assert.notEqual(postSearch.activeTag, 'BODY', 'Escape from search must restore focus, not drop to body');

            // 4. Open Alpha, scroll message list mid-way, then perform restart^2 (TWO reloads to bare /)
            await page.evaluate(() => {
                const sc = document.getElementById('chat-list-scroll')!;
                sc.scrollTop = 0;
            });
            await page.click('.chat-row[data-chat-id="contact:USER0001"] .chat-row-main');
            await page.waitForSelector('.msg-row[data-message-id="5039"]', { state: 'visible' });
            // Wait for initial loadMessages + bottom-stick to settle before user scrolls upward
            await page.waitForFunction(() => {
                const ms = document.getElementById('messages-scroll');
                return Boolean(ms && ms.scrollHeight > ms.clientHeight + 400 && ms.scrollTop > 400);
            });
            await page.waitForTimeout(100);
            await page.evaluate(() => {
                const ms = document.getElementById('messages-scroll')!;
                ms.scrollTop = Math.round((ms.scrollHeight - ms.clientHeight) * 0.45);
                ms.dispatchEvent(new Event('scroll'));
                const cs = document.getElementById('chat-list-scroll')!;
                cs.scrollTop = 260;
                cs.dispatchEvent(new Event('scroll'));
            });
            await page.waitForTimeout(320);
            const beforeRestart = await page.evaluate(() => {
                const ms = document.getElementById('messages-scroll')!;
                return {
                    msgTop: ms.scrollTop,
                    maxTop: ms.scrollHeight - ms.clientHeight,
                    sideTop: document.getElementById('chat-list-scroll')!.scrollTop,
                };
            });
            assert.ok(
                beforeRestart.maxTop - beforeRestart.msgTop > 200,
                `expected user scrolled well above bottom (${beforeRestart.msgTop} / ${beforeRestart.maxTop})`,
            );

            // First cold boot (bare URL without #chat hash)
            await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:USER0001"]', { state: 'visible' });
            await page.waitForSelector('.msg-row[data-message-id="5039"]');
            await page.waitForTimeout(250);

            // Second cold boot (restart^2 idempotence)
            await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#chat-pane[data-active-chat-id="contact:USER0001"]', { state: 'visible' });
            await page.waitForSelector('.msg-row[data-message-id="5039"]');
            await page.waitForTimeout(250);

            const afterRestart2 = await page.evaluate(() => ({
                activeChat: document.getElementById('chat-pane')?.getAttribute('data-active-chat-id'),
                msgTop: document.getElementById('messages-scroll')!.scrollTop,
                sideTop: document.getElementById('chat-list-scroll')!.scrollTop,
            }));
            assert.equal(afterRestart2.activeChat, 'contact:USER0001', 'restart^2 must restore active chat');
            assert.ok(Math.abs(afterRestart2.msgTop - beforeRestart.msgTop) <= 60, `restart^2 must restore message scroll (${afterRestart2.msgTop} vs ${beforeRestart.msgTop})`);
            assert.ok(Math.abs(afterRestart2.sideTop - beforeRestart.sideTop) <= 20, `restart^2 must restore sidebar scroll (${afterRestart2.sideTop} vs ${beforeRestart.sideTop})`);

            // 5. Radiogroup APG & focus preservation across theme-grid update
            await page.click('#settings-btn');
            await page.waitForSelector('#settings-dialog[open] .theme-card[data-theme-id="threema"]');
            await page.focus('#theme-grid .theme-card[aria-checked="true"]');
            await page.keyboard.press('ArrowRight');
            await page.waitForTimeout(100);
            const afterThemeArrow = await page.evaluate(() => ({
                activeInGrid: Boolean(document.getElementById('theme-grid')?.contains(document.activeElement)),
                checkedId: document.querySelector('#theme-grid .theme-card[aria-checked="true"]')?.getAttribute('data-theme-id'),
                focusedId: document.activeElement?.getAttribute('data-theme-id'),
            }));
            assert.equal(afterThemeArrow.activeInGrid, true, 'focus must stay inside #theme-grid after selection');
            assert.notEqual(afterThemeArrow.checkedId, 'threema', 'ArrowRight must select next theme');
            assert.equal(afterThemeArrow.focusedId, afterThemeArrow.checkedId);
            await page.click('#settings-close');

            // 6. Combobox aria-activedescendant on :emoji autocomplete
            await page.fill('#composer-input', ':fire');
            await page.waitForSelector('#emoji-popover:not([hidden])');
            const comboState = await page.evaluate(() => ({
                expanded: document.getElementById('composer-input')?.getAttribute('aria-expanded'),
                controls: document.getElementById('composer-input')?.getAttribute('aria-controls'),
                activeDesc: document.getElementById('composer-input')?.getAttribute('aria-activedescendant'),
            }));
            assert.equal(comboState.expanded, 'true');
            assert.equal(comboState.controls, 'emoji-popover');
            assert.equal(comboState.activeDesc, 'emoji-opt-0');
            await page.press('#composer-input', 'Escape');

            // 7. Chat context menu uses static-label role="menuitemcheckbox"
            await page.hover('.chat-row[data-chat-id="contact:USER0001"]');
            await page.click('.chat-row[data-chat-id="contact:USER0001"] .chat-row-menu-btn');
            await page.waitForSelector('#chat-context-popover:popover-open');
            const pinItem = await page.evaluate(() => {
                const el = document.querySelector('#chat-context-items [data-chat-action="pin"]');
                return {
                    role: el?.getAttribute('role'),
                    checked: el?.getAttribute('aria-checked'),
                    text: el?.textContent?.trim(),
                };
            });
            assert.equal(pinItem.role, 'menuitemcheckbox');
            assert.equal(pinItem.checked, 'true');
            assert.ok(pinItem.text?.includes('Anheften'), 'pinned item must keep static label "Anheften"');
            await page.keyboard.press('Escape');

            // 8. Chat Info Escape while inline editing exits edit mode without closing outer dialog
            await page.click('#chat-header-info-btn');
            await page.waitForSelector('#chat-info-dialog[open]');
            await page.click('#chat-info-edit-btn');
            await page.waitForSelector('#chat-info-edit-form');
            await page.keyboard.press('Escape');
            await page.waitForTimeout(80);
            const afterEditEsc = await page.evaluate(() => ({
                dialogOpen: document.getElementById('chat-info-dialog')?.hasAttribute('open'),
                editFormCount: document.querySelectorAll('#chat-info-edit-form').length,
            }));
            assert.equal(afterEditEsc.dialogOpen, true, 'Escape during inline edit must keep #chat-info-dialog open');
            assert.equal(afterEditEsc.editFormCount, 0, 'Escape during inline edit must exit edit mode');
            await page.click('#chat-info-close');

            // 9. Postel's Law: pasting https://threema.id/jsuf-7ehx normalizes to JSUF7EHX
            await page.click('#new-chat-btn');
            await page.waitForSelector('#new-chat-dialog[open]');
            await page.fill('#new-contact-id', ' https://threema.id/jsuf-7ehx ');
            await page.click('#new-contact-lookup-btn');
            await page.waitForFunction(() =>
                (document.getElementById('new-contact-status')?.textContent || '').includes('gefunden'),
            );
            assert.equal(await page.inputValue('#new-contact-id'), 'JSUF7EHX');
            await page.click('#new-chat-close');

            await ctx.close();
            assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
        } finally {
            await browser.close();
            await server.close();
            meta.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
