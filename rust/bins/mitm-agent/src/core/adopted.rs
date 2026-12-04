//! A firewall the console did not create, once it has joined (`mitm-agent adopt`,
//! docs/plans/byoc.md): pairing in SaaS mode, the commands only an adopted firewall runs and the beat
//! fields it adds (the contract's "Adopted firewalls (BYOC)").
//!
//! - `KEYS_DIR/adopted.json` says this firewall is adopted. Without it every command here refuses
//!   and nothing is added to the beat.
//! - Pairing runs as on a standalone firewall (`cc_local::pairing`, `local_pair::serve`), on the
//!   pairing tables of `STATE_DIR/local.db`. A code is minted for the console's agent row
//!   (`agents.pair-code`), so the agent gets the console's id.
//! - The firewall calls an agent at the address it paired at, from its own record: the console's map
//!   names agents, it does not say where they are ([`super::identities::Agents::set_paired`]).

use std::net::SocketAddrV4;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use cc_contracts::adopt::{AdoptedBeat, CALL_ROUTES, Call, PagesAddress, PairCode, PairedAgent, Unpair, Update};
use cc_local::Db;
use cc_local::pairing::{self, CodeFor};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::app::Registry;
use crate::commands::{CommandOutcome, CommandResult};

use super::agent_client::{AgentClient, AgentTarget};

pub const MARKER: &str = "adopted.json";
/// The settings the install reads at each start (`MITM_MODE=saas`, the console's URLs, the ids).
pub const ENV_FILE: &str = "adopted.env";
/// In `STATE_DIR`: the firewall asks its host to update it; the host's unit answers.
pub const UPDATE_REQUEST: &str = "update-request.json";
pub const UPDATE_RESULT: &str = "update-result.json";
/// In `STATE_DIR`: the console's change an update request was written for (`adopted-update.*`).
pub const UPDATE_CHANGE: &str = "update-change.json";
/// How long a recorded change waits for the host's answer.
const UPDATE_CHANGE_MAX_S: i64 = 24 * 60 * 60;
/// In `STATE_DIR`, written by the host's `controlclaw-update` unit when it is installed.
pub const UPDATER_MARKER: &str = "updater.json";
/// In `STATE_DIR`: the console took the rules a former standalone firewall brought (`adopted.imported`).
pub const IMPORT_DONE: &str = "import-done.json";
const CALL_TIMEOUT_MS: u64 = 25_000;
/// `adopted.update` and `agent.call update`: an update goes through `adopted-update.*`.
pub const NEEDS_CODE: &str = "This update needs your firewall's confirmation code now. Press Update again.";
pub const NO_UPDATER: &str =
    "This firewall's host has no update unit: run `controlclaw update` on it, or install it again with this version.";

/// `KEYS_DIR/adopted.json`, written by `mitm-agent adopt`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Marker {
    pub vm_id: String,
    pub organization_id: String,
    pub console_url: String,
    pub adopted_at: i64,
    /// `docker` or `host`.
    #[serde(default)]
    pub install: String,
    /// It ran standalone before joining.
    #[serde(default)]
    pub standalone: bool,
}

