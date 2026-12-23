//! Home widgets' keys (YN-296 slice 1b, lead decision 15581 §2–3): one file
//! of the Workspace folder, `secrets/widget-keys.json`, beside the routing
//! keys and kept the same way (routing_keys/mod.rs): mode 0600 in a 0700
//! folder owned by Core's user, created with those permissions, replaced
//! atomically, never followed through a link, and refused with the reason
//! when another user owns it or others may access it.
//!
//! - A key lives in a slot the user names, bound to the one host it may be
//!   sent to. A definition names the slot (spec.rs `secretHeaders`); a read
//!   sends the key only to that host (fetch.rs), and refuses before sending
//!   anything when the hosts differ.
//! - Each time a slot's key is set it gets a new key version, a random
//!   token: a grant names the slots and the versions it was given with
//!   (authorize.rs), so a key changed, removed or entered again (in a
//!   restored Workspace too) never carries an earlier grant on.
//! - Nothing reads a key back: the listing has slots, hosts, versions and
//!   times. A key goes into no definition, grant, run, snapshot, history,
//!   error text or backup (workspace_backup::EXCLUDED holds `secrets`), and
//!   what a source answers has every key it was sent replaced by
//!   `[redacted]` before anything keeps or shows it (`Redactor`): in text,
//!   in an object's key, and as a JSON number when the key is one.
use super::{address, spec};
use crate::routing_keys::Secret;
use anyhow::{bail, ensure, Context, Result};
use axum::http::HeaderValue;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Mutex,
};

pub(crate) const FILE: &str = "widget-keys.json";
const VERSION: u32 = 1;
/// A key shorter than this would be redacted out of ordinary answers.
pub(crate) const MIN_VALUE: usize = 8;
const MAX_VALUE: usize = 4096;
const NOFOLLOW: i32 = rustix::fs::OFlags::NOFOLLOW.bits() as i32;
/// One read-modify-write of the file at a time in this Core.
static WRITE: Mutex<()> = Mutex::new(());
pub(crate) const REDACTED: &str = "[redacted]";

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Contents {
    version: u32,
    #[serde(default)]
    slots: BTreeMap<String, Stored>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    host: String,
    value: String,
    key_version: String,
    set_at: String,
}

/// A slot as anything but a read sees it: never its key.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SlotView {
    pub(crate) slot: String,
    pub(crate) host: String,
    pub(crate) key_version: String,
    pub(crate) set_at: String,
}

/// A slot's key, for the one read that sends it.
pub(crate) struct Key {
    pub(crate) host: String,
    pub(crate) key_version: String,
    pub(crate) value: Secret,
}

impl std::fmt::Debug for Key {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Key").field("host", &self.host).field("key_version", &self.key_version).field("value", &self.value).finish()
    }
}

/// The widget key file of one Workspace folder.
pub(crate) struct Keys {
    dir: PathBuf,
    data_dir: PathBuf,
}

impl Keys {
    pub(crate) fn of(data_dir: &Path) -> Self {
        Self { dir: data_dir.join(crate::routing_keys::DIR), data_dir: data_dir.to_path_buf() }
    }

    /// The routing key file beside it (routing_keys.rs): the DeepSeek keys a
    /// usage widget shows the balance of, by id and when each was set. A
    /// usage widget reads no key's value.
    pub(crate) fn routing(&self) -> crate::routing_keys::Store {
        crate::routing_keys::Store::of(&self.data_dir)
    }

    fn path(&self) -> PathBuf {
        self.dir.join(FILE)
    }

    /// Every slot, without keys.
    pub(crate) fn list(&self) -> Result<Vec<SlotView>> {
        Ok(self.read()?.slots.iter().map(|(slot, stored)| view(slot, stored)).collect())
    }

    /// Keeps `value` in `slot`, bound to `host`, with a new key version.
    pub(crate) fn put(&self, slot: &str, host: &str, value: Secret) -> Result<SlotView> {
        spec::slot_name(slot)?;
        let host = address::host(host)?.authority();
        let value = checked(value)?;
        self.change(|contents| {
            let stored = Stored { host, value, key_version: uuid::Uuid::new_v4().simple().to_string()[..16].into(), set_at: crate::model::now() };
            let shown = view(slot, &stored);
            contents.slots.insert(slot.into(), stored);
            Ok(shown)
        })
    }

