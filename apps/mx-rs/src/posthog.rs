//! Errors and log lines to PostHog.
//!
//! The same file in receiver-rs, mx-rs and edge-rs (their Docker builds do not
//! share a crate); a test in receiver-rs fails when the copies differ.
//!
//! `init` starts the client when `POSTHOG_KEY` is set (the project token,
//! public by design); without it nothing is sent and `layer` gives `None`.
//! A thread of its own sends in batches from a bounded queue, so a slow or
//! unreachable PostHog drops reports instead of holding up a request.
//!
//! What a `tracing` event becomes: `error!` an issue and a log line, `warn!`
//! and `info!` a log line. One failure can repeat for every request, so each
//! call site sends at most one issue event a minute and its other errors go
//! as log lines only. A call site's log lines are capped per minute as well;
//! `take_held_back` counts the lines kept back. A panic is an issue too.

use std::cell::Cell;
use std::collections::HashMap;
use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Metadata};
use tracing_subscriber::layer::Context;

const DEFAULT_HOST: &str = "https://eu.i.posthog.com";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a report waits for others to share its request.
const BATCH_WAIT: Duration = Duration::from_secs(2);
const BATCH_MAX: usize = 200;
/// Reports waiting for the sending thread; past it new ones are dropped.
const QUEUE: usize = 2_000;
/// How long the end of the process waits for what is queued.
const SHUTDOWN_WAIT: Duration = Duration::from_secs(2);
const WINDOW: Duration = Duration::from_secs(60);
/// Issue events per call site per window.
const EVENTS_PER_WINDOW: u32 = 1;
/// Log lines per call site per window.
const LINES_PER_WINDOW: u32 = 60;
/// Longest text sent for a message or a field, in bytes.
const MAX_TEXT: usize = 4_096;

static CLIENT: OnceLock<Arc<Client>> = OnceLock::new();

thread_local! {
    /// Set on the sending thread: what it logs itself is never sent.
    static SENDING: Cell<bool> = const { Cell::new(false) };
}

/// Starts the client and reports panics. Keep the guard for the life of the
/// process: dropping it sends what is queued (2 seconds at most).
pub fn init(service: &'static str, environment: String, release: Option<String>) -> Guard {
    let var = |name: &str| {
        std::env::var(name)
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
    };
    let Some(key) = var("POSTHOG_KEY") else {
        return Guard(None);
    };
    let host = var("POSTHOG_HOST").unwrap_or_else(|| DEFAULT_HOST.into());
    let client = Client::start(Config {
        key,
        host: host.trim_end_matches('/').to_owned(),
        service,
        environment,
        release,
    });
    if CLIENT.set(client.clone()).is_ok() {
        let reporting = client.clone();
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let message = info
                .payload_as_str()
                .unwrap_or("panicked with a value that is not text");
            let place = info.location().map(|l| (l.file(), l.line()));
            reporting.panic(message, place, Instant::now());
            previous(info);
        }));
    }
    Guard(Some(client))
}

/// The tracing layer, or `None` without a client.
pub fn layer() -> Option<PostHogLayer> {
    CLIENT.get().cloned().map(PostHogLayer)
}

/// Log lines the throttle kept from PostHog since the last call.
#[allow(dead_code)] // edge-rs does not report the count.
pub fn take_held_back() -> u64 {
    CLIENT
        .get()
        .map_or(0, |c| c.throttle.held_back.swap(0, Ordering::Relaxed))
}

pub struct Guard(Option<Arc<Client>>);

impl Guard {
    #[allow(dead_code)] // edge-rs does not ask.
    pub fn is_enabled(&self) -> bool {
        self.0.is_some()
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        if let Some(client) = &self.0 {
            client.flush(SHUTDOWN_WAIT);
        }
    }
}

struct Config {
    key: String,
    host: String,
    service: &'static str,
    environment: String,
    release: Option<String>,
}

