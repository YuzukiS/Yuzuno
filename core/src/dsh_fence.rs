//! The file fence of a dsh executor at Auto-approve (YN-277): what its file
//! tools read, and where they write.
//!
//! dsh's sandbox limits writes only, and dsh asks nothing before a read. An
//! OpenCode executor at Auto-approve is refused, by Core's answers to its
//! native tools (opencode_permissions), a read of a protected location, of
//! Core's data directory (but its own folders) and of a `.env` file, and a
//! search that reaches one of them; any other read outside its folder is
//! allowed. Outside its folder it writes only in its own temporary directory
//! (executor_temp). A dsh executor at Auto-approve gets those refusals for its
//! native file tools, the same reads outside its folder, and their writes kept
//! to its project and that same temporary directory, inside dsh's own Node,
//! from a file Core writes at each start and Node loads before dsh
//! (`--require` in NODE_OPTIONS, which also runs in each of its worker
//! threads; FILE). Any other dsh Agent starts without it, as before:
//! routing gives dsh no executor at Ask you first (`permission_levels::routes`).
//! - **Reads in dsh's process.** `fs` and `fs/promises` are wrapped where a
//!   path is read (readFile, open with read access, createReadStream,
//!   readdir, opendir, and the source of copyFile, cp, link and rename), then
//!   synced to their ES module exports. dsh's `read`, `read_image`, `edit`,
//!   `glob`'s listing, skills, attached files and its own start (the project's
//!   and its home's `.env`, which dsh would load into its environment) all
//!   read through them. A refused read fails with EACCES and says why.
//! - **Searches.** dsh's `grep` and `glob` run ripgrep through
//!   `@deepseek-ai/dsh-util-ripgrep`'s `spawnRipgrep`. A module hook gives
//!   dsh a fenced one in its place: a search of a `.env` file or of a folder
//!   that is, or holds, a protected location or Core's data directory, or of
//!   `/`, is refused; every other search leaves `.env` files out
//!   (`--iglob=!*.env`, `--iglob=!*.env.*`). Any other import of
//!   `@vscode/ripgrep`, ripgrep's own package, is refused, so a search that
//!   doesn't go through the fenced function fails rather than runs unfenced.
//! - **Writes of its file tools.** dsh's file tools (`write`, `edit` and the
//!   rest that change a file, `@deepseek-ai/dsh-fs-sandbox`) write under the
//!   folders `@deepseek-ai/dsh-sandbox`'s `writableRoots` lists: the project,
//!   `additionalWritableRoots`, `/tmp` and Node's temporary folder. The same
//!   hook gives dsh-fs-sandbox, and it alone, a `writableRoots` that keeps of
//!   those only what is within Fence::writes, the project and the executor's
//!   own temporary directory, which dsh gets as TMPDIR, TMP and TEMP and in
//!   `additionalWritableRoots` (dsh_agent). `/tmp` and any other shared
//!   temporary folder are dropped, so a write there is denied as one outside
//!   the project is, by dsh's own check, before anything is written.
//! - **Checked at the start.** As the hook fences dsh's ripgrep module and
//!   dsh-fs-sandbox's writable folders, it marks each with a file of its own,
//!   `ripgrep` and `writes`, in a folder made for this start alone (READY,
//!   `ready_for_start`); dsh imports both as it starts, before `initialize` is
//!   answered. Each mark is written whole by the thread that fenced it and
//!   touches no other, so marks that dsh's threads write at once never undo
//!   each other, and a mark of an earlier start never counts. Without either,
//!   start check 4 refuses the start (`engaged`), a definite failure, so a
//!   routed executor is rebuilt on its next candidate before any Turn. A Node
//!   without module hooks fails the start the same way.
//!
//! What is refused is decided by the real path of what a call names (its
//! links followed, a missing tail kept as written) as well as by its path as
//! written: a `.env` file by its name (`opencode_permissions::paths::is_env`'s
//! rule), a protected location (opencode_protection, the same resolution as
//! OpenCode's: each default protected whether or not it exists, normal and
//! canonical), Core's data directory but this Agent's dsh folder, its
//! attached files and its temporary directory, and not inside the project
//! (the Agent's folder and the Git folders it writes).
//!
//! **What it is not.** It is no sandbox, as OpenCode's answers are none: what
//! dsh runs outside its Node (its `bash` commands and background jobs, its
//! `workflow` programs) and what they start are not fenced (they don't load
//! FILE), and can read whatever the user can. They write where dsh's own
//! sandbox lets them: the project, the Git folders and the executor's
//! temporary directory, and a `/tmp` of their own on Linux with bubblewrap,
//! but the host's `/tmp` with Landlock and on macOS (Seatbelt). OpenCode
//! 2.2.5 asks for a command's directory changes only, and lets a command in
//! the project read and write anywhere. A hard link to a protected file under another name, and a
//! search's file names (not contents) through `fs.glob`, are not recognized.
use anyhow::{ensure, Context, Result};
use serde::Serialize;
use std::path::{Path, PathBuf};

