//! `mitm-agent adopt --console <url>`: this firewall joins a console that did not create it
//! (docs/plans/byoc.md, the contract's `POST /api/vm-agent/adopt`).
//!
//! The code is read from stdin (its first line) or `--code-file`, never from the command line. The
//! exchange is pairing's: only HMACs cross the network, and the console's key is taken only from an
//! answer whose mac checks and which echoes this request's nonce. Then, in `KEYS_DIR`:
//! `saas_public_key.pem`, `vm_id`, `vm_hostname` (where browsers reach the pages), `adopted.json`
//! and `adopted.env`, the settings the install reads at its next start (`MITM_MODE=saas`, the ids,
//! the console's endpoints). The firewall's own key never leaves it.
//!
//! A firewall that ran standalone keeps what it holds: its encrypted stores are bound to its
//! organization and id (`{org}:{box}:<store>`), so each is sealed again for the console's, and its
//! rules go to the console with its first beats (`adopted::Adopted::beat`, `import`).

use std::io::BufRead;
use std::path::{Path, PathBuf};

use base64::Engine;
use cc_contracts::adopt::{AdoptFacts, AdoptReply, AdoptRequest, Adoption, PATH, REQUEST_TAG, RESPONSE_TAG};
use cc_local::pairing::{hmac_hex, normalize};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::adopted::{ENV_FILE, MARKER, Marker};

/// Every store sealed with the box key under `{org}:{box}:<name>` (the names in this crate).
pub const STORES: &[&str] = &[
    "access",
    "agentmail",
    "apps-rules",
    "auto-update",
    "autoapprove-rules",
    "backup",
    "channels",
    "connectors",
    "content-rules",
    "disk-reseal",
    "doctor-key:v1",
    "drive",
    "email-rules",
    "exit",
    "gbrain",
    "google",
    "kill",
    "llm",
    "logins",
    "mcp-catalog",
    "mcp-servers",
    "meetings",
    "recovery-notices",
    "search",
    "secrets",
    "tailscale",
    "teamchat",
    "template-checks",
    "twilio-voice",
    "update-all",
    "webhooks",
];

fn usage() -> ! {
    eprintln!(
        "usage: mitm-agent adopt --console <url> [--code-file <file>] [--install docker|host] [--force]\n  The code from the console is read from stdin (its first line) or --code-file, never from the command line."
    );
    std::process::exit(2);
}

fn fail(msg: impl std::fmt::Display) -> ! {
    eprintln!("mitm-agent adopt: {msg}");
    std::process::exit(1);
}

/// The DER inside a PEM (the first block).
pub fn pem_der(pem: &str) -> Option<Vec<u8>> {
    let b64: String = pem
        .lines()
        .map(str::trim)
        .skip_while(|l| !l.starts_with("-----BEGIN"))
        .skip(1)
        .take_while(|l| !l.starts_with("-----END"))
        .collect();
    base64::engine::general_purpose::STANDARD.decode(b64).ok()
}

/// What the CLI prints and the console shows: sha256 of the key's SPKI DER, its first 16 bytes in
/// lower-case hex, by four (`ab12 cd34 …`).
pub fn key_fingerprint(public_pem: &str) -> Option<String> {
    let der = pem_der(public_pem)?;
    let hex = hex::encode(&Sha256::digest(&der)[..16]);
    Some(
        hex.as_bytes()
            .chunks(4)
            .map(|c| String::from_utf8_lossy(c).into_owned())
            .collect::<Vec<_>>()
            .join(" "),
    )
}

