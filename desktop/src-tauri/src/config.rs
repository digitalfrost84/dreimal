use crate::state::{ConnectionMode, IdleMode, WindowGeometry, DEFAULT_SERVER_URL};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const CONFIG_FILENAME: &str = "config.json";

/// Non-secret desktop preferences persisted to `%APPDATA%/org.dreimal.desktop/config.json`.
/// Tokens are NEVER stored here — they live exclusively in Windows Credential Manager (`secrets.rs`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    pub mode: ConnectionMode,
    pub server_url: String,
    pub idle_mode: IdleMode,
    pub notifications_enabled: bool,
    pub show_preview: bool,
    pub notification_sound: bool,
    pub window_geometry: WindowGeometry,
    /// Origin string (`scheme://host[:port]`) for which a persistent (`SetExpires`) WebView2 cookie
    /// was seeded; prevents stale cross-origin/cross-mode skips.
    pub cookie_seeded_origin: Option<String>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            mode: ConnectionMode::Remote,
            server_url: DEFAULT_SERVER_URL.to_string(),
            idle_mode: IdleMode::UnloadWebview,
            notifications_enabled: true,
            show_preview: true,
            notification_sound: true,
            window_geometry: WindowGeometry::default(),
            cookie_seeded_origin: None,
        }
    }
}

pub fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Konnte Konfigurationsverzeichnis nicht bestimmen: {e}"))?;
    Ok(dir.join(CONFIG_FILENAME))
}

pub fn load_config(app: &AppHandle) -> AppConfig {
    let Ok(path) = config_path(app) else {
        return AppConfig::default();
    };
    load_config_from_path(&path)
}

pub fn load_config_from_path(path: &Path) -> AppConfig {
    match fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<AppConfig>(&raw) {
            Ok(mut cfg) => {
                cfg.window_geometry = cfg.window_geometry.sanitized();
                cfg
            }
            Err(err) => {
                tracing::warn!("Invalid config.json, falling back to defaults: {err}");
                AppConfig::default()
            }
        },
        Err(_) => AppConfig::default(),
    }
}

/// Atomically persists non-secret config via temp file + rename.
pub fn save_config(app: &AppHandle, cfg: &AppConfig) -> Result<(), String> {
    let path = config_path(app)?;
    save_config_to_path(&path, cfg)
}

pub fn save_config_to_path(path: &Path, cfg: &AppConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Konnte Konfigurationsordner nicht anlegen: {e}"))?;
    }
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("Konnte Konfiguration nicht serialisieren: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json.as_bytes())
        .map_err(|e| format!("Konnte temporäre Konfiguration nicht schreiben: {e}"))?;
    // On Windows, fs::rename fails if target exists in some older filesystems; remove first if rename fails.
    if let Err(first_err) = fs::rename(&tmp, path) {
        if path.exists() {
            let _ = fs::remove_file(path);
        }
        fs::rename(&tmp, path).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("Konnte Konfiguration nicht speichern ({first_err}; retry: {e})")
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_config_atomically() {
        let dir = std::env::temp_dir().join(format!(
            "threema-desktop-cfg-test-{}",
            std::process::id()
        ));
        let path = dir.join("config.json");
        let _ = fs::remove_dir_all(&dir);

        let mut cfg = AppConfig::default();
        cfg.idle_mode = IdleMode::HideToTray;
        cfg.show_preview = false;
        cfg.window_geometry.width = 1400;

        save_config_to_path(&path, &cfg).unwrap();
        let loaded = load_config_from_path(&path);
        assert_eq!(loaded.idle_mode, IdleMode::HideToTray);
        assert!(!loaded.show_preview);
        assert_eq!(loaded.window_geometry.width, 1400);

        let _ = fs::remove_dir_all(&dir);
    }
}
