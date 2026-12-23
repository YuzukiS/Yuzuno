//! A Home widget's read (YN-296 slice 1b, lead decision 15581 §1 and §3): one
//! HTTPS GET of a public host on port 443, and nothing else.
//!
//! - **One check for every read.** `plan` checks the source as a draft is
//!   checked (address.rs), puts each key only in its header and only when the
//!   request's host is the one its slot is bound to, and refuses before any
//!   connection otherwise. A trial, the offer an enable is made on, a resume
//!   and a refresh all go through it (authorize.rs).
//! - **The address connected to is the address checked.** The name is
//!   resolved here, every address it resolves to must be public (one that is
//!   not refuses the read), and the connection dials only those addresses;
//!   hyper's own resolver is never used, so nothing is resolved twice. The
//!   socket's peer is checked to be the address dialled. An address in the
//!   URL is checked by the same rule.
//! - **Nothing rewrites the destination.** No proxy is used, whatever the
//!   environment says (`HTTPS_PROXY` included); a redirect is never followed
//!   (`redirect_refused`); TLS is verified against webpki's roots for the
//!   URL's host (https.rs).
//! - **Bounded.** The answer is at most `max_bytes`, and the whole exchange,
//!   connection to the last byte, at most `timeout`.
//! - **Fixed failures.** A failure is one of a few codes (design §6.4), never
//!   an answer's text, a header, an address or a key. Every key sent is
//!   redacted out of the answer before it leaves this module.
//!
//! A test build can resolve names from a table and dial a local stand-in
//! instead of each checked address (`TestNet`); a production build has no
//! such path.
use super::{
    address::{self, Host},
    secrets::{Key, Redactor},
    spec::Source,
    store,
};
use axum::{
    body::Bytes,
    http::{header, HeaderMap, HeaderName, HeaderValue, Request, Uri},
};
use http_body_util::{BodyExt, Empty, LengthLimitError, Limited};
use hyper_util::{client::legacy::Client, rt::{TokioExecutor, TokioIo}};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fmt,
    future::Future,
    io,
    net::{IpAddr, SocketAddr},
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};
use tokio::net::TcpStream;

/// Defaults of the reads' limits (design §9: `requestTimeoutSeconds`,
/// `maxResponseKiB`); the user's settings change them (limits.rs).
pub(crate) const TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const MAX_BYTES: usize = 1024 * 1024;
/// The longest a source's Retry-After is waited for.
pub(crate) const MAX_RETRY_AFTER: Duration = Duration::from_secs(24 * 60 * 60);
const USER_AGENT: &str = concat!("yuzuno-core/", env!("CARGO_PKG_VERSION"), " (home widget)");

/// Why a read gave nothing. Its text is its code, and nothing else.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Failure {
    /// The host, or an address it resolves to, is not public.
    DestinationRefused,
    /// The source breaks a definition's rules (spec.rs), such as a header
    /// Core never sends.
    SourceRefused,
    /// The name did not resolve, nothing answered, or TLS failed.
    Connect,
    Timeout,
    RedirectRefused,
    Auth(u16),
    /// 429, or 503 with a Retry-After; how long the source asked to wait.
    RateLimited { status: u16, retry_after: Option<Duration> },
    Http(u16),
    TooLarge,
    /// The answer stopped before its end.
    BodyCut,
    NotJson,
    /// A slot the definition names has no key.
    SecretMissing,
    /// A slot's key is bound to another host than the request's.
    SecretHostMismatch,
    /// A slot's key is not the one the widget was enabled with.
    SecretChanged,
    /// An account a usage widget was granted is gone, or is another account
    /// now (quota_source.rs).
    AccountChanged,
    /// No account a usage widget was granted has a reading yet.
    QuotaUnread,
}

/// What a failure asks of a widget's schedule (design §6.4).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Class {
    /// Stop until the user acts: a key refused, missing or changed.
    Auth,
    /// Wait as long as the source asked.
    RateLimited,
    /// Try again later, backing off.
    Temporary,
    /// The same read would fail again.
    Permanent,
}

