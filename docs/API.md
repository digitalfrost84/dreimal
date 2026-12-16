# Dreimal — HTTP & WebSocket API Reference

All `/v1/*` endpoints return JSON (`Content-Type: application/json; charset=utf-8`, `Cache-Control: no-store`) unless streaming binary media, avatars, or Server-Sent Events (SSE). Errors follow a consistent envelope:

```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "Human-readable explanation"
  }
}
```

---

## 1. Authentication & Security Rules

### Auth Methods

1. **Bearer Token (API clients, OpenClaw plugin, Desktop Rust event client):**
   ```http
   Authorization: Bearer <raw-token>
   ```
   Verified in constant time against `tokens[].tokenSha256Hex` in the daemon config.
2. **HttpOnly Session Cookie (WebGUI / PWA):**
   Exchanged via `POST /auth/login` with a `webgui`-scoped token. Stored as `__Host-threema_session` (HTTPS) or `threema_session` (loopback HTTP) with `HttpOnly; SameSite=Strict`.
3. **WebSocket Authentication (`/v1/events`, `/v1/dictation`):**
   Accepts `Authorization: Bearer <token>`, `Sec-WebSocket-Protocol` bearer subprotocol, or the WebGUI session cookie.

### Cross-Site Protection

Requests carrying a `Sec-Fetch-Site` header other than `same-origin` or `none` are rejected with `403 CROSS_SITE_FORBIDDEN` before authentication (except top-level `GET` navigation to static WebGUI assets).

### Canonical Identifiers

| Pattern | Regex | Examples |
|---|---|---|
| `chatId` | `^(contact:[A-Z0-9*]{8}\|group:[A-Z0-9*]{8}:[0-9a-f]{16}\|group:uid:[0-9]+\|conv:[0-9]+)$` | `contact:ABCD1234`, `group:ABCD1234:0123456789abcdef` |
| `messageId` | `^[0-9a-zA-Z_-]{1,64}$` | `a1b2c3d4e5f60708` |

URL-encode `:chatId` when it contains colons (e.g., `contact%3AABCD1234`).

---

## 2. Session & Health Endpoints

| Method | Path | Scope | Description |
|---|---|---|---|
| `GET` | `/auth/session` | Cookie | Returns `{ authenticated: true, profile, displayName, scope }` (`200`) or `{ authenticated: false }` (`401`). Refreshes sliding session TTL when due. |
| `POST` | `/auth/login` | Public (valid `webgui` token in body) | Body: `{ "token": "<webgui-token>" }`. Mints an HttpOnly session cookie (30-day TTL, max 32 sessions). Rejects non-`webgui` tokens with `401`. |
| `POST` | `/auth/logout` | Cookie / Public | Revokes current session cookie and sends `Clear-Site-Data: "cookies", "storage", "cache"`. |
| `GET` | `/v1/health` | `webgui`, `assist`, `bot` | Returns daemon & Threema runtime status: `{ profile, displayName, profileKind, scope, state, connected, ready, pinsLoaded, pinCount, identity, d2mDeviceId, cspDeviceId, lastEventSeq, uptimeMs }`. |

---

## 3. Conversations & Search

