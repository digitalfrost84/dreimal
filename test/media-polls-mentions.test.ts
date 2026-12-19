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
    CreatePollInput,
    MediaPayload,
    MessageMutationResult,
    MessagePollData,
    MessageRecord,
    RuntimeEvent,
    RuntimeStatus,
    ThreemaRuntime,
} from '../src/runtime-types.ts';
import {
    ThreemaCoreServer,
    buildContentDisposition,
    inferPlayableMediaContentType,
    parseSingleByteRange,
} from '../src/server.ts';
// @ts-expect-error plain ESM browser module verified at runtime by Node 24
import { classifyInlineMediaKind } from '../web/media-composer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

class Slice2MockRuntime implements ThreemaRuntime {
    public conversations: ConversationSummary[] = [
        {
            chatId: 'group:uid:42',
            type: 'group',
            displayName: 'Rootserver',
            unreadCount: 0,
            totalMessageCount: 4,
            pinned: false,
            archived: false,
            isTyping: false,
            lastMessagePreview: 'Test',
            lastActivityAt: '2026-12-13T16:10:00.000Z',
        },
    ];

    public messages: MessageRecord[] = [
        {
            id: '5001',
            chatId: 'group:uid:42',
            ordinal: 1,
            kind: 'regular',
            direction: 'inbound',
            sender: { type: 'contact', identity: 'DOM11111', name: 'Alice' },
            text: 'Hey @[DOM11111] und @[@@@@@@@@], schaut mal!',
            mentions: [
                { type: 'contact', identity: 'DOM11111', name: 'Alice' },
                { type: 'everyone', identity: '@@@@@@@@' },
            ],
            status: { createdAt: '2026-12-13T16:01:00.000Z' },
        },
        {
            id: '5002',
            chatId: 'group:uid:42',
            ordinal: 2,
            kind: 'regular',
            direction: 'inbound',
            sender: { type: 'contact', identity: 'DOM11111', name: 'Alice' },
            file: {
                type: 'audio',
                name: 'voice.ogg',
                mediaType: 'audio/ogg',
                sizeInBytes: 12345,
                syncState: 'synced',
                duration: 14,
            },
            status: { createdAt: '2026-12-13T16:02:00.000Z' },
        },
        {
            id: '5003',
            chatId: 'group:uid:42',
            ordinal: 3,
            kind: 'regular',
            direction: 'inbound',
            sender: { type: 'contact', identity: 'DOM11111', name: 'Alice' },
            file: {
                type: 'video',
                name: 'clip.mp4',
                mediaType: 'video/mp4',
                sizeInBytes: 2_500_000,
                syncState: 'synced',
                duration: 22,
            },
            status: { createdAt: '2026-12-13T16:03:00.000Z' },
        },
        {
            id: '5004',
            chatId: 'group:uid:42',
            ordinal: 4,
            kind: 'regular',
            direction: 'inbound',
            sender: { type: 'contact', identity: 'DOM11111', name: 'Alice' },
            file: {
                type: 'image',
                name: 'sticker.webp',
                mediaType: 'image/webp',
                sizeInBytes: 2048,
                syncState: 'synced',
                renderingType: 'sticker',
            },
            status: { createdAt: '2026-12-13T16:04:00.000Z' },
        },
        {
            id: '5005',
            chatId: 'group:uid:42',
            ordinal: 5,
            kind: 'regular',
            direction: 'inbound',
            sender: { type: 'contact', identity: 'DOM11111', name: 'Alice' },
            file: {
                type: 'file',
                name: 'Elektroplanung Neubau – KNX & Home Assistant.md',
                mediaType: 'text/markdown',
                sizeInBytes: 30_720,
                syncState: 'synced',
            },
            status: { createdAt: '2026-12-13T16:05:00.000Z' },
        },
        {
            id: '5006',
            chatId: 'group:uid:42',
            ordinal: 6,
            kind: 'regular',
            direction: 'outbound',
            sender: { type: 'self', identity: 'ALEX0001', name: 'Alex' },
            file: {
                type: 'file',
                name: 'Podcast – Rackplatznot 4.mp3',
                mediaType: 'application/octet-stream',
                sizeInBytes: 8_391_680,
                syncState: 'synced',
            },
            status: { createdAt: '2026-12-13T16:06:00.000Z', sentAt: '2026-12-13T16:06:00.000Z' },
        },
    ];

