//! Start, stop, restart and status of the OpenClaw unit (`packages/vm-agent/src/routes/openclaw.ts`),
//! and the console's template poke (index.ts).

use std::sync::Arc;
use std::time::Duration;

use cc_http::{Router, json};
use cc_proc::{Cmd, Runner};
use hyper::Method;
use serde_json::{Value, json as j};

use std::sync::LazyLock;

use regex::Regex;

use super::state::{is_active, run_state};
use crate::app::App;
use crate::stages;

const EXEC_TIMEOUT: Duration = Duration::from_secs(5);
/// `SERVICE_ACTION_MS` in `budgets.ts`.
const ACTION_TIMEOUT: Duration = Duration::from_secs(90);

/// `runStatusSummary`: the last lines of `systemctl status`, or what it printed before failing.
async fn status_summary(runner: &dyn Runner, service: &str) -> String {
    let cmd = Cmd::new("systemctl")
        .args(["status", service, "--no-pager", "-n", "5"])
        .timeout(EXEC_TIMEOUT);
    match runner.run(cmd).await {
        Ok(out) if out.success() || !out.stdout.is_empty() => out.stdout_str().trim().to_string(),
        _ => "status unavailable".to_string(),
    }
}

/// One start, stop or restart of the unit at a time, whoever asks (the console, the watchdog, a
/// heal, the emergency stop): Node ran them one after another on its one thread.
pub static UNIT_ACTIONS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// `runActionAsync`: `sudo -n systemctl <action> <service>`; the error is the failure's first line.
/// Noted first (`stop_mark.rs`): a stop is on purpose, a start or a restart clears that.
pub async fn run_action(runner: &dyn Runner, action: &str, service: &str) -> Result<(), String> {
    super::stop_mark::STOP_MARK.note(action, None);
    let _one = UNIT_ACTIONS.lock().await;
    systemctl(runner, action, service).await
}

/// [`super::common::OfflineRun`] on a managed box: this agent's own short stop (the watchdog leaves
/// it alone), the writes, the unit started again, all in one unit action. The mark is set inside
/// that action, and a Stop asked for meanwhile (noted while it waits for its turn) is left standing.
///
/// It runs in a task of its own: the caller is an HTTP route, and a caller that stops waiting (the
/// firewall's call timed out) drops its future. Dropped between the stop and the start, OpenClaw
/// stayed stopped (T-famfix: Reconnect ChatGPT, 2026-12-09). The task always gets to the start.
pub async fn offline_writes(
    deps: &super::common::Deps,
    service: &str,
    bin: &str,
    writes: Vec<super::common::CliWrite>,
) -> Result<super::common::Offline, String> {
    offline_writes_marked(&super::stop_mark::STOP_MARK, deps, service, bin, writes).await
}

/// [`offline_writes`] with the stop mark given (a test's own).
async fn offline_writes_marked(
    mark: &'static super::stop_mark::StopMark,
    deps: &super::common::Deps,
    service: &str,
    bin: &str,
    writes: Vec<super::common::CliWrite>,
) -> Result<super::common::Offline, String> {
    let (deps, service, bin) = (deps.clone(), service.to_string(), bin.to_string());
    tokio::spawn(async move { offline_writes_now(mark, &deps, &service, &bin, writes).await })
        .await
        .map_err(|e| format!("Saving the model credentials to OpenClaw failed: {e}"))?
}

/// How long [`offline_writes_now`] waits for the unit to be active after its start.
const ACTIVE_WAIT: Duration = Duration::from_secs(20);

