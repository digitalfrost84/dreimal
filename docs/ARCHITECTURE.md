# Dreimal — System Architecture

## 1. Design Overview

### Architecture at a Glance

```text
                      ┌────────────────────────────────────────────────────────┐
                      │            dreimal@<profile> (Node.js >= 24)           │
                      │                                                        │
Threema Servers ◄────┼──► TLS SPKI Pinning (pinned undici Agent: fetch + WS)  │
 (D2M / CSP /         │        │                                               │
  Mediator WS)        │        ▼                                               │
                      │   Vendored libthreema-wasm + better-sqlcipher          │
                      │   (adapter/threema-backend-adapter.ts)                 │
                      │        │                      │                        │
                      │        ▼                      ▼                        │
                      │   threema.sqlite        core-meta.sqlite (WAL, 0600)   │
                      │   (libthreema DB)       (idempotency, event_log,       │
                      │                          approvals, sessions, ui_prefs)│
                      │        │                      │                        │
                      │        └──────────┬───────────┘                        │
                      │                   ▼                                    │
                      │   Scoped Auth Engine (webgui / assist / bot)           │
                      │   HTTP API + WS /v1/events + WS /v1/dictation          │
                      └───────┬──────────────────┬──────────────────┬──────────┘
                              │                  │                  │
              ┌───────────────┘                  │                  └───────────────┐
              ▼                                  ▼                                  ▼
   WebGUI / PWA (`/`)                Windows Desktop Client              OpenClaw Channel Plugin
   - 11 themes, 18 OFL fonts         - Tauri v2 + WebView2 + Tray        (`packages/openclaw-dreimal`)
   - Offline outbox & IDB cache      - Remote or bundled local daemon    - Mode A: personal `assist`
   - AudioWorklet STT dictation      - ~5–15 MB RAM idle in tray         - Mode B: dedicated `bot` ID
   - Clean Links on Paste            - Windows Credential Manager
```

### Isolated Daemon per Threema ID + Thin Consumers

- **Single Authority per Identity:** Each Threema ID runs in its own isolated headless Node.js 24 daemon process (`dreimal@personal`, `dreimal@bot`). Each instance owns:
  - Its vendored `threema-desktop` runtime (`@threema/libthreema-wasm` + `Backend` + `better-sqlcipher` + `argon2`), loaded via `adapter/threema-backend-adapter.ts` compiled into `threema-backend.cjs`,
  - Its own `0700` profile directory (`keystorage.bin`, `threema.sqlite`, encrypted media blobs),
  - Its own `0600` SQLite WAL sidecar (`core-meta.sqlite`, managed by `src/meta-store.ts`) exclusively for daemon-owned metadata (outbound idempotency ledger, monotonic event log, single-use approvals, WebGUI sessions, and cross-device UI preferences). `dreimal` never directly mutates `threema.sqlite`.
- **Protocol Encapsulation:** All Threema 2.0 protocol details, D2M/CSP auth, Mediator WebSocket reconnects, SQLCipher decryption, and SPKI certificate pinning stay inside `dreimal`.
- **Three Thin Consumers on One API:**
  1. **WebGUI & PWA (`web/`):** Lightweight browser app talking exclusively to the local HTTP/WS API. Keys and the SQLCipher database never enter the browser.
  2. **Windows Desktop Client (`desktop/`):** Tauri v2 (Rust + WebView2) client supporting both remote-server mode and bundled local sidecar mode, using a native Rust WebSocket event client for tray state and Windows Toast Notifications (allowing WebView2 to be destroyed on close for ~5–15 MB idle RAM).
  3. **OpenClaw Channel Plugin (`packages/openclaw-dreimal/`):** Adapter built on `openclaw/plugin-sdk/channel-core` supporting:
     - **Mode B (Dedicated Bot ID):** Bot has its own Threema ID, profile directory, and `bot`-scoped token, isolated from personal chats.
     - **Mode A (Personal Assist):** Scoped `assist` token with explicit `readAllowlist` / `sendAllowlist` or single-use human-confirmed `approvalToken` bound to `(chatId, payloadHash)`.

---

