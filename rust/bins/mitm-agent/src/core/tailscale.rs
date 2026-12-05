//! Putting an agent box on the owner's own Tailscale network (`tailscale.ts`,
//! `tailscale-store.ts`). Confirmed with a code; the auth key rides one command to the box and is
//! never stored. The store says which boxes may reach `*.tailscale.com` through the proxy.
//!
//! Remote access on a self-hosted console (apps/saas/docs/features/tailscale.md): `serve` joins a
//! box with Tailscale Serve for its pages and never Tailscale SSH, and `self` puts this firewall
//! itself on the tailnet the same way, through the local root helper. No shell on a firewall.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cc_proc::{Cmd, Runner};

use serde_json::{Map, Value, json};

use super::agent_client::{AgentClient, AgentTarget};
use super::consent::iso;
use super::kit::{CHANNELS_UNREADABLE, Kit, awaiting, fail, obj, ok, text};
use super::now_ms;
use crate::commands::CommandOutcome;
use crate::contracts::{CodeAsk, CodeCheck};

const SCOPE_PREFIX: &str = "tailscale:";

/// A Serve join, or this firewall's own join, where Serve is not on: refused. A leave always goes
/// through, so a box can be taken off whatever changed since.
fn serve_refusal(p: &Proposal, allowed: bool) -> Option<&'static str> {
    (p.join && (p.serve || p.self_join) && !allowed).then_some(SERVE_OFF)
}

/// This firewall's own tailnet name in the store, only while Serve answered for its pages.
fn own_name_in(st: &Map<String, Value>) -> Option<String> {
    st.get("self")
        .filter(|s| s.get("serve") == Some(&Value::Bool(true)))
        .and_then(|s| s.get("node"))
        .and_then(|n| n.get("name"))
        .and_then(Value::as_str)
        .filter(|n| tailnet_name(n))
        .map(str::to_string)
}

/// Why a Serve join or this firewall's own join is refused here.
const SERVE_OFF: &str = "Tailscale Serve is not on for this firewall. It is only for a self-hosted console's own Docker boxes.";

pub type OnChanged = Arc<dyn Fn() -> cc_http::BoxFuture<Result<(), String>> + Send + Sync>;

#[derive(Debug, Clone, PartialEq)]
struct Proposal {
    change_id: String,
    join: bool,
    ssh: bool,
    vm_id: String,
    name: String,
    hostname: String,
    tailnet_hostname: String,
    auth_key: Option<String>,
    /// Tailscale Serve for the box's pages (Remote access), never with SSH.
    serve: bool,
    /// This firewall itself joins or leaves (Remote access), with Serve and no SSH.
    self_join: bool,
    /// The console's own `ts.net` origin, for the box's links back to it.
    console_origin: Option<String>,
}

const HELPER: &str = "/usr/local/bin/cc-tailscale";
const UP_TIMEOUT: Duration = Duration::from_secs(120);
const CLI_TIMEOUT: Duration = Duration::from_secs(20);

/// A MagicDNS name: lowercase labels, at least `<node>.<tailnet>.ts.net`.
pub fn tailnet_name(n: &str) -> bool {
    let Some(head) = n.strip_suffix(".ts.net") else {
        return false;
    };
    let labels: Vec<&str> = head.split('.').collect();
    labels.len() >= 2
        && labels.iter().all(|l| {
            let b = l.as_bytes();
            (1..=63).contains(&b.len())
                && b.iter()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
                && b[0] != b'-'
                && b[b.len() - 1] != b'-'
        })
}

/// `serve_hosts` on the store's `agents`: agents whose Serve answers, by their tailnet name, under
/// this firewall's tailnet when it has one; a name two agents report is nobody's.
fn pick_serve_hosts(agents: &Map<String, Value>, own: Option<&str>) -> Vec<(String, String)> {
    let suffix = own.and_then(|n| n.split_once('.').map(|(_, s)| s.to_string()));
    let mut out: Vec<(String, String)> = agents
        .iter()
        .filter(|(_, x)| x.get("serve") == Some(&Value::Bool(true)))
        .filter_map(|(vm, x)| {
            let n = x.get("node")?.get("name")?.as_str()?.to_lowercase();
            tailnet_name(&n).then_some((vm.clone(), n))
        })
        .filter(|(_, n)| {
            suffix
                .as_deref()
                .is_none_or(|s| n.split_once('.').map(|(_, t)| t) == Some(s))
        })
        .collect();
    let dup: Vec<String> = out
        .iter()
        .filter(|(_, n)| out.iter().filter(|(_, m)| m == n).count() > 1)
        .map(|(_, n)| n.clone())
        .collect();
    out.retain(|(_, n)| !dup.contains(n));
    out
}