impl Failure {
    pub(crate) fn code(&self) -> String {
        match self {
            Failure::DestinationRefused => "destination_refused".into(),
            Failure::SourceRefused => "source_refused".into(),
            Failure::Connect => "connect".into(),
            Failure::Timeout => "timeout".into(),
            Failure::RedirectRefused => "redirect_refused".into(),
            Failure::Auth(status) => format!("auth_{status}"),
            Failure::RateLimited { status, .. } => format!("rate_limited_{status}"),
            Failure::Http(status) => format!("http_{status}"),
            Failure::TooLarge => "too_large".into(),
            Failure::BodyCut => "body_cut".into(),
            Failure::NotJson => "not_json".into(),
            Failure::SecretMissing => "secret_missing".into(),
            Failure::SecretHostMismatch => "secret_host_mismatch".into(),
            Failure::SecretChanged => "secret_changed".into(),
            Failure::AccountChanged => "account_changed".into(),
            Failure::QuotaUnread => "quota_unread".into(),
        }
    }

    pub(crate) fn class(&self) -> Class {
        match self {
            Failure::Auth(_) | Failure::SecretMissing | Failure::SecretChanged | Failure::AccountChanged => Class::Auth,
            Failure::RateLimited { .. } => Class::RateLimited,
            Failure::Connect | Failure::Timeout | Failure::BodyCut | Failure::QuotaUnread => Class::Temporary,
            Failure::Http(status) if *status >= 500 => Class::Temporary,
            _ => Class::Permanent,
        }
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.code())
    }
}

impl std::error::Error for Failure {}

/// One read, checked and ready: the only thing `Reader::read` sends.
pub(crate) struct Plan {
    uri: Uri,
    host: Host,
    headers: HeaderMap,
    redactor: Redactor,
    /// The slots it sends and the version of each key, `slot@version` by
    /// slot, joined by commas; empty when it sends none.
    pub(crate) account: String,
    /// Two reads share one answer only when this is equal: the same source
    /// (URL, headers, slots) with the same keys (lead decision 15581 §3).
    pub(crate) dedup: String,
}

impl fmt::Debug for Plan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Plan").field("uri", &self.uri).field("host", &self.host)
            .field("headers", &self.headers.keys().map(HeaderName::as_str).collect::<Vec<_>>())
            .field("account", &self.account).finish()
    }
}

impl Plan {
    /// The hosts it reaches, as a grant names them.
    pub(crate) fn targets(&self) -> Vec<String> {
        vec![self.host.authority()]
    }
}

/// Checks `source` with the keys of its slots that are set, and plans its
/// read: refused, before anything connects, when the source is not one a
/// widget may read, a slot has no key, or a key is bound to another host.
pub(crate) fn plan(source: &Source, keys: &BTreeMap<String, Key>) -> Result<Plan, Failure> {
    // A usage widget sends no request (quota_source.rs).
    if source.kind != "http" {
        return Err(Failure::SourceRefused);
    }
    let (uri, host) = address::url(&source.url).map_err(|_| Failure::DestinationRefused)?;
    source.check().map_err(|_| Failure::SourceRefused)?;
    let mut headers = HeaderMap::new();
    headers.insert(header::USER_AGENT, HeaderValue::from_static(USER_AGENT));
    for (name, value) in &source.headers {
        let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value)) else {
            return Err(Failure::SourceRefused);
        };
        headers.insert(name, value);
    }
    let authority = host.authority();
    let mut sent = Vec::new();
    let mut account = Vec::new();
    for (name, slot) in &source.secret_headers {
        let key = keys.get(slot).ok_or(Failure::SecretMissing)?;
        if key.host != authority {
            return Err(Failure::SecretHostMismatch);
        }
        let (Ok(name), Ok(mut value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(key.value.expose())) else {
            return Err(Failure::SecretMissing);
        };
        value.set_sensitive(true);
        headers.insert(name, value);
        sent.push(&key.value);
        account.push(format!("{slot}@{}", key.key_version));
    }
    account.sort();
    account.dedup();
    let account = account.join(",");
    let dedup = store::digest(&json!({"account": account, "source": source}));
    Ok(Plan { uri, host, headers, redactor: Redactor::of(sent), account, dedup })
}

