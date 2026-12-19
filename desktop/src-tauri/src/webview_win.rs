use crate::config;
use crate::state::{
    build_chat_url, is_allowed_webview_navigation, is_same_origin, validate_server_url, IdleMode,
    MonitorRect, ParsedSessionCookie, WindowGeometry,
};
use crate::AppState;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_opener::OpenerExt;
use url::Url;

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const SETTINGS_WINDOW_LABEL: &str = "settings";

/// Opens (or recreates after idle unload) the WebView2 chat window pointing at the configured
/// `dreimal` WebGUI, optionally deep-linking directly to `#chat=<chat_id>`.
pub fn open_chat_window(app: &AppHandle, chat_id: Option<&str>) -> Result<(), String> {
    let state = app.state::<AppState>();
    let cfg = state.config_snapshot();
    let base_url = match state.active_base_url() {
        Some(url) => url,
        None => validate_server_url(&cfg.server_url)?,
    };
    let target_url = build_chat_url(&base_url, chat_id);

    if let Some(existing) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if chat_id.is_some() {
            let _ = existing.navigate(target_url);
        }
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        state.set_main_window_focused(true);
        return Ok(());
    }

    let monitors: Vec<MonitorRect> = app
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let scale = m.scale_factor().max(0.5);
            let pos = m.position();
            let size = m.size();
            MonitorRect {
                x: (f64::from(pos.x) / scale).round() as i32,
                y: (f64::from(pos.y) / scale).round() as i32,
                width: (f64::from(size.width) / scale).round().max(1.0) as u32,
                height: (f64::from(size.height) / scale).round().max(1.0) as u32,
            }
        })
        .collect();
    let geom = cfg.window_geometry.clamp_to_monitors(&monitors);
    let title = match state.display_name_snapshot() {
        Some(name) if !name.trim().is_empty() => format!("Threema — {name}"),
        _ => "Threema".to_string(),
    };

    let allowed_origin_nav = base_url.clone();
    let app_for_nav = app.clone();
    let allowed_origin_new_win = base_url.clone();
    let app_for_new_win = app.clone();

    let pending_cookie = state.take_pending_session_cookie();
    let had_pending_cookie = pending_cookie.is_some();

    let mut builder = WebviewWindowBuilder::new(
        app,
        MAIN_WINDOW_LABEL,
        WebviewUrl::External(target_url.clone()),
    )
    .title(&title)
    .inner_size(f64::from(geom.width), f64::from(geom.height))
    .min_inner_size(420.0, 480.0)
    .resizable(true)
    .visible(true)
    // Disable Tauri/wry's native OLE drop interceptor so WebView2 keeps AllowExternalDrop=true
    // and delivers Windows Explorer file drops directly to the WebGUI's HTML5 drag/drop handlers.
    .disable_drag_drop_handler()
    .initialization_script(
        "window.__THREEMA_DESKTOP__ = Object.freeze({ platform: 'windows', nativeNotifications: true });",
    )
    .on_navigation(move |nav_url| {
        if is_allowed_webview_navigation(&allowed_origin_nav, nav_url) {
            return true;
        }
        if matches!(nav_url.scheme(), "http" | "https" | "mailto") {
            let _ = app_for_nav.opener().open_url(nav_url.as_str(), None::<&str>);
        }
        false
    })
    .on_new_window(move |new_url, _features| {
        if is_same_origin(&allowed_origin_new_win, &new_url) {
            return NewWindowResponse::Deny;
        }
        if matches!(new_url.scheme(), "http" | "https" | "mailto") {
            let _ = app_for_new_win.opener().open_url(new_url.as_str(), None::<&str>);
        }
        NewWindowResponse::Deny
    });

    if let (Some(x), Some(y)) = (geom.x, geom.y) {
        builder = builder.position(f64::from(x), f64::from(y));
    } else {
        builder = builder.center();
    }

    let window = builder
        .build()
        .map_err(|e| format!("Chat-Fenster konnte nicht geöffnet werden: {e}"))?;

    if geom.maximized {
        let _ = window.maximize();
    }

    configure_windows_webview(&window, &base_url, pending_cookie);
    attach_main_window_events(app, &window);

    // Ensure WebView2 never stalls on `about:blank` and reloads with the newly seeded persistent cookie.
    let win_watch = window.clone();
    let nav_watch = target_url.clone();
    tauri::async_runtime::spawn(async move {
        if had_pending_cookie {
            tokio::time::sleep(std::time::Duration::from_millis(180)).await;
            let _ = win_watch.navigate(nav_watch.clone());
        }
        tokio::time::sleep(std::time::Duration::from_millis(450)).await;
        if let Ok(cur) = win_watch.url() {
            if cur.as_str() == "about:blank" {
                let _ = win_watch.navigate(nav_watch);
            }
        }
    });

    let _ = window.set_focus();
    state.set_main_window_focused(true);
    Ok(())
}

