//! Subscription quotas (YN-34 S2b): what is left of each account's weekly
//! window, read in the background while the routing policy needs them. Only
//! the week is read (YN-60): Claude and Codex have no 5-hour quota now.
//!
//! - **claude-swap accounts** come from `cswap list --json`.
//! - **Codex** quotas are read per home: the host's own login and each listed
//!   Codex home. Each read starts a model-less `codex app-server` in that home
//!   and asks `account/read`, then `account/rateLimits/read` (a ChatGPT
//!   login's limits; an API-key login has none).
//!
//! - **Another machine's own logins** (YN-175), for a Claude Code or Codex
//!   `login` candidate with a quota condition that may run there: read on that
//!   machine through its SSH helper (remote.rs `quota`), its claude-swap's
//!   default-login account and its Codex login, one request per machine. A
//!   login there is that machine's own, so routing never judges it by this
//!   host's readings.
//!
//! - **Allowances** (YN-244): while a page shows them (the status bar asked
//!   within `STALE_AFTER_SECONDS`), each pass also reads claude-swap's
//!   accounts, the Codex logins and each local DeepSeek key's balance
//!   (`routing_keys::balance`), whether or not the policy needs them. A page
//!   that finds one missing or stale wakes the loop for it; a 1Password key's
//!   balance is read only for a page that opened the list of every account.
//!   There is one reader for every page and window: the loop, one pass at a time.
//!
//! - **Home usage widgets** (YN-296 PR2, widgets/quota_source.rs): while one
//!   is active, each timed pass also reads the accounts its grant names
//!   (`Standing`), whether or not a page shows them. A read a page or the
//!   policy makes whole in the same pass is not made again. Read for widgets
//!   alone, only what was granted is read or kept, apart from what pages and
//!   the policy read (`widget:` sources, which neither ever reads):
//!   - claude-swap lists every account in one command, so of its list only
//!     the accounts granted are kept, with which they are (`widget:cswap`,
//!     `for`) and which granted it no longer lists (`gone`): never a part of
//!     the list standing for the whole.
//!   - a Codex home is asked whose login it is first, and its quota only when
//!     that is an account granted there (`widget:codex:<home>`; otherwise
//!     `notGranted`, its fingerprint alone, for the widget to pause).
//!   - a DeepSeek key is read as one read of the key file has it, only when
//!     it is local and the write granted (routing_keys `entry`); never a
//!     1Password key's balance, which only a page opened to read them asks.
//!
//!   A widget's trial wakes the loop for what it finds missing or stale, as a
//!   page does, and so reads its scopes whole, without counting as a page
//!   that shows the allowances (`want`). A local Codex login's reading names
//!   its account by a fingerprint of its email (`codex_fingerprint`), and a
//!   DeepSeek balance the write of the key it was read with (`keyVersion`),
//!   so a widget shows only the account it was granted.
//!
//! Each reading is kept with its time, and the readings route answers from
//! what is kept. Nothing here runs a model. Readings come back to Core without
//! emails: an account is its number and fingerprint.
use crate::{remote::RemoteMachine, routing_accounts, routing_keys::{balance, op, Provider, Source, Store as KeyStore}, store::Store, workspace::Workspace};
use anyhow::Result;
use chrono::{DateTime, TimeZone, Utc};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::{collections::{BTreeMap, BTreeSet}, sync::{Arc, Mutex, OnceLock}, time::{Duration, Instant}};
use tokio::sync::Notify;

/// How often the background refresh reads, while the policy needs readings.
pub const EVERY: Duration = Duration::from_secs(300);
/// A reading older than this is stale: routing reads it as unknown.
pub const STALE_AFTER_SECONDS: i64 = 600;
const CODEX_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Default)]
pub(crate) struct State {
    started: OnceLock<()>,
    /// What pages asked of the allowances (YN-244).
    pages: Mutex<Pages>,
    /// Wakes the loop before its next pass, for what a page found missing.
    wake: Arc<Notify>,
    /// Where a test reads DeepSeek balances instead of DeepSeek.
    #[cfg(test)]
    pub(crate) balance_reader: Mutex<Option<balance::Reader>>,
    /// What a test does once a pass has listed the keys, before it reads
    /// one: a key switched in between (YN-296 PR2).
    #[cfg(test)]
    pub(crate) after_listing: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

#[derive(Default)]
struct Pages {
    /// When a page last asked for the allowances.
    viewed: Option<Instant>,
    /// What pages found missing or stale, for the next pass.
    wanted: Wanted,
    /// What the pass under way reads, while one is.
    reading: Option<Wanted>,
    /// When the next timed pass begins.
    next_at: Option<DateTime<Utc>>,
}

/// The allowances a pass reads beside what the policy needs (YN-244): never
/// another machine's logins, which only the policy asks for.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Wanted {
    pub cswap: bool,
    pub codex: bool,
    /// Local DeepSeek keys' balances.
    pub balances: bool,
    /// 1Password DeepSeek keys' balances: each read is a request to 1Password.
    pub op_balances: bool,
}

impl Wanted {
    pub fn any(&self) -> bool {
        self.cswap || self.codex || self.balances || self.op_balances
    }

    fn with(self, other: Wanted) -> Wanted {
        Wanted { cswap: self.cswap || other.cswap, codex: self.codex || other.codex,
            balances: self.balances || other.balances, op_balances: self.op_balances || other.op_balances }
    }

