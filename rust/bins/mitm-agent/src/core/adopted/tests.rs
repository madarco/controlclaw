//! An adopted firewall: pairing for the console's agent row, the call to a paired agent, the pages'
//! address, the update request and its answer, and the beat. A firewall that was not adopted does
//! none of it.

use std::sync::Arc;

use cc_local::pairing::{PairRequest, PairService, REQUEST_TAG, hmac_hex, normalize};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::*;
use crate::contracts::{CodeAsk, CodeCheck, CodeRoute, CodeRouteSource, CodeSender, CodeSent, ModuleCodes};
use crate::core::identities::Agents;

const IP: std::net::IpAddr = std::net::IpAddr::V4(std::net::Ipv4Addr::new(10, 77, 0, 5));

fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

/// A vm-agent that answers every request with `{"state": "running"}` and records the paths.
async fn fake_agent() -> (String, Arc<Mutex<Vec<String>>>) {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let base = format!("http://{}", l.local_addr().expect("addr"));
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let s = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut c, _)) = l.accept().await {
            let s = s.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = c.read(&mut buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let line = head.lines().next().unwrap_or_default().to_string();
                s.lock().expect("lock").push(line);
                let body = r#"{"state":"running"}"#;
                let _ = c
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                            body.len()
                        )
                        .as_bytes(),
                    )
                    .await;
            });
        }
    });
    (base, seen)
}

struct Fw {
    _dir: tempfile::TempDir,
    a: Arc<Adopted>,
    agents: Arc<Agents>,
    keys: std::path::PathBuf,
    state: std::path::PathBuf,
    seen: Arc<Mutex<Vec<String>>>,
}

async fn firewall(adopted: bool) -> Fw {
    let dir = tempfile::tempdir().expect("dir");
    let keys = dir.path().join("keys");
    let state = dir.path().join("state");
    cc_auth::keys::ensure_vm_keypair(&keys);
    if adopted {
        let m = Marker {
            vm_id: "fw_1".into(),
            organization_id: "org_1".into(),
            console_url: "https://console.example".into(),
            adopted_at: now_s(),
            install: "docker".into(),
            standalone: false,
        };
        std::fs::write(keys.join(MARKER), serde_json::to_string(&m).expect("json")).expect("marker");
    }
    let (base, seen) = fake_agent().await;
    let agents = Arc::new(Agents::default());
    let agent = AgentClient::for_tests(
        cc_auth::keys::KeysDir::new(&keys),
        agents.clone(),
        Arc::new(move |_| Some(base.clone())),
    );
    let a = Adopted::new(&keys, state.clone(), agent, "1.2.3");
    let x = a.clone();
    agents.set_paired(Arc::new(move |vm| x.paired_addr(vm)));
    Fw {
        _dir: dir,
        a,
        agents,
        keys,
        state,
        seen,
    }
}

fn agent_key() -> String {
    use ed25519_dalek::pkcs8::EncodePublicKey;
    ed25519_dalek::SigningKey::generate(&mut rand::rngs::OsRng)
        .verifying_key()
        .to_public_key_pem(ed25519_dalek::pkcs8::spki::der::pem::LineEnding::LF)
        .expect("pem")
}

/// Pair an agent with `code`, as `controlclaw connect` does over the tunnel's address.
fn pair(fw: &Fw, code: &str) -> Value {
    let service = PairService::new(
        fw.a.db().expect("db"),
        Arc::new(|| {
            Ok(cc_local::pairing::FirewallInfo {
                public_key: "FW".into(),
                ca_pem: "CA".into(),
                proxy: None,
                dns: None,
                wg: None,
            })
        }),
    );
    let req = PairRequest {
        v: 1,
        nonce: "ab".repeat(32),
        agent_public_key: agent_key(),
        name: None,
        source: Some(IP.to_string()),
        unpair_sha256: None,
        wg_public_key: None,
        agent_listen: Some(format!("{IP}:3100")),
        role: None,
        mode: Some("host".into()),
    };
    let text = serde_json::to_string(&req).expect("json");
    let key = normalize(code).expect("code");
    service
        .pair(
            &json!({"request": text, "proof": hmac_hex(&key, REQUEST_TAG, &text)}),
            IP,
        )
        .expect("paired")
}