## 2. Process, Repository & Module Layout

| Path | Description |
|---|---|
| `src/` | Node.js 24 TypeScript daemon: CLI (`cli.ts`), config (`config.ts`), pairing (`pair.ts`), HTTP/WS server (`server.ts`), auth (`auth.ts`), SQLite WAL sidecar (`meta-store.ts`), TLS SPKI pinning (`tls-pinning.ts`), history cache (`message-cache.ts`), link preview (`link-preview.ts`), and STT relay (`stt/`). |
| `adapter/` | Adapter source (`threema-backend-adapter.ts`) and Vite config bridging the daemon to the vendored `threema-desktop` / `libthreema-wasm` runtime. |
| `scripts/` | Deterministic adapter bundle builder (`build-adapter.mjs`), Brave `clean-urls.json` rules updater (`update-clean-urls.mjs`), and performance benchmark (`bench-perf.mjs`). |
| `web/` | Zero-build WebGUI/PWA (`index.html`, `app.js`, `clean-links.js`, `themes/`, `fonts/`, `sw.js`). |
| `desktop/` | Windows Tauri v2 (Rust + WebView2) desktop tray client ([desktop/README.md](../desktop/README.md)). |
| `packages/openclaw-dreimal/` | Optional OpenClaw channel plugin ([packages/openclaw-dreimal/README.md](../packages/openclaw-dreimal/README.md)). |
| `systemd/` | Parameterized user systemd service unit (`dreimal@.service`). |
| `test/` | `node:test` unit, security, HTTP/WS, theme contrast, layout, and Chromium UI tests. |
| `docs/` | Architecture, API reference, operations guide, WebGUI guide, and demo screenshots. |

```text
src/cli.ts (startup & graceful shutdown)
 ├── src/tls-pinning.ts              Installed FIRST: global pinned undici.Agent (fetch + WebSocket)
 ├── src/meta-store.ts               SQLite WAL sidecar (node:sqlite), crash -> 'unknown' recovery
 ├── runtimeDir/threema-backend.cjs  Vendored libthreema-wasm + adapter/threema-backend-adapter.ts
 ├── src/auth.ts                     Constant-time SHA-256 Bearer auth + fail-closed scope policy
 ├── src/stt/                        Optional provider-agnostic STT dictation relay (separate TLS)
 │    ├── registry.ts                Provider registry + 0600 API-key file checks
 │    ├── circuit-breaker.ts         Per-provider closed / open / half_open breaker
 │    ├── relay.ts                   Bounded WS relay (pcm_s16le 16 kHz mono, lossless drain)
 │    ├── transcript-cleanup.ts      Provider-agnostic disfluency cleanup
 │    ├── providers/elevenlabs.ts         ElevenLabs Scribe v2 Realtime & Scribe v3 Live adapter
 │    └── providers/openai-compatible.ts  Generic OpenAI-compatible /audio/transcriptions batch adapter
 └── src/server.ts                   HTTP + WS server
      ├── src/message-cache.ts       Bounded LRU per-chat message history cache + async read-ahead
      └── src/link-preview.ts        SSRF-hardened URL metadata fetcher (private IPs & local DNS blocked)
```

### Startup Ordering (Fail-Closed)

`src/cli.ts` enforces a strict boot sequence:
1. Validate `0600` permissions on config and password files (`src/config.ts`).
2. Install fail-closed TLS SPKI pinning (`installPinnedNetwork`) **before** loading or initializing `threema-backend.cjs`.
3. Open `core-meta.sqlite` (WAL, `synchronous = FULL`, `0600`) and run `recoverInFlight()` to transition any lingering `reserved` sends from a prior crash to `unknown`.
4. Load the vendored backend adapter from `runtimeDir` (`threema-backend.cjs` + `libthreema_bg.wasm`).
5. Start `ThreemaCoreServer` (`HTTP` + `WS /v1/events` + optional `WS /v1/dictation`).

On `SIGTERM`/`SIGINT`, shutdown closes the HTTP/WS server, runtime adapter, SQLite meta store, and pinned undici agent cleanly.

---

## 3. Security Boundaries & Auth Scopes

