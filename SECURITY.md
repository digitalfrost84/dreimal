# Security Policy

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via **[GitHub Security Advisories](https://github.com/digitalfrost84/dreimal/security/advisories/new)** on this repository. Include:

- Affected component (daemon auth/API, TLS SPKI pinning, link preview SSRF checks, WebGUI/CSP/Service Worker, Windows Desktop client, or OpenClaw plugin)
- Steps to reproduce or a minimal proof of concept
- Impact assessment and any suggested mitigation

## Security Architecture & Scope

Dreimal is designed around defense-in-depth boundaries:

- **Process & key isolation:** One daemon process per Threema ID; `threema.sqlite`, cryptographic keys, and `core-meta.sqlite` stay strictly on the server and never enter the browser.
- **File permissions (`0600`):** Startup refuses config, database passphrase, or STT key files readable by group/others.
- **TLS SPKI pinning:** Pinned `undici` dispatcher for Threema HTTP and WebSocket connections (`src/tls-pinning.ts`).
- **Scoped auth & web hardening:** Constant-time SHA-256 Bearer tokens (`webgui`, `assist`, `bot`), HttpOnly `SameSite=Strict` session cookies, Fetch Metadata CSRF/XS-Leak blocking, strict CSP + Trusted Types, and shell-only Service Worker caching.
- **SSRF protection:** Link previews resolve DNS before connecting and reject loopback, RFC1918, CGNAT/Tailscale, link-local/metadata, non-global IPv6, and local domain suffixes.
- **Windows Desktop:** Secrets are stored exclusively in Windows Credential Manager (`org.dreimal.desktop`), and remote WebGUI windows run without Tauri IPC access.

## Out of Scope

- Vulnerabilities inside upstream Threema protocols or vendored `libthreema` / `threema-desktop` binaries (report directly to Threema GmbH).
- Deployments running the WebGUI over unencrypted HTTP on untrusted networks.
