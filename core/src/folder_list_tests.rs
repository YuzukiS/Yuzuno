//! The folders Browse… lists beside New agent's working folder (YN-284):
//! on the Core host, read in this process, and on an SSH machine, by
//! remote_helper.py's `folders` action, which is run here with this host's
//! python3 as the machine's SSH account would run it, on the same folders,
//! and must answer as Core does. The route is the user's page's only: an
//! Agent's credential is refused. Synthetic folders in temporary directories
//! only; an SSH machine that can't be reached is a stand-in (remote.rs).
use super::*;
use crate::{remote::RemoteMachine, server, workspace::Workspace};
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    io::Write,
    os::unix::fs::{symlink, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use tower::ServiceExt;

const HELPER: &str = include_str!("remote_helper.py");

/// A folder tree: `root` (resolved, as the machine names it) and a home
/// folder in it.
struct Tree {
    _dir: tempfile::TempDir,
    root: PathBuf,
    home: PathBuf,
}

impl Tree {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let home = root.join("home");
        fs::create_dir_all(home.join("proj")).unwrap();
        Tree {
            _dir: dir,
            root,
            home,
        }
    }
    fn at(&self, rel: &str) -> String {
        self.root.join(rel).to_str().unwrap().to_owned()
    }
    fn dir(&self, rel: &str) {
        fs::create_dir_all(self.root.join(rel)).unwrap();
    }
    fn local(&self, ask: &Ask) -> Result<Listed, Refusal> {
        check(ask)?;
        local(ask, Some(&self.home))
    }
    /// remote_helper.py's answer, run as an SSH machine runs it, with this
    /// tree's home as the account's home.
    fn helper(&self, ask: &Ask) -> Result<Listed, Refusal> {
        check(ask)?;
        helper_answer(&self.helper_bytes(ask))
    }
    fn helper_bytes(&self, ask: &Ask) -> Vec<u8> {
        let mut child = Command::new("python3")
            .args(["-c", HELPER])
            .env("HOME", &self.home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(&helper_request(ask)).unwrap())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    }
    /// Core's answer and the helper's, which must be the same.
    fn both(&self, ask: &Ask) -> Result<Listed, Refusal> {
        let here = self.local(ask);
        let there = self.helper(ask);
        match (&here, &there) {
            (Ok(a), Ok(b)) => assert_eq!(a, b, "Core and the helper differ for {ask:?}"),
            (Err(a), Err(b)) => assert_eq!(
                a.code, b.code,
                "Core and the helper refuse {ask:?} differently: {a:?} / {b:?}"
            ),
            _ => panic!("Core and the helper differ for {ask:?}: {here:?} / {there:?}"),
        }
        here
    }
}

fn ask(value: Value) -> Ask {
    serde_json::from_value(value).unwrap()
}

fn names(listed: &Listed) -> Vec<&str> {
    listed
        .entries
        .iter()
        .map(|entry| entry.name.as_str())
        .collect()
}

fn found(names: &[&str]) -> Vec<Found> {
    names
        .iter()
        .map(|name| Found {
            name: (*name).into(),
            link: false,
        })
        .collect()
}

fn order(page: &(Vec<Found>, usize, usize, Option<String>)) -> Vec<&str> {
    page.0.iter().map(|found| found.name.as_str()).collect()
}

/// Whether this process may read anything regardless of its mode (root):
/// then a folder can't be closed to it, and the tests of one are skipped.
fn reads_everything() -> bool {
    rustix::process::geteuid().is_root()
}

