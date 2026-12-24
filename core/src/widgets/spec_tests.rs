//! YN-296 slice 1b: where a widget may connect, and what a definition may
//! say. Synthetic hosts and values only; nothing here reads the network.
use super::{address, spec};
use serde_json::{json, Value};
use std::net::IpAddr;

fn weather() -> Value {
    json!({"spec":1,"title":"Weather","intervalMinutes":30,"size":"small",
        "source":{"type":"http","url":"https://weather.example.test/v1/now?lat=1.5&lon=2.5",
            "headers":{"accept":"application/json"},"secretHeaders":{}},
        "display":{"metrics":[{"label":"Now","path":"/current/temp","unit":"°C","decimals":1}],
            "line":{"label":"Next hours","x":"/hourly/time","y":"/hourly/temp","unit":"°C"}},
        "attribution":{"text":"Synthetic weather","url":"https://weather.example.test/about"}})
}

fn code(value: &Value) -> String {
    let error = spec::parse(value).unwrap_err().to_string();
    error.split(':').next().unwrap().to_string()
}

/// `value` with `pointer` set to `replacement`, added when it is not there.
fn with(mut value: Value, pointer: &str, replacement: Value) -> Value {
    let (parent, last) = pointer.rsplit_once('/').unwrap();
    match value.pointer_mut(parent).unwrap_or_else(|| panic!("{pointer}")) {
        Value::Object(map) => {
            map.insert(last.into(), replacement);
        }
        Value::Array(items) => items[last.parse::<usize>().unwrap()] = replacement,
        _ => panic!("{pointer}"),
    }
    value
}

#[test]
fn only_public_addresses_are_reached() {
    let refused = ["0.0.0.0", "0.1.2.3", "10.1.2.3", "100.64.0.1", "100.127.255.254", "127.0.0.1", "127.8.8.8", "169.254.169.254",
        "172.16.0.1", "172.31.255.255", "192.0.0.8", "192.0.2.1", "192.88.99.1", "192.168.1.1", "198.18.0.1", "198.19.255.255",
        "198.51.100.7", "203.0.113.9", "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255",
        "::", "::1", "::ffff:8.8.8.8", "::ffff:127.0.0.1", "::8.8.8.8", "64:ff9b::7f00:1", "64:ff9b::a00:1", "64:ff9b:1::1",
        "100::1", "2001::1", "2001:2::1", "2001:db8::1", "2002:808:808::1", "3fff::1", "5f00::1", "fc00::1", "fd12:3456::1",
        "fe80::1", "fec0::1", "ff02::1"];
    for text in refused {
        let ip: IpAddr = text.parse().unwrap();
        assert!(!address::public(ip), "{text} is not public");
    }
    let public = ["8.8.8.8", "1.1.1.1", "11.22.33.44", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1",
        "192.0.1.1", "198.17.255.255", "198.20.0.1", "223.255.255.255", "2606:4700:4700::1111", "2a00:1450:4001::1",
        "64:ff9b::808:808", "2001:200::1"];
    for text in public {
        let ip: IpAddr = text.parse().unwrap();
        assert!(address::public(ip), "{text} is public");
    }
}

#[test]
fn a_host_is_a_public_name_or_address_and_nothing_local() {
    for (text, authority) in [("Weather.Example.Test", "weather.example.test"), ("api.xn--fiqs8s.example", "api.xn--fiqs8s.example"),
        ("8.8.8.8", "8.8.8.8"), ("[2606:4700:4700::1111]", "[2606:4700:4700::1111]")] {
        assert_eq!(address::host(text).unwrap().authority(), authority, "{text}");
    }
    let refused = [
        ("localhost", "destination"), ("LOCALHOST", "destination"), ("printer.localhost", "destination"),
        ("nas.local", "destination"), ("db.internal", "destination"), ("1.0.0.127.in-addr.arpa", "destination"),
        ("router.home.arpa", "destination"), ("x.onion", "destination"), ("bad.invalid", "destination"),
        ("intranet", "destination"), ("127.1", "destination"), ("0x7f.0x1", "destination"), ("1.2.3.4.5", "destination"),
        ("10.0.0.1", "destination"), ("[::1]", "destination"), ("[::ffff:10.0.0.1]", "destination"),
        ("[fe80::1%25eth0]", "url"), ("[::1", "url"), ("example.test.", "url"), ("a..test", "url"), ("under_score.test", "url"),
        ("-lead.test", "url"), ("trail-.test", "url"), ("", "url"),
    ];
    for (text, expected) in refused {
        let error = address::host(text).unwrap_err().to_string();
        assert!(error.starts_with(&format!("{expected}:")), "{text}: {error}");
    }
    assert!(address::host(&format!("{}.test", "a".repeat(64))).is_err(), "a label is at most 63");
}