/// The file Node loads before dsh, in the Agent's dsh folder.
pub(crate) const FILE: &str = "node-fence.cjs";
/// The folder, beside FILE, of each start's marks: READY/<start>/`ripgrep`
/// once the fence has fenced dsh's searches, READY/<start>/`writes` once it
/// has cut its file tools' writable folders.
pub(crate) const READY: &str = "fence-ready";
/// The marks a start needs, each a file of its own.
const MARKS: [&str; 2] = ["ripgrep", "writes"];

/// What the fence refuses and lets through, each an absolute path fixed when
/// the executor starts.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Fence {
    /// Protected folders and files (opencode_protection), normal and canonical.
    pub dirs: Vec<String>,
    pub files: Vec<String>,
    /// Core's data directory, as given and real.
    pub data: Vec<String>,
    /// What of it this Agent's dsh reads: its own dsh folder, its attached
    /// files and its temporary directory, real.
    pub allowed: Vec<String>,
    /// The project: the Agent's folder and the Git folders it writes, real.
    pub projects: Vec<String>,
    /// Where its file tools may write: the project and its temporary
    /// directory, real. dsh-fs-sandbox's own list is cut to these.
    pub writes: Vec<String>,
}

/// The names Core gives a dsh alone besides Core's own environment (dsh::command):
/// none moves a protected location.
const EXTRA: [&str; 6] = ["DSH_HOME", "DSH_PERMISSION_MODE", "DSH_TELEMETRY_DISABLED", "NODE_OPTIONS", "DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL"];

/// The fence of an executor whose dsh folder is `folder` (made here if it
/// isn't yet), in Core's data directory `data_dir`, working in `directory`,
/// whose sandbox also writes `writable` (its Git folders), with its attached
/// files in `attachment` and its own temporary directory `temp`, which must
/// exist (executor_temp). Protected locations as an
/// OpenCode executor's are resolved (`opencode_agent::auto::path_env`); a resolution
/// that fails fails the start rather than fence less. Reads metadata only.
pub(crate) async fn resolve(data_dir: &Path, folder: &Path, directory: &Path, writable: &[PathBuf], attachment: Option<PathBuf>,
    temp: &Path) -> Result<Fence> {
    let env = crate::opencode_agent::auto::path_env(data_dir, EXTRA.iter().map(|name| (*name).to_owned()).collect());
    let planned = crate::opencode_protection::plan(&env).context("the protected locations can't be resolved")?;
    let (data_dir, folder, directory, writable, temp) =
        (data_dir.to_owned(), folder.to_owned(), directory.to_owned(), writable.to_vec(), temp.to_owned());
    tokio::task::spawn_blocking(move || -> Result<Fence> {
        let protection = crate::opencode_protection::identify(&planned).context("the protected locations can't be resolved")?;
        std::fs::create_dir_all(&folder).with_context(|| format!("{} can't be made", folder.display()))?;
        let data = real(&data_dir)?;
        let mut fence = Fence { dirs: protection.dirs, files: protection.files, data: vec![data.clone()], ..Fence::default() };
        push(&mut fence.data, text(&data_dir)?);
        fence.allowed.push(real(&folder)?);
        if let Some(attachment) = attachment {
            fence.allowed.push(real(&attachment)?);
        }
        let temp = real(&temp)?;
        push(&mut fence.allowed, temp.clone());
        fence.projects.push(real(&directory)?);
        for root in &writable {
            push(&mut fence.projects, real(root)?);
        }
        fence.writes = fence.projects.clone();
        push(&mut fence.writes, temp);
        Ok(fence)
    }).await.context("the read fence could not be prepared")?
}

