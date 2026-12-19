//! Tells a passing failure from one that keeps happening.
//!
//! A service we call (object storage, the database) fails now and then for a
//! moment, and whatever failed is tried again: the sender retries a message
//! we answered "try later". One such failure needs nobody, so it is a warning;
//! an error goes to StatOSS only once failures keep coming. That is a streak
//! of `MIN_FAILURES` or more with no success between them, each within
//! `MAX_GAP` of the one before and the streak at least `MIN_SPAN` long. A
//! success ends the streak, and so does a quiet `MAX_GAP`. Failures in
//! `SPREAD_MINUTES` separate minutes within `SPREAD_WINDOW` are an error too,
//! whatever succeeded between them: storage refusing a share of uploads for
//! hours. The web app's pollers follow the same rule
//! (`apps/web/lib/failure-streak.ts`).

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MIN_FAILURES: u32 = 3;
const MIN_SPAN: Duration = Duration::from_secs(60);
const MAX_GAP: Duration = Duration::from_secs(15 * 60);
const SPREAD_MINUTES: usize = 5;
const SPREAD_WINDOW: Duration = Duration::from_secs(15 * 60);
const MINUTE: Duration = Duration::from_secs(60);

struct Streak {
    first: Instant,
    last: Instant,
    failures: u32,
}

#[derive(Default)]
struct State {
    streak: Option<Streak>,
    /// When each recent minute with a failure began (a minute starts at a
    /// failure a minute or more after the last one began), kept through
    /// successes.
    minutes: VecDeque<Instant>,
}

#[derive(Default)]
pub struct FailureStreak {
    state: Mutex<State>,
}

impl FailureStreak {
    pub const fn new() -> Self {
        Self {
            state: Mutex::new(State {
                streak: None,
                minutes: VecDeque::new(),
            }),
        }
    }

    /// Counts a failure at `now` and answers whether failures keep coming
    /// (report an error) rather than this being a passing one (a warning).
    pub fn failed(&self, now: Instant) -> bool {
        // A poisoned lock only means another thread panicked mid-update; the
        // state is still usable, and logging must never take a request down.
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let state = &mut *state;
        if state
            .minutes
            .back()
            .is_none_or(|&began| now.saturating_duration_since(began) >= MINUTE)
        {
            state.minutes.push_back(now);
        }
        while state
            .minutes
            .front()
            .is_some_and(|&began| now.saturating_duration_since(began) >= SPREAD_WINDOW)
        {
            state.minutes.pop_front();
        }
        let streak = match &mut state.streak {
            Some(streak) if now.saturating_duration_since(streak.last) <= MAX_GAP => {
                streak.last = now;
                streak.failures += 1;
                &*streak
            }
            slot => &*slot.insert(Streak {
                first: now,
                last: now,
                failures: 1,
            }),
        };
        (streak.failures >= MIN_FAILURES && now.saturating_duration_since(streak.first) >= MIN_SPAN)
            || state.minutes.len() >= SPREAD_MINUTES
    }

    /// Ends the streak: the service answered again.
    pub fn succeeded(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.streak = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secs(n: u64) -> Duration {
        Duration::from_secs(n)
    }

    #[test]
    fn a_lone_failure_is_passing() {
        let streak = FailureStreak::new();
        assert!(!streak.failed(Instant::now()));
    }

    #[test]
    fn failures_that_keep_coming_for_a_minute_are_reported() {
        let streak = FailureStreak::new();
        let start = Instant::now();
        assert!(!streak.failed(start));
        assert!(!streak.failed(start + secs(30)));
        assert!(streak.failed(start + secs(60)));
        assert!(streak.failed(start + secs(90)));
    }

    #[test]
    fn many_failures_within_a_minute_are_still_passing() {
        // A blip of a few seconds fails every try of a busy poller.
        let streak = FailureStreak::new();
        let start = Instant::now();
        for i in 0..20 {
            assert!(!streak.failed(start + Duration::from_millis(i * 500)));
        }
        assert!(streak.failed(start + secs(60)));
    }

    #[test]
    fn two_failures_are_passing_however_far_apart() {
        let streak = FailureStreak::new();
        let start = Instant::now();
        assert!(!streak.failed(start));
        assert!(!streak.failed(start + secs(10 * 60)));
    }

    #[test]
    fn a_success_ends_the_streak() {
        let streak = FailureStreak::new();
        let start = Instant::now();
        assert!(!streak.failed(start));
        assert!(!streak.failed(start + secs(300)));
        streak.succeeded();
        assert!(!streak.failed(start + secs(600)));
        assert!(!streak.failed(start + secs(900)));
        assert!(streak.failed(start + secs(1200)));
    }

    #[test]
    fn a_long_quiet_spell_ends_the_streak() {
        let streak = FailureStreak::new();
        let start = Instant::now();
        assert!(!streak.failed(start));
        assert!(!streak.failed(start + secs(300)));
        assert!(!streak.failed(start + secs(300) + MAX_GAP + secs(1)));
    }

    #[test]
    fn failures_in_five_separate_minutes_are_reported_whatever_succeeded_between() {
        let streak = FailureStreak::new();
        let start = Instant::now();
        for i in 0..4 {
            assert!(!streak.failed(start + secs(i * 120)));
            streak.succeeded();
        }
        assert!(streak.failed(start + secs(480)));
    }

    #[test]
    fn minutes_older_than_the_window_are_forgotten() {
        let streak = FailureStreak::new();
        let start = Instant::now();
        for i in 0..4 {
            streak.failed(start + secs(i * 240));
            streak.succeeded();
        }
        assert!(!streak.failed(start + secs(16 * 60 + 1)));
    }

    #[test]
    fn failures_up_to_the_gap_apart_keep_the_streak() {
        let streak = FailureStreak::new();
        let start = Instant::now();
        assert!(!streak.failed(start));
        assert!(!streak.failed(start + MAX_GAP));
        assert!(streak.failed(start + MAX_GAP * 2));
    }
}