| Method | Path | Scope | Description |
|---|---|---|---|
| `GET` | `/v1/conversations` | `webgui`, `assist` (filtered), `bot` (filtered) | Returns `{ conversations: ConversationSummary[] }` filtered server-side by token scope. Supports Brotli/gzip compression. |
| `GET` | `/v1/conversations/:chatId/details` | `read` | Returns `{ details: ContactConversationDetails \| GroupConversationDetails }` (members, creator, verification level, public key, notification/privacy policy, mute state). |
| `GET` | `/v1/conversations/:chatId/avatar` | `read` | Streams contact/group avatar image bytes with strict `Content-Type` and `X-Content-Type-Options: nosniff` (`404` if none). |
| `DELETE` | `/v1/conversations/:chatId` | `webgui` | Deletes conversation history and hides the conversation; invalidates history cache. |
| `POST` | `/v1/conversations/:chatId/read` | `read` | Idempotently marks the conversation as read. |
| `POST` | `/v1/conversations/:chatId/pin` | `webgui` | Body: `{ "pinned": boolean }`. Pins or unpins a conversation. |
| `POST` | `/v1/conversations/:chatId/archive` | `webgui` | Body: `{ "archived": boolean }`. Archives or unarchives a conversation. |
| `POST` | `/v1/conversations/:chatId/clear` | `webgui` | Clears all messages in the conversation and invalidates cache. |
| `POST` | `/v1/conversations/:chatId/typing` | `webgui` | Body: `{ "isTyping": boolean }`. Sends an outgoing typing indicator. |
| `GET` | `/v1/search?q=<query>&limit=<n>` | `webgui` | Full-text search across messages. Returns `{ hits: MessageSearchHit[] }`. |

---

## 4. Messages, Media, Actions & Polls

### Reading Messages & Media

| Method | Path | Scope | Description |
|---|---|---|---|
| `GET` | `/v1/conversations/:chatId/messages` | `read` | Query params: `limit` (`1..200`, default `50`), optional `before=<msgId>` (pagination from RAM read-ahead cache), or `around=<msgId>` (jump-to-context window). Returns `{ messages: MessageRecord[], hasMore: boolean }`. |
| `GET` | `/v1/conversations/:chatId/messages/:messageId/media` | `media` | Streams decrypted attachment bytes with `Content-Type`, `Content-Disposition`, and `X-Content-Type-Options: nosniff`. |

### Sending Text Messages (Idempotent)

`POST /v1/conversations/:chatId/messages` — Scope: `send` (`webgui`, `bot`, or `assist` with `sendAllowlist` or single-use `approvalToken`)

- **Required Header:** `Idempotency-Key: <8..128 chars>`
- **Body:**
  ```json
  {
    "type": "text",
    "text": "Hello from dreimal",
    "quoteMessageId": "optional-msg-id",
    "approvalToken": "optional-assist-approval-token"
  }
  ```
  - Max text length: `32,768` chars.
- **Responses:**
  - `200 OK` (fresh send): `{ status: "acked", replayed: false, chatId, idempotencyKey, threemaMessageId, eventSeq }`
  - `200 OK` (exact retry): `{ status: "acked", replayed: true, chatId, idempotencyKey, threemaMessageId }`
  - `409 IDEMPOTENCY_PAYLOAD_MISMATCH`: Same `Idempotency-Key` reused with a different `chatId` or payload.
  - `409 IN_FLIGHT_OR_UNKNOWN`: Send is currently in flight or had an unknown outcome after crash/timeout — reconcile via `GET .../messages` before retrying with a new key.
  - `504 SEND_OUTCOME_UNKNOWN`: Dispatch timed out or failed ambiguously; ledger row marked `unknown`.

### Sending Files & Media (Idempotent)

`POST /v1/conversations/:chatId/files` — Scope: `send`

- **Required Header:** `Idempotency-Key: <8..128 chars>`
- **Body:** JSON payload (max 36 MiB JSON body / 25 MiB decoded file):
  ```json
  {
    "fileName": "photo.jpg",
    "mediaType": "image/jpeg",
    "dataBase64": "<base64-bytes>",
    "caption": "Optional caption",
    "sendAsFile": false,
    "dimensions": { "width": 1920, "height": 1080 },
    "thumbnailBase64": "<optional-base64-<=512KiB>",
    "thumbnailMediaType": "image/jpeg",
    "duration": 12.5,
    "approvalToken": "optional-assist-approval-token"
  }
  ```
- Uses the same atomic idempotency state machine as text sends.

### Message Actions & Polls (`webgui` scope)