#[test]
fn a_source_url_is_https_to_port_443_with_no_sign_in_or_fragment() {
    for good in ["https://weather.example.test/v1?x=1", "https://weather.example.test:443/v1", "https://weather.example.test",
        "https://8.8.8.8/dns", "https://[2606:4700:4700::1111]/q"] {
        address::url(good).unwrap_or_else(|e| panic!("{good}: {e}"));
    }
    let refused = [
        ("http://weather.example.test/", "scheme"), ("HTTPS://weather.example.test/", "scheme"), ("ftp://x.test/", "scheme"),
        ("https://user:pass@weather.example.test/", "url"), ("https://key@weather.example.test/", "url"),
        ("https://weather.example.test/#frag", "url"), ("https://weather.example.test/a b", "url"),
        ("https://weather.example.test:8443/", "destination"), ("https://weather.example.test:80/", "destination"),
        ("https://127.0.0.1/", "destination"), ("https://localhost/", "destination"), ("https://[::1]:443/", "destination"),
        ("https://169.254.169.254/latest/meta-data", "destination"), ("https://metadata.internal/", "destination"),
    ];
    for (url, expected) in refused {
        let error = address::url(url).unwrap_err().to_string();
        assert!(error.starts_with(&format!("{expected}:")), "{url}: {error}");
    }
    let long = format!("https://weather.example.test/{}", "a".repeat(address::MAX_URL));
    assert!(address::url(&long).unwrap_err().to_string().starts_with("url:"));
}

