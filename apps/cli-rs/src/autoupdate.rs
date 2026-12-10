//! whk keeps itself current.
//!
//! At most once a day a command starts a detached `whk update-background`,
//! which asks GitHub for the latest release and, when whk may install it,
//! downloads it, checks its signature and replaces the binary. The command
//! that started it never waits, and a running whk keeps the version it
//! started with: the next run is the new one, and says so once.
//!
//! What is installed by itself: a newer release of the same major version
//! (whose `--json` output and exit statuses stay stable for agents and
//! scripts), once it has been out for a day, so a bad release can be pulled
//! before it reaches everyone; never a prerelease. A new major version, a
//! Homebrew install, a binary in a directory whk cannot write to, and
//! installs turned off (`whk update --auto off`, `WHK_NO_AUTO_UPDATE`) get a
//! notice at a terminal instead, at most once a day. CI (`CI` set) and
//! `WHK_NO_UPDATE_CHECK` turn off the check itself; the warning below the
//! minimum still prints.
//!
//! The API names the oldest version webhooks.cc supports in
//! `X-Whk-Cli-Minimum`. Below it, whk updates at once, whatever the day's
//! check and the day's wait say, and warns on every command until it is
//! current, so raising the minimum moves every install off a bad release.
//!
//! The state lives in `update.json` beside `token.json`. Nothing here ever
//! fails a command: every error is swallowed, and with `--json` nothing is
//! printed, since stderr carries the error JSON a caller parses.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use semver::Version;
use serde::{Deserialize, Serialize};

use crate::api::update;

/// A successful check is good for a day.
const CHECK_EVERY: u64 = 24 * 3600;
/// A check that was started and did not finish is tried again after an hour.
const RETRY_AFTER: u64 = 3600;
/// Below the minimum, a few minutes.
const URGENT_RETRY_AFTER: u64 = 10 * 60;
/// A release is installed by itself once it is a day old.
const SETTLE: u64 = 24 * 3600;
/// The notice that a release is out comes at most once a day.
const NOTICE_EVERY: u64 = 24 * 3600;
/// A failed install of one version is not tried again for a day.
const FAILED_RETRY_AFTER: u64 = 24 * 3600;
/// An install another binary recorded is forgotten after a week.
const ANNOUNCE_FOR: u64 = 7 * 24 * 3600;

/// The response header that names the oldest supported version.
pub const MINIMUM_HEADER: &str = "x-whk-cli-minimum";

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct State {
    /// `whk update --auto on|off`; unset is on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto: Option<bool>,
    /// The last check that reached GitHub (Unix seconds).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<u64>,
    /// The last time a command started a background check.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempted_at: Option<u64>,
    /// The latest release that check found, without its `v`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_published_at: Option<u64>,
    /// The oldest version the API last said it supports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimum: Option<String>,
    /// An install to announce on the next run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed: Option<Installed>,
    /// The last install that failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed: Option<Failed>,
    /// The last notice that a release is out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noticed_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Installed {
    pub from: String,
    pub to: String,
    pub at: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Failed {
    pub version: String,
    pub at: u64,
    pub error: String,
}

/// Why a newer release is not installed by itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Blocked {
    /// A development build has no version to compare.
    Dev,
    Ci,
    /// `whk update --auto off` or `WHK_NO_AUTO_UPDATE`.
    Off,
    /// A new major version waits for `whk update`.
    Major,
    /// A package manager owns the binary; carries its command.
    Managed(&'static str),
    /// The binary's directory cannot be written.
    ReadOnly,
}

impl Blocked {
    /// The command that updates whk by hand.
    pub fn command(&self) -> &'static str {
        match self {
            Blocked::Managed(command) => command,
            Blocked::ReadOnly if cfg!(windows) => "whk update (as administrator)",
            Blocked::ReadOnly => "sudo whk update",
            _ => "whk update",
        }
    }
}

