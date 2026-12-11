use anyhow::{Context, Result};
use futures::StreamExt;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::Path;
use std::time::Duration;

const GITHUB_RELEASES_URL: &str =
    "https://api.github.com/repos/kroqdotdev/webhooks-cc/releases/latest";
const MAX_BINARY_SIZE: u64 = 100 * 1024 * 1024; // 100 MB
const ALLOWED_DOWNLOAD_HOST: &str = "github.com";
const ALLOWED_DOWNLOAD_CDN: &str = ".githubusercontent.com";

/// The release workflow signs `checksums.txt` with an Ed25519 key and
/// publishes the signature as `checksums.txt.sig` (base64). An update is
/// installed only when one of these keys signed it, so a release someone
/// else uploaded (a stolen token, a compromised account) never reaches an
/// installed whk, by hand or by itself. The first is the key in CI
/// (`WHK_RELEASE_SIGNING_KEY`, its public half pinned in cli-release.yml
/// too); the second is kept offline for a rotation, so a lost or leaked key
/// can be replaced without stranding the installs that trust it.
pub const TRUSTED_RELEASE_KEYS: [&str; 2] = [
    "e+QRZGKuMSTe57WHzid818aOrE70ZYWsl3vIuOucSb0=",
    "wx67CSicWED4Q/y4C/Ii9QJJ8IV7Z+KupRDd2ChhI8s=",
];
const SIGNATURE_ASSET: &str = "checksums.txt.sig";

#[derive(Debug, Clone)]
pub struct Release {
    /// The tag, as `v1.2.3`.
    pub version: String,
    /// When GitHub published it (Unix seconds), when it said.
    pub published_at: Option<u64>,
    /// This platform's archive and the checksums; a release without them
    /// is recorded as found but cannot be installed here.
    pub archive_url: Option<String>,
    pub checksums_url: Option<String>,
    /// `checksums.txt.sig`; a release without one is never installed.
    pub signature_url: Option<String>,
    pub archive_name: String,
}

impl Release {
    /// The version without its `v`, parsed.
    pub fn semver(&self) -> Option<semver::Version> {
        semver::Version::parse(self.version.trim_start_matches('v')).ok()
    }
}

/// Check GitHub for a newer release. Returns None if already on latest or dev build.
pub async fn check(current_version: &str) -> Result<Option<Release>> {
    if current_version == "dev" {
        return Ok(None);
    }
    let release = latest(current_version).await?;
    let current = semver::Version::parse(current_version.trim_start_matches('v')).ok();
    match (release.semver(), current) {
        (Some(l), Some(c)) if l <= c => Ok(None),
        _ => Ok(Some(release)),
    }
}

/// The latest release on GitHub, whatever version this is.
pub async fn latest(current_version: &str) -> Result<Release> {
    let client = crate::tls::http_client()
        .timeout(Duration::from_secs(30))
        .build()?;

    let resp: serde_json::Value = client
        .get(GITHUB_RELEASES_URL)
        .header("User-Agent", format!("whk-cli/{current_version}"))
        .send()
        .await
        .context("failed to check for updates")?
        .error_for_status()
        .context("failed to check for updates")?
        .json()
        .await
        .context("failed to parse release response")?;

    let tag = resp["tag_name"]
        .as_str()
        .context("no tag_name in release")?;

    let archive_name = archive_name_for_platform(tag);
    let assets = resp["assets"].as_array().context("no assets in release")?;
    let asset_url = |name: &str| {
        assets
            .iter()
            .find(|a| a["name"].as_str() == Some(name))
            .and_then(|a| a["browser_download_url"].as_str())
            .map(String::from)
    };

    let archive_url = asset_url(&archive_name);
    let checksums_url = asset_url("checksums.txt");
    let signature_url = asset_url(SIGNATURE_ASSET);

    // Validate download URLs point to GitHub only
    for url in [&archive_url, &checksums_url].into_iter().flatten() {
        validate_github_url(url)?;
    }
    if let Some(url) = &signature_url {
        validate_github_url(url)?;
    }

    let published_at = resp["published_at"]
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .and_then(|t| u64::try_from(t.timestamp()).ok());

    Ok(Release {
        version: tag.to_string(),
        published_at,
        archive_url,
        checksums_url,
        signature_url,
        archive_name,
    })
}

