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
    ConversationSummary,
    MediaPayload,
    MessageRecord,
    RuntimeEvent,
    RuntimeStatus,
    SendFileInput,
    ThreemaRuntime,
} from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

interface CapturedFileSend {
    readonly chatId: string;
    readonly fileName: string;
    readonly mediaType: string;
    readonly bytes: Uint8Array;
    readonly caption?: string;
    readonly sendAsFile?: boolean;
}

class DragDropMockRuntime implements ThreemaRuntime {
    public readonly sentFiles: CapturedFileSend[] = [];
    public conversations: ConversationSummary[] = [
        {
            chatId: 'contact:WIN00001',
            type: 'contact',
            displayName: 'Bob',
            unreadCount: 0,
            totalMessageCount: 1,
            pinned: false,
            archived: false,
            isTyping: false,
            lastMessagePreview: 'Hallo',
            lastActivityAt: '2026-12-14T15:00:00.000Z',
        },
        {
            chatId: 'group:uid:readonly',
            type: 'group',
            displayName: 'Archivgruppe',
            unreadCount: 0,
            totalMessageCount: 0,
            pinned: false,
            archived: false,
            isTyping: false,
            isLeft: true,
            lastMessagePreview: '',
            lastActivityAt: '2026-12-14T14:00:00.000Z',
        },
    ];

    public messages: MessageRecord[] = [
        {
            id: '7001',
            chatId: 'contact:WIN00001',
            ordinal: 1,
            kind: 'regular',
            direction: 'inbound',
            sender: { type: 'contact', identity: 'WIN00001', name: 'Bob' },
            text: 'Schick mal die Datei',
            status: { createdAt: '2026-12-14T15:00:00.000Z' },
        },
    ];

