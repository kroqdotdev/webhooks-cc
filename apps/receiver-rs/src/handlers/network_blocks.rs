//! Network blocks for guest captures (migration 00119). Staff block an
//! address or a range from /ops/blocks; a block that names `guest_captures`
//! refuses captures to guest endpoints and unclaimed agent sandboxes from
//! it. Endpoints that belong to an account capture from anywhere: their
//! owner chose the sender, and a block on a shared network must not break a
//! customer's webhooks.
//!
//! The live blocks are kept in memory and read again in the background every
//! NETWORK_BLOCKS_REFRESH_SECS (default 15), so the check on the capture
//! path is a lock-free-in-practice read of a short list and never a query.
//! A block past its end stops applying at once: the end is compared on every
//! check. When a read fails, the last list keeps answering for up to two
//! minutes from that read (or three refresh intervals, if longer); past
//! that, no block applies until a read succeeds, the same policy as the web
//! app's: a short database hiccup keeps the blocks, a long outage never
//! refuses on a list that may be long out of date (a block lifted
//! meanwhile).
//!
//! Refusals are counted in memory per block and UTC day, and added to
//! `network_block_hits` in one statement per refresh, so a flood is never a
//! write per request.

use std::collections::HashMap;
use std::net::IpAddr;
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, NaiveDate, Utc};
use sqlx::PgPool;

/// A row as read: id, network, end.
type Row = (String, String, Option<DateTime<Utc>>);

/// The surface these blocks are read for (the web app's NETWORK_BLOCK_SURFACES).
const SURFACE: &str = "guest_captures";

/// Refusals counted per (block id, UTC day): (count, last refusal).
type HitKey = (String, NaiveDate);
type Hit = (u64, DateTime<Utc>);

/// After a lookup confirmed an endpoint is still a guest's, how long further
/// refusals to it rely on that answer instead of looking again.
pub const GUEST_CONFIRM_WINDOW: Duration = Duration::from_secs(1);
/// Bound on the endpoints remembered as just confirmed; past it the map is
/// cleared (a few extra lookups at worst).
const MAX_CONFIRMED: usize = 10_000;

/// How long a list read keeps applying while reads fail, at the least.
const STALE_AFTER: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Net {
    V4 { base: u32, prefix: u8 },
    V6 { base: u128, prefix: u8 },
}

impl Net {
    fn parse(text: &str) -> Option<Net> {
        let (address, prefix) = match text.split_once('/') {
            Some((address, prefix)) => (address, Some(prefix.parse::<u8>().ok()?)),
            None => (text, None),
        };
        let parsed = IpAddr::from_str(address.trim()).ok()?;
        match normalize(parsed) {
            IpAddr::V4(v4) => {
                // An IPv4-mapped range (::ffff:192.0.2.0/120) counts its prefix
                // over all 128 bits; as IPv4 it is 96 fewer, as in the web app.
                let prefix = match (parsed, prefix) {
                    (IpAddr::V6(_), Some(p)) => p.checked_sub(96)?,
                    (_, p) => p.unwrap_or(32),
                };
                if prefix > 32 {
                    return None;
                }
                Some(Net::V4 {
                    base: u32::from(v4) & mask32(prefix),
                    prefix,
                })
            }
            IpAddr::V6(v6) => {
                let prefix = prefix.unwrap_or(128);
                if prefix > 128 {
                    return None;
                }
                Some(Net::V6 {
                    base: u128::from(v6) & mask128(prefix),
                    prefix,
                })
            }
        }
    }

    fn contains(&self, ip: IpAddr) -> bool {
        match (self, ip) {
            (Net::V4 { base, prefix }, IpAddr::V4(v4)) => u32::from(v4) & mask32(*prefix) == *base,
            (Net::V6 { base, prefix }, IpAddr::V6(v6)) => {
                u128::from(v6) & mask128(*prefix) == *base
            }
            _ => false,
        }
    }

    fn prefix(&self) -> u8 {
        match self {
            Net::V4 { prefix, .. } | Net::V6 { prefix, .. } => *prefix,
        }
    }
}

fn mask32(prefix: u8) -> u32 {
    if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - u32::from(prefix))
    }
}

fn mask128(prefix: u8) -> u128 {
    if prefix == 0 {
        0
    } else {
        u128::MAX << (128 - u32::from(prefix))
    }
}

/// An IPv4-mapped IPv6 address counts as its IPv4 address, as in the web app.
fn normalize(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        v4 => v4,
    }
}

