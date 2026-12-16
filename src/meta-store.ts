import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

export type IdempotencyState = 'reserved' | 'acked' | 'unknown';

export type ReserveSendResult =
    | { readonly status: 'reserved' }
    | { readonly status: 'acked'; readonly threemaMsgId: string }
    | { readonly status: 'conflict' }
    | { readonly status: 'unknown' };

export interface StoredEvent {
    readonly seq: number;
    readonly type: string;
    readonly chatId: string | null;
    readonly payload: Record<string, unknown>;
    readonly createdAtMs: number;
}

export type UiColorScheme = 'system' | 'light' | 'dark';
export type UiDictationLanguage = 'auto' | 'de' | 'en';
export type UiDictationCleanup = 'clean' | 'verbatim';
export type UiWordPredictSensitivity = 'conservative' | 'balanced' | 'active';
export type UiWordPredictReplyBackend = 'agy' | 'local' | 'auto' | 'off';

export interface UiPrefs {
    readonly theme: string;
    readonly colorScheme: UiColorScheme;
    readonly font: string;
    readonly dictationProvider: string;
    readonly dictationLanguage: UiDictationLanguage;
    readonly dictationCleanup: UiDictationCleanup;
    readonly linkPreviewEnabled: boolean;
    readonly cleanLinksOnPaste: boolean;
    readonly wordPredictEnabled: boolean;
    readonly wordPredictSensitivity: UiWordPredictSensitivity;
    readonly wordPredictReplyBackend: UiWordPredictReplyBackend;
    readonly revision: number;
    readonly updatedAtMs: number;
}

export interface StarredMessageRecord {
    readonly chatId: string;
    readonly messageId: string;
    readonly senderName: string;
    readonly textPreview: string;
    readonly messageCreatedAt: string;
    readonly starredAtMs: number;
}

export interface AppendEventInput {
    readonly type: string;
    readonly chatId?: string | null;
    readonly dedupeKey?: string;
    readonly payload: Record<string, unknown>;
}

export interface MetaStoreOptions {
    readonly maxEvents?: number;
    readonly maxEventAgeMs?: number;
    readonly maxIdempotencyAgeMs?: number;
}