enum Report {
    Exception(Value),
    Line(Value),
    Flush(SyncSender<()>),
}

struct Client {
    config: Config,
    queue: SyncSender<Report>,
    throttle: Throttle,
}

impl Client {
    fn start(config: Config) -> Arc<Self> {
        let (queue, reports) = mpsc::sync_channel(QUEUE);
        let sender = Sender::new(&config);
        // Without the thread nothing is sent and the queue fills; the service runs on.
        let _ = std::thread::Builder::new()
            .name("posthog".into())
            .spawn(move || sender.run(&reports));
        Arc::new(Self {
            config,
            queue,
            throttle: Throttle::default(),
        })
    }

    /// Waits until everything queued before this was sent, or `wait` is over.
    fn flush(&self, wait: Duration) {
        let until = Instant::now() + wait;
        let (done, finished) = mpsc::sync_channel(1);
        let mut report = Report::Flush(done);
        // A full queue has no room yet for the request to empty it.
        while let Err(mpsc::TrySendError::Full(back)) = self.queue.try_send(report) {
            if Instant::now() >= until {
                return;
            }
            report = back;
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = finished.recv_timeout(until.saturating_duration_since(Instant::now()));
    }

    fn event(&self, event: &Event<'_>, now: Instant) {
        let metadata = event.metadata();
        let verdict = self.throttle.decide(metadata, now);
        if !verdict.issue && !verdict.line {
            return;
        }
        let mut fields = Fields::default();
        event.record(&mut fields);
        let message = if fields.message.is_empty() {
            metadata.name().to_owned()
        } else {
            std::mem::take(&mut fields.message)
        };
        let at = SystemTime::now();
        if verdict.line {
            let line = log_record(*metadata.level(), &message, &fields.rest, at);
            let _ = self.queue.try_send(Report::Line(line));
        }
        if verdict.issue {
            let place = metadata.file().zip(metadata.line());
            let detail = fields.line();
            let value = if detail.is_empty() { &message } else { &detail };
            let exception = self.exception(&message, value, place, true, fields.rest, at);
            let _ = self.queue.try_send(Report::Exception(exception));
        }
    }

    fn panic(&self, message: &str, place: Option<(&str, u32)>, now: Instant) {
        let site = place.map_or_else(|| "panic".into(), |(file, line)| format!("{file}:{line}"));
        if !self.throttle.admit_panic(site, now) {
            return;
        }
        let at = SystemTime::now();
        let exception = self.exception("panic", clip(message), place, false, Map::new(), at);
        let _ = self.queue.try_send(Report::Exception(exception));
    }

    /// An `$exception` event. `title` names the issue. It is grouped by the
    /// file and the message rather than the line, which moves with every
    /// change above it and would make each release's old errors look new.
    fn exception(
        &self,
        title: &str,
        value: &str,
        place: Option<(&str, u32)>,
        handled: bool,
        fields: Map<String, Value>,
        at: SystemTime,
    ) -> Value {
        let config = &self.config;
        let file = place.map_or("", |(file, _)| file);
        let grouped_by = if handled { title } else { value };
        let frames = place.map_or_else(Vec::new, |(file, line)| {
            vec![json!({
                "platform": "custom",
                "lang": "rust",
                "function": file,
                "filename": file,
                "lineno": line,
                "in_app": true,
                "resolved": true,
            })]
        });
        let mut properties = fields;
        for (key, value) in [
            ("service", json!(config.service)),
            ("environment", json!(config.environment)),
            ("release", json!(config.release)),
            ("$lib", json!("webhooks-rust")),
            // No person is behind a server error.
            ("$process_person_profile", json!(false)),
            ("$geoip_disable", json!(true)),
            ("$exception_level", json!("error")),
            (
                "$exception_fingerprint",
                json!(format!("{} {file} {}", config.service, shape(grouped_by))),
            ),
            (
                "$exception_list",
                json!([{
                    "type": title,
                    "value": value,
                    "mechanism": { "type": "generic", "handled": handled, "synthetic": false },
                    "stacktrace": { "type": "raw", "frames": frames },
                }]),
            ),
        ] {
            properties.insert(key.into(), value);
        }
        json!({
            // Kept when the batch is sent again, so PostHog counts it once.
            "uuid": uuid::Uuid::new_v4().to_string(),
            "event": "$exception",
            "distinct_id": config.service,
            "timestamp": iso8601(at),
            "properties": properties,
        })
    }
}

/// The `tracing` layer; see the module's description.
pub struct PostHogLayer(Arc<Client>);

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for PostHogLayer {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
        if !SENDING.get() {
            self.0.event(event, Instant::now());
        }
    }
}