/// A package manager that installed whk, and so owns its updates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PackageManager {
    /// Its name in `--json` output.
    pub name: &'static str,
    /// The command that updates whk through it.
    pub command: &'static str,
}

const HOMEBREW: PackageManager = PackageManager {
    name: "homebrew",
    command: "brew upgrade whk",
};

/// The package manager that installed the binary at `exe`: replacing a
/// Homebrew binary in place would work and leave Homebrew's record of it
/// wrong, so whk leaves those to Homebrew.
pub fn package_manager(exe: &Path) -> Option<PackageManager> {
    let resolved = std::fs::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf());
    package_manager_of_path(&resolved)
}

fn package_manager_of_path(path: &Path) -> Option<PackageManager> {
    let homebrew = path.components().any(|c| {
        let name = c.as_os_str();
        name == "Cellar" || name == ".linuxbrew" || name == "linuxbrew"
    });
    homebrew.then_some(HOMEBREW)
}

/// Probe whether the directory containing the current binary is writable.
/// Returns the resolved path to the current executable on success.
///
/// We do this before downloading so a user whose binary is in a system
/// directory (e.g. /usr/local/bin owned by root) gets a clear, actionable
/// message instead of `Permission denied (os error 13)` after a 5–10 MB
/// download.
pub fn check_install_writability() -> Result<std::path::PathBuf> {
    let current_exe = std::env::current_exe().context("failed to find current executable")?;
    // macOS can name the symlink whk was started through; replacing that
    // would turn the link into a file and leave its target as it was.
    let current_exe = std::fs::canonicalize(&current_exe).unwrap_or(current_exe);
    let parent = current_exe
        .parent()
        .context("current executable has no parent directory")?;

    let probe = parent.join(".whk-update-probe");
    match std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            Ok(current_exe)
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            anyhow::bail!(
                "cannot install update: {} is not writable.\n  \
                 whk is installed at {}.\n  \
                 Try `sudo whk update`, or reinstall whk to a user-writable \
                 location (e.g. ~/.local/bin).",
                parent.display(),
                current_exe.display()
            )
        }
        Err(e) => {
            Err(anyhow::Error::new(e)
                .context(format!("cannot check {} writability", parent.display())))
        }
    }
}

