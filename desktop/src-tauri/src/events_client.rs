use crate::notifications;
use crate::state::{
    build_ws_events_url, compute_backoff_ms, parse_session_cookie, ConnectionState,
    ConversationMeta, NotificationPolicy, ParsedSessionCookie, UnreadTracker,
};
use crate::{refresh_tray_visuals, AppState};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::sync::watch;
use tokio::time::{interval, sleep, MissedTickBehavior};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HeaderValue};
use tokio_tungstenite::tungstenite::Message;
use url::Url;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WsCredentials {
    pub server_url: Url,
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub profile: String,
    pub display_name: Option<String>,
    pub scope: String,
    pub state: String,
    pub connected: bool,
    pub ready: bool,
    #[serde(default)]
    pub last_event_seq: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationsResponse {
    conversations: Vec<ApiConversation>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiConversation {
    chat_id: String,
    display_name: String,
    #[serde(default)]
    unread_count: u32,
    #[serde(default)]
    archived: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredEventFrame {
    seq: u64,
    #[serde(rename = "type")]
    event_type: String,
    chat_id: Option<String>,
    #[serde(default)]
    payload: serde_json::Value,
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .connect_timeout(Duration::from_secs(8))
        .user_agent("dreimal-desktop/0.3")
        .build()
        .map_err(|e| format!("HTTP-Client konnte nicht erstellt werden: {e}"))
}

/// Validates server connectivity and verifies that the token has `webgui` scope.
pub async fn verify_connection(server_url: &Url, token: &str) -> Result<HealthResponse, String> {
    let client = build_http_client()?;
    let mut health_url = server_url.clone();
    health_url.set_path("/v1/health");

    let res = client
        .get(health_url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("Server nicht erreichbar: {e}"))?;

    let status = res.status();
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err("Token ungültig oder nicht berechtigt (401/403).".to_string());
    }
    if !status.is_success() {
        return Err(format!("Server antwortete mit HTTP {status}."));
    }

    let health: HealthResponse = res
        .json()
        .await
        .map_err(|e| format!("Ungültige /v1/health-Antwort: {e}"))?;

    if health.scope != "webgui" {
        return Err(format!(
            "Token hat Scope '{}', benötigt wird aber ein 'webgui'-Token.",
            health.scope
        ));
    }

    Ok(health)
}

/// Calls `POST /auth/login` to obtain a fresh HttpOnly WebGUI session cookie
/// so the WebView2 window can open already authenticated without a second prompt.
pub async fn mint_web_session_cookie(
    server_url: &Url,
    token: &str,
) -> Result<Option<ParsedSessionCookie>, String> {
    let client = build_http_client()?;
    let mut login_url = server_url.clone();
    login_url.set_path("/auth/login");

    let res = client
        .post(login_url)
        .json(&serde_json::json!({ "token": token }))
        .send()
        .await
        .map_err(|e| format!("WebGUI-Login fehlgeschlagen: {e}"))?;

    if !res.status().is_success() {
        return Ok(None);
    }

    let cookie_headers: Vec<&str> = res
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();

    Ok(parse_session_cookie(cookie_headers))
}

async fn fetch_conversations(
    client: &reqwest::Client,
    server_url: &Url,
    token: &str,
) -> Result<Vec<ConversationMeta>, String> {
    let mut url = server_url.clone();
    url.set_path("/v1/conversations");

    let res = client
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("GET /v1/conversations fehlgeschlagen: {e}"))?;

    if res.status().as_u16() == 401 || res.status().as_u16() == 403 {
        return Err("AUTH_FAILED".to_string());
    }
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status()));
    }

    let parsed: ConversationsResponse = res
        .json()
        .await
        .map_err(|e| format!("Ungültige Conversations-Antwort: {e}"))?;

    Ok(parsed
        .conversations
        .into_iter()
        .map(|c| ConversationMeta {
            chat_id: c.chat_id,
            display_name: c.display_name,
            unread_count: c.unread_count,
            archived: c.archived,
        })
        .collect())
}