async fn offline_writes_now(
    mark: &super::stop_mark::StopMark,
    deps: &super::common::Deps,
    service: &str,
    bin: &str,
    writes: Vec<super::common::CliWrite>,
) -> Result<super::common::Offline, String> {
    let runner = deps.runner.as_ref();
    let _one = UNIT_ACTIONS.lock().await;
    // A stop someone made that has not ended stands, whatever the unit says now: a person's Stop is
    // noted before it waits for this lock, so the unit can still be running (T-famfix review). The
    // writes are made, OpenClaw is not started again, and noting our own stop would overwrite theirs.
    // A mark from before the unit's current start (OpenClaw started outside this agent since, or a
    // mark file that cannot be read) says nothing any more, as the watchdog reads it.
    let now = super::time::now_ms();
    if let Some(active_for) = super::health_summary::openclaw_active_for(deps).await {
        mark.forget(active_for, now);
    }
    let stopped_before = mark.stopped_on_purpose(now);
    let own = if stopped_before {
        None
    } else {
        mark.note_own_for(super::stop_mark::OWN_WRITE_STOP_MS)
    };
    if let Err(e) = systemctl(runner, "stop", service).await {
        if mark.clear_own(own) {
            let _ = systemctl(runner, "start", service).await;
        }
        return Err(format!("OpenClaw did not stop to save it: {e}"));
    }
    // Every write that was asked for is made: skipping one would start OpenClaw with part of its
    // credentials. Each is bounded by its own timeout (45 s), and there is one per credential.
    let mut results = Vec::new();
    for w in writes {
        results.push(deps.exec_write(bin, &w).await);
    }
    // Left stopped because someone stopped it on purpose: what was asked for, said as such.
    let mut left_stopped = false;
    let started = if stopped_before {
        tracing::info!("[llm] credentials written; OpenClaw was stopped on purpose and stays stopped");
        left_stopped = true;
        Ok(())
    } else if mark.clear_own(own) {
        // On failure the mark is cleared all the same: the watchdog starts it.
        match systemctl(runner, "start", service).await {
            Ok(()) => wait_active(runner, service, ACTIVE_WAIT).await,
            Err(e) => Err(e),
        }
    } else {
        tracing::info!("[llm] credentials written; OpenClaw was stopped meanwhile and stays stopped");
        left_stopped = true;
        Ok(())
    };
    if let Err(e) = &started {
        tracing::error!("[llm] OpenClaw did not start again after the credential writes: {e}");
    }
    Ok(super::common::Offline {
        results,
        started,
        left_stopped,
    })
}

/// The unit is `active` (or still `activating`: a slow start is a start) within `within`, or what
/// it is instead.
async fn wait_active(runner: &dyn Runner, service: &str, within: Duration) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + within;
    loop {
        let state = is_active(runner, service).await;
        if state == "active" {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            if state == "activating" {
                return Ok(());
            }
            return Err(format!(
                "OpenClaw is {state} after the model change. Restart the agent."
            ));
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

async fn systemctl(runner: &dyn Runner, action: &str, service: &str) -> Result<(), String> {
    let cmd = Cmd::sudo("systemctl").args([action, service]).timeout(ACTION_TIMEOUT);
    match runner.run(cmd).await {
        Ok(out) if out.success() => Ok(()),
        Ok(out) => Err(exec_failure_line(
            &out.stderr_str(),
            &out.stdout_str(),
            if out.timed_out { "timed out" } else { "Command failed" },
        )),
        Err(e) => Err(exec_failure_line("", "", &e.to_string())),
    }
}

static ANSI: LazyLock<Regex> = LazyLock::new(|| Regex::new("\x1b\\[[0-9;]*m").expect("regex"));

/// `execFailureLine` (exec.ts): the last non-empty line of stderr, else stdout, else the error
/// message, ANSI colours stripped; "command failed" when there is none.
pub fn exec_failure_line(stderr: &str, stdout: &str, message: &str) -> String {
    let text = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        message
    };
    let clean = ANSI.replace_all(text, "");
    clean
        .trim()
        .split('\n')
        .rfind(|l| !l.trim().is_empty())
        .unwrap_or("command failed")
        .to_string()
}

/// `POST /templates/poke`: the console has a preview or an apply waiting. Carries nothing; the
/// agent asks the console itself.
pub fn register_poke(router: &mut Router, app: &Arc<App>) {
    let app = app.clone();
    router.exact(stages::CONSOLE, Method::POST, "/templates/poke", move |_, _| {
        let app = app.clone();
        async move {
            if let Some(poke) = app
                .contracts
                .platform
                .get()
                .and_then(|p| p.templates_poke.get().cloned())
            {
                poke();
            }
            cc_http::send_json(202, &j!({ "ok": true }))
        }
    });
}

pub fn register(router: &mut Router, app: &Arc<App>) {
    for action in ["start", "stop", "restart"] {
        let app = app.clone();
        let path: &'static str = match action {
            "start" => "/start",
            "stop" => "/stop",
            _ => "/restart",
        };
        router.exact(stages::CONSOLE, Method::POST, path, move |_, _| {
            let app = app.clone();
            async move {
                // Leave a meeting first (index.ts), through W8's `MeetingControl`. Never a reason not to stop.
                if action != "start"
                    && let Some(meeting) = app.contracts.meeting.get()
                    && meeting.stop().await.is_err()
                {
                    tracing::error!("[meetings] cleanup incomplete during {action}");
                }
                let service = app.config.service.clone();
                let result = run_action(app.runner.as_ref(), action, &service).await;
                let status = is_active(app.runner.as_ref(), &service).await;
                let summary = status_summary(app.runner.as_ref(), &service).await;
                let ok = result.is_ok();
                json(
                    if ok { 200 } else { 500 },
                    &j!({
                        "ok": ok,
                        "action": action,
                        "active": status == "active",
                        "status": status,
                        "message": match result { Ok(()) => summary, Err(e) => e },
                    }),
                )
            }
        });
    }
    let app = app.clone();
    router.exact(stages::CONSOLE, Method::GET, "/status", move |_, _| {
        let app = app.clone();
        async move {
            let service = app.config.service.clone();
            let runner = app.runner.as_ref();
            let (status, summary) = tokio::join!(is_active(runner, &service), status_summary(runner, &service));
            // A brain passes no gateway (`gbrain.ts`); its state is the unit's.
            let connected = if super::is_brain(&app) {
                None
            } else {
                app.contracts.openclaw.get().map(|o| o.client.connected())
            };
            let state = run_state(runner, &service, &status, connected).await;
            let mut body = serde_json::Map::new();
            body.insert("ok".into(), j!(true));
            body.insert("action".into(), j!("status"));
            body.insert("active".into(), j!(status == "active"));
            body.insert("status".into(), j!(status));
            body.insert("state".into(), j!(state));
            if let Some(c) = connected {
                body.insert("gateway".into(), j!(c));
            }
            body.insert("message".into(), j!(summary));
            let fingerprint = super::doctor::status(std::path::Path::new(super::doctor::DOCTOR_KEY_FILE));
            body.insert(
                "software".into(),
                super::box_software(&app, Some(fingerprint.as_deref())),
            );
            body.insert("doctor".into(), j!({ "fingerprint": fingerprint }));
            // A count, not the detail (`drive.summary()`); not on a brain.
            if !super::is_brain(&app)
                && let Some(drive) = app.contracts.box_setup.get().and_then(|b| b.drive_summary())
            {
                body.insert("drive".into(), drive);
            }
            json(200, &Value::Object(body))
        }
    });
}

