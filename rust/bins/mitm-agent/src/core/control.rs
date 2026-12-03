//! The firewall's control channel (`packages/mitm-agent/src/firewall-control.ts`). The console
//! cannot reach this box, so every few seconds it posts a heartbeat to
//! `POST /api/vm-agent/firewall` and gets back at most one command. `start|stop|restart` run
//! `sudo systemctl <action> controlclaw-mitmproxy`; any other action goes to the handler a
//! workstream registered for it ([`Commands::handle`]). Results ride the next beat, which is sent
//! as soon as a command finishes. At most once, nothing persisted: a crash mid-command leaves it to
//! go stale in the console.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cc_http::BoxFuture;
use cc_proc::{Cmd, Runner};
use serde_json::{Map, Value};
use tokio::sync::Notify;

use crate::commands::{CommandOutcome, CommandResult, Commands};

/// Matches `firewallHeartbeatSchema`'s cap on the console: a beat with more is refused whole.
const MAX_RESULTS_PER_BEAT: usize = 20;
const IS_ACTIVE_TIMEOUT: Duration = Duration::from_secs(5);
const SERVICE_ACTIONS: &[&str] = &["start", "stop", "restart"];

static FIRST_BEAT: Mutex<Option<BoxFuture<()>>> = Mutex::new(None);

/// Something the first beat waits for (the CA publish, bounded by its caller).
pub fn before_first_beat(f: BoxFuture<()>) {
    if let Ok(mut slot) = FIRST_BEAT.lock() {
        *slot = Some(f);
    }
}

pub struct ControlOptions {
    pub firewall_url: String,
    pub agent_version: String,
    /// `controlclaw-mitmproxy`.
    pub service: String,
    pub action_timeout: Duration,
    /// Where no systemd runs the proxy (the firewall's container): its port, which answers for it.
    pub proxy_port: Option<std::net::SocketAddr>,
    /// A firewall the organization runs (`adopted.json`): a console that keeps refusing it removed
    /// it, and it beats less often then ([`REFUSED_FOR`]). A firewall ControlClaw created keeps its
    /// beat whatever the console answers.
    pub adopted: bool,
}

impl ControlOptions {
    /// `proxy_port` for this machine: the proxy's port when there is no systemd to ask.
    pub fn proxy_port_here() -> Option<std::net::SocketAddr> {
        if std::path::Path::new("/run/systemd/system").exists() {
            return None;
        }
        let port = std::env::var("CC_PROXY_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(8080);
        Some(std::net::SocketAddr::from(([127, 0, 0, 1], port)))
    }
}

struct Inner {
    pending: Vec<CommandResult>,
    in_flight: bool,
    backoff: Duration,
    next_attempt: Option<Instant>,
    down: bool,
    /// Since when the console has refused this firewall (HTTP 401 or 403), unbroken.
    refused_since: Option<Instant>,
    /// [`REFUSED_FOR`]; shorter in tests, which cannot wait hours (nor go back hours on a clock that
    /// starts at boot).
    refused_for: Duration,
}

pub struct FirewallControl {
    opts: ControlOptions,
    commands: Commands,
    runner: Arc<dyn Runner>,
    console: cc_client::ConsoleClient,
    started: Instant,
    inner: Mutex<Inner>,
    /// Woken when a command finishes, so its result goes out at once.
    soon: Notify,
}

impl FirewallControl {
    pub fn new(
        opts: ControlOptions,
        commands: Commands,
        runner: Arc<dyn Runner>,
        console: cc_client::ConsoleClient,
    ) -> Arc<Self> {
        Arc::new(Self {
            opts,
            commands,
            runner,
            console,
            started: Instant::now(),
            inner: Mutex::new(Inner {
                pending: Vec::new(),
                in_flight: false,
                backoff: Duration::ZERO,
                next_attempt: None,
                down: false,
                refused_since: None,
                refused_for: REFUSED_FOR,
            }),
            soon: Notify::new(),
        })
    }