/// A folder closed to this account until dropped.
struct Closed(PathBuf);
impl Closed {
    fn new(path: PathBuf) -> Self {
        fs::create_dir_all(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
        Closed(path)
    }
}
impl Drop for Closed {
    fn drop(&mut self) {
        let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
    }
}

// ---- A page: order, counts and where it ends ----

#[test]
fn a_page_sorts_by_name_case_folded_then_by_the_name_and_counts_hidden_ones() {
    let all = found(&[
        "beta", "Alpha", "alpha", ".git", "_x", "Beta", "gamma", ".Cache",
    ]);
    let plain = page(all.clone(), &Cut::default());
    assert_eq!(
        order(&plain),
        ["_x", "Alpha", "alpha", "Beta", "beta", "gamma"]
    );
    assert_eq!(
        (plain.1, plain.2, plain.3.clone()),
        (6, 2, None),
        "total without hidden, hidden counted, the end"
    );
    let hidden = page(
        all,
        &Cut {
            hidden: true,
            ..Cut::default()
        },
    );
    assert_eq!(
        order(&hidden),
        [".Cache", ".git", "_x", "Alpha", "alpha", "Beta", "beta", "gamma"]
    );
    assert_eq!((hidden.1, hidden.2), (8, 2));
}

#[test]
fn a_thousand_two_hundred_and_forty_folders_come_in_pages_of_500_500_and_240() {
    // Out of order, as a folder is read.
    let all: Vec<String> = (0..1240)
        .map(|i| format!("f{:04}", (i * 7) % 1240))
        .collect();
    let all = found(&all.iter().map(String::as_str).collect::<Vec<_>>());
    let first = page(all.clone(), &Cut::default());
    assert_eq!(
        (first.0.len(), first.1, first.3.as_deref()),
        (500, 1240, Some("f0499"))
    );
    let second = page(
        all.clone(),
        &Cut {
            after: first.3.as_deref(),
            ..Cut::default()
        },
    );
    assert_eq!(
        (second.0.len(), second.1, second.3.as_deref()),
        (500, 1240, Some("f0999"))
    );
    assert_eq!(second.0[0].name, "f0500");
    let third = page(
        all.clone(),
        &Cut {
            after: second.3.as_deref(),
            ..Cut::default()
        },
    );
    assert_eq!(
        (third.0.len(), third.1, third.3.as_deref()),
        (240, 1240, None)
    );
    assert_eq!(third.0.last().unwrap().name, "f1239");
    // After the last name, or one past it: an empty page, the end.
    let past = page(
        all,
        &Cut {
            after: Some("zzz"),
            ..Cut::default()
        },
    );
    assert_eq!((past.0.len(), past.1, past.3), (0, 1240, None));
}

#[test]
fn through_a_name_reaches_past_the_first_page_but_not_past_the_byte_budget() {
    let all: Vec<String> = (0..1240).map(|i| format!("f{i:04}")).collect();
    let all = found(&all.iter().map(String::as_str).collect::<Vec<_>>());
    let through = page(
        all.clone(),
        &Cut {
            through: Some("f0731"),
            ..Cut::default()
        },
    );
    assert_eq!(
        (through.0.len(), through.3.as_deref()),
        (732, Some("f0731")),
        "from the start through f0731"
    );
    let within = page(
        all.clone(),
        &Cut {
            through: Some("f0042"),
            ..Cut::default()
        },
    );
    assert_eq!(
        (within.0.len(), within.3.as_deref()),
        (500, Some("f0499")),
        "a name on the first page changes nothing"
    );
    let gone = page(
        all,
        &Cut {
            through: Some("f9999"),
            ..Cut::default()
        },
    );
    assert_eq!(gone.0.len(), 500, "a name that isn't there changes nothing");

    // Names of 250 bytes take 316 each: 622 fit in 192 KiB.
    let long: Vec<String> = (0..800)
        .map(|i| format!("{i:04}{}", "n".repeat(246)))
        .collect();
    let long = found(&long.iter().map(String::as_str).collect::<Vec<_>>());
    assert_eq!(cost(&long[0].name), 252 + ENTRY_EXTRA);
    let plain = page(long.clone(), &Cut::default());
    assert_eq!(plain.0.len(), 500, "the count ends the page first");
    let far = page(
        long.clone(),
        &Cut {
            through: Some(long[700].name.as_str()),
            ..Cut::default()
        },
    );
    assert_eq!(
        far.0.len(),
        PAGE_BYTES / (252 + ENTRY_EXTRA),
        "the budget still ends it"
    );
    assert_eq!(far.3.as_deref(), Some(long[621].name.as_str()));
    let rest = page(
        long.clone(),
        &Cut {
            after: far.3.as_deref(),
            ..Cut::default()
        },
    );
    assert_eq!(
        rest.0[0].name, long[622].name,
        "the next page goes on from there"
    );
}

#[test]
fn a_name_costs_its_json_and_wide_or_escaped_names_end_a_page_sooner() {
    assert_eq!(cost("plain"), 7 + ENTRY_EXTRA);
    assert_eq!(
        cost("say \"hi\"\\"),
        "\"say \\\"hi\\\"\\\\\"".len() + ENTRY_EXTRA
    );
    // 80 CJK characters are 240 bytes: 306 a name, 642 a page.
    let wide: Vec<String> = (0..700)
        .map(|i| format!("{i:03}{}", "文".repeat(79)))
        .collect();
    let wide = found(&wide.iter().map(String::as_str).collect::<Vec<_>>());
    let per = cost(&wide[0].name);
    assert_eq!(per, 3 + 79 * 3 + 2 + ENTRY_EXTRA);
    let mark = format!("650{}", "文".repeat(79));
    let far = page(
        wide,
        &Cut {
            through: Some(mark.as_str()),
            ..Cut::default()
        },
    );
    assert_eq!(far.0.len(), PAGE_BYTES / per);
}

#[test]
fn steps_name_each_folder_from_the_top_and_its_parent() {
    let (parent, crumbs) = steps("/");
    assert_eq!(parent, None);
    assert_eq!(
        crumbs,
        [Crumb {
            name: "/".into(),
            path: "/".into()
        }]
    );
    let (parent, crumbs) = steps("/srv/data/run 1");
    assert_eq!(parent.as_deref(), Some("/srv/data"));
    let paths: Vec<_> = crumbs
        .iter()
        .map(|crumb| (crumb.name.as_str(), crumb.path.as_str()))
        .collect();
    assert_eq!(
        paths,
        [
            ("/", "/"),
            ("srv", "/srv"),
            ("data", "/srv/data"),
            ("run 1", "/srv/data/run 1")
        ]
    );
}

// ---- The request's shape ----

#[test]
fn child_after_and_through_are_single_names_in_a_folder_given_as_a_path() {
    let refused = |value: Value| check(&ask(value)).unwrap_err().code;
    assert_eq!(refused(json!({"path":"/srv","child":"a/b"})), "badName");
    assert_eq!(refused(json!({"path":"/srv","child":".."})), "badName");
    assert_eq!(refused(json!({"path":"/srv","after":"."})), "badName");
    assert_eq!(refused(json!({"path":"/srv","through":""})), "badName");
    assert_eq!(refused(json!({"path":"/srv","child":"a\u{0}b"})), "badName");
    assert_eq!(
        refused(json!({"path":"/srv","child":"n".repeat(MAX_NAME + 1)})),
        "badName"
    );
    assert_eq!(
        refused(json!({"path":"/srv","child":"a","after":"b"})),
        "badRequest"
    );
    assert_eq!(refused(json!({"child":"a"})), "badRequest");
    assert_eq!(refused(json!({"path":"","after":"a"})), "badRequest");
    assert_eq!(
        refused(json!({"path":"/srv","child":"a","fallbacks":[]})),
        "badRequest"
    );
    assert_eq!(
        refused(json!({"fallbacks":["/a","/b","/c","/d","/e"]})),
        "badRequest"
    );
    assert_eq!(refused(json!({"path":"srv"})), "badPath", "a relative path");
    assert_eq!(
        refused(json!({"path":"~user/x"})),
        "badPath",
        "another account's home"
    );
    assert_eq!(refused(json!({"path":"/srv\nx"})), "badPath");
    assert_eq!(refused(json!({"fallbacks":["/ok","relative"]})), "badPath");
    assert_eq!(
        refused(json!({"path":format!("/{}", "p".repeat(MAX_PATH))})),
        "badPath"
    );
    for good in [
        json!({}),
        json!({"fallbacks":[]}),
        json!({"path":"~","fallbacks":["", "~/x"]}),
        json!({"path":"/srv","child":"a b"}),
        json!({"path":"~/x","after":".hidden","hidden":true}),
        json!({"path":"/","through":"usr"}),
    ] {
        assert_eq!(check(&ask(good.clone())), Ok(()), "{good}");
    }
    assert!(
        serde_json::from_value::<Ask>(json!({"path":"/srv","machine":"other"})).is_err(),
        "no other field"
    );
}

#[test]
fn each_refusal_has_its_own_status() {
    for (code, status) in [
        ("denied", 403),
        ("missing", 404),
        ("unknownMachine", 404),
        ("notFolder", 400),
        ("badName", 400),
        ("badPath", 400),
        ("badRequest", 400),
        ("unreachable", 502),
        ("timeout", 504),
        ("failed", 500),
    ] {
        assert_eq!(Refusal::new(code, "").status().as_u16(), status, "{code}");
    }
    assert_eq!(Refusal::code_of("denied"), "denied");
    assert_eq!(
        Refusal::code_of("unknownMachine"),
        "failed",
        "a machine names no machine"
    );
    assert_eq!(Refusal::code_of("rm -rf"), "failed");
}

// ---- A folder on this host, and the same folder through the helper ----

#[test]
fn a_folder_lists_its_subfolders_only_with_links_to_folders_and_hidden_ones_on_request() {
    let tree = Tree::new();
    for rel in ["work/Beta", "work/alpha", "work/.cache", "work/gamma/inner"] {
        tree.dir(rel);
    }
    fs::write(tree.root.join("work/notes.txt"), "synthetic").unwrap();
    symlink(
        tree.root.join("work/alpha"),
        tree.root.join("work/to-alpha"),
    )
    .unwrap();
    symlink(tree.root.join("work/gone"), tree.root.join("work/dangling")).unwrap();
    symlink(
        tree.root.join("work/notes.txt"),
        tree.root.join("work/to-notes"),
    )
    .unwrap();

    let listed = tree.both(&ask(json!({"path": tree.at("work")}))).unwrap();
    assert_eq!(listed.path, tree.at("work"));
    assert_eq!(
        names(&listed),
        ["alpha", "Beta", "gamma", "to-alpha"],
        "no files, dangling links or links to files"
    );
    assert_eq!(
        (listed.total, listed.hidden_count, listed.next.clone()),
        (4, 1, None)
    );
    assert_eq!(listed.home.as_deref(), tree.home.to_str());
    assert!(listed.entries[3].link && !listed.entries[0].link);
    assert!(listed
        .entries
        .iter()
        .all(|entry| entry.readable && !entry.hidden));

    let hidden = tree
        .both(&ask(json!({"path": tree.at("work"), "hidden": true})))
        .unwrap();
    assert_eq!(
        names(&hidden),
        [".cache", "alpha", "Beta", "gamma", "to-alpha"]
    );
    assert_eq!((hidden.total, hidden.hidden_count), (5, 1));
    assert!(hidden.entries[0].hidden);

    // As the page receives it: only what is set, nothing about files.
    let shown = serde_json::to_value(answer("local", hidden)).unwrap();
    assert_eq!(
        shown["entries"],
        json!([{"name":".cache","hidden":true},{"name":"alpha"},{"name":"Beta"},{"name":"gamma"},
        {"name":"to-alpha","link":true}])
    );
    assert_eq!(shown["machineId"], "local");
    assert_eq!(shown["parent"], json!(tree.root.to_str()));
    assert_eq!(
        shown["crumbs"].as_array().unwrap().last().unwrap(),
        &json!({"name":"work","path":tree.at("work")})
    );
    let keys: BTreeSet<&str> = shown
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        BTreeSet::from([
            "machineId",
            "path",
            "parent",
            "home",
            "crumbs",
            "entries",
            "total",
            "hiddenCount",
            "next",
            "readAt"
        ])
    );
}

