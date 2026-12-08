//! Choosing a candidate (YN-34 S3b). This is pure: it takes the policy, the
//! readings and the time, and answers the route record (`route_json`, as
//! agreed with YN-49 in docs/executor-routing.md) and the profile the chosen
//! candidate starts with.
//!
//! The first enabled candidate whose harness can run on the machine and keeps
//! the executor's permission level (YN-56), that serves the executor's tier
//! (YN-70), that may run on the machine (its credential, and its machine
//! conditions, YN-139), whose credential is available and whose conditions all
//! hold is chosen. A reading
//! that is missing, stale or unknown makes its condition unknown, and the
//! candidate's `unknown` rule decides: `skip` (the default) or `pass`.
//!
//! A quota condition reads the week only (YN-60, the user's decision of
//! 2026-11-09: Claude and Codex have no 5-hour quota now). A `fiveHourLeftPct`
//! saved before is ignored; a condition that named only it limits nothing, and
//! its candidate's row says so (`quotaRetired`).
//!
//! A login on another machine is that machine's own (YN-175, the user's
//! decision of 2026-11-16): its quota condition reads that machine's reading
//! (`Inputs::machines`) and never this Core host's. None, or a stale or
//! unknown one, is unknown.
use crate::{routing_keys::Provider, routing_launch::RuntimeProfile, routing_readings::{DaySpend, Schedule}};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};

/// What the evaluation reads, as Core last observed it.
pub struct Inputs<'a> {
    pub now: DateTime<Utc>,
    /// Each routing key: its id, provider and source ("local" or "1password").
    pub keys: &'a [(String, Provider, &'static str)],
    pub codex_homes: &'a [String],
    pub spend: &'a DaySpend,
    /// The readings' `cswap` (null before the first read).
    pub cswap: &'a Value,
    /// The readings' `codex` list.
    pub codex: &'a [Value],
    /// The readings' `machines` list: each machine's own logins (YN-175).
    pub machines: &'a [Value],
    /// Where the executor would run: "local", a machine id, or None for a preview.
    pub machine: Option<&'a str>,
    /// Candidates this request already failed to start with: each is tried once.
    pub exclude: &'a [String],
    /// Only candidates of this harness: at the start of an executor something of which
    /// already ran, its own (YN-66). None: any harness but `unavailable`.
    pub harness: Option<&'a str>,
    /// Harnesses the executor's machine can't run (YN-66): OpenCode while this Core has it
    /// off, Codex on a contained machine.
    pub unavailable: &'a [&'a str],
    /// The executor's permission level (permission_levels): only candidates routing gives it
    /// (`permission_levels::routes`). None at a dispatch or a start: the template names none.
    pub level: Option<&'a str>,
    /// The executor's tier (YN-70): only candidates that serve it (`serves`). None: any.
    pub tier: Option<&'a str>,
    /// Whose that tier is, kept with it in the record: `template`, `lead` or `user`.
    pub tier_source: Option<&'a str>,
    pub assume: &'a Assume,
}

/// Whether `candidate` serves `tier` (YN-70): a candidate that names no
/// `tiers` serves both, so a policy saved before serves every tier as it did.
pub(crate) fn serves(candidate: &Value, tier: Option<&str>) -> bool {
    let Some(tier) = tier else { return true };
    match candidate.get("tiers").and_then(Value::as_array) {
        None => true,
        Some(tiers) => tiers.iter().any(|t| t == tier),
    }
}

/// Whether `candidate` may run on `machine` by its machine conditions (YN-139):
/// each `{kind: "machine", machines}` it has lists that machine. None (no machine
/// named, `auto`, a preview) is this Core host, `local`. One with no machine
/// condition may run on any machine its credential can.
pub(crate) fn machine_allows(candidate: &Value, machine: Option<&str>) -> bool {
    let machine = machine.unwrap_or("local");
    candidate["conditions"].as_array().into_iter().flatten().filter(|c| c["kind"] == "machine")
        .all(|c| c["machines"].as_array().is_some_and(|list| list.iter().any(|m| m == machine)))
}

/// Whether `candidate` has a machine condition (YN-139).
pub(crate) fn has_machine_condition(candidate: &Value) -> bool {
    candidate["conditions"].as_array().into_iter().flatten().any(|c| c["kind"] == "machine")
}

/// Whether `candidate` has a quota condition that limits: one naming the week's
/// share (one that doesn't limits nothing, see `retired`).
pub(crate) fn has_quota_condition(candidate: &Value) -> bool {
    candidate["conditions"].as_array().into_iter().flatten().any(|c| c["kind"] == "quota" && c["weekLeftPct"].is_number())
}

/// The machine `inputs` judges for when it is another than this Core host (YN-175).
fn other_machine<'a>(inputs: &Inputs<'a>) -> Option<&'a str> {
    inputs.machine.filter(|m| *m != "local")
}

