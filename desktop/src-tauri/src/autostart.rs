//! Canonical Windows Autostart manager backed by `HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Run`.
//!
//! Guarantees:
//! - Never trusts mere key existence (`auto-launch` ignores the registered path!).
//! - Prefers the NSIS-installed binary (`%LOCALAPPDATA%\Dreimal\dreimal-desktop.exe`) over a
//!   transient portable `.exe` whenever an installed copy exists on disk.
//! - Reconciles stale/portable registry paths on startup without ever auto-enabling an absent key
//!   and without ever overriding an explicit Windows Task Manager Startup disable.

use crate::state::{autostart_target_matches, build_autostart_command};

#[cfg(windows)]
mod imp {
    use super::*;
    use std::path::PathBuf;
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegGetValueW, RegOpenKeyExW, RegSetValueExW,
        HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_BINARY, REG_OPTION_NON_VOLATILE, REG_SZ,
        RRF_RT_REG_BINARY, RRF_RT_REG_SZ,
    };

    const RUN_SUBKEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
    const APPROVED_SUBKEY: &str =
        r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    const VALUE_NAME: &str = "Dreimal";
    const APPROVED_ENABLED_BYTES: [u8; 12] = [0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Resolves the canonical executable path for Autostart registration:
    /// prefers `%LOCALAPPDATA%\Dreimal\dreimal-desktop.exe` whenever installed,
    /// falling back to `std::env::current_exe()`.
    pub fn preferred_autostart_exe() -> Option<PathBuf> {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let installed = PathBuf::from(local_app_data)
                .join("Dreimal")
                .join("dreimal-desktop.exe");
            if installed.is_file() {
                return Some(installed);
            }
        }
        std::env::current_exe().ok()
    }

    fn read_run_value() -> Option<String> {
        let subkey_w = to_wide_null(RUN_SUBKEY);
        let value_w = to_wide_null(VALUE_NAME);
        let mut size_bytes: u32 = 0;

        unsafe {
            let err = RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                PCWSTR(value_w.as_ptr()),
                RRF_RT_REG_SZ,
                None,
                None,
                Some(&mut size_bytes),
            );
            if err.is_err() || size_bytes < 2 {
                return None;
            }
            let mut buf = vec![0u16; (size_bytes as usize).div_ceil(2)];
            let err2 = RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                PCWSTR(value_w.as_ptr()),
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
                Some(&mut size_bytes),
            );
            if err2.is_err() {
                return None;
            }
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            let s = String::from_utf16_lossy(&buf[..len]).trim().to_string();
            if s.is_empty() {
                None
            } else {
                Some(s)
            }
        }
    }

    fn is_task_manager_disabled() -> bool {
        let subkey_w = to_wide_null(APPROVED_SUBKEY);
        let value_w = to_wide_null(VALUE_NAME);
        let mut buf = [0u8; 32];
        let mut size_bytes: u32 = buf.len() as u32;

        unsafe {
            let err = RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                PCWSTR(value_w.as_ptr()),
                RRF_RT_REG_BINARY,
                None,
                Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
                Some(&mut size_bytes),
            );
            if err.is_err() || size_bytes < 8 {
                return false;
            }
            let slice = &buf[..(size_bytes as usize)];
            // Windows marks Task Manager disabled entries with non-zero timestamp in last 8 bytes
            !slice[slice.len() - 8..].iter().all(|&b| b == 0)
        }
    }

    fn write_run_value(command_line: &str, reset_task_manager_override: bool) -> Result<(), String> {
        let subkey_w = to_wide_null(RUN_SUBKEY);
        let value_w = to_wide_null(VALUE_NAME);
        let cmd_w = to_wide_null(command_line);

        unsafe {
            let mut hkey = HKEY::default();
            let err = RegCreateKeyExW(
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
            if err.is_err() {
                return Err(format!("Konnte Run-Registry-Schlüssel nicht öffnen: {err:?}"));
            }
            let bytes = std::slice::from_raw_parts(cmd_w.as_ptr() as *const u8, cmd_w.len() * 2);
            let set_err = RegSetValueExW(
                hkey,
                PCWSTR(value_w.as_ptr()),
                Some(0),
                REG_SZ,
                Some(bytes),
            );
            let _ = RegCloseKey(hkey);
            if set_err.is_err() {
                return Err(format!("Konnte Autostart-Eintrag nicht schreiben: {set_err:?}"));
            }

            if reset_task_manager_override {
                let app_subkey_w = to_wide_null(APPROVED_SUBKEY);
                let mut ahkey = HKEY::default();
                if RegOpenKeyExW(
                    HKEY_CURRENT_USER,
                    PCWSTR(app_subkey_w.as_ptr()),
                    Some(0),
                    KEY_WRITE,
                    &mut ahkey,
                )
                .is_ok()
                {
                    let _ = RegSetValueExW(
                        ahkey,
                        PCWSTR(value_w.as_ptr()),
                        Some(0),
                        REG_BINARY,
                        Some(&APPROVED_ENABLED_BYTES),
                    );
                    let _ = RegCloseKey(ahkey);
                }
            }
        }
        Ok(())
    }

    fn delete_run_value() -> Result<(), String> {
        let subkey_w = to_wide_null(RUN_SUBKEY);
        let value_w = to_wide_null(VALUE_NAME);
        unsafe {
            let mut hkey = HKEY::default();
            if RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                Some(0),
                KEY_WRITE,
                &mut hkey,
            )
            .is_ok()
            {
                let _ = RegDeleteValueW(hkey, PCWSTR(value_w.as_ptr()));
                let _ = RegCloseKey(hkey);
            }
        }
        Ok(())
    }

    /// Reconciles an existing enabled Autostart registry entry to point to the canonical
    /// executable (preferring NSIS-installed over portable). Never auto-enables when absent,
    /// and never overrides an explicit Windows Task Manager disable.
    pub fn reconcile_on_startup() {
        let Some(existing) = read_run_value() else {
            return;
        };
        if is_task_manager_disabled() {
            return;
        }
        let Some(preferred) = preferred_autostart_exe() else {
            return;
        };
        let preferred_str = preferred.to_string_lossy();
        if !autostart_target_matches(&existing, &preferred_str) {
            let desired_cmd = build_autostart_command(&preferred_str);
            tracing::info!(
                old = %existing,
                new = %desired_cmd,
                "Reconciling stale Windows autostart registry entry to canonical executable"
            );
            let _ = write_run_value(&desired_cmd, false);
        }
    }

    pub fn is_enabled() -> bool {
        let Some(existing) = read_run_value() else {
            return false;
        };
        if is_task_manager_disabled() {
            return false;
        }
        match preferred_autostart_exe() {
            Some(preferred) => autostart_target_matches(&existing, &preferred.to_string_lossy()),
            None => true,
        }
    }

    pub fn set_enabled(enabled: bool) -> Result<(), String> {
        if enabled {
            let preferred = preferred_autostart_exe()
                .ok_or_else(|| "Konnte eigenen Programmpfad für Autostart nicht bestimmen.".to_string())?;
            let cmd = build_autostart_command(&preferred.to_string_lossy());
            write_run_value(&cmd, true)
        } else {
            delete_run_value()
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::sync::atomic::{AtomicBool, Ordering};

    static ENABLED: AtomicBool = AtomicBool::new(false);

    pub fn reconcile_on_startup() {}

    pub fn is_enabled() -> bool {
        ENABLED.load(Ordering::Relaxed)
    }

    pub fn set_enabled(enabled: bool) -> Result<(), String> {
        ENABLED.store(enabled, Ordering::Relaxed);
        Ok(())
    }
}

pub use imp::{is_enabled, reconcile_on_startup, set_enabled};
