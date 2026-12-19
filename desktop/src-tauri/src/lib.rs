mod autostart;
mod config;
mod events_client;
mod local_core;
mod notifications;
mod secrets;
pub mod state;
mod webview_win;

use crate::config::AppConfig;
use crate::events_client::{HealthResponse, WsCredentials};
use crate::local_core::{LocalCoreManager, PairingStatusDto};
use crate::state::{
    format_tray_tooltip, validate_server_url, ConnectionMode, ConnectionState, IdleMode,
    ParsedSessionCookie,
};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent};
use tokio::sync::watch;
use url::Url;

const TRAY_ID: &str = "main-tray";
const MENU_OPEN: &str = "tray_open";
const MENU_SETTINGS: &str = "tray_settings";
const MENU_IDLE_UNLOAD: &str = "tray_idle_unload";
const MENU_NOTIFICATIONS: &str = "tray_notifications";
const MENU_QUIT: &str = "tray_quit";

const ICON_TRAY_NORMAL: &[u8] = include_bytes!("../icons/tray-normal.png");
const ICON_TRAY_UNREAD: &[u8] = include_bytes!("../icons/tray-unread.png");
const ICON_TRAY_OFFLINE: &[u8] = include_bytes!("../icons/tray-offline.png");

pub struct TrayMenuRefs {
    pub idle_unload_item: CheckMenuItem<tauri::Wry>,
    pub notifications_item: CheckMenuItem<tauri::Wry>,
}

pub struct AppState {
    config: Mutex<AppConfig>,
    active_url: Mutex<Option<Url>>,
    connection_state: Mutex<ConnectionState>,
    display_name: Mutex<Option<String>>,
    unread_total: AtomicU32,
    main_window_focused: AtomicBool,
    quitting: AtomicBool,
    pending_cookie: Mutex<Option<ParsedSessionCookie>>,
    ws_tx: watch::Sender<Option<WsCredentials>>,
    tray_menu: Mutex<Option<TrayMenuRefs>>,
    pub local_core: LocalCoreManager,
}

impl AppState {
    pub fn new(initial_cfg: AppConfig, ws_tx: watch::Sender<Option<WsCredentials>>) -> Self {
        Self {
            config: Mutex::new(initial_cfg),
            active_url: Mutex::new(None),
            connection_state: Mutex::new(ConnectionState::Disconnected),
            display_name: Mutex::new(None),
            unread_total: AtomicU32::new(0),
            main_window_focused: AtomicBool::new(false),
            quitting: AtomicBool::new(false),
            pending_cookie: Mutex::new(None),
            ws_tx,
            tray_menu: Mutex::new(None),
            local_core: LocalCoreManager::new(),
        }
    }

    pub fn config_snapshot(&self) -> AppConfig {
        self.config.lock().unwrap().clone()
    }

    pub fn set_config(&self, cfg: AppConfig) {
        *self.config.lock().unwrap() = cfg;
    }

    pub fn active_base_url(&self) -> Option<Url> {
        self.active_url.lock().unwrap().clone()
    }

    pub fn set_active_base_url(&self, url: Option<Url>) {
        *self.active_url.lock().unwrap() = url;
    }

    pub fn connection_state(&self) -> ConnectionState {
        *self.connection_state.lock().unwrap()
    }

    pub fn set_connection_state(&self, conn: ConnectionState) {
        *self.connection_state.lock().unwrap() = conn;
    }

    pub fn display_name_snapshot(&self) -> Option<String> {
        self.display_name.lock().unwrap().clone()
    }

    pub fn set_display_name(&self, name: Option<String>) {
        *self.display_name.lock().unwrap() = name;
    }

    pub fn unread_total(&self) -> u32 {
        self.unread_total.load(Ordering::Relaxed)
    }

    pub fn set_unread_total(&self, count: u32) {
        self.unread_total.store(count, Ordering::Relaxed);
    }

    pub fn is_main_window_focused(&self) -> bool {
        self.main_window_focused.load(Ordering::Relaxed)
    }

    pub fn set_main_window_focused(&self, focused: bool) {
        self.main_window_focused.store(focused, Ordering::Relaxed);
    }

    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    pub fn mark_quitting(&self) {
        self.quitting.store(true, Ordering::SeqCst);
    }

    pub fn set_pending_session_cookie(&self, cookie: Option<ParsedSessionCookie>) {
        *self.pending_cookie.lock().unwrap() = cookie;
    }

    pub fn take_pending_session_cookie(&self) -> Option<ParsedSessionCookie> {
        self.pending_cookie.lock().unwrap().take()
    }

