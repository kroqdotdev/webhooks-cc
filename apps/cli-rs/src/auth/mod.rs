use anyhow::{Context, Result};
use std::fs;
use std::path::PathBuf;

use crate::types::Token;

/// `whk` in the user's config directory (`~/.config` on Linux).
pub fn config_dir() -> Result<PathBuf> {
    let base = dirs::config_dir().context("could not determine config directory")?;
    Ok(base.join("whk"))
}

fn token_path() -> Result<PathBuf> {
    Ok(config_dir()?.join("token.json"))
}

/// Save token to disk with restrictive permissions set atomically.
pub fn save_token(token: &Token) -> Result<()> {
    let dir = config_dir()?;
    fs::create_dir_all(&dir).context("failed to create config directory")?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).ok();
    }

    let path = token_path()?;
    let json = serde_json::to_string_pretty(token)?;

    // Write with restrictive permissions from the start (no TOCTOU window)
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&path)
            .context("failed to create token file")?;
        file.write_all(json.as_bytes())
            .context("failed to write token file")?;
    }

    #[cfg(not(unix))]
    {
        fs::write(&path, json).context("failed to write token file")?;
    }

    Ok(())
}

/// Load token from disk. Returns `None` if not found.
pub fn load_token() -> Result<Option<Token>> {
    let path = token_path()?;
    if !path.exists() {
        return Ok(None);
    }
    let contents = fs::read_to_string(&path).context("failed to read token file")?;
    let token: Token = serde_json::from_str(&contents).context("failed to parse token file")?;
    Ok(Some(token))
}

/// Delete the stored token.
pub fn clear_token() -> Result<()> {
    let path = token_path()?;
    if path.exists() {
        fs::remove_file(&path).context("failed to remove token file")?;
    }
    Ok(())
}

/// Check whether a valid token exists on disk.
pub fn is_logged_in() -> bool {
    load_token().ok().flatten().is_some()
}
