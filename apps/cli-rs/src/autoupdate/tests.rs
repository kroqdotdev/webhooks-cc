use super::*;

const DAY: u64 = 24 * 3600;
const NOW: u64 = 1_800_000_000;

fn facts(current: &str) -> Facts {
    Facts {
        now: NOW,
        current: Version::parse(current).ok(),
        ci: false,
        check_off: false,
        auto_off_env: false,
    }
}

fn v(s: &str) -> Version {
    Version::parse(s).unwrap()
}

fn writable() -> Option<Blocked> {
    None
}

#[test]
fn a_first_run_checks() {
    assert!(should_start(&State::default(), &facts("1.20.4"), writable));
}

#[test]
fn a_check_is_good_for_a_day() {
    let state = State {
        checked_at: Some(NOW - DAY + 60),
        attempted_at: Some(NOW - DAY + 60),
        ..State::default()
    };
    assert!(!should_start(&state, &facts("1.20.4"), writable));
    let state = State {
        checked_at: Some(NOW - DAY),
        attempted_at: Some(NOW - DAY),
        ..State::default()
    };
    assert!(should_start(&state, &facts("1.20.4"), writable));
}

#[test]
fn an_unfinished_check_waits_an_hour() {
    let state = State {
        attempted_at: Some(NOW - 600),
        ..State::default()
    };
    assert!(!should_start(&state, &facts("1.20.4"), writable));
}

#[test]
fn dev_builds_ci_and_the_opt_out_never_check() {
    assert!(!should_start(
        &State::default(),
        &facts("not a version"),
        writable
    ));
    let mut f = facts("1.20.4");
    f.ci = true;
    assert!(!should_start(&State::default(), &f, writable));
    let mut f = facts("1.20.4");
    f.check_off = true;
    assert!(!should_start(&State::default(), &f, writable));
}

#[test]
fn a_settled_release_found_earlier_is_installed_without_waiting_for_the_next_check() {
    let state = State {
        checked_at: Some(NOW - 3 * 3600),
        attempted_at: Some(NOW - 3 * 3600),
        latest: Some("1.21.0".into()),
        latest_published_at: Some(NOW - DAY - 60),
        ..State::default()
    };
    assert!(should_start(&state, &facts("1.20.4"), writable));
    // Not a new major, and not after it failed today.
    let major = State {
        latest: Some("2.0.0".into()),
        ..state.clone()
    };
    assert!(!should_start(&major, &facts("1.20.4"), writable));
    let failed = State {
        failed: Some(Failed {
            version: "1.21.0".into(),
            at: NOW - 3600,
            error: "boom".into(),
        }),
        ..state
    };
    assert!(!should_start(&failed, &facts("1.20.4"), writable));
}

#[test]
fn below_the_minimum_a_check_comes_within_minutes() {
    let state = State {
        checked_at: Some(NOW - 600),
        attempted_at: Some(NOW - 11 * 60),
        minimum: Some("1.21.0".into()),
        ..State::default()
    };
    assert!(should_start(&state, &facts("1.20.4"), writable));
    // Not when the binary cannot be replaced anyway.
    assert!(!should_start(&state, &facts("1.20.4"), || Some(
        Blocked::ReadOnly
    )));
    // Nor at or above it.
    assert!(!should_start(&state, &facts("1.21.0"), writable));
}

#[test]
fn a_release_is_installed_once_it_has_settled() {
    let state = State::default();
    let f = facts("1.20.4");
    assert!(!should_install(&state, &f, &v("1.21.0"), Some(NOW - 3600)));
    assert!(should_install(&state, &f, &v("1.21.0"), Some(NOW - DAY)));
    assert!(!should_install(&state, &f, &v("1.21.0"), None));
    assert!(!should_install(&state, &f, &v("1.20.4"), Some(NOW - DAY)));
    assert!(!should_install(&state, &f, &v("1.20.3"), Some(NOW - DAY)));
}

#[test]
fn below_the_minimum_a_new_release_is_installed_at_once() {
    let state = State {
        minimum: Some("1.21.0".into()),
        ..State::default()
    };
    assert!(should_install(
        &state,
        &facts("1.20.4"),
        &v("1.21.1"),
        Some(NOW - 60)
    ));
}