/// A login's harness's reading in a machine's row: `claude` or `codex`.
fn machine_part<'a>(candidate: &Value, row: &'a Value) -> Option<&'a Value> {
    let part = match candidate["harness"].as_str() {
        Some("claude") => &row["claude"],
        Some("codex") => &row["codex"],
        _ => return None,
    };
    part.is_object().then_some(part)
}

/// A login's quota condition on `machine`, another machine (YN-175): by that
/// machine's own reading only, never this Core host's. None, a stale one or an
/// unknown one is unknown, with why in `params.cause`.
fn machine_quota(condition: &Value, candidate: &Value, inputs: &Inputs, machine: &str) -> Check {
    let row = inputs.machines.iter().find(|m| m["machine"] == machine);
    let name = row.and_then(|r| r["name"].as_str()).filter(|n| !n.trim().is_empty()).unwrap_or(machine);
    let unknown = |cause: &str, message: String, message_zh: String| {
        Check::Unknown(with(reason("quotaUnknown", message, message_zh), json!({"params": {"machine": machine, "cause": cause}})))
    };
    let (Some(row), Some(part)) = (row, row.and_then(|r| machine_part(candidate, r))) else {
        return unknown("noReading", format!("No quota reading from {name} yet"), format!("还没有 {name} 的额度读数"));
    };
    if row["stale"] == true {
        let minutes = crate::routing_readings::quota::STALE_AFTER_SECONDS / 60;
        return unknown("stale", format!("{name}'s quota reading is over {minutes} minutes old"), format!("{name} 的额度读数已超过 {minutes} 分钟"));
    }
    if let Some(why) = part.get("unknown").filter(|u| u.is_object()) {
        let text = |key: &str| why[key].as_str().unwrap_or_default().to_owned();
        return unknown(why["code"].as_str().unwrap_or("unknown"), text("message"), text("messageZh"));
    }
    let want = condition["weekLeftPct"].as_f64().unwrap_or_default();
    match left(&part["week"]) {
        None => unknown("noWeek", format!("The weekly quota on {name} is not known now"), format!("{name} 上的本周额度此刻不清楚")),
        Some(have) if have < want => Check::Fails(with(reason("quotaLow", format!("On {name}, {have:.0}% of the weekly quota is left, below {want:.0}%"),
            format!("{name} 上本周额度只剩 {have:.0}%，低于 {want:.0}%")), json!({"params": {"left": have, "want": want,
            "until": part["week"]["resetsAt"], "machine": machine}}))),
        Some(_) => Check::Holds,
    }
}

/// The week a login's quota condition reads where `inputs` judges it (YN-175):
/// on another machine that machine's own reading, else this Core host's. Its
/// share left, when it resets, when it was read and by what; None when it has
/// no such condition or the reading isn't known now.
fn login_week(candidate: &Value, inputs: &Inputs) -> Option<(f64, Value, Value, Value)> {
    if candidate["credential"]["kind"] != "login" || !has_quota_condition(candidate) {
        return None;
    }
    let (part, at) = match other_machine(inputs) {
        Some(machine) => {
            let row = inputs.machines.iter().find(|m| m["machine"] == machine)?;
            (machine_part(candidate, row).filter(|_| row["stale"] != true)?, row["observedAt"].clone())
        }
        None => {
            let reading = account_reading(candidate, inputs)?;
            // A Claude login's account is a row of claude-swap's reading, which is stale or not as a whole.
            if candidate["harness"] == "claude" && inputs.cswap["stale"] == true {
                return None;
            }
            let at = if reading["observedAt"].is_string() { reading["observedAt"].clone() } else { inputs.cswap["observedAt"].clone() };
            (reading, at)
        }
    };
    if !reading_known(part) {
        return None;
    }
    Some((left(&part["week"])?, part["week"]["resetsAt"].clone(), at, part["source"].clone()))
}

/// What a login's quota condition read, as its row's `readings` show it (YN-175).
fn login_readings(candidate: &Value, inputs: &Inputs) -> Option<Value> {
    let (value, _, at, source) = login_week(candidate, inputs)?;
    let mut reading = json!({"what": "weekLeft", "value": value, "observedAt": at, "source": source});
    if let Some(machine) = other_machine(inputs) {
        reading["machine"] = machine.into();
    }
    Some(json!([reading]))
}