/// The settings `adopted.env` holds, for the console at `origin`.
pub fn env_file(a: &Adoption, origin: &str) -> String {
    let host = url::Url::parse(origin)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_default();
    let ep = |p: &str| format!("{origin}/api/vm-agent/{p}");
    let lines = [
        ("MITM_MODE", "saas".to_string()),
        ("ORG_ID", a.organization_id.clone()),
        ("BOX_ID", a.vm_id.clone()),
        ("MITM_TENANT", a.organization_id.clone()),
        ("FIREWALL_URL", ep("firewall")),
        ("STORE_URL", ep("store")),
        ("RULES_URL", ep("egress-rules")),
        ("IDENTITIES_URL", ep("identities")),
        ("PERMISSION_URL", ep("permission")),
        ("ACTIVITY_URL", ep("activity")),
        ("CA_URL", ep("ca")),
        ("WEBHOOKS_URL", ep("webhooks")),
        ("CONTROLPLANE_MCP_URL", format!("{origin}/api/mcp/agent")),
        ("MITM_CONTROL_PLANE_HOST", host),
    ];
    let mut out = String::from("# Written by mitm-agent adopt: this firewall's console. Read at each start.\n");
    for (k, v) in lines {
        out.push_str(&format!("{k}={v}\n"));
    }
    out
}

/// `origin` of a console URL as typed: `https://host[:port]`, no path. Plain HTTP is taken (a
/// console on the same machine or network); the HMAC holds there too.
pub fn console_origin(raw: &str) -> Result<String, String> {
    let u = url::Url::parse(raw.trim()).map_err(|_| format!("--console: a URL, not {raw}"))?;
    let Some(host) = u.host_str() else {
        return Err(format!("--console: an https URL, not {raw}"));
    };
    match u.scheme() {
        "https" => {}
        // Plain HTTP only to this machine: anywhere else the firewall's control traffic would cross
        // the network in clear.
        "http" if matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1") => {}
        "http" => {
            return Err(format!(
                "--console: {raw} is plain HTTP. Use https:// (plain http only for a console on this machine: localhost, 127.0.0.1 or [::1])."
            ));
        }
        _ => return Err(format!("--console: an https URL, not {raw}")),
    }
    Ok(u.origin().ascii_serialization())
}

/// Why this box looks like one a console created (cloud-init and our Ansible role), or `None`: the
/// files its first boot leaves in `KEYS_DIR`, or a SaaS firewall that was never adopted.
pub fn created_by_console(keys: &Path, saas: bool) -> Option<&'static str> {
    if keys.join(super::adopted::MARKER).exists() {
        return None;
    }
    for (file, why) in [
        ("register_api_url", "keys/register_api_url"),
        ("bootstrap_token", "keys/bootstrap_token"),
        ("config_api_url", "keys/config_api_url"),
    ] {
        if keys.join(file).exists() {
            return Some(why);
        }
    }
    if std::path::Path::new(super::provenance::PROVENANCE_PATH).exists() {
        return Some("the Ansible provenance file, /etc/controlclaw/provenance");
    }
    saas.then_some("it runs with MITM_MODE=saas and was never adopted")
}

/// An id the console names a firewall or an organization by: as its own ids, and safe in a file
/// name and on a settings line.
pub fn valid_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// In `KEYS_DIR`: the ids the stores are sealed for, and the ones they are to be sealed for.
pub const RESEAL_FILE: &str = "adopt-reseal.json";

/// At start, before any store is opened: the stores of a firewall that just joined (or moved to)
/// a console sealed again for the ids it now runs as. Only when this process runs as the ids the
/// file names, so a half-written adoption seals nothing; the file goes once done.
pub fn reseal_pending(config: &crate::app::Config, dirs: &[PathBuf]) -> Option<usize> {
    reseal_pending_at(
        &config.keys_dir,
        &config.box_key_path,
        (&config.org_id, &config.box_id),
        dirs,
    )
}