#[test]
fn a_path_is_resolved_as_the_machine_resolves_it() {
    let tree = Tree::new();
    tree.dir("work/alpha/deep");
    tree.dir("work/Beta");
    symlink(
        tree.root.join("work/alpha"),
        tree.root.join("work/to-alpha"),
    )
    .unwrap();
    fs::write(tree.root.join("work/notes.txt"), "synthetic").unwrap();

    let dots = tree
        .both(&ask(
            json!({"path": format!("{}/../../Beta/.", tree.at("work/alpha/deep"))}),
        ))
        .unwrap();
    assert_eq!(dots.path, tree.at("work/Beta"));
    let link = tree
        .both(&ask(json!({"path": tree.at("work/to-alpha")})))
        .unwrap();
    assert_eq!(
        (link.path.as_str(), names(&link)),
        (tree.at("work/alpha").as_str(), vec!["deep"]),
        "a link is where it leads"
    );
    let child = tree
        .both(&ask(json!({"path": tree.at("work"), "child": "to-alpha"})))
        .unwrap();
    assert_eq!(child.path, tree.at("work/alpha"));
    let home = tree.both(&ask(json!({"path": "~/proj"}))).unwrap();
    assert_eq!(home.path, tree.home.join("proj").to_str().unwrap());
    let up = tree.both(&ask(json!({"path": "~"}))).unwrap();
    assert_eq!(names(&up), ["proj"]);

    assert_eq!(
        tree.both(&ask(json!({"path": tree.at("work/gone")})))
            .unwrap_err()
            .code,
        "missing"
    );
    assert_eq!(
        tree.both(&ask(json!({"path": tree.at("work/notes.txt")})))
            .unwrap_err()
            .code,
        "notFolder"
    );
    assert_eq!(
        tree.both(&ask(json!({"path": tree.at("work/notes.txt/x")})))
            .unwrap_err()
            .code,
        "missing"
    );
    assert_eq!(
        tree.both(&ask(json!({"path": tree.at("work"), "child": "gone"})))
            .unwrap_err()
            .code,
        "missing"
    );
    assert_eq!(
        tree.both(&ask(json!({"path": tree.at("work"), "child": "notes.txt"})))
            .unwrap_err()
            .code,
        "notFolder"
    );
}