    fn without(self, other: Wanted) -> Wanted {
        Wanted { cswap: self.cswap && !other.cswap, codex: self.codex && !other.codex,
            balances: self.balances && !other.balances, op_balances: self.op_balances && !other.op_balances }
    }

    /// Whether the two name a read in common.
    fn meets(self, other: Wanted) -> bool {
        self.without(self.without(other)).any()
    }

    /// What of a policy's needs these are: the same reads.
    fn of(needs: &Needs) -> Wanted {
        Wanted { cswap: needs.cswap, codex: needs.codex, ..Wanted::default() }
    }
}

/// How long a page's ask keeps the allowances read: as long as a reading stays fresh.
const VIEWED_FOR: Duration = Duration::from_secs(STALE_AFTER_SECONDS as u64);

/// The accounts active Home usage widgets are granted, which a timed pass
/// reads for them (YN-296 PR2), as their grants name them
/// (widgets/quota_source.rs `standing`). Never a 1Password key.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Standing {
    /// claude-swap accounts by fingerprint.
    pub(crate) cswap: BTreeSet<String>,
    /// The fingerprints of the Codex accounts granted in each home, by its
    /// id; `login` is the host's own login.
    pub(crate) codex: BTreeMap<String, BTreeSet<String>>,
    /// The writes of each local DeepSeek key granted (routing_keys
    /// `versioned_keys`), by its id.
    pub(crate) balances: BTreeMap<String, BTreeSet<String>>,
}

impl Standing {
    fn any(&self) -> bool {
        !self.cswap.is_empty() || !self.codex.is_empty() || !self.balances.is_empty()
    }

    /// What of it a pass reading `whole` does not read already: `whole`
    /// reads every account of each read it names.
    fn beyond(mut self, whole: Wanted) -> Standing {
        if whole.cswap {
            self.cswap.clear();
        }
        if whole.codex {
            self.codex.clear();
        }
        if whole.balances {
            self.balances.clear();
        }
        self
    }
}

impl State {
    fn pages(&self) -> std::sync::MutexGuard<'_, Pages> {
        self.pages.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Keeps the loop from ever starting, for a test that drives the passes
    /// itself (`quota_pass`) and builds a router, which would start it.
    #[cfg(test)]
    pub(crate) fn hold(&self) {
        let _ = self.started.set(());
    }

    /// A page asked for the allowances now, and found `due` missing or stale.
    /// The loop is woken for what no pass under way reads. Answers whether a
    /// read of what was due is under way or waiting, and when the next timed
    /// pass begins.
    pub(crate) fn asked(&self, due: Wanted) -> (bool, Option<DateTime<Utc>>) {
        let mut pages = self.pages();
        pages.viewed = Some(Instant::now());
        (self.queue(&mut pages, due), pages.next_at)
    }

    /// A Home usage widget's trial found `due` missing or stale (YN-296 PR2):
    /// the loop is woken for it as for a page, but no page counts as showing
    /// the allowances, so timed passes do not start reading every account,
    /// and no 1Password key's balance is asked for. Answers whether a read of
    /// what was due is under way or waiting.
    pub(crate) fn want(&self, due: Wanted) -> bool {
        let mut pages = self.pages();
        self.queue(&mut pages, Wanted { op_balances: false, ..due })
    }

    fn queue(&self, pages: &mut Pages, due: Wanted) -> bool {
        let under_way = pages.reading.unwrap_or_default();
        let missing = due.without(under_way).without(pages.wanted);
        if missing.any() {
            pages.wanted = pages.wanted.with(missing);
            self.wake.notify_one();
        }
        due.meets(under_way) || due.meets(pages.wanted)
    }

    /// What this pass reads of the allowances: what pages found missing, and on
    /// a timed pass, while a page shows them, all but the 1Password balances.
    fn take(&self, timed: bool) -> Wanted {
        let mut pages = self.pages();
        let mut wanted = std::mem::take(&mut pages.wanted);
        if timed && pages.viewed.is_some_and(|at| at.elapsed() < VIEWED_FOR) {
            wanted = wanted.with(Wanted { cswap: true, codex: true, balances: true, op_balances: false });
        }
        wanted
    }

    fn reading(&self, reading: Option<Wanted>) {
        self.pages().reading = reading;
    }

    fn balance_reader(&self) -> balance::Reader {
        #[cfg(test)]
        if let Some(reader) = self.balance_reader.lock().unwrap().clone() {
            return reader;
        }
        balance::Reader::default()
    }
}

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS routing_quotas(
            source TEXT PRIMARY KEY,
            reading TEXT NOT NULL,
            observed_at TEXT NOT NULL);",
    )?;
    Ok(())
}

/// Which quotas the policy needs read: claude-swap's, and Codex's (the host
/// login and each listed home), and on which registered machines their own
/// Claude Code and Codex logins (YN-175). None while routing is off.
#[derive(Debug, Default, PartialEq)]
pub struct Needs {
    pub cswap: bool,
    pub codex: bool,
    pub claude_machines: Machines,
    pub codex_machines: Machines,
}

/// The registered machines whose own login a policy needs read (YN-175).
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Machines {
    #[default]
    None,
    /// Every registered machine: a candidate with no machine condition may run on any.
    All,
    /// These: the machines a candidate's machine conditions all name.
    Only(BTreeSet<String>),
}

