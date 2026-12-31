//! What the user authorizes, and the check before every step that reads
//! (YN-296 slice 1b, lead decision 15581 §2–3; spec 2 in design r2 §5,
//! PR 2-1).
//!
//! - **A draft reads nothing.** `draft` and `redraft` check a definition
//!   (spec.rs) and keep it as a new version; an Agent may do only this, with
//!   its tool `widget_draft` (tools.rs), which checks it the same way.
//! - **The user enables exactly what they were offered.** `offer` says what a
//!   version would reach today: its digest, its hosts, each key slot with
//!   the version of the key in it (the account), and each read in order with
//!   what it sends and from where, digested as its `flowDigest`. `enable`
//!   takes the offer back as the user approved it and refuses
//!   (`offer_changed`) when any of it is no longer so, for example a key set
//!   again since.
//! - **A spec 2 version is tried before it is enabled** (design r2 §5.2–5.3).
//!   Its trial names the offer the page shows, and Core checks it against
//!   the offer now before it resolves a name or sends a request: a page that
//!   names none (an older page's `{}`) is refused (`needs_newer_page`), and
//!   one whose offer is no longer so is refused with the offer now
//!   (`offer_changed`, `OfferChanged`). Enabling it takes the ID of a trial
//!   of this very offer that read every step (guard.rs `TrialBook`), once. A
//!   spec 1 version is tried and enabled as it always was; a `flowDigest`
//!   given with it must be its own.
//! - **Code runs only as the user confirmed it** (design r2 §5.1–5.2, PR
//!   2-4). A version with a transform is offered with its whole code, its
//!   SHA-256 and the fields it takes, and its `flowDigest` digests them with
//!   the reads, so a byte of code changed is another offer. Its trial runs
//!   the code once only when the page confirms that very code
//!   (`runCode.sha256`; none is `code_not_confirmed`, another
//!   `offer_changed`), once Core found transforms may run here
//!   (schedule.rs, `transforms_off` or the runner's code otherwise): each
//!   trial is confirmed on its own, and confirming one confirms no other.
//! - **Resuming never widens a grant.** `resume` checks the version's reads
//!   again with the keys as they are now, and resumes only when that is the
//!   grant exactly; a key missing, bound elsewhere or set again since leaves
//!   the widget paused, and the user enables it again, choosing it. A key
//!   set again resumes nothing by itself, here or in any other widget.
//! - **Every read is checked the same way.** `trial`, `offer`, `resume` and
//!   `refresh` (a run under the grant) all plan their reads through fetch.rs
//!   `plan`, each step with the keys of its own slots bound to its own host;
//!   `refresh` also refuses a key other than the grant's (`secret_changed`).
//!   Each step is planned again with the values the steps before it kept
//!   (`Chain::plan`), and checked again right before it is sent (guard.rs).
//!
//! - **A page is offered as it is** (YN-310): a spec 3 version with a view
//!   is offered with its page's SHA-256 and size and each value its data
//!   takes, and its `flowDigest` digests them with the reads, so a byte of
//!   the page or a pointer changed is another offer, tried again before it
//!   is enabled. The page itself is read on Home as it would be shown
//!   (previews.rs `Source::WidgetView`).
//! - **A list the user chooses is offered item by item** (YN-310 PR B,
//!   choices.rs): a version with one is offered with its search's host and
//!   what it sends, where the list's numbers go and as what, and each item
//!   with the numbers it sends and the texts it shows; its `flowDigest`
//!   digests them, so a trial names the very list it read and enables no
//!   other. A trial of an empty list is refused before anything is sent
//!   (`choices_empty`); one of a version that sends the list otherwise than
//!   it was confirmed for runs only as the page confirms that use
//!   (`sendChoices.use`; none is `choices_not_confirmed`), and enabling it
//!   keeps the list for that use.
//! - **A usage widget's account is its accounts** (quota_source.rs, PR2):
//!   its offer names every account in the scopes it shows, and resuming
//!   checks that each account granted is still that account; one added since
//!   is not part of the grant and does not stop a resume.
//!
//! Trial, enable, resume and refresh are the user's and Core's alone: the
//! routes that reach them refuse an Agent's credential (routes.rs), the
//! scheduler is Core's (schedule.rs), and no MCP tool calls them.
use super::{
    chain::{self, Fault, Inputs, Values},
    choices::{self, Chosen, Item, List},
    fetch::{self, Failure, Plan},
    guard::{Refusal, Scope, TrialBook},
    quota_source::{self, AccountView},
    secrets::{Key, Keys, Redactor, SlotView},
    spec::{self, Spec, Transform},
    store::{self, Authorization, Grant, State, Version, Widget},
};
use anyhow::{bail, ensure, Context as _, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

/// What enabling one version authorizes, as the user is shown it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Offer {
    pub(crate) version: i64,
    pub(crate) hash: String,
    pub(crate) targets: Vec<String>,
    /// `slot@keyVersion` for each slot it sends, joined by commas; for a
    /// usage widget, each account it shows (quota_source.rs `Granted`).
    pub(crate) account: String,
    /// The slots it sends, as the key listing shows them: never a key.
    pub(crate) slots: Vec<SlotView>,
    /// A usage widget's accounts, as the user is shown them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) accounts: Vec<AccountView>,
    /// Its scheduled requests a day at most; for a usage widget, the
    /// reader's reads of each account a day while it is on.
    pub(crate) requests_per_day: u32,
    /// Each read, in order, the source last: its host and path, what it
    /// sends and from where, what it keeps and for how long. None for a
    /// usage widget, which sends nothing.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) steps: Vec<chain::StepView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) requests: Option<chain::Requests>,
    /// The code a version runs on what it read, shown whole:
    /// `{sha256, bytes, fields, code}`, or null.
    pub(crate) transform: Option<Value>,
    /// A spec 3 version's page (spec.rs `View`): its digest and size, and
    /// each value its data takes with its pointers, `{sha256, bytes,
    /// fields}`; none without one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) view: Option<Value>,
    /// A spec 3 version's list the user chooses, by name (`offered_choices`);
    /// none without one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) choices: Option<Value>,
    /// The digest of `{targets, account, steps, transform}`, the transform as
    /// its language, code digest, size and fields: what a trial and an
    /// enable of a spec 2 version name.
    pub(crate) flow_digest: String,
}

