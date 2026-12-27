//! Capture-path counts.
//!
//! Each call adds one to a counter named by a fixed label. Once a minute,
//! when anything was counted, `spawn_reporter` writes one `counts` log line
//! with the totals since the last one and resets them, so PostHog (and the
//! log file) can show how captures went without a line per request.
//!
//! Every label is a `&'static str` from a small fixed set, never a value read
//! from the database or the request, so the line stays short.

use std::collections::BTreeMap;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

static COUNTS: LazyLock<Counts> = LazyLock::new(Counts::default);

/// Counts since the last report, keyed by (group, label).
#[derive(Default)]
struct Counts(Mutex<BTreeMap<(&'static str, &'static str), u64>>);

impl Counts {
    fn add(&self, group: &'static str, label: &'static str) {
        let mut counts = self.0.lock().unwrap_or_else(|e| e.into_inner());
        *counts.entry((group, label)).or_insert(0) += 1;
    }

    /// The counts as `group.label=n` pairs, and resets them. Log lines the
    /// PostHog throttle held back are added as `log.held_back`. Empty
    /// when nothing happened.
    fn take_line(&self, held_back: u64) -> String {
        let counts = std::mem::take(&mut *self.0.lock().unwrap_or_else(|e| e.into_inner()));
        let mut parts: Vec<String> = counts
            .into_iter()
            .map(|((group, label), n)| format!("{group}.{label}={n}"))
            .collect();
        if held_back > 0 {
            parts.push(format!("log.held_back={held_back}"));
        }
        parts.join(" ")
    }
}

fn add(group: &'static str, label: &'static str) {
    COUNTS.add(group, label);
    #[cfg(test)]
    COUNTED_HERE.with(|counts| counts.add(group, label));
}

#[cfg(test)]
thread_local! {
    static COUNTED_HERE: Counts = Counts::default();
}

/// What this test has counted since it last asked: each runs on a thread of
/// its own, so the others' counts are not in it.
#[cfg(test)]
pub fn counted_here() -> String {
    COUNTED_HERE.with(|counts| counts.take_line(0))
}

/// Record what became of a capture: the status `capture_webhook()` returned
/// (ok, not_found, expired, disabled, quota_exceeded or unknown), or
/// network_blocked for one refused before it was called.
pub fn capture_result(status: &'static str) {
    add("capture", status);
}

/// Record a capture that did not complete. `kind` is `transient`, `permanent`,
/// `parse` or `unknown_status` when the database failed it. Before that a
/// sender may be asked to come again: `account_busy` without a capture slot,
/// and `no_room`, `no_turn` or `slow_body` (`handlers/bodies.rs`).
pub fn capture_failed(kind: &'static str) {
    add("capture_failed", kind);
}

/// Record a request row whose recorded answer had to be corrected after the
/// capture (`answer.corrected`), or whose correction failed (`answer.failed`);
/// or an answer sent without its delay (`answer.not_delayed`) or its body
/// (`answer.no_body`) because there was no room to hold it (`held_answers.rs`),
/// or without all of its headers because they were too many
/// (`answer.headers_cut`); or the plain 200 in place of what the endpoint's
/// rules say, because they were new to the receiver, or a live relay came first,
/// and no turn to read the body for them came in time, or because their
/// patterns were not searched for in time (`answer.rules_missed`); or what the
/// rules say with not all of their patterns tried, because there were more than
/// an endpoint may have or searching for them took too much
/// (`answer.patterns_cut`).
pub fn answer(outcome: &'static str) {
    add("answer", outcome);
}

/// Record one mail ingest outcome, such as `check_ok`, `check_unknown`,
/// `captured`, `duplicate`, `over_quota` or `transient`.
pub fn mail_ingest(outcome: &'static str) {
    add("mail", outcome);
}

/// Record one live relay outcome (`whk tunnel --live`): `answered`,
/// `offline`, `timeout`, `unreachable` or `busy` as the edge marked it, or
/// `receiver_busy`, `not_configured`, `edge_unreachable`, `edge_timeout`,
/// `edge_down_answered`, `refused`, `bad_path`, `head_too_large`, `too_large`,
/// `no_room`, `body_failed`, `record_failed`, `relay_task_failed`.
pub fn live(outcome: &'static str) {
    add("live", outcome);
}

/// Writes the counts line every `period` while anything was counted.
pub fn spawn_reporter(period: Duration) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(period);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        loop {
            interval.tick().await;
            let line = COUNTS.take_line(crate::posthog::take_held_back());
            if !line.is_empty() {
                tracing::info!(counts = %line, "counts");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_line_sums_by_label_and_resets() {
        let counts = Counts::default();
        counts.add("capture", "ok");
        counts.add("capture", "ok");
        counts.add("capture_failed", "transient");
        counts.add("mail", "captured");
        assert_eq!(
            counts.take_line(3),
            "capture.ok=2 capture_failed.transient=1 mail.captured=1 log.held_back=3"
        );
        assert_eq!(counts.take_line(0), "");
        assert_eq!(counts.take_line(2), "log.held_back=2");
    }
}