    private _nextId = 7100;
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
    public async getMessages(chatId: string, opts: { readonly before?: string; readonly limit: number }): Promise<MessageRecord[]> {
        if (opts.before) return [];
        return this.messages.filter((m) => m.chatId === chatId).slice(-opts.limit);
    }
    public async sendTextMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: String(++this._nextId) };
    }
    public async sendFileMessage(chatId: string, input: SendFileInput): Promise<{ readonly threemaMsgId: string }> {
        const id = String(++this._nextId);
        this.sentFiles.push({
            chatId,
            fileName: input.fileName,
            mediaType: input.mediaType,
            bytes: new Uint8Array(input.bytes),
            caption: input.caption,
            sendAsFile: input.sendAsFile,
        });
        this.messages.push({
            id,
            chatId,
            ordinal: this.messages.length + 1,
            kind: 'regular',
            direction: 'outbound',
            sender: { type: 'self', identity: 'SELF0001', name: 'Alex' },
            text: input.caption,
            file: {
                type: input.mediaType.startsWith('image/') && !input.sendAsFile ? 'image' : 'file',
                name: input.fileName,
                mediaType: input.mediaType,
                sizeInBytes: input.bytes.byteLength,
                syncState: 'synced',
            },
            status: { createdAt: new Date().toISOString(), sentAt: new Date().toISOString() },
        });
        return { threemaMsgId: id };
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
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreimal-dragdrop-'));
    const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
    const webToken = 'webgui-token-dragdrop-secret';
    const auth = new AuthEngine({
        profile: 'alex',
        profileKind: 'personal',
        tokens: [{ id: 'web', scope: 'webgui', tokenSha256Hex: sha256Hex(webToken) }],
    });
    const runtime = new DragDropMockRuntime();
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

describe('File drag-and-drop send flow (Windows Desktop + WebGUI)', () => {
    it('disables Tauri/wry native drag-drop interceptor on the Windows WebView2 chat window', () => {
        const rsPath = path.join(repoRoot, 'desktop', 'src-tauri', 'src', 'webview_win.rs');
        const src = fs.readFileSync(rsPath, 'utf8');
        const fnStart = src.indexOf('pub fn open_chat_window');
        const fnEnd = src.indexOf('pub fn open_settings_window');
        assert.ok(fnStart >= 0 && fnEnd > fnStart, 'open_chat_window function should exist');
        const fnBody = src.slice(fnStart, fnEnd);
        assert.match(
            fnBody,
            /\.disable_drag_drop_handler\(\)/,
            'open_chat_window must call .disable_drag_drop_handler() so WebView2 allows HTML5 file drops on Windows',
        );
    });

    it('stages and sends dragged files in Chromium, infers Windows empty image MIME, and blocks outside drops', async () => {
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
            const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
            page.on('pageerror', (err: Error) => pageErrors.push(err.message));

            await page.goto(base, { waitUntil: 'networkidle' });
            await page.fill('#token-input', h.webToken);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row[data-chat-id="contact:WIN00001"]');

            // 1. Drop while no chat is open: window guard prevents default navigation, nothing staged
            const noChatDrop = await page.evaluate(() => {
                const dt = new DataTransfer();
                dt.items.add(new File(['hello'], 'early.txt', { type: 'text/plain' }));
                const sidebar = document.querySelector('.sidebar')!;
                const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
                sidebar.dispatchEvent(over);
                const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
                sidebar.dispatchEvent(drop);
                return {
                    overPrevented: over.defaultPrevented,
                    dropPrevented: drop.defaultPrevented,
                    attachmentHidden: document.getElementById('attachment-bar')!.hidden,
                };
            });
            assert.equal(noChatDrop.overPrevented, true);
            assert.equal(noChatDrop.dropPrevented, true);
            assert.equal(noChatDrop.attachmentHidden, true);

            // 2. Open writable chat and drag a plain-text (non-file) selection: overlay must stay hidden
            await page.click('.chat-row[data-chat-id="contact:WIN00001"]');
            await page.waitForSelector('.msg-row[data-message-id="7001"]');

            const textDragOverlayHidden = await page.evaluate(() => {
                const dt = new DataTransfer();
                dt.setData('text/plain', 'just text');
                const enter = new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt });
                document.getElementById('chat-pane')!.dispatchEvent(enter);
                return document.getElementById('drop-overlay')!.hidden;
            });
            assert.equal(textDragOverlayHidden, true);

            // 3. Drag a file over chat-pane -> overlay shows, dropEffect='copy', leave hides overlay
            const hoverAndLeave = await page.evaluate(() => {
                const chatPane = document.getElementById('chat-pane')!;
                const overlay = document.getElementById('drop-overlay')!;
                const dt = new DataTransfer();
                dt.items.add(new File(['payload-123'], 'rechnung.pdf', { type: 'application/pdf' }));
                const enter = new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt });
                chatPane.dispatchEvent(enter);
                const visibleOnEnter = !overlay.hidden;
                const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
                chatPane.dispatchEvent(over);
                const overPrevented = over.defaultPrevented;
                const leave = new DragEvent('dragleave', { bubbles: true, cancelable: true, relatedTarget: null });
                chatPane.dispatchEvent(leave);
                return { visibleOnEnter, overPrevented, hiddenAfterLeave: overlay.hidden };
            });
            assert.equal(hoverAndLeave.visibleOnEnter, true);
            assert.equal(hoverAndLeave.overPrevented, true);
            assert.equal(hoverAndLeave.hiddenAfterLeave, true);

            // 4. Drop PDF file onto chat-pane -> staged -> placeholder hints optional caption -> send via composer form -> reaches runtime.sendFileMessage
            const defaultPlaceholder = await page.getAttribute('#composer-input', 'placeholder');
            assert.match(defaultPlaceholder ?? '', /Nachricht schreiben/);
            await page.evaluate(() => {
                const chatPane = document.getElementById('chat-pane')!;
                const dt = new DataTransfer();
                dt.items.add(new File(['PDF-BYTES-OK'], 'rechnung.pdf', { type: 'application/pdf' }));
                chatPane.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
                chatPane.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
                chatPane.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
            });
            await page.waitForSelector('#attachment-bar:not([hidden])');
            assert.equal(await page.textContent('#attachment-name'), 'rechnung.pdf');
            assert.equal(
                await page.getAttribute('#composer-input', 'placeholder'),
                'Optionale Beschreibung (oder Enter zum Senden)…',
            );
            await page.fill('#composer-input', 'Hier die Rechnung');
            await page.click('#send-btn');
            await page.waitForSelector('#attachment-bar', { state: 'hidden' });
            await page.waitForSelector('.msg-row[data-message-id="7101"]');
            assert.equal(await page.getAttribute('#composer-input', 'placeholder'), defaultPlaceholder);

            assert.equal(h.runtime.sentFiles.length, 1);
            assert.equal(h.runtime.sentFiles[0]!.chatId, 'contact:WIN00001');
            assert.equal(h.runtime.sentFiles[0]!.fileName, 'rechnung.pdf');
            assert.equal(h.runtime.sentFiles[0]!.mediaType, 'application/pdf');
            assert.equal(h.runtime.sentFiles[0]!.caption, 'Hier die Rechnung');
            assert.equal(Buffer.from(h.runtime.sentFiles[0]!.bytes).toString('utf8'), 'PDF-BYTES-OK');

            // 5. Windows empty file.type edge case for .webp image: infers image/webp, enables image mode & caption placeholder
            await page.evaluate(() => {
                const chatPane = document.getElementById('chat-pane')!;
                const dt = new DataTransfer();
                dt.items.add(new File([new Uint8Array([0x52, 0x49, 0x46, 0x46])], 'screenshot.webp', { type: '' }));
                chatPane.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
            });
            await page.waitForSelector('#attachment-bar:not([hidden])');
            const infoText = (await page.textContent('#attachment-info')) || '';
            assert.match(infoText, /image\/webp/);
            assert.equal(await page.locator('#attachment-send-as-file-wrap').isHidden(), false);
            assert.equal(
                await page.getAttribute('#composer-input', 'placeholder'),
                'Optionale Bildunterschrift (oder Enter zum Senden)…',
            );
            await page.click('#attachment-clear');
            assert.equal(await page.getAttribute('#composer-input', 'placeholder'), defaultPlaceholder);

            // 6. Read-only chat refuses file drops cleanly
            await page.click('.chat-row[data-chat-id="group:uid:readonly"]');
            const roDrop = await page.evaluate(() => {
                const chatPane = document.getElementById('chat-pane')!;
                const dt = new DataTransfer();
                dt.items.add(new File(['nope'], 'blocked.txt', { type: 'text/plain' }));
                chatPane.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
                const overlayHidden = document.getElementById('drop-overlay')!.hidden;
                chatPane.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
                return {
                    overlayHidden,
                    attachmentHidden: document.getElementById('attachment-bar')!.hidden,
                };
            });
            assert.equal(roDrop.overlayHidden, true);
            assert.equal(roDrop.attachmentHidden, true);

            assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
        } finally {
            await browser.close();
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });
});