impl Offer {
    pub(crate) fn authorization(&self) -> Authorization<'_> {
        Authorization { version: self.version, hash: &self.hash, targets: &self.targets, account: &self.account }
    }

    /// What a trial of it reads and an enable of it authorizes.
    pub(crate) fn scope(&self, widget_id: &str) -> Scope {
        Scope {
            widget: widget_id.into(),
            version: self.version,
            hash: self.hash.clone(),
            targets: self.targets.clone(),
            account: self.account.clone(),
            flow_digest: self.flow_digest.clone(),
        }
    }
}

/// A version with no transform digests `"transform": null`, as every spec 2
/// version did before PR 2-4, so their digests stay as they were; one with
/// a page digests it too (`view`, YN-310), and one without names none.
fn flow_digest(targets: &[String], account: &str, steps: &[chain::StepView], transform: Option<&Transform>, view: Option<&Value>,
    choices: Option<&Value>) -> String {
    let transform = transform.map(|transform| {
        json!({"lang": transform.lang, "sha256": transform.sha256(), "bytes": transform.code.len(), "fields": transform.fields})
    });
    let mut flow = json!({"targets": targets, "account": account, "steps": steps, "transform": transform});
    if let Some(view) = view {
        flow["view"] = view.clone();
    }
    if let Some(choices) = choices {
        flow["choices"] = choices.clone();
    }
    store::digest(&flow)
}

/// A version's list as it is offered (choices.rs): its search's host, path
/// and what it sends; where the list's numbers go and as what; each item
/// with what it sends and shows; the use this version sends it for, and
/// whether the list was confirmed for it (an empty list is).
fn offered_choices(db: &rusqlite::Connection, widget_id: &str, spec: &Spec) -> Result<Option<Value>> {
    let Some((name, list)) = choices::of(db, widget_id, spec)? else { return Ok(None) };
    let choice = &spec.choices[&name];
    let search = chain::view(&chain::search(choice)?, &BTreeMap::new());
    let used_for = choices::use_of(spec, &name)?;
    let target = choices::target(spec, &name)?;
    let items: Vec<Value> = list.items.iter()
        .map(|item| json!({"id": item.id, "send": choices::written(choice, item), "show": item.show})).collect();
    Ok(Some(json!({name: {
        "search": {"host": search.host, "path": search.path, "sends": search.sends},
        "target": target,
        "send": choice.send,
        "max": choice.max,
        "items": items,
        "use": used_for,
        "confirmed": list.items.is_empty() || list.used_for == used_for,
        "complete": choices::complete(choice, &list.items),
    }})))
}