/// What a source answered, with every key sent redacted out, and how many
/// bytes it was (a chain bounds its steps' answers together, chain.rs).
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Reading {
    pub(crate) body: Value,
    pub(crate) observed_at: String,
    pub(crate) bytes: usize,
}

/// Reads sources over the public network, or in a test through `TestNet`.
pub(crate) struct Reader {
    pub(crate) timeout: Duration,
    pub(crate) max_bytes: usize,
    #[cfg(test)]
    pub(crate) test: Option<TestNet>,
}

/// A test's network: the names it resolves, the one address every checked
/// address is dialled at (a stand-in on 127.0.0.1), and the stand-in's root.
#[cfg(test)]
#[derive(Clone)]
pub(crate) struct TestNet {
    pub(crate) names: BTreeMap<String, Vec<IpAddr>>,
    pub(crate) dial: SocketAddr,
    pub(crate) root: rustls::pki_types::CertificateDer<'static>,
}

impl Default for Reader {
    fn default() -> Self {
        Self {
            timeout: TIMEOUT,
            max_bytes: MAX_BYTES,
            #[cfg(test)]
            test: None,
        }
    }
}

impl Reader {
    pub(crate) async fn read(&self, plan: &Plan) -> Result<Reading, Failure> {
        tokio::time::timeout(self.timeout, self.exchange(plan)).await.unwrap_or(Err(Failure::Timeout))
    }

    async fn exchange(&self, plan: &Plan) -> Result<Reading, Failure> {
        let addresses = self.resolve(&plan.host).await?;
        let pinned = Pinned { host: plan.host.clone().into(), addresses: addresses.into(), dial: self.dial() };
        let connector = crate::https::connector(self.roots(), pinned).map_err(|_| Failure::Connect)?;
        // No idle connection outlives the read: the next one checks again.
        let client: Client<_, Empty<Bytes>> = Client::builder(TokioExecutor::new()).pool_max_idle_per_host(0).build(connector);
        let mut request = Request::get(plan.uri.clone()).body(Empty::new()).map_err(|_| Failure::DestinationRefused)?;
        *request.headers_mut() = plan.headers.clone();
        let response = client.request(request).await.map_err(|error| if refused(&error) {
            Failure::DestinationRefused
        } else {
            Failure::Connect
        })?;
        let status = response.status().as_u16();
        let retry_after = retry_after(response.headers());
        match status {
            200..=299 => {}
            300..=399 => return Err(Failure::RedirectRefused),
            401 | 403 => return Err(Failure::Auth(status)),
            429 => return Err(Failure::RateLimited { status, retry_after }),
            503 if retry_after.is_some() => return Err(Failure::RateLimited { status, retry_after }),
            _ => return Err(Failure::Http(status)),
        }
        let declared = response.headers().get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok());
        if declared.is_some_and(|length| length > self.max_bytes as u64) {
            return Err(Failure::TooLarge);
        }
        let body = Limited::new(response.into_body(), self.max_bytes).collect().await.map_err(|error| {
            if error.downcast_ref::<LengthLimitError>().is_some() { Failure::TooLarge } else { Failure::BodyCut }
        })?.to_bytes();
        let bytes = body.len();
        let mut body: Value = serde_json::from_slice(&body).map_err(|_| Failure::NotJson)?;
        plan.redactor.json(&mut body);
        Ok(Reading { body, observed_at: crate::model::now(), bytes })
    }

    /// Every address of the host, each public, or the read is refused.
    async fn resolve(&self, host: &Host) -> Result<Vec<SocketAddr>, Failure> {
        let mut found: Vec<IpAddr> = match host {
            Host::Ip(ip) => vec![*ip],
            Host::Name(name) => self.lookup(name).await?,
        };
        let mut seen = std::collections::BTreeSet::new();
        found.retain(|ip| seen.insert(*ip));
        if found.is_empty() {
            return Err(Failure::Connect);
        }
        if !found.iter().all(|ip| address::public(*ip)) {
            return Err(Failure::DestinationRefused);
        }
        Ok(found.into_iter().map(|ip| SocketAddr::new(ip, address::PORT)).collect())
    }

    async fn lookup(&self, name: &str) -> Result<Vec<IpAddr>, Failure> {
        #[cfg(test)]
        if let Some(net) = &self.test {
            return Ok(net.names.get(name).cloned().unwrap_or_default());
        }
        let found = tokio::net::lookup_host((name, address::PORT)).await.map_err(|_| Failure::Connect)?;
        Ok(found.map(|at| at.ip()).collect())
    }

    fn roots(&self) -> rustls::RootCertStore {
        #[allow(unused_mut)]
        let mut roots = crate::https::roots();
        #[cfg(test)]
        if let Some(net) = &self.test {
            roots.add(net.root.clone()).expect("the stand-in's root");
        }
        roots
    }

    fn dial(&self) -> Option<SocketAddr> {
        #[cfg(test)]
        if let Some(net) = &self.test {
            return Some(net.dial);
        }
        None
    }
}