#[test]
fn a_folder_this_account_may_not_open_is_marked_and_refused_as_denied() {
    if reads_everything() {
        eprintln!("skipped: this account reads every folder");
        return;
    }
    let tree = Tree::new();
    tree.dir("work/open");
    let _closed = Closed::new(tree.root.join("work/locked"));
    let listed = tree.both(&ask(json!({"path": tree.at("work")}))).unwrap();
    assert_eq!(names(&listed), ["locked", "open"]);
    assert!(!listed.entries[0].readable && listed.entries[1].readable);
    assert_eq!(
        serde_json::to_value(&listed.entries[0]).unwrap(),
        json!({"name":"locked","readable":false})
    );
    let denied = tree
        .both(&ask(json!({"path": tree.at("work"), "child": "locked"})))
        .unwrap_err();
    assert_eq!(
        (denied.code, denied.status()),
        ("denied", StatusCode::FORBIDDEN)
    );
    assert_eq!(
        tree.both(&ask(json!({"path": tree.at("work/locked")})))
            .unwrap_err()
            .code,
        "denied"
    );
    assert_eq!(
        tree.both(&ask(json!({"path": tree.at("work/locked/inner")})))
            .unwrap_err()
            .code,
        "denied"
    );
}

#[test]
fn an_opening_passes_over_what_cannot_be_listed_and_says_why_down_to_the_home_folder() {
    let tree = Tree::new();
    tree.dir("work/project");
    fs::write(tree.root.join("work/notes.txt"), "synthetic").unwrap();
    let closed = (!reads_everything()).then(|| Closed::new(tree.root.join("work/locked")));

    let mut fallbacks = vec![tree.at("work/notes.txt")];
    let mut passed = vec![
        json!({"path": tree.at("work/gone"), "reason": "missing"}),
        json!({"path": tree.at("work/notes.txt"), "reason": "notFolder"}),
    ];
    if closed.is_some() {
        fallbacks.push(tree.at("work/locked"));
        passed.push(json!({"path": tree.at("work/locked"), "reason": "denied"}));
    }
    fallbacks.push("~/proj".into());
    let opened = tree
        .both(&ask(
            json!({"path": tree.at("work/gone"), "fallbacks": fallbacks}),
        ))
        .unwrap();
    assert_eq!(opened.path, tree.home.join("proj").to_str().unwrap());
    assert_eq!(opened.started_from.as_deref(), Some("fallback"));
    assert_eq!(
        serde_json::to_value(&opened.skipped).unwrap(),
        json!(passed)
    );

    let path = tree
        .both(&ask(
            json!({"path": tree.at("work/project"), "fallbacks": ["~/proj"]}),
        ))
        .unwrap();
    assert_eq!(
        (path.path.as_str(), path.started_from.as_deref()),
        (tree.at("work/project").as_str(), Some("path"))
    );
    assert_eq!(path.skipped, Some(vec![]));

    let home = tree
        .both(&ask(
            json!({"path": tree.at("work/gone"), "fallbacks": ["", tree.at("work/notes.txt")]}),
        ))
        .unwrap();
    assert_eq!(
        (home.path.as_str(), home.started_from.as_deref()),
        (tree.home.to_str().unwrap(), Some("home"))
    );
    assert_eq!(
        home.skipped.as_ref().map(Vec::len),
        Some(2),
        "an empty candidate is no candidate"
    );
    let nothing = tree.both(&ask(json!({}))).unwrap();
    assert_eq!(
        (nothing.path.as_str(), nothing.started_from.as_deref()),
        (tree.home.to_str().unwrap(), Some("home"))
    );

    // A folder asked for on its own is refused, not replaced.
    assert_eq!(
        tree.both(&ask(json!({"path": tree.at("work/gone")})))
            .unwrap_err()
            .code,
        "missing"
    );
}