#[test]
fn a_definition_is_checked_whole_and_each_refusal_has_its_code() {
    let spec = spec::parse(&weather()).unwrap();
    let needs = spec.needs().unwrap();
    assert_eq!((needs.hosts.as_slice(), needs.slots.len(), needs.requests_per_day), (&["weather.example.test".to_owned()][..], 0, 48));
    let keyed = with(weather(), "/source/secretHeaders", json!({"authorization":"weather-key","x-api-key":"weather-key"}));
    assert_eq!(spec::parse(&keyed).unwrap().needs().unwrap().slots.into_iter().collect::<Vec<_>>(), ["weather-key"]);
    assert_eq!(spec::parse(&with(weather(), "/intervalMinutes", json!(7))).unwrap().needs().unwrap().requests_per_day, 206);

    let cases: Vec<(Value, &str)> = vec![
        (json!([1]), "spec_invalid"),
        (with(weather(), "/spec", json!(3)), "spec_version"),
        (with(weather(), "/spec", json!("1")), "spec_version"),
        (with(weather(), "/source/type", json!("quota")), "source"),
        (with(weather(), "/source/type", json!("script")), "source"),
        (with(weather(), "/allowPrivate", json!(true)), "spec_invalid"),
        (with(weather(), "/source/allowPrivate", json!(true)), "spec_invalid"),
        (with(weather(), "/source/method", json!("POST")), "spec_invalid"),
        (with(weather(), "/source/body", json!("{}")), "spec_invalid"),
        (with(weather(), "/display/transform", json!("x => x")), "spec_invalid"),
        (with(weather(), "/title", json!("")), "title"),
        (with(weather(), "/title", json!("x".repeat(81))), "title"),
        (with(weather(), "/title", json!("line\nbreak")), "title"),
        (with(weather(), "/intervalMinutes", json!(0)), "interval"),
        (with(weather(), "/intervalMinutes", json!(1441)), "interval"),
        (with(weather(), "/intervalMinutes", json!(-5)), "spec_invalid"),
        (with(weather(), "/size", json!("huge")), "size"),
        (with(weather(), "/source/url", json!("http://weather.example.test/")), "scheme"),
        (with(weather(), "/source/url", json!("https://10.0.0.8/")), "destination"),
        (with(weather(), "/source/url", json!("https://u:p@weather.example.test/")), "url"),
        (with(weather(), "/source/headers", json!({"authorization":"Bearer abc"})), "header"),
        (with(weather(), "/source/headers", json!({"Accept":"application/json"})), "header"),
        (with(weather(), "/source/headers", json!({"host":"elsewhere.test"})), "header"),
        (with(weather(), "/source/headers", json!({"cookie":"a=b"})), "header"),
        (with(weather(), "/source/headers", json!({"proxy-authorization":"x"})), "header"),
        (with(weather(), "/source/headers", json!({"x-forwarded-host":"elsewhere.test"})), "header"),
        (with(weather(), "/source/headers", json!({"transfer-encoding":"chunked"})), "header"),
        (with(weather(), "/source/headers", json!({"accept-encoding":"gzip"})), "header"),
        (with(weather(), "/source/headers", json!({"x-a":"one\r\nx-b: two"})), "header"),
        (with(weather(), "/source/headers", json!({"x-a":"x".repeat(1025)})), "header"),
        (with(weather(), "/source/headers", json!({"bad name":"x"})), "header"),
        (with(weather(), "/source/headers", (0..9).map(|i| (format!("x-h{i}"), json!("v"))).collect::<serde_json::Map<_, _>>().into()),
            "header"),
        (with(weather(), "/source/secretHeaders", json!({"proxy-authorization":"weather-key"})), "header"),
        (with(weather(), "/source/secretHeaders", json!({"cookie":"weather-key"})), "header"),
        (with(weather(), "/source/secretHeaders", json!({"x-api-key":"Weather Key"})), "secret_slot"),
        (with(weather(), "/source/secretHeaders", json!({"x-api-key":"-key"})), "secret_slot"),
        (with(weather(), "/source/secretHeaders", json!({"x-api-key":""})), "secret_slot"),
        (with(weather(), "/source/secretHeaders", json!({"x-api-key":"sk-live-0123456789abcdefABCDEF"})), "secret_slot"),
        (with(weather(), "/display/metrics", json!([])), "display"),
        (with(weather(), "/display/metrics", json!((0..7).map(|i| json!({"label":format!("m{i}"),"path":"/a"})).collect::<Vec<_>>())),
            "display"),
        (with(weather(), "/display/metrics/0/path", json!("current/temp")), "display"),
        (with(weather(), "/display/metrics/0/path", json!("/a~2b")), "display"),
        (with(weather(), "/display/metrics/0/decimals", json!(7)), "display"),
        (with(weather(), "/display/metrics/0/label", json!("")), "display"),
        (with(weather(), "/display/line/x", json!("hourly")), "display"),
        (with(weather(), "/attribution/url", json!("http://weather.example.test/")), "attribution"),
        (with(weather(), "/attribution/text", json!("")), "attribution"),
    ];
    for (value, expected) in cases {
        assert_eq!(code(&value), expected, "{value}");
    }
    // A pointer may escape ~ and /, and be empty (the whole answer).
    spec::parse(&with(weather(), "/display/metrics/0/path", json!("/a~0b/c~1d"))).unwrap();
    spec::parse(&with(weather(), "/display/metrics/0/path", json!(""))).unwrap();
}

fn usage() -> Value {
    json!({"spec":1,"title":"Subscription usage","intervalMinutes":5,"size":"wide",
        "source":{"type":"quota","show":["claude","codex","deepseek"]},"display":{"quota":"weekLeft"}})
}