/// `https://<a ts.net name>` and nothing else.
fn tailnet_origin(raw: &str) -> Option<String> {
    let host = raw.strip_prefix("https://")?;
    let host = host.strip_suffix('/').unwrap_or(host);
    tailnet_name(host).then(|| format!("https://{host}"))
}

/// A node name a tailnet accepts (the helper checks it again).
fn node_hostname(h: &str) -> bool {
    let b = h.as_bytes();
    (1..=63).contains(&b.len())
        && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-')
        && b[0] != b'-'
        && b[b.len() - 1] != b'-'
}

/// `parseProposal`.
fn parse(p: &Map<String, Value>) -> Result<Proposal, String> {
    let change_id = text(p, "changeId");
    let kind = p.get("kind").and_then(Value::as_str);
    let join = match kind {
        Some("join") => Some(true),
        Some("leave") => Some(false),
        _ => None,
    };
    let empty = Map::new();
    let agent = p.get("agent").and_then(Value::as_object).unwrap_or(&empty);
    let (vm_id, hostname) = (text(agent, "vmId"), text(agent, "hostname"));
    let (Some(change_id), Some(join), Some(vm_id), Some(hostname)) = (change_id, join, vm_id, hostname) else {
        return Err("malformed tailscale.propose payload".into());
    };
    let auth_key = text(p, "authKey");
    if join && auth_key.is_none() {
        return Err("a join needs an auth key".into());
    }
    let name = text(agent, "name").unwrap_or_else(|| vm_id.clone());
    let ssh = p.get("ssh") == Some(&Value::Bool(true));
    let serve = p.get("serve") == Some(&Value::Bool(true));
    let self_join = p.get("self") == Some(&Value::Bool(true));
    if self_join && (!serve || ssh) {
        return Err("this firewall joins a tailnet with Tailscale Serve only, never Tailscale SSH".into());
    }
    if serve && ssh {
        return Err("Tailscale Serve for the pages is never with Tailscale SSH".into());
    }
    let console_origin = text(p, "consoleOrigin").and_then(|o| tailnet_origin(&o));
    Ok(Proposal {
        change_id,
        join,
        ssh,
        serve,
        self_join,
        console_origin,
        tailnet_hostname: text(agent, "tailnetHostname")
            .or_else(|| text(agent, "name"))
            .unwrap_or_else(|| vm_id.clone()),
        vm_id,
        name,
        hostname,
        auth_key,
    })
}

impl Proposal {
    fn to_json(&self) -> Value {
        let mut m = obj(&[
            ("changeId", json!(self.change_id)),
            ("kind", json!(if self.join { "join" } else { "leave" })),
            ("ssh", json!(self.ssh)),
            (
                "agent",
                json!({"vmId": self.vm_id, "name": self.name, "hostname": self.hostname, "tailnetHostname": self.tailnet_hostname}),
            ),
        ]);
        if let Some(k) = &self.auth_key {
            m.insert("authKey".into(), json!(k));
        }
        if self.serve {
            m.insert("serve".into(), json!(true));
        }
        if self.self_join {
            m.insert("self".into(), json!(true));
        }
        if let Some(o) = &self.console_origin {
            m.insert("consoleOrigin".into(), json!(o));
        }
        Value::Object(m)
    }
}

/// `summarize`, mirrored in the console's `summarizeChange`.
fn summarize(p: &Proposal) -> String {
    if p.self_join {
        return if p.join {
            "Put your firewall's pages on your Tailscale network".into()
        } else {
            "Take your firewall off your Tailscale network".into()
        };
    }
    if p.join && p.serve {
        return format!("Put {}'s pages on your Tailscale network", p.name);
    }
    if p.join {
        format!(
            "Put {} on your Tailscale network{}",
            p.name,
            if p.ssh { ", with Tailscale SSH" } else { "" }
        )
    } else {
        format!("Take {} off your Tailscale network", p.name)
    }
}