#[test]
fn pages_of_a_large_folder_go_on_by_name_however_it_changes_between_them() {
    let tree = Tree::new();
    for i in 0..1240 {
        tree.dir(&format!("big/f{i:04}"));
    }
    let big = tree.at("big");
    let first = tree.both(&ask(json!({"path": big}))).unwrap();
    assert_eq!(
        (first.entries.len(), first.total, first.next.as_deref()),
        (500, 1240, Some("f0499"))
    );
    let second = tree
        .both(&ask(json!({"path": big, "after": first.next})))
        .unwrap();
    assert_eq!(
        (second.entries.len(), second.next.as_deref()),
        (500, Some("f0999"))
    );
    let third = tree
        .both(&ask(json!({"path": big, "after": second.next})))
        .unwrap();
    assert_eq!((third.entries.len(), third.next.as_deref()), (240, None));
    let all: Vec<&str> = [&first, &second, &third]
        .into_iter()
        .flat_map(names)
        .collect();
    assert_eq!(
        all,
        (0..1240).map(|i| format!("f{i:04}")).collect::<Vec<_>>()
    );

    // Going back up to it: from the start through the folder just left.
    let back = tree
        .both(&ask(json!({"path": big, "through": "f0731"})))
        .unwrap();
    assert_eq!(
        (back.entries.len(), back.next.as_deref()),
        (732, Some("f0731"))
    );

    // Between two pages, folders come and go on either side of the mark.
    let first = tree.both(&ask(json!({"path": big}))).unwrap();
    fs::remove_dir(tree.root.join("big/f0100")).unwrap(); // already listed
    fs::remove_dir(tree.root.join("big/f0499")).unwrap(); // the mark itself
    fs::remove_dir(tree.root.join("big/f0700")).unwrap(); // not listed yet
    tree.dir("big/f0050x"); // before the mark: at the next opening
    tree.dir("big/f0800x"); // after it: on a later page
    let mut later = Vec::new();
    let mut after = first.next.clone();
    while let Some(mark) = after {
        let next = tree
            .both(&ask(json!({"path": big, "after": mark})))
            .unwrap();
        assert_eq!(next.total, 1239);
        later.extend(next.entries.iter().map(|entry| entry.name.clone()));
        after = next.next;
    }
    let earlier: BTreeSet<&str> = names(&first).into_iter().collect();
    assert!(
        later.iter().all(|name| !earlier.contains(name.as_str())),
        "nothing listed twice"
    );
    assert_eq!(
        later.first().map(String::as_str),
        Some("f0500"),
        "the page after a removed mark starts where it would"
    );
    assert!(
        later.iter().any(|name| name == "f0800x")
            && !later.iter().any(|name| name == "f0700" || name == "f0050x")
    );
    let kept: Vec<String> = (500..1240)
        .filter(|i| *i != 700)
        .map(|i| format!("f{i:04}"))
        .collect();
    let mut seen = later.clone();
    seen.retain(|name| name != "f0800x");
    assert_eq!(seen, kept, "every folder there all along is listed once");
}