#[test]
fn a_usage_widget_names_only_its_scopes_and_reads_no_more_often_than_the_quota_reader() {
    let spec = spec::parse(&usage()).unwrap();
    assert!(spec.is_quota() && !spec::parse(&weather()).unwrap().is_quota());
    assert_eq!(spec.source.show, ["claude", "codex", "deepseek"]);
    assert_eq!(spec::QUOTA_MINUTES, 5);
    spec::parse(&with(usage(), "/source/show", json!(["deepseek", "claude"]))).unwrap();
    spec::parse(&with(usage(), "/intervalMinutes", json!(60))).unwrap();
    // Neither kind carries the other's fields once kept: an HTTP definition
    // is written as before PR2, so its digest is the same.
    let http = serde_json::to_value(spec::parse(&weather()).unwrap()).unwrap();
    assert!(http["source"].get("show").is_none() && http["display"].get("quota").is_none(), "{http}");
    let kept = serde_json::to_value(&spec).unwrap();
    assert!(kept["source"].get("url").is_none(), "{kept}");

    let cases: Vec<(Value, &str)> = vec![
        (with(usage(), "/intervalMinutes", json!(4)), "interval"),
        (with(usage(), "/intervalMinutes", json!(1)), "interval"),
        (with(usage(), "/source/show", json!([])), "source"),
        (with(usage(), "/source/show", json!(["gemini"])), "source"),
        (with(usage(), "/source/show", json!(["Claude"])), "source"),
        (with(usage(), "/source/show", json!(["claude", "codex", "claude"])), "source"),
        (with(usage(), "/source/show", json!("claude")), "spec_invalid"),
        (with(usage(), "/source/url", json!("https://weather.example.test/v1/now")), "source"),
        (with(usage(), "/source/headers", json!({"accept":"application/json"})), "source"),
        (with(usage(), "/source/secretHeaders", json!({"x-api-key":"weather-key"})), "source"),
        // Its accounts are the user's grant, never the definition's.
        (with(usage(), "/source/account", json!("claude:0123abcd")), "spec_invalid"),
        (with(usage(), "/source/accounts", json!(["deepseek:ds-a"])), "spec_invalid"),
        (with(usage(), "/display", json!({})), "display"),
        (with(usage(), "/display/quota", json!("balance")), "display"),
        (with(usage(), "/display/metrics", json!([{"label":"Left","path":"/a"}])), "display"),
        (with(usage(), "/display/history", json!({"label":"Left","path":"/a"})), "display"),
        (with(usage(), "/display/line", json!({"label":"Left","x":"/a","y":"/b"})), "display"),
        (with(weather(), "/display/quota", json!("weekLeft")), "display"),
        (with(weather(), "/source/show", json!(["claude"])), "source"),
    ];
    for (value, expected) in cases {
        assert_eq!(code(&value), expected, "{value}");
    }
}

/// A later spec is a whole number above this Core's (design r2 §6.5), read
/// before anything else a definition says; every other refusal, of the
/// version or of the rest, is a definition this Core refuses as it is.
#[test]
fn only_a_whole_spec_number_above_this_cores_is_a_later_definition() {
    let later = |value: &Value| spec::parse(value).unwrap_err().is::<spec::Unsupported>();
    for value in [with(weather(), "/spec", json!(3)), with(with(weather(), "/spec", json!(7)), "/source/type", json!("chain")),
        json!({"spec": 3})] {
        assert!(later(&value), "{value}");
        assert_eq!(code(&value), "spec_version");
    }
    for value in [with(weather(), "/spec", json!(0)), with(weather(), "/spec", json!("2")), with(weather(), "/spec", json!(2.5)),
        with(weather(), "/spec", json!(-2)), with(weather(), "/spec", Value::Null), json!({"title": "No spec"}), json!([2]),
        with(weather(), "/title", json!("")), with(weather(), "/source/type", json!("chain")),
        with(weather(), "/before", json!([]))] {
        assert!(!later(&value), "{value}");
    }
}