    /// Beat every `every`, and at once after each command (`beatSoon`).
    pub async fn run(self: Arc<Self>, every: Duration) {
        let first = FIRST_BEAT.lock().ok().and_then(|mut f| f.take());
        if let Some(wait) = first {
            wait.await;
        }
        loop {
            self.clone().tick().await;
            tokio::select! {
                _ = tokio::time::sleep(every) => {}
                _ = self.soon.notified() => {}
            }
        }
    }

    /// `systemctl is-active` exits non-zero when the unit is not active; the word is still on stdout.
    /// With no systemd (the firewall's container, adopted by a console: docs/plans/byoc.md) the
    /// entrypoint runs the proxy itself, so whether it takes connections on its port is the answer.
    pub async fn proxy_status(&self) -> &'static str {
        if let Some(addr) = self.opts.proxy_port {
            return proxy_by_port(addr).await;
        }
        let cmd = Cmd::new("systemctl")
            .args(["is-active", &self.opts.service])
            .timeout(IS_ACTIVE_TIMEOUT);
        let out = self.runner.run(cmd).await.map(|o| o.stdout_str()).unwrap_or_default();
        match out.trim() {
            "active" | "activating" | "reloading" => "active",
            "failed" => "failed",
            _ => "inactive",
        }
    }

    /// One heartbeat; a returned command runs in the background and reports on a beat of its own.
    pub async fn tick(self: Arc<Self>) {
        {
            let Ok(mut i) = self.inner.lock() else { return };
            if i.in_flight || i.next_attempt.is_some_and(|t| Instant::now() < t) {
                return;
            }
            i.in_flight = true;
        }
        let command = self.beat().await;
        if let Ok(mut i) = self.inner.lock() {
            i.in_flight = false;
        }
        if let Some((id, action, payload)) = command {
            let me = self.clone();
            tokio::spawn(async move {
                let result = me.execute(&id, &action, payload).await;
                if let Ok(mut i) = me.inner.lock() {
                    i.pending.push(result);
                }
                me.soon.notify_one();
            });
        }
    }

    async fn execute(&self, id: &str, action: &str, payload: Map<String, Value>) -> CommandResult {
        if SERVICE_ACTIONS.contains(&action) {
            return self.run_service(id, action).await;
        }
        let Some(handler) = self.commands.handler(action) else {
            tracing::info!("[firewall] unknown command {action} ({id})");
            return CommandResult::from_outcome(
                id,
                CommandOutcome::failed("failed", format!("unknown command {action}")),
            );
        };
        tracing::info!("[firewall] {action} (command {id})");
        CommandResult::from_outcome(id, crate::commands::run(handler, action, payload).await)
    }

    async fn run_service(&self, id: &str, action: &str) -> CommandResult {
        tracing::info!("[firewall] {action} {} (command {id})", self.opts.service);
        let cmd = Cmd::new("sudo")
            .args(["systemctl", action, &self.opts.service])
            .timeout(self.opts.action_timeout);
        match self.runner.run(cmd).await {
            Ok(out) if out.success() => {
                let status = self.proxy_status().await;
                let ok = if action == "stop" {
                    status != "active"
                } else {
                    status == "active"
                };
                let message = if ok {
                    String::new()
                } else {
                    format!("service is {status} after {action}")
                };
                CommandResult {
                    command_id: id.into(),
                    ok,
                    status: status.into(),
                    message,
                    data: None,
                }
            }
            other => {
                let message = match other {
                    Ok(out) if !out.stderr.is_empty() => out.stderr_str(),
                    Ok(out) if out.timed_out => "spawnSync /bin/sh ETIMEDOUT".to_string(),
                    Ok(out) => format!(
                        "Command failed: sudo systemctl {action} {} (exit {:?})",
                        self.opts.service, out.code
                    ),
                    Err(e) => e.to_string(),
                };
                let message: String = message.trim().chars().take(500).collect();
                tracing::info!("[firewall] {action} failed: {message}");
                let status = self.proxy_status().await;
                CommandResult {
                    command_id: id.into(),
                    ok: false,
                    status: status.into(),
                    message,
                    data: None,
                }
            }
        }
    }