pub fn marker(keys_dir: &Path) -> Option<Marker> {
    let text = std::fs::read_to_string(keys_dir.join(MARKER)).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn state_dir() -> PathBuf {
    std::env::var("STATE_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| super::env::STANDALONE_STATE_DIR.into())
        .into()
}

fn now_s() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub struct Adopted {
    keys_dir: PathBuf,
    state_dir: PathBuf,
    marker: Option<Marker>,
    db: OnceLock<Option<Arc<Db>>>,
    agent: AgentClient,
    agent_version: String,
    import: Mutex<Option<Value>>,
    /// The control plane handed out a command since start ([`note_command`]).
    command_seen: std::sync::atomic::AtomicBool,
    /// A malformed `update-result.json` was logged (once).
    bad_result_said: std::sync::atomic::AtomicBool,
    /// A beat carried `import` since start: a command after that is one the console handed out
    /// once it had the rules.
    import_sent: std::sync::atomic::AtomicBool,
    paired_cache: Mutex<Option<(std::time::Instant, std::collections::HashMap<String, SocketAddrV4>)>>,
}

/// How old the copy of the pairing record [`Adopted::paired_addr`] reads may be.
const PAIRED_CACHE: std::time::Duration = std::time::Duration::from_secs(3);

impl Adopted {
    pub fn new(keys_dir: &Path, state_dir: PathBuf, agent: AgentClient, agent_version: &str) -> Arc<Self> {
        Arc::new(Self {
            keys_dir: keys_dir.to_path_buf(),
            marker: marker(keys_dir),
            state_dir,
            db: OnceLock::new(),
            agent,
            agent_version: agent_version.to_string(),
            import: Mutex::new(None),
            command_seen: std::sync::atomic::AtomicBool::new(false),
            bad_result_said: std::sync::atomic::AtomicBool::new(false),
            import_sent: std::sync::atomic::AtomicBool::new(false),
            paired_cache: Mutex::new(None),
        })
    }

    pub fn adopted(&self) -> bool {
        self.marker.is_some()
    }

    /// The pairing tables, opened at first use; `None` when not adopted or it would not open.
    pub fn db(&self) -> Option<Arc<Db>> {
        self.db
            .get_or_init(|| {
                self.marker.as_ref()?;
                let _ = std::fs::create_dir_all(&self.state_dir);
                let path = self.state_dir.join(super::local_cp::DB_FILE);
                match Db::open(&path) {
                    Ok(db) => Some(Arc::new(db)),
                    Err(e) => {
                        tracing::error!("[adopted] {}: {e}", path.display());
                        None
                    }
                }
            })
            .clone()
    }

    /// Where an agent this firewall paired is: its `agent_addr`, else `<address>:3100`.
    /// Read every call to an agent: from a copy of the pairing record a few seconds old at most
    /// (pairing happens on the pairing endpoint; an unpairing here drops the copy at once).
    pub fn paired_addr(&self, vm_id: &str) -> Option<SocketAddrV4> {
        let mut cache = self.paired_cache.lock().unwrap_or_else(|e| e.into_inner());
        let fresh = cache.as_ref().is_some_and(|(at, _)| at.elapsed() < PAIRED_CACHE);
        if !fresh {
            *cache = Some((std::time::Instant::now(), self.load_paired()));
        }
        cache.as_ref().and_then(|(_, m)| m.get(vm_id).copied())
    }

    /// How this firewall names a paired agent in a code's message. The name in its pairing record when
    /// it is a plain name (lower-case letters, digits and `-`, at most 63): the console sends the
    /// agent's short name there, unique in the organization. Else its id and the address it paired at,
    /// a fact only this firewall has: an agent paired with a display name ("Atlas"), or with none.
    /// Set when the agent paired, never by the update being confirmed.
    pub fn shown_name(&self, vm_id: &str) -> String {
        let agent = self.paired_agents().into_iter().find(|a| a.vm_id == vm_id);
        if let Some(name) = agent.as_ref().and_then(|a| a.name.clone()).filter(|n| plain_name(n)) {
            return name;
        }
        match self.paired_addr(vm_id) {
            Some(addr) => format!("{vm_id} at {}", addr.ip()),
            None => vm_id.to_string(),
        }
    }

    fn forget_paired(&self) {
        *self.paired_cache.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    fn load_paired(&self) -> std::collections::HashMap<String, SocketAddrV4> {
        let Some(db) = self.db() else {
            return Default::default();
        };
        let c = db.lock();
        let Ok(mut q) =
            c.prepare("SELECT vm_id, agent_addr, private_ip FROM agents WHERE role IN ('openclaw', 'gbrain')")
        else {
            return Default::default();
        };
        q.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })
        .map(|rows| {
            rows.filter_map(Result::ok)
                .filter_map(|(vm, addr, ip)| {
                    let a = match addr {
                        Some(a) => a.parse().ok()?,
                        None => SocketAddrV4::new(ip?.parse().ok()?, pairing::AGENT_PORT),
                    };
                    Some((vm, a))
                })
                .collect()
        })
        .unwrap_or_default()
    }

    fn not_adopted() -> CommandOutcome {
        CommandOutcome::failed(
            "failed",
            "This firewall was not adopted by a console (no adopted.json).",
        )
    }

    fn parse<T: serde::de::DeserializeOwned>(p: Map<String, Value>) -> Result<T, Box<CommandOutcome>> {
        serde_json::from_value(Value::Object(p))
            .map_err(|e| Box::new(CommandOutcome::failed("failed", format!("Invalid payload: {e}"))))
    }

    pub fn pair_code(&self, p: Map<String, Value>) -> CommandOutcome {
        let Some(db) = self.db() else {
            return Self::not_adopted();
        };
        let p: PairCode = match Self::parse(p) {
            Ok(p) => p,
            Err(o) => return *o,
        };
        let f = CodeFor {
            name: p.name.as_deref(),
            ttl_min: p.ttl_min,
            agent_id: Some(&p.vm_id),
            role: Some("openclaw"),
            ..CodeFor::default()
        };
        match pairing::create_code(&db, &f) {
            Ok(c) => {
                tracing::info!("[adopted] pairing code made for {}", p.vm_id);
                let mut data = Map::new();
                data.insert("code".into(), json!(c.code));
                data.insert("expiresAt".into(), json!(c.expires_at));
                CommandOutcome {
                    ok: true,
                    status: "done".into(),
                    message: None,
                    data: Some(data),
                }
            }
            Err(e) => CommandOutcome::failed("failed", e),
        }
    }

    pub fn unpair(&self, p: Map<String, Value>) -> CommandOutcome {
        let Some(db) = self.db() else {
            return Self::not_adopted();
        };
        let p: Unpair = match Self::parse(p) {
            Ok(p) => p,
            Err(o) => return *o,
        };
        // Removes only, and the id is retired: the console cannot pair a machine of its own under
        // it afterwards (`pairing::retire`).
        let removed = match pairing::retire(&db, &p.vm_id) {
            Ok(r) => r,
            Err(e) => return CommandOutcome::failed("failed", e),
        };
        self.forget_paired();
        tracing::info!("[adopted] unpaired {} (was there: {removed})", p.vm_id);
        let mut data = Map::new();
        data.insert("removed".into(), json!(removed));
        CommandOutcome {
            ok: true,
            status: "done".into(),
            message: None,
            data: Some(data),
        }
    }

    pub async fn call(&self, p: Map<String, Value>) -> CommandOutcome {
        if !self.adopted() {
            return Self::not_adopted();
        }
        let p: Call = match Self::parse(p) {
            Ok(p) => p,
            Err(o) => return *o,
        };
        // An update replaces software on the machine: only after the person's code
        // (`adopted-update.confirm`), never on the console's word alone. Said plainly to a console
        // from before the code, which still sends it.
        if p.route == "update" {
            return CommandOutcome::failed("failed", NEEDS_CODE);
        }
        let Some((_, method, path)) = CALL_ROUTES.iter().find(|(n, _, _)| *n == p.route) else {
            return CommandOutcome::failed("failed", format!("No such route: {}", p.route));
        };
        self.call_agent(&p.vm_id, method, path).await
    }

    /// The paired agent's `GET /update?version=<v>`, once its code was right (or on first use).
    pub(super) async fn call_update(&self, vm_id: &str, version: &str) -> CommandOutcome {
        if !self.adopted() {
            return Self::not_adopted();
        }
        if !valid_version(version) {
            return CommandOutcome::failed("failed", "A release version, such as 1.52.0.");
        }
        self.call_agent(vm_id, "GET", &format!("/update?version={version}"))
            .await
    }

    async fn call_agent(&self, vm_id: &str, method: &str, path: &str) -> CommandOutcome {
        if self.paired_addr(vm_id).is_none() {
            return CommandOutcome::failed("failed", "This firewall has no agent paired under that id.");
        }
        let target = AgentTarget::new(vm_id, "");
        let body = (method == "POST").then(|| json!({}));
        match self
            .agent
            .console_within(&target, method, path, body.as_ref(), CALL_TIMEOUT_MS)
            .await
        {
            Ok(answer) => CommandOutcome {
                ok: true,
                status: "done".into(),
                message: None,
                data: Some(answer),
            },
            Err(e) => CommandOutcome::failed("failed", e.to_string()),
        }
    }

    pub fn pages_address(&self, p: Map<String, Value>) -> CommandOutcome {
        if !self.adopted() {
            return Self::not_adopted();
        }
        let p: PagesAddress = match Self::parse(p) {
            Ok(p) => p,
            Err(o) => return *o,
        };
        let name = p.name.trim().to_ascii_lowercase();
        if !super::access::plausible_hostname(&name) {
            return CommandOutcome::failed("failed", "A hostname or an IPv4 address, with no port.");
        }
        match cc_store::write_file(&self.keys_dir.join("vm_hostname"), name.as_bytes(), 0o644) {
            Ok(()) => CommandOutcome::done(format!("The firewall's pages are at https://{name}.")),
            Err(e) => CommandOutcome::failed("failed", e.to_string()),
        }
    }

    /// `adopted.update`, as a console before the code sent it: refused, the update needs the code
    /// (`adopted-update.propose`).
    pub fn update(&self, p: Map<String, Value>) -> CommandOutcome {
        if !self.adopted() {
            return Self::not_adopted();
        }
        if let Err(o) = Self::parse::<Update>(p) {
            return *o;
        }
        CommandOutcome::failed("failed", NEEDS_CODE)
    }

    /// Whether the host's update unit is installed (`updater.json`).
    pub(super) fn has_updater(&self) -> bool {
        self.state_dir.join(UPDATER_MARKER).exists()
    }

    /// Asks the host's update unit for `v` (`update-request.json`), once its code was right (or on
    /// first use).
    pub(super) fn request_host_update(&self, v: &str, change_id: Option<&str>) -> CommandOutcome {
        if !self.adopted() {
            return Self::not_adopted();
        }
        if !valid_version(v) {
            return CommandOutcome::failed("failed", "A release version, such as 1.52.0.");
        }
        if !self.has_updater() {
            return CommandOutcome::failed("failed", NO_UPDATER);
        }
        let _ = std::fs::create_dir_all(&self.state_dir);
        let request = json!({"version": v, "requested_at": now_s()});
        // Which change asked for it, for the host's answer (`drain_reports`), written before the
        // request: without it the console could not tell how the update went, so nothing starts. A
        // request written by hand on the machine has none, so its answer settles no change.
        let change_path = self.state_dir.join(UPDATE_CHANGE);
        let mut changes = self.changes();
        changes.remove(v);
        if let Some(id) = change_id {
            changes.insert(v.to_string(), json!({"changeId": id, "at": now_s()}));
        }
        if let Err(e) = self.write_changes(&changes) {
            tracing::error!("[adopted] {}: {e}", change_path.display());
            return CommandOutcome::failed(
                "failed",
                "Your firewall could not record this update, so it did not start it. Check the firewall's disk, then try again.",
            );
        }
        let _ = std::fs::remove_file(self.state_dir.join(UPDATE_RESULT));
        let written = cc_store::write_file(
            &self.state_dir.join(UPDATE_REQUEST),
            request.to_string().as_bytes(),
            0o644,
        );
        if written.is_err() {
            // No request, so no answer will come for this change: its record goes too.
            changes.remove(v);
            let _ = self.write_changes(&changes);
        }
        match written {
            Ok(()) => CommandOutcome {
                ok: true,
                status: "running".into(),
                message: Some(format!("Updating to {v}.")),
                data: None,
            },
            Err(e) => CommandOutcome::failed("failed", e.to_string()),
        }
    }

    /// `update-change.json`: release to `{changeId, at}`, without records older than a day (the host's
    /// update never takes that long, so such a record is not any answer's).
    fn changes(&self) -> Map<String, Value> {
        let text = std::fs::read_to_string(self.state_dir.join(UPDATE_CHANGE)).unwrap_or_default();
        let mut m = serde_json::from_str::<Map<String, Value>>(&text).unwrap_or_default();
        let now = now_s();
        m.retain(|_, c| {
            c.get("at")
                .and_then(Value::as_i64)
                .is_some_and(|at| now - at < UPDATE_CHANGE_MAX_S)
        });
        m
    }

    fn write_changes(&self, m: &Map<String, Value>) -> Result<(), String> {
        let path = self.state_dir.join(UPDATE_CHANGE);
        if m.is_empty() {
            return match std::fs::remove_file(&path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.to_string()),
            };
        }
        cc_store::write_file(&path, Value::Object(m.clone()).to_string().as_bytes(), 0o600).map_err(|e| e.to_string())
    }

    /// `adopted.imported`: the console took the rules this firewall brought; they are not sent again.
    /// A command came: the rules were taken only if a beat had carried them before it (a command can
    /// come in the answer to a beat built before the rules were read from `local.db`).
    pub fn saw_command(&self) {
        if self.import_sent.load(std::sync::atomic::Ordering::Relaxed) {
            self.command_seen.store(true, std::sync::atomic::Ordering::Relaxed);
        }
    }

    pub fn imported(&self) -> CommandOutcome {
        if !self.adopted() {
            return Self::not_adopted();
        }
        let _ = std::fs::create_dir_all(&self.state_dir);
        match cc_store::write_file(
            &self.state_dir.join(IMPORT_DONE),
            json!({"at": now_s()}).to_string().as_bytes(),
            0o644,
        ) {
            Ok(()) => CommandOutcome::done("The console has this firewall's rules."),
            Err(e) => CommandOutcome::failed("failed", e.to_string()),
        }
    }

    /// The host's answer to an update, once: `adopted.updated:<version>`.
    pub fn drain_reports(&self) -> Vec<CommandResult> {
        let path = self.state_dir.join(UPDATE_RESULT);
        let Ok(text) = std::fs::read_to_string(&path) else {
            return Vec::new();
        };
        // Not the host unit's answer (a half-written or damaged file): kept as it is, said once.
        let parsed = serde_json::from_str::<Value>(&text).ok().filter(|v| {
            v.get("version").and_then(Value::as_str).is_some_and(|s| !s.is_empty())
                && v.get("ok").and_then(Value::as_bool).is_some()
        });
        let Some(v) = parsed else {
            if !self.bad_result_said.swap(true, std::sync::atomic::Ordering::Relaxed) {
                tracing::error!("[adopted] {} is not an update result: left as it is", path.display());
            }
            return Vec::new();
        };
        self.bad_result_said.store(false, std::sync::atomic::Ordering::Relaxed);
        let _ = std::fs::rename(&path, self.state_dir.join("update-result.reported.json"));
        let version = v.get("version").and_then(Value::as_str).unwrap_or_default();
        let ok = v.get("ok").and_then(Value::as_bool).unwrap_or(false);
        let message: String = v
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .take(500)
            .collect();
        // The change this firewall wrote the request for, when the answer is for its release: the
        // console settles that change even when its `running` answer was lost in a restart.
        // One record per release, so an answer for an earlier release still finishing names its own
        // change and leaves the newer one in place.
        let mut changes = self.changes();
        let change_id = changes
            .remove(version)
            .and_then(|c| c.get("changeId").and_then(Value::as_str).map(str::to_string));
        if change_id.is_some() {
            let _ = self.write_changes(&changes);
        }
        let outcome = update_outcome(ok, v.get("outcome").and_then(Value::as_str), &message);
        let mut d = Map::new();
        if let Some(id) = change_id {
            d.insert("changeId".into(), json!(id));
        }
        d.insert("outcome".into(), json!(outcome));
        vec![CommandResult {
            command_id: format!("adopted.updated:{version}"),
            ok,
            status: if ok { "applied" } else { "failed" }.into(),
            message,
            data: Some(d),
        }]
    }

    pub fn paired_agents(&self) -> Vec<PairedAgent> {
        self.paired_agents_read().unwrap_or_default()
    }

    /// The agents paired here, or None when the store cannot be read: the beat then leaves
    /// `agents_paired` out, and the console reads nothing into it (control-plane-contract.md).
    pub fn paired_agents_read(&self) -> Option<Vec<PairedAgent>> {
        let db = self.db()?;
        let c = db.lock();
        let Ok(mut q) = c.prepare(
            "SELECT vm_id, public_key, agent_addr, private_ip, mode, wg_public_key, COALESCE(paired_at, created_at), name
             FROM agents WHERE role IN ('openclaw', 'gbrain') AND public_key IS NOT NULL ORDER BY created_at, vm_id",
        ) else {
            return None;
        };
        q.query_map([], |r| {
            let vm_id: String = r.get(0)?;
            Ok(PairedAgent {
                origin: origin_of(&vm_id).into(),
                vm_id,
                public_key: r.get(1)?,
                agent_addr: r.get(2)?,
                private_ip: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                mode: r.get(4)?,
                wg_public_key: r.get(5)?,
                paired_at: r.get(6)?,
                name: r.get(7)?,
            })
        })
        // One row that does not read (busy, damaged) fails the whole list: a list with a row
        // missing would tell the console that agent is not paired any more.
        .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
        .ok()
    }

    /// The beat's `adopted`, `agents_paired` and `import`.
    pub fn beat(&self) -> Map<String, Value> {
        let mut m = Map::new();
        let Some(marker) = &self.marker else { return m };
        let b = AdoptedBeat {
            version: release_version(option_env!("CC_BUILD_VERSION"), &self.agent_version),
            install: marker.install.clone(),
            updater: self.state_dir.join(UPDATER_MARKER).exists(),
        };
        m.insert("adopted".into(), serde_json::to_value(b).unwrap_or(Value::Null));
        // Every agent paired here, an empty list included: a row the list leaves out is not paired
        // any more. Left out only when the store cannot be read, which says nothing.
        if let Some(paired) = self.paired_agents_read() {
            m.insert(
                "agents_paired".into(),
                serde_json::to_value(paired).unwrap_or(Value::Null),
            );
        }
        // Until the console shows it took them: `adopted.imported`, or any command at all (the
        // console hands none out before This is my machine, and stores `import` before it), or a
        // day after joining.
        if marker.standalone
            && self.command_seen.load(std::sync::atomic::Ordering::Relaxed)
            && !self.state_dir.join(IMPORT_DONE).exists()
        {
            let _ = self.imported();
        }
        if marker.standalone
            && !self.state_dir.join(IMPORT_DONE).exists()
            && now_s() - marker.adopted_at < IMPORT_MAX_S
            && let Some(import) = self.import.lock().ok().and_then(|i| i.clone())
        {
            m.insert("import".into(), import);
            self.import_sent.store(true, std::sync::atomic::Ordering::Relaxed);
        }
        m
    }

    /// What a firewall that ran standalone brings: its own rules (not the ones it makes for its
    /// model keys and bots) and its AI review settings, from `local.db`.
    async fn load_import(self: &Arc<Self>) {
        let Some(db) = self.db() else { return };
        let old: Option<String> = db
            .lock()
            .query_row("SELECT vm_id FROM agents WHERE role = 'mitm'", [], |r| r.get(0))
            .optional()
            .ok()
            .flatten();
        let Some(old) = old else { return };
        let plane = cc_local::LocalControlPlane::new(db.clone());
        use cc_local::ControlPlane;
        let a = plane
            .call(
                &old,
                cc_local::Call {
                    method: "GET".into(),
                    path: "/api/vm-agent/egress-rules".into(),
                    query: String::new(),
                    body: None,
                },
            )
            .await;
        if a.status != 200 {
            tracing::error!(
                "[adopted] could not read this firewall's own rules for the console ({})",
                a.status
            );
            return;
        }
        let managed: Vec<String> = {
            let c = db.lock();
            cc_local::plane::managed_rules(&c)
                .unwrap_or_default()
                .iter()
                .filter_map(|r| r.get("id").and_then(Value::as_str).map(str::to_string))
                .collect()
        };
        let rules: Vec<Value> = a
            .body
            .get("rules")
            .and_then(Value::as_array)
            .map(|rs| {
                rs.iter()
                    .filter(|r| {
                        let id = r.get("id").and_then(Value::as_str).unwrap_or_default();
                        !managed.iter().any(|m| m == id)
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let ai = a.body.get("ai").cloned().unwrap_or(Value::Null);
        tracing::info!("[adopted] {} rule(s) of this firewall go to the console", rules.len());
        if let Ok(mut i) = self.import.lock() {
            *i = Some(json!({"rules": rules, "ai": ai}));
        }
    }
}

/// `firewall` for an id pairing made itself (`agent_` and 16 hex digits: a code with no console id),
/// `console` for the rest.
pub fn origin_of(vm_id: &str) -> &'static str {
    let own = vm_id
        .strip_prefix("agent_")
        .is_some_and(|h| h.len() == 16 && h.bytes().all(|b| b.is_ascii_hexdigit()));
    if own { "firewall" } else { "console" }
}

/// `^[a-z0-9][a-z0-9-]{0,62}$`, as the identity list's names.
pub fn plain_name(n: &str) -> bool {
    let b = n.as_bytes();
    !b.is_empty()
        && b.len() <= 63
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// What the host's update did, for the console (`data.outcome` on `adopted.updated:<version>`):
/// `installed`, `current` (on that release already: nothing installed) or `failed`, with the
/// reason in the result's `message`. The update unit says so itself (controlclaw 0.15.1 on); an
/// older one's answer is read from `ok` and its "Already on" message.
pub fn update_outcome(ok: bool, said: Option<&str>, message: &str) -> &'static str {
    match (ok, said) {
        (false, _) => "failed",
        (true, Some("current")) => "current",
        (true, Some("installed")) => "installed",
        (true, _) if message.starts_with("Already on ") => "current",
        (true, _) => "installed",
    }
}

/// The release this firewall runs, as its console shows it and compares updates with: the build's
/// stamp when it is a release (`major.minor.patch`, as `build-release.sh` sets it), else
/// `MITM_AGENT_VERSION` (which defaults to the crate's 0.1.0, no release).
pub fn release_version(stamp: Option<&str>, fallback: &str) -> String {
    match stamp {
        Some(v)
            if v.split('.').count() == 3
                && v.split('.')
                    .all(|p| !p.is_empty() && p.len() <= 6 && p.bytes().all(|b| b.is_ascii_digit())) =>
        {
            v.to_string()
        }
        _ => fallback.to_string(),
    }
}

/// A release version: letters, digits, `.`, `+` and `-`, at most 40.
pub fn valid_version(v: &str) -> bool {
    !v.is_empty() && v.len() <= 40 && v.bytes().all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
}

static ADOPTED: OnceLock<Arc<Adopted>> = OnceLock::new();

/// The longest a former standalone firewall sends its rules for.
const IMPORT_MAX_S: i64 = 24 * 60 * 60;

/// The control plane handed out a command (`commands::run`): on an adopted firewall, the owner
/// confirmed it.
pub fn note_command() {
    if let Some(a) = ADOPTED.get() {
        a.saw_command();
    }
}

pub fn register(reg: &mut Registry, core: &Arc<super::Core>) {
    let app = &core.app;
    let a = Adopted::new(
        &app.config.keys_dir,
        state_dir(),
        core.agent.clone(),
        &app.config.agent_version,
    );
    if a.adopted() && app.config.mode.saas() {
        let x = a.clone();
        core.agents.set_paired(Arc::new(move |vm| x.paired_addr(vm)));
    }
    let x = a.clone();
    reg.commands.handle("agents.pair-code", move |p| {
        let x = x.clone();
        async move { x.pair_code(p) }
    });
    let x = a.clone();
    reg.commands.handle("agents.unpair", move |p| {
        let x = x.clone();
        async move { x.unpair(p) }
    });
    let x = a.clone();
    reg.commands.handle("agent.call", move |p| {
        let x = x.clone();
        async move { x.call(p).await }
    });
    let x = a.clone();
    reg.commands.handle("pages.address", move |p| {
        let x = x.clone();
        async move { x.pages_address(p) }
    });
    let x = a.clone();
    reg.commands.handle("adopted.imported", move |_| {
        let x = x.clone();
        async move { x.imported() }
    });
    let x = a.clone();
    reg.commands.handle("adopted.update", move |p| {
        let x = x.clone();
        async move { x.update(p) }
    });
    // The update of this firewall or of an agent it paired, on the firewall's code.
    let u = Arc::new(super::adopted_update::AdoptedUpdates::new(
        a.clone(),
        core.kit("adopted-update"),
    ));
    let x = u.clone();
    reg.commands.handle("adopted-update.propose", move |p| {
        let x = x.clone();
        async move { x.propose(p).await }
    });
    let x = u.clone();
    reg.commands.handle("adopted-update.confirm", move |p| {
        let x = x.clone();
        async move { x.confirm(p).await }
    });
    reg.commands.handle("adopted-update.cancel", move |p| {
        let x = u.clone();
        async move { x.cancel(p) }
    });
    // Tells the console an update here needs the code (an older one, Rust 1.10.0 and before, started one without).
    let x = a.clone();
    core.beat.feature("adopted_update_code", move || x.adopted());
    let x = a.clone();
    reg.commands
        .status(&["adopted", "agents_paired", "import"], move || x.beat());
    let x = a.clone();
    reg.commands.reports(move || x.drain_reports());
    let _ = ADOPTED.set(a);
}

/// The pairing endpoint and the WireGuard peers, on an adopted firewall in SaaS mode.
pub async fn start(app: &crate::app::App) {
    let Some(a) = ADOPTED.get() else { return };
    if !a.adopted() || !app.config.mode.saas() {
        return;
    }
    let Some(db) = a.db() else { return };
    tracing::info!("[adopted] this firewall was adopted by a console; pairing is on");
    super::local_pair::serve(db, app.config.keys_dir.clone()).await;
    if a.marker.as_ref().is_some_and(|m| m.standalone) {
        let a = a.clone();
        tokio::spawn(async move { a.load_import().await });
    }
}

#[cfg(test)]
mod tests;
