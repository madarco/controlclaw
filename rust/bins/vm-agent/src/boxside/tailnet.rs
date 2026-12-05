//! The box's own name on the owner's tailnet, with Tailscale Serve answering for its pages there,
//! and the console's address on the same tailnet (Remote access on a self-hosted console,
//! apps/saas/docs/features/tailscale.md). Written by a Serve join, removed by a logout; read on
//! every request that checks an Origin, so a join or a leave takes effect at once.
//!
//! Only `ts.net` names are ever kept: a box that is told anything else keeps nothing.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

pub const FILE: &str = "tailnet.json";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tailnet {
    /// `atlas.tail1234.ts.net`.
    pub name: String,
    /// `https://controlclaw.tail1234.ts.net`, when the console said where it is.
    pub console_origin: Option<String>,
    /// The firewall's own `ts.net` origin, when it is on the tailnet too: Open goes there and back.
    pub firewall_origin: Option<String>,
}

impl Tailnet {
    pub fn origin(&self) -> String {
        format!("https://{}", self.name)
    }
}

/// A MagicDNS name: lowercase DNS labels, at least `<node>.<tailnet>.ts.net`.
pub fn valid_name(n: &str) -> bool {
    let Some(head) = n.strip_suffix(".ts.net") else {
        return false;
    };
    let labels: Vec<&str> = head.split('.').collect();
    labels.len() >= 2
        && n.len() <= 253
        && labels.iter().all(|l| {
            let b = l.as_bytes();
            (1..=63).contains(&b.len())
                && b.iter()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
                && b[0] != b'-'
                && b[b.len() - 1] != b'-'
        })
}

/// The console's origin as the console sent it: `https://<a ts.net name>` and nothing else (no
/// port, path, query or credentials).
pub fn console_origin(raw: &str) -> Option<String> {
    let host = raw.strip_prefix("https://")?;
    let host = host.strip_suffix('/').unwrap_or(host);
    valid_name(host).then(|| format!("https://{host}"))
}

fn path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

/// What a Serve join left; `None` when the box is not on a tailnet that way, or the file is not
/// what this writes.
pub fn load(dir: &Path) -> Option<Tailnet> {
    let raw = std::fs::read_to_string(path(dir)).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let name = v.get("name")?.as_str().filter(|n| valid_name(n))?.to_string();
    let console = v.get("consoleOrigin").and_then(Value::as_str).and_then(console_origin);
    let firewall = v.get("firewallOrigin").and_then(Value::as_str).and_then(console_origin);
    Some(Tailnet {
        name,
        console_origin: console,
        firewall_origin: firewall,
    })
}

pub fn save(dir: &Path, t: &Tailnet) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".{FILE}.tmp"));
    std::fs::write(
        &tmp,
        json!({"name": t.name, "consoleOrigin": t.console_origin, "firewallOrigin": t.firewall_origin}).to_string(),
    )?;
    std::fs::rename(tmp, path(dir))
}

/// The firewall's newest word on where it and the console are on the tailnet (`/access/config`):
/// kept when the box is on a tailnet with Serve, ignored otherwise. Only `ts.net` origins are taken;
/// one that is absent or not one leaves the one kept. True when something changed.
pub fn refresh(dir: &Path, firewall: Option<&str>, console: Option<&str>) -> std::io::Result<bool> {
    let Some(mut t) = load(dir) else { return Ok(false) };
    let before = t.clone();
    if let Some(f) = firewall.and_then(console_origin) {
        t.firewall_origin = Some(f);
    }
    if let Some(c) = console.and_then(console_origin) {
        t.console_origin = Some(c);
    }
    if t == before {
        return Ok(false);
    }
    save(dir, &t).map(|()| true)
}

pub fn clear(dir: &Path) {
    let _ = std::fs::remove_file(path(dir));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_origins() {
        assert!(valid_name("atlas.tail1234.ts.net"));
        for bad in [
            "ts.net",
            "tail1234.ts.net",
            "Atlas.tail1234.ts.net",
            "a.b.ts.net.evil.com",
            "-a.t.ts.net",
            "a..ts.net",
            "a.t.ts.net.",
        ] {
            assert!(!valid_name(bad), "{bad}");
        }
        assert_eq!(
            console_origin("https://controlclaw.tail1234.ts.net/").as_deref(),
            Some("https://controlclaw.tail1234.ts.net")
        );
        for bad in [
            "http://controlclaw.tail1234.ts.net",
            "https://controlclaw.tail1234.ts.net:8443",
            "https://controlclaw.tail1234.ts.net/x",
            "https://localhost:3000",
            "https://u@c.t.ts.net",
        ] {
            assert_eq!(console_origin(bad), None, "{bad}");
        }
    }

    #[test]
    fn saved_then_loaded_then_cleared() {
        let dir = std::env::temp_dir().join(format!("cc-tailnet-{}", std::process::id()));
        let t = Tailnet {
            name: "atlas.tail1234.ts.net".into(),
            console_origin: Some("https://controlclaw.tail1234.ts.net".into()),
            firewall_origin: Some("https://fw-acme.tail1234.ts.net".into()),
        };
        save(&dir, &t).expect("save");
        assert_eq!(load(&dir), Some(t.clone()));
        std::fs::write(dir.join(FILE), r#"{"name":"evil.example.com"}"#).expect("write");
        assert_eq!(load(&dir), None);
        clear(&dir);
        assert_eq!(load(&dir), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn refresh_keeps_the_newest_ts_net_origins_and_nothing_else() {
        let dir = std::env::temp_dir().join(format!("cc-tailnet-refresh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        // Not on a tailnet with Serve: nothing to refresh, nothing written.
        assert!(!refresh(&dir, Some("https://fw.tail1.ts.net"), None).expect("ok"));
        assert!(load(&dir).is_none());
        save(
            &dir,
            &Tailnet {
                name: "atlas.tail1.ts.net".into(),
                console_origin: Some("https://cc.tail1.ts.net".into()),
                firewall_origin: None,
            },
        )
        .expect("save");
        assert!(refresh(&dir, Some("https://fw.tail1.ts.net"), Some("https://cc-1.tail1.ts.net")).expect("ok"));
        let t = load(&dir).expect("kept");
        assert_eq!(t.firewall_origin.as_deref(), Some("https://fw.tail1.ts.net"));
        assert_eq!(t.console_origin.as_deref(), Some("https://cc-1.tail1.ts.net"));
        // Something that is not a ts.net origin leaves the kept one; the same again changes nothing.
        assert!(!refresh(&dir, Some("https://evil.example.com"), None).expect("ok"));
        assert!(!refresh(&dir, Some("https://fw.tail1.ts.net"), None).expect("ok"));
        assert_eq!(
            load(&dir).expect("kept").firewall_origin.as_deref(),
            Some("https://fw.tail1.ts.net")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
