//! Usage widgets (YN-296 PR2; design §6.3, with the lead's bounds in task
//! comments 15581 and 15706): a widget whose source is the subscription quota
//! reader (routing_readings/quota.rs). It sends nothing itself and never
//! starts a pass of the reader: a run shows what the reader keeps of the
//! accounts its grant names, each at the time it was read.
//!
//! - **Exact accounts.** Enabling a version grants the scopes it shows and
//!   every account in them that Core can name now: each claude-swap account
//!   by its fingerprint, each Codex login by its home and a fingerprint of its
//!   account, each local DeepSeek key by its id and the write of it Core
//!   keeps a version of (routing_keys `versioned_keys`: random, never
//!   anything of the value). A 1Password key is never offered, so a widget
//!   never has Core ask 1Password.
//! - **An account added later** is neither shown nor read for the widget
//!   until the user enables a version again. The user's trial reads its
//!   scopes whole, as a page does (quota.rs `want`), and the offer lists
//!   every account there then; the widget shows the new one once enabled.
//! - **Another account is another grant.** An account granted that is gone,
//!   or that is another account now (a claude-swap account removed, a Codex
//!   home signed in to another account, a key set again, even within the
//!   second, or moved to 1Password), pauses the widget (`account_changed`),
//!   and only the user enables it again. A balance shows only when it was
//!   read with the write granted (`keyVersion`): one read with the earlier
//!   key, answering late, never shows as the new key's.
//! - **The reader reads for it** on each timed pass, every five minutes,
//!   while the widget is active (`standing`): only the accounts its grant
//!   names, merged with what pages and the routing policy read. Read for
//!   widgets alone, claude-swap's list keeps only the accounts granted, and a
//!   Codex home's quota is asked for only when its login is an account
//!   granted there (quota.rs). A run shows the newer of what pages and the
//!   policy read and what was read for widgets.
//! - **Its time is the reading's.** A snapshot's time is that of the oldest
//!   reading it shows, and it is stale when that reading is, as the reader
//!   says (quota.rs `STALE_AFTER_SECONDS`). A run that reads the same
//!   readings again shows them at the same time.
//!
//! No email, folder or key value is in anything here: an account is named by
//! a fingerprint, a home's id and label, or a key's id.
use super::{
    fetch::Failure,
    spec::{self, Spec},
    store::{self, State},
};
use crate::{
    routing_accounts::{self, CodexHome},
    routing_keys::{KeyView, Provider, Store as KeyStore},
    routing_readings::{
        allowances,
        quota::{self, Standing, Wanted},
    },
};
use anyhow::{bail, ensure, Result};
use chrono::{DateTime, Utc};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};

/// The most accounts one usage widget shows: Home's Metrics block shows at
/// most 12 items.
pub(crate) const MAX_ACCOUNTS: usize = 12;
/// What the offer says a usage widget reads a day while it is on: the
/// reader's timed passes, each reading every account granted once.
pub(crate) const READS_PER_DAY: u32 = 1440 / spec::QUOTA_MINUTES;
/// The host's own Codex login, as the readings name it.
const LOGIN: &str = "login";
const MAX_LABEL: usize = 40;
const MAX_DETAIL: usize = 200;

/// One account a usage widget is granted, as its grant names it.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Granted {
    Claude { fingerprint: String },
    Codex { home: String, fingerprint: String },
    /// A local key, and the write of it granted (routing_keys `KeyView::version`).
    Deepseek { key: String, version: String },
}

impl Granted {
    fn name(&self) -> String {
        match self {
            Granted::Claude { fingerprint } => format!("claude:{fingerprint}"),
            Granted::Codex { home, fingerprint } => format!("codex:{home}:{fingerprint}"),
            Granted::Deepseek { key, version } => format!("deepseek:{key}@{version}"),
        }
    }

    fn parse(text: &str) -> Option<Granted> {
        let named = |part: &str| !part.is_empty() && !part.contains(',');
        if let Some(fingerprint) = text.strip_prefix("claude:") {
            return named(fingerprint).then(|| Granted::Claude { fingerprint: fingerprint.into() });
        }
        if let Some(rest) = text.strip_prefix("codex:") {
            let (home, fingerprint) = rest.rsplit_once(':')?;
            return (named(home) && named(fingerprint)).then(|| Granted::Codex { home: home.into(), fingerprint: fingerprint.into() });
        }
        let (key, version) = text.strip_prefix("deepseek:")?.split_once('@')?;
        (named(key) && named(version)).then(|| Granted::Deepseek { key: key.into(), version: version.into() })
    }
}