/// A transform as it is offered: all of its code, to be read in full.
fn offered_code(transform: &Transform) -> Value {
    let code = transform.view();
    json!({"sha256": code.sha256, "bytes": code.bytes, "fields": code.fields, "code": transform.code})
}

/// A refusal of a trial or an enable whose offer is no longer so, with the
/// offer now: a page shows it again (design r2 §5.2). Readable as the
/// error's cause (`downcast_ref`); its text is the refusal's.
#[derive(Debug)]
pub(crate) struct OfferChanged(pub(crate) Box<Offer>);

impl std::fmt::Display for OfferChanged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("offer_changed")
    }
}

impl std::error::Error for OfferChanged {}

fn offer_changed(offer: Offer, widget_id: &str, what: &str) -> anyhow::Error {
    let version = offer.version;
    anyhow::Error::new(OfferChanged(Box::new(offer))).context(format!(
        "offer_changed: version {version} of widget {widget_id} would now reach other hosts, keys or steps than {what}; read its \
         offer again and try it again"))
}

/// The offer a newer page's trial of a spec 2 version names (design r2
/// §5.2). Every field but `runCode` is needed; `runCode` confirms running
/// the code of a version with a transform, this one trial, and is null for
/// a version with none.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Asked {
    hash: Option<String>,
    targets: Option<Vec<String>>,
    account: Option<String>,
    flow_digest: Option<String>,
    #[serde(default)]
    run_code: Option<RunCode>,
    /// A version that sends the list the user chooses otherwise than it was
    /// confirmed for: the use the page confirms sending it for, this trial.
    #[serde(default)]
    send_choices: Option<SendChoices>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SendChoices {
    #[serde(rename = "use")]
    used_for: String,
}

/// The code a trial confirms running, by its SHA-256.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RunCode {
    sha256: String,
}

/// What a trial of a version with a transform checks once Core found that
/// transforms may run (design r2 §5.2, step 5, after step 4's): that its
/// page confirmed running this very code.
pub(crate) struct Confirm {
    offer: Box<Offer>,
    sha256: Option<String>,
}

impl Confirm {
    /// `code_not_confirmed` with no `runCode`, `offer_changed` (with the
    /// offer now) for another code's.
    pub(crate) fn check(self, widget_id: &str) -> Result<()> {
        let code = self.offer.transform.as_ref().and_then(|code| code["sha256"].as_str()).unwrap_or_default().to_owned();
        match self.sha256 {
            None => bail!("code_not_confirmed: version {} of widget {widget_id} runs code; its trial runs it once only when the \
                user confirms that very code (runCode.sha256)", self.offer.version),
            Some(sha256) if sha256 == code => Ok(()),
            Some(_) => Err(offer_changed(*self.offer, widget_id, "the code the page confirmed")),
        }
    }
}

/// A new widget from a checked definition: a draft, which reads nothing.
pub(crate) fn draft(db: &rusqlite::Connection, author: &str, definition: &Value) -> Result<(String, Version)> {
    spec::parse(definition)?;
    store::create(db, author, definition)
}

/// A checked definition as a widget's new version, a draft until enabled.
pub(crate) fn redraft(db: &rusqlite::Connection, widget_id: &str, author: &str, definition: &Value) -> Result<Version> {
    spec::parse(definition)?;
    store::add_version(db, widget_id, author, definition)
}

/// What `version` of a widget would reach if enabled now. Refused with its
/// code when a slot it names has no key (`secret_missing`) or the key is
/// bound to another host (`secret_host_mismatch`).
pub(crate) fn offer(db: &rusqlite::Connection, keys: &Keys, widget_id: &str, version: i64) -> Result<Offer> {
    offered(db, keys, widget_id, version).map(|(offer, _)| offer)
}

