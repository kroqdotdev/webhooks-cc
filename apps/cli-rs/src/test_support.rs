//! Helpers shared by unit tests across modules.

#[cfg(unix)]
use std::sync::{Mutex, MutexGuard};

use crate::api::ApiClient;
use crate::cli::ApprovalArgs;

/// Serves `app` on a free local port and returns its base URL.
pub(crate) async fn serve(app: axum::Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    base
}

/// A client with an API key, for the server at `base`.
pub(crate) fn client(base: &str) -> ApiClient {
    ApiClient::with_credentials(Some(base), Some(base), Some("whcc_test".into()), None).unwrap()
}

/// An approval followed to its end, without a browser.
pub(crate) fn approval_args() -> ApprovalArgs {
    ApprovalArgs {
        remote: true,
        no_browser: true,
        no_wait: false,
        timeout: "1m".into(),
    }
}

/// Held by every test that changes how this process handles SIGINT or sends
/// SIGINT to it. The disposition is one per process and tests run on
/// parallel threads, so a test that puts the default action back while
/// another test's SIGINT is still on its way would end the whole test
/// binary.
// Only Unix tests send or handle SIGINT today.
#[cfg(unix)]
static SIGNAL_TEST_LOCK: Mutex<()> = Mutex::new(());

/// Takes [`SIGNAL_TEST_LOCK`], also after a test that held it panicked.
#[cfg(unix)]
pub(crate) fn signal_test_lock() -> MutexGuard<'static, ()> {
    SIGNAL_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}