/// The accounts a usage widget's grant names; None when it names none, or
/// any it does not name as a usage widget's grant does.
fn granted(account: &str) -> Option<Vec<Granted>> {
    let granted: Option<Vec<Granted>> = account.split(',').map(Granted::parse).collect();
    granted.filter(|granted| !granted.is_empty())
}

/// An account as the user is offered it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountView {
    pub(crate) scope: &'static str,
    pub(crate) label: String,
    /// As the grant names it.
    pub(crate) account: String,
}

/// What enabling a usage widget's version grants now (authorize.rs `offer`).
pub(crate) struct Offered {
    /// `quota:<scope>` for each scope it shows.
    pub(crate) targets: Vec<String>,
    /// Each account, as `Granted` names it, sorted and joined by commas.
    pub(crate) account: String,
    pub(crate) accounts: Vec<AccountView>,
}

/// What a usage widget shows now: Home's Metrics, at the time of the oldest
/// reading in it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Shown {
    pub(crate) observed_at: String,
    pub(crate) body: Value,
}

/// What Core knows of the accounts now: the readings kept, the Codex homes
/// listed, and the routing keys when a DeepSeek account is wanted. A reading
/// for widgets alone is kept apart (quota.rs `widget:` sources).
struct Known {
    kept: Vec<(String, Value, String)>,
    homes: Vec<CodexHome>,
    keys: Vec<KeyView>,
}

/// What one account shows, and where it goes among the others.
struct Item {
    order: (usize, u64, String),
    values: Vec<Value>,
    /// When its reading was read; None when it has none yet.
    at: Option<String>,
    /// The same item for every account it stands for (claude-swap that
    /// cannot be read): shown once.
    shared: bool,
}

/// The scopes a usage widget shows, in the order Home shows them.
fn scopes(spec: &Spec) -> Vec<&'static str> {
    spec::SCOPES.into_iter().filter(|scope| spec.source.show.iter().any(|shown| shown.as_str() == *scope)).collect()
}

fn parse_time(text: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text).ok().map(|at| at.with_timezone(&Utc))
}

fn clipped(text: &str, most: usize) -> String {
    text.chars().take(most).collect()
}

/// The newer of two readings; the first when neither is newer.
fn newer<'a>(first: Option<(&'a Value, &'a str)>, second: Option<(&'a Value, &'a str)>) -> Option<(&'a Value, &'a str)> {
    match (first, second) {
        (Some(first), Some(second)) if parse_time(second.1) > parse_time(first.1) => Some(second),
        (Some(first), _) => Some(first),
        (None, second) => second,
    }
}

impl Known {
    fn of(db: &Connection, keys: Vec<KeyView>) -> Result<Known> {
        Ok(Known { kept: quota::kept(db)?, homes: routing_accounts::codex_homes_in(db)?, keys })
    }

    fn reading(&self, source: &str) -> Option<(&Value, &str)> {
        self.kept.iter().find(|(kept, _, _)| kept == source).map(|(_, reading, at)| (reading, at.as_str()))
    }

    /// The newest list of claude-swap's accounts that speaks for
    /// `fingerprint`: the whole list, or one read for widgets alone that
    /// kept the accounts granted then (`for`) or found one gone (`gone`),
    /// this one among them.
    fn cswap(&self, fingerprint: &str) -> Option<(&Value, &str)> {
        let names = |reading: &Value, list: &str| reading[list].as_array().into_iter().flatten().any(|kept| kept.as_str() == Some(fingerprint));
        let part = self.reading("widget:cswap").filter(|(reading, _)| names(reading, "for") || names(reading, "gone"));
        newer(self.reading("cswap"), part)
    }

    /// The newest reading of the Codex login in `home`: as pages and the
    /// policy read it, or for widgets alone.
    fn codex_reading(&self, home: &str) -> Option<(&Value, &str)> {
        newer(self.reading(&format!("codex:{home}")), self.reading(&format!("widget:codex:{home}")))
    }

    /// The host's own login and each listed home, as (id, label).
    fn codex(&self) -> Vec<(String, String)> {
        // `login` is never a listed home's id (routing_accounts `check_homes`).
        std::iter::once((LOGIN.to_owned(), "Codex".to_owned()))
            .chain(self.homes.iter().filter(|home| home.id != LOGIN).map(|home| (home.id.clone(), home.label.clone())))
            .collect()
    }