/// An event's message and its other fields.
#[derive(Default)]
struct Fields {
    message: String,
    rest: Map<String, Value>,
}

impl Fields {
    fn put(&mut self, field: &Field, value: Value) {
        match (field.name(), value) {
            ("message", Value::String(text)) => self.message = text,
            (name, value) => {
                self.rest.insert(name.into(), value);
            }
        }
    }

    /// `attempt=3 error=connection refused`
    fn line(&self) -> String {
        field_line(&self.rest)
    }
}

impl Visit for Fields {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        let text = format!("{value:?}");
        self.put(field, json!(clip(&text)));
    }
    fn record_str(&mut self, field: &Field, value: &str) {
        self.put(field, json!(clip(value)));
    }
    fn record_i64(&mut self, field: &Field, value: i64) {
        self.put(field, json!(value));
    }
    fn record_u64(&mut self, field: &Field, value: u64) {
        self.put(field, json!(value));
    }
    fn record_f64(&mut self, field: &Field, value: f64) {
        self.put(field, json!(value));
    }
    fn record_bool(&mut self, field: &Field, value: bool) {
        self.put(field, json!(value));
    }
}

fn field_line(fields: &Map<String, Value>) -> String {
    let mut out = String::new();
    for (name, value) in fields {
        if !out.is_empty() {
            out.push(' ');
        }
        let _ = match value {
            Value::String(text) => write!(out, "{name}={text}"),
            other => write!(out, "{name}={other}"),
        };
    }
    out
}

/// At most `MAX_TEXT` bytes, cut between characters.
fn clip(text: &str) -> &str {
    let mut end = text.len().min(MAX_TEXT);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// The message with every word that holds a digit replaced, so an id or a
/// count in it does not make an issue of its own.
fn shape(message: &str) -> String {
    let words: Vec<&str> = message
        .split_whitespace()
        .take(30)
        .map(|word| {
            if word.bytes().any(|b| b.is_ascii_digit()) {
                "#"
            } else {
                word
            }
        })
        .collect();
    words.join(" ")
}

/// A log line as OpenTelemetry's JSON has it.
fn log_record(level: Level, message: &str, fields: &Map<String, Value>, at: SystemTime) -> Value {
    let (number, text) = match level {
        Level::ERROR => (17, "error"),
        Level::WARN => (13, "warn"),
        _ => (9, "info"),
    };
    let detail = field_line(fields);
    let body = if detail.is_empty() {
        message.to_owned()
    } else {
        format!("{message} {detail}")
    };
    let attributes: Vec<Value> = fields.iter().map(|(k, v)| attribute(k, v)).collect();
    json!({
        "timeUnixNano": since_epoch(at).as_nanos().to_string(),
        "severityNumber": number,
        "severityText": text,
        "body": { "stringValue": body },
        "attributes": attributes,
    })
}

fn attribute(key: &str, value: &Value) -> Value {
    let value = match value {
        Value::String(text) => json!({ "stringValue": text }),
        Value::Bool(flag) => json!({ "boolValue": flag }),
        other => json!({ "stringValue": other.to_string() }),
    };
    json!({ "key": key, "value": value })
}

fn since_epoch(at: SystemTime) -> Duration {
    at.duration_since(UNIX_EPOCH).unwrap_or_default()
}

/// `2026-12-25T01:16:09.432Z`
fn iso8601(at: SystemTime) -> String {
    let since = since_epoch(at);
    let seconds = since.as_secs();
    let (days, rest) = (seconds / 86_400, seconds % 86_400);
    // Days to a date in the proleptic Gregorian calendar, counting years from
    // March so the leap day comes last (Howard Hinnant's civil_from_days).
    let shifted = days + 719_468;
    let era = shifted / 146_097;
    let day_of_era = shifted % 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    };
    let year = year_of_era + era * 400 + u64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600,
        rest / 60 % 60,
        rest % 60,
        since.subsec_millis()
    )
}