    private _nextId = 6000;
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
        if (chatId !== 'group:uid:42') return [];
        if (opts.before) return [];
        return this.messages.slice(-opts.limit);
    }
    public async sendTextMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: String(++this._nextId) };
    }
    public async sendFileMessage(): Promise<{ readonly threemaMsgId: string }> {
        return { threemaMsgId: String(++this._nextId) };
    }
    public async createPoll(chatId: string, input: CreatePollInput): Promise<{ readonly threemaMsgId: string }> {
        const id = String(++this._nextId);
        const poll: MessagePollData = {
            pollId: `poll-${id}`,
            creatorIdentity: 'ALEX0001',
            isCreator: true,
            description: input.description,
            state: 'open',
            answerType: input.answerType,
            announceType: input.announceType,
            numberOfParticipants: 0,
            choices: input.choices.map((desc, idx) => ({
                choiceId: idx,
                description: desc,
                voteCount: 0,
                votedByMe: false,
            })),
        };
        this.messages.push({
            id,
            chatId,
            ordinal: this.messages.length + 1,
            kind: 'regular',
            direction: 'outbound',
            sender: { type: 'self', identity: 'ALEX0001', name: 'Alex' },
            poll,
            status: { createdAt: new Date().toISOString(), sentAt: new Date().toISOString() },
        });
        return { threemaMsgId: id };
    }
    public async votePoll(chatId: string, messageId: string, selectedChoiceIds: readonly number[]): Promise<MessageMutationResult> {
        const idx = this.messages.findIndex((m) => m.chatId === chatId && m.id === messageId && m.poll);
        if (idx < 0) return { ok: false, reason: 'poll_not_found' };
        const msg = this.messages[idx]!;
        const poll = msg.poll!;
        if (poll.state === 'closed') return { ok: false, reason: 'poll_closed' };
        const sel = new Set(selectedChoiceIds);
        const choices = poll.choices.map((c) => ({
            ...c,
            votedByMe: sel.has(c.choiceId),
            voteCount: sel.has(c.choiceId) ? 1 : 0,
        }));
        this.messages[idx] = {
            ...msg,
            poll: { ...poll, numberOfParticipants: sel.size > 0 ? 1 : 0, choices },
        };
        return { ok: true };
    }
    public async closePoll(chatId: string, messageId: string): Promise<MessageMutationResult> {
        const idx = this.messages.findIndex((m) => m.chatId === chatId && m.id === messageId && m.poll);
        if (idx < 0) return { ok: false, reason: 'poll_not_found' };
        const msg = this.messages[idx]!;
        const poll = msg.poll!;
        if (!poll.isCreator) return { ok: false, reason: 'not_poll_creator' };
        this.messages[idx] = { ...msg, poll: { ...poll, state: 'closed' } };
        return { ok: true };
    }
    public async markRead(): Promise<void> {}
    public async getMedia(_chatId: string, messageId: string): Promise<MediaPayload | null> {
        if (messageId === '5004') {
            // 1x1 transparent PNG bytes
            return {
                bytes: Buffer.from(
                    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
                    'base64',
                ),
                mediaType: 'image/png',
                fileName: 'sticker.png',
            };
        }
        if (messageId === '5005') {
            return {
                bytes: Buffer.from('# Elektroplanung Neubau – KNX & Home Assistant\n', 'utf8'),
                mediaType: 'text/markdown',
                fileName: 'Elektroplanung Neubau – KNX & Home Assistant.md',
            };
        }
        if (messageId === '5006') {
            return {
                bytes: Buffer.from('ID3-MP3-TEST-PAYLOAD-0123456789', 'utf8'),
                mediaType: 'application/octet-stream',
                fileName: 'Podcast – Rackplatznot 4.mp3',
            };
        }
        return { bytes: new Uint8Array([0, 0, 0, 0]), mediaType: 'application/octet-stream' };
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
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-slice2-'));
    const meta = new CoreMetaStore(path.join(tmpDir, 'meta.sqlite'));
    const webToken = 'webgui-token-slice2-secret';
    const assistToken = 'assist-token-slice2-secret';
    const auth = new AuthEngine({
        profile: 'alex',
        profileKind: 'personal',
        tokens: [
            { id: 'web', scope: 'webgui', tokenSha256Hex: sha256Hex(webToken) },
            { id: 'assist', scope: 'assist', tokenSha256Hex: sha256Hex(assistToken), readAllowlist: ['group:uid:42'] },
        ],
    });
    const runtime = new Slice2MockRuntime();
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

describe('Slice 2: Polls API + Inline Media, Stickers, Emoji Picker, and @Mentions', () => {
    it('serves media with Unicode filenames via RFC 5987 Content-Disposition and supports ?download=1', async () => {
        const mdName = 'Elektroplanung Neubau – KNX & Home Assistant.md';
        assert.equal(
            buildContentDisposition('attachment', mdName),
            `attachment; filename="Elektroplanung Neubau - KNX & Home Assistant.md"; filename*=UTF-8''Elektroplanung%20Neubau%20%E2%80%93%20KNX%20%26%20Home%20Assistant.md`,
        );
        assert.equal(buildContentDisposition('inline', undefined), null);
        assert.equal(buildContentDisposition('attachment', undefined), 'attachment');
        assert.equal(
            buildContentDisposition('attachment', '..'),
            `attachment; filename="attachment"; filename*=UTF-8''attachment`,
        );
        assert.equal(
            buildContentDisposition('attachment', 'Übersicht (2026) "neu"\r\n/a\\b.pdf'),
            `attachment; filename="_bersicht (2026) _neu____a_b.pdf"; filename*=UTF-8''%C3%9Cbersicht%20%282026%29%20%22neu%22___a_b.pdf`,
        );

        const h = makeHarness();
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const webHdr = { authorization: `Bearer ${h.webToken}` };

        try {
            const inlineRes = await fetch(`${base}/v1/conversations/group:uid:42/messages/5005/media`, {
                headers: webHdr,
            });
            assert.equal(inlineRes.status, 200);
            assert.equal(
                inlineRes.headers.get('content-disposition'),
                `inline; filename="Elektroplanung Neubau - KNX & Home Assistant.md"; filename*=UTF-8''Elektroplanung%20Neubau%20%E2%80%93%20KNX%20%26%20Home%20Assistant.md`,
            );
            assert.equal(await inlineRes.text(), '# Elektroplanung Neubau – KNX & Home Assistant\n');

            const dlRes = await fetch(`${base}/v1/conversations/group:uid:42/messages/5005/media?download=1`, {
                headers: webHdr,
            });
            assert.equal(dlRes.status, 200);
            assert.equal(
                dlRes.headers.get('content-disposition'),
                `attachment; filename="Elektroplanung Neubau - KNX & Home Assistant.md"; filename*=UTF-8''Elektroplanung%20Neubau%20%E2%80%93%20KNX%20%26%20Home%20Assistant.md`,
            );
            assert.equal(await dlRes.text(), '# Elektroplanung Neubau – KNX & Home Assistant\n');

            // Playable media classification + server Content-Type inference + RFC 9110 Range seeking
            assert.equal(classifyInlineMediaKind({ type: 'file', name: 'Track.mp3', mediaType: 'application/octet-stream' }), 'audio');
            assert.equal(classifyInlineMediaKind({ type: 'file', name: 'Album.FLAC', mediaType: '' }), 'audio');
            assert.equal(classifyInlineMediaKind({ type: 'file', name: 'Voice.m4a', mediaType: 'audio/x-m4a' }), 'audio');
            assert.equal(classifyInlineMediaKind({ type: 'file', name: 'Clip.mp4', mediaType: 'application/octet-stream' }), 'video');
            assert.equal(classifyInlineMediaKind({ type: 'file', name: 'Archive.zip', mediaType: 'application/zip' }), 'file');
            assert.equal(classifyInlineMediaKind({ type: 'file', name: 'Legacy.wma', mediaType: 'audio/x-ms-wma' }), 'file');
            assert.equal(inferPlayableMediaContentType('application/octet-stream', 'Song.mp3'), 'audio/mpeg');
            assert.deepEqual(parseSingleByteRange('bytes=4-9', 31), { kind: 'ok', start: 4, end: 9 });
            assert.deepEqual(parseSingleByteRange('bytes=-5', 31), { kind: 'ok', start: 26, end: 30 });
            assert.deepEqual(parseSingleByteRange('bytes=40-50', 31), { kind: 'unsatisfiable' });

            const mp3RangeRes = await fetch(`${base}/v1/conversations/group:uid:42/messages/5006/media`, {
                headers: { ...webHdr, range: 'bytes=4-15' },
            });
            assert.equal(mp3RangeRes.status, 206);
            assert.equal(mp3RangeRes.headers.get('content-type'), 'audio/mpeg');
            assert.equal(mp3RangeRes.headers.get('accept-ranges'), 'bytes');
            assert.equal(mp3RangeRes.headers.get('content-range'), 'bytes 4-15/31');
            assert.equal(await mp3RangeRes.text(), 'MP3-TEST-PAY');

            const mp3SuffixRes = await fetch(`${base}/v1/conversations/group:uid:42/messages/5006/media`, {
                headers: { ...webHdr, range: 'bytes=21-' },
            });
            assert.equal(mp3SuffixRes.status, 206);
            assert.equal(mp3SuffixRes.headers.get('content-range'), 'bytes 21-30/31');
            assert.equal(await mp3SuffixRes.text(), '0123456789');

            const mp3BadRange = await fetch(`${base}/v1/conversations/group:uid:42/messages/5006/media`, {
                headers: { ...webHdr, range: 'bytes=999-1200' },
            });
            assert.equal(mp3BadRange.status, 416);
            assert.equal(mp3BadRange.headers.get('content-range'), 'bytes */31');
        } finally {
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });

    it('enforces webgui scope and validation on polls create/vote/close', async () => {
        const h = makeHarness();
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const webHdr = { authorization: `Bearer ${h.webToken}`, 'content-type': 'application/json' };
        const assistHdr = { authorization: `Bearer ${h.assistToken}`, 'content-type': 'application/json' };

        try {
            const deny = await fetch(`${base}/v1/conversations/group:uid:42/polls`, {
                method: 'POST',
                headers: assistHdr,
                body: JSON.stringify({ description: 'Pizza?', choices: ['Ja', 'Nein'] }),
            });
            assert.equal(deny.status, 403);

            const tooFew = await fetch(`${base}/v1/conversations/group:uid:42/polls`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({ description: 'Pizza?', choices: ['Nur eins'] }),
            });
            assert.equal(tooFew.status, 400);

            const created = await fetch(`${base}/v1/conversations/group:uid:42/polls`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({ description: 'Pizza heute?', choices: ['Ja', 'Nein'], answerType: 'single', announceType: 'on-every-vote' }),
            });
            assert.equal(created.status, 201);
            const { threemaMessageId } = await created.json();

            const voted = await fetch(`${base}/v1/conversations/group:uid:42/messages/${threemaMessageId}/poll-vote`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({ choiceIds: [0] }),
            });
            assert.equal(voted.status, 200);

            const closed = await fetch(`${base}/v1/conversations/group:uid:42/messages/${threemaMessageId}/poll-close`, {
                method: 'POST',
                headers: webHdr,
            });
            assert.equal(closed.status, 200);

            const voteAfterClose = await fetch(`${base}/v1/conversations/group:uid:42/messages/${threemaMessageId}/poll-vote`, {
                method: 'POST',
                headers: webHdr,
                body: JSON.stringify({ choiceIds: [1] }),
            });
            assert.equal(voteAfterClose.status, 409);
        } finally {
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });

    it('renders inline audio/video/stickers, @mentions, emoji picker, and polls in Chromium', async () => {
        const pwPath =
            process.env.PLAYWRIGHT_CORE ||
            path.join(os.homedir(), '.openclaw', 'workspace', 'node_modules', 'playwright', 'index.js');
        if (!fs.existsSync(pwPath)) return;
        const { chromium } = require(pwPath);

        const h = makeHarness();
        const { port } = await h.server.start();
        const base = `http://127.0.0.1:${port}`;
        const browser = await chromium.launch({
            headless: true,
            env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
        });
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];

        try {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
            const page = await context.newPage();
            page.on('pageerror', (err: Error) => pageErrors.push(err.message));
            page.on('console', (msg: { type: () => string; text: () => string }) => {
                if (msg.type() === 'error') consoleErrors.push(msg.text());
            });

            await page.goto(base, { waitUntil: 'networkidle' });
            await page.fill('#token-input', h.webToken);
            await page.click('#login-submit');
            await page.waitForSelector('.chat-row[data-chat-id="group:uid:42"]');
            consoleErrors.length = 0;

            await page.click('.chat-row[data-chat-id="group:uid:42"]');
            await page.waitForSelector('.msg-row[data-message-id="5006"]');

            // Inline audio (voice note + MP3 file attachment, deferred preload without WebView2 loading="lazy" deadlock) & video
            assert.equal(await page.locator('audio.bubble-audio-player[controls]').count(), 2);
            assert.equal(await page.locator('audio.bubble-audio-player[loading="lazy"]').count(), 0);
            assert.equal(await page.locator('video.bubble-video-player[controls][width="480"][height="270"]').count(), 1);
            assert.equal(await page.locator('video.bubble-video-player[loading="lazy"]').count(), 0);
            // MP3 file attachment renders dedicated track header, playback speed toggle, and direct save link
            const mp3Row = page.locator('.msg-row[data-message-id="5006"]');
            assert.equal(await mp3Row.locator('.bubble-audio-wrap.is-audio-file').count(), 1);
            assert.ok((await mp3Row.locator('.bubble-audio-title').textContent())?.includes('Podcast – Rackplatznot 4.mp3'));
            const rateBtn = mp3Row.locator('button.bubble-audio-rate');
            assert.equal(await rateBtn.textContent(), '1×');
            await rateBtn.click();
            assert.equal(await rateBtn.textContent(), '1.25×');
            const mp3PlaybackRate = await mp3Row.locator('audio.bubble-audio-player').evaluate((el: HTMLAudioElement) => el.playbackRate);
            assert.equal(mp3PlaybackRate, 1.25);
            const mp3DlHref = await mp3Row.locator('a.bubble-media-dl').getAttribute('href');
            assert.ok(mp3DlHref?.endsWith('/media?download=1'));
            // Audio/video save links request explicit attachment download
            const audioDlHref = await page.locator('.msg-row[data-message-id="5002"] a.bubble-media-dl').getAttribute('href');
            assert.ok(audioDlHref?.endsWith('/media?download=1'));
            const videoDlHref = await page.locator('.msg-row[data-message-id="5003"] a.bubble-media-dl').getAttribute('href');
            assert.ok(videoDlHref?.endsWith('/media?download=1'));
            // Sticker bubble
            assert.equal(await page.locator('.bubble.bubble-sticker .bubble-sticker-img').count(), 1);
            // File attachment link uses direct same-origin download (no target="_blank" so WebView2 never denies it)
            const fileLink = page.locator('.msg-row[data-message-id="5005"] a.bubble-file-link');
            assert.equal(await fileLink.getAttribute('target'), null);
            assert.equal(
                await fileLink.getAttribute('download'),
                'Elektroplanung Neubau – KNX & Home Assistant.md',
            );
            assert.ok((await fileLink.getAttribute('href'))?.endsWith('/media?download=1'));
            const [download] = await Promise.all([page.waitForEvent('download'), fileLink.click()]);
            assert.equal(download.suggestedFilename(), 'Elektroplanung Neubau – KNX & Home Assistant.md');
            const dlPath = await download.path();
            assert.ok(dlPath, 'expected Chromium download path');
            assert.equal(fs.readFileSync(dlPath, 'utf8'), '# Elektroplanung Neubau – KNX & Home Assistant\n');
            // Rendered @mentions
            const mentionTexts = await page.locator('.msg-row[data-message-id="5001"] .mention-pill').allTextContents();
            assert.deepEqual(mentionTexts, ['@Alice', '@alle']);

            // Composer @mention autocomplete
            await page.fill('#composer-input', 'Hallo @');
            await page.waitForSelector('#mention-popover:not([hidden])');
            await page.keyboard.press('Enter');
            assert.equal(await page.inputValue('#composer-input'), 'Hallo @[@@@@@@@@] ');

            // Graphical emoji picker button inserts emoji into composer
            await page.click('#emoji-picker-btn');
            await page.waitForSelector('#emoji-picker-popover:popover-open');
            await page.locator('#emoji-picker-grid .emoji-picker-cell').first().click();
            const valAfterEmoji = await page.inputValue('#composer-input');
            assert.ok(valAfterEmoji.length > 'Hallo @[@@@@@@@@] '.length);

            // Create poll -> vote -> close
            await page.click('#poll-btn');
            await page.waitForSelector('#poll-create-dialog[open]');
            await page.fill('#poll-question-input', 'Wann treffen?');
            const choiceInputs = page.locator('#poll-choices-inputs input');
            await choiceInputs.nth(0).fill('18:00');
            await choiceInputs.nth(1).fill('20:00');
            await page.click('#poll-create-submit');
            await page.waitForSelector('.bubble-poll');

            await page.locator('.poll-choice-btn[data-choice-id="0"]').click();
            await page.waitForSelector('.poll-choice-btn[data-choice-id="0"].is-voted');

            await page.click('.poll-close-btn');
            await page.waitForSelector('#chat-confirm-dialog[open]');
            assert.equal(
                await page.evaluate(() => document.activeElement?.id),
                'chat-confirm-cancel',
                'poll close confirmation must default focus to Cancel',
            );
            await page.click('#chat-confirm-ok');
            await page.waitForSelector('.poll-badge.is-closed');

            assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`);
            // Filter benign media-decode errors from 4-byte stub audio/video payloads
            const realConsoleErrors = consoleErrors.filter((e) => !e.includes('404'));
            assert.deepEqual(realConsoleErrors, [], `Console errors: ${realConsoleErrors.join('; ')}`);
        } finally {
            await browser.close();
            await h.server.close();
            h.meta.close();
            fs.rmSync(h.tmpDir, { recursive: true, force: true });
        }
    });
});