/// Download, verify, and install the update.
pub async fn apply(release: &Release) -> Result<()> {
    // Fail fast if we can't write to the install directory, before spending
    // time and bandwidth on the download.
    let current_exe = check_install_writability()?;
    let archive_url = release.archive_url.as_deref().with_context(|| {
        format!(
            "{} has no archive for this platform ({})",
            release.version, release.archive_name
        )
    })?;
    let checksums_url = release
        .checksums_url
        .as_deref()
        .with_context(|| format!("{} has no checksums.txt", release.version))?;
    let signature_url = release.signature_url.as_deref().with_context(|| {
        format!(
            "{} is not signed (no {SIGNATURE_ASSET}), so it is not installed",
            release.version
        )
    })?;

    let client = crate::tls::http_client()
        .timeout(Duration::from_secs(300))
        .build()?;

    // The checksums and their signature (small files, OK to buffer). The
    // signature covers the checksums, and the checksums the archive, whose
    // name carries the version: an older signed release cannot pass as this one.
    let checksums = download_small(&client, checksums_url).await?;
    let signature = download_small(&client, signature_url).await?;
    verify_checksums_signature(&checksums, &signature, &TRUSTED_RELEASE_KEYS)?;
    let checksums_text = String::from_utf8(checksums).context("checksums.txt is not text")?;
    let expected_hash = checksum_for(&checksums_text, &release.archive_name)
        .context("checksum not found for archive")?;

    // Download archive with streaming + size limit
    let resp = client.get(archive_url).send().await?;

    // Check Content-Length before downloading
    if let Some(content_length) = resp.content_length()
        && content_length > MAX_BINARY_SIZE
    {
        anyhow::bail!("archive too large ({content_length} bytes, max {MAX_BINARY_SIZE})");
    }

    let mut archive_bytes = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.context("download error")?;
        archive_bytes.extend_from_slice(&chunk);
        if archive_bytes.len() as u64 > MAX_BINARY_SIZE {
            anyhow::bail!("archive exceeds maximum size ({MAX_BINARY_SIZE} bytes)");
        }
    }

    // Verify checksum
    let mut hasher = Sha256::new();
    hasher.update(&archive_bytes);
    let actual_hash = hex::encode(hasher.finalize());

    if !actual_hash.eq_ignore_ascii_case(&expected_hash) {
        anyhow::bail!("checksum mismatch:\n  expected: {expected_hash}\n  actual:   {actual_hash}");
    }

    // Extract binary
    let binary_bytes = extract_binary(&archive_bytes, &release.archive_name)?;

    // Replace current binary (current_exe was resolved via check_install_writability above)
    let tmp_path = if cfg!(windows) {
        current_exe.with_extension("update-tmp.exe")
    } else {
        current_exe.with_extension("update-tmp")
    };
    write_synced(&tmp_path, &binary_bytes).context("failed to write update binary")?;

    // A build that cannot start here (a newer glibc, the wrong architecture)
    // must never replace one that can: once it had, whk could not even run
    // `whk update` to repair itself.
    if let Err(error) = smoke_test(&tmp_path, release).await {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(error);
    }

    if let Err(e) = swap_in(&tmp_path, &current_exe) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e);
    }
    Ok(())
}

/// Writes the file and flushes it to disk, so a power cut after the rename
/// cannot leave a truncated binary in its place.
fn write_synced(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut file = std::fs::File::create(path)?;
    file.write_all(bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o755))?;
    }
    file.sync_all()
}

/// Runs the new binary's `--version` and expects this release's version.
async fn smoke_test(path: &Path, release: &Release) -> Result<()> {
    let expected = format!("whk {}", release.version.trim_start_matches('v'));
    let mut command = tokio::process::Command::new(path);
    command
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    // The background check has no console; without this Windows would open
    // a window for the test run.
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let run = command.output();
    let output = tokio::time::timeout(Duration::from_secs(20), run)
        .await
        .context("the new version did not start in time, so it was not installed")?
        .context("the new version could not be started here, so it was not installed")?;
    let printed = String::from_utf8_lossy(&output.stdout);
    if !output.status.success() || !names_version(&printed, &expected) {
        anyhow::bail!(
            "the new version did not start here ({}), so it was not installed",
            String::from_utf8_lossy(&output.stderr)
                .lines()
                .next()
                .unwrap_or("it printed something else")
                .trim()
        );
    }
    Ok(())
}

/// Whether `--version` output names `expected` (`whk 1.2.3`): its first line
/// starts with it, followed by nothing or a space, so a later release may
/// add to the line without every installed whk refusing it.
fn names_version(printed: &str, expected: &str) -> bool {
    let first = printed.lines().next().unwrap_or("").trim();
    first
        .strip_prefix(expected)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace))
}

/// On Unix one rename replaces the binary: there is never a moment without
/// one, and a running whk keeps the file it started from.
#[cfg(unix)]
fn swap_in(new: &Path, current: &Path) -> Result<()> {
    std::fs::rename(new, current).context("failed to install new binary")?;
    if let Some(dir) = current.parent()
        && let Ok(dir) = std::fs::File::open(dir)
    {
        let _ = dir.sync_all();
    }
    Ok(())
}

/// Windows cannot replace a running binary, but can move it aside; a later
/// run removes the moved one (`autoupdate::remove_leftover_binary`).
#[cfg(not(unix))]
fn swap_in(new: &Path, current: &Path) -> Result<()> {
    let old_path = current.with_extension("old");
    let _ = std::fs::remove_file(&old_path);
    std::fs::rename(current, &old_path).context("failed to move current binary aside")?;
    if let Err(e) = std::fs::rename(new, current) {
        // Rollback: restore the old binary
        let _ = std::fs::rename(&old_path, current);
        return Err(e).context("failed to install new binary");
    }
    let _ = std::fs::remove_file(&old_path);
    Ok(())
}