| Method | Path | Body / Params | Description |
|---|---|---|---|
| `POST` | `/v1/conversations/:chatId/messages/:messageId/retry` | — | Resends a pending outbound message. |
| `POST` | `/v1/conversations/:chatId/messages/:messageId/reactions` | `{ emoji, action?: "toggle" \| "add" \| "remove" }` | Toggles/adds/removes an emoji reaction. |
| `PATCH` | `/v1/conversations/:chatId/messages/:messageId` | `{ text }` | Edits an own outbound text message. |
| `DELETE` | `/v1/conversations/:chatId/messages/:messageId?scope=everyone\|local` | Query: `scope` (`everyone` or `local`) | Deletes message for everyone or removes locally. |
| `POST` | `/v1/conversations/:chatId/messages/:messageId/forward` | `{ targetChatIds: string[] }` (1..25 chats) | Forwards a message to one or more target conversations. |
| `POST` | `/v1/conversations/:chatId/polls` | `{ description, choices: string[], answerType: "single" \| "multiple", announceType: "on-close" \| "on-every-vote" }` | Creates a Threema poll in the conversation. |
| `POST` | `/v1/conversations/:chatId/messages/:messageId/poll-vote` | `{ selectedChoiceIds: number[] }` | Casts or updates vote on a poll. |
| `POST` | `/v1/conversations/:chatId/messages/:messageId/poll-close` | — | Closes a poll created by the current identity. |

---

## 5. Human Approval Tokens (`assist` Mode)

| Method | Path | Scope | Description |
|---|---|---|---|
| `POST` | `/v1/approvals` | `webgui` only | Mints a single-use approval token cryptographically bound to `(chatId, payloadHash)`. Body: `{ chatId, text, quoteMessageId?, ttlMs? }` (default TTL 5 min). Returns `201 Created`: `{ approvalToken, chatId, payloadHash, expiresAtMs }`. |

When an `assist` token sends to a chat outside its `sendAllowlist`, passing `approvalToken` in `POST /v1/conversations/:chatId/messages` consumes the approval atomically if and only if `(chatId, payloadHash)` matches and the token is unexpired and unused.

---

## 6. Contacts, Groups & Threema Account Settings (`webgui` scope)

| Method | Path | Body | Description |
|---|---|---|---|
| `POST` | `/v1/contacts/lookup` | `{ identity }` | Looks up a Threema ID (`new`, `exists-direct`, `exists-in-group`, `invalid`, `me`). |
| `POST` | `/v1/contacts` | `{ identity, firstName?, lastName? }` | Creates a new contact conversation. |
| `PATCH` | `/v1/conversations/:chatId/contact` | `{ firstName?, lastName? }` | Updates a contact's first/last name. |
| `POST` | `/v1/groups` | `{ name, memberIdentities: string[] }` | Creates a new group chat. |
| `PATCH` | `/v1/conversations/:chatId/group` | `{ name?, memberIdentities?, removeMemberIdentity? }` | Renames a group or adds/removes members. |
| `POST` | `/v1/conversations/:chatId/group/leave` | `{ deleteAfter?: boolean }` | Leaves a group (optionally deleting it locally afterwards). |
| `POST` | `/v1/conversations/:chatId/group/disband` | `{ deleteAfter?: boolean }` | Disbands a group (creator only). |
| `DELETE` | `/v1/conversations/:chatId/group` | — | Deletes a previously left group. |
| `GET` | `/v1/threema-settings` | — | Returns Threema account, device, privacy, and blocklist settings. |
| `PATCH` | `/v1/threema-settings` | `{ nickname?, deviceName?, sendReadReceipts?, sendTypingIndicator?, blockUnknown?, blockedIdentities? }` | Updates Threema account & privacy settings. |

---

## 7. WebGUI Services (`webgui` scope)