    pub fn update_ws_credentials(&self, creds: Option<WsCredentials>) {
        let _ = self.ws_tx.send(creds);
    }

    pub fn set_tray_menu_refs(&self, refs: TrayMenuRefs) {
        *self.tray_menu.lock().unwrap() = Some(refs);
    }

    pub fn sync_tray_checkboxes(&self, cfg: &AppConfig) {
        if let Some(refs) = self.tray_menu.lock().unwrap().as_ref() {
            let _ = refs
                .idle_unload_item
                .set_checked(cfg.idle_mode == IdleMode::UnloadWebview);
            let _ = refs
                .notifications_item
                .set_checked(cfg.notifications_enabled);
        }
    }

    pub fn is_ready_to_open_chat(&self, app: &AppHandle) -> bool {
        match self.config_snapshot().mode {
            ConnectionMode::Remote => secrets::load_token().ok().flatten().is_some(),
            ConnectionMode::Local => LocalCoreManager::is_paired(app) && self.active_base_url().is_some(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SettingsStateDto {
    mode: ConnectionMode,
    local_bundle_available: bool,
    local_paired: bool,
    local_running: bool,
    server_url: String,
    has_token: bool,
    idle_mode: IdleMode,
    notifications_enabled: bool,
    show_preview: bool,
    notification_sound: bool,
    autostart_enabled: bool,
    connection_state: ConnectionState,
    display_name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveSettingsInput {
    mode: ConnectionMode,
    server_url: String,
    token: Option<String>,
    idle_mode: IdleMode,
    notifications_enabled: bool,
    show_preview: bool,
    notification_sound: bool,
    autostart_enabled: bool,
}

fn build_settings_dto(app: &AppHandle) -> Result<SettingsStateDto, String> {
    let state = app.state::<AppState>();
    let cfg = state.config_snapshot();
    let has_token = secrets::load_token()?.is_some();
    let autostart_enabled = autostart::is_enabled();

    Ok(SettingsStateDto {
        mode: cfg.mode,
        local_bundle_available: LocalCoreManager::is_bundle_available(app),
        local_paired: LocalCoreManager::is_paired(app),
        local_running: state.local_core.active_local_url().is_some(),
        server_url: cfg.server_url,
        has_token,
        idle_mode: cfg.idle_mode,
        notifications_enabled: cfg.notifications_enabled,
        show_preview: cfg.show_preview,
        notification_sound: cfg.notification_sound,
        autostart_enabled,
        connection_state: state.connection_state(),
        display_name: state.display_name_snapshot(),
    })
}

#[tauri::command]
async fn get_settings_state(app: AppHandle) -> Result<SettingsStateDto, String> {
    build_settings_dto(&app)
}

#[tauri::command]
async fn test_connection(
    server_url: String,
    token: Option<String>,
) -> Result<HealthResponse, String> {
    let url = validate_server_url(&server_url)?;
    let effective_token = match token.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) {
        Some(t) => t,
        None => secrets::load_token()?
            .ok_or_else(|| "Kein Token eingegeben oder gespeichert.".to_string())?,
    };
    events_client::verify_connection(&url, &effective_token).await
}

#[tauri::command]
async fn clear_saved_token(app: AppHandle) -> Result<(), String> {
    secrets::delete_token()?;
    let state = app.state::<AppState>();
    if state.config_snapshot().mode == ConnectionMode::Remote {
        let mut cfg = state.config_snapshot();
        if cfg.cookie_seeded_origin.is_some() {
            cfg.cookie_seeded_origin = None;
            state.set_config(cfg.clone());
            let _ = config::save_config(&app, &cfg);
        }
        state.set_pending_session_cookie(None);
        state.set_active_base_url(None);
        state.update_ws_credentials(None);
        webview_win::destroy_main_window(&app);
        refresh_tray_visuals(&app);
    }
    Ok(())
}

#[tauri::command]
async fn start_local_pairing(app: AppHandle) -> Result<PairingStatusDto, String> {
    let state = app.state::<AppState>();
    state.local_core.start_pairing(&app)?;
    Ok(state.local_core.poll_pairing_status(&app))
}

#[tauri::command]
async fn poll_local_pairing(app: AppHandle) -> Result<PairingStatusDto, String> {
    let state = app.state::<AppState>();
    Ok(state.local_core.poll_pairing_status(&app))
}

#[tauri::command]
async fn cancel_local_pairing(app: AppHandle) -> Result<(), String> {
    app.state::<AppState>().local_core.cancel_pairing();
    Ok(())
}

#[tauri::command]
async fn reset_local_profile(app: AppHandle) -> Result<SettingsStateDto, String> {
    let state = app.state::<AppState>();
    state.local_core.reset_local_profile(&app)?;
    if state.config_snapshot().mode == ConnectionMode::Local {
        state.set_active_base_url(None);
        state.set_pending_session_cookie(None);
        state.update_ws_credentials(None);
        webview_win::destroy_main_window(&app);
        refresh_tray_visuals(&app);
    }
    build_settings_dto(&app)
}

#[tauri::command]
async fn open_main_window(app: AppHandle, chat_id: Option<String>) -> Result<(), String> {
    let state = app.state::<AppState>();
    if state.config_snapshot().mode == ConnectionMode::Local && state.active_base_url().is_none() {
        let (local_url, local_token) = state.local_core.ensure_daemon_running(&app).await?;
        let cookie = events_client::mint_web_session_cookie(&local_url, &local_token)
            .await
            .unwrap_or(None);
        state.set_active_base_url(Some(local_url.clone()));
        state.set_pending_session_cookie(cookie);
        state.update_ws_credentials(Some(WsCredentials {
            server_url: local_url,
            token: local_token,
        }));
    }
    webview_win::open_chat_window(&app, chat_id.as_deref())
}

#[tauri::command]
async fn save_settings(
    app: AppHandle,
    input: SaveSettingsInput,
) -> Result<SettingsStateDto, String> {
    let state = app.state::<AppState>();
    let prev_cfg = state.config_snapshot();

    // Sync canonical Windows autostart registry entry (always prefers installed binary)
    if let Err(err) = autostart::set_enabled(input.autostart_enabled) {
        tracing::warn!("Failed to update Windows autostart registry entry: {err}");
    }

    match input.mode {
        ConnectionMode::Local => {
            if !LocalCoreManager::is_paired(&app) {
                return Err(
                    "Bitte kopple zuerst dein Handy per QR-Code, bevor du den lokalen Modus startest."
                        .to_string(),
                );
            }

            let (local_url, local_token) = state.local_core.ensure_daemon_running(&app).await?;
            let health = events_client::verify_connection(&local_url, &local_token).await?;
            let minted_cookie = events_client::mint_web_session_cookie(&local_url, &local_token)
                .await
                .unwrap_or(None);

            let next_cfg = AppConfig {
                mode: ConnectionMode::Local,
                server_url: prev_cfg.server_url,
                idle_mode: input.idle_mode,
                notifications_enabled: input.notifications_enabled,
                show_preview: input.show_preview,
                notification_sound: input.notification_sound,
                window_geometry: prev_cfg.window_geometry,
                cookie_seeded_origin: minted_cookie
                    .as_ref()
                    .map(|_| local_url.origin().ascii_serialization()),
            };

            config::save_config(&app, &next_cfg)?;
            state.set_config(next_cfg.clone());
            state.sync_tray_checkboxes(&next_cfg);

            if let Some(name) = health.display_name.clone() {
                state.set_display_name(Some(name));
            }
            state.set_active_base_url(Some(local_url.clone()));
            state.set_pending_session_cookie(minted_cookie);
            state.update_ws_credentials(Some(WsCredentials {
                server_url: local_url,
                token: local_token,
            }));

            webview_win::destroy_main_window(&app);
            webview_win::open_chat_window(&app, None)?;
        }
        ConnectionMode::Remote => {
            let validated_url = validate_server_url(&input.server_url)?;
            let new_token = input
                .token
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty());

            let effective_token = match &new_token {
                Some(t) => t.clone(),
                None => secrets::load_token()?
                    .ok_or_else(|| "Bitte gib ein gültiges webgui-Token ein.".to_string())?,
            };

            // Fail-closed: verify connectivity & `webgui` scope before persisting
            let health = events_client::verify_connection(&validated_url, &effective_token).await?;

            // Mint a persistent 30-day WebGUI HttpOnly session cookie
            let minted_cookie =
                events_client::mint_web_session_cookie(&validated_url, &effective_token)
                    .await
                    .unwrap_or(None);

            if let Some(ref token_to_store) = new_token {
                secrets::save_token(token_to_store)?;
            }

            // Switching to Remote stops any local Node sidecar so idle RAM stays ~5-15 MB
            state.local_core.stop_all();

            let url_changed =
                prev_cfg.mode != ConnectionMode::Remote || prev_cfg.server_url != validated_url.as_str();

            let target_origin = validated_url.origin().ascii_serialization();
            let next_cfg = AppConfig {
                mode: ConnectionMode::Remote,
                server_url: validated_url.to_string(),
                idle_mode: input.idle_mode,
                notifications_enabled: input.notifications_enabled,
                show_preview: input.show_preview,
                notification_sound: input.notification_sound,
                window_geometry: prev_cfg.window_geometry,
                cookie_seeded_origin: minted_cookie.as_ref().map(|_| target_origin),
            };

            config::save_config(&app, &next_cfg)?;
            state.set_config(next_cfg.clone());
            state.sync_tray_checkboxes(&next_cfg);

            if let Some(name) = health.display_name.clone() {
                state.set_display_name(Some(name));
            }
            state.set_active_base_url(Some(validated_url.clone()));
            state.set_pending_session_cookie(minted_cookie);
            state.update_ws_credentials(Some(WsCredentials {
                server_url: validated_url,
                token: effective_token,
            }));

            if url_changed || new_token.is_some() {
                webview_win::destroy_main_window(&app);
            }
            webview_win::open_chat_window(&app, None)?;
        }
    }

    // Close settings window smoothly once the chat window opens
    if let Some(settings_win) = app.get_webview_window(webview_win::SETTINGS_WINDOW_LABEL) {
        let _ = settings_win.close();
    }

    build_settings_dto(&app)
}

pub fn refresh_tray_visuals(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let state = app.state::<AppState>();
    let conn = state.connection_state();
    let unread = state.unread_total();
    let display_name = state.display_name_snapshot();

    let icon_bytes = match conn {
        ConnectionState::Connected => {
            if unread > 0 {
                ICON_TRAY_UNREAD
            } else {
                ICON_TRAY_NORMAL
            }
        }
        ConnectionState::AuthFailed | ConnectionState::Disconnected | ConnectionState::Connecting => {
            ICON_TRAY_OFFLINE
        }
    };

    if let Ok(icon) = Image::from_bytes(icon_bytes) {
        let _ = tray.set_icon(Some(icon));
    }
    let tooltip = format_tray_tooltip(conn, display_name.as_deref(), unread);
    let _ = tray.set_tooltip(Some(&tooltip));
}

fn open_default_window_for_app(app: &AppHandle) {
    if app.state::<AppState>().is_ready_to_open_chat(app) {
        let _ = webview_win::open_chat_window(app, None);
    } else {
        let _ = webview_win::open_settings_window(app);
    }
}

fn setup_tray(app: &AppHandle, initial_cfg: &AppConfig) -> Result<(), String> {
    let open_item = MenuItem::with_id(app, MENU_OPEN, "Threema öffnen", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let settings_item = MenuItem::with_id(app, MENU_SETTINGS, "Einstellungen…", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let sep1 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let idle_unload_item = CheckMenuItem::with_id(
        app,
        MENU_IDLE_UNLOAD,
        "Sparsam im Tray (WebView entladen)",
        true,
        initial_cfg.idle_mode == IdleMode::UnloadWebview,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let notifications_item = CheckMenuItem::with_id(
        app,
        MENU_NOTIFICATIONS,
        "Windows-Benachrichtigungen",
        true,
        initial_cfg.notifications_enabled,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let sep2 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, "Beenden", true, None::<&str>)
        .map_err(|e| e.to_string())?;

    let menu = Menu::with_items(
        app,
        &[
            &open_item,
            &settings_item,
            &sep1,
            &idle_unload_item,
            &notifications_item,
            &sep2,
            &quit_item,
        ],
    )
    .map_err(|e| e.to_string())?;

    app.state::<AppState>().set_tray_menu_refs(TrayMenuRefs {
        idle_unload_item,
        notifications_item,
    });

    let icon = Image::from_bytes(ICON_TRAY_NORMAL).map_err(|e| e.to_string())?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("Threema — Starte…")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_OPEN => open_default_window_for_app(app),
            MENU_SETTINGS => {
                let _ = webview_win::open_settings_window(app);
            }
            MENU_IDLE_UNLOAD => {
                let state = app.state::<AppState>();
                let mut cfg = state.config_snapshot();
                cfg.idle_mode = if cfg.idle_mode == IdleMode::UnloadWebview {
                    IdleMode::HideToTray
                } else {
                    IdleMode::UnloadWebview
                };
                state.set_config(cfg.clone());
                state.sync_tray_checkboxes(&cfg);
                let _ = config::save_config(app, &cfg);
            }
            MENU_NOTIFICATIONS => {
                let state = app.state::<AppState>();
                let mut cfg = state.config_snapshot();
                cfg.notifications_enabled = !cfg.notifications_enabled;
                state.set_config(cfg.clone());
                state.sync_tray_checkboxes(&cfg);
                let _ = config::save_config(app, &cfg);
            }
            MENU_QUIT => {
                webview_win::flush_main_window_geometry(app);
                let state = app.state::<AppState>();
                state.mark_quitting();
                state.local_core.stop_all();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                open_default_window_for_app(tray.app_handle());
            }
        })
        .build(app)
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .try_init();

    let started_from_autostart = std::env::args().any(|arg| arg == "--autostart");

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            open_default_window_for_app(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            get_settings_state,
            test_connection,
            clear_saved_token,
            start_local_pairing,
            poll_local_pairing,
            cancel_local_pairing,
            reset_local_profile,
            open_main_window,
            save_settings,
        ])
        .setup(move |app| {
            let handle = app.handle();
            notifications::init_windows_aumid(handle);
            autostart::reconcile_on_startup();

            let cfg = config::load_config(handle);
            let (ws_tx, ws_rx) = watch::channel(None);
            app.manage(AppState::new(cfg.clone(), ws_tx));

            setup_tray(handle, &cfg)?;
            events_client::spawn_event_supervisor(handle.clone(), ws_rx);

            match cfg.mode {
                ConnectionMode::Local => {
                    if LocalCoreManager::is_paired(handle) && LocalCoreManager::is_bundle_available(handle) {
                        let boot_handle = handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let state = boot_handle.state::<AppState>();
                            match state.local_core.ensure_daemon_running(&boot_handle).await {
                                Ok((local_url, local_token)) => {
                                    let cookie = events_client::mint_web_session_cookie(
                                        &local_url,
                                        &local_token,
                                    )
                                    .await
                                    .unwrap_or(None);
                                    state.set_active_base_url(Some(local_url.clone()));
                                    state.set_pending_session_cookie(cookie);
                                    state.update_ws_credentials(Some(WsCredentials {
                                        server_url: local_url,
                                        token: local_token,
                                    }));
                                    if !started_from_autostart {
                                        let h = boot_handle.clone();
                                        let _ = boot_handle.run_on_main_thread(move || {
                                            let _ = webview_win::open_chat_window(&h, None);
                                        });
                                    }
                                }
                                Err(err) => {
                                    tracing::error!("Local core autostart failed: {err}");
                                    let h = boot_handle.clone();
                                    let _ = boot_handle.run_on_main_thread(move || {
                                        let _ = webview_win::open_settings_window(&h);
                                    });
                                }
                            }
                        });
                    } else {
                        let _ = webview_win::open_settings_window(handle);
                    }
                }
                ConnectionMode::Remote => {
                    let saved_token = secrets::load_token().ok().flatten();
                    let initial_creds = saved_token.as_ref().and_then(|token| {
                        validate_server_url(&cfg.server_url).ok().map(|server_url| WsCredentials {
                            server_url,
                            token: token.clone(),
                        })
                    });

                    if let Some(creds) = initial_creds {
                        let state = app.state::<AppState>();
                        state.set_active_base_url(Some(creds.server_url.clone()));
                        let target_origin = creds.server_url.origin().ascii_serialization();
                        if cfg.cookie_seeded_origin.as_deref() != Some(target_origin.as_str()) {
                            if let Ok(Some(cookie)) = tauri::async_runtime::block_on(
                                events_client::mint_web_session_cookie(&creds.server_url, &creds.token),
                            ) {
                                state.set_pending_session_cookie(Some(cookie));
                                let mut updated = cfg.clone();
                                updated.cookie_seeded_origin = Some(target_origin);
                                state.set_config(updated.clone());
                                let _ = config::save_config(handle, &updated);
                            }
                        }
                        state.update_ws_credentials(Some(creds));
                        if !started_from_autostart {
                            let _ = webview_win::open_chat_window(handle, None);
                        }
                    } else {
                        let _ = webview_win::open_settings_window(handle);
                    }
                }
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building dreimal desktop app");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { api, .. } => {
            if !app_handle.state::<AppState>().is_quitting() {
                api.prevent_exit();
            } else {
                app_handle.state::<AppState>().local_core.stop_all();
            }
        }
        RunEvent::Exit => {
            app_handle.state::<AppState>().local_core.stop_all();
        }
        _ => {}
    });
}