fn offered(db: &rusqlite::Connection, keys: &Keys, widget_id: &str, version: i64) -> Result<(Offer, Spec)> {
    let (version, spec) = checked(db, widget_id, version)?;
    if spec.is_quota() {
        let offered = quota_source::offer(db, &keys.routing(), &spec)?;
        let flow_digest = flow_digest(&offered.targets, &offered.account, &[], None, None, None);
        let offer = Offer {
            version: version.version,
            hash: version.hash,
            targets: offered.targets,
            account: offered.account,
            slots: Vec::new(),
            accounts: offered.accounts,
            requests_per_day: quota_source::READS_PER_DAY,
            steps: Vec::new(),
            requests: None,
            transform: None,
            view: None,
            choices: None,
            flow_digest,
        };
        return Ok((offer, spec));
    }
    let chain = planned(keys, &spec)?;
    let needs = spec.needs()?;
    let slots = keys.list()?.into_iter().filter(|slot| needs.slots.contains(&slot.slot)).collect();
    let view = spec.view.as_ref().map(spec::View::offered);
    let chosen = offered_choices(db, widget_id, &spec)?;
    let offer = Offer {
        version: version.version,
        hash: version.hash,
        flow_digest: flow_digest(&chain.targets, &chain.account, &needs.steps, spec.transform.as_ref(), view.as_ref(), chosen.as_ref()),
        targets: chain.targets,
        account: chain.account,
        slots,
        accounts: Vec::new(),
        requests_per_day: needs.requests_per_day,
        steps: needs.steps,
        requests: Some(needs.requests),
        transform: spec.transform.as_ref().map(offered_code),
        view,
        choices: chosen,
    };
    Ok((offer, spec))
}

/// The user enables a version as they were offered it: refused unless the
/// offer stands as it was (`hash_mismatch`, `offer_changed`). A spec 2
/// version needs its `flowDigest` and the ID of a trial of this very offer
/// (`needs_newer_page`, `trial_missing`, `trial_expired`, `trial_used`,
/// `offer_changed`), which it takes once: of two enables with one ID, one
/// succeeds.
pub(crate) fn enable(db: &rusqlite::Connection, keys: &Keys, trials: &TrialBook, widget_id: &str, approved: &Authorization,
    flow_digest: Option<&str>, trial_id: Option<&str>) -> Result<Grant> {
    let (offer, spec) = offered(db, keys, widget_id, approved.version)?;
    ensure!(offer.hash == approved.hash,
        "hash_mismatch: version {} of widget {widget_id} is not the definition the user was shown", approved.version);
    ensure!(offer.targets == approved.targets && offer.account == approved.account,
        "offer_changed: version {} of widget {widget_id} would now reach other hosts or keys than the user was shown; offer it again",
        approved.version);
    if spec.spec < 2 {
        if flow_digest.is_some_and(|flow| flow != offer.flow_digest) {
            return Err(offer_changed(offer, widget_id, "the page showed"));
        }
        return store::enable(db, widget_id, approved);
    }
    let (Some(flow), Some(trial_id)) = (flow_digest, trial_id) else {
        bail!("needs_newer_page: version {} of widget {widget_id} is spec 2; this page cannot show all it reads, so it cannot \
               enable it. Reload Home", approved.version)
    };
    if flow != offer.flow_digest {
        return Err(offer_changed(offer, widget_id, "the page showed"));
    }
    match trials.claim(trial_id, &offer.scope(widget_id)) {
        Ok(()) => {}
        Err(Refusal::Changed) => return Err(offer_changed(offer, widget_id, "the trial read")),
        Err(refusal) => bail!("{}: version {} of widget {widget_id} is enabled with the ID of a trial of it that read every \
            step, within 30 minutes, once; try it again", match refusal {
                Refusal::Missing => "trial_missing",
                Refusal::Expired => "trial_expired",
                _ => "trial_used",
            }, approved.version),
    }
    let grant = store::enable(db, widget_id, approved).inspect_err(|_| trials.release(trial_id))?;
    // Its trial read the list as offered, confirmed for this version's use.
    if let Some(name) = spec.choices.keys().next() {
        choices::confirm_for(db, widget_id, name, &choices::use_of(&spec, name)?)?;
    }
    Ok(grant)
}