/// [`reseal_pending`] for a keys folder, a box key and the ids this process runs as.
pub fn reseal_pending_at(
    keys_dir: &Path,
    box_key_path: &Path,
    runs_as: (&str, &str),
    dirs: &[PathBuf],
) -> Option<usize> {
    let path = keys_dir.join(RESEAL_FILE);
    let text = std::fs::read_to_string(&path).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let s = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or_default().to_string();
    let (from, to) = ((s("from_org"), s("from_box")), (s("to_org"), s("to_box")));
    if to.0.is_empty() || to.1.is_empty() || runs_as != (to.0.as_str(), to.1.as_str()) {
        return None;
    }
    let box_key = match cc_crypto::secret_store::load_or_create_box_key(box_key_path, &|_| {}) {
        Ok(k) => k,
        Err(e) => {
            tracing::error!("[adopt] the box key: {e}; the stores are not sealed for the console");
            return None;
        }
    };
    let (done, failed) = rekey_stores(dirs, &box_key, (&from.0, &from.1), (&to.0, &to.1));
    tracing::info!("[adopt] {} store(s) sealed for {}:{}", done.len(), to.0, to.1);
    if failed.is_empty() {
        let _ = std::fs::remove_file(&path);
    } else {
        // Kept: the next start tries those again (the ones done no longer open with the old ids).
        for f in &failed {
            tracing::error!(
                "[adopt] {} could not be sealed for the console: tried again at the next start",
                f.display()
            );
        }
    }
    Some(done.len())
}

/// The ids the stores are sealed for now: a reseal still waiting (adopted, then `--force` before
/// the restart) keeps its `from`; else an earlier adoption's; else this firewall's own.
pub fn reseal_from(keys: &Path, own: (&str, &str)) -> (String, String) {
    let waiting = std::fs::read_to_string(keys.join(RESEAL_FILE))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| {
            let s = |k: &str| {
                v.get(k)
                    .and_then(|x| x.as_str())
                    .filter(|x| !x.is_empty())
                    .map(str::to_string)
            };
            Some((s("from_org")?, s("from_box")?))
        });
    match (waiting, super::adopted::marker(keys)) {
        (Some(w), _) => w,
        (None, Some(m)) => (m.organization_id, m.vm_id),
        (None, None) => (own.0.to_string(), own.1.to_string()),
    }
}

/// Seal each store bound to the old ids again for the new ones. Files that open with none of the
/// names are left as they are. A copy of each file changed is kept next to it (`.pre-adopt`).
/// Returns the files sealed again, and the ones that could not be read or written.
pub fn rekey_stores(
    dirs: &[PathBuf],
    box_key: &str,
    old: (&str, &str),
    new: (&str, &str),
) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut done = Vec::new();
    let mut failed = Vec::new();
    let mut files = Vec::new();
    for d in dirs {
        collect_enc(d, 3, &mut files);
    }
    files.sort();
    files.dedup();
    for f in files {
        let Ok(raw) = std::fs::read_to_string(&f) else {
            failed.push(f);
            continue;
        };
        let names = store_names(&f);
        let mut matched = false;
        for name in &names {
            let from = format!("{}:{}:{name}", old.0, old.1);
            let Ok(v) = cc_crypto::enc_file::decrypt_json(raw.trim(), box_key, &from) else {
                continue;
            };
            matched = true;
            let to = format!("{}:{}:{name}", new.0, new.1);
            match cc_crypto::enc_file::encrypt_json(&v, box_key, &to) {
                Ok(sealed) => {
                    use std::os::unix::fs::PermissionsExt;
                    // The file's own mode, kept (a store is 0600).
                    let mode = std::fs::metadata(&f)
                        .map(|m| m.permissions().mode() & 0o777)
                        .unwrap_or(0o600);
                    let backup = f.with_extension("enc.pre-adopt");
                    let _ = std::fs::copy(&f, &backup);
                    match cc_store::write_file(&f, sealed.as_bytes(), mode) {
                        Ok(()) => done.push(f.clone()),
                        Err(e) => {
                            tracing::error!("[adopt] {}: {e}", f.display());
                            failed.push(f.clone());
                        }
                    }
                }
                Err(e) => {
                    tracing::error!("[adopt] {}: {e}", f.display());
                    failed.push(f.clone());
                }
            }
            break;
        }
        // Opens with no name under the old ids nor under the new ones: a store this build does not
        // know. Left, and said: the reseal is kept, so a build that knows it can still do it.
        if !matched
            && !names.iter().any(|n| {
                cc_crypto::enc_file::decrypt_json(raw.trim(), box_key, &format!("{}:{}:{n}", new.0, new.1)).is_ok()
            })
        {
            tracing::error!(
                "[adopt] {}: a store this firewall does not know how to seal again",
                f.display()
            );
            failed.push(f.clone());
        }
    }
    (done, failed)
}