#[cfg(test)]
mod tests {
    use super::exec_failure_line;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    /// Answers everything, slowly for the credential write: the firewall's call ends while it runs.
    struct SlowWrite(Mutex<Vec<String>>);

    #[async_trait::async_trait]
    impl cc_proc::Runner for SlowWrite {
        async fn run(&self, cmd: cc_proc::Cmd) -> Result<cc_proc::Output, cc_proc::RunError> {
            let line = format!("{} {}", cmd.program, cmd.args.join(" "));
            self.0.lock().expect("calls").push(line.clone());
            if line.contains("paste-token") {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            Ok(cc_proc::ok(if line.contains("is-active") { "active\n" } else { "" }))
        }
    }

    /// T-famfix: the firewall's 25 s call ended between the stop and the start, the route's future
    /// was dropped, and OpenClaw stayed stopped. The writes and the start now finish regardless.
    #[tokio::test]
    async fn a_caller_that_stops_waiting_still_gets_openclaw_started_again() {
        // A mark of its own: the process's is shared with tests running beside this one.
        let dir = tempfile::tempdir().expect("tempdir");
        let mark: &'static super::super::stop_mark::StopMark = Box::leak(Box::new(
            super::super::stop_mark::StopMark::new(dir.path().join("openclaw-stopped")),
        ));
        let runner = Arc::new(SlowWrite(Mutex::new(Vec::new())));
        let deps = crate::platform::common::Deps {
            writer: Arc::new(|| None),
            runner: runner.clone(),
            home: std::path::PathBuf::from("/tmp"),
            restart: Arc::new(|| Box::pin(async { Ok(()) })),
            log: Arc::new(|_| {}),
            bin: "openclaw".into(),
            unit_down: None,
            offline: crate::platform::common::no_offline(),
        };
        let write = crate::platform::common::CliWrite::new(
            &["models", "auth", "paste-token", "--provider", "openai"],
            Some("tok\n".into()),
            Duration::from_secs(45),
        );
        let gave_up = tokio::time::timeout(
            Duration::from_millis(50),
            super::offline_writes_marked(mark, &deps, "openclaw", "openclaw", vec![write]),
        )
        .await;
        assert!(gave_up.is_err(), "the caller stopped waiting");
        let started = |calls: &[String]| calls.iter().any(|c| c.contains("is-active openclaw"));
        for _ in 0..100 {
            if started(&runner.0.lock().expect("calls")) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let calls = runner.0.lock().expect("calls").clone();
        let unit: Vec<&String> = calls.iter().filter(|c| c.contains("systemctl")).collect();
        assert!(unit.iter().any(|c| c.ends_with("stop openclaw")), "{calls:?}");
        assert!(unit.iter().any(|c| c.ends_with("start openclaw")), "{calls:?}");
        assert!(
            calls.iter().any(|c| c.contains("is-active openclaw")),
            "waited for it to run: {calls:?}"
        );
        assert!(!mark.stopped_on_purpose(super::super::time::now_ms()));
    }

