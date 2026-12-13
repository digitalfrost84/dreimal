//! OS-backed secret storage for remote & local `dreimal` credentials.
//! On Windows, stores exclusively in Windows Credential Manager (`keyring` crate).
//! Never writes secrets to `config.json` or logs.

use crate::state::generate_random_hex_secret;

const ACCOUNT_REMOTE_TOKEN: &str = "webgui-token";
const ACCOUNT_LOCAL_TOKEN: &str = "local-webgui-token";
const ACCOUNT_LOCAL_PASSWORD: &str = "local-profile-password";

#[cfg(windows)]
mod imp {
    const SERVICE: &str = "org.dreimal.desktop";

    fn entry(account: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, account)
            .map_err(|e| format!("Windows Credential Manager nicht verfügbar: {e}"))
    }

    pub fn load_secret(account: &str) -> Result<Option<String>, String> {
        let entry = entry(account)?;
        match entry.get_password() {
            Ok(pw) => {
                let trimmed = pw.trim().to_string();
                if trimmed.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(trimmed))
                }
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!(
                "Konnte Geheimnis '{account}' nicht aus Windows-Tresor lesen: {e}"
            )),
        }
    }

    pub fn save_secret(account: &str, value: &str) -> Result<(), String> {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            return Err("Geheimnis darf nicht leer sein.".to_string());
        }
        entry(account)?
            .set_password(trimmed)
            .map_err(|e| format!("Konnte Geheimnis '{account}' nicht im Windows-Tresor speichern: {e}"))
    }

    pub fn delete_secret(account: &str) -> Result<(), String> {
        let entry = entry(account)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!(
                "Konnte Geheimnis '{account}' nicht aus Windows-Tresor entfernen: {e}"
            )),
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    fn store() -> &'static Mutex<HashMap<String, String>> {
        static STORE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
        STORE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub fn load_secret(account: &str) -> Result<Option<String>, String> {
        Ok(store().lock().unwrap().get(account).cloned())
    }

    pub fn save_secret(account: &str, value: &str) -> Result<(), String> {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            return Err("Geheimnis darf nicht leer sein.".to_string());
        }
        store()
            .lock()
            .unwrap()
            .insert(account.to_string(), trimmed.to_string());
        Ok(())
    }

    pub fn delete_secret(account: &str) -> Result<(), String> {
        store().lock().unwrap().remove(account);
        Ok(())
    }
}

pub fn load_token() -> Result<Option<String>, String> {
    imp::load_secret(ACCOUNT_REMOTE_TOKEN)
}

pub fn save_token(token: &str) -> Result<(), String> {
    imp::save_secret(ACCOUNT_REMOTE_TOKEN, token)
}

pub fn delete_token() -> Result<(), String> {
    imp::delete_secret(ACCOUNT_REMOTE_TOKEN)
}

/// Ensures local `webgui` bearer token and SQLCipher profile password exist in Windows Credential Manager.
pub fn ensure_local_credentials() -> Result<(String, String), String> {
    let token = match imp::load_secret(ACCOUNT_LOCAL_TOKEN)? {
        Some(t) => t,
        None => {
            let generated = generate_random_hex_secret();
            imp::save_secret(ACCOUNT_LOCAL_TOKEN, &generated)?;
            generated
        }
    };
    let password = match imp::load_secret(ACCOUNT_LOCAL_PASSWORD)? {
        Some(p) => p,
        None => {
            let generated = generate_random_hex_secret();
            imp::save_secret(ACCOUNT_LOCAL_PASSWORD, &generated)?;
            generated
        }
    };
    Ok((token, password))
}

pub fn delete_local_credentials() -> Result<(), String> {
    let _ = imp::delete_secret(ACCOUNT_LOCAL_TOKEN);
    let _ = imp::delete_secret(ACCOUNT_LOCAL_PASSWORD);
    Ok(())
}