/// The user resumes a paused widget under its grant, when its read checks
/// out as the grant names it. False when it is active already.
pub(crate) fn resume(db: &rusqlite::Connection, keys: &Keys, widget_id: &str) -> Result<bool> {
    let widget = store::widget(db, widget_id)?.with_context(|| format!("not_found: no widget {widget_id}"))?;
    let Some(grant) = &widget.grant else {
        bail!("not_enabled: widget {widget_id} was never enabled; only the user enables a version")
    };
    if widget.state == State::Active {
        return Ok(false);
    }
    let (_, spec) = checked(db, widget_id, grant.version)?;
    if spec.is_quota() {
        if let Err(Failure::AccountChanged) = quota_source::show(db, &keys.routing(), &grant.account)? {
            return Err(refusal(Failure::AccountChanged, format!(
                "an account widget {widget_id} was enabled for is gone or another account now; the user enables it again")));
        }
        let granted = Authorization { version: grant.version, hash: &grant.hash, targets: &grant.targets, account: &grant.account };
        return store::resume(db, widget_id, &granted);
    }
    let now = offer(db, keys, widget_id, grant.version)?;
    if now.account != grant.account {
        return Err(changed(widget_id, grant, &now.account));
    }
    store::resume(db, widget_id, &now.authorization())
}

/// What a trial reads, checked before its first request.
pub(crate) struct Tried {
    pub(crate) spec: Spec,
    pub(crate) chain: Chain,
    /// For a spec 2 version, the offer the page named, as it stands now: a
    /// trial of it that reads every step gives an ID that enables it.
    pub(crate) scope: Option<Scope>,
    /// For a version with a transform, what is checked of its code once
    /// transforms may run.
    pub(crate) confirm: Option<Confirm>,
}

/// The user's trial of a version, checked before anything is resolved or
/// sent (`asked`), its reads then planned with the keys as they are. A usage
/// widget is refused (`source_refused`): it sends no request, and its trial
/// reads the quota reader once `asked` has checked it. Its answers go back
/// to the user alone and are kept nowhere.
pub(crate) fn trial(db: &rusqlite::Connection, keys: &Keys, widget_id: &str, version: i64, asked: Option<&Value>) -> Result<Tried> {
    let (spec, scope, confirm) = self::asked(db, keys, widget_id, version, asked)?;
    let list = choices::of(db, widget_id, &spec)?;
    Ok(Tried { chain: planned_with(keys, &spec, list.as_ref())?, spec, scope, confirm })
}

/// The version a trial reads and, for spec 2, the offer it may read under:
/// `asked`, the trial's body, names the offer the page shows, which must be
/// the offer now (design r2 §5.2, steps 1–3). For a version with a
/// transform, what is checked of its code once transforms may run (steps
/// 4–5, schedule.rs); a page confirming code for a version with none names
/// another offer.
pub(crate) fn asked(db: &rusqlite::Connection, keys: &Keys, widget_id: &str, version: i64, asked: Option<&Value>)
    -> Result<(Spec, Option<Scope>, Option<Confirm>)> {
    let (_, spec) = checked(db, widget_id, version)?;
    if spec.spec < 2 {
        return Ok((spec, None, None));
    }
    let asked = match asked {
        None | Some(Value::Null) => Asked::default(),
        Some(body) => Asked::deserialize(body).map_err(|_| anyhow::anyhow!(
            "invalid_input: a trial names the offer it shows: {{hash, targets, account, flowDigest, runCode}}"))?,
    };
    let (Some(hash), Some(targets), Some(account), Some(flow)) = (&asked.hash, &asked.targets, &asked.account, &asked.flow_digest)
    else {
        bail!("needs_newer_page: version {version} of widget {widget_id} is spec 2; this page cannot show all it reads, so it \
               cannot try it. Reload Home");
    };
    let (offer, _) = offered(db, keys, widget_id, version)?;
    let named = *hash == offer.hash && *targets == offer.targets && *account == offer.account && *flow == offer.flow_digest;
    if !named || (spec.transform.is_none() && asked.run_code.is_some()) {
        return Err(offer_changed(offer, widget_id, "the page showed"));
    }
    // The list the user chooses: one item at least, sent only for the use it was, or is now, confirmed for.
    let list = offer.choices.as_ref().and_then(Value::as_object).and_then(|all| all.values().next()).map(|list| {
        (list["items"].as_array().is_some_and(|items| !items.is_empty()), list["confirmed"] == json!(true),
            list["complete"] == json!(true), list["use"].as_str().unwrap_or_default().to_owned())
    });
    match (list, asked.send_choices.as_ref()) {
        (None, Some(_)) => return Err(offer_changed(offer, widget_id, "the page showed")),
        (Some((.., used_for)), Some(send)) if send.used_for != used_for => return Err(offer_changed(offer, widget_id, "the page showed")),
        (Some((false, ..)), _) => bail!("{}: version {version} of widget {widget_id} reads the list the user chooses, which is empty: \
            pick a first place in its trial; nothing was sent", choices::EMPTY),
        (Some((true, _, false, _)), _) => bail!("choices_incomplete: version {version} of widget {widget_id} sends a number of each place \
            that its places were not picked with; remove them and add them again; nothing was sent"),
        (Some((true, false, true, _)), None) => bail!("choices_not_confirmed: version {version} of widget {widget_id} sends the list's \
            places otherwise than they were confirmed for; its trial sends them only as the user confirms that use (sendChoices.use)"),
        _ => {}
    }
    let scope = offer.scope(widget_id);
    let confirm = spec.transform.is_some()
        .then(|| Confirm { offer: Box::new(offer), sha256: asked.run_code.map(|code| code.sha256) });
    Ok((spec, Some(scope), confirm))
}