    /// The local DeepSeek keys that are set: a 1Password key never.
    fn deepseek(&self) -> impl Iterator<Item = &KeyView> {
        self.keys.iter().filter(|key| key.provider == Provider::Deepseek && key.set && key.source != "1password")
    }

    /// What `granted` shows now, or that it is another account now.
    fn item(&self, granted: &Granted) -> Result<Item, Failure> {
        match granted {
            Granted::Claude { fingerprint } => {
                let Some((reading, at)) = self.cswap(fingerprint) else {
                    return Ok(unread((0, u64::MAX, fingerprint.clone()), "Claude"));
                };
                if reading["gone"].as_array().into_iter().flatten().any(|gone| gone.as_str() == Some(fingerprint.as_str())) {
                    return Err(Failure::AccountChanged);
                }
                let account = reading["accounts"].as_array().into_iter().flatten().find(|account| account["fingerprint"] == fingerprint.as_str());
                match account {
                    Some(account) => Ok(Item {
                        order: (0, account["number"].as_u64().unwrap_or(u64::MAX), fingerprint.clone()),
                        values: vec![week(&claude_label(account), account)],
                        at: Some(at.into()),
                        shared: false,
                    }),
                    // claude-swap could not list its accounts: why, once for all of them.
                    None if reading["unavailable"].is_object() => Ok(Item {
                        order: (0, u64::MAX, String::new()),
                        values: vec![unknown("Claude", &reading["unavailable"])],
                        at: Some(at.into()),
                        shared: true,
                    }),
                    None => Err(Failure::AccountChanged),
                }
            }
            Granted::Codex { home, fingerprint } => {
                let codex = self.codex();
                let Some((position, (_, label))) = codex.iter().enumerate().find(|(_, (id, _))| id == home) else {
                    return Err(Failure::AccountChanged);
                };
                let order = (1, position as u64, String::new());
                let Some((reading, at)) = self.codex_reading(home) else { return Ok(unread(order, label)) };
                match reading["fingerprint"].as_str() {
                    // Read for widgets while this account was granted none:
                    // whose login it is, without its quota.
                    Some(read) if read == fingerprint.as_str() && reading["unknown"]["code"] == "notGranted" => Ok(unread(order, label)),
                    Some(read) if read == fingerprint.as_str() => Ok(Item { order, values: vec![week(label, reading)], at: Some(at.into()), shared: false }),
                    Some(_) => Err(Failure::AccountChanged),
                    // Codex did not say whose login it is (signed out, or not
                    // answering): why, never a week.
                    None if reading["unknown"].is_object() => {
                        Ok(Item { order, values: vec![unknown(label, &reading["unknown"])], at: Some(at.into()), shared: false })
                    }
                    None => Ok(unread(order, label)),
                }
            }
            Granted::Deepseek { key, version } => {
                if !self.deepseek().any(|current| current.id == *key && current.version.as_deref() == Some(version.as_str())) {
                    return Err(Failure::AccountChanged);
                }
                let (order, label) = ((2, 0, key.clone()), format!("DeepSeek {key}"));
                match self.reading(&format!("balance:{key}")) {
                    // Read with the write granted: one read with another
                    // write of the key, however late it answered, is not.
                    Some((reading, at)) if reading["keyVersion"] == version.as_str() => {
                        Ok(Item { order, values: balances(&label, reading), at: Some(at.into()), shared: false })
                    }
                    _ => Ok(unread(order, &label)),
                }
            }
        }
    }
}

fn claude_label(account: &Value) -> String {
    account["number"].as_u64().map_or_else(|| "Claude".to_owned(), |number| format!("Claude #{number}"))
}

fn item(label: &str, value: Value) -> Value {
    json!({"label": clipped(label, MAX_LABEL), "value": value})
}

fn unread(order: (usize, u64, String), label: &str) -> Item {
    let mut value = item(label, json!("—"));
    value["detail"] = "Not read yet".into();
    Item { order, values: vec![value], at: None, shared: false }
}

/// An account whose reading says why it has no value.
fn unknown(label: &str, reason: &Value) -> Value {
    let mut value = item(label, json!("—"));
    if let Some(message) = reason["message"].as_str().filter(|message| !message.is_empty()) {
        value["detail"] = clipped(message, MAX_DETAIL).into();
    }
    value
}

