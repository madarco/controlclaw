//! The private control plane (a self-hosted console on the same Docker, `cc_client::private_cp`):
//! where the console's name goes, and the one CA its certificate is checked with.
//!
//! `MITM_CONTROL_PLANE_ADDR` is the console relay's address on the organization's `outside`
//! network, and `MITM_CONTROL_PLANE_CA` its CA. The proxy uses them only when all of these hold,
//! and otherwise ignores them, logged once:
//!
//! - this box is the box container image (`/etc/controlclaw/base-image`, read here);
//! - the control plane's name (`MITM_CONTROL_PLANE_HOST`) is `console.controlclaw.internal`;
//! - the CA is constrained to that name alone (with the names under it, as a DNS name constraint
//!   always reads) and excludes every address;
//! - the address is private, not one of the firewall's own, and on the subnet of the interface the
//!   firewall's default route leaves by (the `outside` network), never the agents' network.
//!
//! Then the name skips DNS and goes to that address on port 443 only, and its certificate is checked
//! against that CA alone. The CA is never one of the roots any other site is checked with.

use std::net::{IpAddr, Ipv4Addr};
use std::path::Path;

use cc_client::private_cp::{PRIVATE_NAME, constrained_ca, is_container_box};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlPlanePin {
    /// The relay's address, dialled on port 443.
    pub addr: IpAddr,
    /// The CA (DER) the relay's certificate must chain to.
    pub ca_der: Vec<u8>,
}

/// From the settings, or `None` (logged when they were set and refused).
pub fn from_settings(addr: &str, ca_path: &str, host: Option<&str>) -> Option<ControlPlanePin> {
    let (addr, ca_path) = (addr.trim(), ca_path.trim());
    if addr.is_empty() && ca_path.is_empty() {
        return None;
    }
    let routes = std::fs::read_to_string("/proc/net/route").unwrap_or_default();
    match decide(addr, Path::new(ca_path), host, is_container_box(), &routes, |ip| {
        crate::net::target::refusal(ip, &ip.to_string())
    }) {
        Ok(pin) => {
            tracing::info!(
                "[proxy] the control plane {PRIVATE_NAME} is at {} (private, its own CA)",
                pin.addr
            );
            Some(pin)
        }
        Err(why) => {
            tracing::warn!("[proxy] MITM_CONTROL_PLANE_ADDR and MITM_CONTROL_PLANE_CA are ignored: {why}");
            None
        }
    }
}

/// The checks, with the box gate, the routing table and the firewall's own refusal given.
pub fn decide(
    addr: &str,
    ca_path: &Path,
    host: Option<&str>,
    container: bool,
    routes: &str,
    refusal: impl Fn(IpAddr) -> Option<String>,
) -> Result<ControlPlanePin, String> {
    if !container {
        return Err("this box is not the box container image".into());
    }
    if host != Some(PRIVATE_NAME) {
        return Err(format!("the control plane is not {PRIVATE_NAME}"));
    }
    let pem = std::fs::read(ca_path).map_err(|e| format!("{} could not be read: {e}", ca_path.display()))?;
    let ca_der = constrained_ca(&pem, PRIVATE_NAME).map_err(|e| format!("the CA is refused: {e}"))?;
    let ip: Ipv4Addr = addr.parse().map_err(|_| format!("{addr} is not an IPv4 address"))?;
    if !ip.is_private() {
        return Err(format!("{ip} is not a private address"));
    }
    if let Some(why) = refusal(IpAddr::V4(ip)) {
        return Err(why);
    }
    if !on_outside_network(ip, routes) {
        return Err(format!(
            "{ip} is not on the network the firewall's default route leaves by"
        ));
    }
    Ok(ControlPlanePin {
        addr: IpAddr::V4(ip),
        ca_der,
    })
}