/// The client address as `real_ip` gives it: brackets and a zone id dropped.
fn parse_client(ip: &str) -> Option<IpAddr> {
    let trimmed = ip.trim().trim_start_matches('[').trim_end_matches(']');
    let without_zone = trimmed.split('%').next().unwrap_or(trimmed);
    IpAddr::from_str(without_zone).ok().map(normalize)
}

#[derive(Debug, Clone)]
struct Block {
    id: String,
    net: Net,
    expires_at: Option<DateTime<Utc>>,
}

/// The blocks as last read, and when.
struct Loaded {
    at: Instant,
    blocks: Vec<Block>,
}

pub struct NetworkBlocks {
    loaded: RwLock<Option<Arc<Loaded>>>,
    /// How long `loaded` applies after it was read, in milliseconds.
    stale_after_ms: AtomicU64,
    /// Refusals since the last flush: (block id, UTC day) to (count, last
    /// refusal). The database files a count under the day of its last
    /// refusal, so refusals on either side of midnight stay two entries.
    hits: Mutex<HashMap<HitKey, Hit>>,
    /// Slugs whose guest key a lookup is confirming or confirmed, and when.
    confirmed: Mutex<HashMap<String, Instant>>,
}

impl Default for NetworkBlocks {
    fn default() -> Self {
        Self {
            loaded: RwLock::new(None),
            stale_after_ms: AtomicU64::new(STALE_AFTER.as_millis() as u64),
            hits: Mutex::new(HashMap::new()),
            confirmed: Mutex::new(HashMap::new()),
        }
    }
}

impl NetworkBlocks {
    pub fn new() -> Self {
        Self::default()
    }

    /// The block that refuses a guest capture from `ip`, the narrowest when
    /// several cover it; None when none does, `ip` is not an address, or the
    /// list is older than the stale bound. Not counted: the caller counts a
    /// refusal it makes with [`NetworkBlocks::count`].
    pub fn blocked(&self, ip: &str) -> Option<String> {
        self.blocked_at(ip, Utc::now(), Instant::now())
    }

    fn blocked_at(&self, ip: &str, now: DateTime<Utc>, clock: Instant) -> Option<String> {
        let loaded = self.loaded.read().ok()?.clone()?;
        if loaded.blocks.is_empty() {
            return None;
        }
        let stale_after = Duration::from_millis(self.stale_after_ms.load(Ordering::Relaxed));
        if clock.saturating_duration_since(loaded.at) > stale_after {
            return None;
        }
        let ip = parse_client(ip)?;
        loaded
            .blocks
            .iter()
            .filter(|block| block.expires_at.is_none_or(|end| end > now))
            .filter(|block| block.net.contains(ip))
            .max_by_key(|block| block.net.prefix())
            .map(|block| block.id.clone())
    }

    /// Whether the caller should look `slug`'s billing key up before
    /// refusing a capture to it: true at most once per GUEST_CONFIRM_WINDOW
    /// per slug, stamped before the lookup so concurrent refusals do not
    /// each start one; false means a lookup answered (or is answering)
    /// within the window, and the cached guest key stands.
    pub fn confirm_guest(&self, slug: &str) -> bool {
        self.confirm_guest_at(slug, Instant::now())
    }

    fn confirm_guest_at(&self, slug: &str, now: Instant) -> bool {
        let Ok(mut confirmed) = self.confirmed.lock() else {
            return true;
        };
        if let Some(at) = confirmed.get(slug)
            && now.saturating_duration_since(*at) < GUEST_CONFIRM_WINDOW
        {
            return false;
        }
        if confirmed.len() >= MAX_CONFIRMED && !confirmed.contains_key(slug) {
            confirmed.clear();
        }
        confirmed.insert(slug.to_owned(), now);
        true
    }

    /// `slug` is no longer a guest's (claimed, or gone): drop its stamp.
    pub fn forget_guest(&self, slug: &str) {
        if let Ok(mut confirmed) = self.confirmed.lock() {
            confirmed.remove(slug);
        }
    }

    /// Counts a refusal by `block_id` now.
    pub fn count(&self, block_id: &str) {
        self.count_at(block_id, Utc::now());
    }

    fn count_at(&self, block_id: &str, now: DateTime<Utc>) {
        if let Ok(mut hits) = self.hits.lock() {
            let entry = hits
                .entry((block_id.to_owned(), now.date_naive()))
                .or_insert((0, now));
            entry.0 += 1;
            entry.1 = entry.1.max(now);
        }
    }

