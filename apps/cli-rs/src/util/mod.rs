pub mod body;
pub mod format;
pub mod live;
pub mod parsed;
pub mod star;
pub mod url;

use std::path::Path;
use std::{fs, io};

/// Creates `path`, which must not exist yet (so a file or link planted
/// there is never written through), with `permissions` or `0600`.
pub(crate) fn create_new(
    path: &Path,
    permissions: Option<&fs::Permissions>,
) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        options.mode(permissions.map_or(0o600, |p| p.mode() & 0o7777));
    }
    let file = options.open(path)?;
    // The umask may have taken bits away; the copy gets the file's own.
    if let Some(permissions) = permissions {
        file.set_permissions(permissions.clone())?;
    }
    Ok(file)
}

/// A request id as given on the command line, trimmed, or a usage error
/// (exit 2) when it cannot be one: the API's request ids are UUIDs, so
/// nothing is asked for an id that cannot exist.
pub fn request_id(value: &str) -> anyhow::Result<&str> {
    let value = value.trim();
    if is_uuid(value) {
        return Ok(value);
    }
    Err(crate::error::CliError::Usage(format!(
        "{} is not a request id: `whk requests list <slug>` shows them",
        crate::cli::output::sanitize_line(value)
    ))
    .into())
}

/// Whether a value is a UUID in its usual 8-4-4-4-12 hex form, as the API's
/// ids are.
pub fn is_uuid(value: &str) -> bool {
    value.len() == 36
        && value.char_indices().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}