#[test]
fn long_names_end_a_page_at_the_byte_budget_even_through_a_name() {
    let tree = Tree::new();
    let names_of = |i: usize| format!("{i:04}{}", "n".repeat(246));
    for i in 0..800 {
        tree.dir(&format!("long/{}", names_of(i)));
    }
    let long = tree.at("long");
    let plain = tree.both(&ask(json!({"path": long}))).unwrap();
    assert_eq!(plain.entries.len(), 500);
    let far = tree
        .both(&ask(json!({"path": long, "through": names_of(700)})))
        .unwrap();
    assert_eq!(
        (far.entries.len(), far.next.clone()),
        (622, Some(names_of(621)))
    );
    let rest = tree
        .both(&ask(json!({"path": long, "after": far.next})))
        .unwrap();
    assert_eq!((rest.entries.len(), rest.next.as_deref()), (178, None));
    let bytes: usize = far.entries.iter().map(|entry| cost(&entry.name)).sum();
    assert!(bytes <= PAGE_BYTES);
    let answer = serde_json::to_vec(&answer("local", far)).unwrap();
    assert!(
        answer.len() <= ANSWER_LIMIT,
        "a full page fits a machine's answer: {}",
        answer.len()
    );
}

#[cfg(target_os = "linux")]
#[test]
fn names_that_are_not_utf8_are_counted_and_never_listed() {
    use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
    let tree = Tree::new();
    tree.dir("mixed/plain");
    fs::create_dir(tree.root.join("mixed").join(OsStr::from_bytes(b"bad\xff"))).unwrap();
    fs::create_dir(tree.root.join("mixed").join(OsStr::from_bytes(b".bad\xfe"))).unwrap();
    let listed = tree
        .both(&ask(json!({"path": tree.at("mixed"), "hidden": true})))
        .unwrap();
    assert_eq!(
        (
            names(&listed),
            listed.total,
            listed.hidden_count,
            listed.unreadable_names
        ),
        (vec!["plain"], 1, 0, 2)
    );
    assert_eq!(
        serde_json::to_value(answer("local", listed)).unwrap()["unreadableNames"],
        2
    );
}

// ---- What a machine's helper answers ----