| Method | Path | Body / Response | Description |
|---|---|---|---|
| `GET` | `/v1/ui-prefs` | Returns `{ theme, colorScheme, font, linkPreviewEnabled, cleanLinksOnPaste, wordPredictEnabled, …, revision, updatedAtMs }` | Reads synced UI appearance & composer preferences from `core-meta.sqlite` (`wordPredictEnabled` defaults to `false`). |
| `PATCH` | `/v1/ui-prefs` | Body: `{ theme?, colorScheme?, font?, linkPreviewEnabled?, cleanLinksOnPaste?, wordPredictEnabled?, wordPredictSensitivity?, … }` | Persists updated prefs and broadcasts a `webgui`-only `ui.prefs.updated` event on `/v1/events`. |
| `POST` | `/v1/link-preview` | Body: `{ url }` → `{ found, preview? }` | SSRF-hardened metadata lookup (YouTube, X, general web OpenGraph/HTML) returning formatted preview text. |
| `GET` | `/v1/dictation/status` | Returns `{ enabled, defaultProvider, defaultLanguage, defaultCleanup, providers, audio, activeSessions, maxConcurrentSessions }` | Secret-free STT dictation readiness, provider circuit states, and audio contract (`pcm_s16le`, 16 kHz, mono). |
| `GET` | `/v1/predict/status` | Returns `{ available, disabled?, fastApi, wordBase, … }` | Secret-free status of optional server-side prediction backends (returns `{ available: false, disabled: true }` by default unless `predict.enabled: true`). |
| `POST` | `/v1/predict` | Body: `{ chatId, draft }` → `{ choices?, suffix?, disabled? }` | Optional empty-composer reply suggestions (up to 3 choices) or continuation (`webgui` scope only; disabled by default). |
| `POST` | `/v1/predict/word` | Body: `{ chatId, before, prefix }` → `{ suffix, confidence?, disabled? }` | Optional single-word completion via local loopback base model (`webgui` scope only; disabled by default). |
| `POST` | `/v1/predict/stream` | Body: `{ chatId, draft }` → `text/event-stream` (or `{ suffix: null, disabled: true }`) | Optional while-typing streaming continuation over SSE (`webgui` scope only; disabled by default). |

---

## 8. WebSocket Streams

### Event Stream: `WS /v1/events?afterSeq=<n>`

- **Scope:** `webgui`, `assist`, `bot` (every event is filtered server-side by the principal's scope before serialization).
- **Cursor Replay:** Pass `afterSeq=0` (or the last seen `seq`, or `health.lastEventSeq` to start at the live tail). The server replays up to 1,000 buffered events from `event_log` before streaming live events.
- **Frame Format:**
  ```json
  {
    "seq": 42,
    "type": "message.received",
    "chatId": "contact:ABCD1234",
    "payload": { "...": "..." },
    "createdAtMs": 1765645000000
  }
  ```
- **Event Types:** `message.received`, `message.sent`, `message.status`, `message.updated`, `message.deleted`, `conversation.updated`, `connection.state`, `ui.prefs.updated` (`webgui` scope only).
- **Backpressure:** Each connection has a bounded outbound queue (default 256 frames). Slow consumers are closed with WebSocket close code `4008` and should reconnect with `?afterSeq=<lastProcessedSeq>`.

### Voice Dictation Stream: `WS /v1/dictation`

- **Scope:** `webgui` only (`503` if dictation is not configured).
- **Audio Contract:** Binary WebSocket frames containing raw `pcm_s16le` (signed 16-bit little-endian PCM), `16,000 Hz`, `1` channel (max 64 KiB per frame).
- **Lifecycle:**
  1. Client sends JSON control frame: `{ "type": "start", "provider"?: "elevenlabs", "language"?: "de", "cleanup"?: "clean" | "verbatim" }`.
  2. Server connects to upstream provider and replies `{ "type": "ready", "sessionId", "provider", "mode" }`.
  3. Client streams binary PCM16 frames; server forwards `{ "type": "partial", "text" }` and `{ "type": "transcript", "text" }` frames.
  4. Client sends `{ "type": "stop" }` for lossless drain (or `{ "type": "cancel" }` for immediate abort).
  5. Server emits any final committed `{ "type": "transcript", "text" }`, then `{ "type": "done" }` and closes cleanly.
