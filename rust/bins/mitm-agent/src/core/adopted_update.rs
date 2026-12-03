//! Updating a machine the organization runs (BYOC), on the firewall's code (byoc.md). The console
//! names the release; the firewall sends the person a code with a summary that names the machine and
//! the release, and only a right code makes it ask the host's update unit (this firewall) or the
//! paired agent (`GET /update?version=`). The release is the one the code was sent for, never one the
//! confirm carries. With nobody set to get codes it applies on first use, as an update of a box
//! ControlClaw created does.
//!
//! `adopted.update` and `agent.call update`, which started an update with no code, are refused
//! ([`super::adopted::NEEDS_CODE`]).

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::adopted::{Adopted, NO_UPDATER, valid_version};
use super::code_message::CodeParts;
use super::kit::{CHANNELS_UNREADABLE, Kit, awaiting, fail, obj, ok, text};
use crate::commands::CommandOutcome;
use crate::contracts::{CodeAsk, CodeCheck, CodeSent};

const SCOPE_PREFIX: &str = "adopted-update:";
/// The scope of this firewall's own update.
const SELF: &str = "self";
const NOT_PAIRED: &str = "This firewall has no agent paired under that id.";

/// What is being updated: this firewall, or an agent it paired.
#[derive(Debug, Clone, PartialEq)]
enum Target {
    Firewall,
    /// `shown`: the firewall's own name for it (its pairing record), else its id. Never the console's.
    Agent {
        vm_id: String,
        shown: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
struct Proposal {
    change_id: String,
    version: String,
    target: Target,
}

impl Proposal {
    fn scope(&self) -> String {
        scope(match &self.target {
            Target::Firewall => None,
            Target::Agent { vm_id, .. } => Some(vm_id),
        })
    }

    /// What the code's message asks, from this firewall's facts only, the release first so no cut
    /// can take it off.
    fn summary(&self) -> String {
        match &self.target {
            Target::Firewall => format!("Update to {}: the software on your firewall", self.version),
            Target::Agent { shown, .. } => format!("Update to {}: ControlClaw's agent on {shown}", self.version),
        }
    }

    /// Kept with the code (in this process, never sent): read back by [`stored`].
    fn to_json(&self) -> Value {
        let mut m = obj(&[("changeId", json!(self.change_id)), ("version", json!(self.version))]);
        if let Target::Agent { vm_id, shown } = &self.target {
            m.insert("agent".into(), json!({"vmId": vm_id, "shown": shown}));
        }
        Value::Object(m)
    }
}

fn scope(vm_id: Option<&String>) -> String {
    format!("{SCOPE_PREFIX}{}", vm_id.map_or(SELF, String::as_str))
}

/// The longest console name `adopted-update.propose` takes. It is never shown: a longer one is a
/// console that is not ours, refused before a code goes out.
pub const NAME_MAX: usize = 63;

/// A release as the host's update unit takes it: `major.minor.patch` and nothing else (its
/// `requestedVersion`). Anything else would be refused there after the code was spent.
pub fn release_version(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 6 && p.bytes().all(|b| b.is_ascii_digit()))
}

/// `{changeId, version, agent?: {vmId, name?}}`; no `agent` is this firewall. `shown` gives the
/// firewall's own name for an agent; the console's `name` is checked and then dropped.
fn parse(p: &Map<String, Value>, shown: impl Fn(&str) -> String) -> Result<Proposal, String> {
    let (Some(change_id), Some(version)) = (text(p, "changeId"), text(p, "version")) else {
        return Err("malformed adopted-update.propose payload".into());
    };
    let version = version.trim().to_string();
    if !release_version(&version) || !valid_version(&version) {
        return Err("A release version as major.minor.patch, such as 0.15.0.".into());
    }
    let target = match p.get("agent").and_then(Value::as_object) {
        None => Target::Firewall,
        Some(a) => {
            let Some(vm_id) = text(a, "vmId") else {
                return Err("malformed adopted-update.propose payload".into());
            };
            if let Some(name) = text(a, "name")
                && (name.chars().count() > NAME_MAX || name.chars().any(char::is_control))
            {
                return Err(format!(
                    "An agent's name of at most {NAME_MAX} characters, on one line."
                ));
            }
            Target::Agent {
                shown: shown(&vm_id),
                vm_id,
            }
        }
    };
    Ok(Proposal {
        change_id,
        version,
        target,
    })
}

/// A proposal read back after its code: everything in it was this firewall's.
fn stored(p: &Value) -> Option<Proposal> {
    let o = p.as_object()?;
    let shown = o
        .get("agent")
        .and_then(|a| a.get("shown"))
        .and_then(Value::as_str)
        .map(str::to_string);
    parse(o, |vm| shown.clone().unwrap_or_else(|| vm.to_string())).ok()
}

pub struct AdoptedUpdates {
    adopted: Arc<Adopted>,
    kit: Kit,
}

impl AdoptedUpdates {
    pub fn new(adopted: Arc<Adopted>, kit: Kit) -> Self {
        Self { adopted, kit }
    }

