//! Errors and log lines to PostHog: this service's name, environment and
//! release for the client in `posthog.rs`, which holds the rest.

/// The name releases and server-side settings use for this program.
const SERVICE: &str = "webhooks-receiver";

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

/// `webhooks-receiver@<commit>` from the image's `GIT_SHA`.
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

#[cfg(test)]
mod tests {
    use super::*;

    /// posthog.rs is copied, not shared: each Docker build sees its own crate only.
    #[test]
    fn the_three_services_have_the_same_posthog_module() {
        for service in ["mx-rs", "edge-rs"] {
            let path = format!("{}/../{service}/src/posthog.rs", env!("CARGO_MANIFEST_DIR"));
            let copy = std::fs::read_to_string(&path).expect(&path);
            assert!(
                copy == include_str!("posthog.rs"),
                "{path} differs from receiver-rs's posthog.rs; copy the change to all three"
            );
        }
    }

    #[test]
    fn the_release_names_the_commit() {
        assert_eq!(
            release_from(Some("0123456789abcdef0123")).as_deref(),
            Some("webhooks-receiver@0123456789ab")
        );
        assert_eq!(
            release_from(Some("abc")).as_deref(),
            Some("webhooks-receiver@abc")
        );
        assert_eq!(release_from(Some(" ")), None);
        assert_eq!(release_from(None), None);
    }
}
