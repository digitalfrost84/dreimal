//! Manages the bundled local `dreimal` Node 24 sidecar and in-app QR pairing.
//!
//! Only spawned when the user selects `ConnectionMode::Local` (All-in-One Standalone).
//! In `ConnectionMode::Remote`, zero Node child processes are started.

use crate::events_client;
use crate::secrets;
use crate::state::{build_local_daemon_config_json, sha256_hex};
use base64::Engine;
use serde::Serialize;
use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use url::Url;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
mod job_object {
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::sync::OnceLock;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    struct JobHandle(usize);

    static SIDECAR_JOB: OnceLock<Option<JobHandle>> = OnceLock::new();

    fn get_or_create_job() -> Option<HANDLE> {
        let entry = SIDECAR_JOB.get_or_init(|| unsafe {
            let job = CreateJobObjectW(None, PCWSTR::null()).ok()?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let res = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if res.is_err() {
                let _ = CloseHandle(job);
                return None;
            }
            Some(JobHandle(job.0 as usize))
        });
        entry
            .as_ref()
            .map(|h| HANDLE(h.0 as *mut core::ffi::c_void))
    }

    /// Binds every spawned `node.exe` sidecar to a `KILL_ON_JOB_CLOSE` Win32 Job Object so even
    /// an abrupt crash or Task Manager termination cannot leave an orphan Node daemon behind.
    pub fn attach_child(child: &Child) {
        let Some(job) = get_or_create_job() else {
            tracing::warn!("Could not initialize Win32 Job Object for local-core sidecar");
            return;
        };
        unsafe {
            let proc_handle = HANDLE(child.as_raw_handle());
            if let Err(err) = AssignProcessToJobObject(job, proc_handle) {
                tracing::warn!("AssignProcessToJobObject failed for local-core sidecar: {err:?}");
            }
        }
    }
}

const MAX_STDERR_LINES: usize = 30;
const DAEMON_START_TIMEOUT_SECS: u64 = 25;

#[derive(Debug, Clone)]
pub struct BundlePaths {
    pub node_exe: PathBuf,
    pub cli_entry: PathBuf,
    pub pair_entry: PathBuf,
    pub runtime_dir: PathBuf,
    pub web_dir: PathBuf,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingStatusDto {
    pub phase: String,
    pub qr_data_uri: Option<String>,
    pub emojis: Vec<String>,
    pub error: Option<String>,
    pub is_paired: bool,
}

pub struct LocalCoreManager {
    daemon_child: Mutex<Option<Child>>,
    daemon_port: AtomicU16,
    daemon_stderr: Arc<Mutex<VecDeque<String>>>,
    pair_child: Mutex<Option<Child>>,
    pair_stderr: Arc<Mutex<VecDeque<String>>>,
}

impl Default for LocalCoreManager {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalCoreManager {
    pub fn new() -> Self {
        Self {
            daemon_child: Mutex::new(None),
            daemon_port: AtomicU16::new(0),
            daemon_stderr: Arc::new(Mutex::new(VecDeque::with_capacity(MAX_STDERR_LINES))),
            pair_child: Mutex::new(None),
            pair_stderr: Arc::new(Mutex::new(VecDeque::with_capacity(MAX_STDERR_LINES))),
        }
    }

    /// Resolves the bundled Windows `core/` directory inside Tauri's `resource_dir`.
    pub fn resolve_bundle(app: &AppHandle) -> Option<BundlePaths> {
        let res_dir = app.path().resource_dir().ok()?;
        let core_dir = res_dir.join("core");
        let node_name = if cfg!(windows) { "node.exe" } else { "node" };
        let node_exe = core_dir.join(node_name);
        let app_dir = if core_dir.join("dreimal").is_dir() {
            core_dir.join("dreimal")
        } else {
            core_dir.join("threema-core")
        };
        let cli_entry = app_dir.join("src").join("cli.ts");
        let pair_entry = app_dir.join("src").join("pair.ts");
        let runtime_dir = core_dir.join("runtime");
        let web_dir = app_dir.join("web");

        if node_exe.is_file()
            && cli_entry.is_file()
            && pair_entry.is_file()
            && runtime_dir.join("threema-backend.cjs").is_file()
            && runtime_dir.join("libthreema_bg.wasm").is_file()
        {
            Some(BundlePaths {
                node_exe,
                cli_entry,
                pair_entry,
                runtime_dir,
                web_dir,
            })
        } else {
            None
        }
    }

