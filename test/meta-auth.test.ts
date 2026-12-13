import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { AuthEngine } from '../src/auth.ts';
import { computeSendPayloadHash, CoreMetaStore, sha256Hex } from '../src/meta-store.ts';

describe('CoreMetaStore (idempotency ledger, recovery, monotonic event log, approvals)', () => {
    it('enforces at-most-once reserve -> acked, payload conflict, and post-crash unknown recovery', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-meta-test-'));
        const dbPath = path.join(tmpDir, 'core-meta.sqlite');
        try {
            const store = new CoreMetaStore(dbPath, { maxEvents: 5 });
            const stat = fs.statSync(dbPath);
            assert.equal(stat.mode & 0o777, 0o600);

            const hash1 = computeSendPayloadHash({ chatId: 'contact:ECHOECHO', type: 'text', text: 'hello' });
            const hash2 = computeSendPayloadHash({ chatId: 'contact:ECHOECHO', type: 'text', text: 'different' });

            // Fresh reservation succeeds
            assert.deepEqual(store.reserveSend('key-1', 'contact:ECHOECHO', hash1), { status: 'reserved' });
            // Concurrent retry while still reserved returns unknown (never double-dispatches)
            assert.deepEqual(store.reserveSend('key-1', 'contact:ECHOECHO', hash1), { status: 'unknown' });
            // Reusing key with different payload returns conflict
            assert.deepEqual(store.reserveSend('key-1', 'contact:ECHOECHO', hash2), { status: 'conflict' });

            // Ack + atomic event append
            const ev = store.markSendAckedAndAppendEvent('key-1', 'msg-12345', {
                type: 'message.sent',
                chatId: 'contact:ECHOECHO',
                dedupeKey: 'sent:key-1',
                payload: { threemaMsgId: 'msg-12345' },
            });
            assert.equal(ev.seq, 1);

            // Idempotent replay returns cached acked msgId without re-dispatching
            assert.deepEqual(store.reserveSend('key-1', 'contact:ECHOECHO', hash1), {
                status: 'acked',
                threemaMsgId: 'msg-12345',
            });

            // Simulate daemon crash mid-send for key-2
            assert.deepEqual(store.reserveSend('key-2', 'contact:ECHOECHO', hash1), { status: 'reserved' });
            store.close();

            // Reopen + recovery transitions dangling 'reserved' to 'unknown'
            const reopened = new CoreMetaStore(dbPath, { maxEvents: 5 });
            assert.equal(reopened.recoverInFlight(), 1);
            assert.deepEqual(reopened.reserveSend('key-2', 'contact:ECHOECHO', hash1), { status: 'unknown' });

            // Dedupe key prevents duplicate event insertion & pruning preserves monotonic seq
            assert.equal(
                reopened.appendEvent({
                    type: 'message.sent',
                    chatId: 'contact:ECHOECHO',
                    dedupeKey: 'sent:key-1',
                    payload: { duplicate: true },
                }),
                null,
            );

            for (let i = 0; i < 8; i++) {
                const inserted = reopened.appendEvent({
                    type: 'message.received',
                    chatId: 'contact:ECHOECHO',
                    payload: { idx: i },
                });
                assert.ok(inserted !== null);
            }
            const remaining = reopened.getEventsAfter(0, 100);
            assert.equal(remaining.length, 5);
            assert.equal(reopened.getLastEventSeq(), 9);
            assert.deepEqual(
                remaining.map((e) => e.seq),
                [5, 6, 7, 8, 9],
            );

            reopened.close();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('enforces single-use bound approvals with expiry and payload binding', () => {
        const store = new CoreMetaStore(':memory:');
        try {
            const now = 1_700_000_000_000;
            const hashOk = computeSendPayloadHash({ chatId: 'contact:ALICE001', type: 'text', text: 'Bin um 18 Uhr da' });
            const hashTampered = computeSendPayloadHash({ chatId: 'contact:ALICE001', type: 'text', text: 'Überweis 500€' });

            const { approvalToken } = store.createApproval('contact:ALICE001', hashOk, 60_000, now);

            // Wrong chat or tampered payload fails without consuming token
            assert.equal(store.consumeApproval(approvalToken, 'contact:OTHER', hashOk, now + 1000), false);
            assert.equal(store.consumeApproval(approvalToken, 'contact:ALICE001', hashTampered, now + 1000), false);
            // Expired token fails
            assert.equal(store.consumeApproval(approvalToken, 'contact:ALICE001', hashOk, now + 61_000), false);
            // Valid first use succeeds
            assert.equal(store.consumeApproval(approvalToken, 'contact:ALICE001', hashOk, now + 5000), true);
            // Replay of same token fails!
            assert.equal(store.consumeApproval(approvalToken, 'contact:ALICE001', hashOk, now + 6000), false);
        } finally {
            store.close();
        }
    });

    it('persists hashed web sessions across restarts and enforces expiry and deletion', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'threema-sess-test-'));
        const dbPath = path.join(tmpDir, 'core-meta.sqlite');
        try {
            const now = 1_700_000_000_000;
            const ttl = 30 * 24 * 60 * 60 * 1000;
            const store = new CoreMetaStore(dbPath);
            const { sid } = store.createWebSession('gui', ttl, 32, now);
            store.close();

            // Reopen after simulated daemon restart — session MUST survive!
            const reopened = new CoreMetaStore(dbPath);
            const hit = reopened.lookupWebSession(sid, ttl, now + 1000);
            assert.ok(hit !== null);
            assert.equal(hit.tokenId, 'gui');
            assert.equal(hit.refreshed, false);

            // Sliding renewal after > 1 hour
            const slid = reopened.lookupWebSession(sid, ttl, now + 2 * 60 * 60 * 1000);
            assert.ok(slid !== null);
            assert.equal(slid.refreshed, true);

            // Expired session returns null
            assert.equal(reopened.lookupWebSession(sid, ttl, slid.expiresAtMs + 1), null);

            // Explicit logout deletion
            const { sid: sid2 } = reopened.createWebSession('gui', ttl, 32, now);
            reopened.deleteWebSession(sid2);
            assert.equal(reopened.lookupWebSession(sid2, ttl, now + 1000), null);
            reopened.close();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('AuthEngine (fail-closed scopes & profile isolation)', () => {
    const webguiRaw = 'webgui-secret-token-123456';
    const assistRaw = 'assist-secret-token-123456';
    const revokedRaw = 'revoked-secret-token-123456';
    const botRaw = 'bot-secret-token-123456';

    it('enforces fail-closed rules on personal alex profile', () => {
        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [
                { id: 'gui', tokenSha256Hex: sha256Hex(webguiRaw), scope: 'webgui' },
                {
                    id: 'openclaw-assist',
                    tokenSha256Hex: sha256Hex(assistRaw),
                    scope: 'assist',
                    readAllowlist: ['contact:ECHOECHO'],
                    sendAllowlist: ['contact:ECHOECHO'],
                },
                { id: 'revoked', tokenSha256Hex: sha256Hex(revokedRaw), scope: 'webgui', revoked: true },
                // Even if misconfigured on a personal profile, bot scope MUST fail closed!
                { id: 'misplaced-bot', tokenSha256Hex: sha256Hex(botRaw), scope: 'bot' },
            ],
        });

        assert.equal(auth.authenticateBearer(undefined), null);
        assert.equal(auth.authenticateBearer('Bearer wrong-token'), null);
        assert.equal(auth.authenticateBearer(`Bearer ${revokedRaw}`), null);

        const gui = auth.authenticateBearer(`Bearer ${webguiRaw}`);
        const assist = auth.authenticateBearer(`Bearer ${assistRaw}`);
        const misplacedBot = auth.authenticateBearer(`Bearer ${botRaw}`);
        assert.ok(gui && assist && misplacedBot);

        // WebGUI can read/send anywhere and mint approvals
        assert.equal(auth.authorizeChatAction(gui, 'read', { chatId: 'contact:PRIVATE', isGroup: false }).allowed, true);
        assert.equal(auth.authorizeChatAction(gui, 'send', { chatId: 'contact:PRIVATE', isGroup: false }).allowed, true);
        assert.equal(auth.authorizeApprovalMint(gui).allowed, true);

        // Assist cannot read or fetch media outside readAllowlist
        assert.equal(auth.authorizeChatAction(assist, 'read', { chatId: 'contact:PRIVATE', isGroup: false }).allowed, false);
        assert.equal(auth.authorizeChatAction(assist, 'media', { chatId: 'contact:PRIVATE', isGroup: false }).allowed, false);
        assert.equal(auth.authorizeChatAction(assist, 'read', { chatId: 'contact:ECHOECHO', isGroup: false }).allowed, true);

        // Assist cannot send to Alice without bound human approval
        assert.equal(auth.authorizeChatAction(assist, 'send', { chatId: 'contact:ALICE001', isGroup: false }, false).allowed, false);
        assert.equal(auth.authorizeChatAction(assist, 'send', { chatId: 'contact:ALICE001', isGroup: false }, true).allowed, true);
        // Assist cannot self-mint approvals!
        assert.equal(auth.authorizeApprovalMint(assist).allowed, false);

        // Bot token on personal profile is ALWAYS denied
        assert.equal(auth.authorizeChatAction(misplacedBot, 'read', { chatId: 'contact:ECHOECHO', isGroup: false }).allowed, false);
        assert.equal(auth.authorizeChatAction(misplacedBot, 'send', { chatId: 'contact:ECHOECHO', isGroup: false }).allowed, false);
    });

    it('allows DMs and allowlisted groups on dedicated bot profile, denies non-allowlisted groups', () => {
        const auth = new AuthEngine({
            profile: 'bot',
            profileKind: 'bot',
            tokens: [
                {
                    id: 'bot-bot',
                    tokenSha256Hex: sha256Hex(botRaw),
                    scope: 'bot',
                    groupAllowlist: ['group:SERVERCREW:01'],
                },
            ],
        });
        const bot = auth.authenticateBearer(`Bearer ${botRaw}`);
        assert.ok(bot);

        assert.equal(auth.authorizeChatAction(bot, 'read', { chatId: 'contact:ALEX', isGroup: false }).allowed, true);
        assert.equal(auth.authorizeChatAction(bot, 'send', { chatId: 'group:SERVERCREW:01', isGroup: true }).allowed, true);
        assert.equal(auth.authorizeChatAction(bot, 'send', { chatId: 'group:RANDOM:99', isGroup: true }).allowed, false);
    });
});