Every `/v1/*` endpoint requires either `Authorization: Bearer <token>` or a valid WebGUI HttpOnly session cookie (minted via `POST /auth/login` with a `webgui` token). Bearer tokens are verified in constant time (`crypto.timingSafeEqual`) across the entire token table against SHA-256 digests stored in the `0600` daemon config. Trust is never derived from source IP alone.

### Token Scope Matrix (`src/auth.ts`)

| Token Scope | Allowed `profileKind` | Read / Media / Events | Outbound Send | WebGUI-Only Features (Settings, Dictation, Link Preview, Approvals, UI Prefs, Mutations) |
|---|---|---|---|---|
| `webgui` | `personal` or `bot` | All chats in bound profile | All chats in bound profile | Allowed |
| `assist` | `personal` or `bot` | **Deny-by-default**; only `chatId ∈ readAllowlist` | Allowed only if `chatId ∈ sendAllowlist` **OR** valid single-use `approvalToken` bound to `(chatId, payloadHash)` | Denied (`403`) |
| `bot` | **`bot` only** (hard-denied on `personal`) | All DMs & `chatId ∈ groupAllowlist` | All DMs & `chatId ∈ groupAllowlist` | Denied (`403`) |

### Browser / WebGUI Hardening (`src/server.ts`)

- **Fetch Metadata CSRF/XS-Leak Guard:** Enforced **before** authentication on both HTTP and WebSocket upgrades (`Sec-Fetch-Site` must be `same-origin` or `none` for browser requests; non-browser API clients without `Sec-Fetch-Site` pass through).
- **Session Cookies:** Opaque 30-day sessions hashed (SHA-256) in `core-meta.sqlite` (`web_sessions`, max 32 sessions, sliding refresh). Uses `__Host-threema_session` with `HttpOnly; SameSite=Strict; Secure` over HTTPS (`X-Forwarded-Proto: https` or TLS socket), and `threema_session` on plain loopback HTTP. `POST /auth/logout` deletes the session and sends `Clear-Site-Data: "cookies", "storage", "cache"`.
- **Strict CSP & Trusted Types:** Static assets are served with `default-src 'none'`, `script-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'`, and `require-trusted-types-for 'script'`. Twemoji SVGs are served sandboxed (`default-src 'none'; sandbox`).
- **Permissions Policy:** `camera=(), geolocation=(), microphone=()` on API responses; `microphone=(self)` solely on static WebGUI assets to permit `AudioWorklet` dictation.

---

## 4. TLS SPKI Pinning (`src/tls-pinning.ts`)

1. `onUpdatePublicKeyPins(pins)` atomically replaces an immutable `DomainCertificatePin[]` snapshot in memory, re-validates all previously observed leaf certificates (up to 512 cached), and destroys the previous pooled `undici.Agent` so cached TLS sessions cannot outlive a pin rotation.
2. A global `undici.Agent` installed via `setGlobalDispatcher()` — plus pinned `globalThis.fetch`, `globalThis.FormData`, and `globalThis.WebSocket` wrappers — enforces `rejectUnauthorized: true` and a custom `checkServerIdentity(hostname, peerCert)`:
   - Always runs Node's standard `tls.checkServerIdentity(hostname, peerCert)` (CA chain + hostname/SAN check) first.
   - If `!isOnPrem` and pins are not yet loaded: **fails closed** (`ERR_TLS_PINS_NOT_INITIALIZED`).
   - Matches `hostname` against `pin.fqdn` using `exact` or single-label wildcard `include-subdomains` (`[^.]*`).
   - Computes DER SPKI SHA-256 via `new crypto.X509Certificate(peerCert.raw).publicKey.export({ type: 'spki', format: 'der' })` and compares in constant time (`timingSafeEqual`).
   - Any mismatch aborts immediately with `ERR_TLS_SPKI_PIN_MISMATCH`.

> **Isolated Transport for Non-Threema Upstreams:** External services such as ElevenLabs STT (`src/stt/providers/elevenlabs.ts`) and SSRF-hardened link previews (`src/link-preview.ts`) use their own dedicated standard-TLS clients rather than inheriting Threema's pinned dispatcher.

