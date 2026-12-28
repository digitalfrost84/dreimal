# Changelog

All notable changes to **Dreimal** are documented in this file.

## [0.4.2] — 2026-12-28

### Fixed & Improved
- **Live Remote & Synced Message Updates:** Incoming and multi-device-synced emoji reactions, message edits, deletes for everyone, poll votes, and delivery/read receipts now emit deduplicated live `message.updated` / `message.status` events across both conversation previews and open chat windows — including non-monotonic reaction toggles, in-place patching for scrolled-up older messages, and automatic active-chat reconciliation on WebSocket reconnect.
- **Link Preview Caching & Send Grace Window:** Adds a client-side LRU link-preview cache, coalesces duplicate preview lookups, and bounds the pre-send preview grace window so pasted URLs resolve smoothly without redundant requests or send stalls.
- **ElevenLabs Dictation Filtering & Tail Commits:** Enables ElevenLabs background-audio filtering by default, uses the provider's default VAD threshold, and avoids empty trailing commits on dictation stop.

## [0.4.1] — 2026-12-19

### Added & Improved
- **Inline Audio & Video Playback:** Plays attached audio and video files directly inside message bubbles with HTTP `Range` seeking, SQLite fallback resolution for older media, and a fix for lazy-loaded audio stalls in WebView2.
- **Reliable Back Navigation & Quote Jumps:** Back navigation (`#back-btn` and browser Back) consistently returns to the chat list after deep-links, notification jumps, and group-member navigation, and quote jumps no longer overshoot their target message.
- **Persistent Workspace State & Draft Safety:** Restores active chat, sidebar tab, per-chat scroll anchor, and unsent message drafts across reloads without clobbering state during cold boot or transient search/archive views, and preserves drafts across message-edit mode switches.
- **Desktop Multi-Pane Standby & Monitor Clamping:** Keeps the desktop sidebar width stable with a dedicated standby view when no chat is selected, aligns desktop edge controls flush to viewport boundaries, and clamps restored Windows Desktop window geometry onto currently attached monitors.
- **Accessibility, Keyboard Navigation & Contrast:** Adds roving-tabindex keyboard navigation for chat lists, tabs, and radio groups, ARIA combobox semantics for emoji and `@mention` popovers, explicit confirmation modals for destructive actions with safe default focus, static toggle labels with undo toasts, stronger light-theme accent contrast, `prefers-contrast: more` and `forced-colors: active` support, `≥ 12 px` readable text minimums, and `44 × 44 px` touch targets on mobile.

## [0.4.0] — 2026-12-16

### Added & Improved
- **Android Web Share Target (`/share`):** Share links and text from any Android app directly into a chosen Dreimal chat.
- **Mobile Touch Long-Press, Share Via & Star Message:** Reliable touch long-press action sheet with message bookmarking (*Star Message*) and native OS *Share Via* forwarding.
- **Unified Twemoji Rendering:** Consistent self-hosted Twemoji presentation across composer, chat bubbles, previews, and UI with automated consistency tests.
- **Unified Contact & Group Info Dialog:** Combined info and management controls (edit, block, group members, rename, leave/disband) into one clean dialog.
- **File Drag-and-Drop & Unicode Downloads:** Full HTML5 file drag-and-drop support in the Windows Desktop WebView2 client and WebGUI, RFC 5987 Unicode `Content-Disposition` attachment downloads, and an optional-caption placeholder hint when files are staged.
- **Opt-In Text & Reply Prediction (Off by Default):** Supports two separate opt-in modes — while-typing completion (offline browser WASM n-gram or any OpenAI-compatible LLM / local loopback `llama-server`) and up to 3 context-aware reply chips in an empty composer — completely disabled by default on both server and WebGUI and documented in [docs/WEBGUI.md](docs/WEBGUI.md) and [docs/OPERATIONS.md](docs/OPERATIONS.md).

## [0.3.0] — 2026-12-13

Initial release of **Dreimal**.

### Highlights
- **Isolated Threema 2.0 Multi-Device Daemon (`src/`):** Per-identity Node.js 24 backend with one-command `pnpm run init` setup, scoped Bearer auth (`webgui` / `assist` / `bot`), TLS SPKI certificate pinning across `fetch` and `WebSocket`, WAL SQLite idempotency ledger (`core-meta.sqlite`, `0600`), bounded message read-ahead cache, and SSRF-hardened link previews (including YouTube timestamp chapter & caption context).
- **Zero-Build WebGUI & Mobile Web App (`web/`):** Full Threema 2.0 messaging UX (quotes/replies, reactions, inline edit + history, delete for everyone/local, multi-target forward, polls, `@mentions`, typing indicators, archive view, unread divider, full-text search, account/privacy settings), 11 WCAG-tested themes, 18 self-hosted SIL OFL fonts with comfortable dark-mode optical weights, cross-device preference sync (`/v1/ui-prefs`), IndexedDB warm history cache, durable offline outbox, and shell-only Service Worker.
- **Clean Links on Paste (`web/clean-links.js`):** Automatically strips tracking parameters on paste using Brave's open-source `clean-urls.json` ruleset + global click IDs (`fbclid`, `gclid`, `msclkid`, …) + Amazon `/dp/<ASIN>` path cleanup, with one-click *Original* restore and a synced toggle (enabled by default).
- **Voice Dictation (`src/stt/`, `web/dictation.js`):** Off-main-thread `AudioWorklet` streaming 16 kHz mono PCM16 over `WS /v1/dictation` with per-provider circuit breakers, ElevenLabs Scribe v2 Realtime & Scribe v3 Live support, and a generic OpenAI-compatible `/audio/transcriptions` batch adapter (Groq, DeepInfra, OpenAI, Fireworks, Mistral, custom/local Whisper) configurable directly in the WebGUI.
- **Windows Desktop Client (`desktop/`):** Dual-mode Tauri v2 (Rust + WebView2) app supporting both remote server mode (~5–15 MB tray idle with native Rust WebSocket Toast notifications) and bundled local standalone mode with in-app QR Device Join pairing and Windows Credential Manager storage.
- **Optional OpenClaw Channel Bridge (`packages/openclaw-dreimal/`):** Native OpenClaw channel plugin supporting both dedicated `bot` Threema IDs and allowlisted personal `assist` accounts with Markdown-to-Threema formatting and idempotent delivery.
