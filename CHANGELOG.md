# Changelog

All notable changes to **Dreimal** are documented in this file.

## [0.3.0] — 2026-12-13

Initial release of **Dreimal**.

### Highlights
- **Isolated Threema 2.0 Multi-Device Daemon (`src/`):** Per-identity Node.js 24 backend with one-command `pnpm run init` setup, scoped Bearer auth (`webgui` / `assist` / `bot`), TLS SPKI certificate pinning across `fetch` and `WebSocket`, WAL SQLite idempotency ledger (`core-meta.sqlite`, `0600`), bounded message read-ahead cache, and SSRF-hardened link previews (including YouTube timestamp chapter & caption context).
- **Zero-Build WebGUI & Mobile Web App (`web/`):** Full Threema 2.0 messaging UX (quotes/replies, reactions, inline edit + history, delete for everyone/local, multi-target forward, polls, `@mentions`, typing indicators, archive view, unread divider, full-text search, account/privacy settings), 11 WCAG-tested themes, 18 self-hosted SIL OFL fonts with comfortable dark-mode optical weights, cross-device preference sync (`/v1/ui-prefs`), IndexedDB warm history cache, durable offline outbox, and shell-only Service Worker.
- **Clean Links on Paste (`web/clean-links.js`):** Automatically strips tracking parameters on paste using Brave's open-source `clean-urls.json` ruleset + global click IDs (`fbclid`, `gclid`, `msclkid`, …) + Amazon `/dp/<ASIN>` path cleanup, with one-click *Original* restore and a synced toggle (enabled by default).
- **Voice Dictation (`src/stt/`, `web/dictation.js`):** Off-main-thread `AudioWorklet` streaming 16 kHz mono PCM16 over `WS /v1/dictation` with per-provider circuit breakers, ElevenLabs Scribe v2 Realtime & Scribe v3 Live support, and a generic OpenAI-compatible `/audio/transcriptions` batch adapter (Groq, DeepInfra, OpenAI, Fireworks, Mistral, custom/local Whisper) configurable directly in the WebGUI.
- **Windows Desktop Client (`desktop/`):** Dual-mode Tauri v2 (Rust + WebView2) app supporting both remote server mode (~5–15 MB tray idle with native Rust WebSocket Toast notifications) and bundled local standalone mode with in-app QR Device Join pairing and Windows Credential Manager storage.
- **Optional OpenClaw Channel Bridge (`packages/openclaw-dreimal/`):** Native OpenClaw channel plugin supporting both dedicated `bot` Threema IDs and allowlisted personal `assist` accounts with Markdown-to-Threema formatting and idempotent delivery.