/// The names a store file may be sealed under: every fixed one, and those whose name carries the
/// file's own (a Doctor transcript `<id>.enc`, the stopped messages `stopped.<day>.enc`, an AI
/// review trace `<agent>.<day>.enc`).
fn store_names(f: &Path) -> Vec<String> {
    let mut names: Vec<String> = STORES.iter().map(|s| s.to_string()).collect();
    let Some(stem) = f
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.strip_suffix(".enc"))
    else {
        return names;
    };
    names.push(format!("doctor:transcript:{stem}"));
    if let Some(day) = stem.strip_prefix("stopped.") {
        names.push(format!("content-rules:stopped:{day}"));
    }
    if let Some((agent, day)) = stem.rsplit_once('.') {
        names.push(format!("ai-review:trace:{agent}:{day}"));
    }
    names
}

fn collect_enc(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let Ok(t) = e.file_type() else { continue };
        if t.is_dir() && depth > 0 {
            collect_enc(&p, depth - 1, out);
        } else if t.is_file() && p.extension().is_some_and(|x| x == "enc") {
            out.push(p);
        }
    }
}

/// Check the console's answer: the mac over `adoption` with the code, the nonce, the version.
pub fn check_reply(code: &str, nonce: &str, origin: &str, reply: &AdoptReply) -> Result<Adoption, String> {
    let want = hmac_hex(code, RESPONSE_TAG, &reply.adoption);
    let got = reply.mac.to_ascii_lowercase();
    let same = want.len() == got.len() && want.bytes().zip(got.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0;
    if !same {
        return Err("the console's answer does not carry this code's mac: not taken. Check the console URL.".into());
    }
    let a: Adoption = serde_json::from_str(&reply.adoption).map_err(|e| format!("the console's answer: {e}"))?;
    if a.v != 1 || a.nonce != nonce {
        return Err("the console's answer is not for this request: not taken.".into());
    }
    if !a.saas_public_key.contains("BEGIN PUBLIC KEY") || a.vm_id.is_empty() || a.organization_id.is_empty() {
        return Err("the console's answer is missing its key or ids.".into());
    }
    // Every value that reaches a file name, a file or a settings line is checked; a console's
    // answer is not trusted further than its mac.
    if !valid_id(&a.vm_id) || !valid_id(&a.organization_id) {
        return Err(
            "the console's answer has ids with characters other than letters, digits, _ and -: not taken.".into(),
        );
    }
    let key = a.saas_public_key.trim().to_string();
    // One block, and an Ed25519 key that parses: nothing before, between or after.
    if key.chars().any(|c| c.is_control() && c != '\n')
        || !key.starts_with("-----BEGIN PUBLIC KEY-----")
        || !key.ends_with("-----END PUBLIC KEY-----")
        || key.matches("-----BEGIN").count() != 1
        || key.matches("-----END").count() != 1
        || <ed25519_dalek::VerifyingKey as ed25519_dalek::pkcs8::DecodePublicKey>::from_public_key_pem(&key).is_err()
    {
        return Err("the console's key is not one PEM public key: not taken.".into());
    }
    let pages = a.pages_address.trim().to_string();
    if !pages.is_empty() && !super::access::plausible_hostname(&pages) {
        return Err("the console's pages address is not a hostname or an IPv4 address: not taken.".into());
    }
    // The console it says it is must be the one typed: else its traffic could be moved elsewhere.
    match console_origin(&a.console_url) {
        Ok(o) if o == origin => {}
        _ => {
            return Err(format!(
                "the console says it is at {:?}, not {origin}: not taken.",
                a.console_url
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(100)
                    .collect::<String>()
            ));
        }
    }
    let mut a = a;
    // Shown only, never written to a settings line: no control characters.
    a.organization_name = a
        .organization_name
        .chars()
        .filter(|c| !c.is_control())
        .take(100)
        .collect();
    a.pages_address = pages.to_ascii_lowercase();
    a.saas_public_key = format!("{key}\n");
    Ok(a)
}

/// Write what the answer gave into `keys`.
pub fn write_files(keys: &Path, a: &Adoption, origin: &str, install: &str, standalone: bool) -> Result<(), String> {
    let w = |name: &str, text: &str, mode: u32| {
        cc_store::write_file(&keys.join(name), text.as_bytes(), mode).map_err(|e| format!("{name}: {e}"))
    };
    if !valid_id(&a.vm_id) || !valid_id(&a.organization_id) {
        return Err("the ids are not plain".into());
    }
    w("saas_public_key.pem", &a.saas_public_key, 0o644)?;
    w("vm_id", &a.vm_id, 0o644)?;
    if !a.pages_address.trim().is_empty() && super::access::plausible_hostname(a.pages_address.trim()) {
        w("vm_hostname", a.pages_address.trim(), 0o644)?;
    }
    // The settings before the marker: a marker means the firewall can start with the console.
    w(ENV_FILE, &env_file(a, origin), 0o600)?;
    let marker = Marker {
        vm_id: a.vm_id.clone(),
        organization_id: a.organization_id.clone(),
        console_url: origin.to_string(),
        adopted_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0),
        install: install.to_string(),
        standalone,
    };
    w(
        MARKER,
        &serde_json::to_string_pretty(&marker).map_err(|e| e.to_string())?,
        0o644,
    )?;
    Ok(())
}