    #[test]
    fn the_last_line_of_the_failure_without_colours() {
        assert_eq!(
            exec_failure_line("Job failed.\n\x1b[31mSee journalctl\x1b[0m\n\n", "", "x"),
            "See journalctl"
        );
        assert_eq!(exec_failure_line("", "out line\n", "x"), "out line");
        assert_eq!(
            exec_failure_line("", "", "Command failed: sudo"),
            "Command failed: sudo"
        );
        assert_eq!(exec_failure_line("  \n ", "", "x"), "command failed");
    }

    /// Answers everything; runs `during` while the credential write is under way.
    struct Hooked {
        calls: Mutex<Vec<String>>,
        during: Mutex<Option<Box<dyn FnOnce() + Send>>>,
        /// The unit, as systemctl would say: stop and start move it.
        active: Mutex<bool>,
        /// How long ago (ms) the unit last started, for `systemctl show`; None says nothing.
        started_ago_ms: Mutex<Option<f64>>,
    }

    impl Hooked {
        fn new(active: bool, during: Option<Box<dyn FnOnce() + Send>>) -> Arc<Self> {
            Arc::new(Self {
                calls: Mutex::new(Vec::new()),
                during: Mutex::new(during),
                active: Mutex::new(active),
                started_ago_ms: Mutex::new(None),
            })
        }
    }

    #[async_trait::async_trait]
    impl cc_proc::Runner for Hooked {
        async fn run(&self, cmd: cc_proc::Cmd) -> Result<cc_proc::Output, cc_proc::RunError> {
            let line = format!("{} {}", cmd.program, cmd.args.join(" "));
            self.calls.lock().expect("calls").push(line.clone());
            if line.contains("paste-token") {
                let f = self.during.lock().expect("during").take();
                if let Some(f) = f {
                    f();
                }
            }
            if line.contains("systemctl stop") {
                *self.active.lock().expect("active") = false;
            }
            if line.contains("systemctl start") {
                *self.active.lock().expect("active") = true;
            }
            let active = *self.active.lock().expect("active");
            if line.contains("systemctl show") {
                let ago = *self.started_ago_ms.lock().expect("ago");
                let t = rustix::time::clock_gettime(rustix::time::ClockId::Monotonic);
                let now_us = t.tv_sec as f64 * 1e6 + (t.tv_nsec / 1000) as f64;
                let out = match (active, ago) {
                    (true, Some(ms)) => format!(
                        "LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nActiveEnterTimestampMonotonic={}\nInactiveEnterTimestampMonotonic=0\n",
                        (now_us - ms * 1000.0) as u64
                    ),
                    _ => String::new(),
                };
                return Ok(cc_proc::ok(&out));
            }
            Ok(cc_proc::ok(if line.contains("is-active") {
                if active { "active\n" } else { "inactive\n" }
            } else {
                ""
            }))
        }
    }

    fn hooked_deps(runner: Arc<Hooked>) -> crate::platform::common::Deps {
        crate::platform::common::Deps {
            writer: Arc::new(|| None),
            runner,
            home: std::path::PathBuf::from("/tmp"),
            restart: Arc::new(|| Box::pin(async { Ok(()) })),
            log: Arc::new(|_| {}),
            bin: "openclaw".into(),
            unit_down: None,
            offline: crate::platform::common::no_offline(),
        }
    }