    pub fn is_bundle_available(app: &AppHandle) -> bool {
        Self::resolve_bundle(app).is_some()
    }

    pub fn local_root_dir(app: &AppHandle) -> Result<PathBuf, String> {
        let dir = app
            .path()
            .app_local_data_dir()
            .map_err(|e| format!("Konnte lokales Datenverzeichnis nicht bestimmen: {e}"))?;
        Ok(dir.join("local-core"))
    }

    pub fn profile_dir(app: &AppHandle) -> Result<PathBuf, String> {
        Ok(Self::local_root_dir(app)?.join("profile"))
    }

    /// Returns true when a paired Threema identity (`data/keystorage.bin`) exists locally.
    pub fn is_paired(app: &AppHandle) -> bool {
        let Ok(pdir) = Self::profile_dir(app) else {
            return false;
        };
        pdir.join("data").join("keystorage.bin").is_file()
    }

    pub fn active_local_url(&self) -> Option<Url> {
        let port = self.daemon_port.load(Ordering::Relaxed);
        if port == 0 {
            return None;
        }
        Url::parse(&format!("http://127.0.0.1:{port}/")).ok()
    }

    /// Writes `profile.pw` and `local.json` with tight permissions and returns the config path + bearer token.
    fn prepare_local_config(
        app: &AppHandle,
        bundle: &BundlePaths,
        port: u16,
    ) -> Result<(PathBuf, String), String> {
        let (token, password) = secrets::ensure_local_credentials()?;
        let root = Self::local_root_dir(app)?;
        let profile_dir = root.join("profile");
        fs::create_dir_all(&profile_dir)
            .map_err(|e| format!("Konnte lokales Profilverzeichnis nicht anlegen: {e}"))?;

        let pw_path = root.join("profile.pw");
        write_private_file(&pw_path, &format!("{password}\n"))?;

        let cfg_json = build_local_daemon_config_json(
            port,
            &profile_dir,
            &pw_path,
            &bundle.runtime_dir,
            &bundle.web_dir,
            &sha256_hex(&token),
        );
        let cfg_text = serde_json::to_string_pretty(&cfg_json)
            .map_err(|e| format!("Konnte lokale Daemon-Config nicht serialisieren: {e}"))?;
        let cfg_path = root.join("local.json");
        write_private_file(&cfg_path, &cfg_text)?;

        Ok((cfg_path, token))
    }

    /// Starts the in-app Threema 2.0 Device Join QR pairing process (`src/pair.ts`).
    pub fn start_pairing(&self, app: &AppHandle) -> Result<(), String> {
        let bundle = Self::resolve_bundle(app).ok_or_else(|| {
            "Lokaler Core ist in dieser Build-Variante nicht gebündelt.".to_string()
        })?;

        self.stop_daemon();
        self.cancel_pairing();

        if Self::is_paired(app) {
            return Err(
                "Es ist bereits ein lokales Threema-Profil gekoppelt. Bitte zuerst zurücksetzen."
                    .to_string(),
            );
        }

        let profile_dir = Self::profile_dir(app)?;
        let _ = fs::remove_file(profile_dir.join("pair-state.json"));
        let _ = fs::remove_file(profile_dir.join("join-qr.svg"));

        let (cfg_path, _token) = Self::prepare_local_config(app, &bundle, 18821)?;

        {
            self.pair_stderr.lock().unwrap().clear();
        }

        let mut child = spawn_node_script(&bundle, &bundle.pair_entry, &cfg_path)?;
        if let Some(stderr) = child.stderr.take() {
            spawn_stderr_collector(stderr, Arc::clone(&self.pair_stderr));
        }

        *self.pair_child.lock().unwrap() = Some(child);
        Ok(())
    }

