//! Where a Home widget may read from (YN-296 slice 1b, lead decision 15581
//! §1): a public host, over HTTPS, on port 443. There is no switch for a
//! private address or plain HTTP, in a definition or anywhere else.
//!
//! One check serves every step that reaches a source: a definition when it is
//! drafted, a key's host when the user binds it, and each read (a trial, the
//! read an enable is offered on, and a refresh), which checks the URL again
//! and then every address its name resolves to (fetch.rs). A name is refused
//! before resolution when it can only be local (`localhost`, `.local`,
//! `.internal`, a single label, a numeric last label), and after it when any
//! address it resolves to is not public.
#![cfg_attr(not(test), allow(dead_code))]
use anyhow::{bail, ensure, Result};
use axum::http::Uri;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// The longest URL a definition may name.
pub(crate) const MAX_URL: usize = 2048;
/// The one port a widget reads from.
pub(crate) const PORT: u16 = 443;

/// A source's host: a name, or an address written in the URL.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Host {
    Name(String),
    Ip(IpAddr),
}

impl Host {
    /// As a URL's authority writes it, in lower case: an IPv6 address in
    /// brackets. A key is bound to this text, and a grant names it.
    pub(crate) fn authority(&self) -> String {
        match self {
            Host::Name(name) => name.clone(),
            Host::Ip(IpAddr::V4(ip)) => ip.to_string(),
            Host::Ip(IpAddr::V6(ip)) => format!("[{ip}]"),
        }
    }
}

/// A source URL: `https://`, a public host, port 443 or none, no user name or
/// password, no fragment. Refused as `scheme`, `url` or `destination`.
pub(crate) fn url(text: &str) -> Result<(Uri, Host)> {
    ensure!(text.len() <= MAX_URL, "url: a source URL is at most {MAX_URL} bytes");
    ensure!(text.starts_with("https://"), "scheme: a widget reads only https:// URLs");
    ensure!(!text.bytes().any(|b| b.is_ascii_whitespace() || b.is_ascii_control()), "url: a source URL has no spaces or control characters");
    ensure!(!text.contains('#'), "url: a source URL has no fragment (#)");
    let Ok(uri) = text.parse::<Uri>() else { bail!("url: not a URL") };
    let Some(authority) = uri.authority() else { bail!("url: a source URL names a host") };
    ensure!(!authority.as_str().contains('@'), "url: a source URL carries no user name or password; a key goes in secretHeaders");
    if let Some(port) = authority.port_u16() {
        ensure!(port == PORT, "destination: a widget reads only from port {PORT}");
    } else {
        ensure!(!authority.as_str().ends_with(':'), "url: a port is a number");
    }
    let host = host(authority.host())?;
    Ok((uri, host))
}

/// A host as a URL or a key's binding names it: a public IP address, or a
/// name that is not local. Refused as `url` or `destination`.
pub(crate) fn host(text: &str) -> Result<Host> {
    let lower = text.to_ascii_lowercase();
    if let Some(inner) = lower.strip_prefix('[') {
        let Some(inner) = inner.strip_suffix(']') else { bail!("url: an IPv6 address is written in brackets") };
        let Ok(ip) = inner.parse::<Ipv6Addr>() else { bail!("url: not an IPv6 address (a zone is not taken)") };
        return literal(IpAddr::V6(ip));
    }
    if let Ok(ip) = lower.parse::<Ipv4Addr>() {
        return literal(IpAddr::V4(ip));
    }
    ensure!(!lower.is_empty() && lower.len() <= 253, "url: a host name is 1 to 253 characters");
    let labels: Vec<&str> = lower.split('.').collect();
    for label in &labels {
        ensure!(!label.is_empty() && label.len() <= 63
            && label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && !label.starts_with('-') && !label.ends_with('-'),
            "url: a host name is labels of a-z, 0-9 and -, each 1 to 63 characters, with no dot at its end");
    }
    // One label is looked up in the host's own search domains; a last label
    // that starts with a digit is no top-level domain, and a resolver may read
    // the whole name as an address (127.1, 0x7f.1).
    ensure!(labels.len() >= 2, "destination: a single-label name is a local name; name the public host in full");
    ensure!(labels.last().is_some_and(|last| last.as_bytes()[0].is_ascii_lowercase()),
        "destination: the host's last label is not a top-level domain");
    let last = *labels.last().unwrap_or(&"");
    ensure!(lower != "localhost" && !["localhost", "local", "internal", "arpa", "invalid", "onion"].contains(&last),
        "destination: .{last} names are not public");
    Ok(Host::Name(lower))
}

fn literal(ip: IpAddr) -> Result<Host> {
    ensure!(public(ip), "destination: {ip} is not a public address");
    Ok(Host::Ip(ip))
}

/// IPv4 blocks that are not public (IANA special-purpose registry): this
/// network, private, shared (CGNAT), loopback, link-local, IETF protocol
/// assignments, the three documentation ranges, 6to4 relay, benchmarking,
/// multicast, and reserved with the broadcast address.
const V4_REFUSED: &[(u32, u32)] = &[
    (0x0000_0000, 8),
    (0x0a00_0000, 8),
    (0x6440_0000, 10),
    (0x7f00_0000, 8),
    (0xa9fe_0000, 16),
    (0xac10_0000, 12),
    (0xc000_0000, 24),
    (0xc000_0200, 24),
    (0xc058_6300, 24),
    (0xc0a8_0000, 16),
    (0xc612_0000, 15),
    (0xc633_6400, 24),
    (0xcb00_7100, 24),
    (0xe000_0000, 4),
    (0xf000_0000, 4),
];

/// Whether a widget may connect to `ip`. IPv6 must be global unicast
/// (2000::/3) outside the IETF protocol block, documentation, 6to4 and the
/// IPv6 documentation prefix 3fff::/20; NAT64's well-known prefix is checked
/// as the IPv4 address it carries. Everything else (loopback, unspecified,
/// IPv4-mapped, unique local, link-local, multicast, discard) is refused.
pub(crate) fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => public_v4(ip),
        IpAddr::V6(ip) => {
            let s = ip.segments();
            if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
                return public_v4(Ipv4Addr::from(((s[6] as u32) << 16) | s[7] as u32));
            }
            let global = s[0] & 0xe000 == 0x2000;
            let ietf = s[0] == 0x2001 && s[1] < 0x0200;
            let documentation = (s[0] == 0x2001 && s[1] == 0x0db8) || (s[0] == 0x3fff && s[1] & 0xf000 == 0);
            let six_to_four = s[0] == 0x2002;
            global && !ietf && !documentation && !six_to_four
        }
    }
}

fn public_v4(ip: Ipv4Addr) -> bool {
    let bits = u32::from(ip);
    !V4_REFUSED.iter().any(|&(net, len)| bits >> (32 - len) == net >> (32 - len))
}
