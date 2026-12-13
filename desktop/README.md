# Dreimal Desktop (Windows — Tauri v2, Dual-Mode)

Lightweight Dual-Mode Windows desktop app for **Dreimal** built with **Tauri v2 (Rust + Windows WebView2)**.

## Two Modes

1. **Remote Server — Thin Client (Prebuilt GitHub Release Installer):**
   - Connects to an existing `dreimal` daemon over HTTPS (e.g. `https://your-server.example.com:18820`).
   - Contains **zero** third-party Threema binaries (100% pure Tauri/Rust client, ~5 MB installer) and is published directly under GitHub Releases.
   - Zero local Node process spawned; closing the chat window unloads WebView2 (~5–15 MB RAM idle in tray) while the native Rust WebSocket keeps tray badges and Windows Toast Notifications active.
2. **Local (All-in-One Standalone — Self-Build):**
   - No external server required. Bundles Node 24 (`node.exe`), `dreimal`, `threema-backend.cjs`, `libthreema_bg.wasm`, and Windows x64 N-API builds of `better-sqlcipher` (BearSSL) and `argon2`.
   - Not redistributed as a prebuilt binary because it embeds Threema's runtime; build locally using the instructions below.
   - In-app **QR Code + 3-Emoji Verification** Device Join wizard pairs directly with your Threema mobile app and runs `dreimal` as a hidden (`CREATE_NO_WINDOW`) local sidecar on `127.0.0.1:<ephemeral-port>`.

## Security & Windows Integration

- **Zero Tauri IPC privileges on the chat window:** `capabilities/default.json` grants IPC exclusively to the local `settings` window.
- **Strict origin lock:** External links inside chats open in Windows' default browser.
- **Windows Credential Manager:** Both remote and local secrets live exclusively in Windows Credential Manager (`org.dreimal.desktop`), never in `config.json`.
- **Persistent 30-day WebView2 session cookie** (`SetExpires` from `Max-Age`) + origin-scoped microphone permission for AudioWorklet dictation.
- **Native Windows Toast Notifications** (works both installed via NSIS and as portable `.exe`, click jumps directly to `#chat=<chatId>`), System Tray (normal / unread / offline), Single-Instance, quiet `--autostart`, remembered window geometry.

## Building

### Cross-compile Windows NSIS installer on Linux

Requires `rustup` (`x86_64-pc-windows-msvc`), `cargo-xwin`, `clang`, `lld`, `llvm`, `nsis`, and `pnpm`:

1. Stage the Windows core bundle into `desktop/src-tauri/resources/core/` (`node.exe`, `dreimal/` `src/` + `web/` + JS `node_modules`, and `runtime/` with `threema-backend.cjs`, `libthreema_bg.wasm`, `better-sqlcipher`, and `argon2` Windows x64 prebuilds).
2. Build:
   ```bash
   cd desktop
   pnpm install
   pnpm run build:win-xwin
   ```

### Native build on Windows

```powershell
cd desktop
pnpm install
pnpm run build
```

### Unit tests (Rust state machine & config)

```bash
cd desktop/src-tauri
cargo test --lib
```