/// In a preview, a login's quota conditions on each machine it may run on
/// (YN-175): this Core host (`local`), then each machine with a reading of
/// that harness's login there. Each is `ok`, `low` or `unknown`, with the week
/// left and when it resets when its reading is known, and why when not `ok`.
fn machine_rows(candidate: &Value, inputs: &Inputs) -> Option<Value> {
    if candidate["credential"]["kind"] != "login" || !matches!(candidate["harness"].as_str(), Some("claude" | "codex"))
        || !has_quota_condition(candidate) {
        return None;
    }
    let row = |machine: Option<&str>| {
        let here = Inputs { machine: machine.or(Some("local")), ..*inputs };
        let mut state = "ok";
        let mut why = Value::Null;
        for q in candidate["conditions"].as_array().into_iter().flatten().filter(|c| c["kind"] == "quota" && c["weekLeftPct"].is_number()) {
            match check_condition(candidate, q, &here) {
                Check::Holds => {}
                Check::Fails(r) if state != "low" => (state, why) = ("low", r),
                Check::Unknown(r) if state == "ok" => (state, why) = ("unknown", r),
                _ => {}
            }
        }
        let mut row = json!({"machine": machine.unwrap_or("local"), "state": state});
        if let Some((have, resets, at, _)) = login_week(candidate, &here) {
            row["weekLeftPct"] = json!(have);
            row["resetsAt"] = resets;
            row["observedAt"] = at;
        }
        if !why.is_null() {
            row["reason"] = why;
        }
        row
    };
    let mut rows = Vec::new();
    if machine_allows(candidate, None) {
        rows.push(row(None));
    }
    for m in inputs.machines {
        let Some(id) = m["machine"].as_str() else { continue };
        if machine_part(candidate, m).is_some() && machine_allows(candidate, Some(id)) {
            let mut r = row(Some(id));
            r["name"] = m["name"].clone();
            rows.push(r);
        }
    }
    Some(Value::Array(rows))
}

/// A tier's name in each language.
fn tier_names(tier: &str) -> (&str, &str) {
    match tier {
        "strong" => ("strong", "强"),
        "fast" => ("fast", "快"),
        other => (other, other),
    }
}

/// What a preview assumes instead of what was read (`POST /api/routing/evaluate`).
#[derive(Clone, Debug, Default)]
pub struct Assume {
    pub accounts_used_up: Vec<String>,
    pub codex_used_up: Vec<String>,
    pub spend_cap_reached: bool,
    pub one_password_down: bool,
}

impl Assume {
    pub fn from_json(value: &Value) -> Self {
        let list = |name: &str| value[name].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
        Self {
            accounts_used_up: list("accountsUsedUp"),
            codex_used_up: list("codexUsedUp"),
            spend_cap_reached: value["spendCapReached"] == true,
            one_password_down: value["onePasswordDown"] == true,
        }
    }
}

/// What an evaluation chose: the record, the chosen candidate (as saved) and its profile.
pub struct Route {
    pub record: Value,
    pub chosen: Option<Value>,
    pub profile: Option<RuntimeProfile>,
}

enum Check {
    Holds,
    Fails(Value),
    Unknown(Value),
}

fn reason(code: &str, message: impl Into<String>, message_zh: impl Into<String>) -> Value {
    json!({"code": code, "message": message.into(), "messageZh": message_zh.into()})
}

fn with(mut reason: Value, extra: Value) -> Value {
    if let (Some(r), Some(e)) = (reason.as_object_mut(), extra.as_object()) {
        r.extend(e.clone());
    }
    reason
}

/// The share left of one window, when known and fresh.
fn left(window: &Value) -> Option<f64> {
    window["leftPct"].as_f64()
}

/// Whether a quota condition holds for one account's reading: by the week's share only.
/// One that names no week's share holds, as no condition (see `retired`).
fn quota_holds(condition: &Value, reading: &Value) -> Check {
    let Some(want) = condition["weekLeftPct"].as_f64() else { return Check::Holds };
    if reading.is_null() || reading["stale"] == true || reading.get("unknown").is_some_and(|u| !u.is_null()) {
        return Check::Unknown(reason("quotaUnknown", "This account's quota is not known now", "这个账号此刻的额度不清楚"));
    }
    match left(&reading["week"]) {
        None => Check::Unknown(reason("quotaUnknown", "The weekly quota is not known now", "本周额度此刻不清楚")),
        Some(have) if have < want => Check::Fails(with(reason("quotaLow", format!("{have:.0}% of the weekly quota is left, below {want:.0}%"),
            format!("本周额度只剩 {have:.0}%，低于 {want:.0}%")), json!({"params": {"left": have, "want": want,
            "until": reading["week"]["resetsAt"]}}))),
        Some(_) => Check::Holds,
    }
}

/// A note for each quota condition that names no week's share: saved with only a
/// 5-hour share before YN-60, it limits nothing now, and the row says so rather
/// than let it hold unremarked.
fn retired(candidate: &Value) -> Vec<Value> {
    candidate["conditions"].as_array().into_iter().flatten().enumerate()
        .filter(|(_, c)| c["kind"] == "quota" && !c["weekLeftPct"].is_number())
        .map(|(n, _)| with(reason("quotaRetired",
            format!("Condition {} named only a 5-hour share, which is no longer read: it limits nothing now. Give it the share of the week left, or remove it.", n + 1),
            format!("第 {} 个条件只限了 5 小时额度，5 小时额度已不再判断：它现在什么都不限制。请填本周至少剩多少，或删掉它。", n + 1)),
            json!({"condition": n})))
        .collect()
}