/// A run's reads of an active widget, under its grant: refused when a key is
/// missing, bound elsewhere, or not the one the widget was enabled with.
pub(crate) fn refresh(db: &rusqlite::Connection, keys: &Keys, widget: &Widget) -> Result<Chain> {
    refresh_with(db, keys, widget, None)
}

/// A run's reads under its grant (`refresh`), with the list the user chose
/// as kept, or, for a place being added, as `items` would make it
/// (choices.rs `add`). Refused when the list was confirmed for another use.
pub(crate) fn refresh_with(db: &rusqlite::Connection, keys: &Keys, widget: &Widget, items: Option<&[Item]>) -> Result<Chain> {
    ensure!(widget.state == State::Active, "not_active: widget {} is not running", widget.id);
    let grant = widget.grant.as_ref().with_context(|| format!("not_enabled: widget {} has no grant", widget.id))?;
    let (_, spec) = checked(db, &widget.id, grant.version)?;
    let mut list = choices::of(db, &widget.id, &spec)?;
    if let Some((name, kept)) = &mut list {
        if !kept.items.is_empty() && kept.used_for != choices::use_of(&spec, name)? {
            return Err(refusal(Failure::SourceRefused, format!("widget {}'s list was confirmed for another version's use", widget.id)));
        }
        if let Some(items) = items {
            kept.items = items.to_vec();
        }
        if !choices::complete(&spec.choices[name.as_str()], &kept.items) {
            return Err(refusal(Failure::SourceRefused, format!("widget {}'s places lack a number its version sends", widget.id)));
        }
    }
    let chain = planned_with(keys, &spec, list.as_ref())?;
    if chain.account != grant.account {
        return Err(changed(&widget.id, grant, &chain.account));
    }
    if chain.targets != grant.targets {
        return Err(refusal(Failure::DestinationRefused, format!("widget {} would reach other hosts than its grant", widget.id)));
    }
    Ok(chain)
}

/// A definition's reads with the keys they send, checked: each step is
/// planned again as the values before it are kept (`plan`). No Debug: it
/// holds keys.
pub(crate) struct Chain {
    pub(crate) reads: Vec<chain::Read>,
    inputs: Inputs,
    /// As `Offer::account`.
    pub(crate) account: String,
    targets: Vec<String>,
    keys: BTreeMap<String, Key>,
    /// Spec 2: bounded by the user's run limits (limits.rs `RunLimits`).
    pub(crate) chained: bool,
    /// The list the user chose that it reads with, as it was read (choices.rs).
    pub(crate) chosen: Option<Chosen>,
}

impl Chain {
    /// The hosts it reaches, as a grant names them.
    #[cfg(test)]
    pub(crate) fn targets(&self) -> Vec<String> {
        self.targets.clone()
    }

    /// What redacts every key of the chain: what a transform returns, and a
    /// trial's detail of it, are redacted with each, whatever step sent it.
    pub(crate) fn redactor(&self) -> Redactor {
        Redactor::of(self.keys.values().map(|key| &key.value))
    }

    /// Read `step`'s request, with the values `kept` before it and the keys
    /// checked when the chain was planned: refused as any read is (fetch.rs
    /// `plan`), and when its URL would take a value it may not
    /// (chain.rs `Template::url`).
    pub(crate) fn plan(&self, step: usize, kept: &Values) -> Result<Plan, Fault> {
        let read = &self.reads[step];
        let url = read.template.url(&self.inputs, kept)?;
        fetch::plan(&read.at(url), &self.keys).map_err(Fault::Read)
    }