/// Whether `ip` is on the subnet of the interface that carries the default route, from
/// `/proc/net/route` (addresses and masks in hexadecimal, in the host's byte order).
pub fn on_outside_network(ip: Ipv4Addr, routes: &str) -> bool {
    let rows: Vec<(&str, u32, u32, u32)> = routes
        .lines()
        .skip(1)
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            let hex = |i: usize| f.get(i).and_then(|v| u32::from_str_radix(v, 16).ok());
            // Iface, Destination, Gateway, Mask.
            Some((*f.first()?, hex(1)?, hex(2)?, hex(7)?))
        })
        .collect();
    let Some(iface) = rows.iter().find(|r| r.1 == 0 && r.3 == 0).map(|r| r.0) else {
        return false;
    };
    let want = u32::from_ne_bytes(ip.octets());
    rows.iter()
        .any(|&(i, dest, gw, mask)| i == iface && gw == 0 && mask != 0 && want & mask == dest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rcgen::{BasicConstraints, CertificateParams, CidrSubnet, GeneralSubtree, IsCa, KeyPair, NameConstraints};

    /// A firewall container: eth0 on `outside` (172.30.0.0/24, the default route), eth1 on the
    /// agents' network (172.31.0.0/24). Written in little-endian, as an x86 or arm64 kernel does.
    fn routes() -> String {
        let le = |a: [u8; 4]| format!("{:08X}", u32::from_ne_bytes(a));
        format!(
            "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n\
             eth0\t00000000\t{gw}\t0003\t0\t0\t0\t00000000\t0\t0\t0\n\
             eth0\t{out}\t00000000\t0001\t0\t0\t0\t{m}\t0\t0\t0\n\
             eth1\t{ag}\t00000000\t0001\t0\t0\t0\t{m}\t0\t0\t0\n",
            gw = le([172, 30, 0, 1]),
            out = le([172, 30, 0, 0]),
            ag = le([172, 31, 0, 0]),
            m = le([255, 255, 255, 0]),
        )
    }

    fn ca_file(dir: &Path, constrained: bool) -> std::path::PathBuf {
        let mut p = CertificateParams::new(Vec::<String>::new()).expect("params");
        p.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
        if constrained {
            p.name_constraints = Some(NameConstraints {
                permitted_subtrees: vec![GeneralSubtree::DnsName(PRIVATE_NAME.into())],
                excluded_subtrees: vec![
                    GeneralSubtree::IpAddress(CidrSubnet::V4([0; 4], [0; 4])),
                    GeneralSubtree::IpAddress(CidrSubnet::V6([0; 16], [0; 16])),
                ],
            });
        }
        let pem = p.self_signed(&KeyPair::generate().expect("key")).expect("ca").pem();
        let f = dir.join(if constrained { "ca.pem" } else { "wide.pem" });
        std::fs::write(&f, pem).expect("write");
        f
    }

    fn none(_: IpAddr) -> Option<String> {
        None
    }

    #[test]
    fn the_relay_on_the_outside_network_is_pinned() {
        let dir = tempfile::tempdir().expect("dir");
        let ca = ca_file(dir.path(), true);
        let pin = decide("172.30.0.4", &ca, Some(PRIVATE_NAME), true, &routes(), none).expect("pinned");
        assert_eq!(pin.addr, IpAddr::from([172, 30, 0, 4]));
    }

    #[test]
    fn every_other_case_is_refused() {
        let dir = tempfile::tempdir().expect("dir");
        let ca = ca_file(dir.path(), true);
        let wide = ca_file(dir.path(), false);
        let host = Some(PRIVATE_NAME);
        let r = routes();
        let err = |a, c: &Path, h, box_, own: fn(IpAddr) -> Option<String>| {
            decide(a, c, h, box_, &r, own).expect_err("refused")
        };
        assert!(
            err("172.30.0.4", &ca, host, false, none).contains("not the box container image"),
            "a VM"
        );
        assert!(err("172.30.0.4", &ca, Some("controlclaw.com"), true, none).contains("not console"));
        assert!(err("172.30.0.4", &wide, host, true, none).contains("no name constraints"));
        assert!(
            err("172.31.0.4", &ca, host, true, none).contains("default route"),
            "the agents' network"
        );
        assert!(
            err("10.9.0.4", &ca, host, true, none).contains("default route"),
            "another private network"
        );
        assert!(err("1.1.1.1", &ca, host, true, none).contains("not a private"));
        assert!(err("not-an-ip", &ca, host, true, none).contains("not an IPv4"));
        assert!(
            err("172.30.0.2", &ca, host, true, |_| Some(
                "one of the firewall's own".into()
            ))
            .contains("own"),
            "the firewall itself"
        );
        assert!(err("172.30.0.4", &dir.path().join("missing"), host, true, none).contains("could not be read"));
    }

    #[test]
    fn no_default_route_is_no_outside_network() {
        let r: String = routes()
            .lines()
            .filter(|l| !l.starts_with("eth0\t00000000"))
            .map(|l| format!("{l}\n"))
            .collect();
        assert!(on_outside_network(Ipv4Addr::new(172, 30, 0, 4), &routes()));
        assert!(!on_outside_network(Ipv4Addr::new(172, 30, 0, 4), &r));
    }

    #[test]
    fn unset_is_nothing() {
        assert_eq!(from_settings("", "", Some(PRIVATE_NAME)), None);
    }

    /// A relay with a certificate for `names` from the CA in `ca`, and the proxy's handshake to it.
    async fn handshake(
        names: Vec<String>,
        signer: (&rcgen::Certificate, &KeyPair),
        pin_ca: &[u8],
    ) -> Result<(), String> {
        use std::sync::Arc;
        let leaf_key = KeyPair::generate().expect("key");
        let leaf = CertificateParams::new(names)
            .expect("params")
            .signed_by(&leaf_key, signer.0, signer.1)
            .expect("leaf");
        let cfg = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .expect("versions")
            .with_no_client_auth()
            .with_single_cert(
                vec![leaf.der().clone()],
                rustls::pki_types::PrivateKeyDer::Pkcs8(leaf_key.serialize_der().into()),
            )
            .expect("cert");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let at = listener.local_addr().expect("addr");
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(cfg));
        tokio::spawn(async move {
            if let Ok((tcp, _)) = listener.accept().await {
                let _ = acceptor.accept(tcp).await;
            }
        });
        let pin = ControlPlanePin {
            addr: at.ip(),
            ca_der: pin_ca.to_vec(),
        };
        let tcp = tokio::net::TcpStream::connect(at).await.expect("connect");
        crate::tls::config::connect_private(&pin, vec![b"http/1.1".to_vec()], tcp)
            .await
            .map(|_| ())
    }

    fn constrained_ca() -> (rcgen::Certificate, KeyPair) {
        let mut p = CertificateParams::new(Vec::<String>::new()).expect("params");
        p.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
        p.name_constraints = Some(NameConstraints {
            permitted_subtrees: vec![GeneralSubtree::DnsName(PRIVATE_NAME.into())],
            excluded_subtrees: vec![],
        });
        let key = KeyPair::generate().expect("key");
        (p.self_signed(&key).expect("ca"), key)
    }

    #[tokio::test]
    async fn the_relay_is_checked_against_its_ca_alone() {
        let (ca, key) = constrained_ca();
        let (other, other_key) = constrained_ca();
        assert_eq!(
            handshake(vec![PRIVATE_NAME.into()], (&ca, &key), ca.der()).await,
            Ok(())
        );
        // Signed by another CA: refused, even one constrained the same way.
        assert!(
            handshake(vec![PRIVATE_NAME.into()], (&other, &other_key), ca.der())
                .await
                .is_err()
        );
    }
}
