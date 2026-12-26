//! CLI smoke tests — run the binary and verify output/exit codes.
//!
//! Run with: cargo test --test smoke
//!
//! The tests that talk to a server (list, usage, the full lifecycle) run
//! only with WHK_API_URL naming one, e.g. http://localhost:3000: without it
//! the CLI would use https://webhooks.cc and the login saved on this machine,
//! and create endpoints in a real account.

use std::process::Command;

fn whk() -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_whk"));
    cmd.env("NO_COLOR", "1");
    // Never act through an agent connection saved on this machine.
    cmd.env(
        "WHK_AGENT_FILE",
        std::env::temp_dir().join(format!("whk-smoke-agent-{}.json", std::process::id())),
    );
    cmd
}

/// The exit status of a command that needs a login and has none.
const NOT_LOGGED_IN: i32 = 3;

/// Whether a server to test against is named (see the module comment).
fn server_named() -> bool {
    std::env::var("WHK_API_URL").is_ok_and(|url| !url.is_empty())
}

// ─── Help & Version ─────────────────────────────────────────────────────

#[test]
fn test_version() {
    let output = whk().arg("--version").output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("whk"));
}

#[test]
fn test_nogui_shows_help() {
    let output = whk().arg("--nogui").output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("Usage:"));
}

// ─── Subcommand Help ────────────────────────────────────────────────────

#[test]
fn test_sandbox_help() {
    let output = whk().args(["sandbox", "--help"]).output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    for command in [
        "create", "list", "get", "delete", "requests", "request", "wait", "status", "connect",
        "forget",
    ] {
        assert!(stdout.contains(command), "missing {command}");
    }
    assert!(stdout.contains("WHK_AGENT_FILE"));

    // forget needs to be told what to remove.
    let output = whk().args(["sandbox", "forget"]).output().unwrap();
    assert!(!output.status.success());
}

#[test]
fn test_completions_bash() {
    let output = whk().args(["completions", "bash"]).output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("whk"));
}

// ─── Auth Status ────────────────────────────────────────────────────────

#[test]
fn test_auth_status_json() {
    let output = whk().args(["auth", "status", "--json"]).output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: serde_json::Value = serde_json::from_str(&stdout).unwrap();
    assert!(parsed.get("logged_in").is_some());
}

// ─── Endpoint Commands (requires auth) ──────────────────────────────────

#[test]
fn test_usage_json() {
    if !server_named() {
        return;
    }
    let output = whk().args(["usage", "--json"]).output().unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    if output.status.code() == Some(NOT_LOGGED_IN) {
        return;
    }
    assert!(output.status.success(), "usage failed");
    let parsed: serde_json::Value = serde_json::from_str(&stdout).unwrap();
    assert!(parsed.get("plan").is_some());
}

// ─── Full Lifecycle (create → send → list → delete) ────────────────────

#[test]
fn test_full_lifecycle() {
    if !server_named() {
        return;
    }
    // Use a unique slug to prevent test pollution
    let slug_name = format!(
        "smoke-test-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis()
    );

    // Create
    let output = whk()
        .args(["create", &slug_name, "--json", "-e"])
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    if output.status.code() == Some(NOT_LOGGED_IN) {
        eprintln!("SKIP: not logged in");
        return;
    }
    assert!(output.status.success(), "create failed");
    let ep: serde_json::Value = serde_json::from_str(&stdout).unwrap();
    let slug = ep["slug"].as_str().unwrap();

    // Send webhook
    let output = whk()
        .args([
            "send",
            slug,
            "--method",
            "POST",
            "-d",
            "{\"smoke\":true}",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(output.status.success(), "send failed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let send: serde_json::Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(send["status"], 200);

    // Poll for capture instead of sleeping
    let mut reqs_value: serde_json::Value = serde_json::Value::Null;
    for _ in 0..10 {
        std::thread::sleep(std::time::Duration::from_millis(500));
        let output = whk()
            .args(["requests", "list", slug, "--json", "--limit", "5"])
            .output()
            .unwrap();
        assert!(output.status.success(), "requests list failed");
        let stdout = String::from_utf8_lossy(&output.stdout);
        reqs_value = serde_json::from_str(&stdout).unwrap();
        if let Some(arr) = reqs_value["requests"].as_array()
            && !arr.is_empty()
        {
            break;
        }
    }
    let requests = reqs_value["requests"].as_array().unwrap();
    assert!(!requests.is_empty(), "should have captured requests");

    // Get single request
    let req_id = requests[0]["id"].as_str().unwrap();
    let output = whk()
        .args(["requests", "get", req_id, "--json"])
        .output()
        .unwrap();
    assert!(output.status.success(), "requests get failed");

    // Get endpoint detail
    let output = whk().args(["get", slug, "--json"]).output().unwrap();
    assert!(output.status.success(), "get endpoint failed");

    // Export as curl
    let output = whk()
        .args([
            "requests", "export", slug, "--format", "curl", "--limit", "1",
        ])
        .output()
        .unwrap();
    assert!(output.status.success(), "export failed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("curl"),
        "export should contain curl command"
    );

    // Delete
    let output = whk()
        .args(["delete", slug, "-f", "--json"])
        .output()
        .unwrap();
    assert!(output.status.success(), "delete failed");
}

// ─── Update (dev build) ────────────────────────────────────────────────

#[test]
fn test_update_dev_build() {
    let output = whk().args(["update", "--json"]).output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: serde_json::Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(parsed["error"], "dev_build");
}