#[test]
fn what_blocks_an_install() {
    let state = State::default();
    let f = facts("1.20.4");
    assert_eq!(blocked(&state, &f, &v("1.21.0"), writable), None);
    assert_eq!(
        blocked(&state, &f, &v("2.0.0"), writable),
        Some(Blocked::Major)
    );
    assert_eq!(
        blocked(&state, &f, &v("1.21.0"), || Some(Blocked::Managed(
            "brew upgrade whk"
        ))),
        Some(Blocked::Managed("brew upgrade whk"))
    );
    let off = State {
        auto: Some(false),
        ..State::default()
    };
    assert_eq!(
        blocked(&off, &f, &v("1.21.0"), writable),
        Some(Blocked::Off)
    );
    let mut env_off = facts("1.20.4");
    env_off.auto_off_env = true;
    assert_eq!(
        blocked(&state, &env_off, &v("1.21.0"), writable),
        Some(Blocked::Off)
    );
    let mut ci = facts("1.20.4");
    ci.ci = true;
    assert_eq!(
        blocked(&state, &ci, &v("1.21.0"), writable),
        Some(Blocked::Ci)
    );
}

#[test]
fn an_install_is_announced_once_at_a_terminal() {
    let mut state = State {
        installed: Some(Installed {
            from: "1.20.4".into(),
            to: "1.21.0".into(),
            at: NOW - 60,
        }),
        ..State::default()
    };
    // Not to an agent: it waits for the person.
    assert!(notices(&mut state, &facts("1.21.0"), false, writable).is_empty());
    assert!(state.installed.is_some());
    let lines = notices(&mut state, &facts("1.21.0"), true, writable);
    assert_eq!(lines.len(), 1);
    assert!(lines[0].contains("1.20.4 → 1.21.0"), "{lines:?}");
    assert!(state.installed.is_none());
}

#[test]
fn an_install_another_binary_made_is_forgotten_after_a_week() {
    let mut state = State {
        installed: Some(Installed {
            from: "1.20.4".into(),
            to: "1.21.0".into(),
            at: NOW - 8 * DAY,
        }),
        ..State::default()
    };
    assert!(notices(&mut state, &facts("1.20.4"), true, writable).is_empty());
    assert!(state.installed.is_none());
}

#[test]
fn a_release_that_installs_itself_gets_no_notice() {
    let mut state = State {
        latest: Some("1.21.0".into()),
        latest_published_at: Some(NOW - 3600),
        ..State::default()
    };
    assert!(notices(&mut state, &facts("1.20.4"), true, writable).is_empty());
}

#[test]
fn a_release_whk_cannot_install_gets_a_daily_notice_with_the_command() {
    let mut state = State {
        latest: Some("1.21.0".into()),
        ..State::default()
    };
    let brew = || Some(Blocked::Managed("brew upgrade whk"));
    let lines = notices(&mut state, &facts("1.20.4"), true, brew);
    assert_eq!(lines.len(), 1);
    assert!(lines[0].contains("`brew upgrade whk`"), "{lines:?}");
    assert_eq!(state.noticed_at, Some(NOW));
    // Once a day.
    assert!(notices(&mut state, &facts("1.20.4"), true, brew).is_empty());
    // Never without a terminal.
    let mut fresh = State {
        latest: Some("1.21.0".into()),
        ..State::default()
    };
    assert!(notices(&mut fresh, &facts("1.20.4"), false, brew).is_empty());
    // A new major names `whk update`.
    let mut major = State {
        latest: Some("2.0.0".into()),
        ..State::default()
    };
    let lines = notices(&mut major, &facts("1.20.4"), true, writable);
    assert!(lines[0].contains("`whk update`"), "{lines:?}");
}

#[test]
fn a_failed_install_is_reported() {
    let mut state = State {
        latest: Some("1.21.0".into()),
        failed: Some(Failed {
            version: "1.21.0".into(),
            at: NOW - 60,
            error: "checksum mismatch".into(),
        }),
        ..State::default()
    };
    let lines = notices(&mut state, &facts("1.20.4"), true, writable);
    assert!(lines[0].contains("checksum mismatch"), "{lines:?}");
}

#[test]
fn below_the_minimum_every_command_warns_even_without_a_terminal() {
    let mut state = State {
        minimum: Some("1.21.0".into()),
        noticed_at: Some(NOW),
        ..State::default()
    };
    let lines = notices(&mut state, &facts("1.20.4"), false, writable);
    assert_eq!(lines.len(), 1);
    assert!(lines[0].contains("updating in the background"), "{lines:?}");
    let lines = notices(&mut state, &facts("1.20.4"), false, || {
        Some(Blocked::ReadOnly)
    });
    assert!(lines[0].contains("`sudo whk update`"), "{lines:?}");
    assert!(notices(&mut state, &facts("1.21.0"), false, writable).is_empty());
}