    /// What could not run even with a right code, said before a code goes out.
    fn precheck(&self, p: &Proposal) -> Result<(), &'static str> {
        match &p.target {
            Target::Firewall if !self.adopted.has_updater() => Err(NO_UPDATER),
            Target::Agent { vm_id, .. } if self.adopted.paired_addr(vm_id).is_none() => Err(NOT_PAIRED),
            _ => Ok(()),
        }
    }

    /// The host's update unit (`running`, the outcome comes as `adopted.updated:<v>`), or the
    /// agent's `GET /update` (`applied`: it took the update).
    async fn apply(&self, p: &Proposal) -> CommandOutcome {
        match &p.target {
            Target::Firewall => self.adopted.request_host_update(&p.version, Some(&p.change_id)),
            Target::Agent { vm_id, .. } => {
                let o = self.adopted.call_update(vm_id, &p.version).await;
                if o.ok {
                    CommandOutcome {
                        status: "applied".into(),
                        ..o
                    }
                } else {
                    o
                }
            }
        }
    }

    /// The apply's outcome with the change's facts on it.
    fn with(mut o: CommandOutcome, extra: Map<String, Value>) -> CommandOutcome {
        let mut d = o.data.take().unwrap_or_default();
        d.extend(extra);
        o.data = Some(d);
        o
    }

    pub async fn propose(&self, payload: Map<String, Value>) -> CommandOutcome {
        if !self.adopted.adopted() {
            return CommandOutcome::failed(
                "failed",
                "This firewall was not adopted by a console (no adopted.json).",
            );
        }
        let p = match parse(&payload, |vm| self.adopted.shown_name(vm)) {
            Ok(p) => p,
            Err(e) => return CommandOutcome::failed("failed", e),
        };
        let summary = p.summary();
        let data = obj(&[("changeId", json!(p.change_id)), ("summary", json!(summary))]);
        if let Err(e) = self.precheck(&p) {
            return fail("failed", e, data);
        }
        let Some(routes) = self.kit.routes() else {
            return fail("failed", CHANNELS_UNREADABLE, data);
        };
        let scope = p.scope();
        if routes.is_empty() {
            self.kit.consent.forget(&scope);
            tracing::info!("[adopted-update] no code recipient: {summary} on first use");
            let mut d = data;
            d.insert("tofu".into(), json!(true));
            return Self::with(self.apply(&p).await, d);
        }
        // The whole message is this firewall's own facts: the release and the machine as its pairing
        // record has it. Nothing in it came from the console.
        let agent_name = match &p.target {
            Target::Firewall => "your firewall".to_string(),
            Target::Agent { shown, .. } => shown.clone(),
        };
        let sent = self
            .kit
            .consent
            .send(CodeAsk {
                scope,
                change_id: p.change_id.clone(),
                proposal: p.to_json(),
                agent_name,
                summary: summary.clone(),
                routes,
                parts: Some(CodeParts {
                    ask: summary,
                    ..Default::default()
                }),
                recovery: true,
                ..Default::default()
            })
            .await;
        if let CodeSent::Sent { sent_via, .. } = &sent {
            tracing::info!("[adopted-update] code sent via {sent_via}");
        }
        awaiting(sent, data)
    }

    /// `{changeId, vmId?, code}`: no `vmId` is this firewall.
    pub async fn confirm(&self, payload: Map<String, Value>) -> CommandOutcome {
        let Some(change_id) = text(&payload, "changeId") else {
            return CommandOutcome::failed("failed", "malformed adopted-update.confirm payload");
        };
        let vm_id = text(&payload, "vmId");
        let code = text(&payload, "code").unwrap_or_default();
        let data = obj(&[("changeId", json!(change_id))]);
        match self.kit.consent.verify(&scope(vm_id.as_ref()), &change_id, &code) {
            CodeCheck::Expired => fail("expired", "No update is waiting for a code, or the code expired.", data),
            CodeCheck::Wrong { tries_left } => {
                let mut d = data;
                d.insert("attemptsLeft".into(), json!(tries_left));
                fail("invalid_code", "Wrong code.", d)
            }
            CodeCheck::Ok { proposal, sent_via } => {
                let Some(p) = stored(&proposal) else {
                    return CommandOutcome::failed("failed", "That change could not be read.");
                };
                let mut d = data;
                d.insert("summary".into(), json!(p.summary()));
                d.insert("sentVia".into(), json!(sent_via));
                d.insert("tofu".into(), json!(false));
                Self::with(self.apply(&p).await, d)
            }
        }
    }

    pub fn cancel(&self, payload: Map<String, Value>) -> CommandOutcome {
        let change_id = text(&payload, "changeId");
        self.kit
            .consent
            .cancel(&scope(text(&payload, "vmId").as_ref()), change_id.as_deref());
        ok("cancelled", obj(&[("changeId", super::kit::null_or(change_id))]))
    }
}