/// Opens (or focuses) the local Setup & Settings window (the ONLY window with Tauri IPC access).
pub fn open_settings_window(app: &AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(SETTINGS_WINDOW_LABEL) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let window = WebviewWindowBuilder::new(
        app,
        SETTINGS_WINDOW_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .title("Threema Desktop — Einstellungen")
    .inner_size(600.0, 840.0)
    .min_inner_size(480.0, 620.0)
    .resizable(true)
    .center()
    .visible(true)
    .build()
    .map_err(|e| format!("Einstellungsfenster konnte nicht geöffnet werden: {e}"))?;

    let _ = window.set_focus();
    Ok(())
}

/// Flushes the main chat window's geometry before abrupt teardown (Quit / logout / URL switch).
pub fn flush_main_window_geometry(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        persist_window_geometry(app, &win);
    }
}

/// Destroys the main WebView2 window immediately (used when switching server URL or logging out).
pub fn destroy_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        persist_window_geometry(app, &win);
        let _ = win.destroy();
    }
    app.state::<AppState>().set_main_window_focused(false);
}

fn attach_main_window_events(app: &AppHandle, window: &WebviewWindow) {
    let app_handle = app.clone();
    let win_clone = window.clone();

    window.on_window_event(move |event| match event {
        WindowEvent::Focused(focused) => {
            app_handle.state::<AppState>().set_main_window_focused(*focused);
        }
        WindowEvent::Destroyed => {
            app_handle.state::<AppState>().set_main_window_focused(false);
        }
        WindowEvent::CloseRequested { api, .. } => {
            persist_window_geometry(&app_handle, &win_clone);
            let state = app_handle.state::<AppState>();
            if state.is_quitting() {
                return;
            }
            match state.config_snapshot().idle_mode {
                IdleMode::HideToTray => {
                    api.prevent_close();
                    let _ = win_clone.hide();
                    state.set_main_window_focused(false);
                }
                IdleMode::UnloadWebview => {
                    // Allow this WebView2 window to close & release all Chromium RAM.
                    // `RunEvent::ExitRequested` keeps the Rust tray + WS daemon alive!
                    state.set_main_window_focused(false);
                }
            }
        }
        _ => {}
    });
}

fn persist_window_geometry(app: &AppHandle, window: &WebviewWindow) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    let state = app.state::<AppState>();
    let mut cfg = state.config_snapshot();

    if maximized {
        cfg.window_geometry.maximized = true;
    } else {
        let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
        let size: Option<PhysicalSize<u32>> = window.inner_size().ok();
        let pos: Option<PhysicalPosition<i32>> = window.outer_position().ok();
        if let Some(s) = size {
            let logical_w = ((s.width as f64) / scale).round() as u32;
            let logical_h = ((s.height as f64) / scale).round() as u32;
            if logical_w < 200 || logical_h < 200 {
                // Never overwrite real geometry with a 0x0 / minimized cold-start size
                return;
            }
        }
        let next = WindowGeometry {
            width: size
                .map(|s| ((s.width as f64) / scale).round() as u32)
                .unwrap_or(cfg.window_geometry.width),
            height: size
                .map(|s| ((s.height as f64) / scale).round() as u32)
                .unwrap_or(cfg.window_geometry.height),
            x: pos
                .map(|p| ((p.x as f64) / scale).round() as i32)
                .or(cfg.window_geometry.x),
            y: pos
                .map(|p| ((p.y as f64) / scale).round() as i32)
                .or(cfg.window_geometry.y),
            maximized: false,
        }
        .sanitized();
        cfg.window_geometry = next;
    }

    state.set_config(cfg.clone());
    if let Err(err) = config::save_config(app, &cfg) {
        tracing::warn!("Could not persist window geometry: {err}");
    }
}