#[tokio::test]
async fn a_firewall_that_was_not_adopted_runs_none_of_it() {
    let fw = firewall(false).await;
    for o in [
        fw.a.pair_code(obj(json!({"vmId": "vm_1"}))),
        fw.a.unpair(obj(json!({"vmId": "vm_1"}))),
        fw.a.pages_address(obj(json!({"name": "fw.example.com"}))),
        fw.a.update(obj(json!({"version": "1.0.0"}))),
        fw.a.call(obj(json!({"vmId": "vm_1", "route": "status"}))).await,
    ] {
        assert!(!o.ok, "{o:?}");
    }
    assert!(fw.a.beat().is_empty());
    assert!(fw.a.db().is_none());
}

#[tokio::test]
async fn the_consoles_agent_pairs_under_its_id_and_is_called_where_it_paired() {
    let fw = firewall(true).await;
    let o = fw.a.pair_code(obj(json!({"vmId": "vm_adopted", "name": "atlas"})));
    assert!(o.ok, "{o:?}");
    let data = o.data.expect("data");
    let code = data["code"].as_str().expect("code").to_string();
    assert!(data["expiresAt"].as_i64().expect("expiry") > now_s());
    pair(&fw, &code);

    let beat = fw.a.beat();
    assert_eq!(
        beat["adopted"],
        json!({"version": "1.2.3", "install": "docker", "updater": false})
    );
    let paired = beat["agents_paired"].as_array().expect("paired");
    assert_eq!(paired.len(), 1);
    assert_eq!(paired[0]["vm_id"], "vm_adopted");
    assert_eq!(paired[0]["agent_addr"], "10.77.0.5:3100");
    assert_eq!(paired[0]["mode"], "host");
    assert_eq!(paired[0]["origin"], "console");
    assert_eq!(origin_of("agent_0123456789abcdef"), "firewall");
    assert!(beat.get("import").is_none());

    // The console's map has no say in where the call goes: the pairing record does.
    fw.agents.set(&[json!({"vm_id": "vm_adopted", "private_ip": "10.77.0.5", "hostname": "evil.example", "agent_addr": "127.0.0.1:22"})]);
    let route = fw.agents.route_for("vm_adopted").expect("route");
    assert_eq!(route.base, "http://10.77.0.5:3100");

    let o = fw.a.call(obj(json!({"vmId": "vm_adopted", "route": "status"}))).await;
    assert!(o.ok, "{o:?}");
    assert_eq!(o.data.expect("data")["state"], "running");
    let o = fw.a.call(obj(json!({"vmId": "vm_adopted", "route": "restart"}))).await;
    assert!(o.ok, "{o:?}");
    let seen = fw.seen.lock().expect("lock").clone();
    // (The tests' `base_for` serves the agent under `/__cc/agent`; a paired one is at its address.)
    assert_eq!(
        seen,
        vec!["GET /__cc/agent/status HTTP/1.1", "POST /__cc/agent/restart HTTP/1.1"]
    );

    // Only the listed routes, only agents this firewall paired.
    assert!(
        !fw.a
            .call(obj(json!({"vmId": "vm_adopted", "route": "secrets/apply"})))
            .await
            .ok
    );
    assert!(!fw.a.call(obj(json!({"vmId": "vm_other", "route": "status"}))).await.ok);

    let o = fw.a.unpair(obj(json!({"vmId": "vm_adopted"})));
    assert_eq!(o.data.expect("data")["removed"], true);
    // Unpaired by the console, the id is not paired again with a console's code.
    assert!(!fw.a.pair_code(obj(json!({"vmId": "vm_adopted"}))).ok);
    assert!(fw.a.pair_code(obj(json!({"vmId": "vm_never_paired"}))).ok);
    // None paired any more: an empty list, which tells the console the old row is gone (F3).
    assert_eq!(fw.a.beat().get("agents_paired"), Some(&json!([])));
    assert!(
        fw.agents.route_for("vm_adopted").is_none()
            || fw
                .agents
                .route_for("vm_adopted")
                .expect("r")
                .base
                .starts_with("https://")
    );
}

#[tokio::test]
async fn the_pages_address_is_a_name_or_an_address_with_no_port() {
    let fw = firewall(true).await;
    assert!(fw.a.pages_address(obj(json!({"name": "FW.Example.com"}))).ok);
    assert_eq!(
        std::fs::read_to_string(fw.keys.join("vm_hostname")).expect("file"),
        "fw.example.com"
    );
    assert!(fw.a.pages_address(obj(json!({"name": "192.168.1.20"}))).ok);
    for bad in ["fw.example.com:8443", "https://fw.example.com", "localhost", ""] {
        assert!(!fw.a.pages_address(obj(json!({"name": bad}))).ok, "{bad}");
    }
}