    fn replace(&self, rows: Vec<Row>) {
        let blocks: Vec<Block> = rows
            .into_iter()
            .filter_map(|(id, network, expires_at)| {
                Net::parse(&network).map(|net| Block {
                    id,
                    net,
                    expires_at,
                })
            })
            .collect();
        if let Ok(mut current) = self.loaded.write() {
            *current = Some(Arc::new(Loaded {
                at: Instant::now(),
                blocks,
            }));
        }
    }

    /// Reads the live blocks for guest captures and adds the counted refusals.
    pub async fn refresh(&self, pool: &PgPool) {
        let read: Result<Vec<Row>, sqlx::Error> = sqlx::query_as(
            "SELECT id::text, network::text, expires_at FROM network_blocks \
                 WHERE ended_at IS NULL AND $1 = ANY(surfaces) \
                   AND (expires_at IS NULL OR expires_at > now())",
        )
        .bind(SURFACE)
        .fetch_all(pool)
        .await;
        match read {
            Ok(rows) => self.replace(rows),
            // The last list keeps applying until it is stale (blocked_at).
            Err(e) => tracing::warn!(error = %e, "reading the network blocks failed"),
        }
        self.flush(pool).await;
    }

    async fn flush(&self, pool: &PgPool) {
        let batch: Vec<(HitKey, Hit)> = match self.hits.lock() {
            Ok(mut hits) if !hits.is_empty() => hits.drain().collect(),
            _ => return,
        };
        let payload: Vec<serde_json::Value> = batch
            .into_iter()
            .map(|((id, _day), (count, last))| {
                serde_json::json!({
                    "block_id": id,
                    "surface": SURFACE,
                    "hits": count,
                    "last_hit_at": last.to_rfc3339(),
                })
            })
            .collect();
        // Counts are a guide for staff: a failed write is logged and dropped.
        if let Err(e) = sqlx::query("SELECT network_block_hits_add($1::jsonb)")
            .bind(serde_json::Value::Array(payload))
            .execute(pool)
            .await
        {
            tracing::warn!(error = %e, "counting network block refusals failed");
        }
    }

    /// Reads the blocks now and then every `every`, for the life of the process.
    pub fn spawn_refresher(self: Arc<Self>, pool: PgPool, every: Duration) {
        let stale_after = STALE_AFTER.max(every.saturating_mul(3));
        self.stale_after_ms
            .store(stale_after.as_millis() as u64, Ordering::Relaxed);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(every);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                self.refresh(&pool).await;
            }
        });
    }

    /// A fixed list (tests).
    #[cfg(test)]
    fn fixed(rows: &[(&str, &str, Option<DateTime<Utc>>)]) -> Self {
        let blocks = Self::new();
        blocks.replace(
            rows.iter()
                .map(|(id, net, end)| (id.to_string(), net.to_string(), *end))
                .collect(),
        );
        blocks
    }
}