#[cfg(windows)]
fn configure_windows_webview(
    window: &WebviewWindow,
    allowed_origin: &Url,
    pending_cookie: Option<ParsedSessionCookie>,
) {
    use std::time::{SystemTime, UNIX_EPOCH};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_2, COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use webview2_com::{take_pwstr, PermissionRequestedEventHandler};
    use windows::core::{Interface, HSTRING, PCWSTR, PWSTR};

    let origin_for_perm = allowed_origin.clone();
    let origin_for_cookie = allowed_origin.clone();

    let _ = window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else {
            return;
        };

        // 1. Grant microphone access strictly to the configured dreimal origin (AudioWorklet dictation)
        let mut token = 0i64;
        let handler = PermissionRequestedEventHandler::create(Box::new(move |_sender, args| {
            let Some(args) = args else {
                return Ok(());
            };
            let mut kind = Default::default();
            if args.PermissionKind(&mut kind).is_ok()
                && kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
            {
                let mut uri_raw = PWSTR::null();
                if args.Uri(&mut uri_raw).is_ok() {
                    let uri_str = take_pwstr(uri_raw);
                    if let Ok(req_url) = Url::parse(&uri_str) {
                        if is_same_origin(&origin_for_perm, &req_url) {
                            let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
                        }
                    }
                }
            }
            Ok(())
        }));
        let _ = core.add_PermissionRequested(&handler, &mut token);

        // 2. Seed the minted HttpOnly WebGUI session cookie WITH explicit `SetExpires` so WebView2
        //    persists it on disk across app restarts and Idle-in-Tray unloads (without `SetExpires`,
        //    WebView2 creates a session-only cookie that vanishes as soon as the app exits!).
        if let Some(cookie) = pending_cookie {
            if let Some(host) = origin_for_cookie.host_str() {
                if let Ok(core2) = core.cast::<ICoreWebView2_2>() {
                    if let Ok(mgr) = core2.CookieManager() {
                        let name_h = HSTRING::from(&cookie.name);
                        let val_h = HSTRING::from(&cookie.value);
                        let domain_h = HSTRING::from(host);
                        let path_h = HSTRING::from("/");
                        if let Ok(wv_cookie) = mgr.CreateCookie(
                            PCWSTR(name_h.as_ptr()),
                            PCWSTR(val_h.as_ptr()),
                            PCWSTR(domain_h.as_ptr()),
                            PCWSTR(path_h.as_ptr()),
                        ) {
                            let _ = wv_cookie.SetIsHttpOnly(true);
                            let _ = wv_cookie.SetIsSecure(cookie.secure);
                            let _ = wv_cookie.SetSameSite(COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT);
                            if let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH) {
                                let expires = now.as_secs_f64() + (cookie.max_age_secs as f64);
                                let _ = wv_cookie.SetExpires(expires);
                            }
                            let _ = mgr.AddOrUpdateCookie(&wv_cookie);
                        }
                    }
                }
            }
        }
    });
}

#[cfg(not(windows))]
fn configure_windows_webview(
    _window: &WebviewWindow,
    _allowed_origin: &Url,
    _pending_cookie: Option<ParsedSessionCookie>,
) {
}