fn time_window(condition: &Value, now: DateTime<Utc>) -> Check {
    let Ok(schedule) = serde_json::from_value::<Schedule>(condition["schedule"].clone()) else {
        return Check::Unknown(reason("scheduleUnreadable", "The schedule cannot be read", "无法读这个时间表"));
    };
    let want = condition["inside"] == true;
    let minutes = condition["minMinutesLeft"].as_i64();
    let changes = schedule.changes_at(now);
    let until = || next_usable(&schedule, want, minutes, now).map(|t| t.to_rfc3339());
    if schedule.inside(now) != want {
        return Check::Fails(with(reason("outsideWindow", "Not in its time window now", "此刻不在它的时间窗口内"),
            json!({"params": {"until": until()}})));
    }
    if let (Some(minutes), Some(changes)) = (minutes, changes) {
        let left = (changes - now).num_minutes();
        if left < minutes {
            return Check::Fails(with(reason("windowEndsSoon", format!("Its time window ends in {left} minutes, under {minutes}"),
                format!("时间窗口 {left} 分钟后结束，不到 {minutes} 分钟")), json!({"params": {"until": until()}})));
        }
    }
    Check::Holds
}

/// When a time window condition next holds after `now`: the start of the next stretch
/// of time where the schedule is as wanted and that lasts at least `minutes` (YN-60:
/// not the end of the stretch it is in). None when there is none within eight days.
fn next_usable(schedule: &Schedule, want: bool, minutes: Option<i64>, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let horizon = now + chrono::Duration::days(8);
    let mut at = now;
    while at < horizon {
        // Each change flips it: one into the wanted state starts a stretch.
        let start = schedule.changes_at(at)?;
        if schedule.inside(start) != want {
            at = start;
            continue;
        }
        match (minutes, schedule.changes_at(start)) {
            (Some(minutes), Some(end)) if (end - start).num_minutes() < minutes => at = end,
            _ => return Some(start),
        }
    }
    None
}

/// The Codex home a Codex candidate runs in: `login` for the host's own, else its Codex home's id.
fn codex_home(candidate: &Value) -> Option<&str> {
    match (candidate["harness"].as_str(), candidate["credential"]["kind"].as_str()) {
        (Some("codex"), Some("login")) => Some("login"),
        (Some("codex"), Some("codexHome")) => candidate["credential"]["id"].as_str(),
        _ => None,
    }
}

/// The reading of the account a non-pool candidate runs on, for a quota condition.
fn account_reading<'a>(candidate: &Value, inputs: &'a Inputs) -> Option<&'a Value> {
    let kind = candidate["credential"]["kind"].as_str().unwrap_or_default();
    match (candidate["harness"].as_str(), kind) {
        (Some("codex"), "login") => inputs.codex.iter().find(|c| c["home"] == "login"),
        (Some("codex"), "codexHome") => inputs.codex.iter().find(|c| c["home"] == candidate["credential"]["id"]),
        // The host's own Claude login is claude-swap's active account.
        (Some("claude"), "login") => inputs.cswap["accounts"].as_array()?.iter().find(|a| a["active"] == true),
        _ => None,
    }
}

/// Whether the preview assumes this account used up: a Codex reading by its home,
/// a claude-swap account (a Claude login's active one) by its fingerprint.
fn assumed_used_up(reading: &Value, inputs: &Inputs) -> bool {
    reading["home"].as_str().is_some_and(|h| inputs.assume.codex_used_up.iter().any(|u| u == h))
        || reading["fingerprint"].as_str().is_some_and(|f| inputs.assume.accounts_used_up.iter().any(|u| u == f))
}

/// Why a spend cap can't be judged for a candidate of `harness`: Core counts
/// no API spend of Codex yet, and dsh reports none (its ACP gives the context
/// only, YN-119 §1, §4). None: it is counted.
fn spend_not_counted(harness: &str) -> Option<Value> {
    match harness {
        "codex" => Some(reason("spendNotCounted", "Codex API spend is not counted yet", "Codex 的 API 花费暂不计入")),
        "dsh" => Some(reason("spendNotCounted", "DeepSeek Harness reports no API spend, so none is counted",
            "DeepSeek Harness 不报告 API 花费，所以不计入")),
        _ => None,
    }
}