/// The share of a week left, as claude-swap's and Codex's readings keep it:
/// `{week: {leftPct, resetsAt}}`, or `{unknown}`.
fn week(label: &str, part: &Value) -> Value {
    if part["unknown"].is_object() {
        return unknown(label, &part["unknown"]);
    }
    let Some(left) = part["week"]["leftPct"].as_f64().filter(|left| left.is_finite()) else {
        return unknown(label, &json!({"message": "No week was read"}));
    };
    let mut value = item(label, json!(left.round()));
    value["unit"] = "%".into();
    if let Some(resets) = part["week"]["resetsAt"].as_str().and_then(parse_time) {
        value["detail"] = format!("Resets {}", resets.format("%Y-%m-%d %H:%M UTC")).into();
    }
    value
}

/// A DeepSeek key's balances, one item a currency, as the reading keeps
/// them (routing_keys/balance.rs `summary`), or why it has none.
fn balances(label: &str, reading: &Value) -> Vec<Value> {
    if reading["unknown"].is_object() {
        return vec![unknown(label, &reading["unknown"])];
    }
    let values: Vec<Value> = reading["balances"].as_array().into_iter().flatten().map(|balance| {
        let total = balance["total"].as_str().and_then(|total| total.parse::<f64>().ok()).filter(|total| total.is_finite());
        let mut value = item(label, total.map_or(json!("—"), |total| json!(total)));
        if let Some(currency) = balance["currency"].as_str() {
            value["unit"] = clipped(currency, 16).into();
        }
        if reading["available"] == false {
            value["detail"] = "Not available for calls".into();
        }
        value
    }).collect();
    if values.is_empty() {
        return vec![unknown(label, &json!({"message": "No balance was read"}))];
    }
    values
}

/// What enabling `spec` grants now: its scopes, and every account in them
/// Core can name: claude-swap's whole list, but for an account a newer read
/// for widgets found gone; each Codex login as last read; each local
/// DeepSeek key as written now. Refused while a reading it needs to name one
/// is missing (`quota_unread`: try the widget first, which has the reader
/// read it), and with no account or more than `MAX_ACCOUNTS`
/// (`quota_accounts`).
pub(crate) fn offer(db: &Connection, routing: &KeyStore, spec: &Spec) -> Result<Offered> {
    let scopes = scopes(spec);
    let keys = if scopes.contains(&"deepseek") { routing.versioned_keys()? } else { Vec::new() };
    let known = Known::of(db, keys)?;
    let mut accounts = Vec::new();
    let mut add = |scope: &'static str, label: String, granted: Granted| {
        accounts.push(AccountView { scope, label: clipped(&label, MAX_LABEL), account: granted.name() });
    };
    for scope in &scopes {
        match *scope {
            "claude" => {
                let Some((reading, _)) = known.reading("cswap") else {
                    bail!("quota_unread: claude-swap's accounts have not been read yet; try the widget first");
                };
                for account in reading["accounts"].as_array().into_iter().flatten() {
                    if let Some(fingerprint) = account["fingerprint"].as_str() {
                        if let Some(granted) = Granted::parse(&format!("claude:{fingerprint}")).filter(|granted| known.item(granted).is_ok()) {
                            add("claude", claude_label(account), granted);
                        }
                    }
                }
            }
            "codex" => {
                for (home, label) in known.codex() {
                    let Some((reading, _)) = known.codex_reading(&home) else {
                        bail!("quota_unread: the Codex login {label} has not been read yet; try the widget first");
                    };
                    // A login whose account Codex did not name (signed out, an
                    // API key, not answering) has no account to grant.
                    if let Some(fingerprint) = reading["fingerprint"].as_str() {
                        if let Some(granted) = Granted::parse(&format!("codex:{home}:{fingerprint}")) {
                            add("codex", label, granted);
                        }
                    }
                }
            }
            _ => {
                for key in known.deepseek() {
                    let Some(version) = &key.version else { continue };
                    if let Some(granted) = Granted::parse(&format!("deepseek:{}@{version}", key.id)) {
                        add("deepseek", format!("DeepSeek {}", key.id), granted);
                    }
                }
            }
        }
    }
    ensure!(!accounts.is_empty(), "quota_accounts: no account of {} can be shown here", scopes.join(", "));
    ensure!(accounts.len() <= MAX_ACCOUNTS,
        "quota_accounts: {} accounts are in {}; a usage widget shows at most {MAX_ACCOUNTS}", accounts.len(), scopes.join(", "));
    let mut names: Vec<String> = accounts.iter().map(|account| account.account.clone()).collect();
    names.sort();
    Ok(Offered { targets: scopes.iter().map(|scope| format!("quota:{scope}")).collect(), account: names.join(","), accounts })
}