/// Runs the native Rust background WebSocket supervisor for the lifetime of the app.
/// Reacts immediately to credential changes and keeps tray badge + Windows Toasts alive
/// even when WebView2 is completely unloaded.
pub fn spawn_event_supervisor(app: AppHandle, mut creds_rx: watch::Receiver<Option<WsCredentials>>) {
    tauri::async_runtime::spawn(async move {
        let mut tracker = UnreadTracker::new();
        let mut last_seq: Option<u64> = None;
        let mut last_url: Option<Url> = None;
        let mut attempt: u32 = 0;

        loop {
            let maybe_creds = creds_rx.borrow_and_update().clone();
            let Some(creds) = maybe_creds else {
                last_seq = None;
                last_url = None;
                attempt = 0;
                tracker.replace_conversations(Vec::new());
                set_conn_state(&app, ConnectionState::Disconnected, None, 0);
                if creds_rx.changed().await.is_err() {
                    break;
                }
                continue;
            };

            // Reset seq cursor if the server URL changed
            if last_url.as_ref() != Some(&creds.server_url) {
                last_seq = None;
                last_url = Some(creds.server_url.clone());
                tracker.replace_conversations(Vec::new());
            }

            set_conn_state(&app, ConnectionState::Connecting, None, tracker.total_unread());

            let outcome = tokio::select! {
                _ = creds_rx.changed() => LoopOutcome::CredsChanged,
                res = run_single_session(&app, &creds, &mut tracker, &mut last_seq) => res,
            };

            match outcome {
                LoopOutcome::CredsChanged => {
                    attempt = 0;
                    continue;
                }
                LoopOutcome::AuthFailed => {
                    set_conn_state(&app, ConnectionState::AuthFailed, None, 0);
                    // Wait until user updates settings/token instead of hammering 401
                    if creds_rx.changed().await.is_err() {
                        break;
                    }
                    attempt = 0;
                }
                LoopOutcome::Disconnected(had_connected) => {
                    if had_connected {
                        attempt = 0;
                    }
                    let delay = compute_backoff_ms(attempt);
                    attempt = attempt.saturating_add(1);
                    set_conn_state(&app, ConnectionState::Connecting, None, tracker.total_unread());
                    tokio::select! {
                        _ = creds_rx.changed() => { attempt = 0; }
                        _ = sleep(Duration::from_millis(delay)) => {}
                    }
                }
            }
        }
    });
}

enum LoopOutcome {
    CredsChanged,
    AuthFailed,
    Disconnected(bool),
}

