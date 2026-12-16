<div align="center">

<img src="web/icon-192.png" alt="Dreimal" width="76" height="76">

# Dreimal

**Self-hosted web & mobile app, Windows desktop client, and API server for Threema 2.0.**

[Deutsch](README.md) · **English**

[![CI](https://github.com/digitalfrost84/dreimal/actions/workflows/ci.yml/badge.svg)](https://github.com/digitalfrost84/dreimal/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2024-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Desktop](https://img.shields.io/badge/Desktop-Tauri%20v2-24C8DB?logo=tauri&logoColor=white)](desktop/README.md)
[![Web App](https://img.shields.io/badge/Web%20App-Desktop%20%26%20Mobile-111111)](docs/WEBGUI.md)
[![License](https://img.shields.io/badge/License-PolyForm%20Noncommercial%201.0-blue)](LICENSE)

[Screenshots](#screenshots) · [Highlights](#highlights) · [Choose Your Setup](#choose-your-setup) · [Quick Start](#quick-start) · [Documentation](#documentation)

*Independent community project — not affiliated with or endorsed by Threema GmbH.*

</div>

---

## Screenshots

| WebGUI — Threema Dark | WebGUI — Nord Light |
|---|---|
| ![WebGUI Threema Dark](docs/screenshots/webgui-threema-dark.png) | ![WebGUI Nord Light](docs/screenshots/webgui-nord-light.png) |

| 11 Synced Themes (Light & Dark) | 18 Self-Hosted Fonts |
|---|---|
| ![Settings Themes](docs/screenshots/settings-themes.png) | ![Settings Fonts](docs/screenshots/settings-fonts.png) |

See **[docs/WEBGUI.md](docs/WEBGUI.md)** for the full theme, font, dictation, and mobile app gallery.

---

## Highlights

- **Own your keys & data:** Each Threema identity runs on your own server or PC — your keys and encrypted database stay on disk and never enter a browser.
- **Fast web & phone app:** Works right in any browser and can be added to your Android or iPhone home screen like a regular app (no app store needed). Instant chat switching, queues outgoing messages if you briefly lose signal, and loads zero third-party assets.
- **Crafted typography & themes:** **11 Light & Dark themes** (including a high-contrast theme for bright sunlight) and **18 self-hosted fonts** with balanced sizing and comfortable dark-mode reading — synced live across devices while text size stays device-local.
- **Everyday Threema 2.0 essentials:** Replies, reactions, editing, forwarding, polls, `@mentions`, voice notes, and optional speech-to-text dictation — plus paste helpers that automatically strip tracking parameters and attach SSRF-hardened link previews (title and short description as formatted text, including YouTube timestamp chapter/caption context and X posts) right in the composer.
- **Optional text & reply prediction (off by default):** Supports two separate opt-in modes — while-typing word/sentence completion (offline browser WASM n-gram or server LLM) and up to 3 context-aware reply chips in an empty composer ([setup guide](docs/WEBGUI.md#5-optional-text--reply-prediction-off-by-default)).
- **Lightweight Windows desktop app:** Optional [Windows client](desktop/README.md) with native tray notifications that drops to **~5–15 MB RAM** when idle in the tray.
- **Optional OpenClaw integration:** Bundle-ready [`openclaw-dreimal`](packages/openclaw-dreimal/README.md) channel plugin for AI bots or allowlisted personal assistance — completely optional.

---

## Choose Your Setup

Dreimal runs standalone — **neither Windows nor OpenClaw is required**.

| Setup | Best for | What you run |
|---|---|---|
| **1. Self-Hosted Server (Recommended)** | One always-on instance for **Desktop + Android + iOS** | Run Dreimal on a Linux host or VPS behind HTTPS ([docs/OPERATIONS.md](docs/OPERATIONS.md)), then open it in any browser — or add it to your phone's home screen like a native app (PWA). |
| **2. Windows Desktop Client** | Native Windows tray app (~5–15 MB idle RAM) | Download the prebuilt **Remote Thin Client** from [GitHub Releases](https://github.com/digitalfrost84/dreimal/releases) to connect to Setup 1 — or self-build **Local (All-in-One)** mode with your own Threema 2.0 runtime bundle ([desktop/README.md](desktop/README.md)). |
| **3. Optional: OpenClaw Bridge** | Connecting an AI agent or bot to Threema 2.0 | Add [`packages/openclaw-dreimal`](packages/openclaw-dreimal/README.md) to Setup 1 in dedicated `bot` or allowlisted `assist` mode. |

---

## Quick Start

**Prerequisites:** Node.js ≥ 24, `pnpm`, and your own Threema 2.0 runtime bundle in `~/.local/lib/dreimal/runtime/` (built once from upstream `threema-desktop`; step-by-step commands in [docs/OPERATIONS.md](docs/OPERATIONS.md#0-building-the-threema-20-runtime-bundle-first-time-setup)).

```bash
git clone https://github.com/digitalfrost84/dreimal.git
cd dreimal
pnpm install
```

1. **Initialize secrets & `0600` config in one command:**
   ```bash
   pnpm run init
   ```
   Creates `~/.config/dreimal/personal.json`, `~/.config/dreimal/personal.pass`, and your login token in `~/.config/dreimal/personal.webgui.token`.
2. **Pair as a Threema 2.0 companion:**
   ```bash
   node src/pair.ts --config ~/.config/dreimal/personal.json
   ```
3. **Start the daemon:**
   ```bash
   pnpm start -- --config ~/.config/dreimal/personal.json
   ```
4. Open `http://127.0.0.1:18820/` and sign in with the token from `~/.config/dreimal/personal.webgui.token` (put behind HTTPS to add it to your phone's home screen and use microphone dictation — see [docs/OPERATIONS.md](docs/OPERATIONS.md)).

---

## Documentation

All deep dives live in dedicated guides so this page stays readable:

| Guide | What's inside |
|---|---|
| **[Web App, Themes, Fonts & Dictation](docs/WEBGUI.md)** | Full gallery, all 11 themes & 18 fonts, typography & dark-mode ergonomics, automatic link previews, Clean Links on Paste, dictation, and optional text/reply prediction (off by default) |
| **[Architecture & Security Design](docs/ARCHITECTURE.md)** | Isolation boundaries, TLS SPKI pinning, idempotency, auth scopes, browser hardening, caching, and repository layout |
| **[Configuration & Operations](docs/OPERATIONS.md)** | Full config schema, `0600` permissions, `systemd`, HTTPS reverse proxy, STT providers, optional prediction setup, backups, and test commands |
| **[HTTP & WebSocket API](docs/API.md)** | Auth scopes, idempotency contract, `/auth/*` & `/v1/*` endpoints, and live event streams |
| **[Windows Desktop Client](desktop/README.md)** | Tauri v2 remote & local sidecar modes, tray architecture, Credential Manager, and build steps |
| **[OpenClaw Channel Plugin](packages/openclaw-dreimal/README.md)** | Dedicated `bot` vs. allowlisted `assist` setup, full `openclaw.json` config, and formatting |
| **[Security Policy](SECURITY.md)** | Vulnerability reporting and defense-in-depth scope |
| **[Changelog](CHANGELOG.md)** | Release history |

---

## License

Licensed under the **[PolyForm Noncommercial License 1.0.0](LICENSE)** (`PolyForm-Noncommercial-1.0.0`) — free to use, study, modify, and share for noncommercial purposes.

*Third-party notices:* This repository does not redistribute Threema binaries (users supply their own Threema 2.0 runtime under its upstream license). Bundled fonts use the SIL Open Font License (OFL); tracking-parameter cleanup rules derive from Brave's `clean-urls.json` (MPL-2.0).
