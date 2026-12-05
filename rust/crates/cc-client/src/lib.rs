//! Outbound HTTP for the agents.
//!
//! The agent box trusts its firewall's CA only after the vm-agent installs it, and the Node build
//! adds it to the running process (`setDefaultCACertificates`). Here the client is rebuilt with the
//! extra root instead ([`HttpClient::add_root_pem`]); callers take a fresh handle with
//! [`HttpClient::get`] per call, so the swap reaches every later request.
//!
//! The console client signs every call with the box token, as `makeBoxTokenSigner` does. The
//! firewall's client to its agents (per-request bound tokens, own address map, no redirects,
//! body caps) is W3's, in `bins/mitm-agent/src/core`, on top of [`HttpClient`] and `cc_auth::sign`.

pub mod local;
pub mod private_cp;

use std::sync::{Arc, RwLock};
use std::time::Duration;

use cc_auth::keys::KeysDir;
use serde_json::Value;

#[derive(Debug, thiserror::Error)]
pub enum ClientError {
    #[error("could not sign the request: {0}")]
    Sign(#[from] cc_auth::sign::SignError),
    /// The URL is taken out first (`without_url`): a URL can carry a token, and this text reaches
    /// logs and command results (host rule).
    #[error("request failed: {0}")]
    Http(reqwest::Error),
    #[error("bad certificate: {0}")]
    Cert(String),
}

impl From<reqwest::Error> for ClientError {
    fn from(e: reqwest::Error) -> Self {
        ClientError::Http(e.without_url())
    }
}

#[derive(Clone)]
pub struct HttpClient {
    inner: Arc<RwLock<reqwest::Client>>,
    /// The same roots, never following a redirect (`redirect: "error"`/`"manual"` calls), kept in
    /// step by `set_roots` so it trusts the firewall's CA from the moment `inner` does.
    no_redirect: Arc<RwLock<reqwest::Client>>,
    extra_roots: Arc<RwLock<Vec<reqwest::Certificate>>>,
    /// The PEM the extra roots came from, for the connections made without reqwest (the vm-agent
    /// watchdog's handshakes), so they trust what this client trusts.
    extra_pem: Arc<RwLock<Vec<Vec<u8>>>>,
    /// The private control plane's CA (`CC_CONTROL_PLANE_CA`, [`private_cp`]): trusted beside the
    /// extra roots and kept when they are replaced (the firewall's CA refreshed).
    pinned: Vec<reqwest::Certificate>,
    pinned_pem: Option<Vec<u8>>,
    /// `get_resolved`'s clients, one per name and address, so each keeps its connections. Emptied
    /// when the roots change.
    resolved: Arc<RwLock<std::collections::HashMap<(String, std::net::SocketAddr), reqwest::Client>>>,
    /// Bumped whenever the roots change: a client built from older roots is never kept.
    roots_gen: Arc<std::sync::atomic::AtomicU64>,
    follow_redirects: bool,
}

fn build(extra: &[reqwest::Certificate], follow_redirects: bool) -> Result<reqwest::Client, ClientError> {
    build_with(extra, follow_redirects, None)
}

fn build_with(
    extra: &[reqwest::Certificate],
    follow_redirects: bool,
    resolve: Option<(&str, std::net::SocketAddr)>,
) -> Result<reqwest::Client, ClientError> {
    let mut b = reqwest::Client::builder()
        // The Mozilla roots, like the ones Node bundles, plus whatever was added.
        .use_rustls_tls()
        .connect_timeout(Duration::from_secs(30))
        // Node's `fetch` ignores HTTP(S)_PROXY; so does this (the agent box's egress is redsocks).
        .no_proxy()
        .redirect(if follow_redirects {
            reqwest::redirect::Policy::limited(20)
        } else {
            reqwest::redirect::Policy::none()
        });
    for c in extra {
        b = b.add_root_certificate(c.clone());
    }
    if let Some((host, addr)) = resolve {
        b = b.resolve(host, addr);
    }
    Ok(b.build()?)
}

impl HttpClient {
    /// `follow_redirects` is what `fetch` does by default; the firewall's calls to agents and the
    /// MCP `publicFetch` do not follow them.
    pub fn new(follow_redirects: bool) -> Result<Self, ClientError> {
        let (mut extra, mut extra_pem) = (Vec::new(), Vec::new());
        // NODE_EXTRA_CA_CERTS is how the Node build picks up the proxy CA after a restart.
        if let Ok(path) = std::env::var("NODE_EXTRA_CA_CERTS")
            && let Ok(pem) = std::fs::read(&path)
            && let Ok(certs) = reqwest::Certificate::from_pem_bundle(&pem)
        {
            extra.extend(certs);
            extra_pem.push(pem);
        }
        // The private console's two CAs (`private_cp`): its callback's, and its agents' pages' on a
        // firewall, which calls its agents in Docker by their `.localhost` names.
        let pinned: Vec<u8> = [
            private_cp::ca_from_env("CC_CONTROL_PLANE_CA"),
            private_cp::ca_from_env_for("CC_AGENT_PAGES_CA", private_cp::PAGES_NAME),
        ]
        .into_iter()
        .flatten()
        .flat_map(|mut p| {
            p.push(b'\n');
            p
        })
        .collect();
        Self::with_pinned(
            extra,
            extra_pem,
            (!pinned.is_empty()).then_some(pinned),
            follow_redirects,
        )
    }