/// The sending thread's side.
struct Sender {
    agent: ureq::Agent,
    key: String,
    events_url: String,
    logs_url: String,
    resource: Value,
}

impl Sender {
    fn new(config: &Config) -> Self {
        let agent = ureq::Agent::config_builder()
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .timeout_global(Some(REQUEST_TIMEOUT))
            .build()
            .into();
        let mut attributes = vec![
            attribute("service.name", &json!(config.service)),
            attribute("deployment.environment", &json!(config.environment)),
        ];
        if let Some(release) = &config.release {
            attributes.push(attribute("service.version", &json!(release)));
        }
        Self {
            agent,
            key: config.key.clone(),
            events_url: format!("{}/batch/", config.host),
            logs_url: format!("{}/i/v1/logs", config.host),
            resource: json!({ "attributes": attributes }),
        }
    }

    fn run(&self, reports: &Receiver<Report>) {
        SENDING.set(true);
        // Ends when the last client is gone.
        while let Ok(first) = reports.recv() {
            let (mut events, mut lines, mut waiting) = (Vec::new(), Vec::new(), Vec::new());
            let until = Instant::now() + BATCH_WAIT;
            let mut next = Some(first);
            while let Some(report) = next.take() {
                match report {
                    Report::Exception(event) => events.push(event),
                    Report::Line(line) => lines.push(line),
                    Report::Flush(done) => {
                        waiting.push(done);
                        break;
                    }
                }
                if events.len() + lines.len() >= BATCH_MAX {
                    break;
                }
                next = reports
                    .recv_timeout(until.saturating_duration_since(Instant::now()))
                    .ok();
            }
            if !events.is_empty() {
                let body = json!({ "api_key": self.key, "batch": events });
                // Once more, since an issue is reported once a minute at most.
                if !self.post(&self.events_url, &body) {
                    self.post(&self.events_url, &body);
                }
            }
            if !lines.is_empty() {
                let body = json!({ "resourceLogs": [{
                    "resource": self.resource,
                    "scopeLogs": [{ "scope": { "name": "tracing" }, "logRecords": lines }],
                }]});
                self.post(&self.logs_url, &body);
            }
            for done in waiting {
                let _ = done.try_send(());
            }
        }
    }

    /// Whether PostHog took it. A failure is not logged: the service's own
    /// output has every line, and this must not report on itself.
    fn post(&self, url: &str, body: &Value) -> bool {
        self.agent
            .post(url)
            .header("Authorization", format!("Bearer {}", self.key))
            .header("Content-Type", "application/json")
            .send(body.to_string())
            .is_ok()
    }
}

#[derive(Default)]
struct Throttle {
    /// Keyed by the call site's name (`event src/handlers/webhook.rs:797`),
    /// so the map is bounded by the number of call sites.
    sites: Mutex<HashMap<&'static str, Site>>,
    /// The same for panics, which can also be in a dependency.
    panics: Mutex<HashMap<String, Instant>>,
    held_back: AtomicU64,
}

struct Site {
    start: Instant,
    events: u32,
    lines: u32,
}

