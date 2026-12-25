//! Errors and log lines to PostHog: this service's name, environment and
//! release for the client in `posthog.rs`, which holds the rest.

use std::time::Duration;

/// The name releases and server-side settings use for this program.
const SERVICE: &str = "webhooks-mx";

/// Starts the client before anything else runs, so the runtime's threads and
/// the panic hook see it. Without `POSTHOG_KEY` nothing is sent. Keep the
/// guard for the life of the process: dropping it sends what is queued (2
/// seconds at most).
pub fn init() -> crate::posthog::Guard {
    crate::posthog::init(SERVICE, environment(), release())
}

/// `POSTHOG_ENVIRONMENT`, else production for release builds.
fn environment() -> String {
    std::env::var("POSTHOG_ENVIRONMENT")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| {
            if cfg!(debug_assertions) {
                "development".into()
            } else {
                "production".into()
            }
        })
}

/// `webhooks-mx@<commit>` from the image's `GIT_SHA`.
fn release() -> Option<String> {
    release_from(std::env::var("GIT_SHA").ok().as_deref())
}

fn release_from(sha: Option<&str>) -> Option<String> {
    let sha = sha?.trim();
    if sha.is_empty() {
        return None;
    }
    Some(format!("{SERVICE}@{}", &sha[..sha.len().min(12)]))
}

/// Says once a minute how many log lines the throttle kept back, when it kept
/// any.
pub fn spawn_held_back_reporter() {
    tokio::spawn(async {
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        loop {
            interval.tick().await;
            let held_back = crate::posthog::take_held_back();
            if held_back > 0 {
                tracing::info!(held_back, "log lines not sent");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_release_names_the_commit() {
        assert_eq!(
            release_from(Some("0123456789abcdef0123")).as_deref(),
            Some("webhooks-mx@0123456789ab")
        );
        assert_eq!(
            release_from(Some("abc")).as_deref(),
            Some("webhooks-mx@abc")
        );
        assert_eq!(release_from(Some(" ")), None);
        assert_eq!(release_from(None), None);
    }
}