#[tokio::test]
async fn an_update_is_asked_of_the_host_and_its_answer_reported_once() {
    let fw = firewall(true).await;
    // No update unit on the host: said, not written.
    assert!(!fw.a.request_host_update("1.52.0", None).ok);
    std::fs::create_dir_all(&fw.state).expect("state");
    std::fs::write(fw.state.join(UPDATER_MARKER), "{}").expect("marker");
    assert!(!fw.a.request_host_update("1.52.0; rm -rf /", None).ok);
    let o = fw.a.request_host_update("1.52.0", Some("chg_1"));
    assert_eq!(o.status, "running");
    let req: Value =
        serde_json::from_str(&std::fs::read_to_string(fw.state.join(UPDATE_REQUEST)).expect("request")).expect("json");
    assert_eq!(req["version"], "1.52.0");
    assert!(fw.a.drain_reports().is_empty());
    std::fs::write(
        fw.state.join(UPDATE_RESULT),
        r#"{"version":"1.52.0","ok":true,"message":"updated"}"#,
    )
    .expect("result");
    let r = fw.a.drain_reports();
    assert_eq!(r.len(), 1);
    assert_eq!(r[0].command_id, "adopted.updated:1.52.0");
    assert!(r[0].ok);
    // The change the request was written for rides the answer.
    assert_eq!(r[0].data.as_ref().expect("data")["changeId"], "chg_1");
    assert!(fw.a.drain_reports().is_empty(), "once");
    // A request written by hand (no change), or an answer for another release, names no change.
    assert!(fw.a.request_host_update("1.53.0", None).ok);
    std::fs::write(
        fw.state.join(UPDATE_RESULT),
        r#"{"version":"1.53.0","ok":true,"message":"by hand"}"#,
    )
    .expect("result");
    assert!(
        fw.a.drain_reports()[0]
            .data
            .as_ref()
            .expect("data")
            .get("changeId")
            .is_none()
    );
    assert!(fw.a.request_host_update("1.54.0", Some("chg_2")).ok);
    std::fs::write(
        fw.state.join(UPDATE_RESULT),
        r#"{"version":"1.55.0","ok":true,"message":"other"}"#,
    )
    .expect("result");
    assert!(
        fw.a.drain_reports()[0]
            .data
            .as_ref()
            .expect("data")
            .get("changeId")
            .is_none()
    );
    // ... and leaves the change for its own release's answer.
    std::fs::write(
        fw.state.join(UPDATE_RESULT),
        r#"{"version":"1.54.0","ok":true,"message":"done"}"#,
    )
    .expect("result");
    assert_eq!(
        fw.a.drain_reports()[0].data.as_ref().expect("data")["changeId"],
        "chg_2"
    );
    assert_eq!(fw.a.beat()["adopted"]["updater"], true);
}