async fn run_single_session(
    app: &AppHandle,
    creds: &WsCredentials,
    tracker: &mut UnreadTracker,
    last_seq: &mut Option<u64>,
) -> LoopOutcome {
    let client = match build_http_client() {
        Ok(c) => c,
        Err(err) => {
            tracing::warn!("HTTP client init failed: {err}");
            return LoopOutcome::Disconnected(false);
        }
    };

    // 1. Verify /v1/health and initialize seq cursor on first connect (never toast historical backlog)
    let health = match verify_connection(&creds.server_url, &creds.token).await {
        Ok(h) => h,
        Err(err) => {
            tracing::warn!("Health check failed: {err}");
            if err.contains("401/403") || err.contains("Scope") {
                return LoopOutcome::AuthFailed;
            }
            return LoopOutcome::Disconnected(false);
        }
    };

    if last_seq.is_none() {
        *last_seq = Some(health.last_event_seq);
    }

    // 2. Load conversations for display names & initial unread badge
    match fetch_conversations(&client, &creds.server_url, &creds.token).await {
        Ok(convs) => {
            tracker.replace_conversations(convs);
        }
        Err(err) if err == "AUTH_FAILED" => return LoopOutcome::AuthFailed,
        Err(err) => {
            tracing::warn!("Initial conversations fetch failed: {err}");
            return LoopOutcome::Disconnected(false);
        }
    }

    // 3. Connect WebSocket `/v1/events?afterSeq=<n>` with Bearer auth
    let ws_url = match build_ws_events_url(&creds.server_url, last_seq.unwrap_or(0)) {
        Ok(u) => u,
        Err(err) => {
            tracing::error!("Invalid WS URL: {err}");
            return LoopOutcome::AuthFailed;
        }
    };

    let mut req = match ws_url.as_str().into_client_request() {
        Ok(r) => r,
        Err(err) => {
            tracing::warn!("Failed to build WS request: {err}");
            return LoopOutcome::Disconnected(false);
        }
    };

    let auth_header = match HeaderValue::from_str(&format!("Bearer {}", creds.token)) {
        Ok(v) => v,
        Err(_) => return LoopOutcome::AuthFailed,
    };
    req.headers_mut().insert(AUTHORIZATION, auth_header);

    let (mut ws_stream, _) = match connect_async(req).await {
        Ok(pair) => pair,
        Err(err) => {
            let msg = err.to_string();
            tracing::warn!("WS connect failed: {msg}");
            if msg.contains("401") || msg.contains("403") {
                return LoopOutcome::AuthFailed;
            }
            return LoopOutcome::Disconnected(false);
        }
    };

    set_conn_state(
        app,
        ConnectionState::Connected,
        health.display_name.clone(),
        tracker.total_unread(),
    );

    let mut ping_timer = interval(Duration::from_secs(30));
    ping_timer.set_missed_tick_behavior(MissedTickBehavior::Delay);
    ping_timer.tick().await; // skip immediate first tick

    let mut pending_conv_refresh = false;
    let mut refresh_timer = interval(Duration::from_millis(400));
    refresh_timer.set_missed_tick_behavior(MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            _ = ping_timer.tick() => {
                if ws_stream.send(Message::Ping(Vec::new().into())).await.is_err() {
                    return LoopOutcome::Disconnected(true);
                }
            }
            _ = refresh_timer.tick(), if pending_conv_refresh => {
                pending_conv_refresh = false;
                if let Ok(convs) = fetch_conversations(&client, &creds.server_url, &creds.token).await {
                    tracker.replace_conversations(convs);
                    update_unread_only(app, tracker.total_unread());
                }
            }
            frame = ws_stream.next() => {
                let Some(frame_res) = frame else {
                    return LoopOutcome::Disconnected(true);
                };
                let msg = match frame_res {
                    Ok(m) => m,
                    Err(err) => {
                        tracing::warn!("WS read error: {err}");
                        return LoopOutcome::Disconnected(true);
                    }
                };

                match msg {
                    Message::Text(text) => {
                        let Ok(ev) = serde_json::from_str::<StoredEventFrame>(&text) else {
                            continue;
                        };
                        if ev.seq > last_seq.unwrap_or(0) {
                            *last_seq = Some(ev.seq);
                        }

                        match ev.event_type.as_str() {
                            "message.received" => {
                                let Some(chat_id) = ev.chat_id.as_deref() else {
                                    continue;
                                };
                                // Ensure we know the contact/group displayName before showing a toast
                                if !tracker.has_conversation(chat_id) {
                                    if let Ok(convs) = fetch_conversations(&client, &creds.server_url, &creds.token).await {
                                        tracker.replace_conversations(convs);
                                    }
                                }

                                let message_id = ev.payload.get("messageId").and_then(|v| v.as_str());
                                let preview = ev.payload.get("preview").and_then(|v| v.as_str());
                                let unread_count = ev
                                    .payload
                                    .get("unreadCount")
                                    .and_then(|v| v.as_u64())
                                    .map(|n| n.min(u32::MAX as u64) as u32);

                                let (focused, policy) = read_notification_context(app);
                                if let Some(toast) = tracker.handle_message_received(
                                    chat_id,
                                    message_id,
                                    preview,
                                    unread_count,
                                    focused,
                                    policy,
                                ) {
                                    notifications::show_toast(app, toast);
                                }
                                update_unread_only(app, tracker.total_unread());
                            }
                            "conversation.updated" | "message.sent" | "message.status" => {
                                pending_conv_refresh = true;
                            }
                            _ => {}
                        }
                    }
                    Message::Ping(payload) => {
                        if ws_stream.send(Message::Pong(payload)).await.is_err() {
                            return LoopOutcome::Disconnected(true);
                        }
                    }
                    Message::Close(_) => {
                        return LoopOutcome::Disconnected(true);
                    }
                    _ => {}
                }
            }
        }
    }
}

fn read_notification_context(app: &AppHandle) -> (bool, NotificationPolicy) {
    let state = app.state::<AppState>();
    let focused = state.is_main_window_focused();
    let cfg = state.config_snapshot();
    let policy = NotificationPolicy {
        enabled: cfg.notifications_enabled,
        show_preview: cfg.show_preview,
        play_sound: cfg.notification_sound,
    };
    (focused, policy)
}

fn set_conn_state(
    app: &AppHandle,
    conn: ConnectionState,
    display_name: Option<String>,
    unread_total: u32,
) {
    let state = app.state::<AppState>();
    state.set_connection_state(conn);
    if let Some(name) = display_name {
        if !name.trim().is_empty() {
            if let Some(win) = app.get_webview_window(crate::webview_win::MAIN_WINDOW_LABEL) {
                let _ = win.set_title(&format!("Threema — {name}"));
            }
        }
        state.set_display_name(Some(name));
    }
    state.set_unread_total(unread_total);
    refresh_tray_visuals(app);
}

fn update_unread_only(app: &AppHandle, unread_total: u32) {
    let state = app.state::<AppState>();
    state.set_unread_total(unread_total);
    refresh_tray_visuals(app);
}
