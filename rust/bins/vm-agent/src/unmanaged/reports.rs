//! An adopted agent's reports to its console (`console` in the config file, docs/plans/byoc.md):
//! the tools and runs ledger and the CPU, memory and disk samples a created agent sends, signed with
//! the agent's own key under its `agent_id`. OpenClaw's approvals already go to the firewall's gate
//! (`start_approvals`), which hands them to its console.
//!
//! The update request is here too: `GET /update[?version=]` asks this machine's `controlclaw-update` unit
//! (installed by `controlclaw connect --console`) to update the agent and OpenClaw, through a file
//! in the agent's state folder. The unit answers in another file, shown on `/status`.

use std::path::Path;
use std::sync::Arc;

use serde_json::{Value, json};

use super::Unmanaged;
use crate::app::App;
use crate::platform::{audit, common, cpu, health_summary, metrics};

pub const UPDATE_REQUEST: &str = "update-request.json";
pub const UPDATE_RESULT: &str = "update-result.json";
/// Written by the host's unit when it is installed.
pub const UPDATER_MARKER: &str = "updater.json";
/// Where `controlclaw connect --console` records the release of the vm-agent installed here (the
/// CLI's `AGENT_VERSION_MARK`). Without it the update unit refuses: "release is not known".
pub const RELEASE_MARK: &str = "/etc/controlclaw/vm-agent.version";

/// Whether `mark` names a release (`major.minor.patch`), as the update unit reads it.
pub fn release_recorded(mark: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(mark) else {
        return false;
    };
    let parts: Vec<&str> = text.trim().split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 6 && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Write the files the box token and the console's address are read from (`vm_id`,
/// `config_api_url`), in the agent's state folder, when the agent was adopted.
pub fn prepare(state: &Path, file: &super::config::AgentFile) {
    let (Some(origin), Some(id)) = (file.console_origin(), file.agent_id.clone()) else {
        return;
    };
    for (name, text) in [
        ("vm_id", id),
        ("config_api_url", format!("{origin}/api/vm-agent/config")),
    ] {
        if let Err(e) = cc_store::write_file(&state.join(name), text.as_bytes(), 0o600) {
            tracing::error!("[unmanaged] {name}: {e}");
        }
    }
}

/// The ledger and the samples, once the agent listens.
pub fn start(app: &Arc<App>, um: &Arc<Unmanaged>, gw: &Arc<super::cli_gateway::CliGateway>) {
    let Some(base) = um.file.console_origin() else { return };
    tracing::info!("[unmanaged] adopted: reports go to {base}");
    start_metrics(app, um, base.clone());
    start_audit(app, gw, base);
}

fn start_metrics(app: &Arc<App>, um: &Arc<Unmanaged>, base: String) {
    let post = metrics::activity_post(base, app.keys.clone(), app.http.clone());
    let (a, u) = (Arc::downgrade(app), Arc::downgrade(um));
    let (b, w) = (Arc::downgrade(app), Arc::downgrade(um));
    let read = metrics::Readers {
        disk: Box::new(|| {
            Box::pin(async {
                tokio::task::spawn_blocking(|| health_summary::disk_of(&health_summary::disk_paths()))
                    .await
                    .ok()
                    .flatten()
            })
        }),
        mem_pct: Box::new(|| health_summary::total_mem().and_then(health_summary::memory_used_pct)),
        load1: Box::new(health_summary::load1),
        openclaw_state: Box::new(move || {
            let (a, u) = (a.clone(), u.clone());
            Box::pin(async move {
                let (app, um) = (a.upgrade()?, u.upgrade()?);
                Some(super::state(&app, &um).await.0.to_string())
            })
        }),
        channels: Box::new(move || {
            let (b, w) = (b.clone(), w.clone());
            Box::pin(async move {
                let _ = w.upgrade()?;
                let channels = b.upgrade()?.contracts.platform.get()?.channels.get().cloned()?;
                channels.channel_states().await.ok().flatten()
            })
        }),
    };
    let sampler = Arc::new(metrics::MetricSampler::new(
        cpu::CpuSampler::proc_stat(),
        read,
        post,
        Some(um.state_dir.join("channels-seen.json")),
        metrics::METRIC_QUEUE_MAX,
    ));
    sampler.prime();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(metrics::METRIC_SAMPLE);
        every.tick().await;
        loop {
            every.tick().await;
            sampler.tick().await;
        }
    });
}