    /// The requests of the steps whose URL takes no kept value: what it
    /// sends whatever the steps before keep.
    pub(crate) fn fixed_requests(&self) -> Vec<String> {
        (0..self.reads.len()).filter(|step| !self.reads[*step].takes_kept())
            .filter_map(|step| self.plan(step, &Values::new()).ok()).map(|plan| plan.dedup).collect()
    }

    /// Its first read, as a test sends it.
    #[cfg(test)]
    pub(crate) fn first(&self) -> Plan {
        self.plan(0, &Values::new()).expect("a first read that takes no kept value")
    }
}

/// A stored version, checked as a draft is checked today.
fn checked(db: &rusqlite::Connection, widget_id: &str, version: i64) -> Result<(Version, Spec)> {
    let stored = store::version(db, widget_id, version)?
        .with_context(|| format!("not_found: widget {widget_id} has no version {version}"))?;
    let spec = spec::parse(&stored.spec)?;
    Ok((stored, spec))
}

/// The reads of a definition with the keys as they are now, each checked as
/// it will be sent, with `0` for each value a URL takes; a refusal names the
/// slots, never a key.
fn planned(keys: &Keys, spec: &Spec) -> Result<Chain> {
    planned_with(keys, spec, None)
}

/// `planned`, the source taking the numbers of `list`, the list the user
/// chose, as named (choices.rs `values`).
fn planned_with(keys: &Keys, spec: &Spec, list: Option<&(String, List)>) -> Result<Chain> {
    if spec.is_quota() {
        return Err(refusal(Failure::SourceRefused, "a usage widget sends no request: it shows the quota reader's readings"));
    }
    let needs = spec.needs()?;
    let reads = chain::reads(spec)?;
    let found = keys.get(&needs.slots)?;
    let missing: Vec<&str> = needs.slots.iter().filter(|slot| !found.contains_key(*slot)).map(String::as_str).collect();
    if !missing.is_empty() {
        return Err(refusal(Failure::SecretMissing, format!("no key in slot {}; the user sets it", missing.join(", "))));
    }
    for read in &reads {
        let elsewhere: BTreeSet<String> = read.slots().into_iter().filter(|slot| found[slot].host != read.host()).collect();
        if !elsewhere.is_empty() {
            return Err(refusal(Failure::SecretHostMismatch, format!("the key in slot {} is bound to another host than {}; it is \
                never sent there", elsewhere.into_iter().collect::<Vec<_>>().join(", "), read.host())));
        }
        fetch::plan(&read.at(read.template.sample()), &found)
            .map_err(|failure| refusal(failure, "the read was refused before it was sent"))?;
    }
    // Ordered as fetch.rs `plan` orders it, so a grant of spec 1 is the account it always was.
    let mut account: Vec<String> = found.iter().map(|(slot, key)| format!("{slot}@{}", key.key_version)).collect();
    account.sort();
    let account = account.join(",");
    let mut inputs = chain::inputs(spec);
    let chosen = list.map(|(name, kept)| {
        inputs.extend(choices::values(name, &spec.choices[name], &kept.items));
        Chosen { name: name.clone(), ids: kept.items.iter().map(|item| item.id.clone()).collect(), revision: kept.revision }
    });
    Ok(Chain { reads, inputs, account, targets: needs.hosts, keys: found, chained: spec.spec >= 2, chosen })
}

fn changed(widget_id: &str, grant: &Grant, now: &str) -> anyhow::Error {
    let then: BTreeSet<&str> = grant.account.split(',').filter(|part| !part.is_empty()).collect();
    let now: BTreeSet<&str> = now.split(',').filter(|part| !part.is_empty()).collect();
    let slots: BTreeSet<&str> = then.symmetric_difference(&now).filter_map(|part| part.split('@').next()).collect();
    refusal(Failure::SecretChanged, format!(
        "the key in slot {} is not the one widget {widget_id} was enabled with; the user enables it again to use this key",
        slots.into_iter().collect::<Vec<_>>().join(", ")))
}

/// A failure as an error whose text starts with its code; the failure
/// itself stays readable (`downcast_ref::<Failure>`).
fn refusal(failure: Failure, detail: impl std::fmt::Display) -> anyhow::Error {
    let code = failure.code();
    anyhow::Error::new(failure).context(format!("{code}: {detail}"))
}