    fn own_mark() -> (&'static super::super::stop_mark::StopMark, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let mark = Box::leak(Box::new(super::super::stop_mark::StopMark::new(
            dir.path().join("openclaw-stopped"),
        )));
        (mark, dir)
    }

    fn paste() -> crate::platform::common::CliWrite {
        crate::platform::common::CliWrite::new(
            &["models", "auth", "paste-token", "--provider", "openai"],
            Some("tok\n".into()),
            Duration::from_secs(45),
        )
    }

    /// A person's Stop that got the unit lock before the model change's writes: the writes are made,
    /// their Stop stands, and OpenClaw is not started.
    #[tokio::test]
    async fn a_stop_made_before_the_writes_stands() {
        let (mark, _dir) = own_mark();
        mark.note("stop", None);
        // Their Stop went through: the unit is down.
        let runner = Hooked::new(false, None);
        let out = super::offline_writes_marked(
            mark,
            &hooked_deps(runner.clone()),
            "openclaw",
            "openclaw",
            vec![paste()],
        )
        .await
        .expect("ran");
        assert!(out.results[0].is_ok(), "the credential is written");
        assert!(
            out.started.is_ok() && out.left_stopped,
            "left stopped on purpose, not a failed restart"
        );
        let calls = runner.calls.lock().expect("calls").clone();
        assert!(!calls.iter().any(|c| c.ends_with("start openclaw")), "{calls:?}");
        assert!(
            mark.stopped_on_purpose(super::super::time::now_ms() + super::super::stop_mark::OWN_STOP_MS * 2),
            "their Stop, with no end"
        );
    }

    /// A Stop pressed while the writes run: OpenClaw is not started afterwards.
    #[tokio::test]
    async fn a_stop_made_during_the_writes_stands() {
        let (mark, _dir) = own_mark();
        let runner = Hooked::new(true, Some(Box::new(move || mark.note("stop", None))));
        let out = super::offline_writes_marked(
            mark,
            &hooked_deps(runner.clone()),
            "openclaw",
            "openclaw",
            vec![paste()],
        )
        .await
        .expect("ran");
        assert!(out.started.is_ok());
        let calls = runner.calls.lock().expect("calls").clone();
        assert!(!calls.iter().any(|c| c.ends_with("start openclaw")), "{calls:?}");
        assert!(mark.stopped_on_purpose(super::super::time::now_ms()));
    }

    /// A mark from before the unit's current start (OpenClaw started outside this agent since): not
    /// a Stop that stands. The model change stops OpenClaw, writes, and starts it again.
    #[tokio::test]
    async fn a_stale_stop_mark_on_a_running_unit_does_not_leave_it_stopped() {
        let (mark, dir) = own_mark();
        // Noted ten minutes ago; the unit started one minute ago.
        let at = super::super::time::now_ms() - 10 * 60_000;
        std::fs::write(
            dir.path().join("openclaw-stopped"),
            format!("{{\"at\":{at},\"until\":null}}\n"),
        )
        .expect("mark");
        assert!(mark.stopped_on_purpose(super::super::time::now_ms()));
        let runner = Hooked::new(true, None);
        *runner.started_ago_ms.lock().expect("ago") = Some(60_000.0);
        let out = super::offline_writes_marked(
            mark,
            &hooked_deps(runner.clone()),
            "openclaw",
            "openclaw",
            vec![paste()],
        )
        .await
        .expect("ran");
        assert!(out.started.is_ok());
        assert!(!out.left_stopped);
        let calls = runner.calls.lock().expect("calls").clone();
        assert!(calls.iter().any(|c| c.ends_with("start openclaw")), "{calls:?}");
        assert!(*runner.active.lock().expect("active"));
        assert!(!mark.stopped_on_purpose(super::super::time::now_ms()));
    }

    /// A person's Stop is noted before it waits for the unit lock: the write task can hold the lock
    /// with their mark set and the unit still running. Their Stop stands: OpenClaw is not started,
    /// their mark is not overwritten, and the result says it was left stopped, not restarted.
    #[tokio::test]
    async fn a_stop_noted_while_the_unit_still_runs_stands() {
        let (mark, _dir) = own_mark();
        let runner = Hooked::new(true, None);
        // Running for an hour; the person's Stop is noted now, while the write task holds the lock.
        *runner.started_ago_ms.lock().expect("ago") = Some(3_600_000.0);
        let lock = super::UNIT_ACTIONS.lock().await;
        let deps = hooked_deps(runner.clone());
        let task = tokio::spawn(async move {
            super::offline_writes_marked(mark, &deps, "openclaw", "openclaw", vec![paste()]).await
        });
        mark.note("stop", None);
        drop(lock);
        let out = task.await.expect("joined").expect("ran");
        assert!(out.results[0].is_ok(), "the credential is written");
        assert!(out.left_stopped);
        let calls = runner.calls.lock().expect("calls").clone();
        assert!(!calls.iter().any(|c| c.ends_with("start openclaw")), "{calls:?}");
        assert!(
            mark.stopped_on_purpose(super::super::time::now_ms() + super::super::stop_mark::OWN_STOP_MS * 2),
            "their Stop, with no end"
        );
    }
}