#[test]
fn the_state_file_ignores_fields_it_does_not_know() {
    let state: State =
        serde_json::from_str(r#"{"auto":false,"latest":"1.21.0","future":1}"#).unwrap();
    assert_eq!(state.auto, Some(false));
    assert_eq!(state.latest.as_deref(), Some("1.21.0"));
}

#[test]
fn a_prerelease_is_never_installed_or_announced() {
    let f = facts("1.21.0");
    assert!(!should_install(
        &State::default(),
        &f,
        &v("1.22.0-rc.1"),
        Some(NOW - 2 * DAY)
    ));
    let mut state = State {
        latest: Some("1.22.0-rc.1".into()),
        latest_published_at: Some(NOW - 2 * DAY),
        checked_at: Some(NOW - 3600),
        attempted_at: Some(NOW - 3600),
        ..State::default()
    };
    assert!(!should_start(&state, &f, writable));
    assert!(notices(&mut state, &f, true, || Some(Blocked::ReadOnly)).is_empty());
}

#[test]
fn a_clock_that_was_ahead_does_not_hold_checks_or_retries() {
    let state = State {
        checked_at: Some(NOW + 400 * DAY),
        attempted_at: Some(NOW + 400 * DAY),
        ..State::default()
    };
    assert!(should_start(&state, &facts("1.20.4"), writable));
    let state = State {
        failed: Some(Failed {
            version: "1.21.0".into(),
            at: NOW + 400 * DAY,
            error: "boom".into(),
        }),
        ..State::default()
    };
    assert!(should_install(
        &state,
        &facts("1.20.4"),
        &v("1.21.0"),
        Some(NOW - DAY)
    ));
}

#[test]
fn a_binary_whk_cannot_replace_is_checked_once_a_day_not_every_hour() {
    let state = State {
        checked_at: Some(NOW - 3 * 3600),
        attempted_at: Some(NOW - 3 * 3600),
        latest: Some("1.21.0".into()),
        latest_published_at: Some(NOW - 2 * DAY),
        ..State::default()
    };
    assert!(should_start(&state, &facts("1.20.4"), writable));
    assert!(!should_start(&state, &facts("1.20.4"), || Some(
        Blocked::Managed("brew upgrade whk")
    )));
}

#[test]
fn below_the_minimum_a_release_whk_would_not_install_is_not_checked_every_few_minutes() {
    let base = State {
        checked_at: Some(NOW - 3600),
        attempted_at: Some(NOW - 11 * 60),
        minimum: Some("1.21.0".into()),
        ..State::default()
    };
    // A new major: only the daily check.
    let major = State {
        latest: Some("2.0.0".into()),
        ..base.clone()
    };
    assert!(!should_start(&major, &facts("1.20.4"), writable));
    // One that failed today.
    let failed = State {
        latest: Some("1.21.0".into()),
        failed: Some(Failed {
            version: "1.21.0".into(),
            at: NOW - 600,
            error: "boom".into(),
        }),
        ..base.clone()
    };
    assert!(!should_start(&failed, &facts("1.20.4"), writable));
    // Nothing newer found yet: keep looking for the fixed release.
    let none_newer = State {
        latest: Some("1.20.4".into()),
        ..base
    };
    assert!(should_start(&none_newer, &facts("1.20.4"), writable));
}

#[test]
fn the_read_only_hint_names_the_platform_command() {
    let command = Blocked::ReadOnly.command();
    if cfg!(windows) {
        assert!(command.contains("administrator"));
    } else {
        assert_eq!(command, "sudo whk update");
    }
}

#[test]
fn below_the_minimum_a_failed_install_says_why_instead_of_promising_one() {
    let mut state = State {
        minimum: Some("1.21.0".into()),
        latest: Some("1.21.0".into()),
        failed: Some(Failed {
            version: "1.21.0".into(),
            at: NOW - 600,
            error: "not signed".into(),
        }),
        ..State::default()
    };
    let lines = notices(&mut state, &facts("1.20.4"), false, writable);
    assert!(
        lines[0].contains("installing 1.21.0 failed (not signed)"),
        "{lines:?}"
    );
    assert!(lines[0].contains("`whk update`"), "{lines:?}");
    assert!(!lines[0].contains("in the background"), "{lines:?}");
}