fn check_condition(candidate: &Value, condition: &Value, inputs: &Inputs) -> Check {
    match condition["kind"].as_str().unwrap_or_default() {
        "timeWindow" => time_window(condition, inputs.now),
        "quota" => {
            // One that names no week's share limits nothing, read or not (see `retired`).
            if !condition["weekLeftPct"].is_number() {
                return Check::Holds;
            }
            // YN-175: on another machine only a login runs (`decide`), and it is that machine's own.
            if let Some(machine) = other_machine(inputs) {
                return machine_quota(condition, candidate, inputs, machine);
            }
            // A Codex account is named by the candidate itself, so a preview can assume it used
            // up before Core has a reading of it (YN-49, from a lab Core). A Claude login's account
            // is claude-swap's active one, known only from a reading.
            if codex_home(candidate).is_some_and(|home| inputs.assume.codex_used_up.iter().any(|u| u == home)) {
                return Check::Fails(reason("quotaLow", "Assumed used up", "假设已用完"));
            }
            let Some(reading) = account_reading(candidate, inputs) else {
                return Check::Unknown(reason("quotaUnknown", "No quota reading for this account yet", "这个账号还没有额度读数"));
            };
            if assumed_used_up(reading, inputs) {
                return Check::Fails(reason("quotaLow", "Assumed used up", "假设已用完"));
            }
            quota_holds(condition, reading)
        }
        "dailyApiCap" => {
            if let Some(why) = spend_not_counted(candidate["harness"].as_str().unwrap_or_default()) {
                return Check::Unknown(why);
            }
            let key = candidate["credential"]["keyId"].as_str().unwrap_or_default();
            let spent = inputs.spend.by_key.get(key).copied().unwrap_or(0.0);
            let cap = condition["usd"].as_f64().unwrap_or(0.0);
            if inputs.assume.spend_cap_reached || spent >= cap {
                Check::Fails(with(reason("dailyCapReached", format!("${spent:.2} spent today on this key, at its ${cap:.2} cap"),
                    format!("这把密钥今天已花 ${spent:.2}，达到上限 ${cap:.2}")), json!({"params": {"spentUsd": spent, "capUsd": cap}})))
            } else {
                Check::Holds
            }
        }
        // Where it may run was read in `decide`, before its credential (YN-139).
        "machine" => Check::Holds,
        _ => Check::Unknown(reason("unknownCondition", "A condition this Core does not know", "这个 Core 不认识的条件")),
    }
}

/// Evaluates `policy` (version `version`) now. `at` is "dispatch", "start" or "preview".
pub fn evaluate(version: i64, policy: &Value, at: &str, inputs: &Inputs) -> Route {
    let mut rows = Vec::new();
    let mut chosen: Option<(Value, Option<RuntimeProfile>, Option<Value>)> = None;
    let mut earliest: Option<(String, String)> = None;
    let cap = policy["dailyApiCapUsd"].as_f64();
    for candidate in policy["candidates"].as_array().into_iter().flatten() {
        let id = candidate["id"].as_str().unwrap_or_default().to_owned();
        let mut row = json!({"id": id, "label": candidate["label"], "harness": candidate["harness"], "model": candidate["model"],
            "reasons": [], "readings": []});
        let (state, reasons, accounts, profile, account) = if chosen.is_some() {
            ("notTried", vec![], None, None, None)
        } else {
            decide(candidate, inputs, cap, at)
        };
        row["state"] = state.into();
        let mut reasons = reasons;
        if !matches!(state, "off" | "notTried") {
            reasons.extend(retired(candidate));
            if let Some(readings) = login_readings(candidate, inputs) {
                row["readings"] = readings;
            }
        }
        if at == "preview" && state != "off" {
            if let Some(machines) = machine_rows(candidate, inputs) {
                row["machines"] = machines;
            }
        }
        for r in &reasons {
            if let Some(until) = r["params"]["until"].as_str() {
                if earliest.as_ref().is_none_or(|(at, _)| until < at.as_str()) {
                    earliest = Some((until.to_owned(), id.clone()));
                }
            }
        }
        row["reasons"] = Value::Array(reasons);
        if let Some(accounts) = accounts {
            row["accounts"] = accounts;
        }
        if state == "chosen" {
            chosen = Some((candidate.clone(), profile, account));
        }
        rows.push(row);
    }
    let mut record = json!({"policyVersion": version, "evaluatedAt": inputs.now.to_rfc3339(), "at": at,
        "chosen": chosen.as_ref().map(|(c, _, _)| c["id"].clone()), "candidates": rows});
    if let Some(level) = inputs.level {
        record["level"] = level.into();
    }
    if let Some(tier) = inputs.tier {
        record["tier"] = tier.into();
        if let Some(source) = inputs.tier_source {
            record["tierSource"] = source.into();
        }
    }
    if let Some((_, _, Some(account))) = &chosen {
        record["account"] = account.clone();
    }
    if chosen.is_none() {
        if let Some((at, candidate)) = earliest {
            record["earliest"] = json!({"at": at, "candidate": candidate});
        }
    }
    let (chosen, profile) = match chosen {
        Some((c, p, _)) => (Some(c), p),
        None => (None, None),
    };
    Route { record, chosen, profile }
}

