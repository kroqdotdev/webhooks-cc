//! What stands between a visitor and a preview (a tunnel to someone's
//! computer): the request limits, the notice, a password, and whether the
//! pages were flagged as phishing already.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Instant;

use tokio_util::sync::CancellationToken;

use crate::limits::{SHARE_STREAMS, ShareLimits, Streams};
use crate::pace::Paces;
use crate::registry::Account;
use crate::turns::SHARE_WAITING;

pub struct Door {
    /// The share's id.
    pub id: String,
    pub user_id: String,
    pub name: String,
    /// Whether visitors see the notice first (Free, and new paid accounts).
    pub notice: bool,
    /// The version of the password visitors need, if any (gate.rs); the
    /// web app may change it while the door is open.
    gate: RwLock<Option<String>>,
    pub limits: ShareLimits,
    /// The account's streams, shared by all its shares.
    pub streams: Arc<Streams>,
    /// This share's own, so one share cannot take all the account's
    /// (limits.rs, SHARE_STREAMS).
    pub share_streams: Streams,
    /// Requests waiting for their turn (turns.rs): this share's, and the
    /// account's.
    pub share_waiting: Streams,
    pub waiting: Arc<Streams>,
    /// Set once the share ended: whoever waits stops waiting.
    pub ended: CancellationToken,
    /// The account's live requests in flight, a pool apart from its
    /// visitors' (relay.rs, LIVE_STREAMS).
    pub live_streams: Arc<Streams>,
    /// How fast it may send visitors: its own bucket and its account's
    /// (pace.rs).
    pub paces: Paces,
    /// Whether its pages were flagged as phishing already (inject.rs).
    flagged: AtomicBool,
    /// The CLI's run, the same across its reconnects (`x-whk-instance`).
    run: String,
}

impl Door {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        id: String,
        user_id: String,
        name: String,
        notice: bool,
        gate: Option<String>,
        run: String,
        account: Account,
    ) -> Self {
        Self {
            id,
            user_id,
            name,
            notice,
            gate: RwLock::new(gate),
            limits: ShareLimits::new(Instant::now()),
            streams: account.streams,
            share_streams: Streams::new(SHARE_STREAMS),
            share_waiting: Streams::new(SHARE_WAITING),
            waiting: account.waiting,
            ended: CancellationToken::new(),
            live_streams: account.live_streams,
            paces: account.paces,
            flagged: AtomicBool::new(false),
            run,
        }
    }

    /// What a visitor's notice cookie is signed over (notice.rs): the
    /// account, the name and the CLI's run. Not the share id, which is new
    /// on every reconnect, so a dropped tunnel does not show visitors the
    /// notice again; a later run (or a name drawn again for someone else)
    /// starts over.
    pub fn notice_key(&self) -> String {
        format!("{}|{}|{}", self.user_id, self.name, self.run)
    }

    pub fn gate(&self) -> Option<String> {
        self.gate.read().unwrap().clone()
    }

    pub fn set_gate(&self, gate: Option<String>) {
        let mut current = self.gate.write().unwrap();
        if *current != gate {
            tracing::info!(name = %self.name, gated = gate.is_some(), "gate changed");
        }
        *current = gate;
    }

    pub fn was_flagged(&self) -> bool {
        self.flagged.load(Ordering::Relaxed)
    }

    /// True the first time only: a share is flagged once.
    pub fn flag_once(&self) -> bool {
        !self.flagged.swap(true, Ordering::SeqCst)
    }
}
