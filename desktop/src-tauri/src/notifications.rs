use crate::state::NotificationPayload;
use tauri::AppHandle;

#[cfg(windows)]
mod imp {
    use super::*;
    use crate::state::APP_AUMID;
    use crate::webview_win;
    use std::fs;
    use std::path::PathBuf;
    use tauri::Manager;
    use tauri_winrt_notification::{Duration, IconCrop, Sound, Toast};
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };
    use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;

    const TOAST_ICON_PNG: &[u8] = include_bytes!("../icons/128x128.png");

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn ensure_toast_icon_file(app: &AppHandle) -> Option<PathBuf> {
        let dir = app.path().app_local_data_dir().ok()?;
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("toast-icon.png");
        if !path.exists() {
            let _ = fs::write(&path, TOAST_ICON_PNG);
        }
        Some(path)
    }

    /// Registers our AppUserModelID in the process and HKCU so native Windows Toast Notifications
    /// work reliably both when installed via NSIS AND when launched as a portable `.exe`.
    pub fn init_windows_aumid(app: &AppHandle) {
        let aumid_h = HSTRING::from(APP_AUMID);
        unsafe {
            let _ = SetCurrentProcessExplicitAppUserModelID(PCWSTR(aumid_h.as_ptr()));
        }

        let icon_path = ensure_toast_icon_file(app);
        let subkey = format!("Software\\Classes\\AppUserModelId\\{APP_AUMID}");
        let subkey_w = to_wide_null(&subkey);

        unsafe {
            let mut hkey = HKEY::default();
            let status = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                Some(0),
                None,
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                None,
                &mut hkey,
                None,
            );
            if status.is_ok() {
                let name_key = to_wide_null("DisplayName");
                let name_val = to_wide_null("Threema");
                let name_bytes = std::slice::from_raw_parts(
                    name_val.as_ptr() as *const u8,
                    name_val.len() * 2,
                );
                let _ = RegSetValueExW(
                    hkey,
                    PCWSTR(name_key.as_ptr()),
                    Some(0),
                    REG_SZ,
                    Some(name_bytes),
                );

                if let Some(icon) = icon_path {
                    let icon_key = to_wide_null("IconUri");
                    let icon_val = to_wide_null(&icon.to_string_lossy());
                    let icon_bytes = std::slice::from_raw_parts(
                        icon_val.as_ptr() as *const u8,
                        icon_val.len() * 2,
                    );
                    let _ = RegSetValueExW(
                        hkey,
                        PCWSTR(icon_key.as_ptr()),
                        Some(0),
                        REG_SZ,
                        Some(icon_bytes),
                    );
                }
                let _ = RegCloseKey(hkey);
            }
        }
    }

    pub fn show_toast(app: &AppHandle, payload: NotificationPayload) {
        let app_for_click = app.clone();
        let chat_id = payload.chat_id.clone();

        let mut toast = Toast::new(APP_AUMID)
            .title(&payload.title)
            .text1(&payload.body)
            .duration(Duration::Short)
            .sound(if payload.play_sound {
                Some(Sound::Default)
            } else {
                None
            });

        if let Some(icon_path) = ensure_toast_icon_file(app) {
            toast = toast.icon(&icon_path, IconCrop::Circular, "Threema");
        }

        toast = toast.on_activated(move |_action| {
            let app_clone = app_for_click.clone();
            let cid = chat_id.clone();
            let _ = app_for_click.run_on_main_thread(move || {
                if let Err(err) = webview_win::open_chat_window(&app_clone, Some(&cid)) {
                    tracing::warn!("Failed to open chat window from toast click: {err}");
                }
            });
            Ok(())
        });

        if let Err(err) = toast.show() {
            tracing::warn!("Failed to display Windows Toast notification: {err}");
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;

    pub fn init_windows_aumid(_app: &AppHandle) {}

    pub fn show_toast(_app: &AppHandle, payload: NotificationPayload) {
        tracing::info!(
            chat_id = %payload.chat_id,
            title = %payload.title,
            "Toast notification (non-Windows stub)"
        );
    }
}

pub use imp::{init_windows_aumid, show_toast};