    fn with_pinned(
        extra: Vec<reqwest::Certificate>,
        extra_pem: Vec<Vec<u8>>,
        pinned_pem: Option<Vec<u8>>,
        follow_redirects: bool,
    ) -> Result<Self, ClientError> {
        let pinned = match &pinned_pem {
            Some(pem) => reqwest::Certificate::from_pem_bundle(pem).map_err(|e| ClientError::Cert(e.to_string()))?,
            None => Vec::new(),
        };
        let all = [extra.as_slice(), pinned.as_slice()].concat();
        Ok(Self {
            inner: Arc::new(RwLock::new(build(&all, follow_redirects)?)),
            no_redirect: Arc::new(RwLock::new(build(&all, false)?)),
            extra_roots: Arc::new(RwLock::new(extra)),
            extra_pem: Arc::new(RwLock::new(extra_pem)),
            pinned,
            pinned_pem,
            resolved: Arc::default(),
            roots_gen: Arc::default(),
            follow_redirects,
        })
    }

    /// A client that also trusts `ca_pem` as the private control plane's CA, checked as
    /// `CC_CONTROL_PLANE_CA` is but without the box gate (tests).
    #[cfg(test)]
    pub(crate) fn with_control_plane_ca(follow_redirects: bool, ca_pem: &[u8]) -> Result<Self, ClientError> {
        private_cp::constrained_ca(ca_pem, private_cp::PRIVATE_NAME).map_err(ClientError::Cert)?;
        Self::with_pinned(Vec::new(), Vec::new(), Some(ca_pem.to_vec()), follow_redirects)
    }

    pub fn get(&self) -> reqwest::Client {
        self.inner.read().map(|c| c.clone()).unwrap_or_default()
    }

    /// A client with the same roots that never follows a redirect and dials `host` at `addr` (an
    /// agent in Docker, whose name does not lead to it). One per name and address, kept until the
    /// roots change.
    pub fn get_resolved(&self, host: &str, addr: std::net::SocketAddr) -> Result<reqwest::Client, ClientError> {
        let key = (host.to_owned(), addr);
        if let Some(c) = self.resolved.read().ok().and_then(|m| m.get(&key).cloned()) {
            return Ok(c);
        }
        let generation = self.roots_gen.load(std::sync::atomic::Ordering::SeqCst);
        let extra = self.extra_roots.read().map(|r| r.clone()).unwrap_or_default();
        let all = [extra.as_slice(), self.pinned.as_slice()].concat();
        let client = build_with(&all, false, Some((host, addr)))?;
        if let Ok(mut m) = self.resolved.write() {
            // The roots changed while it was built: used for this call, not kept.
            if self.roots_gen.load(std::sync::atomic::Ordering::SeqCst) != generation {
                return Ok(client);
            }
            // A firewall has at most a few hundred agents; a map that grows past that is started again.
            if m.len() >= 512 {
                m.clear();
            }
            m.insert(key, client.clone());
        }
        Ok(client)
    }

    /// A client with the same roots that never follows a redirect, whatever `new` was given.
    pub fn get_no_redirect(&self) -> reqwest::Client {
        self.no_redirect.read().map(|c| c.clone()).unwrap_or_default()
    }

    /// Trust exactly these extra roots from now on, in place of the ones added before
    /// (`setDefaultCACertificates([...bundled, pem])`): after a firewall restore the old CA goes.
    /// A PEM with no certificate in it is refused and changes nothing.
    pub fn replace_roots_pem(&self, pem: &[u8]) -> Result<(), ClientError> {
        self.set_roots(pem, true)
    }

    /// Trust one more root from now on (the firewall's CA, once its signature checked out).
    pub fn add_root_pem(&self, pem: &[u8]) -> Result<(), ClientError> {
        self.set_roots(pem, false)
    }

    /// The extra roots trusted now, as PEM (empty when there are none), the private control
    /// plane's CA included.
    pub fn extra_roots_pem(&self) -> Vec<u8> {
        let mut all = self.extra_pem.read().map(|p| p.clone()).unwrap_or_default();
        all.extend(self.pinned_pem.clone());
        all.join(&b'\n')
    }