fn push(kept: &mut Vec<String>, path: String) {
    if !kept.contains(&path) {
        kept.push(path);
    }
}

fn real(path: &Path) -> Result<String> {
    text(&std::fs::canonicalize(path).with_context(|| format!("{} can't be read", path.display()))?)
}

fn text(path: &Path) -> Result<String> {
    let text = path.to_str().with_context(|| format!("{} is not UTF-8", path.display()))?;
    ensure!(text.starts_with('/'), "{text:?} is not an absolute path");
    Ok(text.to_owned())
}

/// A folder of its own for this start's marks, READY/<random> in `folder`
/// (the Agent's dsh folder), 0700, every earlier start's removed first: a
/// mark of an earlier start, or one a Node of it writes late (into a folder
/// no longer there), is never this start's.
pub(crate) fn ready_for_start(folder: &Path) -> Result<PathBuf> {
    let all = folder.join(READY);
    match std::fs::remove_dir_all(&all) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound =>
            return Err(error).with_context(|| format!("The file fence's marks of an earlier start, {}, can't be removed", all.display())),
        _ => {}
    }
    let ready = all.join(uuid::Uuid::new_v4().simple().to_string());
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&ready).with_context(|| format!("{} can't be created", ready.display()))?;
    Ok(ready)
}

/// Start check 4's part with a fence: the fence marked, in this start's
/// `ready` folder, that dsh's searches run through it (`ripgrep`) and that
/// its file tools write only where Fence::writes says (`writes`). Each mark
/// is checked on its own; a start missing either is refused, naming it.
pub(crate) fn engaged(ready: &Path) -> Result<()> {
    let [ripgrep, writes] = MARKS.map(|key| marked(ready, key));
    ensure!(ripgrep?, "Yuzuno's read fence did not fence dsh's searches: this dsh doesn't search through @deepseek-ai/dsh-util-ripgrep as dsh {} does",
        crate::dsh::VERIFIED);
    ensure!(writes?,
        "Yuzuno's file fence did not keep dsh's file tools' writes to the project and the executor's own temporary folder: \
        this dsh's file tools don't take their writable folders from @deepseek-ai/dsh-sandbox as dsh {} does", crate::dsh::VERIFIED);
    Ok(())
}

/// Whether `ready` holds the mark `key`, a file.
fn marked(ready: &Path, key: &str) -> Result<bool> {
    let path = ready.join(key);
    match std::fs::symlink_metadata(&path) {
        Ok(meta) => Ok(meta.is_file()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).with_context(|| format!("{} can't be read", path.display())),
    }
}

/// The folder of the one start in `folder` (the Agent's dsh folder); it
/// fails unless there is exactly one start's folder in READY.
#[cfg(test)]
pub(crate) fn this_start(folder: &Path) -> PathBuf {
    let starts: Vec<PathBuf> = std::fs::read_dir(folder.join(READY)).unwrap().map(|e| e.unwrap().path()).collect();
    assert_eq!(starts.len(), 1, "one start's marks only: {starts:?}");
    starts.into_iter().next().unwrap()
}

