//! The private control plane of a self-hosted console on the same Docker (the console's own
//! `console.controlclaw.internal`, reached through its relay on the organization's `outside`
//! network; apps/saas/docs/features/docker-agents.md, "A console with nothing public").
//!
//! Two settings point a box at it: a CA (`CC_CONTROL_PLANE_CA` for the vm-agent and the firewall
//! agent, `MITM_CONTROL_PLANE_CA` for the proxy) and, for the proxy, the relay's address
//! (`MITM_CONTROL_PLANE_ADDR`). Both are used only when:
//!
//! - this box is the box container image: `/etc/controlclaw/base-image` says `IMAGE=container`,
//!   read here and never taken from a setting (a cloud VM has that file too, from its base image,
//!   without the `IMAGE=container` line);
//! - the CA is name-constrained to [`PRIVATE_NAME`] (the name and the names under it, as a DNS name
//!   constraint always reads) and to nothing else, and excludes every IP address, so it
//!   cannot vouch for any other site even when it is trusted.
//!
//! Anywhere else the settings are ignored, and that is logged once.

use std::path::Path;
use std::sync::{Mutex, OnceLock};

use x509_parser::extensions::GeneralName;
use x509_parser::prelude::{FromDer, X509Certificate};

/// The console's name on a private control plane. Never a public name: `.internal` is reserved.
pub const PRIVATE_NAME: &str = "console.controlclaw.internal";

/// What the private console's pages CA may sign: `localhost` and the names under it.
pub const PAGES_NAME: &str = "localhost";

/// What the box image writes (the role's `base-image` file); `IMAGE=container` in the box container.
pub const BASE_IMAGE_FILE: &str = "/etc/controlclaw/base-image";

/// Whether the file at `path` says this is the box container image (`IMAGE=container`).
pub fn is_container_box_at(path: &Path) -> bool {
    std::fs::read_to_string(path).is_ok_and(|s| {
        s.lines().map(str::trim).any(|l| {
            l.strip_prefix("IMAGE=")
                .is_some_and(|v| v.trim_matches(['"', '\'']) == "container")
        })
    })
}

/// Whether this box is the box container image.
pub fn is_container_box() -> bool {
    is_container_box_at(Path::new(BASE_IMAGE_FILE))
}

/// The role's marker for Remote access with Tailscale (tailscale-linux.yml): written only when the
/// console set `cc_tailnet_serve` on the box container image.
pub const TAILNET_SERVE_FILE: &str = "/etc/controlclaw/tailnet-serve";

/// Tailscale Serve may be turned on for this box: the box container image, and the role's marker.
/// Anywhere else (a VM, the cloud, a box the console did not ask) the agents refuse it and the
/// firewall does not advertise it.
pub fn tailnet_serve_on_at(base_image: &Path, marker: &Path) -> bool {
    is_container_box_at(base_image) && marker.is_file()
}

pub fn tailnet_serve_on() -> bool {
    tailnet_serve_on_at(Path::new(BASE_IMAGE_FILE), Path::new(TAILNET_SERVE_FILE))
}

/// The one certificate in `pem`, as DER, when it is a CA constrained to `name` alone (the name and the
/// names under it): one
/// permitted DNS subtree that is `name`, and every IPv4 and IPv6 address excluded. Else why not.
pub fn constrained_ca(pem: &[u8], name: &str) -> Result<Vec<u8>, String> {
    let mut certs = Vec::new();
    for item in x509_parser::pem::Pem::iter_from_buffer(pem) {
        let p = item.map_err(|e| format!("not a PEM certificate: {e}"))?;
        if p.label == "CERTIFICATE" {
            certs.push(p.contents);
        }
    }
    let [der] = certs.as_slice() else {
        return Err(format!("expected one certificate, found {}", certs.len()));
    };
    constrained_ca_der(der, name)?;
    Ok(der.to_vec())
}

/// Whether `der` is a CA constrained to `name` alone ([`constrained_ca`]): the proxy keeps such
/// a CA out of the roots it checks every other site with.
pub fn is_constrained_to(der: &[u8], name: &str) -> bool {
    constrained_ca_der(der, name).is_ok()
}

