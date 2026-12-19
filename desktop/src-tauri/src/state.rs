use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use url::Url;

pub const DEFAULT_SERVER_URL: &str = "https://localhost:18820";
pub const APP_AUMID: &str = "org.dreimal.desktop";
const MAX_SEEN_MESSAGE_IDS: usize = 256;
const MAX_PREVIEW_CHARS: usize = 180;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionMode {
    /// Connects to an external `dreimal` daemon (default for backward compat with older configs).
    #[default]
    Remote,
    /// Runs the bundled `dreimal` Node daemon locally on `127.0.0.1:<ephemeral-port>`.
    Local,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum IdleMode {
    /// Destroys WebView2 when the user closes the chat window (~5-15 MB RAM in tray).
    #[default]
    UnloadWebview,
    /// Keeps WebView2 hidden in the background for instant reopen (~80-150 MB RAM).
    HideToTray,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionState {
    #[default]
    Disconnected,
    Connecting,
    Connected,
    AuthFailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowGeometry {
    pub width: u32,
    pub height: u32,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub maximized: bool,
}

impl Default for WindowGeometry {
    fn default() -> Self {
        Self {
            width: 1180,
            height: 780,
            x: None,
            y: None,
            maximized: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl WindowGeometry {
    /// Clamps persisted geometry to sane desktop bounds so a disconnected monitor
    /// or corrupt config file can never leave the window invisible or tiny.
    pub fn sanitized(self) -> Self {
        let width = self.width.clamp(420, 3840);
        let height = self.height.clamp(420, 2160);
        let x = self.x.filter(|&v| (-4096..=8192).contains(&v));
        let y = self.y.filter(|&v| (-2160..=4320).contains(&v));
        Self {
            width,
            height,
            x,
            y,
            maximized: self.maximized,
        }
    }

    /// Clamps persisted window geometry against the currently attached monitors
    /// (logical DIP rectangles). If the saved top bar no longer intersects any
    /// attached monitor (e.g. a secondary display was unplugged), clears `(x, y)`
    /// so the window opens centered on the primary display instead of off-screen.
    pub fn clamp_to_monitors(self, monitors: &[MonitorRect]) -> Self {
        let base = self.sanitized();
        if monitors.is_empty() {
            return base;
        }
        let (Some(x), Some(y)) = (base.x, base.y) else {
            let primary = monitors[0];
            return Self {
                width: base.width.min(primary.width.max(420)),
                height: base.height.min(primary.height.max(420)),
                x: None,
                y: None,
                maximized: base.maximized,
            };
        };

        let w = i64::from(base.width);
        let h = i64::from(base.height);
        let wx1 = i64::from(x);
        let wy1 = i64::from(y);
        let wx2 = wx1 + w;
        // Require at least 120x40 logical px of the top window band to be reachable
        let titlebar_bottom = wy1 + 60_i64.min(h);

        let visible_monitor = monitors.iter().find(|m| {
            let mx1 = i64::from(m.x);
            let my1 = i64::from(m.y);
            let mx2 = mx1 + i64::from(m.width);
            let my2 = my1 + i64::from(m.height);
            let overlap_x = wx2.min(mx2) - wx1.max(mx1);
            let overlap_y = titlebar_bottom.min(my2) - wy1.max(my1);
            overlap_x >= 120 && overlap_y >= 32
        });

        if let Some(mon) = visible_monitor {
            let max_w = mon.width.max(420);
            let max_h = mon.height.max(420);
            let clamped_w = base.width.min(max_w);
            let clamped_h = base.height.min(max_h);
            let min_y = mon.y;
            let max_y = mon.y + i32::try_from(mon.height.saturating_sub(48)).unwrap_or(0);
            Self {
                width: clamped_w,
                height: clamped_h,
                x: Some(x),
                y: Some(y.clamp(min_y, max_y.max(min_y))),
                maximized: base.maximized,
            }
        } else {
            let primary = monitors[0];
            Self {
                width: base.width.min(primary.width.max(420)),
                height: base.height.min(primary.height.max(420)),
                x: None,
                y: None,
                maximized: base.maximized,
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConversationMeta {
    pub chat_id: String,
    pub display_name: String,
    pub unread_count: u32,
    pub archived: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationPayload {
    pub chat_id: String,
    pub title: String,
    pub body: String,
    pub play_sound: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct NotificationPolicy {
    pub enabled: bool,
    pub show_preview: bool,
    pub play_sound: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSessionCookie {
    pub name: String,
    pub value: String,
    pub secure: bool,
    pub max_age_secs: u64,
}

/// Validates and normalizes the configured `dreimal` server URL.
/// Enforces HTTPS everywhere except loopback (`127.0.0.1` / `localhost` / `[::1]`) for local dev.
pub fn validate_server_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Bitte eine Server-URL eingeben.".to_string());
    }
    let mut parsed =
        Url::parse(trimmed).map_err(|e| format!("Ungültige Server-URL: {e}"))?;

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Server-URL darf keine Zugangsdaten enthalten.".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Server-URL darf keinen Query-String oder Fragment enthalten.".to_string());
    }

    let host = parsed
        .host_str()
        .ok_or_else(|| "Server-URL benötigt einen Hostnamen.".to_string())?
        .to_ascii_lowercase();

    match parsed.scheme() {
        "https" => {}
        "http" => {
            let is_loopback = host == "127.0.0.1" || host == "localhost" || host == "[::1]";
            if !is_loopback {
                return Err(
                    "Aus Sicherheitsgründen ist nur https:// erlaubt (http:// nur für localhost/127.0.0.1)."
                        .to_string(),
                );
            }
        }
        other => {
            return Err(format!("Nicht unterstütztes Protokoll '{other}' (nur https:// erlaubt)."));
        }
    }

    // Normalize to bare origin (no path)
    parsed.set_path("");
    Ok(parsed)
}

/// Checks whether `target` matches the exact `(scheme, host, effective_port)` of `base`.
pub fn is_same_origin(base: &Url, target: &Url) -> bool {
    if !base.scheme().eq_ignore_ascii_case(target.scheme()) {
        return false;
    }
    let base_host = match base.host_str() {
        Some(h) => h.to_ascii_lowercase(),
        None => return false,
    };
    let target_host = match target.host_str() {
        Some(h) => h.to_ascii_lowercase(),
        None => return false,
    };
    base_host == target_host && base.port_or_known_default() == target.port_or_known_default()
}

/// Checks whether the WebView2 chat window may navigate to `target` in-place.
/// Allows `about:blank` (used during WebView2 bootstrap / cookie seeding) and exact same-origin URLs only.
pub fn is_allowed_webview_navigation(base: &Url, target: &Url) -> bool {
    target.as_str() == "about:blank" || is_same_origin(base, target)
}

/// Validates a `dreimal` chatId against the canonical server-side grammar
/// (`contact:<8>`, `group:<8>:<16hex>`, `group:uid:<digits>`, `conv:<digits>`).
pub fn is_valid_chat_id(chat_id: &str) -> bool {
    if chat_id.is_empty() || chat_id.len() > 64 {
        return false;
    }
    if let Some(rest) = chat_id.strip_prefix("contact:") {
        return rest.len() == 8
            && rest
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'*');
    }
    if let Some(rest) = chat_id.strip_prefix("group:uid:") {
        return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some(rest) = chat_id.strip_prefix("group:") {
        let mut parts = rest.split(':');
        let (Some(creator), Some(gid), None) = (parts.next(), parts.next(), parts.next()) else {
            return false;
        };
        return creator.len() == 8
            && creator
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'*')
            && gid.len() == 16
            && gid
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    }
    if let Some(rest) = chat_id.strip_prefix("conv:") {
        return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

/// Percent-encodes a `chatId` for `#chat=<encoded>` matching JS `encodeURIComponent`.
pub fn encode_chat_fragment(chat_id: &str) -> String {
    let mut out = String::with_capacity(chat_id.len() + 8);
    for b in chat_id.bytes() {
        let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Builds the WebGUI URL, optionally deep-linking directly to `#chat=<encoded>`.
pub fn build_chat_url(base: &Url, chat_id: Option<&str>) -> Url {
    let mut url = base.clone();
    url.set_path("/");
    url.set_query(None);
    if let Some(id) = chat_id.filter(|id| is_valid_chat_id(id)) {
        url.set_fragment(Some(&format!("chat={}", encode_chat_fragment(id))));
    } else {
        url.set_fragment(None);
    }
    url
}

/// Builds the `/v1/events?afterSeq=<n>` WebSocket URL (`https` -> `wss`, `http` -> `ws`).
pub fn build_ws_events_url(base: &Url, after_seq: u64) -> Result<Url, String> {
    let mut ws = base.clone();
    let scheme = match base.scheme() {
        "https" => "wss",
        "http" => "ws",
        other => return Err(format!("Unsupported scheme for WebSocket: {other}")),
    };
    ws.set_scheme(scheme)
        .map_err(|_| "Failed to convert URL scheme to WebSocket".to_string())?;
    ws.set_path("/v1/events");
    ws.set_query(Some(&format!("afterSeq={after_seq}")));
    ws.set_fragment(None);
    Ok(ws)
}

/// Extracts `__Host-threema_session` or `threema_session` (plus `Max-Age` for persistent WebView2 storage)
/// from HTTP `Set-Cookie` header values.
pub fn parse_session_cookie<'a, I>(set_cookie_values: I) -> Option<ParsedSessionCookie>
where
    I: IntoIterator<Item = &'a str>,
{
    const DEFAULT_MAX_AGE_SECS: u64 = 30 * 24 * 60 * 60;

    for raw in set_cookie_values {
        let mut parts = raw.split(';').map(str::trim);
        let first = parts.next()?;
        let (name, value) = first.split_once('=')?;
        let name = name.trim();
        let value = value.trim();
        if (name == "__Host-threema_session" || name == "threema_session") && !value.is_empty() {
            let mut secure = false;
            let mut max_age_secs = DEFAULT_MAX_AGE_SECS;
            for attr in parts {
                if attr.eq_ignore_ascii_case("secure") {
                    secure = true;
                } else if let Some((k, v)) = attr.split_once('=') {
                    if k.trim().eq_ignore_ascii_case("max-age") {
                        if let Ok(secs) = v.trim().parse::<u64>() {
                            if secs > 0 {
                                max_age_secs = secs;
                            }
                        }
                    }
                }
            }
            return Some(ParsedSessionCookie {
                name: name.to_string(),
                value: value.to_string(),
                secure,
                max_age_secs,
            });
        }
    }
    None
}

/// Truncates text cleanly on UTF-8 scalar boundaries and normalizes whitespace for Windows Toasts.
pub fn sanitize_preview(raw: &str, max_chars: usize) -> String {
    let collapsed: String = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.is_empty() {
        return "Neue Nachricht".to_string();
    }
    let mut chars = collapsed.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{truncated}…")
    } else {
        truncated
    }
}

/// Formats the canonical Windows `HKCU\...\Run\Threema` command line with `--autostart`.
pub fn build_autostart_command(exe_path: &str) -> String {
    let clean = exe_path.trim().trim_matches('"');
    format!("\"{clean}\" --autostart")
}

/// Checks whether an existing Windows `Run\Threema` command string already targets `expected_exe`
/// (case-insensitive path comparison, tolerating quoted or unquoted paths) and includes `--autostart`.
pub fn autostart_target_matches(reg_cmd: &str, expected_exe: &str) -> bool {
    let trimmed = reg_cmd.trim();
    if trimmed.is_empty() {
        return false;
    }
    let (exe_part, rest) = if let Some(after_quote) = trimmed.strip_prefix('"') {
        match after_quote.split_once('"') {
            Some((p, r)) => (p.trim(), r.trim()),
            None => return false,
        }
    } else {
        match trimmed.split_once(char::is_whitespace) {
            Some((p, r)) => (p.trim(), r.trim()),
            None => (trimmed, ""),
        }
    };

    let norm_actual = exe_part.replace('/', "\\").to_ascii_lowercase();
    let norm_expected = expected_exe
        .trim()
        .trim_matches('"')
        .replace('/', "\\")
        .to_ascii_lowercase();

    norm_actual == norm_expected && rest.split_whitespace().any(|arg| arg == "--autostart")
}

/// Computes lowercase hex SHA-256 of `input` (matches `dreimal` `tokenSha256` format).
pub fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Generates 32 cryptographically random bytes encoded as 64 lowercase hex characters.
pub fn generate_random_hex_secret() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Builds the fail-closed local daemon `DaemonConfig` JSON consumed by `src/cli.ts` and `src/pair.ts`.
/// The plaintext token is NEVER written to this file — only its SHA-256 hash.
pub fn build_local_daemon_config_json(
    port: u16,
    profile_dir: &Path,
    password_file: &Path,
    runtime_dir: &Path,
    web_dir: &Path,
    token_sha256: &str,
) -> serde_json::Value {
    serde_json::json!({
        "profile": "desktop",
        "displayName": "Threema",
        "profileKind": "personal",
        "host": "127.0.0.1",
        "port": port,
        "profileDir": profile_dir.to_string_lossy(),
        "passwordFile": password_file.to_string_lossy(),
        "metaDbPath": profile_dir.join("core-meta.sqlite").to_string_lossy(),
        "runtimeDir": runtime_dir.to_string_lossy(),
        "webDir": web_dir.to_string_lossy(),
        "isOnPrem": false,
        "logLevel": "warn",
        "tokens": [
            {
                "id": "desktop-local",
                "scope": "webgui",
                "tokenSha256": token_sha256
            }
        ]
    })
}

/// Capped exponential backoff (1s -> 2s -> 4s -> 8s -> 15s).
pub fn compute_backoff_ms(attempt: u32) -> u64 {
    let shift = attempt.min(4);
    (1000u64 << shift).min(15_000)
}

/// Formats the Windows system tray hover tooltip.
pub fn format_tray_tooltip(
    conn: ConnectionState,
    display_name: Option<&str>,
    unread_total: u32,
) -> String {
    let label = display_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Threema");
    match conn {
        ConnectionState::Connected => {
            if unread_total == 0 {
                format!("{label} — Verbunden")
            } else if unread_total == 1 {
                format!("{label} — 1 ungelesene Nachricht")
            } else {
                format!("{label} — {unread_total} ungelesene Nachrichten")
            }
        }
        ConnectionState::Connecting => format!("{label} — Verbinde…"),
        ConnectionState::AuthFailed => format!("{label} — Anmeldung erforderlich"),
        ConnectionState::Disconnected => format!("{label} — Getrennt"),
    }
}

/// Tracks conversation metadata, total unread badge count, and toast deduplication.
#[derive(Debug, Default)]
pub struct UnreadTracker {
    conversations: HashMap<String, ConversationMeta>,
    seen_order: VecDeque<String>,
}

impl UnreadTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn replace_conversations(&mut self, list: Vec<ConversationMeta>) {
        self.conversations.clear();
        for c in list {
            self.conversations.insert(c.chat_id.clone(), c);
        }
    }

    pub fn total_unread(&self) -> u32 {
        self.conversations
            .values()
            .filter(|c| !c.archived)
            .map(|c| c.unread_count)
            .sum()
    }

    pub fn has_conversation(&self, chat_id: &str) -> bool {
        self.conversations.contains_key(chat_id)
    }

    /// Processes an incoming `message.received` event and decides whether a Windows Toast should fire.
    pub fn handle_message_received(
        &mut self,
        chat_id: &str,
        message_id: Option<&str>,
        preview: Option<&str>,
        unread_count: Option<u32>,
        main_window_focused: bool,
        policy: NotificationPolicy,
    ) -> Option<NotificationPayload> {
        if let Some(meta) = self.conversations.get_mut(chat_id) {
            if let Some(count) = unread_count {
                meta.unread_count = count;
            } else {
                meta.unread_count = meta.unread_count.saturating_add(1);
            }
        }

        // Dedupe by messageId across WebSocket reconnect replays
        if let Some(mid) = message_id.filter(|s| !s.is_empty()) {
            let key = format!("{chat_id}:{mid}");
            if self.seen_order.iter().any(|k| k == &key) {
                return None;
            }
            if self.seen_order.len() >= MAX_SEEN_MESSAGE_IDS {
                self.seen_order.pop_front();
            }
            self.seen_order.push_back(key);
        }

        if !policy.enabled || main_window_focused {
            return None;
        }

        let (title, archived) = match self.conversations.get(chat_id) {
            Some(meta) => (meta.display_name.clone(), meta.archived),
            None => ("Threema".to_string(), false),
        };

        if archived {
            return None;
        }

        let body = if policy.show_preview {
            sanitize_preview(preview.unwrap_or(""), MAX_PREVIEW_CHARS)
        } else {
            "Neue Nachricht".to_string()
        };

        Some(NotificationPayload {
            chat_id: chat_id.to_string(),
            title,
            body,
            play_sound: policy.play_sound,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_https_and_loopback_http_only() {
        let u = validate_server_url("https://threema.example.com:19443/").unwrap();
        assert_eq!(u.as_str(), "https://threema.example.com:19443/");

        assert!(validate_server_url("http://127.0.0.1:19001").is_ok());
        assert!(validate_server_url("http://localhost:19001").is_ok());

        assert!(validate_server_url("http://192.0.2.10:19001").is_err());
        assert!(validate_server_url("javascript:alert(1)").is_err());
        assert!(validate_server_url("https://user:pass@example.com").is_err());
        assert!(validate_server_url("https://example.com/?foo=bar").is_err());
        assert!(validate_server_url("https://example.com/#frag").is_err());
    }

    #[test]
    fn checks_same_origin_strictly() {
        let base = Url::parse("https://threema.example.com:19443/").unwrap();
        assert!(is_same_origin(
            &base,
            &Url::parse("https://threema.example.com:19443/#chat=contact%3AABCD1234")
                .unwrap()
        ));
        assert!(!is_same_origin(
            &base,
            &Url::parse("https://threema.example.com:18790/").unwrap()
        ));
        assert!(!is_same_origin(
            &base,
            &Url::parse("http://threema.example.com:19443/").unwrap()
        ));
        assert!(!is_same_origin(
            &base,
            &Url::parse("https://example.com/").unwrap()
        ));
        assert!(is_allowed_webview_navigation(
            &base,
            &Url::parse("about:blank").unwrap()
        ));
        assert!(!is_allowed_webview_navigation(
            &base,
            &Url::parse("https://example.com/").unwrap()
        ));
    }

    #[test]
    fn builds_chat_url_and_ws_url() {
        let base = validate_server_url("https://threema.example.com:19443").unwrap();
        assert_eq!(
            build_chat_url(&base, Some("contact:ABCD1234")).as_str(),
            "https://threema.example.com:19443/#chat=contact%3AABCD1234"
        );
        // Invalid chatId is ignored fail-closed
        assert_eq!(
            build_chat_url(&base, Some("javascript:alert(1)")).as_str(),
            "https://threema.example.com:19443/"
        );
        assert_eq!(
            build_ws_events_url(&base, 42).unwrap().as_str(),
            "wss://threema.example.com:19443/v1/events?afterSeq=42"
        );
    }

    #[test]
    fn parses_session_cookie_from_headers() {
        let headers = [
            "other=1; Path=/",
            "__Host-threema_session=abc123XYZ; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure",
        ];
        let parsed = parse_session_cookie(headers).unwrap();
        assert_eq!(parsed.name, "__Host-threema_session");
        assert_eq!(parsed.value, "abc123XYZ");
        assert!(parsed.secure);
        assert_eq!(parsed.max_age_secs, 2_592_000);
    }

    #[test]
    fn unread_tracker_dedupes_suppresses_and_masks_previews() {
        let mut tracker = UnreadTracker::new();
        tracker.replace_conversations(vec![
            ConversationMeta {
                chat_id: "contact:ABCD1234".into(),
                display_name: "Alice".into(),
                unread_count: 1,
                archived: false,
            },
            ConversationMeta {
                chat_id: "group:uid:42".into(),
                display_name: "Archiv".into(),
                unread_count: 5,
                archived: true,
            },
        ]);

        // Archived chats do not count toward tray badge
        assert_eq!(tracker.total_unread(), 1);

        let policy = NotificationPolicy {
            enabled: true,
            show_preview: true,
            play_sound: true,
        };

        // Normal inbound message while window unfocused -> toast fires
        let toast = tracker
            .handle_message_received(
                "contact:ABCD1234",
                Some("msg-1"),
                Some("Hallo   Alex!\nWie geht's?"),
                Some(2),
                false,
                policy,
            )
            .expect("should notify");
        assert_eq!(toast.title, "Alice");
        assert_eq!(toast.body, "Hallo Alex! Wie geht's?");
        assert_eq!(tracker.total_unread(), 2);

        // Duplicate replay of msg-1 -> suppressed
        assert!(tracker
            .handle_message_received(
                "contact:ABCD1234",
                Some("msg-1"),
                Some("Hallo Alex!"),
                Some(2),
                false,
                policy,
            )
            .is_none());

        // Window focused -> suppressed, unread still tracked
        assert!(tracker
            .handle_message_received(
                "contact:ABCD1234",
                Some("msg-2"),
                Some("Noch was"),
                Some(3),
                true,
                policy,
            )
            .is_none());
        assert_eq!(tracker.total_unread(), 3);

        // Archived chat -> suppressed
        assert!(tracker
            .handle_message_received(
                "group:uid:42",
                Some("msg-3"),
                Some("Leise"),
                Some(6),
                false,
                policy,
            )
            .is_none());

        // Preview disabled -> masked body
        let masked = tracker
            .handle_message_received(
                "contact:ABCD1234",
                Some("msg-4"),
                Some("Geheimtext"),
                Some(4),
                false,
                NotificationPolicy {
                    enabled: true,
                    show_preview: false,
                    play_sound: false,
                },
            )
            .expect("should notify with masked body");
        assert_eq!(masked.body, "Neue Nachricht");
        assert!(!masked.play_sound);
    }

    #[test]
    fn truncates_multibyte_utf8_preview_safely() {
        let long = "ÄÖÜß🚀".repeat(50);
        let out = sanitize_preview(&long, 12);
        assert!(out.ends_with('…'));
        assert_eq!(out.chars().count(), 13);
    }

    #[test]
    fn backoff_and_geometry_clamping() {
        assert_eq!(compute_backoff_ms(0), 1000);
        assert_eq!(compute_backoff_ms(1), 2000);
        assert_eq!(compute_backoff_ms(4), 15_000);
        assert_eq!(compute_backoff_ms(99), 15_000);

        let g = WindowGeometry {
            width: 10,
            height: 99999,
            x: Some(-99999),
            y: Some(120),
            maximized: false,
        }
        .sanitized();
        assert_eq!(g.width, 420);
        assert_eq!(g.height, 2160);
        assert_eq!(g.x, None);
        assert_eq!(g.y, Some(120));
    }

    #[test]
    fn hashes_tokens_and_builds_local_daemon_config() {
        // Known SHA-256 test vector for "abc"
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );

        let s1 = generate_random_hex_secret();
        let s2 = generate_random_hex_secret();
        assert_eq!(s1.len(), 64);
        assert_ne!(s1, s2);

        let cfg = build_local_daemon_config_json(
            18899,
            Path::new("/tmp/profile"),
            Path::new("/tmp/profile.pw"),
            Path::new("/tmp/runtime"),
            Path::new("/tmp/web"),
            &sha256_hex(&s1),
        );
        assert_eq!(cfg["host"], "127.0.0.1");
        assert_eq!(cfg["port"], 18899);
        assert_eq!(cfg["tokens"][0]["scope"], "webgui");
        assert_eq!(cfg["tokens"][0]["tokenSha256"], sha256_hex(&s1));
        assert!(!cfg.to_string().contains(&s1));
    }

    #[test]
    fn validates_canonical_autostart_command_matching() {
        let installed = r"C:\Users\Alex\AppData\Local\Dreimal\dreimal-desktop.exe";
        let portable = r"C:\Users\Alex\Downloads\dreimal-desktop.exe";

        let cmd = build_autostart_command(installed);
        assert_eq!(
            cmd,
            r#""C:\Users\Alex\AppData\Local\Dreimal\dreimal-desktop.exe" --autostart"#
        );
        assert!(autostart_target_matches(&cmd, installed));
        // Case-insensitive Windows path match
        assert!(autostart_target_matches(&cmd.to_ascii_lowercase(), installed));
        // Stale portable entry MUST NOT match installed target
        assert!(!autostart_target_matches(
            &build_autostart_command(portable),
            installed
        ));
        // Missing --autostart flag MUST trigger reconciliation
        assert!(!autostart_target_matches(&format!("\"{installed}\""), installed));
    }

    #[test]
    fn clamps_window_geometry_to_attached_monitors() {
        let primary = MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let secondary = MonitorRect {
            x: 1920,
            y: 0,
            width: 2560,
            height: 1440,
        };

        // Saved on secondary monitor while still attached -> preserved
        let on_second = WindowGeometry {
            width: 1200,
            height: 800,
            x: Some(2200),
            y: Some(100),
            maximized: false,
        }
        .clamp_to_monitors(&[primary, secondary]);
        assert_eq!(on_second.x, Some(2200));
        assert_eq!(on_second.y, Some(100));

        // Secondary monitor unplugged -> recentered on primary (x/y cleared)
        let unplugged = WindowGeometry {
            width: 2400,
            height: 1200,
            x: Some(2200),
            y: Some(100),
            maximized: false,
        }
        .clamp_to_monitors(&[primary]);
        assert_eq!(unplugged.x, None);
        assert_eq!(unplugged.y, None);
        assert_eq!(unplugged.width, 1920);
        assert_eq!(unplugged.height, 1080);

        // Minimized sentinel (-32000, -32000) -> recentered safely
        let minimized = WindowGeometry {
            width: 1180,
            height: 780,
            x: Some(-32000),
            y: Some(-32000),
            maximized: false,
        }
        .clamp_to_monitors(&[primary]);
        assert_eq!(minimized.x, None);
        assert_eq!(minimized.y, None);
    }
}