/// Whether a capture billed to `billing_key` is one a guest-capture block
/// refuses: a guest endpoint (`endpoint:`) or an unclaimed agent sandbox
/// (`agent:`). Accounts' and teams' endpoints never are. The key may come
/// from the capture limiter's cache, which a claim into an account does not
/// reach, so the webhook handler looks a cached key up again before
/// refusing on it ([`NetworkBlocks::confirm_guest`]).
pub fn guest_billing_key(billing_key: &str) -> bool {
    billing_key.starts_with("endpoint:") || billing_key.starts_with("agent:")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_addresses_and_ranges() {
        let blocks = NetworkBlocks::fixed(&[
            ("wide", "192.0.2.0/24", None),
            ("narrow", "192.0.2.7/32", None),
            ("six", "2001:db8::/32", None),
        ]);
        assert_eq!(blocks.blocked("192.0.2.7").as_deref(), Some("narrow"));
        assert_eq!(blocks.blocked("192.0.2.8").as_deref(), Some("wide"));
        assert_eq!(blocks.blocked("192.0.3.1"), None);
        assert_eq!(blocks.blocked("2001:db8:1::5").as_deref(), Some("six"));
        assert_eq!(blocks.blocked("[2001:db8::1]").as_deref(), Some("six"));
        assert_eq!(blocks.blocked("2001:db9::1"), None);
        // IPv4-mapped IPv6 reads as IPv4.
        assert_eq!(blocks.blocked("::ffff:192.0.2.9").as_deref(), Some("wide"));
        assert_eq!(blocks.blocked(""), None);
        assert_eq!(blocks.blocked("unknown"), None);
    }

    #[test]
    fn an_ended_block_stops_applying_without_a_refresh() {
        let past = Utc::now() - chrono::Duration::seconds(1);
        let future = Utc::now() + chrono::Duration::hours(1);
        let blocks = NetworkBlocks::fixed(&[
            ("old", "198.51.100.0/24", Some(past)),
            ("new", "203.0.113.0/24", Some(future)),
        ]);
        assert_eq!(blocks.blocked("198.51.100.1"), None);
        assert_eq!(blocks.blocked("203.0.113.1").as_deref(), Some("new"));
    }

    #[test]
    fn refusals_are_counted_per_block_and_utc_day() {
        let blocks = NetworkBlocks::new();
        let midnight = "2026-12-06T00:00:00Z".parse::<DateTime<Utc>>().unwrap();
        blocks.count_at("a", midnight - chrono::Duration::seconds(2));
        blocks.count_at("a", midnight - chrono::Duration::seconds(1));
        blocks.count_at("a", midnight + chrono::Duration::seconds(1));
        blocks.count_at("b", midnight + chrono::Duration::seconds(1));
        let hits = blocks.hits.lock().unwrap();
        let day = |text: &str| text.parse::<NaiveDate>().unwrap();
        let before = hits.get(&("a".to_owned(), day("2026-12-05"))).unwrap();
        assert_eq!(before.0, 2);
        assert_eq!(before.1, midnight - chrono::Duration::seconds(1));
        assert_eq!(
            hits.get(&("a".to_owned(), day("2026-12-06"))).map(|h| h.0),
            Some(1)
        );
        assert_eq!(hits.len(), 3);
    }

    #[test]
    fn a_match_is_not_counted_until_the_caller_refuses() {
        let blocks = NetworkBlocks::fixed(&[("a", "192.0.2.0/24", None)]);
        assert_eq!(blocks.blocked("192.0.2.1").as_deref(), Some("a"));
        assert!(blocks.hits.lock().unwrap().is_empty());
        blocks.count("a");
        assert_eq!(blocks.hits.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_guest_key_is_confirmed_at_most_once_a_window() {
        let blocks = NetworkBlocks::new();
        let start = Instant::now();
        assert!(blocks.confirm_guest_at("s1", start));
        assert!(!blocks.confirm_guest_at("s1", start + Duration::from_millis(500)));
        assert!(blocks.confirm_guest_at("s2", start));
        assert!(blocks.confirm_guest_at("s1", start + Duration::from_millis(1_001)));
        blocks.forget_guest("s1");
        assert!(blocks.confirm_guest_at("s1", start + Duration::from_millis(1_002)));
    }

    #[test]
    fn a_list_past_the_stale_bound_stops_applying() {
        let blocks = NetworkBlocks::fixed(&[("a", "192.0.2.0/24", None)]);
        let read_at = blocks.loaded.read().unwrap().as_ref().unwrap().at;
        let now = Utc::now();
        assert_eq!(
            blocks
                .blocked_at("192.0.2.1", now, read_at + Duration::from_secs(119))
                .as_deref(),
            Some("a")
        );
        assert_eq!(
            blocks.blocked_at("192.0.2.1", now, read_at + Duration::from_secs(121)),
            None
        );
        // A longer refresh interval stretches the bound to three intervals.
        blocks.stale_after_ms.store(300_000, Ordering::Relaxed);
        assert_eq!(
            blocks
                .blocked_at("192.0.2.1", now, read_at + Duration::from_secs(200))
                .as_deref(),
            Some("a")
        );
    }

    #[test]
    fn only_guest_and_sandbox_captures_are_refused() {
        assert!(guest_billing_key("endpoint:7c0d"));
        assert!(guest_billing_key("agent:7c0d"));
        assert!(!guest_billing_key("user:7c0d"));
        assert!(!guest_billing_key("team:7c0d"));
        assert!(!guest_billing_key("slug:abc"));
    }

    #[test]
    fn host_bits_in_a_stored_range_are_cleared() {
        assert_eq!(
            Net::parse("192.0.2.77/24"),
            Some(Net::V4 {
                base: u32::from(std::net::Ipv4Addr::new(192, 0, 2, 0)),
                prefix: 24
            })
        );
        assert_eq!(Net::parse("192.0.2.0/33"), None);
        // IPv4-mapped ranges read as the IPv4 range they map.
        assert_eq!(
            Net::parse("::ffff:192.0.2.0/120"),
            Net::parse("192.0.2.0/24")
        );
        assert_eq!(Net::parse("::ffff:192.0.2.7"), Net::parse("192.0.2.7/32"));
        assert_eq!(Net::parse("::ffff:192.0.2.0/64"), None);
        assert_eq!(Net::parse("nonsense"), None);
    }
}