fn constrained_ca_der(der: &[u8], name: &str) -> Result<(), String> {
    let (rest, cert) = X509Certificate::from_der(der).map_err(|e| format!("not a certificate: {e}"))?;
    // The parser stops at the certificate's end; anything after it would be passed on unchecked.
    if !rest.is_empty() {
        return Err(format!("{} bytes follow the certificate", rest.len()));
    }
    let tbs = &cert.tbs_certificate;
    if !tbs.basic_constraints().ok().flatten().is_some_and(|b| b.value.ca) {
        return Err("not a CA certificate".into());
    }
    let nc = tbs
        .name_constraints()
        .map_err(|e| format!("its name constraints do not parse: {e}"))?
        .ok_or("it has no name constraints: it could vouch for any site")?;
    if !nc.critical {
        return Err("its name constraints are not marked critical".into());
    }
    let permitted = nc.value.permitted_subtrees.as_deref().unwrap_or_default();
    match permitted {
        [one] if matches!(one.base, GeneralName::DNSName(n) if n.eq_ignore_ascii_case(name)) => {}
        _ => return Err(format!("it must permit exactly one name, {name}")),
    }
    let excluded = nc.value.excluded_subtrees.as_deref().unwrap_or_default();
    let all = |len: usize| {
        excluded
            .iter()
            .any(|s| matches!(s.base, GeneralName::IPAddress(b) if b.len() == 2 * len && b.iter().all(|x| *x == 0)))
    };
    if !all(4) || !all(16) {
        return Err("it must exclude every IPv4 and IPv6 address".into());
    }
    Ok(())
}

/// The PEM of the private control plane's CA named by the setting `var`, when it may be used here:
/// on the box container image, a CA constrained to [`PRIVATE_NAME`]. Otherwise `None`, logged once
/// per setting (an unset setting is not logged).
pub fn ca_from_env(var: &str) -> Option<Vec<u8>> {
    ca_from_env_for(var, PRIVATE_NAME)
}

/// [`ca_from_env`] for a CA constrained to `name` (the pages CA: [`PAGES_NAME`]).
pub fn ca_from_env_for(var: &str, name: &str) -> Option<Vec<u8>> {
    let path = std::env::var(var).ok().filter(|p| !p.trim().is_empty())?;
    ca_at(var, Path::new(path.trim()), is_container_box(), name)
}

/// [`ca_from_env`] with the gate and the name given (tests).
pub fn ca_at(var: &str, path: &Path, container: bool, name: &str) -> Option<Vec<u8>> {
    if !container {
        log_once(
            var,
            format!("{var} is ignored: this box is not the box container image ({BASE_IMAGE_FILE})"),
        );
        return None;
    }
    let pem = match std::fs::read(path) {
        Ok(p) => p,
        Err(e) => {
            log_once(
                var,
                format!("{var} is ignored: {} could not be read: {e}", path.display()),
            );
            return None;
        }
    };
    // The certificate that was checked, written out again: never the file's own bytes, which another
    // PEM reader could split differently (a second certificate whose lines end in a bare CR is one
    // block to this check and two to rustls).
    match constrained_ca(&pem, name) {
        Ok(der) => Some(der_to_pem(&der)),
        Err(why) => {
            log_once(var, format!("{var} is refused: {why}"));
            None
        }
    }
}

/// One certificate as PEM, 64 characters a line, `\n` line ends.
pub fn der_to_pem(der: &[u8]) -> Vec<u8> {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    let mut out = String::from("-----BEGIN CERTIFICATE-----\n");
    for chunk in b64.as_bytes().chunks(64) {
        out.push_str(std::str::from_utf8(chunk).unwrap_or_default());
        out.push('\n');
    }
    out.push_str("-----END CERTIFICATE-----\n");
    out.into_bytes()
}

