//! The private control plane's CA can vouch for its one name only: checked with rustls' own
//! verifier, which reqwest's rustls uses (webpki enforces the name constraints of a trust anchor).

use std::sync::Arc;

use cc_client::private_cp::{PRIVATE_NAME, constrained_ca};
use rcgen::{BasicConstraints, CertificateParams, CidrSubnet, GeneralSubtree, IsCa, KeyPair, NameConstraints, SanType};
use rustls::RootCertStore;
use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::ServerCertVerifier;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};

fn verify(names: Vec<SanType>, asked: &str) -> bool {
    let mut p = CertificateParams::new(Vec::<String>::new()).expect("params");
    p.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    p.name_constraints = Some(NameConstraints {
        permitted_subtrees: vec![GeneralSubtree::DnsName(PRIVATE_NAME.into())],
        excluded_subtrees: vec![
            GeneralSubtree::IpAddress(CidrSubnet::V4([0; 4], [0; 4])),
            GeneralSubtree::IpAddress(CidrSubnet::V6([0; 16], [0; 16])),
        ],
    });
    let ca_key = KeyPair::generate().expect("key");
    let ca = p.self_signed(&ca_key).expect("ca");
    assert!(constrained_ca(ca.pem().as_bytes(), PRIVATE_NAME).is_ok());
    let mut leaf = CertificateParams::new(Vec::<String>::new()).expect("params");
    leaf.subject_alt_names = names;
    let leaf = leaf
        .signed_by(&KeyPair::generate().expect("key"), &ca, &ca_key)
        .expect("leaf");

    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from(ca.der().to_vec())).expect("root");
    let v = WebPkiServerVerifier::builder_with_provider(
        Arc::new(roots),
        Arc::new(rustls::crypto::ring::default_provider()),
    )
    .build()
    .expect("verifier");
    let name = ServerName::try_from(asked.to_owned()).expect("name");
    v.verify_server_cert(
        &CertificateDer::from(leaf.der().to_vec()),
        &[],
        &name,
        &[],
        UnixTime::now(),
    )
    .is_ok()
}

#[test]
fn the_ca_vouches_for_the_console_only() {
    assert!(verify(
        vec![SanType::DnsName(PRIVATE_NAME.try_into().expect("name"))],
        PRIVATE_NAME
    ));
    assert!(!verify(
        vec![SanType::DnsName("example.com".try_into().expect("name"))],
        "example.com"
    ));
    assert!(!verify(vec![SanType::IpAddress([10, 0, 0, 1].into())], "10.0.0.1"));
    // A leaf that names the console and another site is refused for both.
    let both = || {
        vec![
            SanType::DnsName(PRIVATE_NAME.try_into().expect("name")),
            SanType::DnsName("api.github.com".try_into().expect("name")),
        ]
    };
    assert!(!verify(both(), "api.github.com"));
}

/// Review of PR 909 (Rust), finding 1: a second, unconstrained certificate whose lines end in a bare
/// CR is one PEM block to x509-parser and two to rustls. What `ca_at` hands on is the checked
/// certificate alone, never the file's bytes.
#[test]
fn a_second_certificate_hidden_by_bare_cr_line_ends_is_not_passed_on() {
    let mut p = CertificateParams::new(Vec::<String>::new()).expect("params");
    p.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    p.name_constraints = Some(NameConstraints {
        permitted_subtrees: vec![GeneralSubtree::DnsName(PRIVATE_NAME.into())],
        excluded_subtrees: vec![
            GeneralSubtree::IpAddress(CidrSubnet::V4([0; 4], [0; 4])),
            GeneralSubtree::IpAddress(CidrSubnet::V6([0; 16], [0; 16])),
        ],
    });
    let good = p.self_signed(&KeyPair::generate().expect("key")).expect("ca");
    let mut w = CertificateParams::new(Vec::<String>::new()).expect("params");
    w.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    let wide = w.self_signed(&KeyPair::generate().expect("key")).expect("ca").pem();
    let file = format!("{}\nnote\r{}\n", good.pem().trim(), wide.trim().replace('\n', "\r"));
    // The trap is real: one block to the check, two to the clients' readers.
    assert!(constrained_ca(file.as_bytes(), PRIVATE_NAME).is_ok());
    let both = reqwest::Certificate::from_pem_bundle(file.as_bytes()).expect("bundle");
    assert_eq!(both.len(), 2);
    let dir = tempfile::tempdir().expect("dir");
    let path = dir.path().join("ca.pem");
    std::fs::write(&path, &file).expect("write");
    let given = cc_client::private_cp::ca_at("T_CA_CR", &path, true, PRIVATE_NAME).expect("taken");
    assert_eq!(reqwest::Certificate::from_pem_bundle(&given).expect("bundle").len(), 1);
    let roots: Vec<_> = rustls_pemfile::certs(&mut given.as_slice())
        .collect::<Result<_, _>>()
        .expect("pem");
    assert_eq!(roots.len(), 1);
    assert_eq!(roots[0].as_ref(), good.der().as_ref());
}

/// Second review of PR 909 (Rust), trailing DER: one PEM block holding the constrained CA's DER and,
/// after it, a second certificate's. The parser stops at the first certificate's end, so the check
/// must refuse what follows rather than pass it on.
#[test]
fn bytes_after_the_certificate_are_refused() {
    let mut p = CertificateParams::new(Vec::<String>::new()).expect("params");
    p.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    p.name_constraints = Some(NameConstraints {
        permitted_subtrees: vec![GeneralSubtree::DnsName(PRIVATE_NAME.into())],
        excluded_subtrees: vec![
            GeneralSubtree::IpAddress(CidrSubnet::V4([0; 4], [0; 4])),
            GeneralSubtree::IpAddress(CidrSubnet::V6([0; 16], [0; 16])),
        ],
    });
    let good = p.self_signed(&KeyPair::generate().expect("key")).expect("ca");
    let mut w = CertificateParams::new(Vec::<String>::new()).expect("params");
    w.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    let wide = w.self_signed(&KeyPair::generate().expect("key")).expect("ca");
    // The good certificate alone is taken.
    assert!(constrained_ca(&cc_client::private_cp::der_to_pem(good.der()), PRIVATE_NAME).is_ok());
    let mut joined = good.der().to_vec();
    joined.extend_from_slice(wide.der());
    let err = constrained_ca(&cc_client::private_cp::der_to_pem(&joined), PRIVATE_NAME).expect_err("refused");
    assert!(err.contains("follow the certificate"), "{err}");
    assert!(!cc_client::private_cp::is_constrained_to(&joined, PRIVATE_NAME));
    // One stray byte is refused too.
    let mut one = good.der().to_vec();
    one.push(0);
    assert!(!cc_client::private_cp::is_constrained_to(&one, PRIVATE_NAME));
}
