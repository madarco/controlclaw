//! Adopting a firewall the console did not create (docs/plans/byoc.md, the contract's "Adopted
//! firewalls (BYOC)"): `POST /api/vm-agent/adopt`, the commands only an adopted firewall runs, and
//! the beat fields it adds. SaaS only.
//!
//! The exchange is pairing's (`cc_local::pairing`), pointed at the console: the code never crosses
//! the network, the request carries `HMAC-SHA256(code, REQUEST_TAG + request)` and the answer
//! `HMAC-SHA256(code, RESPONSE_TAG + adoption)`, which echoes the request's nonce.

use serde::{Deserialize, Serialize};

use crate::Extra;

pub const REQUEST_TAG: &str = "cc-adopt-v1 request\n";
pub const RESPONSE_TAG: &str = "cc-adopt-v1 response\n";
pub const PATH: &str = "/api/vm-agent/adopt";

/// What the box says about itself, under the proof.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AdoptFacts {
    pub hostname: String,
    pub os: String,
    pub arch: String,
    pub version: String,
    /// `docker` or `host`.
    pub install: String,
    /// It ran standalone before (its rules come with the first beats, as `import`).
    #[serde(default)]
    pub standalone: bool,
    #[serde(flatten)]
    pub extra: Extra,
}

/// Inside `request` (a JSON string, so the proof covers its exact bytes).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AdoptRequest {
    pub v: u32,
    /// 32 random bytes, hex: the answer must echo it.
    pub nonce: String,
    /// `mitm`.
    pub role: String,
    /// The firewall's Ed25519 public key (SPKI PEM), made on the box.
    pub public_key: String,
    /// sha256 (hex) of the CA certificate's DER.
    pub ca_fingerprint: String,
    pub facts: AdoptFacts,
    #[serde(flatten)]
    pub extra: Extra,
}

/// The body: `{request, proof}`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AdoptBody {
    pub request: String,
    pub proof: String,
}

/// Inside `adoption` (a JSON string, so the mac covers its exact bytes).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Adoption {
    pub v: u32,
    pub nonce: String,
    pub vm_id: String,
    pub organization_id: String,
    pub organization_name: String,
    /// The console's key for this firewall's row (SPKI PEM): the firewall pins it.
    pub saas_public_key: String,
    /// The console's origin; the endpoints are under it.
    pub console_url: String,
    /// Where browsers reach this firewall's pages: `KEYS_DIR/vm_hostname`. Null (or absent) when the
    /// console has no address it can trust for it: the admin sets one later (`pages.address`).
    #[serde(default, deserialize_with = "null_as_empty")]
    pub pages_address: String,
    #[serde(flatten)]
    pub extra: Extra,
}

/// The answer: `{adoption, mac}`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AdoptReply {
    pub adoption: String,
    pub mac: String,
}

// ---- commands (SaaS only, so not typed in `commands::ACTIONS`) ----

/// `agents.pair-code`: a pairing code for the console's agent row `vm_id`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairCode {
    pub vm_id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub ttl_min: Option<i64>,
    #[serde(flatten)]
    pub extra: Extra,
}

/// `agents.unpair`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Unpair {
    pub vm_id: String,
    #[serde(flatten)]
    pub extra: Extra,
}

/// The console routes `agent.call` reaches, and the method each is called with. Not `update`: an
/// update goes through the firewall's code (`adopted-update.*`).
pub const CALL_ROUTES: &[(&str, &str, &str)] = &[
    ("status", "GET", "/status"),
    ("health", "GET", "/health"),
    ("start", "POST", "/start"),
    ("stop", "POST", "/stop"),
    ("restart", "POST", "/restart"),
    // The channels' state and the pairings waiting for approval, as the console reads them.
    ("channels-status", "GET", "/channels/status"),
];

/// `agent.call`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Call {
    pub vm_id: String,
    pub route: String,
    #[serde(flatten)]
    pub extra: Extra,
}

/// `pages.address`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PagesAddress {
    pub name: String,
    #[serde(flatten)]
    pub extra: Extra,
}

/// `adopted.update`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    pub version: String,
    #[serde(flatten)]
    pub extra: Extra,
}

// ---- beat fields ----

/// One entry of `agents_paired`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PairedAgent {
    pub vm_id: String,
    pub public_key: String,
    #[serde(default)]
    pub agent_addr: Option<String>,
    pub private_ip: String,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wg_public_key: Option<String>,
    pub paired_at: i64,
    /// The name it paired with (the code's, else the machine's own `--name`), for the console to
    /// show an agent the firewall paired itself by.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `console` when it paired with a code the console asked for (`agents.pair-code`), so its id is
    /// the console's; `firewall` when with one made on the firewall itself (`mitm-agent pair-code`, as
    /// `controlclaw up` does, or before the firewall joined): its id is pairing's own `agent_<hex>`.
    pub origin: String,
}

/// `adopted`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AdoptedBeat {
    pub version: String,
    pub install: String,
    pub updater: bool,
}

/// `import`: what a firewall that ran standalone brings.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Import {
    pub rules: Vec<crate::rules::Rule>,
    #[serde(default)]
    pub ai: Option<crate::control_plane::AiSettings>,
}

/// A string the console may send as `null`: read as empty.
fn null_as_empty<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    Ok(Option::<String>::deserialize(d)?.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_call_route_is_a_console_route() {
        for (name, method, path) in CALL_ROUTES {
            assert!(["GET", "POST"].contains(method), "{name}");
            // Each is a route of the vm-agent's own, named after it.
            let expected = if *name == "channels-status" {
                "/channels/status".to_string()
            } else {
                format!("/{name}")
            };
            assert_eq!(*path, expected);
        }
    }

    #[test]
    fn an_adoption_round_trips() {
        let a = Adoption {
            v: 1,
            nonce: "aa".repeat(32),
            vm_id: "vm_1".into(),
            organization_id: "org_1".into(),
            organization_name: "Acme".into(),
            saas_public_key: "PEM".into(),
            console_url: "https://console.example".into(),
            pages_address: "fw.example.com".into(),
            extra: Extra::default(),
        };
        let back: Adoption = serde_json::from_str(&serde_json::to_string(&a).expect("json")).expect("parse");
        assert_eq!(a, back);
    }

    #[test]
    fn an_adoption_with_no_pages_address_reads_as_empty() {
        let mut v = serde_json::to_value(Adoption {
            v: 1,
            nonce: "aa".repeat(32),
            vm_id: "vm_1".into(),
            organization_id: "org_1".into(),
            ..Default::default()
        })
        .expect("json");
        v["pages_address"] = serde_json::Value::Null;
        let a: Adoption = serde_json::from_value(v.clone()).expect("null");
        assert_eq!(a.pages_address, "");
        v.as_object_mut().expect("object").remove("pages_address");
        let b: Adoption = serde_json::from_value(v).expect("absent");
        assert_eq!(b.pages_address, "");
    }
}