/// The marks of the one start in `folder` (`this_start`), sorted.
#[cfg(test)]
pub(crate) fn marks(folder: &Path) -> Vec<String> {
    let mut marks: Vec<String> = std::fs::read_dir(this_start(folder)).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    marks.sort();
    marks
}

/// What the model is told, after the session notice
/// (`$DSH_HOME/AGENTS.md`): dsh's tools report a refusal as their own
/// failure, with the fence's EACCES text, or dsh's sandbox's denial of a
/// write, at most as its cause. It names what is refused and where its file
/// tools write, asks the model to report a refusal its work needs lifted,
/// and points to no other way to the same file.
pub(crate) fn instructions(fence: &Fence) -> String {
    let data = fence.data.first().map(String::as_str).unwrap_or_default();
    let writes = fence.writes.iter().map(|path| format!("`{path}`")).collect::<Vec<_>>().join(", ");
    let mut text = format!("# Yuzuno's file fence\n\n\
        Yuzuno Core fences what your file tools read and where they write, and asks nobody. \
        A refused read fails with EACCES and names the operation and the path refused \
        (\"Yuzuno Core refuses this Agent reading ...\" or \"... searching ...\"); a search may also fail with the tool's own error. \
        A refused write is denied by dsh's sandbox (\"file access denied under workspace-write mode\") and names the path. \
        The refusal stands for this task: don't call it again, and don't reach the same file through another tool or a command. \
        If your work needs it, tell your lead which operation and which path were refused, and that the work needs a permission for it.\n\n\
        - Your file tools (read, read_image, edit, grep, glob and skills) are refused a `.env` file (`*.env`, `*.env.*`; a `*.env.example` may be read), \
        a protected location (listed below), and Yuzuno Core's data directory, `{data}`, but your own folders in it.\n\
        - grep and glob leave `.env` files out, and are refused a folder that holds a protected location or Core's data directory, and `/`.\n\
        - Your file tools (write, edit and the others that change a file) write only in your project and your own temporary folder, \
        `$TMPDIR`: {writes}. A write anywhere else, `/tmp` included, is denied.\n\
        - Your project's `.env` is not loaded into your environment.\n");
    if !(fence.dirs.is_empty() && fence.files.is_empty()) {
        text.push_str("\nProtected locations:\n");
        for path in fence.dirs.iter().chain(&fence.files) {
            text.push_str(&format!("- `{path}`\n"));
        }
    }
    text
}

/// FILE's text: the fence's paths and this start's folder for its marks
/// (`ready`, `ready_for_start`), then its code.
pub(crate) fn text_of(fence: &Fence, ready: &Path) -> Result<String> {
    let fence = serde_json::to_string(fence).expect("a fence serializes");
    let ready = serde_json::to_string(&text(ready)?).expect("a string serializes");
    Ok(format!("// Yuzuno Core's read fence for this Agent's dsh (YN-277), rewritten at each start.\n\
        'use strict';\nconst FENCE = {fence};\nconst READY = {ready};\n{CODE}"))
}

/// The fence's code, after FENCE and READY.
const CODE: &str = r#"const fs = require('node:fs');
const { registerHooks, syncBuiltinESMExports } = require('node:module');
const path = require('node:path');
const { Readable } = require('node:stream');
const { fileURLToPath } = require('node:url');
if (typeof registerHooks !== 'function') throw new Error("Yuzuno's read fence needs a Node with module.registerHooks");

const realpath = fs.realpathSync.native;
const writeFileSync = fs.writeFileSync;
const isEnv = (name) => { const n = name.toLowerCase(); return (n.endsWith('.env') || n.includes('.env.')) && !n.endsWith('.env.example'); };
const under = (p, root) => p === root || p.startsWith(root === '/' ? '/' : `${root}/`);