export function computeSendPayloadHash(input: {
    readonly chatId: string;
    readonly type: string;
    readonly text: string;
    readonly quoteMessageId?: string;
}): string {
    const canonical = JSON.stringify([
        input.chatId,
        input.type,
        input.text,
        input.quoteMessageId ?? null,
    ]);
    return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function computeFilePayloadHash(input: {
    readonly chatId: string;
    readonly fileName: string;
    readonly mediaType: string;
    readonly caption?: string;
    readonly bytes: Uint8Array;
}): string {
    const bytesDigest = createHash('sha256').update(input.bytes).digest('hex');
    const canonical = JSON.stringify([
        input.chatId,
        'file',
        input.fileName,
        input.mediaType,
        input.caption ?? null,
        bytesDigest,
    ]);
    return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function sha256Hex(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

interface PreparedStatements {
    readonly recoverInFlight: StatementSync;
    readonly selectIdem: StatementSync;
    readonly insertIdem: StatementSync;
    readonly updateIdemAcked: StatementSync;
    readonly updateIdemUnknown: StatementSync;
    readonly selectDedupeEvent: StatementSync;
    readonly insertEvent: StatementSync;
    readonly getEventsAfter: StatementSync;
    readonly getLastEventSeq: StatementSync;
    readonly insertApproval: StatementSync;
    readonly consumeApproval: StatementSync;
    readonly deleteExpiredSessions: StatementSync;
    readonly insertWebSession: StatementSync;
    readonly countWebSessions: StatementSync;
    readonly trimWebSessions: StatementSync;
    readonly selectWebSession: StatementSync;
    readonly deleteWebSession: StatementSync;
    readonly updateWebSession: StatementSync;
    readonly selectUiPrefs: StatementSync;
    readonly upsertUiPrefs: StatementSync;
    readonly countEvents: StatementSync;
    readonly deleteOldEvents: StatementSync;
    readonly trimEvents: StatementSync;
    readonly deleteOldIdem: StatementSync;
    readonly deleteExpiredApprovals: StatementSync;
    readonly selectStarredAll: StatementSync;
    readonly selectStarredByChat: StatementSync;
    readonly selectStarredOne: StatementSync;
    readonly upsertStarred: StatementSync;
    readonly deleteStarredOne: StatementSync;
    readonly deleteStarredByChat: StatementSync;
}

const AGE_SWEEP_INTERVAL_MS = 60_000;
const AGE_SWEEP_WRITE_STRIDE = 64;

export class CoreMetaStore {
    private readonly _db: DatabaseSync;
    private readonly _stmts: PreparedStatements;
    private readonly _maxEvents: number;
    private readonly _maxEventAgeMs: number;
    private readonly _maxIdempotencyAgeMs: number;
    private _eventCount: number;
    private _writesSinceAgeSweep = 0;
    private _lastAgeSweepMs = 0;

    public constructor(dbPath: string, options: MetaStoreOptions = {}) {
        this._maxEvents = options.maxEvents ?? 10_000;
        this._maxEventAgeMs = options.maxEventAgeMs ?? 30 * 24 * 60 * 60 * 1000;
        this._maxIdempotencyAgeMs = options.maxIdempotencyAgeMs ?? 30 * 24 * 60 * 60 * 1000;

        if (dbPath !== ':memory:') {
            fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
        }

        this._db = new DatabaseSync(dbPath);
        if (dbPath !== ':memory:') {
            try {
                fs.chmodSync(dbPath, 0o600);
            } catch {
                // ignore if not yet created
            }
        }

        this._db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            PRAGMA busy_timeout = 5000;
            PRAGMA foreign_keys = ON;
            PRAGMA temp_store = MEMORY;
            PRAGMA cache_size = -8000;

            CREATE TABLE IF NOT EXISTS outbound_idempotency (
                client_key TEXT PRIMARY KEY,
                chat_id TEXT NOT NULL,
                payload_hash TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('reserved', 'acked', 'unknown')),
                threema_msg_id TEXT,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS event_log (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                type TEXT NOT NULL,
                chat_id TEXT,
                dedupe_key TEXT UNIQUE,
                payload_json TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_event_log_chat_seq ON event_log (chat_id, seq);
            CREATE INDEX IF NOT EXISTS idx_event_log_created ON event_log (created_at_ms);

            CREATE TABLE IF NOT EXISTS approvals (
                token_hash TEXT PRIMARY KEY,
                chat_id TEXT NOT NULL,
                payload_hash TEXT NOT NULL,
                expires_at_ms INTEGER NOT NULL,
                used_at_ms INTEGER
            );

            CREATE TABLE IF NOT EXISTS web_sessions (
                session_hash TEXT PRIMARY KEY,
                token_id TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL,
                expires_at_ms INTEGER NOT NULL,
                last_seen_at_ms INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_web_sessions_expires ON web_sessions (expires_at_ms);

            CREATE TABLE IF NOT EXISTS ui_prefs (
                id INTEGER PRIMARY KEY CHECK(id = 1),
                theme TEXT NOT NULL,
                color_scheme TEXT NOT NULL CHECK(color_scheme IN ('system', 'light', 'dark')),
                font TEXT NOT NULL,
                dictation_provider TEXT NOT NULL DEFAULT 'auto',
                dictation_language TEXT NOT NULL DEFAULT 'auto',
                dictation_cleanup TEXT NOT NULL DEFAULT 'clean',
                link_preview_enabled INTEGER NOT NULL DEFAULT 1,
                clean_links_on_paste INTEGER NOT NULL DEFAULT 1,
                word_predict_enabled INTEGER NOT NULL DEFAULT 0,
                word_predict_sensitivity TEXT NOT NULL DEFAULT 'balanced',
                word_predict_reply_backend TEXT NOT NULL DEFAULT 'agy',
                revision INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS starred_messages (
                chat_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                sender_name TEXT NOT NULL DEFAULT '',
                text_preview TEXT NOT NULL DEFAULT '',
                message_created_at TEXT NOT NULL DEFAULT '',
                starred_at_ms INTEGER NOT NULL,
                PRIMARY KEY (chat_id, message_id)
            );

            CREATE INDEX IF NOT EXISTS idx_starred_messages_at ON starred_messages (starred_at_ms DESC);
        `);

        // Idempotent forward migration for existing core-meta.sqlite databases
        const uiCols = new Set(
            (this._db.prepare('PRAGMA table_info(ui_prefs)').all() as Array<{ name: string }>).map((r) => r.name),
        );
        const uiMigrations: ReadonlyArray<readonly [string, string]> = [
            ['dictation_provider', "TEXT NOT NULL DEFAULT 'auto'"],
            ['dictation_language', "TEXT NOT NULL DEFAULT 'auto'"],
            ['dictation_cleanup', "TEXT NOT NULL DEFAULT 'clean'"],
            ['link_preview_enabled', 'INTEGER NOT NULL DEFAULT 1'],
            ['clean_links_on_paste', 'INTEGER NOT NULL DEFAULT 1'],
            ['word_predict_enabled', 'INTEGER NOT NULL DEFAULT 0'],
            ['word_predict_sensitivity', "TEXT NOT NULL DEFAULT 'balanced'"],
            ['word_predict_reply_backend', "TEXT NOT NULL DEFAULT 'agy'"],
        ];
        for (const [col, def] of uiMigrations) {
            if (!uiCols.has(col)) {
                this._db.exec(`ALTER TABLE ui_prefs ADD COLUMN ${col} ${def}`);
            }
        }

        if (dbPath !== ':memory:') {
            fs.chmodSync(dbPath, 0o600);
        }

        this._stmts = {
            recoverInFlight: this._db.prepare(`
                UPDATE outbound_idempotency
                SET state = 'unknown', updated_at_ms = ?
                WHERE state = 'reserved'
            `),
            selectIdem: this._db.prepare(`
                SELECT chat_id, payload_hash, state, threema_msg_id
                FROM outbound_idempotency
                WHERE client_key = ?
            `),
            insertIdem: this._db.prepare(`
                INSERT INTO outbound_idempotency
                    (client_key, chat_id, payload_hash, state, threema_msg_id, created_at_ms, updated_at_ms)
                VALUES (?, ?, ?, 'reserved', NULL, ?, ?)
            `),
            updateIdemAcked: this._db.prepare(`
                UPDATE outbound_idempotency
                SET state = 'acked', threema_msg_id = ?, updated_at_ms = ?
                WHERE client_key = ? AND state = 'reserved'
            `),
            updateIdemUnknown: this._db.prepare(`
                UPDATE outbound_idempotency
                SET state = 'unknown', updated_at_ms = ?
                WHERE client_key = ? AND state = 'reserved'
            `),
            selectDedupeEvent: this._db.prepare(`SELECT seq FROM event_log WHERE dedupe_key = ?`),
            insertEvent: this._db.prepare(`
                INSERT INTO event_log (type, chat_id, dedupe_key, payload_json, created_at_ms)
                VALUES (?, ?, ?, ?, ?)
            `),
            getEventsAfter: this._db.prepare(`
                SELECT seq, type, chat_id, payload_json, created_at_ms
                FROM event_log
                WHERE seq > ?
                ORDER BY seq ASC
                LIMIT ?
            `),
            getLastEventSeq: this._db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'event_log'`),
            insertApproval: this._db.prepare(`
                INSERT INTO approvals (token_hash, chat_id, payload_hash, expires_at_ms, used_at_ms)
                VALUES (?, ?, ?, ?, NULL)
            `),
            consumeApproval: this._db.prepare(`
                UPDATE approvals
                SET used_at_ms = ?
                WHERE token_hash = ?
                  AND chat_id = ?
                  AND payload_hash = ?
                  AND used_at_ms IS NULL
                  AND expires_at_ms > ?
            `),
            deleteExpiredSessions: this._db.prepare(`DELETE FROM web_sessions WHERE expires_at_ms <= ?`),
            insertWebSession: this._db.prepare(`
                INSERT INTO web_sessions (session_hash, token_id, created_at_ms, expires_at_ms, last_seen_at_ms)
                VALUES (?, ?, ?, ?, ?)
            `),
            countWebSessions: this._db.prepare(`SELECT COUNT(*) AS c FROM web_sessions`),
            trimWebSessions: this._db.prepare(`
                DELETE FROM web_sessions
                WHERE session_hash IN (
                    SELECT session_hash FROM web_sessions ORDER BY last_seen_at_ms ASC LIMIT ?
                )
            `),
            selectWebSession: this._db.prepare(`
                SELECT token_id, expires_at_ms, last_seen_at_ms
                FROM web_sessions
                WHERE session_hash = ?
            `),
            deleteWebSession: this._db.prepare(`DELETE FROM web_sessions WHERE session_hash = ?`),
            updateWebSession: this._db.prepare(
                `UPDATE web_sessions SET expires_at_ms = ?, last_seen_at_ms = ? WHERE session_hash = ?`,
            ),
            selectUiPrefs: this._db.prepare(
                `SELECT theme, color_scheme, font,
                        dictation_provider, dictation_language, dictation_cleanup,
                        link_preview_enabled, clean_links_on_paste, word_predict_enabled,
                        word_predict_sensitivity, word_predict_reply_backend,
                        revision, updated_at_ms
                 FROM ui_prefs WHERE id = 1`,
            ),
            upsertUiPrefs: this._db.prepare(`
                INSERT INTO ui_prefs (
                    id, theme, color_scheme, font,
                    dictation_provider, dictation_language, dictation_cleanup,
                    link_preview_enabled, clean_links_on_paste, word_predict_enabled,
                    word_predict_sensitivity, word_predict_reply_backend,
                    revision, updated_at_ms
                )
                VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  theme = excluded.theme,
                  color_scheme = excluded.color_scheme,
                  font = excluded.font,
                  dictation_provider = excluded.dictation_provider,
                  dictation_language = excluded.dictation_language,
                  dictation_cleanup = excluded.dictation_cleanup,
                  link_preview_enabled = excluded.link_preview_enabled,
                  clean_links_on_paste = excluded.clean_links_on_paste,
                  word_predict_enabled = excluded.word_predict_enabled,
                  word_predict_sensitivity = excluded.word_predict_sensitivity,
                  word_predict_reply_backend = excluded.word_predict_reply_backend,
                  revision = excluded.revision,
                  updated_at_ms = excluded.updated_at_ms
            `),
            countEvents: this._db.prepare(`SELECT COUNT(*) AS c FROM event_log`),
            deleteOldEvents: this._db.prepare(`DELETE FROM event_log WHERE created_at_ms < ?`),
            trimEvents: this._db.prepare(`
                DELETE FROM event_log
                WHERE seq IN (SELECT seq FROM event_log ORDER BY seq ASC LIMIT ?)
            `),
            deleteOldIdem: this._db.prepare(`
                DELETE FROM outbound_idempotency
                WHERE state IN ('acked', 'unknown') AND updated_at_ms < ?
            `),
            deleteExpiredApprovals: this._db.prepare(`DELETE FROM approvals WHERE expires_at_ms < ?`),
            selectStarredAll: this._db.prepare(`
                SELECT chat_id, message_id, sender_name, text_preview, message_created_at, starred_at_ms
                FROM starred_messages
                ORDER BY starred_at_ms DESC
                LIMIT 500
            `),
            selectStarredByChat: this._db.prepare(`
                SELECT chat_id, message_id, sender_name, text_preview, message_created_at, starred_at_ms
                FROM starred_messages
                WHERE chat_id = ?
                ORDER BY starred_at_ms DESC
                LIMIT 500
            `),
            selectStarredOne: this._db.prepare(`
                SELECT chat_id, message_id, sender_name, text_preview, message_created_at, starred_at_ms
                FROM starred_messages
                WHERE chat_id = ? AND message_id = ?
            `),
            upsertStarred: this._db.prepare(`
                INSERT INTO starred_messages (chat_id, message_id, sender_name, text_preview, message_created_at, starred_at_ms)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(chat_id, message_id) DO UPDATE SET
                  sender_name = CASE WHEN excluded.sender_name <> '' THEN excluded.sender_name ELSE starred_messages.sender_name END,
                  text_preview = CASE WHEN excluded.text_preview <> '' THEN excluded.text_preview ELSE starred_messages.text_preview END,
                  message_created_at = CASE WHEN excluded.message_created_at <> '' THEN excluded.message_created_at ELSE starred_messages.message_created_at END,
                  starred_at_ms = excluded.starred_at_ms
            `),
            deleteStarredOne: this._db.prepare(`DELETE FROM starred_messages WHERE chat_id = ? AND message_id = ?`),
            deleteStarredByChat: this._db.prepare(`DELETE FROM starred_messages WHERE chat_id = ?`),
        };

        const countRow = this._stmts.countEvents.get() as { c: number } | undefined;
        this._eventCount = countRow ? Number(countRow.c) : 0;
    }

    public close(): void {
        this._db.close();
    }

    /**
     * Crash recovery: any dangling 'reserved' send row from a prior crash
     * is transitioned to 'unknown' so retries NEVER blindly re-dispatch.
     */
    public recoverInFlight(nowMs: number = Date.now()): number {
        const info = this._stmts.recoverInFlight.run(nowMs);
        return Number(info.changes);
    }

    /**
     * Atomically checks or reserves an Idempotency-Key before dispatching to Threema.
     */
    public reserveSend(
        clientKey: string,
        chatId: string,
        payloadHash: string,
        nowMs: number = Date.now(),
    ): ReserveSendResult {
        this._db.exec('BEGIN IMMEDIATE');
        try {
            const existing = this._stmts.selectIdem.get(clientKey) as
                | {
                      chat_id: string;
                      payload_hash: string;
                      state: IdempotencyState;
                      threema_msg_id: string | null;
                  }
                | undefined;

            if (existing === undefined) {
                this._stmts.insertIdem.run(clientKey, chatId, payloadHash, nowMs, nowMs);
                this._db.exec('COMMIT');
                return { status: 'reserved' };
            }

            if (existing.chat_id !== chatId || existing.payload_hash !== payloadHash) {
                this._db.exec('COMMIT');
                return { status: 'conflict' };
            }

            if (existing.state === 'acked' && existing.threema_msg_id !== null) {
                this._db.exec('COMMIT');
                return { status: 'acked', threemaMsgId: existing.threema_msg_id };
            }

            // 'reserved' (concurrent in-flight) or 'unknown' (post-crash) -> never re-dispatch!
            this._db.exec('COMMIT');
            return { status: 'unknown' };
        } catch (err) {
            this._db.exec('ROLLBACK');
            throw err;
        }
    }

    /**
     * Atomically marks a reserved key as acked AND appends the corresponding immutable event.
     */
    public markSendAckedAndAppendEvent(
        clientKey: string,
        threemaMsgId: string,
        event: AppendEventInput,
        nowMs: number = Date.now(),
    ): StoredEvent {
        this._db.exec('BEGIN IMMEDIATE');
        try {
            const upd = this._stmts.updateIdemAcked.run(threemaMsgId, nowMs, clientKey);

            if (Number(upd.changes) !== 1) {
                throw new Error(`Expected reserved idempotency row for key=${clientKey}`);
            }

            const stored = this._insertEventInTx(event, nowMs);
            this._pruneInTx(nowMs, false);
            this._db.exec('COMMIT');
            return stored;
        } catch (err) {
            this._db.exec('ROLLBACK');
            throw err;
        }
    }

    /**
     * Marks a reserved key as 'unknown' when the underlying Threema send timed out or failed ambiguously.
     */
    public markSendUnknown(clientKey: string, nowMs: number = Date.now()): void {
        this._stmts.updateIdemUnknown.run(nowMs, clientKey);
    }

    /**
     * Appends an event with a strictly monotonic seq; returns null if dedupeKey already exists.
     */
    public appendEvent(event: AppendEventInput, nowMs: number = Date.now()): StoredEvent | null {
        this._db.exec('BEGIN IMMEDIATE');
        try {
            if (event.dedupeKey !== undefined) {
                const dup = this._stmts.selectDedupeEvent.get(event.dedupeKey);
                if (dup !== undefined) {
                    this._db.exec('COMMIT');
                    return null;
                }
            }
            const stored = this._insertEventInTx(event, nowMs);
            this._pruneInTx(nowMs, false);
            this._db.exec('COMMIT');
            return stored;
        } catch (err) {
            this._db.exec('ROLLBACK');
            throw err;
        }
    }

    public getEventsAfter(afterSeq: number, limit: number = 500): StoredEvent[] {
        const clamped = Math.max(1, Math.min(limit, 2000));
        const rows = this._stmts.getEventsAfter.all(afterSeq, clamped) as Array<{
            seq: number;
            type: string;
            chat_id: string | null;
            payload_json: string;
            created_at_ms: number;
        }>;

        return rows.map((r) => ({
            seq: Number(r.seq),
            type: r.type,
            chatId: r.chat_id,
            payload: JSON.parse(r.payload_json) as Record<string, unknown>,
            createdAtMs: Number(r.created_at_ms),
        }));
    }

    public getLastEventSeq(): number {
        const row = this._stmts.getLastEventSeq.get() as { seq: number } | undefined;
        return row ? Number(row.seq) : 0;
    }

    /**
     * Issues a single-use human-approval token cryptographically bound to (chatId, payloadHash).
     */
    public createApproval(
        chatId: string,
        payloadHash: string,
        ttlMs: number = 5 * 60 * 1000,
        nowMs: number = Date.now(),
    ): { readonly approvalToken: string; readonly expiresAtMs: number } {
        const approvalToken = randomBytes(24).toString('base64url');
        const expiresAtMs = nowMs + Math.max(1000, Math.min(ttlMs, 60 * 60 * 1000));
        this._stmts.insertApproval.run(sha256Hex(approvalToken), chatId, payloadHash, expiresAtMs);
        return { approvalToken, expiresAtMs };
    }

    /**
     * Atomically consumes a bound single-use approval token. Returns true at most once.
     */
    public consumeApproval(
        approvalToken: string,
        chatId: string,
        payloadHash: string,
        nowMs: number = Date.now(),
    ): boolean {
        if (!approvalToken) {
            return false;
        }
        const info = this._stmts.consumeApproval.run(nowMs, sha256Hex(approvalToken), chatId, payloadHash, nowMs);
        return Number(info.changes) === 1;
    }

    /**
     * Persists a hashed WebGUI session so daemon restarts never log out active browsers.
     */
    public createWebSession(
        tokenId: string,
        ttlMs: number,
        maxSessions: number = 32,
        nowMs: number = Date.now(),
    ): { readonly sid: string; readonly expiresAtMs: number } {
        const sid = randomBytes(32).toString('base64url');
        const sessionHash = sha256Hex(sid);
        const expiresAtMs = nowMs + ttlMs;

        this._db.exec('BEGIN IMMEDIATE');
        try {
            this._stmts.deleteExpiredSessions.run(nowMs);
            this._stmts.insertWebSession.run(sessionHash, tokenId, nowMs, expiresAtMs, nowMs);

            const countRow = this._stmts.countWebSessions.get() as { c: number };
            if (Number(countRow.c) > maxSessions) {
                const excess = Number(countRow.c) - maxSessions;
                this._stmts.trimWebSessions.run(excess);
            }
            this._db.exec('COMMIT');
            return { sid, expiresAtMs };
        } catch (err) {
            this._db.exec('ROLLBACK');
            throw err;
        }
    }

    /**
     * Looks up a persisted WebGUI session by raw cookie sid and slides expiry when active.
     */
    public lookupWebSession(
        sid: string,
        ttlMs: number,
        nowMs: number = Date.now(),
    ): { readonly tokenId: string; readonly expiresAtMs: number; readonly refreshed: boolean } | null {
        if (!sid || sid.length < 16) {
            return null;
        }
        const sessionHash = sha256Hex(sid);
        const row = this._stmts.selectWebSession.get(sessionHash) as
            | { token_id: string; expires_at_ms: number; last_seen_at_ms: number }
            | undefined;

        if (!row) {
            return null;
        }
        if (Number(row.expires_at_ms) <= nowMs) {
            this._stmts.deleteWebSession.run(sessionHash);
            return null;
        }

        // Slide expiration at most once per hour to avoid unnecessary SQLite writes on every request
        const oneHourMs = 60 * 60 * 1000;
        if (nowMs - Number(row.last_seen_at_ms) >= oneHourMs) {
            const newExpiresAtMs = nowMs + ttlMs;
            this._stmts.updateWebSession.run(newExpiresAtMs, nowMs, sessionHash);
            return { tokenId: row.token_id, expiresAtMs: newExpiresAtMs, refreshed: true };
        }

        return { tokenId: row.token_id, expiresAtMs: Number(row.expires_at_ms), refreshed: false };
    }

    public deleteWebSession(sid: string): void {
        if (!sid) {
            return;
        }
        this._stmts.deleteWebSession.run(sha256Hex(sid));
    }

    public getUiPrefs(): UiPrefs {
        const row = this._stmts.selectUiPrefs.get() as
            | {
                  theme: string;
                  color_scheme: UiColorScheme;
                  font: string;
                  dictation_provider?: string;
                  dictation_language?: UiDictationLanguage;
                  dictation_cleanup?: UiDictationCleanup;
                  link_preview_enabled?: number;
                  clean_links_on_paste?: number;
                  word_predict_enabled?: number;
                  word_predict_sensitivity?: UiWordPredictSensitivity;
                  word_predict_reply_backend?: UiWordPredictReplyBackend;
                  revision: number;
                  updated_at_ms: number;
              }
            | undefined;
        if (!row) {
            return {
                theme: 'threema',
                colorScheme: 'system',
                font: 'system',
                dictationProvider: 'auto',
                dictationLanguage: 'auto',
                dictationCleanup: 'clean',
                linkPreviewEnabled: true,
                cleanLinksOnPaste: true,
                wordPredictEnabled: false,
                wordPredictSensitivity: 'balanced',
                wordPredictReplyBackend: 'agy',
                revision: 0,
                updatedAtMs: 0,
            };
        }
        return {
            theme: row.theme,
            colorScheme: row.color_scheme,
            font: row.font,
            dictationProvider: row.dictation_provider || 'auto',
            dictationLanguage: row.dictation_language || 'auto',
            dictationCleanup: row.dictation_cleanup || 'clean',
            linkPreviewEnabled: row.link_preview_enabled !== 0,
            cleanLinksOnPaste: row.clean_links_on_paste !== 0,
            wordPredictEnabled: row.word_predict_enabled !== 0,
            wordPredictSensitivity: row.word_predict_sensitivity || 'balanced',
            wordPredictReplyBackend: row.word_predict_reply_backend || 'agy',
            revision: Number(row.revision),
            updatedAtMs: Number(row.updated_at_ms),
        };
    }

    public updateUiPrefs(
        patch: {
            readonly theme?: string;
            readonly colorScheme?: UiColorScheme;
            readonly font?: string;
            readonly dictationProvider?: string;
            readonly dictationLanguage?: UiDictationLanguage;
            readonly dictationCleanup?: UiDictationCleanup;
            readonly linkPreviewEnabled?: boolean;
            readonly cleanLinksOnPaste?: boolean;
            readonly wordPredictEnabled?: boolean;
            readonly wordPredictSensitivity?: UiWordPredictSensitivity;
            readonly wordPredictReplyBackend?: UiWordPredictReplyBackend;
        },
        nowMs: number = Date.now(),
    ): { readonly prefs: UiPrefs; readonly event: StoredEvent } {
        this._db.exec('BEGIN IMMEDIATE');
        try {
            const current = this.getUiPrefs();
            const next: UiPrefs = {
                theme: patch.theme ?? current.theme,
                colorScheme: patch.colorScheme ?? current.colorScheme,
                font: patch.font ?? current.font,
                dictationProvider: patch.dictationProvider ?? current.dictationProvider,
                dictationLanguage: patch.dictationLanguage ?? current.dictationLanguage,
                dictationCleanup: patch.dictationCleanup ?? current.dictationCleanup,
                linkPreviewEnabled: patch.linkPreviewEnabled ?? current.linkPreviewEnabled,
                cleanLinksOnPaste: patch.cleanLinksOnPaste ?? current.cleanLinksOnPaste,
                wordPredictEnabled: patch.wordPredictEnabled ?? current.wordPredictEnabled,
                wordPredictSensitivity: patch.wordPredictSensitivity ?? current.wordPredictSensitivity,
                wordPredictReplyBackend: patch.wordPredictReplyBackend ?? current.wordPredictReplyBackend,
                revision: current.revision + 1,
                updatedAtMs: nowMs,
            };
            this._stmts.upsertUiPrefs.run(
                next.theme,
                next.colorScheme,
                next.font,
                next.dictationProvider,
                next.dictationLanguage,
                next.dictationCleanup,
                next.linkPreviewEnabled ? 1 : 0,
                next.cleanLinksOnPaste ? 1 : 0,
                next.wordPredictEnabled ? 1 : 0,
                next.wordPredictSensitivity,
                next.wordPredictReplyBackend,
                next.revision,
                next.updatedAtMs,
            );

            const event = this._insertEventInTx(
                {
                    type: 'ui.prefs.updated',
                    chatId: null,
                    payload: {
                        theme: next.theme,
                        colorScheme: next.colorScheme,
                        font: next.font,
                        dictationProvider: next.dictationProvider,
                        dictationLanguage: next.dictationLanguage,
                        dictationCleanup: next.dictationCleanup,
                        linkPreviewEnabled: next.linkPreviewEnabled,
                        cleanLinksOnPaste: next.cleanLinksOnPaste,
                        wordPredictEnabled: next.wordPredictEnabled,
                        wordPredictSensitivity: next.wordPredictSensitivity,
                        wordPredictReplyBackend: next.wordPredictReplyBackend,
                        revision: next.revision,
                        updatedAtMs: next.updatedAtMs,
                    },
                },
                nowMs,
            );
            this._pruneInTx(nowMs, false);
            this._db.exec('COMMIT');
            return { prefs: next, event };
        } catch (err) {
            this._db.exec('ROLLBACK');
            throw err;
        }
    }

    public listStarredMessages(chatId?: string): StarredMessageRecord[] {
        const rows = (
            chatId ? this._stmts.selectStarredByChat.all(chatId) : this._stmts.selectStarredAll.all()
        ) as Array<{
            chat_id: string;
            message_id: string;
            sender_name: string;
            text_preview: string;
            message_created_at: string;
            starred_at_ms: number;
        }>;
        return rows.map((r) => ({
            chatId: r.chat_id,
            messageId: r.message_id,
            senderName: r.sender_name,
            textPreview: r.text_preview,
            messageCreatedAt: r.message_created_at,
            starredAtMs: Number(r.starred_at_ms),
        }));
    }

    public setMessageStarred(
        input: {
            readonly chatId: string;
            readonly messageId: string;
            readonly starred?: boolean;
            readonly senderName?: string;
            readonly textPreview?: string;
            readonly messageCreatedAt?: string;
        },
        nowMs: number = Date.now(),
    ): { readonly starred: boolean; readonly record: StarredMessageRecord | null; readonly event: StoredEvent } {
        this._db.exec('BEGIN IMMEDIATE');
        try {
            const existing = this._stmts.selectStarredOne.get(input.chatId, input.messageId) as
                | {
                      chat_id: string;
                      message_id: string;
                      sender_name: string;
                      text_preview: string;
                      message_created_at: string;
                      starred_at_ms: number;
                  }
                | undefined;

            const nextStarred = typeof input.starred === 'boolean' ? input.starred : existing === undefined;
            let record: StarredMessageRecord | null = null;

            if (nextStarred) {
                const senderName = (input.senderName ?? '').trim().slice(0, 120);
                const textPreview = (input.textPreview ?? '').trim().slice(0, 280);
                const messageCreatedAt = (input.messageCreatedAt ?? '').trim().slice(0, 64);
                this._stmts.upsertStarred.run(
                    input.chatId,
                    input.messageId,
                    senderName,
                    textPreview,
                    messageCreatedAt,
                    nowMs,
                );
                const saved = this._stmts.selectStarredOne.get(input.chatId, input.messageId) as {
                    chat_id: string;
                    message_id: string;
                    sender_name: string;
                    text_preview: string;
                    message_created_at: string;
                    starred_at_ms: number;
                };
                record = {
                    chatId: saved.chat_id,
                    messageId: saved.message_id,
                    senderName: saved.sender_name,
                    textPreview: saved.text_preview,
                    messageCreatedAt: saved.message_created_at,
                    starredAtMs: Number(saved.starred_at_ms),
                };
            } else {
                this._stmts.deleteStarredOne.run(input.chatId, input.messageId);
            }

            const event = this._insertEventInTx(
                {
                    type: 'message.star.updated',
                    chatId: input.chatId,
                    payload: {
                        chatId: input.chatId,
                        messageId: input.messageId,
                        starred: nextStarred,
                        ...(record ? { record } : {}),
                    },
                },
                nowMs,
            );
            this._pruneInTx(nowMs, false);
            this._db.exec('COMMIT');
            return { starred: nextStarred, record, event };
        } catch (err) {
            this._db.exec('ROLLBACK');
            throw err;
        }
    }

    public removeStarredMessage(chatId: string, messageId: string, nowMs: number = Date.now()): StoredEvent | null {
        this._db.exec('BEGIN IMMEDIATE');
        try {
            const info = this._stmts.deleteStarredOne.run(chatId, messageId);
            if (Number(info.changes) === 0) {
                this._db.exec('COMMIT');
                return null;
            }
            const event = this._insertEventInTx(
                {
                    type: 'message.star.updated',
                    chatId,
                    payload: { chatId, messageId, starred: false },
                },
                nowMs,
            );
            this._pruneInTx(nowMs, false);
            this._db.exec('COMMIT');
            return event;
        } catch (err) {
            this._db.exec('ROLLBACK');
            throw err;
        }
    }

    public removeStarredForChat(chatId: string, nowMs: number = Date.now()): StoredEvent | null {
        this._db.exec('BEGIN IMMEDIATE');
        try {
            const info = this._stmts.deleteStarredByChat.run(chatId);
            if (Number(info.changes) === 0) {
                this._db.exec('COMMIT');
                return null;
            }
            const event = this._insertEventInTx(
                {
                    type: 'message.star.updated',
                    chatId,
                    payload: { chatId, clearedAll: true },
                },
                nowMs,
            );
            this._pruneInTx(nowMs, false);
            this._db.exec('COMMIT');
            return event;
        } catch (err) {
            this._db.exec('ROLLBACK');
            throw err;
        }
    }

    /**
     * Enforces steady-state disk bounds without breaking monotonic seq numbers.
     */
    public prune(nowMs: number = Date.now()): void {
        this._db.exec('BEGIN IMMEDIATE');
        try {
            this._pruneInTx(nowMs, true);
            this._db.exec('COMMIT');
        } catch (err) {
            this._db.exec('ROLLBACK');
            throw err;
        }
    }

    private _pruneInTx(nowMs: number, forceFullSweep: boolean): void {
        this._writesSinceAgeSweep++;
        const dueForAgeSweep =
            forceFullSweep ||
            this._writesSinceAgeSweep >= AGE_SWEEP_WRITE_STRIDE ||
            nowMs - this._lastAgeSweepMs >= AGE_SWEEP_INTERVAL_MS;

        if (dueForAgeSweep) {
            this._writesSinceAgeSweep = 0;
            this._lastAgeSweepMs = nowMs;

            const cutoffEventMs = nowMs - this._maxEventAgeMs;
            const delEvents = this._stmts.deleteOldEvents.run(cutoffEventMs);
            if (Number(delEvents.changes) > 0) {
                const countRow = this._stmts.countEvents.get() as { c: number };
                this._eventCount = Number(countRow.c);
            }

            const cutoffIdemMs = nowMs - this._maxIdempotencyAgeMs;
            this._stmts.deleteOldIdem.run(cutoffIdemMs);
            this._stmts.deleteExpiredApprovals.run(nowMs);
            this._stmts.deleteExpiredSessions.run(nowMs);
        }

        if (this._eventCount > this._maxEvents) {
            const excess = this._eventCount - this._maxEvents;
            const trimmed = this._stmts.trimEvents.run(excess);
            this._eventCount = Math.max(0, this._eventCount - Number(trimmed.changes));
        }
    }

    private _insertEventInTx(event: AppendEventInput, nowMs: number): StoredEvent {
        const payloadJson = JSON.stringify(event.payload);
        const info = this._stmts.insertEvent.run(
            event.type,
            event.chatId ?? null,
            event.dedupeKey ?? null,
            payloadJson,
            nowMs,
        );
        this._eventCount++;
        return {
            seq: Number(info.lastInsertRowid),
            type: event.type,
            chatId: event.chatId ?? null,
            payload: event.payload,
            createdAtMs: nowMs,
        };
    }
}