    /// Forgets a slot's key; whether there was one.
    pub(crate) fn remove(&self, slot: &str) -> Result<bool> {
        spec::slot_name(slot)?;
        self.change(|contents| Ok(contents.slots.remove(slot).is_some()))
    }

    /// The keys of `slots` that are set, for one read.
    pub(crate) fn get(&self, slots: &BTreeSet<String>) -> Result<BTreeMap<String, Key>> {
        let mut contents = self.read()?;
        Ok(slots.iter().filter_map(|slot| contents.slots.remove(slot).map(|stored| (slot.clone(), Key {
            host: stored.host, key_version: stored.key_version, value: Secret::new(stored.value),
        }))).collect())
    }

    /// Runs `check` while no key of this Core is set or removed: a change
    /// (`put`, `remove`) waits for it, so what `check` reads of the keys
    /// (`get`) holds until it returns, and a change made before it is what
    /// it reads. Lock order: a caller holding the database writer takes this
    /// after it (schedule.rs, a run's write); a change never takes the
    /// database, and `check` takes no key change.
    pub(crate) fn steady<T>(&self, check: impl FnOnce(&Self) -> T) -> T {
        let _held = WRITE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        check(self)
    }

    fn change<T>(&self, apply: impl FnOnce(&mut Contents) -> Result<T>) -> Result<T> {
        let _held = WRITE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut contents = self.read()?;
        let answer = apply(&mut contents)?;
        contents.version = VERSION;
        self.write(&contents)?;
        Ok(answer)
    }

    fn read(&self) -> Result<Contents> {
        if !checked_dir(&self.dir)? {
            return Ok(Contents::default());
        }
        let path = self.path();
        let mut file = match OpenOptions::new().read(true).custom_flags(NOFOLLOW).open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Contents::default()),
            Err(error) if error.raw_os_error() == Some(rustix::io::Errno::LOOP.raw_os_error()) => {
                bail!("The widget key file {} is a link: Core will not use it", path.display())
            }
            Err(error) => return Err(error).with_context(|| format!("Cannot read the widget key file {}", path.display())),
        };
        let meta = file.metadata().with_context(|| format!("Cannot read the widget key file {}", path.display()))?;
        ensure!(meta.is_file(), "The widget key file {} is not a regular file: Core will not use it", path.display());
        let uid = rustix::process::geteuid().as_raw();
        ensure!(meta.uid() == uid,
            "The widget key file {} belongs to user {}, not to Core's user {uid}: Core will not use it", path.display(), meta.uid());
        ensure!(meta.mode() & 0o077 == 0,
            "The widget key file {} can be read or changed by other users (mode {:o}): Core will not use it until it is 0600",
            path.display(), meta.mode() & 0o777);
        let mut text = String::new();
        file.read_to_string(&mut text).with_context(|| format!("Cannot read the widget key file {}", path.display()))?;
        // serde's message could quote a key: say only where it broke.
        let contents: Contents = serde_json::from_str(&text).map_err(|error| {
            anyhow::anyhow!("The widget key file {} is not readable (line {}, column {})", path.display(), error.line(), error.column())
        })?;
        ensure!(contents.version <= VERSION,
            "The widget key file {} is from a later Core (version {}): this one does not change it", path.display(), contents.version);
        Ok(contents)
    }

    /// A new file beside the old one, 0600 from its creation, renamed over.
    fn write(&self, contents: &Contents) -> Result<()> {
        if !checked_dir(&self.dir)? {
            fs::DirBuilder::new().mode(0o700).create(&self.dir).with_context(|| format!("Cannot create {}", self.dir.display()))?;
            fs::set_permissions(&self.dir, fs::Permissions::from_mode(0o700))
                .with_context(|| format!("Cannot set {} to 0700", self.dir.display()))?;
        }
        let path = self.path();
        let temp = self.dir.join(format!(".{FILE}.{}", uuid::Uuid::new_v4()));
        let result = (|| -> Result<()> {
            let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).custom_flags(NOFOLLOW).open(&temp)?;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
            file.write_all(&serde_json::to_vec_pretty(contents)?)?;
            file.sync_all()?;
            fs::rename(&temp, &path)?;
            File::open(&self.dir)?.sync_all()?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result.with_context(|| format!("Cannot write the widget key file {}", path.display()))
    }
}