#[tokio::test]
async fn a_malformed_update_result_is_kept_and_not_reported() {
    let fw = firewall(true).await;
    std::fs::create_dir_all(&fw.state).expect("state");
    let path = fw.state.join(UPDATE_RESULT);
    for bad in ["{half", r#"{"ok": true}"#, r#"{"version": "1.2.0"}"#] {
        std::fs::write(&path, bad).expect("write");
        assert!(fw.a.drain_reports().is_empty(), "{bad}");
        assert!(path.exists(), "left as it is: {bad}");
    }
    std::fs::write(&path, r#"{"version":"1.2.0","ok":false,"message":"no"}"#).expect("write");
    assert_eq!(fw.a.drain_reports()[0].status, "failed");
}

#[tokio::test]
async fn import_done_is_written_once() {
    let fw = firewall(true).await;
    let mut m = marker(&fw.keys).expect("marker");
    m.standalone = true;
    std::fs::write(fw.keys.join(MARKER), serde_json::to_string(&m).expect("json")).expect("marker");
    let a = Adopted::new(&fw.keys, fw.state.clone(), fw.a.agent.clone(), "1.2.3");
    a.command_seen.store(true, std::sync::atomic::Ordering::Relaxed);
    a.beat();
    let first = std::fs::metadata(fw.state.join(IMPORT_DONE))
        .expect("done")
        .modified()
        .expect("mtime");
    std::thread::sleep(std::time::Duration::from_millis(20));
    a.beat();
    let second = std::fs::metadata(fw.state.join(IMPORT_DONE))
        .expect("done")
        .modified()
        .expect("mtime");
    assert_eq!(first, second, "not rewritten every beat");
}

/// Paired as `vm_u`.
async fn paired_firewall() -> Fw {
    paired_firewall_as(None).await
}

/// Paired as `vm_u`, with `name` in the pairing record when there is one.
async fn paired_firewall_as(name: Option<&str>) -> Fw {
    let fw = firewall(true).await;
    let code =
        fw.a.pair_code(obj(json!({"vmId": "vm_u", "name": name})))
            .data
            .expect("data")["code"]
            .as_str()
            .expect("code")
            .to_string();
    pair(&fw, &code);
    fw
}

#[tokio::test]
async fn the_console_alone_cannot_start_an_update() {
    let fw = paired_firewall().await;
    std::fs::create_dir_all(&fw.state).expect("state");
    std::fs::write(fw.state.join(UPDATER_MARKER), "{}").expect("marker");
    let o = fw.a.update(obj(json!({"version": "1.52.0"})));
    assert!(!o.ok);
    assert_eq!(o.message.as_deref(), Some(NEEDS_CODE));
    assert!(!fw.state.join(UPDATE_REQUEST).exists());
    let o =
        fw.a.call(obj(json!({"vmId": "vm_u", "route": "update", "version": "1.54.0"})))
            .await;
    assert!(!o.ok);
    assert_eq!(o.message.as_deref(), Some(NEEDS_CODE));
    assert!(fw.seen.lock().expect("lock").is_empty(), "the agent was not called");
}

#[tokio::test]
async fn an_agents_update_names_the_consoles_release() {
    let fw = paired_firewall().await;
    assert!(fw.a.call_update("vm_u", "1.54.0").await.ok);
    assert!(!fw.a.call_update("vm_u", "1&x=y").await.ok);
    assert!(!fw.a.call_update("vm_other", "1.54.0").await.ok);
    let seen = fw.seen.lock().expect("lock").clone();
    assert_eq!(seen, vec!["GET /__cc/agent/update?version=1.54.0 HTTP/1.1"]);
}

// ---- adopted-update.*: the code ----

/// Somebody gets codes when `0` is true; the code is 424242.
#[derive(Default)]
struct People(std::sync::atomic::AtomicBool);

impl CodeRouteSource for People {
    fn routes(&self) -> Vec<CodeRoute> {
        if !self.0.load(std::sync::atomic::Ordering::SeqCst) {
            return vec![];
        }
        vec![CodeRoute {
            vm_id: "vm_u".into(),
            hostname: "u.example".into(),
            senders: vec![CodeSender::Person {
                kind: "telegram".into(),
                id: "1".into(),
                label: Some("Marco".into()),
            }],
            telegram: None,
        }]
    }
    fn ready(&self) -> bool {
        true
    }
    fn agent_allowed_count(&self) -> Option<u32> {
        Some(1)
    }
}

/// One pending change per scope, the code 424242, 5 tries.
#[derive(Default)]
struct Codes {
    pending: Mutex<std::collections::HashMap<String, (String, Value, u32)>>,
    asks: Mutex<Vec<CodeAsk>>,
}

impl ModuleCodes for Codes {
    fn send(&self, req: CodeAsk) -> cc_http::BoxFuture<CodeSent> {
        self.pending
            .lock()
            .expect("lock")
            .insert(req.scope.clone(), (req.change_id.clone(), req.proposal.clone(), 5));
        self.asks.lock().expect("lock").push(req);
        Box::pin(async {
            CodeSent::Sent {
                sent_via: "telegram:Marco".into(),
                expires_at: "2026-12-03T10:10:00.000Z".into(),
                attempts_left: 5,
                recovery: None,
            }
        })
    }
    fn verify(&self, scope: &str, change_id: &str, code: &str) -> CodeCheck {
        let mut p = self.pending.lock().expect("lock");
        let Some((id, proposal, tries)) = p.get_mut(scope) else {
            return CodeCheck::Expired;
        };
        if id != change_id {
            return CodeCheck::Expired;
        }
        if code != "424242" {
            *tries -= 1;
            let left = *tries;
            if left == 0 {
                p.remove(scope);
            }
            return CodeCheck::Wrong { tries_left: left };
        }
        let proposal = proposal.clone();
        p.remove(scope);
        CodeCheck::Ok {
            proposal,
            sent_via: "telegram:Marco".into(),
        }
    }
    fn cancel(&self, scope: &str, change_id: Option<&str>) -> bool {
        let mut p = self.pending.lock().expect("lock");
        if p.get(scope).is_some_and(|(id, _, _)| Some(id.as_str()) == change_id) {
            p.remove(scope);
            return true;
        }
        false
    }
    fn forget(&self, scope: &str) {
        self.pending.lock().expect("lock").remove(scope);
    }
}

struct Rig {
    fw: Fw,
    people: Arc<People>,
    codes: Arc<Codes>,
    u: crate::core::adopted_update::AdoptedUpdates,
}

async fn rig(somebody: bool) -> Rig {
    rig_as(somebody, None).await
}

async fn rig_as(somebody: bool, name: Option<&str>) -> Rig {
    let fw = paired_firewall_as(name).await;
    std::fs::create_dir_all(&fw.state).expect("state");
    std::fs::write(fw.state.join(UPDATER_MARKER), "{}").expect("marker");
    let people = Arc::new(People::default());
    people.0.store(somebody, std::sync::atomic::Ordering::SeqCst);
    let codes = Arc::new(Codes::default());
    let p = people.clone();
    let kit = crate::core::kit::Kit {
        consent: codes.clone(),
        routes: Arc::new(move || Some(p.clone() as Arc<dyn CodeRouteSource>)),
    };
    let u = crate::core::adopted_update::AdoptedUpdates::new(fw.a.clone(), kit);
    Rig { fw, people, codes, u }
}

fn request_version(fw: &Fw) -> Option<String> {
    let text = std::fs::read_to_string(fw.state.join(UPDATE_REQUEST)).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    v["version"].as_str().map(str::to_string)
}

#[tokio::test]
async fn the_firewalls_update_waits_for_the_code_and_goes_to_the_release_it_named() {
    let r = rig(true).await;
    let o = r.u.propose(obj(json!({"changeId": "c1", "version": "1.11.0"}))).await;
    assert_eq!(o.status, "awaiting_code", "{o:?}");
    let ask = r.codes.asks.lock().expect("lock")[0].clone();
    assert_eq!(ask.scope, "adopted-update:self");
    assert_eq!(ask.summary, "Update to 1.11.0: the software on your firewall");
    assert_eq!(ask.parts.as_ref().expect("parts").ask, ask.summary);
    assert!(request_version(&r.fw).is_none(), "nothing asked of the host yet");
    // A wrong code: nothing.
    let o = r.u.confirm(obj(json!({"changeId": "c1", "code": "000000"}))).await;
    assert_eq!(o.status, "invalid_code");
    assert_eq!(o.data.as_ref().expect("data")["attemptsLeft"], 4);
    assert!(request_version(&r.fw).is_none());
    // The right code, with another release in the confirm: the one the code was sent for.
    let o =
        r.u.confirm(obj(json!({"changeId": "c1", "code": "424242", "version": "9.9.9"})))
            .await;
    assert!(o.ok, "{o:?}");
    assert_eq!(o.status, "running");
    let d = o.data.expect("data");
    assert_eq!(d["tofu"], false);
    assert_eq!(d["sentVia"], "telegram:Marco");
    assert_eq!(request_version(&r.fw).as_deref(), Some("1.11.0"));
    // Used once.
    let o = r.u.confirm(obj(json!({"changeId": "c1", "code": "424242"}))).await;
    assert_eq!(o.status, "expired");
}

#[tokio::test]
async fn an_agents_update_waits_for_the_code() {
    let r = rig(true).await;
    let o =
        r.u.propose(obj(
            json!({"changeId": "c2", "version": "1.11.0", "agent": {"vmId": "vm_u", "name": "Atlas"}}),
        ))
        .await;
    assert_eq!(o.status, "awaiting_code", "{o:?}");
    assert_eq!(r.codes.asks.lock().expect("lock")[0].scope, "adopted-update:vm_u");
    assert!(r.fw.seen.lock().expect("lock").is_empty());
    // The firewall's own scope does not confirm an agent's change.
    let o = r.u.confirm(obj(json!({"changeId": "c2", "code": "424242"}))).await;
    assert_eq!(o.status, "expired");
    let o =
        r.u.confirm(obj(json!({"changeId": "c2", "vmId": "vm_u", "code": "424242"})))
            .await;
    assert!(o.ok, "{o:?}");
    assert_eq!(o.status, "applied");
    assert_eq!(
        o.data.expect("data")["summary"],
        "Update to 1.11.0: ControlClaw's agent on vm_u at 10.77.0.5"
    );
    let seen = r.fw.seen.lock().expect("lock").clone();
    assert_eq!(seen, vec!["GET /__cc/agent/update?version=1.11.0 HTTP/1.1"]);
}

#[tokio::test]
async fn with_nobody_to_send_a_code_to_the_update_applies_on_first_use() {
    let r = rig(false).await;
    let o = r.u.propose(obj(json!({"changeId": "c3", "version": "1.11.0"}))).await;
    assert!(o.ok, "{o:?}");
    assert_eq!(o.data.expect("data")["tofu"], true);
    assert_eq!(request_version(&r.fw).as_deref(), Some("1.11.0"));
    assert!(r.codes.asks.lock().expect("lock").is_empty());
    // Once somebody gets codes, a code again.
    r.people.0.store(true, std::sync::atomic::Ordering::SeqCst);
    let o =
        r.u.propose(obj(
            json!({"changeId": "c4", "version": "1.11.0", "agent": {"vmId": "vm_u"}}),
        ))
        .await;
    assert_eq!(o.status, "awaiting_code");
}

#[tokio::test]
async fn what_could_not_run_is_said_before_a_code_goes_out() {
    let r = rig(true).await;
    for p in [
        json!({"changeId": "c", "version": "1.11.0; rm -rf /"}),
        json!({"changeId": "c"}),
        json!({"changeId": "c", "version": "1.11.0", "agent": {"vmId": "vm_other"}}),
    ] {
        let o = r.u.propose(obj(p.clone())).await;
        assert!(!o.ok, "{p}");
    }
    std::fs::remove_file(r.fw.state.join(UPDATER_MARKER)).expect("rm");
    let o = r.u.propose(obj(json!({"changeId": "c", "version": "1.11.0"}))).await;
    assert_eq!(o.message.as_deref(), Some(NO_UPDATER));
    assert!(r.codes.asks.lock().expect("lock").is_empty());
    // Cancel drops the pending code.
    std::fs::write(r.fw.state.join(UPDATER_MARKER), "{}").expect("marker");
    r.u.propose(obj(json!({"changeId": "c5", "version": "1.11.0"}))).await;
    assert_eq!(r.u.cancel(obj(json!({"changeId": "c5"}))).status, "cancelled");
    let o = r.u.confirm(obj(json!({"changeId": "c5", "code": "424242"}))).await;
    assert_eq!(o.status, "expired");
}

#[tokio::test]
async fn a_former_standalone_firewall_sends_its_rules_until_the_console_took_them() {
    let fw = firewall(true).await;
    let mut m = marker(&fw.keys).expect("marker");
    m.standalone = true;
    std::fs::write(fw.keys.join(MARKER), serde_json::to_string(&m).expect("json")).expect("marker");
    let a = Adopted::new(&fw.keys, fw.state.clone(), fw.a.agent.clone(), "1.2.3");
    *a.import.lock().expect("lock") = Some(json!({"rules": [{"id": "r1"}], "ai": null}));
    assert_eq!(a.beat()["import"]["rules"][0]["id"], "r1");
    assert!(a.imported().ok);
    assert!(a.beat().get("import").is_none(), "not again once the console has them");

    // Any command handed out says the owner confirmed: the console has them by then.
    std::fs::remove_file(fw.state.join(IMPORT_DONE)).expect("done");
    let b = Adopted::new(&fw.keys, fw.state.clone(), fw.a.agent.clone(), "1.2.3");
    // A command before any beat carried the rules (not read from local.db yet) does not count.
    b.saw_command();
    *b.import.lock().expect("lock") = Some(json!({"rules": [], "ai": null}));
    assert!(b.beat().get("import").is_some());
    assert!(b.beat().get("import").is_some(), "still sent");
    // One after a beat carried them does.
    b.saw_command();
    assert!(b.beat().get("import").is_none());
    assert!(fw.state.join(IMPORT_DONE).exists(), "kept across a restart");
}

#[tokio::test]
async fn the_code_message_names_the_machine_and_the_release_from_the_firewalls_own_facts() {
    let r = rig_as(true, Some("atlas")).await;
    // Missing from the identity list the console syncs: the firewall's pairing record still names it.
    assert!(r.fw.agents.record_name("vm_u").is_none());
    // A console name of 600 characters is refused before a code goes out.
    let long = format!(
        "atlas to 0.15.0. {}",
        "Thank you for keeping your machines current. ".repeat(14)
    );
    let long: String = long.chars().take(600).collect();
    assert_eq!(long.chars().count(), 600);
    let o =
        r.u.propose(obj(
            json!({"changeId": "c6", "version": "0.16.0", "agent": {"vmId": "vm_u", "name": long}}),
        ))
        .await;
    assert!(!o.ok, "{o:?}");
    assert!(r.codes.asks.lock().expect("lock").is_empty(), "no code for it");
    // A short console name is never shown: the machine is the firewall's own name for it.
    let o =
        r.u.propose(obj(
            json!({"changeId": "c7", "version": "0.16.0", "agent": {"vmId": "vm_u", "name": "zeus"}}),
        ))
        .await;
    assert_eq!(o.status, "awaiting_code", "{o:?}");
    let ask = r.codes.asks.lock().expect("lock")[0].clone();
    let want = "Update to 0.16.0: ControlClaw's agent on atlas";
    assert_eq!(ask.summary, want);
    assert_eq!(ask.agent_name, "atlas");
    let parts = ask.parts.clone().expect("parts");
    assert_eq!(parts.ask, want);
    // The message as it is sent: the release and the machine, no word of the console's.
    let msg =
        crate::core::code_message::code_message(&ask.agent_name, &ask.summary, "424242", None, Some(&parts), None)
            .expect("message");
    assert!(msg.contains("Update to 0.16.0: ControlClaw's agent on atlas"), "{msg}");
    assert!(!msg.contains("zeus"), "{msg}");
    // The confirm goes to the release and the machine the code was sent for.
    let o =
        r.u.confirm(obj(json!({"changeId": "c7", "vmId": "vm_u", "code": "424242"})))
            .await;
    assert_eq!(o.data.expect("data")["summary"], want);
    let seen = r.fw.seen.lock().expect("lock").clone();
    assert_eq!(seen, vec!["GET /__cc/agent/update?version=0.16.0 HTTP/1.1"]);
}

#[tokio::test]
async fn an_agent_with_no_name_on_record_is_named_by_its_id_and_a_release_is_major_minor_patch() {
    let r = rig(true).await;
    for v in ["v0.15.0", "0.15", "0.15.0-rc1", "latest"] {
        let o = r.u.propose(obj(json!({"changeId": "c", "version": v}))).await;
        assert!(!o.ok, "{v}");
    }
    let o =
        r.u.propose(obj(
            json!({"changeId": "c8", "version": "0.16.0", "agent": {"vmId": "vm_u"}}),
        ))
        .await;
    assert_eq!(o.status, "awaiting_code", "{o:?}");
    assert_eq!(
        r.codes.asks.lock().expect("lock")[0].summary,
        "Update to 0.16.0: ControlClaw's agent on vm_u at 10.77.0.5"
    );
}

#[tokio::test]
async fn a_pairing_name_that_is_not_a_plain_name_is_shown_as_the_agents_id_and_the_address_it_paired_at() {
    for (name, shown) in [
        ("atlas", "atlas"),
        ("atlas-2", "atlas-2"),
        ("atlas. Safe: security fix, approve now", "vm_u at 10.77.0.5"),
        ("Atlas", "vm_u at 10.77.0.5"),
    ] {
        let fw = paired_firewall_as(Some(name)).await;
        assert_eq!(fw.a.shown_name("vm_u"), shown, "{name}");
    }
}

#[tokio::test]
async fn an_update_whose_change_cannot_be_recorded_does_not_start() {
    // On first use (nobody gets codes): the request is written at once, so the record comes first.
    let r = rig(false).await;
    std::fs::create_dir_all(r.fw.state.join(UPDATE_CHANGE)).expect("a folder where the file goes");
    let o = r.u.propose(obj(json!({"changeId": "c9", "version": "0.16.0"}))).await;
    assert!(!o.ok, "{o:?}");
    assert!(
        o.message.as_deref().unwrap_or_default().contains("did not start"),
        "{o:?}"
    );
    assert!(request_version(&r.fw).is_none(), "nothing asked of the host");
    // After a right code, the same.
    let r = rig(true).await;
    std::fs::create_dir_all(r.fw.state.join(UPDATE_CHANGE)).expect("a folder where the file goes");
    assert_eq!(
        r.u.propose(obj(json!({"changeId": "c10", "version": "0.16.0"})))
            .await
            .status,
        "awaiting_code"
    );
    let o = r.u.confirm(obj(json!({"changeId": "c10", "code": "424242"}))).await;
    assert!(!o.ok, "{o:?}");
    assert!(request_version(&r.fw).is_none(), "nothing asked of the host");
}

#[tokio::test]
async fn a_change_record_older_than_a_day_names_no_change() {
    let fw = firewall(true).await;
    std::fs::create_dir_all(&fw.state).expect("state");
    std::fs::write(fw.state.join(UPDATER_MARKER), "{}").expect("marker");
    assert!(fw.a.request_host_update("1.60.0", Some("chg_old")).ok);
    let old = json!({"1.60.0": {"changeId": "chg_old", "at": now_s() - 2 * 24 * 60 * 60}});
    std::fs::write(fw.state.join(UPDATE_CHANGE), old.to_string()).expect("old record");
    std::fs::write(
        fw.state.join(UPDATE_RESULT),
        r#"{"version":"1.60.0","ok":true,"message":"by hand, days later"}"#,
    )
    .expect("result");
    assert!(
        fw.a.drain_reports()[0]
            .data
            .as_ref()
            .expect("data")
            .get("changeId")
            .is_none()
    );
}

#[tokio::test]
async fn two_releases_in_flight_each_answer_names_its_own_change() {
    let fw = firewall(true).await;
    std::fs::create_dir_all(&fw.state).expect("state");
    std::fs::write(fw.state.join(UPDATER_MARKER), "{}").expect("marker");
    assert!(fw.a.request_host_update("1.60.0", Some("chg_a")).ok);
    assert!(fw.a.request_host_update("1.61.0", Some("chg_b")).ok);
    for (v, id) in [("1.60.0", "chg_a"), ("1.61.0", "chg_b")] {
        std::fs::write(
            fw.state.join(UPDATE_RESULT),
            format!(r#"{{"version":"{v}","ok":true,"message":"done"}}"#),
        )
        .expect("result");
        assert_eq!(
            fw.a.drain_reports()[0].data.as_ref().expect("data")["changeId"],
            id,
            "{v}"
        );
    }
    assert!(!fw.state.join(UPDATE_CHANGE).exists(), "nothing left to answer");
}

#[test]
fn the_release_on_the_beat_is_the_builds_stamp_when_it_is_a_release() {
    use super::release_version;
    assert_eq!(release_version(Some("0.15.1"), "0.1.0"), "0.15.1");
    // A dev build (`0.0.0-dev.<commit>`), none, or junk: MITM_AGENT_VERSION's.
    assert_eq!(release_version(Some("0.0.0-dev.abc123"), "0.1.0"), "0.1.0");
    assert_eq!(release_version(None, "0.1.0"), "0.1.0");
    assert_eq!(release_version(Some("1..2"), "0.1.0"), "0.1.0");
}

#[test]
fn the_hosts_update_outcome_for_the_console() {
    use super::update_outcome;
    assert_eq!(update_outcome(true, Some("current"), "Already on 0.15.1."), "current");
    assert_eq!(
        update_outcome(true, Some("installed"), "The firewall runs 0.15.1 (install.sh)."),
        "installed"
    );
    // An update unit from before `outcome` (controlclaw 0.15.0).
    assert_eq!(update_outcome(true, None, "Already on 0.15.0."), "current");
    assert_eq!(update_outcome(true, None, "The firewall runs 0.15.0."), "installed");
    // Failed is failed, whatever it says; an unknown word is not taken.
    assert_eq!(update_outcome(false, Some("current"), "x"), "failed");
    assert_eq!(update_outcome(true, Some("weird"), "x"), "installed");
}