/// What a command reads from its surroundings, apart from the state.
#[derive(Debug, Clone)]
pub struct Facts {
    pub now: u64,
    pub current: Option<Version>,
    pub ci: bool,
    pub check_off: bool,
    pub auto_off_env: bool,
}

impl Facts {
    pub fn read() -> Self {
        let flag = |name: &str| {
            std::env::var(name)
                .ok()
                .is_some_and(|v| !v.is_empty() && v != "0" && !v.eq_ignore_ascii_case("false"))
        };
        Facts {
            now: now(),
            current: current_version(),
            ci: flag("CI"),
            check_off: flag("WHK_NO_UPDATE_CHECK"),
            auto_off_env: flag("WHK_NO_AUTO_UPDATE"),
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// This build's version; None for a development build.
pub fn current_version() -> Option<Version> {
    let version = env!("WHK_VERSION");
    if version == "dev" {
        return None;
    }
    Version::parse(version.trim_start_matches('v')).ok()
}

fn parse(version: Option<&String>) -> Option<Version> {
    version.and_then(|v| Version::parse(v.trim_start_matches('v')).ok())
}

/// A time this far ahead of the clock is a clock that was wrong: it counts
/// as long ago, or a clock set back would hold checks and retries for years.
const FUTURE_SLACK: u64 = 3600;

fn older(when: Option<u64>, now: u64, by: u64) -> bool {
    when.is_none_or(|t| t > now + FUTURE_SLACK || now.saturating_sub(t) >= by)
}

/// A release whk may install without anyone asking: newer, the same major
/// version, and not a prerelease (the release workflow publishes any `v*`
/// tag, and semver ranks `1.22.0-rc.1` above `1.21.0`).
fn candidate(current: &Version, latest: &Version) -> bool {
    latest > current && latest.major == current.major && latest.pre.is_empty()
}

/// Whether `latest` may be installed without anyone asking, apart from the
/// install site (`site`, asked only when it matters: probing it touches the
/// disk).
pub fn blocked(
    state: &State,
    facts: &Facts,
    latest: &Version,
    site: impl FnOnce() -> Option<Blocked>,
) -> Option<Blocked> {
    let Some(current) = &facts.current else {
        return Some(Blocked::Dev);
    };
    if facts.ci {
        return Some(Blocked::Ci);
    }
    if facts.auto_off_env || state.auto == Some(false) {
        return Some(Blocked::Off);
    }
    if latest.major != current.major {
        return Some(Blocked::Major);
    }
    site()
}

/// Whether this binary's install site lets whk replace it.
pub fn site_blocked() -> Option<Blocked> {
    let exe = std::env::current_exe().ok()?;
    if let Some(manager) = update::package_manager(&exe) {
        return Some(Blocked::Managed(manager.command));
    }
    match update::check_install_writability() {
        Ok(_) => None,
        Err(_) => Some(Blocked::ReadOnly),
    }
}

/// True when the API's minimum is above this version.
pub fn below_minimum(state: &State, facts: &Facts) -> bool {
    match (&facts.current, parse(state.minimum.as_ref())) {
        (Some(current), Some(minimum)) => *current < minimum,
        _ => false,
    }
}

/// Whether a command should start a background check now. `site` is asked
/// only below the minimum, where a check that could install comes sooner.
pub fn should_start(state: &State, facts: &Facts, site: impl FnOnce() -> Option<Blocked>) -> bool {
    if facts.current.is_none() || facts.ci || facts.check_off {
        return false;
    }
    let Some(current) = &facts.current else {
        return false;
    };
    let installs = state.auto != Some(false) && !facts.auto_off_env;
    let latest = parse(state.latest.as_ref());
    // A check that could install sooner than tomorrow's: below the minimum
    // (unless the release already found is one whk would not install), or
    // a release found while it was too new, now settled. Neither where the
    // binary cannot be replaced, which `site` (asked last) says.
    let worth_installing =
        |latest: &Version| candidate(current, latest) && !recently_failed(state, facts.now, latest);
    let urgent = below_minimum(state, facts)
        && older(state.attempted_at, facts.now, URGENT_RETRY_AFTER)
        && latest
            .as_ref()
            .is_none_or(|l| l <= current || worth_installing(l));
    let settled = older(state.attempted_at, facts.now, RETRY_AFTER)
        && latest.as_ref().is_some_and(worth_installing)
        && state
            .latest_published_at
            .is_some_and(|at| facts.now.saturating_sub(at) >= SETTLE);
    if installs && (urgent || settled) && site().is_none() {
        return true;
    }
    older(state.attempted_at, facts.now, RETRY_AFTER)
        && older(state.checked_at, facts.now, CHECK_EVERY)
}

fn recently_failed(state: &State, now: u64, version: &Version) -> bool {
    state.failed.as_ref().is_some_and(|f| {
        parse(Some(&f.version)).as_ref() == Some(version)
            && !older(Some(f.at), now, FAILED_RETRY_AFTER)
    })
}

/// Whether the background run installs `latest` now.
pub fn should_install(
    state: &State,
    facts: &Facts,
    latest: &Version,
    published_at: Option<u64>,
) -> bool {
    let Some(current) = &facts.current else {
        return false;
    };
    if latest <= current || !latest.pre.is_empty() || recently_failed(state, facts.now, latest) {
        return false;
    }
    let settled = published_at.is_some_and(|at| facts.now.saturating_sub(at) >= SETTLE);
    settled || below_minimum(state, facts)
}

/// The lines a command prints before it runs, and what it changes in the
/// state. `terminal` is whether stderr is one.
pub fn notices(
    state: &mut State,
    facts: &Facts,
    terminal: bool,
    site: impl Fn() -> Option<Blocked>,
) -> Vec<String> {
    let mut lines = Vec::new();
    let Some(current) = facts.current.clone() else {
        return lines;
    };

    if let Some(installed) = state.installed.clone() {
        // Said once, at a terminal; a run without one (an agent's) leaves it
        // for the person, for a week.
        let to = parse(Some(&installed.to));
        if to.as_ref() == Some(&current) && terminal {
            lines.push(format!(
                "whk updated itself: {} → {}. What changed: https://webhooks.cc/changelog",
                installed.from, installed.to
            ));
            state.installed = None;
        } else if older(Some(installed.at), facts.now, ANNOUNCE_FOR) {
            state.installed = None;
        }
    }

    if below_minimum(state, facts) {
        let minimum = state.minimum.clone().unwrap_or_default();
        let target = parse(state.latest.as_ref())
            .filter(|l| *l > current && l.pre.is_empty())
            .unwrap_or_else(|| parse(state.minimum.as_ref()).unwrap_or(current.clone()));
        let failed = state
            .failed
            .as_ref()
            .filter(|f| {
                parse(Some(&f.version)).as_ref() == Some(&target)
                    && recently_failed(state, facts.now, &target)
            })
            .map(|f| f.error.clone());
        let how = match (blocked(state, facts, &target, &site), failed) {
            // A failed install is not tried again for a day: say why, and
            // what installs it now, rather than promise a background update.
            (None, Some(error)) => {
                format!("installing {target} failed ({error}); run `whk update`")
            }
            (None, None) if !facts.check_off => "updating in the background".to_string(),
            (None, None) => "run `whk update`".to_string(),
            (Some(b), _) => format!("run `{}`", b.command()),
        };
        lines.push(format!(
            "whk {current} is older than the oldest version webhooks.cc supports ({minimum}): {how}."
        ));
        return lines;
    }

    if !terminal || facts.check_off || !older(state.noticed_at, facts.now, NOTICE_EVERY) {
        return lines;
    }
    let Some(latest) = parse(state.latest.as_ref()).filter(|l| *l > current && l.pre.is_empty())
    else {
        return lines;
    };
    let failed = state
        .failed
        .as_ref()
        .filter(|f| parse(Some(&f.version)).as_ref() == Some(&latest))
        .map(|f| f.error.clone());
    let line = match (blocked(state, facts, &latest, &site), failed) {
        // It installs by itself once it has settled.
        (None, None) => return lines,
        (None, Some(error)) => format!(
            "whk {latest} is out (you have {current}), and installing it failed: {error}. Run `whk update`."
        ),
        (Some(Blocked::Ci | Blocked::Dev), _) => return lines,
        (Some(b), _) => format!(
            "whk {latest} is out (you have {current}). Update with `{}`.",
            b.command()
        ),
    };
    lines.push(line);
    state.noticed_at = Some(facts.now);
    lines
}

pub fn state_path() -> Option<PathBuf> {
    Some(crate::auth::config_dir().ok()?.join("update.json"))
}

pub fn load() -> State {
    state_path()
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// Written whole and renamed into place, so a reader never sees half.
pub fn save(state: &State) {
    let Some(path) = state_path() else { return };
    let Some(dir) = path.parent() else { return };
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let Ok(json) = serde_json::to_vec_pretty(state) else {
        return;
    };
    let tmp = dir.join(format!("update.json.{}.tmp", std::process::id()));
    if std::fs::write(&tmp, json).is_ok() && std::fs::rename(&tmp, &path).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// Changes the saved state under a fresh read, so a field another process
/// wrote meanwhile is kept.
pub fn update_state(change: impl FnOnce(&mut State)) -> State {
    let mut state = load();
    let before = state.clone();
    change(&mut state);
    if state != before {
        save(&state);
    }
    state
}

/// The minimum the API named during this run.
static SERVER_MINIMUM: Mutex<Option<String>> = Mutex::new(None);
/// Whether this run printed the minimum's warning already.
static WARNED: Mutex<bool> = Mutex::new(false);

/// Called with every API response's headers.
pub fn observe_headers(headers: &reqwest::header::HeaderMap) {
    let Some(value) = headers.get(MINIMUM_HEADER).and_then(|v| v.to_str().ok()) else {
        return;
    };
    let value = value.trim().trim_start_matches('v');
    if Version::parse(value).is_err() {
        return;
    }
    if let Ok(mut minimum) = SERVER_MINIMUM.lock() {
        *minimum = Some(value.to_string());
    }
}

fn print(lines: &[String]) {
    for line in lines {
        crate::errln!("{line}");
    }
}

/// Before a command: the announcements and notices, and a background check
/// when one is due.
pub fn before_command(json: bool) {
    let facts = Facts::read();
    if facts.current.is_none() {
        return;
    }
    remove_leftover_binary();
    let terminal = std::io::IsTerminal::is_terminal(&std::io::stderr());
    let mut lines = Vec::new();
    let state = update_state(|state| {
        lines = notices(state, &facts, terminal && !json, site_blocked);
    });
    if !json {
        if lines.iter().any(|l| l.contains("oldest version")) {
            mark_warned();
        }
        print(&lines);
    }
    start_if_due(&state, &facts);
}

/// After a command: a minimum the API named is saved, and acted on.
pub fn after_command(json: bool) {
    let Some(minimum) = SERVER_MINIMUM.lock().ok().and_then(|m| m.clone()) else {
        return;
    };
    let facts = Facts::read();
    if facts.current.is_none() {
        return;
    }
    let state = update_state(|state| state.minimum = Some(minimum.clone()));
    if !below_minimum(&state, &facts) {
        return;
    }
    if !json && !already_warned() {
        let mut copy = state.clone();
        print(&notices(&mut copy, &facts, false, site_blocked));
    }
    start_if_due(&state, &facts);
}

fn mark_warned() {
    if let Ok(mut warned) = WARNED.lock() {
        *warned = true;
    }
}

fn already_warned() -> bool {
    WARNED.lock().map(|w| *w).unwrap_or(true)
}

fn start_if_due(state: &State, facts: &Facts) {
    if !should_start(state, facts, site_blocked) {
        return;
    }
    update_state(|state| state.attempted_at = Some(facts.now));
    // Only once the attempt is saved: where the state cannot be written,
    // every command would otherwise start another check.
    if load().attempted_at != Some(facts.now) {
        return;
    }
    let _ = spawn_background();
}

/// Starts `whk update-background` on its own, detached from this terminal
/// and process group, so Ctrl-C here or this command ending never stops it.
fn spawn_background() -> std::io::Result<()> {
    use std::process::{Command, Stdio};
    let exe = std::env::current_exe()?;
    let mut command = Command::new(exe);
    command
        .arg("update-background")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // Not the caller's directory, which Windows would keep from being
        // deleted or renamed while the check runs.
        .current_dir(std::env::temp_dir());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
        stop_std_handles_being_inherited();
    }
    let mut child = command.spawn()?;
    // Reaped if this command outlives it (`whk listen`).
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// Windows hands a new process every inheritable handle of its parent, and
/// the pipes a caller reads whk's output from arrive inheritable. Left so,
/// the background check would hold them open and a caller waiting for the
/// end of whk's output (`subprocess.run(capture_output=True)`) would wait
/// for the check too. Later children are unaffected: Rust duplicates a
/// handle it passes on as inheritable for that child.
#[cfg(windows)]
fn stop_std_handles_being_inherited() {
    use windows_sys::Win32::Foundation::{
        HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, SetHandleInformation,
    };
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    for id in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        // SAFETY: GetStdHandle and SetHandleInformation take no pointers;
        // a null or invalid handle is skipped.
        unsafe {
            let handle = GetStdHandle(id);
            if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
}

/// Windows cannot delete a running binary, so the one an update moved aside
/// is removed by a later run.
fn remove_leftover_binary() {
    #[cfg(windows)]
    if let Ok(exe) = std::env::current_exe() {
        let old = exe.with_extension("old");
        if old.exists() {
            let _ = std::fs::remove_file(old);
        }
    }
}

/// One install at a time, background or `whk update`: an OS lock on
/// `update.lock`, which the system releases when its holder exits however it
/// ends, so it never goes stale. The file itself stays.
pub struct UpdateLock(#[allow(dead_code)] std::fs::File);

impl UpdateLock {
    /// `Ok(None)` while another whk holds it; an error when the config
    /// directory cannot hold the lock at all.
    pub fn try_take() -> std::io::Result<Option<UpdateLock>> {
        let dir = crate::auth::config_dir().map_err(std::io::Error::other)?;
        std::fs::create_dir_all(&dir)?;
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(dir.join("update.lock"))?;
        match file.try_lock() {
            Ok(()) => Ok(Some(UpdateLock(file))),
            Err(std::fs::TryLockError::WouldBlock) => Ok(None),
            Err(std::fs::TryLockError::Error(error)) => Err(error),
        }
    }
}

/// `whk update-background`: check, and install when whk may.
pub async fn run_background() {
    let facts = Facts::read();
    let Some(current) = facts.current.clone() else {
        return;
    };
    if facts.check_off || facts.ci {
        return;
    }
    let Ok(Some(_lock)) = UpdateLock::try_take() else {
        return;
    };

    let Ok(release) = update::latest(&current.to_string()).await else {
        return;
    };
    let Some(latest) = release.semver() else {
        return;
    };
    let state = update_state(|state| {
        state.checked_at = Some(facts.now);
        state.latest = Some(latest.to_string());
        state.latest_published_at = release.published_at;
    });
    if !should_install(&state, &facts, &latest, release.published_at)
        || blocked(&state, &facts, &latest, site_blocked).is_some()
    {
        return;
    }
    match update::apply(&release).await {
        Ok(()) => {
            update_state(|state| {
                state.installed = Some(Installed {
                    from: current.to_string(),
                    to: latest.to_string(),
                    at: now(),
                });
                state.failed = None;
            });
        }
        Err(error) => {
            let error = format!("{error:#}");
            update_state(|state| {
                state.failed = Some(Failed {
                    version: latest.to_string(),
                    at: now(),
                    error,
                });
            });
        }
    }
}

#[cfg(test)]
mod tests;