    fn set_roots(&self, pem: &[u8], replace: bool) -> Result<(), ClientError> {
        let certs = reqwest::Certificate::from_pem_bundle(pem).map_err(|e| ClientError::Cert(e.to_string()))?;
        if certs.is_empty() {
            return Err(ClientError::Cert("no certificate in the PEM".into()));
        }
        let mut roots = self.extra_roots.write().map_err(|_| ClientError::Cert("lock".into()))?;
        let mut next = if replace { Vec::new() } else { roots.clone() };
        next.extend(certs);
        // The private control plane's CA stays whatever the firewall's CA does.
        let all = [next.as_slice(), self.pinned.as_slice()].concat();
        let client = build(&all, self.follow_redirects)?;
        let no_redirect = build(&all, false)?;
        *roots = next;
        if let Ok(mut p) = self.extra_pem.write() {
            if replace {
                p.clear();
            }
            p.push(pem.to_vec());
        }
        if let Ok(mut c) = self.inner.write() {
            *c = client;
        }
        if let Ok(mut c) = self.no_redirect.write() {
            *c = no_redirect;
        }
        if let Ok(mut m) = self.resolved.write() {
            self.roots_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            m.clear();
        }
        Ok(())
    }
}

/// Calls to the console's `/api/vm-agent/*`, each with a fresh box token.
#[derive(Clone)]
pub struct ConsoleClient {
    keys: KeysDir,
    http: HttpClient,
}

/// A console answer: the status and the body as JSON (`Value::Null` when it is not JSON).
#[derive(Debug, Clone)]
pub struct ConsoleAnswer {
    pub status: u16,
    pub body: Value,
}

impl ConsoleClient {
    pub fn new(keys: KeysDir, http: HttpClient) -> Self {
        Self { keys, http }
    }

    pub async fn post_json(&self, url: &str, body: &Value, timeout: Duration) -> Result<ConsoleAnswer, ClientError> {
        if let Some((status, body)) = local::call("POST", url, Some(body)).await {
            return Ok(ConsoleAnswer { status, body });
        }
        let token = cc_auth::sign::box_token(&self.keys)?;
        let res = self
            .http
            .get()
            .post(url)
            .bearer_auth(token)
            .header("content-type", "application/json")
            .body(serde_json::to_vec(body).unwrap_or_default())
            .timeout(timeout)
            .send()
            .await?;
        let status = res.status().as_u16();
        let body = res.json::<Value>().await.unwrap_or(Value::Null);
        Ok(ConsoleAnswer { status, body })
    }

    pub async fn get_json(&self, url: &str, timeout: Duration) -> Result<ConsoleAnswer, ClientError> {
        if let Some((status, body)) = local::call("GET", url, None).await {
            return Ok(ConsoleAnswer { status, body });
        }
        let token = cc_auth::sign::box_token(&self.keys)?;
        let res = self
            .http
            .get()
            .get(url)
            .bearer_auth(token)
            .timeout(timeout)
            .send()
            .await?;
        let status = res.status().as_u16();
        let body = res.json::<Value>().await.unwrap_or(Value::Null);
        Ok(ConsoleAnswer { status, body })
    }
}

#[cfg(test)]
mod private_cp_tests {
    use crate::private_cp::PRIVATE_NAME;
    use rcgen::{BasicConstraints, CertificateParams, CidrSubnet, GeneralSubtree, IsCa, KeyPair, NameConstraints};

    #[test]
    fn a_client_is_built_with_the_ca_and_refuses_another() {
        assert!(crate::HttpClient::with_control_plane_ca(true, b"not a pem").is_err());
    }

    #[test]
    fn replacing_the_firewalls_ca_keeps_the_console_ca() {
        let mut p = CertificateParams::new(Vec::<String>::new()).expect("params");
        p.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
        p.name_constraints = Some(NameConstraints {
            permitted_subtrees: vec![GeneralSubtree::DnsName(PRIVATE_NAME.into())],
            excluded_subtrees: vec![
                GeneralSubtree::IpAddress(CidrSubnet::V4([0; 4], [0; 4])),
                GeneralSubtree::IpAddress(CidrSubnet::V6([0; 16], [0; 16])),
            ],
        });
        let console = p.self_signed(&KeyPair::generate().expect("key")).expect("ca").pem();
        let mut f = CertificateParams::new(Vec::<String>::new()).expect("params");
        f.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let firewall = |_: u8| {
            f.clone()
                .self_signed(&KeyPair::generate().expect("key"))
                .expect("ca")
                .pem()
        };
        let c = crate::HttpClient::with_control_plane_ca(true, console.as_bytes()).expect("client");
        let (one, two) = (firewall(1), firewall(2));
        c.add_root_pem(one.as_bytes()).expect("add");
        c.replace_roots_pem(two.as_bytes()).expect("replace");
        let now = String::from_utf8(c.extra_roots_pem()).expect("utf8");
        assert!(now.contains(console.trim()), "the console's CA stays");
        assert!(
            now.contains(two.trim()) && !now.contains(one.trim()),
            "the firewall's old CA goes"
        );
    }
}