/// Whether the folder is there; refused when it is a link or not a folder,
/// another user owns it, or others may write into it.
fn checked_dir(dir: &Path) -> Result<bool> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            ensure!(meta.is_dir(), "{} is not a folder (or is a link): Core will not keep widget keys there", dir.display());
            ensure!(meta.uid() == rustix::process::geteuid().as_raw(),
                "{} belongs to another user: Core will not keep widget keys there", dir.display());
            ensure!(meta.mode() & 0o022 == 0,
                "{} can be written by other users (mode {:o}): Core will not keep widget keys there; make it 0700",
                dir.display(), meta.mode() & 0o777);
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).with_context(|| format!("Cannot read {}", dir.display())),
    }
}

fn view(slot: &str, stored: &Stored) -> SlotView {
    SlotView { slot: slot.into(), host: stored.host.clone(), key_version: stored.key_version.clone(), set_at: stored.set_at.clone() }
}

/// A key goes whole into one request header: visible ASCII and spaces, no
/// line break, long enough that redacting it never blanks ordinary text.
fn checked(value: Secret) -> Result<String> {
    let text = value.expose().trim();
    ensure!(text.len() >= MIN_VALUE, "secret_value: a key is at least {MIN_VALUE} characters");
    ensure!(text.len() <= MAX_VALUE, "secret_value: a key is at most {MAX_VALUE} bytes");
    ensure!(!text.chars().any(char::is_control) && HeaderValue::from_str(text).is_ok(),
        "secret_value: a key is visible ASCII and spaces, as an HTTP header carries it");
    Ok(text.to_string())
}

/// Replaces every key a read sent, and each long word of one (the token
/// after `Bearer `), wherever an answer repeats it: inside any string or
/// object key, and as a whole JSON number when the key is written as one (a
/// key of digits echoed as `73019284656121` or `73019284656121.0`). The
/// replacement is the string `[redacted]`, so a value that was a key is no
/// number any more: no metric or history value can be read from it. Other
/// numbers and types stay as they are.
pub(crate) struct Redactor {
    needles: Vec<String>,
    /// The needles that read as a JSON number.
    numbers: Vec<serde_json::Number>,
}

impl Redactor {
    pub(crate) fn of<'a>(keys: impl IntoIterator<Item = &'a Secret>) -> Self {
        let mut needles = Vec::new();
        for key in keys {
            let value = key.expose();
            needles.push(value.to_string());
            needles.extend(value.split_whitespace().filter(|word| word.len() >= MIN_VALUE).map(str::to_string));
        }
        needles.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        needles.dedup();
        let numbers = needles.iter().filter_map(|needle| match serde_json::from_str::<Value>(needle) {
            Ok(Value::Number(number)) => Some(number),
            _ => None,
        }).collect();
        Self { needles, numbers }
    }

    /// Whether `number` is a key written as a number: the same number, or the
    /// same value as a float (past 2^53 that can also be a neighbour, which
    /// is redacted with it).
    fn is_key(&self, number: &serde_json::Number) -> bool {
        self.numbers.iter().any(|key| key == number
            || matches!((key.as_f64(), number.as_f64()), (Some(a), Some(b)) if a == b))
    }

    pub(crate) fn text(&self, text: &str) -> String {
        let mut out = text.to_string();
        for needle in &self.needles {
            if out.contains(needle.as_str()) {
                out = out.replace(needle.as_str(), REDACTED);
            }
        }
        out
    }

    /// Every string and object key of `value`, redacted in place.
    pub(crate) fn json(&self, value: &mut Value) {
        if self.needles.is_empty() {
            return;
        }
        match value {
            Value::String(text) => *text = self.text(text),
            Value::Number(number) if self.is_key(number) => *value = Value::String(REDACTED.into()),
            Value::Array(items) => items.iter_mut().for_each(|item| self.json(item)),
            Value::Object(map) => {
                let entries = std::mem::take(map);
                for (key, mut item) in entries {
                    self.json(&mut item);
                    map.insert(self.text(&key), item);
                }
            }
            _ => {}
        }
    }
}