fn validate_github_url(url: &str) -> Result<()> {
    let parsed = reqwest::Url::parse(url).context("invalid download URL")?;
    let host = parsed.host_str().unwrap_or("");
    if parsed.scheme() != "https" {
        anyhow::bail!("download URL must use HTTPS: {url}");
    }
    if host != ALLOWED_DOWNLOAD_HOST && !host.ends_with(ALLOWED_DOWNLOAD_CDN) {
        anyhow::bail!("download URL must be from github.com: {url}");
    }
    Ok(())
}

fn archive_name_for_platform(tag: &str) -> String {
    let arch = std::env::consts::ARCH;

    let target = match std::env::consts::OS {
        "macos" => format!("{arch}-apple-darwin"),
        "linux" => format!("{arch}-unknown-linux-gnu"),
        "windows" => format!("{arch}-pc-windows-msvc"),
        os => format!("{arch}-unknown-{os}"),
    };

    let ext = if std::env::consts::OS == "windows" {
        "zip"
    } else {
        "tar.gz"
    };
    format!("whk-{tag}-{target}.{ext}")
}

/// Small release files (checksums, signature) are read whole, up to 1 MB.
async fn download_small(client: &reqwest::Client, url: &str) -> Result<Vec<u8>> {
    const MAX_SMALL: usize = 1024 * 1024;
    let bytes = client
        .get(url)
        .send()
        .await
        .with_context(|| format!("failed to download {url}"))?
        .error_for_status()
        .with_context(|| format!("failed to download {url}"))?
        .bytes()
        .await
        .with_context(|| format!("failed to download {url}"))?;
    if bytes.len() > MAX_SMALL {
        anyhow::bail!("{url} is larger than expected");
    }
    Ok(bytes.to_vec())
}

/// Checks that one of `keys` (base64 Ed25519 public keys) signed `checksums`;
/// `signature` is the base64 text of `checksums.txt.sig`.
pub fn verify_checksums_signature(checksums: &[u8], signature: &[u8], keys: &[&str]) -> Result<()> {
    use aws_lc_rs::signature::{ED25519, UnparsedPublicKey};
    use base64::Engine;
    let engine = base64::engine::general_purpose::STANDARD;
    let text = std::str::from_utf8(signature).context("the release signature is not text")?;
    let signature = engine
        .decode(text.trim())
        .context("the release signature is not base64")?;
    for key in keys {
        let key = engine
            .decode(key)
            .context("a trusted release key is not base64")?;
        if UnparsedPublicKey::new(&ED25519, &key)
            .verify(checksums, &signature)
            .is_ok()
        {
            return Ok(());
        }
    }
    anyhow::bail!(
        "the release's signature does not match webhooks.cc's signing key, so it was not installed"
    )
}

/// The SHA-256 that `checksums.txt` (sha256sum's format) gives for exactly
/// `name`.
fn checksum_for(checksums: &str, name: &str) -> Option<String> {
    checksums.lines().find_map(|line| {
        let (hash, file) = line.split_once(char::is_whitespace)?;
        let file = file.trim_start().trim_start_matches('*').trim_end();
        (file == name && hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
            .then(|| hash.to_string())
    })
}

fn extract_binary(archive_bytes: &[u8], archive_name: &str) -> Result<Vec<u8>> {
    if archive_name.ends_with(".zip") {
        extract_from_zip(archive_bytes)
    } else {
        extract_from_tar_gz(archive_bytes)
    }
}

/// The Windows release is a zip holding `whk.exe`.
fn extract_from_zip(data: &[u8]) -> Result<Vec<u8>> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(data))
        .context("failed to read the zip archive")?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        if !entry.is_file() {
            continue;
        }
        let name = entry
            .name()?
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
            .to_string();
        if name == "whk" || name == "whk.exe" {
            if entry.size() > MAX_BINARY_SIZE {
                anyhow::bail!("binary in archive too large ({} bytes)", entry.size());
            }
            let mut buf = Vec::new();
            (&mut entry)
                .take(MAX_BINARY_SIZE + 1)
                .read_to_end(&mut buf)?;
            if buf.len() as u64 > MAX_BINARY_SIZE {
                anyhow::bail!("binary in archive too large");
            }
            return Ok(buf);
        }
    }
    anyhow::bail!("whk binary not found in archive")
}