/// The longest wait a 429 or 503 asks for: seconds, or an HTTP date (RFC
/// 9110 §10.2.3), at most a day; a date already past is no wait.
pub(crate) fn retry_after(headers: &HeaderMap) -> Option<Duration> {
    let text = headers.get(header::RETRY_AFTER)?.to_str().ok()?.trim();
    let wait = if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()) {
        Duration::from_secs(text.parse::<u64>().unwrap_or(u64::MAX))
    } else {
        let at = chrono::DateTime::parse_from_rfc2822(text).ok()?;
        (at.with_timezone(&chrono::Utc) - chrono::Utc::now()).to_std().unwrap_or(Duration::ZERO)
    };
    Some(wait.min(MAX_RETRY_AFTER))
}

/// A connection refused because its peer is not the address checked.
#[derive(Debug)]
struct Refused;

impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("destination_refused")
    }
}

impl std::error::Error for Refused {}

fn refused(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut next = Some(error);
    while let Some(error) = next {
        if error.is::<Refused>() || error.downcast_ref::<io::Error>().and_then(|e| e.get_ref()).is_some_and(|inner| inner.is::<Refused>()) {
            return true;
        }
        next = error.source();
    }
    false
}

/// Whether the client asks to connect to the planned host on port 443. The
/// URI's host is parsed as drafting parses it (address.rs), so an address
/// matches however the URL writes it (`[2606:4700:4700:0::1111]` is
/// `[2606:4700:4700::1111]`), and a name matches in any case.
pub(super) fn connects_to(uri: &Uri, planned: &Host) -> bool {
    uri.port_u16().is_none_or(|port| port == address::PORT)
        && uri.host().and_then(|host| address::host(host).ok()).as_ref() == Some(planned)
}

/// Connects only to the addresses checked for the planned host, in order,
/// and only for that host and port.
#[derive(Clone)]
struct Pinned {
    host: Arc<Host>,
    addresses: Arc<[SocketAddr]>,
    /// A test's stand-in, dialled instead of each checked address.
    dial: Option<SocketAddr>,
}

impl tower::Service<Uri> for Pinned {
    type Response = TokioIo<TcpStream>;
    type Error = io::Error;
    type Future = Pin<Box<dyn Future<Output = io::Result<Self::Response>> + Send>>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, uri: Uri) -> Self::Future {
        let this = self.clone();
        Box::pin(async move {
            if !connects_to(&uri, &this.host) {
                return Err(io::Error::other(Refused));
            }
            let mut last = io::Error::from(io::ErrorKind::NotConnected);
            for checked in this.addresses.iter() {
                let to = this.dial.unwrap_or(*checked);
                match TcpStream::connect(to).await {
                    Ok(stream) => {
                        if stream.peer_addr()? != to {
                            return Err(io::Error::other(Refused));
                        }
                        let _ = stream.set_nodelay(true);
                        return Ok(TokioIo::new(stream));
                    }
                    Err(error) => last = error,
                }
            }
            Err(last)
        })
    }
}