impl Machines {
    /// Adds the machines other than this Core host that `candidate` may run on
    /// (routing_policy::evaluate `machine_allows`: each machine condition names it).
    fn add(&mut self, candidate: &Value) {
        let mut lists = candidate["conditions"].as_array().into_iter().flatten().filter(|c| c["kind"] == "machine")
            .map(|c| c["machines"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|m| *m != "local")
                .map(str::to_owned).collect::<BTreeSet<String>>());
        let Some(first) = lists.next() else {
            *self = Machines::All;
            return;
        };
        let allowed = lists.fold(first, |a, b| &a & &b);
        match self {
            Machines::All => {}
            Machines::None if allowed.is_empty() => {}
            Machines::None => *self = Machines::Only(allowed),
            Machines::Only(set) => set.extend(allowed),
        }
    }

    pub fn wants(&self, id: &str) -> bool {
        match self {
            Machines::None => false,
            Machines::All => true,
            Machines::Only(set) => set.contains(id),
        }
    }
}

pub fn needs(policy: &Value) -> Needs {
    let mut needs = Needs::default();
    if policy["enabled"] != true {
        return needs;
    }
    for c in policy["candidates"].as_array().into_iter().flatten().filter(|c| c["enabled"] == true) {
        let kind = c["credential"]["kind"].as_str().unwrap_or_default();
        let quota = c["conditions"].as_array().into_iter().flatten().any(|k| k["kind"] == "quota");
        match c["harness"].as_str() {
            Some("claude") if kind == "pool" || (kind == "login" && quota) => needs.cswap = true,
            Some("codex") if quota && matches!(kind, "login" | "codexHome") => needs.codex = true,
            _ => {}
        }
        // YN-175: a login with a quota condition that limits (a week's share) on the
        // other machines it may run on, where it is that machine's own login.
        if kind == "login" && crate::routing_policy::evaluate::has_quota_condition(c) {
            match c["harness"].as_str() {
                Some("claude") => needs.claude_machines.add(c),
                Some("codex") => needs.codex_machines.add(c),
                _ => {}
            }
        }
    }
    needs
}

fn unknown(code: &str, message: impl Into<String>, message_zh: impl Into<String>) -> Value {
    json!({"code": code, "message": message.into(), "messageZh": message_zh.into()})
}

fn epoch(seconds: &Value) -> Option<String> {
    Utc.timestamp_opt(seconds.as_i64()?, 0).single().map(|t| t.to_rfc3339())
}

/// A Codex window as the readings show it: the share left and when it resets.
fn codex_window(v: &Value) -> Value {
    let left = v["usedPercent"].as_f64().filter(|n| n.is_finite()).map(|used| (100.0 - used).clamp(0.0, 100.0));
    json!({"leftPct": left, "resetsAt": epoch(&v["resetsAt"])})
}

/// Codex's limits answer as `{week}`, taking the `codex` limit and its window
/// of about a week by its length. A shorter window, such as the 5-hour one
/// Codex had before, is not read (YN-60).
pub fn codex_windows(limits: &Value) -> Value {
    let bucket = limits["rateLimitsByLimitId"]["codex"].as_object().map(|_| &limits["rateLimitsByLimitId"]["codex"])
        .unwrap_or(&limits["rateLimits"]);
    let mut out = json!({});
    for (n, name) in ["primary", "secondary"].iter().enumerate() {
        let w = &bucket[name];
        if !w.is_object() {
            continue;
        }
        let minutes = w["windowDurationMins"].as_i64();
        let week = match minutes {
            Some(m) if m <= 12 * 60 => false,
            Some(m) if m >= 5 * 24 * 60 => true,
            _ => n == 1,
        };
        if week {
            out["week"] = codex_window(w);
        }
    }
    out
}

/// A plan as Codex named it (`planType`): kept only when it looks like one.
pub(crate) fn codex_plan(value: &Value) -> Option<String> {
    value.as_str().filter(|plan| !plan.is_empty() && plan.len() <= 40
        && plan.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))).map(str::to_owned)
}

/// One Codex login on this host, answered as remote_helper.py `codex_quota`
/// answers a machine's (YN-175; YN-283 adds the plan): `{signedIn,
/// accountType, plan, limits}`, or `{error}`. Codex's `account/read` and, for
/// a ChatGPT login, `account/rateLimits/read`, asked of a model-less
/// app-server: a read, never a sign-in. Only the account's type, the plan
/// Codex named and the `codex` limit's windows; never an email or account ID.
/// `env` is a CODEX_HOME, empty for the host's own login.
pub(crate) async fn codex_login(program: &str, env: &[(String, crate::routing_keys::Secret)]) -> Value {
    codex_login_for(program, env, None).await
}

/// The fingerprint of the account Codex's `account/read` names, by its email.
fn account_fingerprint(account: &Value) -> Option<String> {
    account["email"].as_str().filter(|email| !email.trim().is_empty()).map(codex_fingerprint)
}