    /// Polls `pair-state.json` + `join-qr.svg` + child process status for the Settings UI.
    pub fn poll_pairing_status(&self, app: &AppHandle) -> PairingStatusDto {
        let is_paired_disk = Self::is_paired(app);

        let mut exit_err: Option<String> = None;
        let mut exited_ok = false;
        let mut is_running = false;
        {
            let mut guard = self.pair_child.lock().unwrap();
            if let Some(child) = guard.as_mut() {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        if status.success() {
                            exited_ok = true;
                        } else {
                            let tail = format_stderr_tail(&self.pair_stderr);
                            exit_err = Some(if tail.is_empty() {
                                format!("Kopplung abgebrochen (Exit-Code {status}).")
                            } else {
                                format!("Kopplung fehlgeschlagen: {tail}")
                            });
                        }
                        *guard = None;
                    }
                    Ok(None) => {
                        is_running = true;
                    }
                    Err(err) => {
                        exit_err = Some(format!("Kopplungs-Prozessfehler: {err}"));
                        *guard = None;
                    }
                }
            }
        }

        if let Some(err) = exit_err {
            return PairingStatusDto {
                phase: "error".to_string(),
                qr_data_uri: None,
                emojis: Vec::new(),
                error: Some(err),
                is_paired: is_paired_disk,
            };
        }

        if exited_ok && is_paired_disk {
            return PairingStatusDto {
                phase: "paired".to_string(),
                qr_data_uri: None,
                emojis: Vec::new(),
                error: None,
                is_paired: true,
            };
        }

        let Ok(profile_dir) = Self::profile_dir(app) else {
            return PairingStatusDto {
                phase: "idle".to_string(),
                qr_data_uri: None,
                emojis: Vec::new(),
                error: None,
                is_paired: is_paired_disk,
            };
        };

        let state_path = profile_dir.join("pair-state.json");
        if let Ok(raw) = fs::read_to_string(&state_path) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                let phase = val
                    .get("phase")
                    .and_then(|v| v.as_str())
                    .unwrap_or(if is_running { "initializing" } else { "idle" })
                    .to_string();

                let qr_data_uri = if phase == "waiting-for-handshake" {
                    fs::read(profile_dir.join("join-qr.svg"))
                        .ok()
                        .filter(|b| !b.is_empty())
                        .map(|bytes| {
                            let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
                            format!("data:image/svg+xml;base64,{b64}")
                        })
                } else {
                    None
                };

