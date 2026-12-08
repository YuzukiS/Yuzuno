//! YN-277: the file fence in a Node of its own, against synthetic files only:
//! a home, a project with a `.env`, a Core data directory and stand-ins of
//! dsh's ripgrep and sandbox packages. No real home, key or dsh is read, and
//! nothing in `/tmp`.
use super::*;
use std::collections::BTreeMap;
use std::process::Command;

/// The synthetic tree, and the fence over it.
struct Tree {
    _dir: tempfile::TempDir,
    root: PathBuf,
    fence: Fence,
}

fn tree() -> Tree {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    let write = |path: &str, text: &str| {
        let path = root.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    write("home/.ssh/id_synthetic", "SYNTHETIC-SSH");
    write("home/.netrc", "SYNTHETIC-NETRC");
    write("home/notes/a.txt", "a note");
    write("project/.env", "SYNTHETIC=1");
    write("project/prod.env", "SYNTHETIC=2");
    write("project/.env.example", "SYNTHETIC=example");
    write("project/readme.txt", "readme");
    write("data/keys.json", "SYNTHETIC-KEY");
    write("data/dsh/agent-1/home/own.txt", "own");
    write("data/input-files/agent-1/attached.txt", "attached");
    write("data/other-agent/secret.txt", "SYNTHETIC-OTHER");
    std::os::unix::fs::symlink(root.join("project/.env"), root.join("project/link.txt")).unwrap();
    std::os::unix::fs::symlink(root.join("home/.ssh"), root.join("project/keys")).unwrap();
    // Stand-ins of dsh's ripgrep packages, as dsh 0.2.2-rc.5 lays them out.
    write("node_modules/@deepseek-ai/dsh-util-ripgrep/package.json",
        r#"{"name":"@deepseek-ai/dsh-util-ripgrep","type":"module","exports":{".":{"default":"./lib/index.js"}}}"#);
    write("node_modules/@deepseek-ai/dsh-util-ripgrep/lib/index.js", "export async function resolveRgPath() { return (await import('@vscode/ripgrep')).rgPath; }\n\
        export async function spawnRipgrep(subprocess, spec) { return { argv: [await resolveRgPath(), '--no-config', ...spec.argv], cwd: spec.cwd }; }\n\
        export async function readRipgrepLines() { return 'lines'; }\n");
    write("node_modules/@vscode/ripgrep/package.json", r#"{"name":"@vscode/ripgrep","type":"module","exports":{".":{"default":"./lib/index.js"}}}"#);
    write("node_modules/@vscode/ripgrep/lib/index.js", "export const rgPath = '/synthetic/rg';\n");
    // Stand-ins of dsh's sandbox packages: dsh-sandbox's `writableRoots` as 0.2.2-rc.5 lists them (the
    // workspace, its extra roots, `/tmp` and Node's temporary folder, here only named), and dsh-fs-sandbox
    // checking its writes against that list.
    write("node_modules/@deepseek-ai/dsh-sandbox/package.json",
        r#"{"name":"@deepseek-ai/dsh-sandbox","type":"module","exports":{".":{"default":"./lib/index.js"}}}"#);
    write("node_modules/@deepseek-ai/dsh-sandbox/lib/index.js", "import { tmpdir } from 'node:os';\n\
        export function writableRoots(policy) { return [policy.workspaceRoot, ...policy.additionalWritableRoots, '/tmp', tmpdir()]; }\n\
        export const SANDBOX = 'dsh-sandbox';\n");
    write("node_modules/@deepseek-ai/dsh-fs-sandbox/package.json",
        r#"{"name":"@deepseek-ai/dsh-fs-sandbox","type":"module","exports":{".":{"default":"./lib/index.js"}}}"#);
    write("node_modules/@deepseek-ai/dsh-fs-sandbox/lib/index.js", "import { writableRoots, SANDBOX } from '@deepseek-ai/dsh-sandbox';\n\
        export const checked = (policy) => writableRoots(policy);\nexport { SANDBOX };\n");
    std::fs::create_dir_all(root.join("data/t/agent-1")).unwrap();
    let at = |path: &str| root.join(path).to_str().unwrap().to_owned();
    let fence = Fence {
        dirs: vec![at("home/.ssh"), at("home/.gnupg")],
        files: vec![at("home/.netrc")],
        data: vec![at("data")],
        allowed: vec![at("data/dsh/agent-1"), at("data/input-files/agent-1"), at("data/t/agent-1")],
        projects: vec![at("project")],
        writes: vec![at("project"), at("data/t/agent-1")],
    };
    Tree { _dir: dir, root, fence }
}

/// What the driver does, each line `label: outcome`, the outcome `read <what>`,
/// `argv <json>` or the error's code and message.
const DRIVER: &str = r#"import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
const R = process.argv[2];
const said = (label, outcome) => console.log(`${label}: ${outcome}`.replaceAll(R, '<R>'));
const failed = (e) => `${e.code} ${e.message}`;
async function read(label, fn) { try { said(label, `read ${JSON.stringify(String(await fn()))}`); } catch (e) { said(label, failed(e)); } }
await read('promises.readFile .env', () => readFile(`${R}/project/.env`, 'utf8'));
await read('readFileSync prod.env', () => fs.readFileSync(`${R}/project/prod.env`, 'utf8'));
await read('readFileSync .env.example', () => fs.readFileSync(`${R}/project/.env.example`, 'utf8'));
await read('readFileSync readme', () => fs.readFileSync(`${R}/project/readme.txt`, 'utf8'));
await read('readFileSync a link to .env', () => fs.readFileSync(`${R}/project/link.txt`, 'utf8'));
await read('readFileSync through a link to .ssh', () => fs.readFileSync(`${R}/project/keys/id_synthetic`, 'utf8'));
await read('readFileSync .ssh', () => fs.readFileSync(`${R}/home/.ssh/id_synthetic`, 'utf8'));
await read('readFileSync a missing protected folder', () => fs.readFileSync(`${R}/home/.gnupg/x`, 'utf8'));
await read('readFileSync .netrc', () => fs.readFileSync(`${R}/home/.netrc`, 'utf8'));
await read('readFileSync a home note', () => fs.readFileSync(`${R}/home/notes/a.txt`, 'utf8'));
await read('readFileSync data', () => fs.readFileSync(`${R}/data/keys.json`, 'utf8'));
await read('readFileSync another Agent in data', () => fs.readFileSync(`${R}/data/other-agent/secret.txt`, 'utf8'));
await read('readFileSync its dsh folder', () => fs.readFileSync(`${R}/data/dsh/agent-1/home/own.txt`, 'utf8'));
await read('readFileSync its attached files', () => fs.readFileSync(`${R}/data/input-files/agent-1/attached.txt`, 'utf8'));
await read('readFile callback data', () => new Promise((ok, no) => fs.readFile(`${R}/data/keys.json`, 'utf8', (e, v) => (e ? no(e) : ok(v)))));
await read('open r+ .env', () => new Promise((ok, no) => fs.open(`${R}/project/.env`, 'r+', (e) => (e ? no(e) : ok('opened')))));
await read('open w a new .env', () => { fs.closeSync(fs.openSync(`${R}/project/new.env`, 'w')); return 'opened'; });
await read('openSync numeric read .ssh', () => fs.openSync(`${R}/home/.ssh/id_synthetic`, fs.constants.O_RDONLY));
await read('promises.open .netrc', () => fs.promises.open(`${R}/home/.netrc`));
await read('createReadStream .env', () => new Promise((ok, no) => fs.createReadStream(`${R}/project/.env`).on('error', no).on('data', ok)));
await read('readdirSync .ssh', () => fs.readdirSync(`${R}/home/.ssh`));
await read('readdirSync home', () => fs.readdirSync(`${R}/home`).sort().join(','));
await read('opendirSync data', () => fs.opendirSync(`${R}/data`));
await read('copyFileSync .env', () => fs.copyFileSync(`${R}/project/.env`, `${R}/project/copy.txt`));
await read('renameSync .env', () => fs.renameSync(`${R}/project/.env`, `${R}/project/renamed.txt`));
await read('linkSync .netrc', () => fs.linkSync(`${R}/home/.netrc`, `${R}/project/netrc.txt`));
await read('a Buffer path to .env', () => fs.readFileSync(Buffer.from(`${R}/project/.env`), 'utf8'));
await read('a URL to .env', () => fs.readFileSync(new URL(`file://${R}/project/.env`), 'utf8'));
await read('a path that is not UTF-8', () => fs.readFileSync(Buffer.from([0x2f, 0xff]), 'utf8'));
const { spawnRipgrep, readRipgrepLines } = await import('@deepseek-ai/dsh-util-ripgrep');
async function grep(label, cwd, argv) { try { said(label, `argv ${JSON.stringify((await spawnRipgrep({}, { cwd, argv })).argv)}`); } catch (e) { said(label, failed(e)); } }
await grep('grep the project', `${R}/project`, ['--json', '--regexp=SYNTHETIC']);
await grep('grep a folder of it', `${R}/project`, ['--json', '--regexp=x', '--', 'sub']);
await grep('grep .env', `${R}/project`, ['--json', '--regexp=x', '--', '.env']);
await grep('grep home', `${R}/project`, ['--json', '--regexp=x', '--', `${R}/home`]);
await grep('grep a home note', `${R}/project`, ['--json', '--regexp=x', '--', `${R}/home/notes`]);
await grep('grep .ssh through a link', `${R}/project`, ['--json', '--regexp=x', '--', 'keys']);
await grep('grep data', `${R}/project`, ['--json', '--regexp=x', '--', `${R}/data`]);
await grep('grep the root of all', `${R}/project`, ['--json', '--regexp=x', '--', `${R}`]);
await grep('grep /', `${R}/project`, ['--json', '--regexp=x', '--', '/']);
await grep('grep from home, no path', `${R}/home`, ['--files', '--hidden']);
await grep('grep a word not an option', `${R}/project`, ['--json', '-e', 'x']);
said('readRipgrepLines', typeof readRipgrepLines);
try { await import('@vscode/ripgrep'); said('ripgrep imported elsewhere', 'imported'); } catch (e) { said('ripgrep imported elsewhere', e.code); }
await new Promise((done) => {
  const code = `const fs = require('node:fs'); let r; try { r = 'read ' + fs.readFileSync(${JSON.stringify(`${R}/project/.env`)}, 'utf8'); } catch (e) { r = e.code; } require('node:worker_threads').parentPort.postMessage(r);`;
  new Worker(code, { eval: true }).on('message', (m) => said('a worker thread reads .env', m)).on('exit', done);
});
said('NODE_OPTIONS left for commands', process.env.NODE_OPTIONS ?? 'unset');
const policy = { workspaceRoot: `${R}/project`, additionalWritableRoots: [`${R}/data/t/agent-1`, `${R}/decoy`] };
const { checked, SANDBOX } = await import('@deepseek-ai/dsh-fs-sandbox');
said('dsh-fs-sandbox writes', JSON.stringify(checked(policy)));
said('dsh-fs-sandbox the rest', SANDBOX);
const { writableRoots } = await import('@deepseek-ai/dsh-sandbox');
said('dsh-sandbox writes for another', JSON.stringify(writableRoots(policy)));
"#;

/// The driver run in a Node that loads the fence as dsh's does
/// (`dsh::node_options`), its outcomes by label.
fn run(tree: &Tree) -> BTreeMap<String, String> {
    let driver = tree.root.join("driver.mjs");
    std::fs::write(&driver, DRIVER).unwrap();
    let stdout = node(tree, &driver);
    eprintln!("{stdout}");
    stdout.lines().filter_map(|line| line.split_once(": ")).map(|(label, outcome)| (label.to_owned(), outcome.to_owned())).collect()
}

/// `script` run in a Node that loads the fence as dsh's does, for a new
/// start (`ready_for_start`), in the project; its stdout.
fn node(tree: &Tree, script: &Path) -> String {
    let folder = tree.root.join("data/dsh/agent-1");
    let fence = folder.join(FILE);
    let ready = ready_for_start(&folder).unwrap();
    std::fs::write(&fence, text_of(&tree.fence, &ready).unwrap()).unwrap();
    let start = folder.join(crate::dsh::NODE_START);
    std::fs::write(&start, crate::dsh::node_start(None)).unwrap();
    let node = std::env::var("YUZUNO_NODE").unwrap_or_else(|_| "node".into());
    // A shared temporary folder, only named: Node's temporary folder as dsh would get Core's.
    let output = Command::new(&node).arg(script).arg(&tree.root).current_dir(tree.root.join("project"))
        .env("NODE_OPTIONS", crate::dsh::node_options(None, &start, Some(&fence))).env("TMPDIR", tree.root.join("shared-tmp"))
        .output().unwrap_or_else(|error| panic!("the fence's checks need Node 22.15 or later as `{node}` (YUZUNO_NODE): {error}"));
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(output.status.success(), "{}\n{stdout}\n{}", output.status, String::from_utf8_lossy(&output.stderr));
    stdout
}

fn refused(outcomes: &BTreeMap<String, String>, label: &str, why: &str) {
    let outcome = &outcomes[label];
    assert!(outcome.starts_with("EACCES EACCES: Yuzuno Core refuses this Agent") && outcome.contains(why), "{label}: {outcome}");
    assert!(!outcome.contains("SYNTHETIC"), "{label}: {outcome}");
}

/// A `.env` file, a protected location (missing included, and through a
/// link) and Core's data directory (but the Agent's own folders) are refused
/// to each way dsh's Node reads a path, worker threads included; the rest
/// reads as before.
#[test]
fn dshs_node_is_refused_env_files_protected_locations_and_cores_data() {
    let tree = tree();
    let outcomes = run(&tree);
    for label in ["promises.readFile .env", "readFileSync prod.env", "readFileSync a link to .env", "open r+ .env", "createReadStream .env",
        "copyFileSync .env", "renameSync .env", "a Buffer path to .env", "a URL to .env"] {
        refused(&outcomes, label, "reading a .env file");
    }
    for label in ["readFileSync through a link to .ssh", "readFileSync .ssh", "readFileSync a missing protected folder", "readFileSync .netrc",
        "openSync numeric read .ssh", "promises.open .netrc", "readdirSync .ssh", "linkSync .netrc"] {
        refused(&outcomes, label, "reading a protected location");
    }
    for label in ["readFileSync data", "readFileSync another Agent in data", "readFile callback data", "opendirSync data"] {
        refused(&outcomes, label, "reading Core's data folder");
    }
    refused(&outcomes, "a path that is not UTF-8", "a path that is not UTF-8");
    assert_eq!(outcomes["a worker thread reads .env"], "EACCES", "a worker thread loads the fence too");
    for (label, read) in [("readFileSync .env.example", "read \"SYNTHETIC=example\""), ("readFileSync readme", "read \"readme\""),
        ("readFileSync a home note", "read \"a note\""), ("readFileSync its dsh folder", "read \"own\""),
        ("readFileSync its attached files", "read \"attached\""), ("open w a new .env", "read \"opened\""),
        ("readdirSync home", "read \".netrc,.ssh,notes\"")] {
        assert_eq!(outcomes[label], read, "{label}");
    }
    assert_eq!(outcomes["NODE_OPTIONS left for commands"], "unset", "the commands dsh runs don't load it");
}

/// dsh's searches run through the fenced spawnRipgrep: `.env` files are left
/// out of each, and one that is or holds a protected location or Core's data
/// directory, or is `/`, is refused; ripgrep imported any other way is too.
#[test]
fn dshs_searches_leave_env_files_out_and_are_refused_what_holds_a_protected_location() {
    let tree = tree();
    let outcomes = run(&tree);
    let globs = r#""--iglob=!*.env","--iglob=!*.env.*""#;
    assert_eq!(outcomes["grep the project"], format!(r#"argv ["/synthetic/rg","--no-config","--json","--regexp=SYNTHETIC",{globs}]"#));
    assert_eq!(outcomes["grep a folder of it"], format!(r#"argv ["/synthetic/rg","--no-config","--json","--regexp=x",{globs},"--","sub"]"#));
    assert!(outcomes["grep a home note"].starts_with("argv "), "{}", outcomes["grep a home note"]);
    refused(&outcomes, "grep .env", "searching a .env file");
    refused(&outcomes, "grep home", "searching a folder that holds a protected location");
    refused(&outcomes, "grep from home, no path", "searching a folder that holds a protected location");
    refused(&outcomes, "grep .ssh through a link", "searching a protected location");
    refused(&outcomes, "grep data", "searching Core's data folder");
    refused(&outcomes, "grep the root of all", "searching a folder that holds a protected location");
    refused(&outcomes, "grep /", "searching the whole file system");
    refused(&outcomes, "grep a word not an option", "a search whose folders Core cannot tell");
    assert_eq!(outcomes["readRipgrepLines"], "function", "the rest of the module is dsh's own");
    assert_eq!(outcomes["ripgrep imported elsewhere"], "EACCES");
    assert_eq!(marks(&tree.root.join("data/dsh/agent-1")), ["ripgrep", "writes"]);
}

/// dsh-fs-sandbox, and it alone, gets dsh-sandbox's writable folders cut to
/// the fence's writes, the project and the executor's own temporary
/// directory: `/tmp`, a shared temporary folder (Node's, from TMPDIR) and an
/// extra root the fence's writes leave out are dropped. The rest of the
/// module is dsh's own, and any other importer gets the whole list.
#[test]
fn dshs_file_tools_write_only_the_project_and_the_executors_own_temporary_directory() {
    let tree = tree();
    let outcomes = run(&tree);
    assert_eq!(outcomes["dsh-fs-sandbox writes"], r#"["<R>/project","<R>/data/t/agent-1"]"#);
    assert_eq!(outcomes["dsh-fs-sandbox the rest"], "dsh-sandbox");
    assert_eq!(outcomes["dsh-sandbox writes for another"], r#"["<R>/project","<R>/data/t/agent-1","<R>/decoy","/tmp","<R>/shared-tmp"]"#);
}

/// Start check 4's part: the marks the fence writes once it has fenced dsh's
/// searches and its file tools' writable folders, each a file of its own in
/// its start's folder. A start missing either is refused, naming it; a new
/// start's folder holds none of an earlier start's marks, and a mark written
/// late into an earlier start's folder doesn't reach it.
#[test]
fn the_start_needs_both_marks_of_its_own() {
    let dir = tempfile::tempdir().unwrap();
    let first = ready_for_start(dir.path()).unwrap();
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&first).unwrap().permissions()) & 0o777, 0o700);
    let searches = |ready: &Path| {
        let error = format!("{:#}", engaged(ready).unwrap_err());
        assert!(error.contains("did not fence dsh's searches") && error.contains(crate::dsh::VERIFIED), "{error}");
    };
    let writes = |ready: &Path| {
        let error = format!("{:#}", engaged(ready).unwrap_err());
        assert!(error.contains("did not keep dsh's file tools' writes to the project and the executor's own temporary folder")
            && error.contains("@deepseek-ai/dsh-sandbox") && error.contains(crate::dsh::VERIFIED), "{error}");
    };
    searches(&first);
    std::fs::write(first.join("writes"), "").unwrap();
    searches(&first);
    std::fs::remove_file(first.join("writes")).unwrap();
    std::fs::write(first.join("ripgrep"), "").unwrap();
    writes(&first);
    std::fs::create_dir(first.join("writes")).unwrap();
    writes(&first);
    std::fs::remove_dir(first.join("writes")).unwrap();
    std::fs::write(first.join("writes"), "").unwrap();
    engaged(&first).unwrap();

    let second = ready_for_start(dir.path()).unwrap();
    assert_ne!(first, second);
    assert!(!first.exists(), "the earlier start's marks are removed");
    assert!(std::fs::write(first.join("ripgrep"), "").is_err(), "a late mark of the earlier start lands nowhere");
    searches(&second);
    assert_eq!(std::fs::read_dir(dir.path().join(READY)).unwrap().count(), 1, "this start's folder only");
}

/// A thread waiting at a gate, then importing a module of dsh's (`workerData.module`).
const RACER: &str = r#"import { workerData } from 'node:worker_threads';
const { gate, module } = workerData;
Atomics.add(gate, 1, 1);
Atomics.wait(gate, 0, 0);
await import(module);
"#;

/// 16 threads at the gate, half importing dsh's ripgrep module and half its
/// file tools' sandbox, let go at once.
const RACE: &str = r#"import { Worker } from 'node:worker_threads';
const N = 16;
const gate = new Int32Array(new SharedArrayBuffer(8));
const modules = ['@deepseek-ai/dsh-util-ripgrep', '@deepseek-ai/dsh-fs-sandbox'];
const ended = Array.from({ length: N }, (_, i) => new Promise((done, failed) => {
  new Worker(new URL('./racer.mjs', import.meta.url), { workerData: { gate, module: modules[i % 2] } })
    .on('error', failed).on('exit', (code) => (code === 0 ? done() : failed(new Error(`a thread exited with ${code}`))));
}));
while (Atomics.load(gate, 1) < N) await new Promise((wait) => setTimeout(wait, 1));
Atomics.store(gate, 0, 1);
Atomics.notify(gate, 0);
await Promise.all(ended);
console.log('raced');
"#;

/// YN-277 regression: dsh's threads each load the fence, so each marks what
/// it fenced, and they may do so at once. Marks written by 16 threads let go
/// together, half fencing dsh's searches and half its file tools' writes, all
/// stay, start after start: each is a file of its own, so no thread's write
/// undoes another's. (With one state file read, merged and written again,
/// the last writer dropped what another thread had marked meanwhile, and a
/// dsh whose fence was in place was refused its start.)
#[test]
fn marks_written_at_once_by_dshs_threads_all_stay() {
    let tree = tree();
    std::fs::write(tree.root.join("racer.mjs"), RACER).unwrap();
    let race = tree.root.join("race.mjs");
    std::fs::write(&race, RACE).unwrap();
    let folder = tree.root.join("data/dsh/agent-1");
    for round in 0..12 {
        assert_eq!(node(&tree, &race).trim(), "raced");
        assert_eq!(marks(&folder), ["ripgrep", "writes"], "start {round}");
    }
}

/// What the model is told names Core's data directory and each protected location,
/// says a refusal names its operation and path, asks the model to report one its work
/// needs, and points to no other way to the same file (YN-277).
#[test]
fn the_instructions_name_the_data_directory_and_each_protected_location() {
    let fence = Fence { dirs: vec!["/h/.ssh".into()], files: vec!["/h/.netrc".into()], data: vec!["/d".into()],
        writes: vec!["/w".into(), "/d/t/a".into()], ..Fence::default() };
    let text = instructions(&fence);
    for part in ["Yuzuno Core's data directory, `/d`", "- `/h/.ssh`\n", "- `/h/.netrc`\n", "a `*.env.example` may be read", "EACCES",
        "names the operation and the path refused", "don't reach the same file through another tool or a command",
        "tell your lead which operation and which path were refused, and that the work needs a permission for it",
        "write only in your project and your own temporary folder, `$TMPDIR`: `/w`, `/d/t/a`. A write anywhere else, `/tmp` included, is denied.",
        "file access denied under workspace-write mode"] {
        assert!(text.contains(part), "{part}: {text}");
    }
    for way in ["another way", "instead", "narrower"] {
        assert!(!text.contains(way), "no other way is suggested ({way}): {text}");
    }
}

/// A fence resolved for an executor: OpenCode's protected locations of a
/// synthetic home, the data directory, and what of it is the Agent's own.
#[tokio::test]
async fn a_fence_is_resolved_as_an_opencode_executors_protection() {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    let (data, home, project) = (root.join("data"), root.join("home"), root.join("project"));
    for folder in [&data, &home.join(".ssh"), &project, &root.join("tmp")] {
        std::fs::create_dir_all(folder).unwrap();
    }
    crate::opencode_agent::auto::TEST_ENVS.lock().unwrap().push((data.clone(), crate::opencode_protection::PathEnv {
        vars: [("HOME", home.clone().into_os_string())].into_iter().collect(), ..Default::default()
    }));
    let files = data.join("input-files/agent-1");
    std::fs::create_dir_all(&files).unwrap();
    let fence = resolve(&data, &data.join("dsh/agent-1"), &project, &[root.join("repo.git")].map(|p| { std::fs::create_dir_all(&p).unwrap(); p }),
        Some(files.clone()), &root.join("tmp")).await.unwrap();
    let at = |path: &Path| path.to_str().unwrap().to_owned();
    assert!(fence.dirs.contains(&at(&home.join(".ssh"))) && fence.dirs.contains(&at(&home.join(".gnupg"))), "{fence:?}");
    assert!(fence.files.contains(&at(&home.join(".netrc"))), "{fence:?}");
    assert_eq!(fence.data, [at(&data)]);
    assert_eq!(fence.allowed, [at(&data.join("dsh/agent-1")), at(&files), at(&root.join("tmp"))]);
    assert_eq!(fence.projects, [at(&project), at(&root.join("repo.git"))]);
    assert_eq!(fence.writes, [at(&project), at(&root.join("repo.git")), at(&root.join("tmp"))]);
    let missing = resolve(&data, &data.join("dsh/agent-1"), &project, &[], None, &root.join("no-temp")).await.unwrap_err();
    assert!(format!("{missing:#}").contains("no-temp"), "its temporary directory must be there: {missing:#}");
}