/// What a usage widget granted `account` shows now: Home's Metrics, Claude
/// accounts by number, then the Codex logins as listed, then the DeepSeek
/// keys, at the time of the oldest reading shown. `AccountChanged` when an
/// account granted is gone or another account now; `QuotaUnread` when no
/// account granted has a reading yet. The outer error is Core's own: the
/// database or the routing key file could not be read.
pub(crate) fn show(db: &Connection, routing: &KeyStore, account: &str) -> Result<Result<Shown, Failure>> {
    let Some(granted) = granted(account) else { return Ok(Err(Failure::AccountChanged)) };
    let deepseek = granted.iter().any(|granted| matches!(granted, Granted::Deepseek { .. }));
    let known = Known::of(db, if deepseek { routing.keys()? } else { Vec::new() })?;
    let mut items = Vec::new();
    for granted in &granted {
        match known.item(granted) {
            Ok(item) => items.push(item),
            Err(failure) => return Ok(Err(failure)),
        }
    }
    items.sort_by(|a, b| a.order.cmp(&b.order));
    let oldest = items.iter().filter_map(|item| item.at.as_deref()).filter_map(|at| Some((parse_time(at)?, at))).min_by_key(|(time, _)| *time);
    let Some((_, observed_at)) = oldest else { return Ok(Err(Failure::QuotaUnread)) };
    let observed_at = observed_at.to_owned();
    let mut values: Vec<Value> = Vec::new();
    let mut shared: Vec<Value> = Vec::new();
    for item in items {
        for value in item.values {
            if item.shared {
                if shared.contains(&value) {
                    continue;
                }
                shared.push(value.clone());
            }
            values.push(value);
        }
    }
    values.truncate(MAX_ACCOUNTS);
    let body = json!({"root": "r", "elements": {
        "r": {"type": "Group", "props": {}, "children": ["m"]},
        "m": {"type": "Metrics", "props": {"items": values}},
    }});
    Ok(Ok(Shown { observed_at, body }))
}

/// The user's trial of a usage widget's version: what it would show if
/// enabled now, with the accounts it would be granted, or the code of why it
/// cannot be; and what of its scopes is missing or stale, for the reader to
/// read (never a 1Password key's balance).
pub(crate) struct Tried {
    pub(crate) shown: Result<(Shown, Vec<AccountView>), String>,
    pub(crate) due: Wanted,
}

pub(crate) fn trial(db: &Connection, routing: &KeyStore, spec: &Spec, now: DateTime<Utc>) -> Result<Tried> {
    let scopes = scopes(spec);
    let keys = if scopes.contains(&"deepseek") { routing.keys().ok() } else { Some(Vec::new()) };
    let (_, due) = allowances::view(&quota::kept(db)?, &routing_accounts::codex_homes_in(db)?, keys.as_deref(), now);
    let due = Wanted {
        cswap: due.cswap && scopes.contains(&"claude"),
        codex: due.codex && scopes.contains(&"codex"),
        balances: due.balances && scopes.contains(&"deepseek"),
        op_balances: false,
    };
    let shown = match offer(db, routing, spec) {
        Err(error) => Err(error.to_string().split(':').next().unwrap_or("quota_accounts").to_owned()),
        Ok(offered) => match show(db, routing, &offered.account)? {
            Ok(shown) => Ok((shown, offered.accounts)),
            Err(failure) => Err(failure.code()),
        },
    };
    Ok(Tried { shown, due })
}

/// What active usage widgets read (quota.rs `Standing`), from their grants
/// as `db` keeps them: what a pause, a deletion, a backup copy restored (its
/// widgets paused) or a restart left active is what the next timed pass reads.
pub(crate) fn standing(db: &Connection) -> Result<Standing> {
    let mut standing = Standing::default();
    for widget in store::list(db)?.into_iter().filter(|widget| widget.state == State::Active) {
        let Some(grant) = &widget.grant else { continue };
        let usage = store::version(db, &widget.id, grant.version)?.is_some_and(|version| version.spec["source"]["type"] == "quota");
        if !usage {
            continue;
        }
        for granted in granted(&grant.account).unwrap_or_default() {
            match granted {
                Granted::Claude { fingerprint } => {
                    standing.cswap.insert(fingerprint);
                }
                Granted::Codex { home, fingerprint } => {
                    standing.codex.entry(home).or_default().insert(fingerprint);
                }
                Granted::Deepseek { key, version } => {
                    standing.balances.entry(key).or_default().insert(version);
                }
            }
        }
    }
    Ok(standing)
}