    async fn beat(&self) -> Option<(String, String, Map<String, Value>)> {
        let results: Vec<CommandResult> = {
            let mut i = self.inner.lock().ok()?;
            i.pending.extend(self.commands.drain_reports());
            // A snapshot, capped: a result that lands while this beat is in flight goes on the next.
            i.pending.iter().take(MAX_RESULTS_PER_BEAT).cloned().collect()
        };
        let mut body = Map::new();
        body.insert("proxy".into(), Value::from(self.proxy_status().await));
        body.insert("agent_version".into(), Value::from(self.opts.agent_version.clone()));
        body.insert(
            "uptime_s".into(),
            Value::from(self.started.elapsed().as_secs_f64().round() as u64),
        );
        body.extend(self.commands.beat_fields());
        if !results.is_empty() {
            body.insert("results".into(), serde_json::to_value(&results).unwrap_or_default());
        }
        let answer = self
            .console
            .post_json(&self.opts.firewall_url, &Value::Object(body), Duration::from_secs(30))
            .await;
        let answer = match answer {
            Ok(a) if (200..300).contains(&a.status) => a,
            Ok(a) => {
                self.fail_with(&format!("HTTP {}", a.status), matches!(a.status, 401 | 403));
                return None;
            }
            Err(e) => {
                // A request error's text names the URL; only the kind of failure is logged.
                let why = match e {
                    cc_client::ClientError::Http(h) => h.without_url().to_string(),
                    other => other.to_string(),
                };
                self.fail(&format!("unreachable ({why})"));
                return None;
            }
        };
        if let Ok(mut i) = self.inner.lock() {
            i.pending.retain(|r| !results.contains(r));
            if i.down {
                tracing::info!("[firewall] control channel back");
                i.down = false;
            }
            i.backoff = Duration::ZERO;
            i.next_attempt = None;
            i.refused_since = None;
        }
        let c = answer.body.get("command")?.as_object()?;
        let id = c.get("id")?.as_str()?.to_string();
        let action = c.get("action")?.as_str()?.to_string();
        let payload = c.get("payload").and_then(Value::as_object).cloned().unwrap_or_default();
        Some((id, action, payload))
    }

    fn fail(&self, reason: &str) {
        self.fail_with(reason, false);
    }

    /// `refused`: the console answered 401 or 403. On an adopted firewall, past [`REFUSED_FOR`] of
    /// nothing else the console does not know it any more (it was removed there): it beats every
    /// [`REFUSED_RETRY`] instead of every minute, and the log says what removes it from this machine.
    /// The first good answer ends it. A firewall ControlClaw created never slows down: a console
    /// that refuses every firewall for a while (its database, a bad deploy) must get them back at
    /// once, for an emergency stop or a code above all.
    fn fail_with(&self, reason: &str, refused: bool) {
        let refused = refused && self.opts.adopted;
        let Ok(mut i) = self.inner.lock() else { return };
        let now = Instant::now();
        if !refused {
            i.refused_since = None;
        } else if i.refused_since.is_none() {
            i.refused_since = Some(now);
        }
        let refused_for = i.refused_for;
        let given_up = i.refused_since.is_some_and(|t| now.duration_since(t) >= refused_for);
        let cap = if given_up {
            REFUSED_RETRY
        } else {
            Duration::from_secs(60)
        };
        if given_up && i.backoff < REFUSED_RETRY {
            tracing::warn!(
                "[firewall] the console has refused this firewall for {} hours ({reason}): it was removed there, or its key changed. Asking again every {} minutes. To take it off this machine: sudo controlclaw uninstall --purge, then, for one installed with install.sh, its install.sh --uninstall --purge.",
                refused_for.as_secs() / 3600,
                REFUSED_RETRY.as_secs() / 60
            );
            i.backoff = REFUSED_RETRY;
        }
        i.backoff = if i.backoff.is_zero() {
            Duration::from_secs(5)
        } else {
            (i.backoff * 2).min(cap)
        };
        i.next_attempt = Some(Instant::now() + i.backoff);
        if !i.down {
            tracing::info!("[firewall] control channel down: {reason}; retrying");
            i.down = true;
        }
    }
}