// The real path of absolute, normal `p`: its nearest existing folder's, then the rest as written.
function real(p) {
  const rest = [];
  for (let at = p; ;) {
    try { return path.join(realpath(at), ...rest); } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
    const up = path.dirname(at);
    if (up === at) return p;
    rest.unshift(path.basename(at));
    at = up;
  }
}

function forms(target) { const lexical = path.resolve(target); return [lexical, real(lexical)]; }

// Why reading `target` is refused, or null.
function reason(target) {
  let both;
  try { both = forms(target); } catch { return 'a path Core cannot resolve'; }
  for (const f of both) {
    if (isEnv(path.basename(f))) return 'a .env file';
    if (FENCE.dirs.some((d) => under(f, d)) || FENCE.files.includes(f)) return 'a protected location';
    if (FENCE.data.some((d) => under(f, d)) && !FENCE.allowed.some((a) => under(f, a))
      && !FENCE.projects.some((r) => under(f, r))) return "Core's data folder";
  }
  return null;
}

// Why a search from `dir` is refused: what it is, or what it holds.
function reaches(dir) {
  const why = reason(dir);
  if (why) return why;
  let both;
  try { both = forms(dir); } catch { return 'a path Core cannot resolve'; }
  for (const f of both) {
    if (f === '/') return 'the whole file system';
    if ([...FENCE.dirs, ...FENCE.files].some((p) => under(p, f))) return 'a folder that holds a protected location';
    if (FENCE.data.some((d) => under(d, f))) return "a folder that holds Core's data folder";
  }
  return null;
}

function refusal(target, why, syscall) {
  const verb = syscall === 'search' ? 'searching' : 'reading';
  const error = new Error(`EACCES: Yuzuno Core refuses this Agent ${verb} ${why}, '${target}'`);
  return Object.assign(error, { code: 'EACCES', errno: -13, syscall, path: String(target) });
}

// A path as text; null for an fd or a FileHandle (checked when it was opened).
function pathOf(value) {
  if (typeof value === 'string') return value;
  if (value instanceof URL) return fileURLToPath(value);
  if (Buffer.isBuffer(value)) {
    const text = value.toString('utf8');
    return Buffer.from(text, 'utf8').equals(value) ? text : { notText: true };
  }
  return null;
}

function refused(value, syscall) {
  let target;
  try { target = pathOf(value); } catch { return refusal(String(value), 'a path Core cannot resolve', syscall); }
  if (target === null) return null;
  if (typeof target === 'object') return refusal('(not UTF-8)', 'a path that is not UTF-8', syscall);
  const why = reason(target);
  return why ? refusal(target, why, syscall) : null;
}

const reads = (flags) => flags === undefined || flags === null || typeof flags === 'function'
  || (typeof flags === 'number' ? (flags & 3) !== fs.constants.O_WRONLY : /r|\+/.test(String(flags)));

// Each guarded function, by name, and which of its arguments it reads.
const GUARDED = [
  ['readFile', (a) => [a[0]]], ['open', (a) => (reads(a[1]) ? [a[0]] : [])], ['opendir', (a) => [a[0]]], ['readdir', (a) => [a[0]]],
  ['copyFile', (a) => [a[0]]], ['cp', (a) => [a[0]]], ['link', (a) => [a[0]]], ['rename', (a) => [a[0]]],
];

function guard(object, name, kind, pick, syscall) {
  const original = object[name];
  if (typeof original !== 'function') return;
  object[name] = function (...args) {
    let error = null;
    for (const value of pick(args)) error ??= refused(value, syscall);
    if (error) {
      if (kind === 'promise') return Promise.reject(error);
      if (kind === 'callback' && typeof args.at(-1) === 'function') { process.nextTick(args.at(-1), error); return undefined; }
      throw error;
    }
    return original.apply(this, args);
  };
}