#[test]
fn a_helpers_answer_is_checked_before_it_is_passed_on() {
    let good = json!({"ok":true,"path":"/srv","home":"/home/lab","entries":[{"name":"a"},{"name":".b","hidden":true}],
        "total":2,"hiddenCount":1,"next":null,"unreadableNames":0});
    assert!(helper_answer(good.to_string().as_bytes()).is_ok());
    let refused =
        helper_answer(br#"{"ok":false,"code":"denied","message":"No permission to open /srv"}"#)
            .unwrap_err();
    assert_eq!(
        (refused.code, refused.message.as_str()),
        ("denied", "No permission to open /srv")
    );
    assert_eq!(
        helper_answer(br#"{"ok":false,"code":"other"}"#)
            .unwrap_err()
            .code,
        "failed"
    );
    let broken = |change: &dyn Fn(&mut Value)| {
        let mut value = good.clone();
        change(&mut value);
        helper_answer(value.to_string().as_bytes())
            .unwrap_err()
            .code
    };
    assert_eq!(
        broken(&|v| v["path"] = json!("srv")),
        "failed",
        "a relative path"
    );
    assert_eq!(
        broken(&|v| v["entries"][0]["name"] = json!("a/b")),
        "failed",
        "a path for a name"
    );
    assert_eq!(
        broken(&|v| v["entries"][1]["hidden"] = json!(false)),
        "failed"
    );
    assert_eq!(
        broken(&|v| v["entries"][0]["size"] = json!(4096)),
        "failed",
        "nothing but the fields asked for"
    );
    assert_eq!(broken(&|v| v["total"] = json!(1)), "failed");
    assert_eq!(broken(&|v| v["startedFrom"] = json!("elsewhere")), "failed");
    assert_eq!(
        broken(&|v| v["skipped"] = json!([{"path":"/x","reason":"because"}])),
        "failed"
    );
    assert_eq!(
        broken(&|v| {
            v.as_object_mut().unwrap().remove("ok");
        }),
        "failed"
    );
    assert_eq!(helper_answer(b"not json").unwrap_err().code, "failed");
}

#[test]
fn the_helper_refuses_names_that_are_not_single_names_by_itself_too() {
    let tree = Tree::new();
    tree.dir("work/a");
    for name in ["..", "a/b", ""] {
        let bytes = tree.helper_bytes(&Ask {
            path: Some(tree.at("work")),
            child: Some(name.into()),
            ..Ask::default()
        });
        assert_eq!(
            helper_answer(&bytes).unwrap_err().code,
            "badName",
            "{name:?}"
        );
    }
}

// ---- The route ----

fn lab() -> (tempfile::TempDir, Arc<Workspace>) {
    let tmp = tempfile::tempdir().unwrap();
    let ws = Workspace::new(
        tmp.path().join("data"),
        tmp.path().to_string_lossy().into(),
        "unused".into(),
    )
    .unwrap();
    (tmp, ws)
}

const ORIGIN: &str = "https://core.example-tailnet.ts.net:8444";
const LOGIN: &str = "person@example.com";

async fn call(
    app: &axum::Router,
    uri: &str,
    body: &str,
    phone: bool,
    extra: &[(&str, &str)],
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method("POST").uri(uri);
    builder = if phone {
        builder
            .header("host", "core.example-tailnet.ts.net:8444")
            .header("tailscale-user-login", LOGIN)
            .header("origin", ORIGIN)
    } else {
        builder.header("host", "127.0.0.1:4317")
    };
    builder = builder
        .header("x-yuzuno-client", "desktop")
        .header("content-type", "application/json");
    for (name, value) in extra {
        builder = builder.header(*name, *value);
    }
    let response = app
        .clone()
        .oneshot(builder.body(Body::from(body.to_owned())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))),
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn the_route_lists_this_hosts_folders_for_the_users_page_and_refuses_an_agents_credential() {
    let (_tmp, ws) = lab();
    let tree = Tree::new();
    tree.dir("work/alpha");
    let body = json!({"path": tree.at("work")}).to_string();
    let app = server::router(ws.clone(), ws.data_dir.join("assets"));
    let (status, page) = call(&app, "/api/machines/local/folders", &body, false, &[]).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(
        (
            page["machineId"].clone(),
            page["path"].clone(),
            page["entries"].clone()
        ),
        (
            json!("local"),
            json!(tree.at("work")),
            json!([{"name":"alpha"}])
        )
    );
    let phone = server::remote_router(
        ws.clone(),
        ws.data_dir.join("assets"),
        None,
        server::RemoteEntry::new(ORIGIN, LOGIN).unwrap(),
    );
    let (status, page) = call(&phone, "/api/machines/local/folders", &body, true, &[]).await;
    assert_eq!(status, StatusCode::OK, "the phone entry too: {page}");

    for app in [&app, &phone] {
        let (status, answer) = call(
            app,
            "/api/machines/local/folders",
            &body,
            std::ptr::eq(app, &phone),
            &[("authorization", "Bearer an-agents-token")],
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{answer}");
        assert!(
            answer.to_string().contains("take no Agent credential"),
            "{answer}"
        );
    }

    let refused = |body: &str| {
        let app = app.clone();
        let body = body.to_owned();
        async move { call(&app, "/api/machines/local/folders", &body, false, &[]).await }
    };
    let (status, answer) = refused(&json!({"path": tree.at("work/gone")}).to_string()).await;
    assert_eq!(
        (status, answer["code"].clone()),
        (StatusCode::NOT_FOUND, json!("missing")),
        "{answer}"
    );
    assert!(answer["error"].as_str().unwrap().contains("work/gone"));
    let (status, answer) = refused(&json!({"path": "work"}).to_string()).await;
    assert_eq!(
        (status, answer["code"].clone()),
        (StatusCode::BAD_REQUEST, json!("badPath"))
    );
    let (status, answer) =
        refused(&json!({"path": "/", "target": "user@elsewhere"}).to_string()).await;
    assert_eq!(
        (status, answer["code"].clone()),
        (StatusCode::BAD_REQUEST, json!("badRequest")),
        "{answer}"
    );
    let (status, answer) = refused("{").await;
    assert_eq!(
        (status, answer["code"].clone()),
        (StatusCode::BAD_REQUEST, json!("badRequest"))
    );
    let (status, answer) = call(&app, "/api/machines/nowhere/folders", &body, false, &[]).await;
    assert_eq!(
        (status, answer["code"].clone()),
        (StatusCode::NOT_FOUND, json!("unknownMachine"))
    );
}

/// A registered SSH machine `id` whose helper answers with `answer`; what it
/// was sent, in order.
fn machine(
    ws: &Workspace,
    id: &str,
    answer: impl Fn(&Value) -> anyhow::Result<Value> + Send + Sync + 'static,
) -> Arc<std::sync::Mutex<Vec<Value>>> {
    ws.store
        .add_machine(&RemoteMachine {
            id: id.into(),
            name: "Lab box".into(),
            target: "tester@192.0.2.10".into(),
            ..Default::default()
        })
        .unwrap();
    let sent = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = sent.clone();
    let stand_in = move |request: &Value| {
        seen.lock().unwrap().push(request.clone());
        answer(request)
    };
    crate::remote::STAND_INS.lock().unwrap().push((
        id.into(),
        crate::remote::StandIn {
            answer: Arc::new(stand_in),
            program: "ssh".into(),
        },
    ));
    sent
}

#[tokio::test(flavor = "multi_thread")]
async fn an_ssh_machines_folders_come_from_its_helper_and_its_failures_keep_their_meaning() {
    let (_tmp, ws) = lab();
    let app = server::router(ws.clone(), ws.data_dir.join("assets"));
    let tree = Tree::new();
    tree.dir("work/alpha");
    let helper_tree = Arc::new(tree);
    let run = helper_tree.clone();
    // This host's helper, run as the machine would run it.
    let sent = machine(&ws, "yn284-lab-helper", move |request| {
        let ask: Ask = serde_json::from_value(request["ask"].clone())?;
        Ok(serde_json::from_slice(&run.helper_bytes(&ask))?)
    });
    let body = json!({"path": helper_tree.at("work"), "fallbacks": ["~/proj"]}).to_string();
    let (status, page) = call(
        &app,
        "/api/machines/yn284-lab-helper/folders",
        &body,
        false,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(
        (
            page["machineId"].clone(),
            page["entries"].clone(),
            page["startedFrom"].clone(),
            page["home"].clone()
        ),
        (
            json!("yn284-lab-helper"),
            json!([{"name":"alpha"}]),
            json!("path"),
            json!(helper_tree.home.to_str())
        )
    );
    let request = sent.lock().unwrap()[0].clone();
    assert_eq!(
        request,
        json!({"action":"folders","ask":{"path":helper_tree.at("work"),"fallbacks":["~/proj"],"hidden":false},
        "page":PAGE,"pageBytes":PAGE_BYTES,"entryExtra":ENTRY_EXTRA}),
        "the request and limits, nothing else"
    );
    let (status, answer) = call(
        &app,
        "/api/machines/yn284-lab-helper/folders",
        &json!({"path": helper_tree.at("work/gone")}).to_string(),
        false,
        &[],
    )
    .await;
    assert_eq!(
        (status, answer["code"].clone()),
        (StatusCode::NOT_FOUND, json!("missing")),
        "{answer}"
    );
    let (status, answer) = call(
        &app,
        "/api/machines/yn284-lab-helper/folders",
        &json!({"path": helper_tree.at("work"), "child": "../.."}).to_string(),
        false,
        &[],
    )
    .await;
    assert_eq!(
        (status, answer["code"].clone()),
        (StatusCode::BAD_REQUEST, json!("badName"))
    );
    assert_eq!(
        sent.lock().unwrap().len(),
        2,
        "a request refused here never reaches the machine"
    );

    // As remote.rs says a helper that couldn't run: its words, then ssh's.
    machine(&ws, "yn284-lab-away", |_| {
        Err(anyhow::anyhow!(
            "远程操作失败：ssh: connect to host 192.0.2.10 port 22: No route to host"
        ))
    });
    let (status, answer) = call(
        &app,
        "/api/machines/yn284-lab-away/folders",
        &body,
        false,
        &[],
    )
    .await;
    assert_eq!(
        (status, answer["code"].clone()),
        (StatusCode::BAD_GATEWAY, json!("unreachable")),
        "{answer}"
    );
    assert_eq!(
        answer["error"],
        json!("ssh: connect to host 192.0.2.10 port 22: No route to host"),
        "ssh's own words, without Core's"
    );

    machine(&ws, "yn284-lab-odd", |_| {
        Ok(json!({"ok":true,"path":"relative","entries":[],"total":0,"hiddenCount":0,"next":null}))
    });
    let (status, answer) = call(
        &app,
        "/api/machines/yn284-lab-odd/folders",
        &body,
        false,
        &[],
    )
    .await;
    assert_eq!(
        (status, answer["code"].clone()),
        (StatusCode::INTERNAL_SERVER_ERROR, json!("failed")),
        "{answer}"
    );

    // A helper call that ran out of time ends with tokio's Elapsed, as
    // remote.rs's own 65 s timeout ends one.
    let elapsed = tokio::time::timeout(Duration::ZERO, std::future::pending::<()>())
        .await
        .unwrap_err();
    let elapsed = std::sync::Mutex::new(Some(elapsed));
    machine(&ws, "yn284-lab-slow", move |_| {
        Err(
            anyhow::Error::from(elapsed.lock().unwrap().take().expect("asked once"))
                .context("SSH 操作超时"),
        )
    });
    let (status, answer) = call(
        &app,
        "/api/machines/yn284-lab-slow/folders",
        &body,
        false,
        &[],
    )
    .await;
    assert_eq!(
        (status, answer["code"].clone()),
        (StatusCode::GATEWAY_TIMEOUT, json!("timeout")),
        "{answer}"
    );
}