/// The machine's name, as the console shows it. In a container `/etc/hostname` is the container's id,
/// so `controlclaw install --console` passes the host's name in `CC_HOST_NAME` (F7): taken first when
/// it is a plausible host name.
fn hostname() -> String {
    hostname_from(
        std::env::var("CC_HOST_NAME").ok(),
        std::fs::read_to_string("/etc/hostname").ok(),
        std::env::var("HOSTNAME").ok(),
    )
}

fn hostname_from(given: Option<String>, file: Option<String>, env: Option<String>) -> String {
    let plain = |h: &str| {
        !h.is_empty() && h.len() <= 253 && h.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
    };
    given
        .map(|h| h.trim().to_string())
        .filter(|h| plain(h))
        .or_else(|| file.map(|h| h.trim().to_string()).filter(|h| !h.is_empty()))
        .or(env)
        .unwrap_or_else(|| "firewall".into())
}

pub async fn run(config: &crate::app::Config, args: &[String]) -> ! {
    let (mut console, mut code_file, mut install, mut force) = (None, None, "docker".to_string(), false);
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--console" => console = Some(it.next().unwrap_or_else(|| usage()).clone()),
            "--code-file" => code_file = Some(it.next().unwrap_or_else(|| usage()).clone()),
            "--install" => install = it.next().unwrap_or_else(|| usage()).clone(),
            "--force" => force = true,
            "--code" => fail(
                "not on the command line: other users can read it while this runs. Type it on stdin, or use --code-file.",
            ),
            _ => usage(),
        }
    }
    let origin = console_origin(&console.unwrap_or_else(|| usage())).unwrap_or_else(|e| fail(e));
    if !matches!(install.as_str(), "docker" | "host") {
        fail("--install: docker or host");
    }
    let keys = &config.keys_dir;
    if let Some(why) = created_by_console(keys, config.mode.saas()) {
        fail(format!(
            "this firewall was created by a ControlClaw console ({why}): it is that console's already, and adopting it would cut it off. Nothing was changed."
        ));
    }
    if keys.join(MARKER).exists() && !force {
        fail(format!(
            "this firewall already joined a console ({}). To join another, --force.",
            keys.join(MARKER).display()
        ));
    }
    let raw = match &code_file {
        Some(f) => std::fs::read_to_string(f).unwrap_or_else(|e| fail(format!("{f}: {e}"))),
        None => {
            let mut line = String::new();
            let _ = std::io::stdin().lock().read_line(&mut line);
            line
        }
    };
    let code = normalize(raw.trim())
        .unwrap_or_else(|| fail("the code is 12 characters, as the console shows it (4F7K-92QD-XM3P)."));

    let public = cc_auth::keys::ensure_vm_keypair(keys)
        .or_else(|| cc_auth::keys::read_key_file(keys, "vm_public_key.pem"))
        .unwrap_or_else(|| fail("could not make or read this firewall's key"));
    let ca_path = std::env::var("CA_CERT_PATH")
        .ok()
        .filter(|p| !p.is_empty())
        .unwrap_or_else(|| "/opt/controlclaw/mitm/ca/ca-cert.pem".into());
    let ca = std::fs::read_to_string(&ca_path).unwrap_or_else(|e| fail(format!("the CA, {ca_path}: {e}")));
    let ca_fingerprint = hex::encode(Sha256::digest(
        pem_der(&ca).unwrap_or_else(|| fail("the CA is not a PEM")),
    ));
    let state = super::adopted::state_dir();
    let standalone = state.join(super::local_cp::DB_FILE).exists() && !keys.join(MARKER).exists();
    let nonce = hex::encode(rand::random::<[u8; 32]>());
    let request = AdoptRequest {
        v: 1,
        nonce: nonce.clone(),
        role: "mitm".into(),
        public_key: format!("{}\n", public.trim()),
        ca_fingerprint,
        facts: AdoptFacts {
            hostname: hostname(),
            os: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
            version: config.agent_version.clone(),
            install: install.clone(),
            standalone,
            extra: Default::default(),
        },
        extra: Default::default(),
    };
    let text = serde_json::to_string(&request).unwrap_or_else(|e| fail(e));
    let body = json!({"request": text, "proof": hmac_hex(&code, REQUEST_TAG, &text)});
    let http = cc_client::HttpClient::new(true).unwrap_or_else(|e| fail(e));
    let res = http
        .get()
        .post(format!("{origin}{PATH}"))
        .json(&body)
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .unwrap_or_else(|e| fail(format!("could not reach {origin}: {e}")));
    let status = res.status().as_u16();
    let answer = res.text().await.unwrap_or_default();
    if status != 200 {
        let why = serde_json::from_str::<serde_json::Value>(&answer)
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string))
            .unwrap_or(answer);
        fail(format!("the console refused ({status}): {why}"));
    }
    let reply: AdoptReply =
        serde_json::from_str(&answer).unwrap_or_else(|e| fail(format!("the console's answer: {e}")));
    let adoption = check_reply(&code, &nonce, &origin, &reply).unwrap_or_else(|e| fail(e));

    // The stores are sealed again for the new ids at the next start, once the firewall that may
    // still write them under the old ones has stopped (`reseal_pending`). Before an earlier
    // adoption's ids (`--force`), else this firewall's own.
    let from = reseal_from(keys, (&config.org_id, &config.box_id));
    if from != (adoption.organization_id.clone(), adoption.vm_id.clone()) {
        let pending = json!({"from_org": from.0, "from_box": from.1, "to_org": adoption.organization_id, "to_box": adoption.vm_id});
        cc_store::write_file(&keys.join(RESEAL_FILE), pending.to_string().as_bytes(), 0o600)
            .unwrap_or_else(|e| fail(format!("{RESEAL_FILE}: {e}")));
    } else {
        // Back to the ids the stores are sealed for: nothing to reseal.
        let _ = std::fs::remove_file(keys.join(RESEAL_FILE));
    }
    write_files(keys, &adoption, &origin, &install, standalone).unwrap_or_else(|e| fail(e));
    println!(
        "Adopted by {} ({origin}) as {}.",
        adoption.organization_name, adoption.vm_id
    );
    println!(
        "This firewall's key: {}",
        key_fingerprint(&public).unwrap_or_else(|| "?".into())
    );
    println!("Check that the console shows the same key, then press This is my machine.");
    println!(
        "Restart the firewall to run with the console ({}).",
        keys.join(ENV_FILE).display()
    );
    std::process::exit(0);
}

#[cfg(test)]
mod tests;
