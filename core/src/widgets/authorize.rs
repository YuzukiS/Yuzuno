//! What the user authorizes, and the check before every step that reads
//! (YN-296 slice 1b, lead decision 15581 §2–3).
//!
//! - **A draft reads nothing.** `draft` and `redraft` check a definition
//!   (spec.rs) and keep it as a new version; an Agent may do only this, with
//!   its tool `widget_draft` (tools.rs), which checks it the same way.
//! - **The user enables exactly what they were offered.** `offer` says what a
//!   version would reach today: its digest, its host, and each key slot with
//!   the version of the key in it (the account). `enable` takes the offer
//!   back as the user approved it and refuses (`offer_changed`) when any of
//!   it is no longer so, for example a key set again since.
//! - **Resuming never widens a grant.** `resume` checks the version's read
//!   again with the keys as they are now, and resumes only when that is the
//!   grant exactly; a key missing, bound elsewhere or set again since leaves
//!   the widget paused, and the user enables it again, choosing it. A key
//!   set again resumes nothing by itself, here or in any other widget.
//! - **Every read is checked the same way.** `trial` (the user's one read of
//!   a version, kept nowhere), `offer`, `resume` and `refresh` (a run under
//!   the grant) all plan their read through fetch.rs `plan`; `refresh` also
//!   refuses a key other than the grant's (`secret_changed`).
//!
//! - **A usage widget's account is its accounts** (quota_source.rs, PR2):
//!   its offer names every account in the scopes it shows, and resuming
//!   checks that each account granted is still that account; one added since
//!   is not part of the grant and does not stop a resume.
//!
//! Trial, enable, resume and refresh are the user's and Core's alone: the
//! routes that reach them refuse an Agent's credential (routes.rs), the
//! scheduler is Core's (schedule.rs), and no MCP tool calls them.
use super::{
    fetch::{self, Failure, Plan},
    quota_source::{self, AccountView},
    secrets::{Keys, SlotView},
    spec::{self, Spec},
    store::{self, Authorization, Grant, State, Version, Widget},
};
use anyhow::{bail, ensure, Context as _, Result};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeSet;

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
    /// For a usage widget, the reader's reads of each account a day while it is on.
    pub(crate) requests_per_day: u32,
}

impl Offer {
    pub(crate) fn authorization(&self) -> Authorization<'_> {
        Authorization { version: self.version, hash: &self.hash, targets: &self.targets, account: &self.account }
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
    let (version, spec) = checked(db, widget_id, version)?;
    if spec.is_quota() {
        let offered = quota_source::offer(db, &keys.routing(), &spec)?;
        return Ok(Offer {
            version: version.version,
            hash: version.hash,
            targets: offered.targets,
            account: offered.account,
            slots: Vec::new(),
            accounts: offered.accounts,
            requests_per_day: quota_source::READS_PER_DAY,
        });
    }
    let plan = planned(keys, &spec)?;
    let needs = spec.needs()?;
    let slots = keys.list()?.into_iter().filter(|slot| needs.slots.contains(&slot.slot)).collect();
    Ok(Offer {
        version: version.version,
        hash: version.hash,
        targets: plan.targets(),
        account: plan.account,
        slots,
        accounts: Vec::new(),
        requests_per_day: needs.requests_per_day,
    })
}

/// The user enables a version as they were offered it: refused unless the
/// offer stands as it was (`hash_mismatch`, `offer_changed`).
pub(crate) fn enable(db: &rusqlite::Connection, keys: &Keys, widget_id: &str, approved: &Authorization) -> Result<Grant> {
    let offer = offer(db, keys, widget_id, approved.version)?;
    ensure!(offer.hash == approved.hash,
        "hash_mismatch: version {} of widget {widget_id} is not the definition the user was shown", approved.version);
    ensure!(offer.targets == approved.targets && offer.account == approved.account,
        "offer_changed: version {} of widget {widget_id} would now reach other hosts or keys than the user was shown; offer it again",
        approved.version);
    store::enable(db, widget_id, approved)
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

/// The user's trial of a version: the read it would make, planned with the
/// keys as they are. Its answer goes back to the user alone and is kept
/// nowhere.
pub(crate) fn trial(db: &rusqlite::Connection, keys: &Keys, widget_id: &str, version: i64) -> Result<Plan> {
    let (_, spec) = checked(db, widget_id, version)?;
    planned(keys, &spec)
}

/// A run's read of an active widget, under its grant: refused when a key is
/// missing, bound elsewhere, or not the one the widget was enabled with.
pub(crate) fn refresh(db: &rusqlite::Connection, keys: &Keys, widget: &Widget) -> Result<Plan> {
    ensure!(widget.state == State::Active, "not_active: widget {} is not running", widget.id);
    let grant = widget.grant.as_ref().with_context(|| format!("not_enabled: widget {} has no grant", widget.id))?;
    let (_, spec) = checked(db, &widget.id, grant.version)?;
    let plan = planned(keys, &spec)?;
    if plan.account != grant.account {
        return Err(changed(&widget.id, grant, &plan.account));
    }
    if plan.targets() != grant.targets {
        return Err(refusal(Failure::DestinationRefused, format!("widget {} would reach other hosts than its grant", widget.id)));
    }
    Ok(plan)
}

/// A stored version, checked as a draft is checked today.
fn checked(db: &rusqlite::Connection, widget_id: &str, version: i64) -> Result<(Version, Spec)> {
    let stored = store::version(db, widget_id, version)?
        .with_context(|| format!("not_found: widget {widget_id} has no version {version}"))?;
    let spec = spec::parse(&stored.spec)?;
    Ok((stored, spec))
}

/// The read of a definition with the keys as they are now; a refusal names
/// the slots, never a key.
fn planned(keys: &Keys, spec: &Spec) -> Result<Plan> {
    if spec.is_quota() {
        return Err(refusal(Failure::SourceRefused, "a usage widget sends no request: it shows the quota reader's readings"));
    }
    let needs = spec.needs()?;
    let found = keys.get(&needs.slots)?;
    let missing: Vec<&str> = needs.slots.iter().filter(|slot| !found.contains_key(*slot)).map(String::as_str).collect();
    if !missing.is_empty() {
        return Err(refusal(Failure::SecretMissing, format!("no key in slot {}; the user sets it", missing.join(", "))));
    }
    let elsewhere: Vec<&str> = found.iter().filter(|(_, key)| key.host != needs.host).map(|(slot, _)| slot.as_str()).collect();
    if !elsewhere.is_empty() {
        return Err(refusal(Failure::SecretHostMismatch,
            format!("the key in slot {} is bound to another host than {}; it is never sent there", elsewhere.join(", "), needs.host)));
    }
    fetch::plan(&spec.source, &found).map_err(|failure| refusal(failure, "the read was refused before it was sent"))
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