---

## 5. Persistence, Idempotency & Caching

### Sidecar Database (`core-meta.sqlite`, `src/meta-store.ts`)

Opened with `PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;` and `chmod 0600`:

| Table | Purpose | Retention / Bounds |
|---|---|---|
| `outbound_idempotency` | Tracks `(client_key, chat_id, payload_hash, state, threema_msg_id)` across `reserved` → `acked` / `unknown` | 30 days for `acked`/`unknown` |
| `event_log` | Strictly monotonic `AUTOINCREMENT` `seq` with optional `UNIQUE dedupe_key` for WS replay (`?afterSeq=`) | Max 10,000 events / 30 days (monotonic `seq` preserved via `sqlite_sequence`) |
| `approvals` | Single-use `assist` send approvals bound to `(token_hash, chat_id, payload_hash, expires_at_ms)` | Swept after expiry |
| `web_sessions` | Hashed WebGUI session cookies (`session_hash`, `token_id`, sliding expiry) | Max 32 active sessions, 30-day TTL |
| `ui_prefs` | Singleton (`id = 1`) synced `{ theme, color_scheme, font, revision }` | Single row |

### Outbound Idempotency State Machine

1. Client sends `POST /v1/conversations/:chatId/messages` (or `/files`) with mandatory `Idempotency-Key` (8–128 chars).
2. Daemon computes canonical SHA-256 `payload_hash` and atomically calls `reserveSend()` (`BEGIN IMMEDIATE`):
   - Unknown key → inserts `state = 'reserved'`.
   - Existing key with different `chatId` or `payload_hash` → `409 IDEMPOTENCY_PAYLOAD_MISMATCH`.
   - Existing key in `acked` → `200 OK` (`replayed: true`) with original `threemaMessageId` (no duplicate send).
   - Existing key in `reserved` or `unknown` → `409 IN_FLIGHT_OR_UNKNOWN` (never blindly re-dispatches).
3. Daemon invokes the runtime send method under a bounded timeout (`sendTimeoutMs`).
4. On success: atomically transitions `reserved → acked` and appends `message.sent` to `event_log`.
5. On timeout/ambiguous error (or daemon restart): transitions `reserved → unknown` (`504 SEND_OUTCOME_UNKNOWN`). Clients reconcile via `GET .../messages` before retrying with a new key.

### Performance Layer (`src/message-cache.ts` & `src/server.ts`)

- **Message History Read-Ahead Cache:** Bounded per-chat LRU cache (default 32 chats × 2,000 messages) in RAM. Latest-page requests always read fresh from `runtime.getMessages()` and merge without evicting older pages; upward scroll (`?before=`) serves in < 1 ms from RAM while asynchronously prefetching deeper pages.
- **Static Asset & JSON Compression:** `fstat`-pinned static asset cache (max 256 entries) with strong ETag `304 Not Modified`, lazy Brotli (quality 5) / gzip caching, and dynamic Brotli (quality 1) / gzip on JSON payloads ≥ 1 KiB.
- **Bounded WebSocket Queues:** Each `/v1/events` subscriber has a bounded outbound queue (default 256 messages); slow consumers are disconnected with close code `4008` and resume cleanly from their last processed `seq`.

---

## 6. Adapter Build Pipeline (`scripts/build-adapter.mjs`)

To keep the upstream vendored `threema-desktop` bundle immutable while iterating on `adapter/threema-backend-adapter.ts`:
- `scripts/build-adapter.mjs` extracts the vendored prefix before `// === THREEMA-CORE ADAPTER BOUNDARY ===` (or `let wasmInitialized = false;`).
- Transpiles `adapter/threema-backend-adapter.ts` via TypeScript (`ES2022`), resolves Vite compile-time `import.meta.env.*` defines, and wraps the adapter in a scoped IIFE so symbols never collide with the upstream bundle.
- Runs `node --check` and a clean subprocess `require()` smoke test (`createThreemaBackendAdapter` & `pairThreemaProfile` exports verified) before creating a `0600` backup and atomically replacing `threema-backend.cjs`.