fn extract_from_tar_gz(data: &[u8]) -> Result<Vec<u8>> {
    let decoder = flate2::read::GzDecoder::new(data);
    let mut archive = tar::Archive::new(decoder);

    for entry in archive.entries()? {
        let mut entry = entry?;

        // Only extract regular files
        if entry.header().entry_type() != tar::EntryType::Regular {
            continue;
        }

        let path = entry.path()?;
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");

        if name == "whk" || name == "whk.exe" {
            let size = entry.header().size()?;
            if size > MAX_BINARY_SIZE {
                anyhow::bail!("binary in archive too large ({size} bytes)");
            }
            let mut buf = Vec::with_capacity(size as usize);
            entry.read_to_end(&mut buf)?;
            return Ok(buf);
        }
    }

    anyhow::bail!("whk binary not found in archive")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_github_url_accepts_valid() {
        assert!(
            validate_github_url(
                "https://github.com/kroqdotdev/webhooks-cc/releases/download/v1.0.0/whk.tar.gz"
            )
            .is_ok()
        );
        assert!(validate_github_url("https://objects.githubusercontent.com/some-asset").is_ok());
    }

    #[test]
    fn test_validate_github_url_rejects_http() {
        assert!(validate_github_url("http://github.com/foo").is_err());
    }

    #[test]
    fn test_validate_github_url_rejects_other_hosts() {
        assert!(validate_github_url("https://evil.com/whk.tar.gz").is_err());
        assert!(validate_github_url("https://github.com.evil.com/whk.tar.gz").is_err());
    }

    fn sign(checksums: &[u8]) -> (String, String) {
        use aws_lc_rs::signature::{Ed25519KeyPair, KeyPair};
        use base64::Engine;
        let rng = aws_lc_rs::rand::SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let engine = base64::engine::general_purpose::STANDARD;
        (
            engine.encode(pair.public_key().as_ref()),
            format!("{}\n", engine.encode(pair.sign(checksums).as_ref())),
        )
    }

    #[test]
    fn a_signature_from_a_trusted_key_passes() {
        let checksums = b"abc  whk-v1.0.0-x86_64-unknown-linux-gnu.tar.gz\n";
        let (key, signature) = sign(checksums);
        let (other, _) = sign(checksums);
        verify_checksums_signature(checksums, signature.as_bytes(), &[&other, &key]).unwrap();
    }

    #[test]
    fn a_signature_from_another_key_or_over_other_text_fails() {
        let checksums = b"abc  whk-v1.0.0-x86_64-unknown-linux-gnu.tar.gz\n";
        let (key, signature) = sign(checksums);
        let (other, _) = sign(checksums);
        assert!(verify_checksums_signature(checksums, signature.as_bytes(), &[&other]).is_err());
        assert!(
            verify_checksums_signature(b"abd  whk.tar.gz\n", signature.as_bytes(), &[&key])
                .is_err()
        );
        assert!(verify_checksums_signature(checksums, b"not base64!", &[&key]).is_err());
    }

    #[test]
    fn the_release_workflow_signs_with_the_first_trusted_key() {
        let workflow = include_str!("../../../../.github/workflows/cli-release.yml");
        let pinned = format!("WHK_RELEASE_PUBLIC_KEY: \"{}\"", TRUSTED_RELEASE_KEYS[0]);
        assert!(
            workflow.contains(&pinned),
            "cli-release.yml must pin {pinned}, the key the CLI trusts first"
        );
    }

    #[test]
    fn a_checksum_is_read_for_exactly_the_archive_named() {
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let text = format!(
            "{a}  whk-v1.2.3-x86_64-unknown-linux-gnu.tar.gz.old\n{b} *whk-v1.2.3-x86_64-unknown-linux-gnu.tar.gz\n"
        );
        assert_eq!(
            checksum_for(&text, "whk-v1.2.3-x86_64-unknown-linux-gnu.tar.gz"),
            Some(b.clone())
        );
        assert_eq!(checksum_for(&text, "whk-v1.2.3-x86_64"), None);
        assert_eq!(checksum_for("xyz  whk.tar.gz", "whk.tar.gz"), None);
    }

    #[test]
    fn the_windows_zip_is_unpacked() {
        use std::io::Write;
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buf);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zip.start_file("README.txt", options).unwrap();
            zip.write_all(b"hello").unwrap();
            zip.start_file("whk.exe", options).unwrap();
            zip.write_all(b"MZ binary").unwrap();
            zip.finish().unwrap();
        }
        let binary =
            extract_binary(buf.get_ref(), "whk-v1.0.0-x86_64-pc-windows-msvc.zip").unwrap();
        assert_eq!(binary, b"MZ binary");
    }

    #[test]
    fn homebrew_installs_are_recognised() {
        use std::path::PathBuf;
        let brew = PathBuf::from("/opt/homebrew/Cellar/whk/1.20.4/bin/whk");
        assert_eq!(
            package_manager_of_path(&brew).map(|m| m.name),
            Some("homebrew")
        );
        let linuxbrew = PathBuf::from("/home/linuxbrew/.linuxbrew/Cellar/whk/1.0.0/bin/whk");
        assert!(package_manager_of_path(&linuxbrew).is_some());
        assert!(package_manager_of_path(&PathBuf::from("/usr/local/bin/whk")).is_none());
        assert!(package_manager_of_path(&PathBuf::from("/home/me/.local/bin/whk")).is_none());
    }

    #[cfg(unix)]
    fn release_named(version: &str) -> Release {
        Release {
            version: version.to_string(),
            published_at: None,
            archive_url: None,
            checksums_url: None,
            signature_url: None,
            archive_name: String::new(),
        }
    }

    #[cfg(unix)]
    fn script(dir: &std::path::Path, body: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("whk.update-tmp");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_new_binary_must_start_and_name_its_version_before_it_is_installed() {
        let dir = std::env::temp_dir().join(format!("whk-smoke-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let good = script(&dir, "echo 'whk 1.21.0'");
        smoke_test(&good, &release_named("v1.21.0")).await.unwrap();
        assert!(smoke_test(&good, &release_named("v1.21.1")).await.is_err());
        let broken = script(&dir, "echo 'GLIBC_2.99 not found' >&2; exit 1");
        let error = smoke_test(&broken, &release_named("v1.21.0"))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("GLIBC_2.99"), "{error}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_version_line_may_grow_but_must_name_the_version() {
        assert!(names_version("whk 1.21.0\n", "whk 1.21.0"));
        assert!(names_version("whk 1.21.0 (abc123)\n", "whk 1.21.0"));
        assert!(!names_version("whk 1.21.01\n", "whk 1.21.0"));
        assert!(!names_version("whk 1.21.1\n", "whk 1.21.0"));
        assert!(!names_version("", "whk 1.21.0"));
    }

    /// The updater test-runs a new binary's `--version` and expects this
    /// line; changing it needs `names_version` to still accept it.
    #[test]
    fn version_output_is_whk_and_the_version() {
        use clap::CommandFactory;
        let rendered = crate::cli::Cli::command().render_version().to_string();
        assert!(
            names_version(&rendered, &format!("whk {}", env!("WHK_VERSION"))),
            "{rendered:?}"
        );
    }

    #[test]
    fn test_archive_name_for_platform() {
        let name = archive_name_for_platform("v1.0.0");
        assert!(name.starts_with("whk-v1.0.0-"));
        assert!(name.ends_with(".tar.gz") || name.ends_with(".zip"));
    }
}