type Decision = (&'static str, Vec<Value>, Option<Value>, Option<RuntimeProfile>, Option<Value>);

/// One candidate's state, its reasons, its pool's accounts, and the profile and account it would start with,
/// for `at` (evaluate's).
fn decide(candidate: &Value, inputs: &Inputs, cap: Option<f64>, at: &str) -> Decision {
    let id = candidate["id"].as_str().unwrap_or_default();
    let harness = candidate["harness"].as_str().unwrap_or_default();
    let credential = &candidate["credential"];
    let kind = credential["kind"].as_str().unwrap_or_default();
    if candidate["enabled"] != true {
        return ("off", vec![], None, None, None);
    }
    if inputs.exclude.iter().any(|e| e == id) {
        return ("failed", vec![reason("failedBefore", "It already failed to start this executor", "它已经没能启动这个执行者")], None, None, None);
    }
    if inputs.harness.is_some_and(|h| h != harness) {
        return ("skipped", vec![reason("otherHarness", "The executor was made for another harness", "这个执行者是为另一个工具建的")], None, None, None);
    }
    if inputs.unavailable.contains(&harness) {
        let name = crate::permission_levels::harness_name(harness);
        return ("skipped", vec![with(reason("harnessUnavailable", format!("Its machine can't run {name} now"), format!("它所在的机器现在跑不了 {name}")),
            json!({"params": {"harness": harness, "machine": inputs.machine}}))], None, None, None);
    }
    if let Some(level) = inputs.level.filter(|level| !crate::permission_levels::keeps(Some(*level), harness)) {
        return ("skipped", vec![crate::permission_levels::not_kept(level, harness)], None, None, None);
    }
    // YN-277: dsh for no executor at Ask you first, named or (at a dispatch or a start)
    // its default; a preview that names no level judges none.
    if (inputs.level.is_some() || at != "preview") && !crate::permission_levels::routes(inputs.level, harness) {
        return ("skipped", vec![crate::permission_levels::not_routed(harness)], None, None, None);
    }
    if let Some(tier) = inputs.tier.filter(|tier| !serves(candidate, Some(tier))) {
        let (en, zh) = tier_names(tier);
        return ("skipped", vec![with(reason("tierNotServed", format!("It doesn't serve the {en} tier this executor wants"),
            format!("它不接这个执行者要的「{zh}」档")), json!({"params": {"tier": tier}}))], None, None, None);
    }
    let host_only = kind != "login" || matches!(harness, "opencode" | "dsh");
    if host_only && inputs.machine.is_some_and(|m| m != "local") {
        return ("skipped", vec![reason("hostOnly", "It runs on this Core host only", "它只能在 Core 所在的这台主机上跑")], None, None, None);
    }
    // YN-139: a machine condition that leaves the executor's machine out; no machine is this Core host.
    if !machine_allows(candidate, inputs.machine) {
        return ("skipped", vec![with(reason("otherMachine", "It runs only on the machines its condition names", "它只在条件里选的机器上跑"),
            json!({"params": {"machine": inputs.machine}}))], None, None, None);
    }
    let unknown_pass = candidate["unknown"] == "pass";
    let mut unknowns = Vec::new();
    // The credential: available, and for a pool, which account.
    let (profile, account, accounts) = match kind {
        "login" => (None, None, None),
        "apiKey" => {
            let key = credential["keyId"].as_str().unwrap_or_default();
            match inputs.keys.iter().find(|(k, _, _)| k == key) {
                None => return ("skipped", vec![reason("keyMissing", format!("The routing key {key} is not set"), format!("路由密钥 {key} 没有设置"))], None, None, None),
                Some((_, _, "1password")) if inputs.assume.one_password_down => {
                    unknowns.push(reason("onePasswordDown", "1Password is assumed unreachable", "假设 1Password 连不上"));
                }
                Some(_) => {}
            }
            (Some(RuntimeProfile::ApiKey { key_id: key.into() }), None, None)
        }
        "codexHome" => {
            let home = credential["id"].as_str().unwrap_or_default();
            if !inputs.codex_homes.iter().any(|h| h == home) {
                return ("skipped", vec![reason("homeMissing", format!("The Codex home {home} is no longer listed"), format!("Codex 目录 {home} 已不在列表里"))], None, None, None);
            }
            (Some(RuntimeProfile::CodexHome { id: home.into() }), Some(json!({"home": home})), None)
        }
        "pool" => match pick(candidate, inputs) {
            Ok((fingerprint, number, accounts)) => (Some(RuntimeProfile::ClaudeAccount { fingerprint: fingerprint.clone() }),
                Some(json!({"number": number, "fingerprint": fingerprint})), Some(accounts)),
            Err((check, accounts)) => match check {
                Check::Unknown(why) => return ("unknown", vec![why], Some(accounts), None, None),
                Check::Fails(why) => return ("skipped", vec![why], Some(accounts), None, None),
                Check::Holds => unreachable!(),
            },
        },
        _ => return ("unknown", vec![reason("unknownCredential", "A credential this Core does not know", "这个 Core 不认识的凭据")], None, None, None),
    };
    let mut fails = Vec::new();
    for (n, condition) in candidate["conditions"].as_array().into_iter().flatten().enumerate() {
        // A pool's quota conditions were each account's, in `pick`.
        if kind == "pool" && condition["kind"] == "quota" {
            continue;
        }
        match check_condition(candidate, condition, inputs) {
            Check::Holds => {}
            Check::Fails(why) => fails.push(with(why, json!({"condition": n}))),
            Check::Unknown(why) => unknowns.push(with(why, json!({"condition": n}))),
        }
    }
    // The Workspace's daily API cap, on every API-key candidate.
    if kind == "apiKey" {
        if let Some(cap) = cap {
            if let Some(why) = spend_not_counted(harness) {
                unknowns.push(why);
            } else if inputs.assume.spend_cap_reached || inputs.spend.total_usd >= cap {
                fails.push(with(reason("workspaceCapReached", format!("${:.2} spent today, at the Workspace's ${cap:.2} cap", inputs.spend.total_usd),
                    format!("今天已花 ${:.2}，达到工作区上限 ${cap:.2}", inputs.spend.total_usd)), json!({"params": {"spentUsd": inputs.spend.total_usd, "capUsd": cap}})));
            }
        }
    }
    if !fails.is_empty() {
        return ("skipped", fails.into_iter().chain(unknowns).collect(), accounts, None, None);
    }
    if !unknowns.is_empty() && !unknown_pass {
        return ("unknown", unknowns, accounts, None, None);
    }
    ("chosen", unknowns, accounts, profile, account)
}

/// A pool's account: among its listed accounts, those for which each quota
/// condition holds. `credential.pick` chooses between them (YN-150):
/// `mostRemaining` (the default, and what no `pick` means) takes the one with
/// the most of its week left, ties to the lower number; `soonestReset` takes the
/// one whose week resets at the earliest known time still ahead, ties to the
/// most left, then the lower number, and counts an account whose reading shows
/// 0% left as used up. Answers each account's state, and its week left and
/// reset time when the reading is known.
fn pick(candidate: &Value, inputs: &Inputs) -> Result<(String, u64, Value), (Check, Value)> {
    let wanted = &candidate["credential"]["accounts"];
    let accounts: Vec<&Value> = inputs.cswap["accounts"].as_array().into_iter().flatten()
        .filter(|a| wanted == "all" || wanted.as_array().is_some_and(|l| l.iter().any(|f| *f == a["fingerprint"])))
        .collect();
    let quotas: Vec<&Value> = candidate["conditions"].as_array().into_iter().flatten().filter(|c| c["kind"] == "quota").collect();
    let stale = inputs.cswap.is_null() || inputs.cswap["stale"] == true;
    let soonest = candidate["credential"]["pick"] == "soonestReset";
    let mut states = Vec::new();
    let mut best: Option<(Option<DateTime<Utc>>, f64, u64, String)> = None;
    let mut any_unknown = stale || accounts.is_empty();
    for a in &accounts {
        let fingerprint = a["fingerprint"].as_str().unwrap_or_default().to_owned();
        let number = a["number"].as_u64().unwrap_or(u64::MAX);
        let reading = if stale { Value::Null } else { (*a).clone() };
        let used_up = inputs.assume.accounts_used_up.iter().any(|u| *u == fingerprint);
        let mut state = "ok";
        for q in &quotas {
            match if used_up { Check::Fails(Value::Null) } else { quota_holds(q, &reading) } {
                Check::Holds => {}
                Check::Fails(_) => state = "low",
                Check::Unknown(_) if state == "ok" => state = "unknown",
                Check::Unknown(_) => {}
            }
        }
        if used_up {
            state = "low";
        }
        // YN-150: under `soonestReset`, a reading that shows nothing left is
        // used up even with no quota condition (or one at 0%), so the pool moves
        // on to the next account rather than staying on a spent one.
        if soonest && state == "ok" && reading_known(&reading) && left(&reading["week"]).is_some_and(|have| have <= 0.0) {
            state = "low";
        }
        let score = left(&reading["week"]).unwrap_or(if state == "ok" && quotas.is_empty() { 0.0 } else { -1.0 });
        if state == "unknown" {
            any_unknown = true;
        }
        let reset = if soonest { reset_ahead(&reading, inputs.now) } else { None };
        if state == "ok" && best.as_ref().is_none_or(|b| earlier(&(reset, score, number), &(b.0, b.1, b.2))) {
            best = Some((reset, score, number, fingerprint.clone()));
        }
        states.push(account_row(number, fingerprint, state, &reading));
    }
    if let Some((_, _, number, fingerprint)) = best {
        for s in &mut states {
            if s["fingerprint"] == fingerprint.as_str() {
                s["state"] = "pick".into();
            }
        }
        return Ok((fingerprint, number, Value::Array(states)));
    }
    let why = if any_unknown {
        Check::Unknown(reason("quotaUnknown", "No account of the pool is known to have quota now", "此刻不知道池里哪个账号还有额度"))
    } else {
        let until = accounts.iter().filter_map(|a| a["week"]["resetsAt"].as_str()).min().map(str::to_owned);
        Check::Fails(with(reason("quotaLow", "Every account of the pool is below its quota", "池里每个账号都低于额度要求"),
            json!({"params": {"until": until}})))
    };
    Err((why, Value::Array(states)))
}

/// Whether a reading can be read as a reading: present, not stale and with no
/// unknown part (YN-150).
fn reading_known(reading: &Value) -> bool {
    !reading.is_null() && reading["stale"] != true && reading.get("unknown").is_none_or(|u| u.is_null())
}

/// When an account's week resets, if that is known and still ahead: its reading
/// is known, `week.resetsAt` parses, and it is after `now`. A reset at or before
/// `now` has happened, its reading simply not refreshed yet, so the next one is
/// about a week away (YN-150).
fn reset_ahead(reading: &Value, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    if !reading_known(reading) {
        return None;
    }
    let at = DateTime::parse_from_rfc3339(reading["week"]["resetsAt"].as_str()?).ok()?.with_timezone(&Utc);
    (at > now).then_some(at)
}

/// Whether `a` comes before `b` when a pool picks by `soonestReset` (YN-150):
/// an account whose week resets at a known time ahead comes before one whose
/// reset is unknown or past, the earliest reset first; then the most of the
/// week left; then the lower number. No reset on either side is exactly
/// `mostRemaining`'s order.
fn earlier(a: &(Option<DateTime<Utc>>, f64, u64), b: &(Option<DateTime<Utc>>, f64, u64)) -> bool {
    match (a.0, b.0) {
        (Some(x), Some(y)) if x != y => x < y,
        (Some(_), None) => true,
        (None, Some(_)) => false,
        _ => a.1 > b.1 || (a.1 == b.1 && a.2 < b.2),
    }
}

/// A pool account's row in the route record: its number, fingerprint and state,
/// and, when its reading is known, the share of its week left and when it resets
/// (YN-150; fields a page from before ignores).
fn account_row(number: u64, fingerprint: String, state: &str, reading: &Value) -> Value {
    let mut row = json!({"number": number, "fingerprint": fingerprint, "state": state});
    if reading_known(reading) {
        if let Some(have) = left(&reading["week"]) {
            row["weekLeftPct"] = json!(have);
        }
        if let Some(at) = reading["week"]["resetsAt"].as_str() {
            row["resetsAt"] = json!(at);
        }
    }
    row
}

/// Another account of the pool `candidate` for a started executor whose account
/// `except` left it (YN-138): as `pick` chooses, each quota condition holding,
/// among the accounts `inputs.cswap` lists but `except`. Its fingerprint and number.
pub(crate) fn pick_other(candidate: &Value, inputs: &Inputs, except: &str) -> Option<(String, u64)> {
    let mut cswap = inputs.cswap.clone();
    if let Some(accounts) = cswap["accounts"].as_array_mut() {
        accounts.retain(|a| a["fingerprint"] != except);
    }
    let inputs = Inputs { cswap: &cswap, ..*inputs };
    pick(candidate, &inputs).ok().map(|(fingerprint, number, _)| (fingerprint, number))
}

/// What an evaluation reads, gathered once from the store, the key file and the readings.
pub(crate) struct Gathered {
    pub keys: Vec<(String, Provider, &'static str)>,
    pub codex_homes: Vec<String>,
    pub spend: DaySpend,
    pub cswap: Value,
    pub codex: Vec<Value>,
    /// Each machine's own logins (YN-175).
    pub machines: Vec<Value>,
}

impl Gathered {
    pub fn inputs<'a>(&'a self, now: DateTime<Utc>, machine: Option<&'a str>, exclude: &'a [String], harness: Option<&'a str>,
        level: Option<&'a str>, assume: &'a Assume) -> Inputs<'a> {
        Inputs { now, keys: &self.keys, codex_homes: &self.codex_homes, spend: &self.spend, cswap: &self.cswap, codex: &self.codex,
            machines: &self.machines, machine, exclude, harness, unavailable: &[], level, tier: None, tier_source: None, assume }
    }
}

impl crate::workspace::Workspace {
    pub(crate) async fn routing_gathered(&self) -> anyhow::Result<Gathered> {
        let dir = self.data_dir.clone();
        let keys = tokio::task::spawn_blocking(move || crate::routing_keys::Store::of(&dir).keys()).await??
            .into_iter().map(|k| (k.id, k.provider, k.source)).collect();
        let day = crate::routing_readings::today();
        let (homes, spend, kept) = self.stored(move |store| Ok((store.codex_homes()?, store.spend_on(day)?, store.quotas()?))).await?;
        let now = Utc::now();
        let (cswap, codex) = crate::routing_readings::quota::view(&kept, now);
        let machines = crate::routing_readings::quota::machines_view(&kept, now);
        Ok(Gathered { keys, codex_homes: homes.into_iter().map(|h| h.id).collect(), spend, cswap,
            codex: codex.as_array().cloned().unwrap_or_default(), machines: machines.as_array().cloned().unwrap_or_default() })
    }
}

#[cfg(test)]
#[path = "evaluate_tests.rs"]
mod tests;
