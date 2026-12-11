use anyhow::Result;

use crate::api::update;
use crate::autoupdate;
use crate::cli::Toggle;
use crate::cli::output::{bold, dim, green};

/// `whk update --auto on|off`: whether whk installs updates by itself.
pub fn set_auto(toggle: Toggle, json: bool) -> Result<()> {
    let on = toggle == Toggle::On;
    autoupdate::update_state(|state| state.auto = if on { None } else { Some(false) });
    let env_off = autoupdate::Facts::read().auto_off_env;
    if json {
        crate::outln!("{}", serde_json::json!({ "auto": on, "env_off": env_off }));
    } else if on {
        crate::outln!(
            "  {} Automatic updates are on: whk installs a new release of the same major version a day after it is out.",
            green("✓")
        );
        if env_off {
            crate::outln!(
                "  {} WHK_NO_AUTO_UPDATE is set, which still turns them off.",
                dim("●")
            );
        }
    } else {
        crate::outln!(
            "  {} Automatic updates are off. whk still says when a release is out; `whk update` installs it.",
            green("✓")
        );
    }
    Ok(())
}

pub async fn run(json: bool) -> Result<()> {
    let version = env!("WHK_VERSION");
    if version == "dev" {
        if json {
            crate::outln!("{}", serde_json::json!({ "error": "dev_build" }));
        } else {
            crate::outln!("  {} Cannot update a dev build.", dim("●"));
        }
        return Ok(());
    }

    if !json {
        crate::outln!("  Checking for updates...");
    }

    let found = update::check(version).await?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let Some(release) = found else {
        autoupdate::update_state(|state| {
            state.checked_at = Some(now);
            state.latest = Some(version.trim_start_matches('v').to_string());
        });
        if json {
            crate::outln!(
                "{}",
                serde_json::json!({ "current": version, "latest": version, "update_available": false, "updated": false })
            );
        } else {
            crate::outln!("  {} Already on latest version (v{version})", green("✓"));
        }
        return Ok(());
    };
    let latest = release.version.trim_start_matches('v').to_string();
    autoupdate::update_state(|state| {
        state.checked_at = Some(now);
        state.latest = Some(latest.clone());
        state.latest_published_at = release.published_at;
    });

    // A Homebrew install is Homebrew's to update.
    let manager = std::env::current_exe()
        .ok()
        .and_then(|exe| update::package_manager(&exe));
    if let Some(manager) = manager {
        if json {
            crate::outln!(
                "{}",
                serde_json::json!({
                    "current": version,
                    "latest": latest,
                    "update_available": true,
                    "updated": false,
                    "installed_by": manager.name,
                    "command": manager.command,
                })
            );
        } else {
            crate::outln!(
                "  Update available: {} → {}",
                dim(&format!("v{version}")),
                bold(&release.version)
            );
            crate::outln!(
                "  whk was installed with Homebrew, so update it with: {}",
                bold(manager.command)
            );
        }
        return Ok(());
    }

    if !json {
        crate::outln!(
            "  Update available: {} → {}",
            dim(&format!("v{version}")),
            bold(&release.version)
        );
        crate::outln!("  Downloading, checking the signature and installing...");
    }

    // Never beside a background install of the same binary. A config
    // directory that cannot hold the lock does not stop an update by hand.
    let _lock = match autoupdate::UpdateLock::try_take() {
        Ok(None) => anyhow::bail!(
            "whk is already installing an update in the background; try again in a minute"
        ),
        Ok(Some(lock)) => Some(lock),
        Err(_) => None,
    };
    update::apply(&release).await?;
    // Said here, so the next run does not announce it again.
    autoupdate::update_state(|state| {
        state.installed = None;
        state.failed = None;
    });

    if json {
        crate::outln!(
            "{}",
            serde_json::json!({
                "current": version,
                "latest": latest,
                "update_available": true,
                "updated": true,
            })
        );
    } else {
        crate::outln!("  {} Updated to {}", green("✓"), bold(&release.version));
        crate::outln!("  Restart whk to use the new version.");
    }

    Ok(())
}