pub struct Tailscale {
    path: PathBuf,
    box_key: String,
    aad: String,
    /// `{version: 1, agents: {vmId: {name, hostname, ssh, node, joinedAt}}}`.
    store: Mutex<Map<String, Value>>,
    agent: AgentClient,
    kit: Kit,
    on_changed: OnChanged,
    /// This firewall's own vm id: a `self` change must name it.
    box_id: String,
    /// Runs the local root helper for this firewall's own join; none where it cannot join (tests).
    runner: Option<Arc<dyn Runner>>,
    /// Serve joins and this firewall's own join are allowed here (`private_cp::tailnet_serve_on`).
    serve_allowed: bool,
}

fn empty_store() -> Map<String, Value> {
    obj(&[("version", json!(1)), ("agents", json!({}))])
}

impl Tailscale {
    pub fn new(
        path: PathBuf,
        box_key: &str,
        org: &str,
        box_id: &str,
        agent: AgentClient,
        kit: Kit,
        on_changed: OnChanged,
    ) -> Self {
        let aad = format!("{org}:{box_id}:tailscale");
        let log = |l: &str| tracing::error!("{l}");
        let store = match cc_crypto::enc_file::load_store_or_empty("tailscale", &path, box_key, &aad, &log) {
            Some(Value::Object(o))
                if o.get("version").and_then(Value::as_f64) == Some(1.0)
                    && o.get("agents").is_some_and(Value::is_object) =>
            {
                o
            }
            _ => empty_store(),
        };
        Self {
            path,
            box_key: box_key.into(),
            aad,
            store: Mutex::new(store),
            agent,
            kit,
            on_changed,
            box_id: box_id.into(),
            runner: None,
            serve_allowed: cc_client::private_cp::tailnet_serve_on(),
        }
    }

    /// The runner for this firewall's own join (`self`).
    pub fn with_runner(mut self, runner: Arc<dyn Runner>) -> Self {
        self.runner = Some(runner);
        self
    }

    /// This firewall's own name on the tailnet, while Serve answers for its pages there.
    pub fn own_tailnet_name(&self) -> Option<String> {
        own_name_in(&self.st())
    }

    /// The console's tailnet address, as the newest Serve change gave it.
    pub fn console_tailnet_origin(&self) -> Option<String> {
        self.st()
            .get("consoleOrigin")
            .and_then(Value::as_str)
            .and_then(tailnet_origin)
    }

    /// The agents that joined with Serve, by vm id, and their tailnet names: each is an extra name
    /// for that agent's pages (`access.rs`). Only names under this firewall's own tailnet once it
    /// has one, and never a name two agents report.
    pub fn serve_hosts(&self) -> Vec<(String, String)> {
        let own = self.own_tailnet_name();
        let st = self.st();
        st.get("agents")
            .and_then(Value::as_object)
            .map(|a| pick_serve_hosts(a, own.as_deref()))
            .unwrap_or_default()
    }

    async fn helper(&self, args: &[&str], stdin: Option<String>, timeout: Duration) -> Result<String, String> {
        let Some(runner) = &self.runner else {
            return Err("this firewall cannot run its Tailscale helper".into());
        };
        let mut cmd = Cmd::new("sudo")
            .args(["-n", HELPER])
            .args(args.iter().copied())
            .timeout(timeout);
        if let Some(s) = stdin {
            cmd = cmd.stdin(s.into_bytes());
        }
        let out = runner.run(cmd).await.map_err(|e| format!("cc-tailscale: {e}"))?;
        if !out.success() {
            // Never the helper's output as such: it can repeat what it was given.
            let line = out.stderr_str();
            let line = line
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("it failed")
                .trim();
            let line = if line.contains("tskey") { "it failed" } else { line };
            return Err(format!("Tailscale on your firewall: {line}"));
        }
        Ok(out.stdout_str())
    }