fn log_once(var: &str, line: String) {
    static SEEN: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
    let mut seen = SEEN
        .get_or_init(|| Mutex::new(Vec::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if !seen.iter().any(|v| v == var) {
        seen.push(var.to_owned());
        tracing::warn!("[control-plane] {line}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rcgen::{BasicConstraints, CertificateParams, CidrSubnet, GeneralSubtree, IsCa, KeyPair, NameConstraints};

    pub(crate) fn ca(permitted: Vec<GeneralSubtree>, excluded: Vec<GeneralSubtree>, critical_nc: bool) -> String {
        let mut p = CertificateParams::new(Vec::<String>::new()).expect("params");
        p.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
        if critical_nc || !permitted.is_empty() || !excluded.is_empty() {
            p.name_constraints = Some(NameConstraints {
                permitted_subtrees: permitted,
                excluded_subtrees: excluded,
            });
        }
        let key = KeyPair::generate().expect("key");
        p.self_signed(&key).expect("sign").pem()
    }

    fn no_ip() -> Vec<GeneralSubtree> {
        vec![
            GeneralSubtree::IpAddress(CidrSubnet::V4([0; 4], [0; 4])),
            GeneralSubtree::IpAddress(CidrSubnet::V6([0; 16], [0; 16])),
        ]
    }

    #[test]
    fn a_ca_constrained_to_the_one_name_is_taken() {
        let pem = ca(vec![GeneralSubtree::DnsName(PRIVATE_NAME.into())], no_ip(), true);
        assert!(constrained_ca(pem.as_bytes(), PRIVATE_NAME).is_ok());
    }

    #[test]
    fn any_other_ca_is_refused() {
        let unconstrained = ca(vec![], vec![], false);
        assert!(
            constrained_ca(unconstrained.as_bytes(), PRIVATE_NAME)
                .expect_err("refused")
                .contains("no name constraints")
        );
        let two = ca(
            vec![
                GeneralSubtree::DnsName(PRIVATE_NAME.into()),
                GeneralSubtree::DnsName("example.com".into()),
            ],
            no_ip(),
            true,
        );
        assert!(
            constrained_ca(two.as_bytes(), PRIVATE_NAME)
                .expect_err("refused")
                .contains("exactly one name")
        );
        let other = ca(vec![GeneralSubtree::DnsName("internal".into())], no_ip(), true);
        assert!(constrained_ca(other.as_bytes(), PRIVATE_NAME).is_err());
        let ips_allowed = ca(vec![GeneralSubtree::DnsName(PRIVATE_NAME.into())], vec![], true);
        assert!(
            constrained_ca(ips_allowed.as_bytes(), PRIVATE_NAME)
                .expect_err("refused")
                .contains("IPv4 and IPv6")
        );
        let both = format!(
            "{}{}",
            ca(vec![GeneralSubtree::DnsName(PRIVATE_NAME.into())], no_ip(), true),
            unconstrained
        );
        assert!(
            constrained_ca(both.as_bytes(), PRIVATE_NAME)
                .expect_err("refused")
                .contains("one certificate")
        );
        assert!(constrained_ca(b"nonsense", PRIVATE_NAME).is_err());
    }

    #[test]
    fn the_gate_is_the_base_image_file() {
        let dir = tempfile::tempdir().expect("dir");
        let f = dir.path().join("base-image");
        assert!(!is_container_box_at(&f), "no file: a VM");
        std::fs::write(&f, "IMAGE=base\nRELEASE=1.58.0\n").expect("write");
        assert!(!is_container_box_at(&f));
        std::fs::write(&f, "RELEASE=1.58.0\nIMAGE=container\n").expect("write");
        assert!(is_container_box_at(&f));
        std::fs::write(&f, "IMAGE=\"container\"\n").expect("write");
        assert!(is_container_box_at(&f));
    }

    #[test]
    fn the_setting_is_used_only_on_the_container_image() {
        let dir = tempfile::tempdir().expect("dir");
        let f = dir.path().join("ca.pem");
        std::fs::write(
            &f,
            ca(vec![GeneralSubtree::DnsName(PRIVATE_NAME.into())], no_ip(), true),
        )
        .expect("write");
        assert!(ca_at("T_CA_VM", &f, false, PRIVATE_NAME).is_none(), "a VM ignores it");
        assert!(
            ca_at("T_CA_BOX", &f, true, PRIVATE_NAME).is_some(),
            "the container uses it"
        );
        let g = dir.path().join("wide.pem");
        std::fs::write(&g, ca(vec![], vec![], false)).expect("write");
        assert!(
            ca_at("T_CA_WIDE", &g, true, PRIVATE_NAME).is_none(),
            "an unconstrained CA is refused"
        );
    }

    #[test]
    fn tailnet_serve_needs_the_container_and_the_marker() {
        let d = std::env::temp_dir().join(format!("cc-serve-{}", std::process::id()));
        std::fs::create_dir_all(&d).expect("dir");
        let (base, marker) = (d.join("base-image"), d.join("tailnet-serve"));
        std::fs::write(&base, "ANSIBLE_COMMIT=abc\n").expect("vm");
        std::fs::write(&marker, "SOCKET=/run/controlclaw-serve/pages.sock\n").expect("marker");
        assert!(!tailnet_serve_on_at(&base, &marker), "a VM: never, marker or not");
        std::fs::write(&base, "IMAGE=container\n").expect("container");
        assert!(tailnet_serve_on_at(&base, &marker));
        std::fs::remove_file(&marker).expect("rm");
        assert!(
            !tailnet_serve_on_at(&base, &marker),
            "a container box the console did not ask"
        );
        let _ = std::fs::remove_dir_all(&d);
    }
}