for (const [name, pick] of GUARDED) {
  guard(fs, name, 'callback', pick, name);
  guard(fs, `${name}Sync`, 'sync', pick, name);
  guard(fs.promises, name, 'promise', pick, name);
}
const createReadStream = fs.createReadStream;
fs.createReadStream = function (target, options) {
  const error = options?.fd === undefined || options?.fd === null ? refused(target, 'open') : null;
  if (!error) return createReadStream.apply(this, arguments);
  const stream = new Readable({ read() {} });
  process.nextTick(() => stream.destroy(error));
  return stream;
};
syncBuiltinESMExports();

// A ripgrep run of dsh's own searches, fenced: what it searches checked, `.env` files left out.
function fenceRipgrep(spec) {
  const argv = [...spec.argv];
  const cwd = spec.cwd === undefined ? process.cwd() : String(spec.cwd);
  const at = argv.indexOf('--');
  const options = at === -1 ? argv : argv.slice(0, at);
  if (options.some((word) => !String(word).startsWith('-'))) throw refusal(cwd, 'a search whose folders Core cannot tell', 'search');
  for (const target of at === -1 ? ['.'] : argv.slice(at + 1)) {
    const absolute = path.resolve(cwd, String(target));
    const why = reaches(absolute);
    if (why) throw refusal(absolute, why, 'search');
  }
  const globs = ['--iglob=!*.env', '--iglob=!*.env.*'];
  if (at === -1) argv.push(...globs); else argv.splice(at, 0, ...globs);
  return { ...spec, argv };
}
Object.defineProperty(globalThis, Symbol.for('yuzuno.dshFence'), { value: fenceRipgrep });

// dsh-fs-sandbox's writable folders (dsh-sandbox's `writableRoots`: the project, its extra roots, `/tmp` and
// Node's temporary folder), cut to what is within FENCE.writes: the project and the executor's own temporary folder.
const writable = (roots) => roots.filter((root) => FENCE.writes.some((w) => under(root, w)));
Object.defineProperty(globalThis, Symbol.for('yuzuno.dshWritable'), { value: writable });

// What the fence has done, for start check 4 (`engaged`): a file of its own for each, in this start's READY folder.
// A mark is written whole and reads or rewrites no other, so the marks dsh's threads write at once all stay.
const marked = new Set();
function mark(key) {
  if (marked.has(key)) return;
  writeFileSync(path.join(READY, key), '', { mode: 0o600 });
  marked.add(key);
}

let fenced = null;
const RIPGREP = /\/@deepseek-ai\/dsh-util-ripgrep\/lib\/index\.js$/;
const SANDBOX = /\/@deepseek-ai\/dsh-sandbox\/lib\/index\.js$/;
const FS_SANDBOX = /\/@deepseek-ai\/dsh-fs-sandbox\/lib\/index\.js$/;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    const parent = context.parentURL ?? '';
    if (SANDBOX.test(resolved.url) && FS_SANDBOX.test(parent)) {
      mark('writes');
      const real = JSON.stringify(resolved.url);
      const source = `export * from ${real};\nimport { writableRoots as roots } from ${real};\n`
        + 'export function writableRoots(policy) { return globalThis[Symbol.for("yuzuno.dshWritable")](roots(policy)); }\n';
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, format: 'module', shortCircuit: true };
    }
    if (RIPGREP.test(resolved.url) && !parent.startsWith('data:')) {
      if (fenced === null) {
        fenced = resolved.url;
        mark('ripgrep');
      }
      const real = JSON.stringify(resolved.url);
      const source = `export * from ${real};\nimport { spawnRipgrep as spawn } from ${real};\n`
        + 'export async function spawnRipgrep(subprocess, spec) { return spawn(subprocess, globalThis[Symbol.for("yuzuno.dshFence")](spec)); }\n';
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, format: 'module', shortCircuit: true };
    }
    if (resolved.url.includes('/@vscode/ripgrep/') && parent !== fenced) {
      throw refusal(resolved.url, "ripgrep outside dsh's own fenced searches", 'search');
    }
    return resolved;
  },
});
"#;

#[cfg(test)]
#[path = "dsh_fence_tests.rs"]
mod tests;