#[derive(Debug, PartialEq)]
struct Verdict {
    issue: bool,
    line: bool,
}

impl Throttle {
    fn decide(&self, metadata: &Metadata<'static>, now: Instant) -> Verdict {
        if *metadata.level() > Level::INFO {
            return Verdict {
                issue: false,
                line: false,
            };
        }
        let fresh = || Site {
            start: now,
            events: 0,
            lines: 0,
        };
        let mut sites = self.sites.lock().unwrap_or_else(|e| e.into_inner());
        let site = sites.entry(metadata.name()).or_insert_with(fresh);
        if now.duration_since(site.start) >= WINDOW {
            *site = fresh();
        }
        let issue = *metadata.level() == Level::ERROR && site.events < EVENTS_PER_WINDOW;
        if issue {
            site.events += 1;
        }
        let line = site.lines < LINES_PER_WINDOW;
        if line {
            site.lines += 1;
        } else {
            self.held_back.fetch_add(1, Ordering::Relaxed);
        }
        Verdict { issue, line }
    }

    fn admit_panic(&self, site: String, now: Instant) -> bool {
        let mut panics = self.panics.lock().unwrap_or_else(|e| e.into_inner());
        if panics
            .get(&site)
            .is_some_and(|last| now.duration_since(*last) < WINDOW)
        {
            return false;
        }
        panics.insert(site, now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use tracing_subscriber::layer::SubscriberExt;

    /// A PostHog that answers `status` to each request in turn, the last one
    /// from then on, and hands over the path, authorization and body it got.
    fn fake_posthog(statuses: Vec<u16>) -> (String, Receiver<(String, String, Value)>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let host = format!("http://{}", listener.local_addr().unwrap());
        let (seen, requests) = mpsc::channel();
        std::thread::spawn(move || {
            let mut statuses = statuses.into_iter().peekable();
            for stream in listener.incoming() {
                let mut reader = BufReader::new(stream.unwrap());
                let mut head = String::new();
                while !head.ends_with("\r\n\r\n") {
                    if reader.read_line(&mut head).unwrap() == 0 {
                        break;
                    }
                }
                let header = |name: &str| {
                    head.lines()
                        .find_map(|l| {
                            l.split_once(": ")
                                .filter(|(k, _)| k.eq_ignore_ascii_case(name))
                        })
                        .map(|(_, v)| v.to_owned())
                };
                let mut body = vec![0; header("content-length").unwrap().parse().unwrap()];
                reader.read_exact(&mut body).unwrap();
                let status = statuses.next().unwrap();
                if statuses.peek().is_none() {
                    statuses = vec![status].into_iter().peekable();
                }
                reader
                    .into_inner()
                    .write_all(
                        format!("HTTP/1.1 {status} x\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{{}}")
                            .as_bytes(),
                    )
                    .unwrap();
                let path = head.split(' ').nth(1).unwrap().to_owned();
                let body = serde_json::from_slice(&body).unwrap();
                let _ = seen.send((path, header("authorization").unwrap(), body));
            }
        });
        (host, requests)
    }

    fn client(host: String) -> Arc<Client> {
        Client::start(Config {
            key: "phc_test".into(),
            host,
            service: "webhooks-test",
            environment: "production".into(),
            release: Some("webhooks-test@abc".into()),
        })
    }

    fn with_client(client: &Arc<Client>, emit: impl FnOnce()) {
        let subscriber = tracing_subscriber::registry().with(PostHogLayer(client.clone()));
        tracing::subscriber::with_default(subscriber, emit);
    }

    /// The metadata of the event `emit` makes.
    fn grab(emit: impl FnOnce()) -> &'static Metadata<'static> {
        struct Grab(Arc<Mutex<Option<&'static Metadata<'static>>>>);
        impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for Grab {
            fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
                *self.0.lock().unwrap() = Some(event.metadata());
            }
        }
        let seen = Arc::new(Mutex::new(None));
        let subscriber = tracing_subscriber::registry().with(Grab(seen.clone()));
        tracing::subscriber::with_default(subscriber, emit);
        seen.lock().unwrap().expect("an event")
    }

    const ISSUE_AND_LINE: Verdict = Verdict {
        issue: true,
        line: true,
    };
    const LINE: Verdict = Verdict {
        issue: false,
        line: true,
    };
    const NOTHING: Verdict = Verdict {
        issue: false,
        line: false,
    };

    #[test]
    fn an_error_is_an_issue_and_a_line_and_a_warning_a_line() {
        let (host, requests) = fake_posthog(vec![200]);
        let client = client(host);
        with_client(&client, || {
            // Alphabetical: serde_json keeps the order given in some builds and sorts in others.
            tracing::error!(attempt = 3, error = %"connection refused", "capture failed");
            tracing::warn!("slow");
            tracing::debug!("chatter");
        });
        client.flush(Duration::from_secs(5));

        let (path, _, body) = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(path, "/batch/");
        assert_eq!(body["api_key"], "phc_test");
        assert_eq!(body["batch"].as_array().unwrap().len(), 1);
        let event = &body["batch"][0];
        assert_eq!(event["event"], "$exception");
        assert_eq!(event["distinct_id"], "webhooks-test");
        let properties = &event["properties"];
        assert_eq!(properties["service"], "webhooks-test");
        assert_eq!(properties["release"], "webhooks-test@abc");
        assert_eq!(properties["attempt"], 3);
        assert_eq!(properties["$process_person_profile"], false);
        let exception = &properties["$exception_list"][0];
        assert_eq!(exception["type"], "capture failed");
        assert_eq!(exception["value"], "attempt=3 error=connection refused");
        let frame = &exception["stacktrace"]["frames"][0];
        assert!(frame["filename"].as_str().unwrap().ends_with("posthog.rs"));
        assert!(frame["lineno"].as_u64().unwrap() > 0);

        let (path, authorization, body) = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(path, "/i/v1/logs");
        assert_eq!(authorization, "Bearer phc_test");
        let logs = &body["resourceLogs"][0];
        assert_eq!(
            logs["resource"]["attributes"][0],
            json!({ "key": "service.name", "value": { "stringValue": "webhooks-test" } })
        );
        let lines = logs["scopeLogs"][0]["logRecords"].as_array().unwrap();
        assert_eq!(lines.len(), 2);
        assert_eq!(
            lines[0]["body"]["stringValue"],
            "capture failed attempt=3 error=connection refused"
        );
        assert_eq!(lines[0]["severityText"], "error");
        assert_eq!(lines[1]["body"]["stringValue"], "slow");
        assert_eq!(lines[1]["severityNumber"], 13);
    }

    #[test]
    fn a_failed_send_of_an_issue_is_tried_once_more() {
        let (host, requests) = fake_posthog(vec![503, 200]);
        let client = client(host);
        client.panic("boom", Some(("src/lib.rs", 7)), Instant::now());
        client.flush(Duration::from_secs(5));
        let first = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        let second = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(first.2, second.2);
        assert_eq!(second.2["batch"][0]["uuid"].as_str().unwrap().len(), 36);
        let exception = &second.2["batch"][0]["properties"]["$exception_list"][0];
        assert_eq!(exception["type"], "panic");
        assert_eq!(exception["value"], "boom");
        assert_eq!(exception["mechanism"]["handled"], false);
        assert!(requests.recv_timeout(Duration::from_millis(100)).is_err());
    }

    #[test]
    fn an_unreachable_posthog_never_blocks_the_caller() {
        // Accepts nothing: the listener is gone, its port refuses.
        let host = {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            format!("http://{}", listener.local_addr().unwrap())
        };
        let client = client(host);
        let start = Instant::now();
        for _ in 0..QUEUE * 3 {
            let _ = client.queue.try_send(Report::Line(json!({})));
        }
        with_client(&client, || tracing::error!("still quick"));
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_posthog_that_never_answers_holds_up_neither_the_caller_nor_the_end() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let host = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            // Kept open and never answered.
            let _held: Vec<_> = listener.incoming().collect();
        });
        let client = client(host);
        let start = Instant::now();
        with_client(&client, || tracing::error!("still quick"));
        assert!(start.elapsed() < Duration::from_millis(500));
        client.flush(Duration::from_millis(300));
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn what_the_sending_thread_logs_is_not_sent() {
        let (host, requests) = fake_posthog(vec![200]);
        let client = client(host);
        with_client(&client, || {
            SENDING.set(true);
            tracing::error!("could not send");
            SENDING.set(false);
        });
        client.flush(Duration::from_secs(5));
        assert!(requests.try_recv().is_err());
    }