/// As `codex_login`; with `allowed`, for Home usage widgets alone (YN-296
/// PR2): the login's account is read first, and its limits are asked for
/// only when it is one of the accounts `allowed` names (`notGranted` when
/// not, with its fingerprint, or none when Codex named no email).
async fn codex_login_for(program: &str, env: &[(String, crate::routing_keys::Secret)], allowed: Option<&BTreeSet<String>>) -> Value {
    let read = async {
        let session = crate::codex_sessions::ReadSession::open_with(program, env).await?;
        let account = session.0.request_within("account/read", json!({"refreshToken": false}), Duration::from_secs(10)).await;
        let ask = match &account {
            Ok(a) if a["account"]["type"] == "chatgpt" => {
                allowed.is_none_or(|allowed| account_fingerprint(&a["account"]).is_some_and(|read| allowed.contains(&read)))
            }
            _ => false,
        };
        let limits = match ask {
            true => Some(session.0.request_within("account/rateLimits/read", Value::Null, Duration::from_secs(10)).await),
            false => None,
        };
        let _ = session.close().await;
        anyhow::Ok((account?, limits))
    };
    let (account, limits) = match tokio::time::timeout(CODEX_TIMEOUT, read).await {
        Err(_) => return json!({"error": "codexTimeout", "seconds": CODEX_TIMEOUT.as_secs()}),
        Ok(Err(_)) => return json!({"error": "codexUnreadable"}),
        Ok(Ok(read)) => read,
    };
    let account = &account["account"];
    if !account.is_object() {
        return json!({"signedIn": false});
    }
    let kind = account["type"].as_str().filter(|kind| kind.len() <= 40);
    let mut out = json!({"signedIn": true, "accountType": kind});
    if kind == Some("chatgpt") {
        if let Some(plan) = codex_plan(&account["planType"]) {
            out["plan"] = plan.into();
        }
        if let Some(fingerprint) = account_fingerprint(account) {
            out["fingerprint"] = fingerprint.into();
        }
        match limits {
            Some(Ok(limits)) => out["limits"] = json!({"rateLimits": limits["rateLimits"],
                "rateLimitsByLimitId": {"codex": limits["rateLimitsByLimitId"]["codex"]}}),
            Some(Err(_)) => out["error"] = "limitsUnreadable".into(),
            None => out["error"] = "notGranted".into(),
        }
    }
    out
}