fn start_audit(app: &Arc<App>, gw: &Arc<super::cli_gateway::CliGateway>, base: String) {
    let g = Arc::downgrade(gw);
    let shipper = Arc::new(audit::AuditShipper::new(audit::AuditOptions {
        connected: Box::new(move || g.upgrade().is_some_and(|g| g.up())),
        call: audit::ledger_call(common::Deps::of(app)),
        cursor_path: app.config.state_dir.join("audit.cursor"),
        post: audit::activity_post_json(base, app.keys.clone(), app.http.clone()),
        on_events: Box::new(|_| {}),
        // OpenClaw's session files are its own, here or in a container: the records go as the
        // ledger gives them.
        enrich: Box::new(|records, _| Box::pin(async move { records })),
        log: Box::new(|l| tracing::info!("{l}")),
    }));
    tokio::spawn(async move {
        let mut every = tokio::time::interval(std::time::Duration::from_secs(5));
        every.tick().await;
        loop {
            every.tick().await;
            let s = shipper.clone();
            if tokio::spawn(async move { s.tick().await }).await.is_err() {
                tracing::error!("[audit] tick failed");
            }
        }
    });
}

fn now_s() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// `GET /update[?version=]`: ask the host's unit, when there is one. Without `version` the unit is
/// asked for `latest`, which it refuses: the console names the release.
pub fn request_update(state: &Path, body: &Value) -> (u16, Value) {
    if !state.join(UPDATER_MARKER).exists() {
        return (
            409,
            json!({"ok": false, "error": "This machine has no update unit: run sudo controlclaw connect --console <the console's address> on it (the agent's page shows the command), or update it by hand."}),
        );
    }
    let version = body.get("version").and_then(Value::as_str).unwrap_or("latest").trim();
    if version.is_empty()
        || version.len() > 40
        || !version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
    {
        return (
            400,
            json!({"ok": false, "error": "version: a release version, or latest"}),
        );
    }
    let _ = std::fs::remove_file(state.join(UPDATE_RESULT));
    let request = json!({"version": version, "requested_at": now_s()});
    match cc_store::write_file(&state.join(UPDATE_REQUEST), request.to_string().as_bytes(), 0o644) {
        Ok(()) => (200, json!({"ok": true, "status": "running", "version": version})),
        Err(e) => (
            500,
            json!({"ok": false, "error": format!("The request could not be written: {e}")}),
        ),
    }
}

/// The host unit's last answer, for `/status`.
pub fn last_update(state: &Path) -> Value {
    std::fs::read_to_string(state.join(UPDATE_RESULT))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .map_or(Value::Null, |v| {
            json!({
                "version": v.get("version").cloned().unwrap_or(Value::Null),
                "ok": v.get("ok").and_then(Value::as_bool).unwrap_or(false),
                "message": v.get("message").and_then(Value::as_str).map(|m| m.chars().take(300).collect::<String>()),
                "at": v.get("at").cloned().unwrap_or(Value::Null),
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_update_needs_the_unit_and_a_plain_version() {
        let dir = tempfile::tempdir().expect("dir");
        let (refused, why) = request_update(dir.path(), &json!({}));
        assert_eq!(refused, 409);
        // The command that sets the unit up, named (F1): connect again alone does not.
        assert!(
            why["error"]
                .as_str()
                .is_some_and(|e| e.contains("controlclaw connect --console")),
            "{why}"
        );
        std::fs::write(dir.path().join(UPDATER_MARKER), "{}").expect("marker");
        assert_eq!(request_update(dir.path(), &json!({"version": "1; rm"})).0, 400);
        let (status, body) = request_update(dir.path(), &json!({}));
        assert_eq!(status, 200, "{body}");
        let req: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join(UPDATE_REQUEST)).expect("req"))
            .expect("json");
        assert_eq!(req["version"], "latest");
        assert_eq!(last_update(dir.path()), Value::Null);
        std::fs::write(
            dir.path().join(UPDATE_RESULT),
            r#"{"version":"1.2.0","ok":true,"message":"done","at":5}"#,
        )
        .expect("result");
        assert_eq!(last_update(dir.path())["ok"], true);
    }

    #[test]
    fn the_files_for_the_box_token_are_written_only_when_adopted() {
        let dir = tempfile::tempdir().expect("dir");
        let mut f = super::super::config::AgentFile {
            mode: "unmanaged".into(),
            agent_id: Some("vm_a1".into()),
            ..Default::default()
        };
        prepare(dir.path(), &f);
        assert!(!dir.path().join("vm_id").exists());
        f.console = Some(super::super::config::Console {
            url: "https://console.example/".into(),
        });
        prepare(dir.path(), &f);
        assert_eq!(std::fs::read_to_string(dir.path().join("vm_id")).expect("id"), "vm_a1");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("config_api_url")).expect("url"),
            "https://console.example/api/vm-agent/config"
        );
    }
}