    #[test]
    fn a_call_site_sends_one_issue_a_minute_and_a_line_otherwise() {
        let throttle = Throttle::default();
        let error = grab(|| tracing::error!("capture failed"));
        let other = grab(|| tracing::error!("another"));
        let start = Instant::now();
        assert_eq!(throttle.decide(error, start), ISSUE_AND_LINE);
        assert_eq!(throttle.decide(error, start), LINE);
        assert_eq!(throttle.decide(other, start), ISSUE_AND_LINE);
        let almost = start + Duration::from_secs(59);
        assert_eq!(throttle.decide(error, almost), LINE);
        assert_eq!(throttle.decide(error, start + WINDOW), ISSUE_AND_LINE);
    }

    #[test]
    fn lines_past_the_cap_are_held_back_and_counted() {
        let throttle = Throttle::default();
        let warn = grab(|| tracing::warn!("slow"));
        let now = Instant::now();
        for _ in 0..LINES_PER_WINDOW {
            assert_eq!(throttle.decide(warn, now), LINE);
        }
        assert_eq!(throttle.decide(warn, now), NOTHING);
        assert_eq!(throttle.decide(warn, now), NOTHING);
        assert_eq!(throttle.held_back.load(Ordering::Relaxed), 2);
        assert_eq!(throttle.decide(warn, now + WINDOW), LINE);
        let debug = grab(|| tracing::debug!("chatter"));
        assert_eq!(throttle.decide(debug, now), NOTHING);
    }