    /// This firewall on the tailnet with Serve for its pages, or off it again.
    async fn apply_self(&self, p: &Proposal) -> Result<Map<String, Value>, String> {
        if p.vm_id != self.box_id {
            return Err("a change for this firewall must name this firewall".into());
        }
        if !p.join {
            self.helper(&["logout"], None, CLI_TIMEOUT).await?;
            {
                let mut st = self.st();
                st.shift_remove("self");
                self.save(&st)?;
            }
            tracing::info!("[tailscale] this firewall left the tailnet");
            return Ok(obj(&[
                ("vmId", json!(p.vm_id)),
                ("ssh", json!(false)),
                ("node", Value::Null),
            ]));
        }
        if !node_hostname(&p.tailnet_hostname) {
            return Err("that hostname is not one a tailnet will accept".into());
        }
        let key = p.auth_key.clone().ok_or("a join needs an auth key")?;
        self.helper(
            &["up", &p.tailnet_hostname, "ssh0", "serve"],
            Some(format!("{key}\n")),
            UP_TIMEOUT,
        )
        .await?;
        let mut node = json!({"name": null, "ip": null});
        for _ in 0..10 {
            let raw = self.helper(&["status"], None, CLI_TIMEOUT).await.unwrap_or_default();
            let v: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
            if v.get("BackendState").and_then(Value::as_str) == Some("Running") {
                let name = v["Self"]["DNSName"]
                    .as_str()
                    .map(|n| n.trim_end_matches('.').to_lowercase());
                let ip = v["Self"]["TailscaleIPs"].as_array().and_then(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .find(|i| i.contains('.'))
                        .map(str::to_string)
                });
                node = json!({"name": name, "ip": ip});
                break;
            }
            tokio::time::sleep(Duration::from_millis(1500)).await;
        }
        let serve_raw = self
            .helper(&["serve-status"], None, CLI_TIMEOUT)
            .await
            .unwrap_or_default();
        let serve = serde_json::from_str::<Value>(&serve_raw)
            .ok()
            .and_then(|v| v.get("TCP")?.get("443")?.get("HTTPS")?.as_bool())
            .unwrap_or(false);
        {
            let mut st = self.st();
            st.insert(
                "self".into(),
                json!({"node": node, "serve": serve, "joinedAt": iso(now_ms())}),
            );
            self.save(&st)?;
        }
        tracing::info!(
            "[tailscale] this firewall joined as {} (serve {})",
            node["name"].as_str().unwrap_or("an unnamed node"),
            if serve { "on" } else { "off" }
        );
        Ok(obj(&[
            ("vmId", json!(p.vm_id)),
            ("ssh", json!(false)),
            ("serve", json!(serve)),
            ("node", node),
        ]))
    }

    fn st(&self) -> std::sync::MutexGuard<'_, Map<String, Value>> {
        self.store.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn agents(st: &mut Map<String, Value>) -> &mut Map<String, Value> {
        if !st.get("agents").is_some_and(Value::is_object) {
            st.insert("agents".into(), json!({}));
        }
        st.get_mut("agents").and_then(Value::as_object_mut).expect("set above")
    }

    /// A store that cannot be written fails the command (the TS throws): the passthrough must
    /// never be open for a box the store does not have, or closed for one it does.
    fn save(&self, st: &Map<String, Value>) -> Result<(), String> {
        cc_crypto::enc_file::save_store(
            "tailscale",
            &self.path,
            &Value::Object(st.clone()),
            &self.box_key,
            &self.aad,
        )
        .map_err(|e| format!("The Tailscale settings could not be saved on your firewall: {e}"))
    }

    /// `enabledVmIds`: the boxes the proxy lets reach Tailscale.
    pub fn enabled_vm_ids(&self) -> Vec<String> {
        self.st()
            .get("agents")
            .and_then(Value::as_object)
            .map(|a| a.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// `summary`: what the console may see; no key, because there is none.
    pub fn summary(&self) -> Vec<Value> {
        self.st()
            .get("agents")
            .and_then(Value::as_object)
            .map(|a| {
                a.iter()
                    .map(|(vm, x)| json!({"vmId": vm, "name": x.get("name"), "ssh": x.get("ssh"), "node": x.get("node")}))
                    .collect()
            })
            .unwrap_or_default()
    }

    async fn apply(&self, p: &Proposal) -> Result<Map<String, Value>, String> {
        if p.self_join {
            return self.apply_self(p).await;
        }
        let t = AgentTarget::new(&p.vm_id, &p.hostname);
        if !p.join {
            // The box first: `tailscale logout` needs the passthrough this then closes.
            self.agent
                .post(&t, "/tailscale/logout", &json!({}))
                .await
                .map_err(|e| e.to_string())?;
            {
                let mut st = self.st();
                Self::agents(&mut st).shift_remove(&p.vm_id);
                self.save(&st)?;
            }
            (self.on_changed)().await?;
            tracing::info!("[tailscale] {} left the tailnet", p.name);
            return Ok(obj(&[
                ("vmId", json!(p.vm_id)),
                ("ssh", json!(false)),
                ("node", Value::Null),
            ]));
        }
        // The passthrough before the box dials out.
        {
            let mut st = self.st();
            Self::agents(&mut st).insert(
                p.vm_id.clone(),
                json!({"name": p.name, "hostname": p.hostname, "ssh": p.ssh, "node": null, "joinedAt": iso(now_ms())}),
            );
            self.save(&st)?;
        }
        (self.on_changed)().await?;
        let mut body = json!({"authKey": p.auth_key, "ssh": p.ssh, "hostname": p.tailnet_hostname});
        if p.serve {
            body["serve"] = json!(true);
            if let Some(o) = &p.console_origin {
                body["consoleOrigin"] = json!(o);
            }
            if let Some(n) = self.own_tailnet_name() {
                body["firewallOrigin"] = json!(format!("https://{n}"));
            }
        }
        let r = match self.agent.post(&t, "/tailscale/apply", &body).await {
            Ok(r) => r,
            Err(e) => {
                // A node may have registered before the failure: log it out, then close the hole.
                let _ = self.agent.post(&t, "/tailscale/logout", &json!({})).await;
                {
                    let mut st = self.st();
                    Self::agents(&mut st).shift_remove(&p.vm_id);
                    self.save(&st)?;
                }
                (self.on_changed)().await?;
                return Err(e.to_string());
            }
        };
        let s = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let node_raw = r.get("node").and_then(Value::as_object).cloned().unwrap_or_default();
        let node = json!({"name": s(node_raw.get("name")), "ip": s(node_raw.get("ip"))});
        let ssh = r.get("ssh") == Some(&Value::Bool(true));
        let serve = p.serve && r.get("serve") == Some(&Value::Bool(true));
        {
            let mut st = self.st();
            if let Some(e) = Self::agents(&mut st).get_mut(&p.vm_id).and_then(Value::as_object_mut) {
                e.insert("node".into(), node.clone());
                e.insert("ssh".into(), json!(ssh));
                e.insert("serve".into(), json!(serve));
            }
            self.save(&st)?;
        }
        let shown = node["name"]
            .as_str()
            .or(node["ip"].as_str())
            .unwrap_or("an unnamed node")
            .to_string();
        tracing::info!(
            "[tailscale] {} joined as {shown} (ssh {})",
            p.name,
            if ssh { "on" } else { "off" }
        );
        let mut out = obj(&[("vmId", json!(p.vm_id)), ("ssh", json!(ssh)), ("node", node)]);
        if p.serve {
            out.insert("serve".into(), json!(serve));
        }
        Ok(out)
    }

    pub async fn propose(&self, payload: Map<String, Value>) -> CommandOutcome {
        let p = match parse(&payload) {
            Ok(p) => p,
            Err(e) => return CommandOutcome::failed("failed", e),
        };
        // The console's own tailnet address, newest first: what the agents link back to. Pushed to
        // them with the firewall's own (`access.rs`, push_config), so a rename reaches them.
        if self.serve_allowed
            && let Some(o) = &p.console_origin
            && self.console_tailnet_origin().as_deref() != Some(o.as_str())
        {
            let mut st = self.st();
            st.insert("consoleOrigin".into(), json!(o));
            if let Err(e) = self.save(&st) {
                tracing::warn!("[tailscale] could not keep the console's tailnet address: {e}");
            }
        }
        // Serve and this firewall's own join: only where the console asked for it. A leave always
        // goes through, so a box can be taken off whatever changed since.
        if let Some(why) = serve_refusal(&p, self.serve_allowed) {
            return CommandOutcome::failed("failed", why);
        }
        let summary = summarize(&p);
        let data = obj(&[("changeId", json!(p.change_id)), ("summary", json!(summary))]);
        let Some(routes) = self.kit.routes() else {
            return fail("failed", CHANNELS_UNREADABLE, data);
        };
        let scope = format!("{SCOPE_PREFIX}{}", p.vm_id);
        if routes.is_empty() {
            self.kit.consent.forget(&scope);
            return match self.apply(&p).await {
                Ok(applied) => {
                    let mut d = data;
                    d.extend(applied);
                    d.insert("tofu".into(), json!(true));
                    ok("applied", d)
                }
                Err(e) => CommandOutcome::failed("failed", e),
            };
        }
        let sent = self
            .kit
            .consent
            .send(CodeAsk {
                scope,
                change_id: p.change_id.clone(),
                proposal: p.to_json(),
                agent_name: p.name.clone(),
                summary,
                routes,
                ..Default::default()
            })
            .await;
        if let crate::contracts::CodeSent::Sent { sent_via, .. } = &sent {
            tracing::info!(
                "[tailscale] code sent for {} on {} via {sent_via}",
                if p.join { "join" } else { "leave" },
                p.name
            );
        }
        awaiting(sent, data)
    }

    pub async fn confirm(&self, payload: Map<String, Value>) -> CommandOutcome {
        let (Some(change_id), Some(vm_id)) = (text(&payload, "changeId"), text(&payload, "vmId")) else {
            return CommandOutcome::failed("failed", "malformed tailscale.confirm payload");
        };
        let code = text(&payload, "code").unwrap_or_default();
        let data = obj(&[("changeId", json!(change_id))]);
        match self
            .kit
            .consent
            .verify(&format!("{SCOPE_PREFIX}{vm_id}"), &change_id, &code)
        {
            CodeCheck::Expired => fail("expired", "No change is waiting for a code, or the code expired.", data),
            CodeCheck::Wrong { tries_left } => {
                let mut d = data;
                d.insert("attemptsLeft".into(), json!(tries_left));
                fail("invalid_code", "Wrong code.", d)
            }
            CodeCheck::Ok { proposal, sent_via } => {
                let Some(p) = proposal.as_object().and_then(|o| parse(o).ok()) else {
                    return CommandOutcome::failed("failed", "That change could not be read.");
                };
                match self.apply(&p).await {
                    Ok(applied) => {
                        let mut d = data;
                        d.extend(applied);
                        d.insert("summary".into(), json!(summarize(&p)));
                        d.insert("sentVia".into(), json!(sent_via));
                        d.insert("tofu".into(), json!(false));
                        ok("applied", d)
                    }
                    Err(e) => CommandOutcome::failed("failed", e),
                }
            }
        }
    }

    pub fn cancel(&self, payload: Map<String, Value>) -> CommandOutcome {
        let change_id = text(&payload, "changeId");
        // The pending proposal holds the auth key in memory; cancelling drops it with the code.
        if let Some(vm) = text(&payload, "vmId") {
            self.kit
                .consent
                .cancel(&format!("{SCOPE_PREFIX}{vm}"), change_id.as_deref());
        }
        ok("cancelled", obj(&[("changeId", super::kit::null_or(change_id))]))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proposals() {
        let p = |v: Value| parse(v.as_object().expect("obj"));
        assert_eq!(
            p(json!({"changeId": "c", "kind": "join"})).expect_err("x"),
            "malformed tailscale.propose payload"
        );
        assert_eq!(
            p(json!({"changeId": "c", "kind": "join", "agent": {"vmId": "v", "hostname": "h"}})).expect_err("key"),
            "a join needs an auth key"
        );
        let j = p(json!({"changeId": "c", "kind": "join", "ssh": true, "authKey": "tskey", "agent": {"vmId": "v", "hostname": "h", "name": "atlas"}})).expect("ok");
        assert_eq!(summarize(&j), "Put atlas on your Tailscale network, with Tailscale SSH");
        assert_eq!(j.tailnet_hostname, "atlas");
        assert_eq!(parse(j.to_json().as_object().expect("obj")).expect("back"), j);
        let l = p(json!({"changeId": "c", "kind": "leave", "agent": {"vmId": "v", "hostname": "h"}})).expect("ok");
        assert_eq!(summarize(&l), "Take v off your Tailscale network");
    }

    #[test]
    fn serve_and_self_proposals() {
        let p = |v: Value| parse(v.as_object().expect("obj"));
        let a = json!({"vmId": "v", "hostname": "h", "name": "atlas"});
        let s = p(json!({"changeId": "c", "kind": "join", "serve": true, "authKey": "k", "consoleOrigin": "https://controlclaw.tail1.ts.net/", "agent": a})).expect("ok");
        assert!(s.serve && !s.ssh && !s.self_join);
        assert_eq!(s.console_origin.as_deref(), Some("https://controlclaw.tail1.ts.net"));
        assert_eq!(summarize(&s), "Put atlas's pages on your Tailscale network");
        // Kept whole through the code path (the pending proposal is stored as JSON).
        assert_eq!(parse(s.to_json().as_object().expect("obj")).expect("back"), s);
        // A console origin that is not a ts.net name is dropped.
        let bad = p(json!({"changeId": "c", "kind": "join", "serve": true, "authKey": "k", "consoleOrigin": "https://evil.example.com", "agent": a})).expect("ok");
        assert_eq!(bad.console_origin, None);
        // Never Serve with SSH; the firewall itself only with Serve, never SSH.
        assert!(
            p(json!({"changeId": "c", "kind": "join", "serve": true, "ssh": true, "authKey": "k", "agent": a}))
                .is_err()
        );
        assert!(p(json!({"changeId": "c", "kind": "join", "self": true, "authKey": "k", "agent": a})).is_err());
        assert!(p(json!({"changeId": "c", "kind": "join", "self": true, "serve": true, "ssh": true, "authKey": "k", "agent": a})).is_err());
        let me = p(json!({"changeId": "c", "kind": "join", "self": true, "serve": true, "authKey": "k", "agent": a}))
            .expect("ok");
        assert_eq!(summarize(&me), "Put your firewall's pages on your Tailscale network");
        let gone = p(json!({"changeId": "c", "kind": "leave", "self": true, "serve": true, "agent": a})).expect("ok");
        assert_eq!(summarize(&gone), "Take your firewall off your Tailscale network");
    }

    #[test]
    fn serve_hosts_under_the_firewalls_tailnet_and_never_shared() {
        let agents = json!({
            "a": {"serve": true, "node": {"name": "atlas.tail1.ts.net"}},
            "b": {"serve": true, "node": {"name": "other.tail9.ts.net"}},
            "c": {"serve": false, "node": {"name": "ssh-only.tail1.ts.net"}},
            "d": {"serve": true, "node": {"name": "twin.tail1.ts.net"}},
            "e": {"serve": true, "node": {"name": "twin.tail1.ts.net"}},
            "f": {"serve": true, "node": {"name": "evil.example.com"}}
        });
        let a = agents.as_object().expect("obj");
        assert_eq!(
            pick_serve_hosts(a, Some("fw.tail1.ts.net")),
            vec![("a".to_string(), "atlas.tail1.ts.net".to_string())]
        );
        // Before the firewall is on the tailnet: any ts.net name, still never a shared one.
        let mut any = pick_serve_hosts(a, None);
        any.sort();
        assert_eq!(
            any,
            vec![
                ("a".to_string(), "atlas.tail1.ts.net".to_string()),
                ("b".to_string(), "other.tail9.ts.net".to_string())
            ]
        );
    }

    #[test]
    fn serve_only_where_the_console_asked() {
        let a = json!({"vmId": "v", "hostname": "h", "name": "atlas"});
        let p = |v: Value| parse(v.as_object().expect("obj")).expect("ok");
        let serve = p(json!({"changeId": "c", "kind": "join", "serve": true, "authKey": "k", "agent": a}));
        let me = p(json!({"changeId": "c", "kind": "join", "self": true, "serve": true, "authKey": "k", "agent": a}));
        let plain = p(json!({"changeId": "c", "kind": "join", "ssh": true, "authKey": "k", "agent": a}));
        let leave = p(json!({"changeId": "c", "kind": "leave", "self": true, "serve": true, "agent": a}));
        assert_eq!(serve_refusal(&serve, false), Some(SERVE_OFF));
        assert_eq!(serve_refusal(&me, false), Some(SERVE_OFF));
        assert_eq!(serve_refusal(&serve, true), None);
        assert_eq!(serve_refusal(&me, true), None);
        // A plain join is as before, and a leave always goes through.
        assert_eq!(serve_refusal(&plain, false), None);
        assert_eq!(serve_refusal(&leave, false), None);
    }

    #[test]
    fn own_name_only_while_serve_answers() {
        let st = |serve: bool| json!({"self": {"node": {"name": "fw.tail1234.ts.net"}, "serve": serve}}).as_object().cloned().expect("obj");
        assert_eq!(own_name_in(&st(true)).as_deref(), Some("fw.tail1234.ts.net"));
        assert_eq!(own_name_in(&st(false)), None);
        assert_eq!(own_name_in(&Map::new()), None);
    }
}