/// How long the console refuses an adopted firewall before it is taken as removed there: hours, so
/// an outage of the console (which answers 401 when it cannot read its database) is not taken for it.
const REFUSED_FOR: Duration = Duration::from_secs(6 * 60 * 60);
/// How often an adopted firewall the console refuses asks again, after [`REFUSED_FOR`]: half as often
/// as its slowest retry otherwise, and soon enough that a console back after a long outage reaches
/// it within two minutes.
const REFUSED_RETRY: Duration = Duration::from_secs(2 * 60);

/// The proxy where no systemd runs it: `active` when its port takes a connection within 2 s.
pub async fn proxy_by_port(addr: std::net::SocketAddr) -> &'static str {
    match tokio::time::timeout(Duration::from_secs(2), tokio::net::TcpStream::connect(addr)).await {
        Ok(Ok(_)) => "active",
        _ => "inactive",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cc_auth::keys::KeysDir;
    use cc_client::{ConsoleClient, HttpClient};
    use cc_proc::{RecordingRunner, ok};
    use cc_testkit::{BoxKeys, FakeConsole};
    use serde_json::json;

    async fn control(console: &FakeConsole, commands: Commands) -> (tempfile::TempDir, Arc<FirewallControl>) {
        control_as(console, commands, false).await
    }

    async fn control_as(
        console: &FakeConsole,
        commands: Commands,
        adopted: bool,
    ) -> (tempfile::TempDir, Arc<FirewallControl>) {
        let d = tempfile::tempdir().expect("dir");
        BoxKeys::write(&d.path().join("keys"), "fw_1", "fw.example").expect("keys");
        let runner = RecordingRunner::new();
        runner.answer(&["systemctl", "is-active"], ok("active\n"));
        let http = HttpClient::new(true).expect("http");
        let c = FirewallControl::new(
            ControlOptions {
                firewall_url: console.url("/api/vm-agent/firewall"),
                agent_version: "0.1.0".into(),
                service: "controlclaw-mitmproxy".into(),
                action_timeout: Duration::from_secs(5),
                proxy_port: None,
                adopted,
            },
            commands,
            Arc::new(runner),
            ConsoleClient::new(KeysDir::new(d.path().join("keys")), http),
        );
        (d, c)
    }

    fn beats(console: &FakeConsole) -> Vec<Value> {
        console
            .received()
            .into_iter()
            .filter(|r| r.path == "/api/vm-agent/firewall")
            .map(|r| r.body)
            .collect()
    }

    #[tokio::test]
    async fn at_most_twenty_results_a_beat_and_the_rest_on_the_next() {
        let console = FakeConsole::start().await.expect("console");
        let mut commands = Commands::default();
        let once = Mutex::new(true);
        commands.reports(move || {
            let mut first = once.lock().expect("lock");
            if !*first {
                return Vec::new();
            }
            *first = false;
            (0..25)
                .map(|i| CommandResult::from_outcome(&format!("r{i}"), CommandOutcome::done("x")))
                .collect()
        });
        let (_d, c) = control(&console, commands).await;
        c.clone().tick().await;
        c.clone().tick().await;
        let b = beats(&console);
        assert_eq!(b[0]["results"].as_array().map(Vec::len), Some(20));
        assert_eq!(b[1]["results"].as_array().map(Vec::len), Some(5));
        assert_eq!(b[1]["results"][0]["command_id"], json!("r20"));
        c.clone().tick().await;
        assert!(beats(&console)[2].get("results").is_none());
    }

    /// One beat now, whatever the backoff says.
    async fn beat_now(c: &Arc<FirewallControl>) {
        c.inner.lock().expect("lock").next_attempt = None;
        c.clone().tick().await;
    }

    /// As if the console had refused this firewall for longer than [`REFUSED_FOR`] already.
    fn refused_for_hours(c: &Arc<FirewallControl>) {
        c.inner.lock().expect("lock").refused_for = Duration::ZERO;
    }

    #[tokio::test]
    async fn an_adopted_firewall_the_console_keeps_refusing_beats_slower_until_it_answers() {
        let console = FakeConsole::start().await.expect("console");
        console.answer(
            "/api/vm-agent/firewall",
            vec![
                (401, json!({})),
                (403, json!({})),
                (403, json!({})),
                (500, json!({})),
                (401, json!({})),
                (200, json!({"command": null})),
            ],
        );
        let (_d, c) = control_as(&console, Commands::default(), true).await;
        beat_now(&c).await;
        assert!(
            c.inner.lock().expect("lock").refused_since.is_some(),
            "a 401 is a refusal"
        );
        beat_now(&c).await;
        assert!(
            c.inner.lock().expect("lock").backoff <= Duration::from_secs(60),
            "not slow before hours"
        );
        refused_for_hours(&c);
        beat_now(&c).await;
        assert_eq!(
            c.inner.lock().expect("lock").backoff,
            REFUSED_RETRY,
            "403 for hours: slow"
        );
        // A 500 is not a refusal: back to the usual retries.
        beat_now(&c).await;
        assert!(c.inner.lock().expect("lock").refused_since.is_none());
        assert!(c.inner.lock().expect("lock").backoff <= Duration::from_secs(60));
        refused_for_hours(&c);
        beat_now(&c).await;
        assert_eq!(c.inner.lock().expect("lock").backoff, REFUSED_RETRY);
        // The first good answer ends it at once.
        beat_now(&c).await;
        let i = c.inner.lock().expect("lock");
        assert!(i.refused_since.is_none() && i.backoff.is_zero() && i.next_attempt.is_none());
        assert_eq!(beats(&console).len(), 6);
    }

    #[tokio::test]
    async fn a_firewall_controlclaw_created_never_slows_down_whatever_the_console_answers() {
        let console = FakeConsole::start().await.expect("console");
        console.answer(
            "/api/vm-agent/firewall",
            vec![(401, json!({})), (401, json!({})), (403, json!({}))],
        );
        let (_d, c) = control_as(&console, Commands::default(), false).await;
        beat_now(&c).await;
        assert!(c.inner.lock().expect("lock").refused_since.is_none());
        c.inner.lock().expect("lock").backoff = Duration::from_secs(40);
        beat_now(&c).await;
        beat_now(&c).await;
        assert_eq!(
            c.inner.lock().expect("lock").backoff,
            Duration::from_secs(60),
            "its minute, as before"
        );
    }

    #[tokio::test]
    async fn a_failed_beat_keeps_its_results_and_backs_off() {
        let console = FakeConsole::start().await.expect("console");
        console.answer(
            "/api/vm-agent/firewall",
            vec![(500, json!({})), (200, json!({"command": null}))],
        );
        let mut commands = Commands::default();
        let once = Mutex::new(true);
        commands.reports(move || {
            let mut first = once.lock().expect("lock");
            if !std::mem::replace(&mut *first, false) {
                return Vec::new();
            }
            vec![CommandResult::from_outcome("r1", CommandOutcome::done("x"))]
        });
        let (_d, c) = control(&console, commands).await;
        c.clone().tick().await;
        // Inside the 5 s backoff: no beat at all.
        c.clone().tick().await;
        assert_eq!(beats(&console).len(), 1);
        if let Ok(mut i) = c.inner.lock() {
            i.next_attempt = None;
        }
        c.clone().tick().await;
        let b = beats(&console);
        assert_eq!(b.len(), 2);
        assert_eq!(b[1]["results"][0]["command_id"], json!("r1"));
    }

    #[tokio::test]
    async fn with_no_systemd_the_proxy_is_its_port() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = l.local_addr().expect("addr");
        assert_eq!(proxy_by_port(addr).await, "active");
        drop(l);
        assert_eq!(proxy_by_port(addr).await, "inactive");
    }
}