    #[test]
    fn a_panic_is_reported_once_a_minute_per_place() {
        let throttle = Throttle::default();
        let now = Instant::now();
        assert!(throttle.admit_panic("a.rs:1".into(), now));
        assert!(!throttle.admit_panic("a.rs:1".into(), now));
        assert!(throttle.admit_panic("b.rs:1".into(), now));
        assert!(throttle.admit_panic("a.rs:1".into(), now + WINDOW));
    }

    #[test]
    fn the_group_ignores_ids_and_counts() {
        assert_eq!(
            shape("upload 41 failed after 3s"),
            "upload # failed after #"
        );
        assert_eq!(shape("capture failed"), "capture failed");
    }

    #[test]
    fn text_is_cut_between_characters() {
        assert_eq!(clip("short"), "short");
        let long = "å".repeat(MAX_TEXT);
        assert!(clip(&long).len() <= MAX_TEXT);
        let odd = format!("a{long}");
        assert_eq!(clip(&odd).len(), MAX_TEXT - 1);
    }

    #[test]
    fn times_are_iso_8601() {
        let at =
            |seconds: u64, millis| UNIX_EPOCH + Duration::from_millis(seconds * 1_000 + millis);
        assert_eq!(iso8601(at(0, 0)), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso8601(at(1_709_210_096, 7)), "2024-02-29T12:34:56.007Z");
        assert_eq!(iso8601(at(1_798_761_599, 999)), "2026-12-31T23:59:59.999Z");
    }
}