                let emojis = val
                    .get("emojis")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|e| e.as_str().map(ToString::to_string))
                            .collect()
                    })
                    .unwrap_or_default();

                // Only report `paired` once the pairing process has flushed & exited cleanly
                let effective_phase = if phase == "paired" && is_running {
                    "finishing".to_string()
                } else {
                    phase
                };

                return PairingStatusDto {
                    phase: effective_phase,
                    qr_data_uri,
                    emojis,
                    error: None,
                    is_paired: is_paired_disk && !is_running,
                };
            }
        }

        PairingStatusDto {
            phase: if is_running {
                "initializing".to_string()
            } else if is_paired_disk {
                "paired".to_string()
            } else {
                "idle".to_string()
            },
            qr_data_uri: None,
            emojis: Vec::new(),
            error: None,
            is_paired: is_paired_disk,
        }
    }

    pub fn cancel_pairing(&self) {
        let mut guard = self.pair_child.lock().unwrap();
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    /// Ensures the local `dreimal` Node daemon is running and responsive on `127.0.0.1:<port>`.
    pub async fn ensure_daemon_running(&self, app: &AppHandle) -> Result<(Url, String), String> {
        let bundle = Self::resolve_bundle(app).ok_or_else(|| {
            "Lokaler Core ist in dieser Build-Variante nicht gebündelt.".to_string()
        })?;

        if !Self::is_paired(app) {
            return Err("Lokales Profil ist noch nicht gekoppelt.".to_string());
        }

        // Reuse already-running healthy local daemon
        if let Some(existing_url) = self.active_local_url() {
            let still_alive = {
                let mut guard = self.daemon_child.lock().unwrap();
                match guard.as_mut() {
                    Some(child) => matches!(child.try_wait(), Ok(None)),
                    None => false,
                }
            };
            if still_alive {
                let (token, _) = secrets::ensure_local_credentials()?;
                if events_client::verify_connection(&existing_url, &token)
                    .await
                    .is_ok()
                {
                    return Ok((existing_url, token));
                }
            }
        }

        self.stop_daemon();
        self.cancel_pairing();

        let port = pick_free_loopback_port()?;
        let (cfg_path, token) = Self::prepare_local_config(app, &bundle, port)?;

        {
            self.daemon_stderr.lock().unwrap().clear();
        }

        let mut child = spawn_node_script(&bundle, &bundle.cli_entry, &cfg_path)?;
        if let Some(stderr) = child.stderr.take() {
            spawn_stderr_collector(stderr, Arc::clone(&self.daemon_stderr));
        }

        *self.daemon_child.lock().unwrap() = Some(child);
        self.daemon_port.store(port, Ordering::SeqCst);

        let local_url = Url::parse(&format!("http://127.0.0.1:{port}/"))
            .map_err(|e| format!("Ungültige lokale URL: {e}"))?;

        let deadline = Instant::now() + Duration::from_secs(DAEMON_START_TIMEOUT_SECS);
        loop {
            // Fail fast if child exited unexpectedly
            {
                let mut guard = self.daemon_child.lock().unwrap();
                if let Some(child) = guard.as_mut() {
                    if let Ok(Some(status)) = child.try_wait() {
                        *guard = None;
                        self.daemon_port.store(0, Ordering::SeqCst);
                        let tail = format_stderr_tail(&self.daemon_stderr);
                        return Err(if tail.is_empty() {
                            format!("Lokaler Dreimal-Daemon wurde unerwartet beendet ({status}).")
                        } else {
                            format!("Lokaler Dreimal-Daemon Startfehler: {tail}")
                        });
                    }
                }
            }

            if events_client::verify_connection(&local_url, &token)
                .await
                .is_ok()
            {
                return Ok((local_url, token));
            }

            if Instant::now() >= deadline {
                let tail = format_stderr_tail(&self.daemon_stderr);
                self.stop_daemon();
                return Err(if tail.is_empty() {
                    "Lokaler Dreimal-Daemon hat innerhalb von 25s nicht geantwortet.".to_string()
                } else {
                    format!("Lokaler Dreimal-Daemon Timeout: {tail}")
                });
            }

            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    pub fn stop_daemon(&self) {
        self.daemon_port.store(0, Ordering::SeqCst);
        let mut guard = self.daemon_child.lock().unwrap();
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    pub fn stop_all(&self) {
        self.cancel_pairing();
        self.stop_daemon();
    }

    /// Stops local processes and wipes local profile + local secrets so the user can re-pair cleanly.
    pub fn reset_local_profile(&self, app: &AppHandle) -> Result<(), String> {
        self.stop_all();
        let root = Self::local_root_dir(app)?;
        if root.exists() {
            fs::remove_dir_all(&root)
                .map_err(|e| format!("Konnte lokales Profilverzeichnis nicht löschen: {e}"))?;
        }
        secrets::delete_local_credentials()?;
        Ok(())
    }
}

impl Drop for LocalCoreManager {
    fn drop(&mut self) {
        self.stop_all();
    }
}

fn pick_free_loopback_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Konnte keinen freien lokalen Port reservieren: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Konnte lokalen Port nicht lesen: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

fn spawn_node_script(
    bundle: &BundlePaths,
    script: &Path,
    config_path: &Path,
) -> Result<Child, String> {
    let mut cmd = Command::new(&bundle.node_exe);
    cmd.arg(script)
        .arg("--config")
        .arg(config_path)
        .current_dir(
            bundle
                .cli_entry
                .parent()
                .and_then(Path::parent)
                .unwrap_or(&bundle.runtime_dir),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd
        .spawn()
        .map_err(|e| format!("Konnte lokalen Node-Core nicht starten: {e}"))?;

    #[cfg(windows)]
    job_object::attach_child(&child);

    Ok(child)
}

fn spawn_stderr_collector(
    stderr: std::process::ChildStderr,
    buf: Arc<Mutex<VecDeque<String>>>,
) {
    std::thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            tracing::warn!("[local-core] {trimmed}");
            let mut guard = buf.lock().unwrap();
            if guard.len() >= MAX_STDERR_LINES {
                guard.pop_front();
            }
            guard.push_back(trimmed.to_string());
        }
    });
}

fn format_stderr_tail(buf: &Arc<Mutex<VecDeque<String>>>) -> String {
    let guard = buf.lock().unwrap();
    guard
        .iter()
        .rev()
        .take(4)
        .cloned()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(" | ")
}

fn write_private_file(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Konnte Verzeichnis nicht anlegen: {e}"))?;
    }
    fs::write(path, content.as_bytes())
        .map_err(|e| format!("Konnte Datei '{}' nicht schreiben: {e}", path.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }

    Ok(())
}