/// A stable name for a Codex login's account (YN-296 PR2): its email, case
/// folded, hashed under a tag of its own, so it never equals the claude-swap
/// fingerprint of the same email (routing_accounts `fingerprint`). No email
/// is kept.
pub(crate) fn codex_fingerprint(email: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(b"yuzuno-codex-account\0");
    hash.update(email.trim().to_lowercase().as_bytes());
    hash.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// Why a Codex login's answer (`codex_login`, or a machine's helper) has no
/// week to read, as a code; None when its limits were read.
fn codex_answer_code(answer: &Value) -> Option<&str> {
    match answer["error"].as_str() {
        Some(code) => Some(code),
        None if !answer.is_object() => Some("codexUnreadable"),
        None if answer["signedIn"] != true => Some("notSignedIn"),
        None if answer["accountType"] != "chatgpt" => Some("notSubscription"),
        None => None,
    }
}

/// Reads one Codex home's quota: `env` is its CODEX_HOME, empty for the host's
/// own login; `allowed` as `codex_login_for`. The reading names the account
/// it is of, when Codex said (YN-296 PR2): a usage widget shows only the
/// account it was granted.
async fn codex_quota(program: &str, env: &[(String, crate::routing_keys::Secret)], allowed: Option<&BTreeSet<String>>) -> Value {
    let answer = codex_login_for(program, env, allowed).await;
    let mut reading = match codex_answer_code(&answer) {
        Some(code) => json!({"unknown": codex_unknown(code)}),
        None => codex_windows(&answer["limits"]),
    };
    if let Some(fingerprint) = answer["fingerprint"].as_str() {
        reading["fingerprint"] = fingerprint.into();
    }
    reading
}

/// Why a Codex login's quota is unknown, as a reading says it, on this Core
/// host or another machine.
fn codex_unknown(code: &str) -> Value {
    match code {
        "codexTimeout" => unknown(code, "Codex did not answer in time", "Codex 没有及时回答"),
        "codexMissing" => unknown(code, "Codex is not found there", "那里找不到 Codex"),
        "notSubscription" => unknown(code, "This Codex login is not a ChatGPT subscription: it has no quota", "这个 Codex 登录不是 ChatGPT 订阅，没有额度"),
        "notSignedIn" => unknown(code, "This Codex home is not signed in", "这个 Codex 目录没有登录"),
        "limitsUnreadable" => unknown(code, "Codex did not give its limits", "Codex 没有给出额度"),
        "notGranted" => unknown(code, "This Codex home is signed in to an account no Home widget was granted: its quota is not read for one",
            "这个 Codex 目录登录的不是 Home 组件获准的账号：不为组件读取它的额度"),
        _ => unknown("codexUnreadable", "Codex could not be asked for its account", "无法向 Codex 读取账号"),
    }
}

/// A reason as a machine's reading keeps it: the machine named first (YN-175).
fn on_machine(name: &str, why: Value) -> Value {
    unknown(why["code"].as_str().unwrap_or_default(), format!("{name}: {}", why["message"].as_str().unwrap_or_default()),
        format!("{name}：{}", why["messageZh"].as_str().unwrap_or_default()))
}

/// claude-swap's default-login account on the machine `name`, from the helper's
/// answer (remote_helper.py `cswap_quota`), as a reading keeps it: its week, or
/// why it is unknown, as `cswap_reading` says it for this host's.
pub(crate) fn machine_claude(name: &str, answer: &Value) -> Value {
    let part = |why: Value| json!({"unknown": why, "source": "cswap"});
    let failed = || part(unknown("cswapFailed", format!("{name}: cswap list gave no account list"), format!("{name}：cswap list 没有给出账号列表")));
    match answer["error"].as_str() {
        Some("cswapMissing") => return part(unknown("cswapMissing",
            format!("claude-swap isn't installed on {name}, so its Claude login's quota can't be read"),
            format!("{name} 没装 claude-swap，读不到那台机器上 Claude 登录的额度"))),
        Some("cswapTimeout") => {
            let seconds = answer["seconds"].as_u64().unwrap_or_default();
            return part(unknown("cswapTimeout", format!("{name}: cswap list did not answer within {seconds} s"),
                format!("{name}：cswap list 在 {seconds} 秒内没有回答")));
        }
        Some("cswapError") => {
            let kind: String = answer["type"].as_str().unwrap_or_default().chars().filter(|c| c.is_ascii_alphanumeric()).take(64).collect();
            return part(unknown("cswapError", format!("{name}: cswap list refused: {kind}"), format!("{name}：cswap list 报错：{kind}")));
        }
        Some(_) => return failed(),
        None if !answer.is_object() => return failed(),
        None => {}
    }
    if answer["schemaVersion"].as_u64() != Some(1) {
        let version = answer["schemaVersion"].as_u64().map_or("none".to_owned(), |v| v.to_string());
        return part(unknown("cswapSchema",
            format!("{name}: cswap list answered schema {version} (Core reads schema 1, as claude-swap {} writes)", routing_accounts::CSWAP_PINNED),
            format!("{name}：cswap list 的格式版本是 {version}（Core 读的是 claude-swap {} 的版本 1）", routing_accounts::CSWAP_PINNED)));
    }
    let active = &answer["active"];
    if !active.is_object() {
        return part(unknown("noActiveAccount", format!("claude-swap on {name} marks no account as its default login"),
            format!("{name} 上的 claude-swap 没标出当前登录的账号")));
    }
    let status: String = active["usageStatus"].as_str().unwrap_or("none").chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').take(32).collect();
    match routing_accounts::window(&active["sevenDay"]) {
        Some(week) if status == "ok" => json!({"week": week, "source": "cswap"}),
        _ => part(unknown(&format!("usage:{status}"), format!("{name}: claude-swap has no usage for its default login ({status})"),
            format!("{name}：claude-swap 没有当前登录账号的用量（{status}）"))),
    }
}

/// The Codex login on the machine `name`, from the helper's answer
/// (remote_helper.py `codex_quota`), as a reading keeps it: its week, or why
/// it is unknown, in the words `codex_quota` has for this host's.
pub(crate) fn machine_codex(name: &str, answer: &Value) -> Value {
    match codex_answer_code(answer) {
        Some("notSignedIn") => json!({"unknown": unknown("notSignedIn", format!("{name}: Codex is not signed in"), format!("{name}：Codex 没有登录")),
            "source": "codex"}),
        Some(code) => json!({"unknown": on_machine(name, codex_unknown(code)), "source": "codex"}),
        None => {
            let mut reading = codex_windows(&answer["limits"]);
            reading["source"] = "codex".into();
            reading
        }
    }
}

/// What the machine's own logins have left (YN-175): `claude`, claude-swap's
/// default-login account there, and `codex`, its Codex login, each as asked.
/// On a machine that keeps its Agents contained, Claude runs with folders of
/// its own (remote_helper.py `session_env`), a login claude-swap there doesn't
/// name: unknown, without asking.
async fn machine_reading(machine: &RemoteMachine, claude: bool, codex: bool) -> Value {
    let name = machine.name.as_str();
    let mut reading = json!({"name": name});
    let ask_cswap = claude && !machine.contained;
    if claude && machine.contained {
        reading["claude"] = json!({"unknown": unknown("containedLogin",
            format!("On {name}, Claude keeps its own folders; that login's quota isn't read"),
            format!("{name} 上的 Claude 用自己的会话目录，读不到那份登录的额度")), "source": "cswap"});
    }
    if !ask_cswap && !codex {
        return reading;
    }
    match crate::remote::quota(machine, ask_cswap, codex.then_some(machine.codex.as_str())).await {
        Ok(answer) => {
            if ask_cswap {
                reading["claude"] = machine_claude(name, &answer["cswap"]);
            }
            if codex {
                reading["codex"] = machine_codex(name, &answer["codex"]);
            }
        }
        Err(_) => {
            let why = unknown("machineUnreachable", format!("Couldn't reach {name} to read its quota"), format!("连不上 {name}，读不到它的额度"));
            if ask_cswap {
                reading["claude"] = json!({"unknown": why, "source": "cswap"});
            }
            if codex {
                reading["codex"] = json!({"unknown": why, "source": "codex"});
            }
        }
    }
    reading
}

impl Store {
    fn put_quota(&self, source: &str, reading: &Value, at: DateTime<Utc>) -> Result<()> {
        self.db.write()?.execute(
            "INSERT INTO routing_quotas(source, reading, observed_at) VALUES(?1, ?2, ?3)
             ON CONFLICT(source) DO UPDATE SET reading=excluded.reading, observed_at=excluded.observed_at",
            params![source, reading.to_string(), at.to_rfc3339()],
        )?;
        Ok(())
    }

    /// Drops the readings of `prefix` (`codex:` or `machine:`) whose id is not in
    /// `ids`: a Codex home no longer listed, a machine no longer needed or removed.
    fn keep_quotas(&self, prefix: &str, ids: &[String]) -> Result<()> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let sources: Vec<String> = tx.prepare("SELECT source FROM routing_quotas WHERE substr(source, 1, length(?1)) = ?1")?
            .query_map([prefix], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        for source in sources {
            if !source.strip_prefix(prefix).is_some_and(|id| ids.iter().any(|kept| kept == id)) {
                tx.execute("DELETE FROM routing_quotas WHERE source=?1", [&source])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Every kept reading: (source, reading, observedAt).
    pub(crate) fn quotas(&self) -> Result<Vec<(String, Value, String)>> {
        kept(&*self.db.read()?)
    }
}

/// Every reading `db` keeps: (source, reading, observedAt). A usage widget
/// reads them in a transaction of its own (YN-296 PR2).
pub(crate) fn kept(db: &Connection) -> Result<Vec<(String, Value, String)>> {
    let mut statement = db.prepare("SELECT source, reading, observed_at FROM routing_quotas ORDER BY source")?;
    let rows = statement.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.into_iter().filter_map(|(source, reading, at)| Some((source, serde_json::from_str(&reading).ok()?, at))).collect())
}

/// claude-swap's accounts as a reading keeps them: each one's number,
/// fingerprint, whether it is the default login, and its week, or why its
/// usage is unknown. A started executor's account is judged on a fresh list
/// read the same way (routing_launch.rs `move_account`, YN-138).
pub(crate) fn cswap_reading(accounts: &[routing_accounts::Account]) -> Value {
    json!({"accounts": accounts.iter().map(|a| {
        let mut row = json!({"number": a.number, "fingerprint": a.fingerprint, "active": a.active, "source": "cswap"});
        if let Some(w) = &a.week { row["week"] = json!(w); }
        if a.usage_status.as_deref() != Some("ok") || a.week.is_none() {
            let status = a.usage_status.clone().unwrap_or_else(|| "none".into());
            row["unknown"] = unknown(&format!("usage:{status}"), format!("claude-swap has no usage for this account ({status})"),
                format!("claude-swap 没有这个账号的用量（{status}）"));
        }
        row
    }).collect::<Vec<_>>()})
}

/// Whether a reading observed at `at` is stale now.
pub fn stale(at: &str, now: DateTime<Utc>) -> bool {
    DateTime::parse_from_rfc3339(at).map_or(true, |t| (now - t.with_timezone(&Utc)).num_seconds() > STALE_AFTER_SECONDS)
}

/// A reading without the 5-hour window an older Core kept.
fn weeks_only(reading: &mut Value) {
    if let Some(map) = reading.as_object_mut() {
        map.remove("fiveHour");
    }
}

/// The kept readings in the shape of `GET /api/routing/readings`: `{cswap, codex}`.
/// A 5-hour window an older Core kept is left out (YN-60).
pub fn view(kept: &[(String, Value, String)], now: DateTime<Utc>) -> (Value, Value) {
    let mut cswap = Value::Null;
    let mut codex = Vec::new();
    for (source, reading, at) in kept {
        if source == "cswap" {
            let mut r = reading.clone();
            r.get_mut("accounts").and_then(Value::as_array_mut).into_iter().flatten().for_each(weeks_only);
            r["observedAt"] = at.clone().into();
            r["stale"] = stale(at, now).into();
            cswap = r;
        } else if let Some(home) = source.strip_prefix("codex:") {
            let mut r = reading.clone();
            weeks_only(&mut r);
            r["home"] = home.into();
            r["observedAt"] = at.clone().into();
            r["source"] = "codex".into();
            r["stale"] = stale(at, now).into();
            codex.push(r);
        }
    }
    (cswap, Value::Array(codex))
}

/// Each machine's own logins as kept (YN-175), in the shape of the readings'
/// `machines`: `{machine, name, observedAt, stale, claude?, codex?}`.
pub fn machines_view(kept: &[(String, Value, String)], now: DateTime<Utc>) -> Value {
    Value::Array(kept.iter().filter_map(|(source, reading, at)| {
        let id = source.strip_prefix("machine:")?;
        let mut r = reading.clone();
        r["machine"] = id.into();
        r["observedAt"] = at.clone().into();
        r["stale"] = stale(at, now).into();
        Some(r)
    }).collect())
}

impl Workspace {
    /// Reads claude-swap's accounts now, and keeps them with the time: the
    /// whole list, or with `only`, for Home usage widgets alone (YN-296 PR2),
    /// the accounts it names apart (`widget:cswap`), with which they are
    /// (`for`) and which of them, or of those an earlier such read found gone
    /// since the whole list was last read, claude-swap does not list
    /// (`gone`): so an account gone is never offered again from the older
    /// whole list.
    async fn read_cswap_quota(self: &Arc<Self>, only: Option<&BTreeSet<String>>) -> Result<()> {
        let command = self.stored(|store| store.cswap_settings()).await?.command;
        let at = Utc::now();
        let mut reading = match routing_accounts::cswap_accounts(&command).await {
            Ok(accounts) => cswap_reading(&accounts),
            Err(why) => json!({"accounts": [], "unavailable": why}),
        };
        let Some(granted) = only else {
            return self.stored(move |store| store.put_quota("cswap", &reading, at)).await;
        };
        let kept = self.stored(|store| store.quotas()).await?;
        let found = |source: &str| kept.iter().find(|(kept, _, _)| kept == source).map(|(_, reading, at)| (reading, at.as_str()));
        let later = |a: &str, b: &str| matches!((DateTime::parse_from_rfc3339(a), DateTime::parse_from_rfc3339(b)), (Ok(a), Ok(b)) if a > b);
        let mut gone: BTreeSet<String> = match (found("widget:cswap"), found("cswap")) {
            (Some((part, part_at)), whole) if whole.is_none_or(|(_, whole_at)| later(part_at, whole_at)) => {
                part["gone"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
            }
            _ => BTreeSet::new(),
        };
        if !reading["unavailable"].is_object() {
            let listed: BTreeSet<&str> = reading["accounts"].as_array().into_iter().flatten().filter_map(|a| a["fingerprint"].as_str()).collect();
            gone.extend(granted.iter().cloned());
            gone.retain(|fingerprint| !listed.contains(fingerprint.as_str()));
        }
        if let Some(accounts) = reading["accounts"].as_array_mut() {
            accounts.retain(|account| account["fingerprint"].as_str().is_some_and(|fingerprint| granted.contains(fingerprint)));
        }
        reading["for"] = json!(granted);
        reading["gone"] = json!(gone);
        self.stored(move |store| store.put_quota("widget:cswap", &reading, at)).await
    }

    /// Reads the host's own Codex login and each listed home now; or with
    /// `only`, for Home usage widgets alone (YN-296 PR2), the homes it names,
    /// each for the accounts it names there (`codex_login_for`), kept apart
    /// (`widget:codex:<home>`). A home not read keeps its reading.
    async fn read_codex_quotas(self: &Arc<Self>, only: Option<&BTreeMap<String, BTreeSet<String>>>) -> Result<()> {
        let homes = self.stored(|store| store.codex_homes()).await?;
        let mut targets: Vec<(String, Vec<(String, crate::routing_keys::Secret)>)> = vec![("login".into(), Vec::new())];
        // `login` is the host's own login, never a listed home's id (check_homes refuses it).
        for home in homes.into_iter().filter(|h| h.id != "login") {
            targets.push((home.id, vec![("CODEX_HOME".into(), crate::routing_keys::Secret::new(home.home))]));
        }
        let ids: Vec<String> = targets.iter().map(|(id, _)| id.clone()).collect();
        self.stored(move |store| {
            store.keep_quotas("codex:", &ids)?;
            store.keep_quotas("widget:codex:", &ids)
        })
        .await?;
        for (id, env) in targets {
            let allowed = match only {
                None => None,
                Some(only) => match only.get(&id) {
                    Some(allowed) => Some(allowed),
                    None => continue,
                },
            };
            let at = Utc::now();
            let reading = codex_quota(&self.program, &env, allowed).await;
            let source = if allowed.is_some() { format!("widget:codex:{id}") } else { format!("codex:{id}") };
            self.stored(move |store| store.put_quota(&source, &reading, at)).await?;
        }
        Ok(())
    }

    /// Reads the balance of each DeepSeek key `wanted` names (YN-244): the
    /// local ones, the 1Password ones, or both; and of each local key a
    /// widget was granted, the write `granted` names (YN-296 PR2). A key no
    /// longer listed leaves the readings. Each key is read as one read of the
    /// key file has it (`entry`): whatever it was when listed, a key that is
    /// not DeepSeek's now is not read, a 1Password one only for a page that
    /// asked for them, and a local one for a widget only when it is the write
    /// granted. The reading names that write (`keyVersion`). The key goes to
    /// DeepSeek's balance read and nowhere else.
    async fn read_balances(self: &Arc<Self>, wanted: Wanted, granted: &BTreeMap<String, BTreeSet<String>>) -> Result<()> {
        let dir = self.data_dir.clone();
        let keys = tokio::task::spawn_blocking(move || KeyStore::of(&dir).keys()).await??;
        let ids: Vec<String> = keys.into_iter().filter(|k| k.provider == Provider::Deepseek && k.set).map(|k| k.id).collect();
        let listed = ids.clone();
        self.stored(move |store| store.keep_quotas("balance:", &listed)).await?;
        #[cfg(test)]
        if let Some(hook) = self.routing_quotas.after_listing.lock().unwrap().as_ref() {
            hook();
        }
        let reader = self.routing_quotas.balance_reader();
        for id in ids {
            let (dir, of) = (self.data_dir.clone(), id.clone());
            let Some(entry) = tokio::task::spawn_blocking(move || KeyStore::of(&dir).entry(&of)).await?? else { continue };
            if entry.provider != Provider::Deepseek {
                continue;
            }
            let at = Utc::now();
            let mut reading = match entry.source {
                Source::Local(secret) => {
                    let write = entry.version.as_ref().is_some_and(|version| granted.get(&id).is_some_and(|writes| writes.contains(version)));
                    if !(wanted.balances || write) {
                        continue;
                    }
                    reader.read(&secret).await
                }
                Source::OnePassword { reference } => {
                    if !wanted.op_balances {
                        continue;
                    }
                    match op::read(&KeyStore::of(&self.data_dir), &reference).await {
                        Ok(secret) => reader.read(&secret).await,
                        Err(_) => balance::key_unreadable("1password"),
                    }
                }
            };
            if let Some(version) = entry.version {
                reading["keyVersion"] = version.into();
            }
            self.stored(move |store| store.put_quota(&format!("balance:{id}"), &reading, at)).await?;
        }
        Ok(())
    }

    /// Reads the allowances `wanted` names now (YN-244), and beside them
    /// what Home widgets stand to read (YN-296 PR2), never another machine's
    /// logins: their readings are the policy's to keep or drop.
    pub(crate) async fn refresh_allowances(self: &Arc<Self>, wanted: Wanted, standing: &Standing) -> Result<()> {
        if wanted.cswap || !standing.cswap.is_empty() {
            self.read_cswap_quota((!wanted.cswap).then_some(&standing.cswap)).await?;
        }
        if wanted.codex || !standing.codex.is_empty() {
            self.read_codex_quotas((!wanted.codex).then_some(&standing.codex)).await?;
        }
        if wanted.balances || wanted.op_balances || !standing.balances.is_empty() {
            self.read_balances(wanted, &standing.balances).await?;
        }
        Ok(())
    }

    /// Reads the quotas `needs` names now, and keeps each with its time.
    pub(crate) async fn refresh_quotas(self: &Arc<Self>, needs: &Needs) -> Result<()> {
        if needs.cswap {
            self.read_cswap_quota(None).await?;
        }
        if needs.codex {
            self.read_codex_quotas(None).await?;
        }
        // YN-175: each machine's own logins, one machine after another, one request
        // each. Codex runs on no contained machine (routing_policy::dispatch
        // `unavailable`). A machine no longer needed, or removed, leaves the readings.
        let wanted: Vec<(RemoteMachine, bool, bool)> = self.stored(|store| store.machines()).await?.into_iter()
            .filter_map(|m| {
                let claude = needs.claude_machines.wants(&m.id);
                let codex = needs.codex_machines.wants(&m.id) && !m.contained;
                (claude || codex).then_some((m, claude, codex))
            })
            .collect();
        let ids: Vec<String> = wanted.iter().map(|(m, _, _)| m.id.clone()).collect();
        self.stored(move |store| store.keep_quotas("machine:", &ids)).await?;
        for (machine, claude, codex) in wanted {
            let at = Utc::now();
            let reading = machine_reading(&machine, claude, codex).await;
            self.stored(move |store| store.put_quota(&format!("machine:{}", machine.id), &reading, at)).await?;
        }
        Ok(())
    }

    /// One pass of the reader: what the policy needs and, on a timed pass,
    /// what active Home widgets were granted (YN-296 PR2, `Standing`), beside
    /// what pages asked for. A read the policy or a page makes whole in this
    /// pass is not made again for a widget.
    pub(crate) async fn quota_pass(self: &Arc<Self>, timed: bool) {
        let (needs, standing) = if timed {
            let needs = self.stored(|store| store.routing_policy()).await.map(|p| needs(&p.policy)).unwrap_or_default();
            let standing = self.stored(|store| crate::widgets::standing(&*store.db.read()?)).await.unwrap_or_else(|error| {
                eprintln!("Workspace could not read what Home widgets read: {error:#}");
                Standing::default()
            });
            (needs, standing)
        } else {
            (Needs::default(), Standing::default())
        };
        let wanted = self.routing_quotas.take(timed).without(Wanted::of(&needs));
        let standing = standing.beyond(Wanted::of(&needs).with(wanted));
        if needs == Needs::default() && !wanted.any() && !standing.any() {
            return;
        }
        self.routing_quotas.reading(Some(Wanted::of(&needs).with(wanted)));
        if needs != Needs::default() {
            if let Err(error) = self.refresh_quotas(&needs).await {
                eprintln!("Workspace could not read routing quotas: {error:#}");
            }
        }
        if wanted.any() || standing.any() {
            if let Err(error) = self.refresh_allowances(wanted, &standing).await {
                eprintln!("Workspace could not read the account allowances: {error:#}");
            }
        }
        self.routing_quotas.reading(None);
    }

    /// Reads what the policy needs every five minutes, while it needs any, the
    /// allowances while a page shows them (YN-244), and what active Home
    /// widgets read (YN-296 PR2). A page that finds one missing wakes the
    /// loop for it alone; the timed passes keep their times.
    pub fn start_routing_quotas(self: &Arc<Self>) {
        if self.routing_quotas.started.set(()).is_err() {
            return;
        }
        let weak = Arc::downgrade(self);
        crate::runtime_diag::spawn("svc routing-quotas", async move {
            let mut timed = true;
            let mut next = tokio::time::Instant::now();
            loop {
                let Some(ws) = weak.upgrade() else { break };
                if timed {
                    next = tokio::time::Instant::now() + EVERY;
                    ws.routing_quotas.pages().next_at = Some(Utc::now() + EVERY);
                }
                ws.quota_pass(timed).await;
                let wake = ws.routing_quotas.wake.clone();
                drop(ws);
                timed = tokio::select! {
                    _ = tokio::time::sleep_until(next) => true,
                    _ = wake.notified() => false,
                };
            }
        });
    }
}

#[cfg(test)]
#[path = "quota_tests.rs"]
mod tests;
