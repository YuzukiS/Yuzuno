use super::*;
use crate::{
    updates::{
        lifecycle::WorkspaceRuntime,
        public_github::stand_in::{self, Answer},
        state::{Launch, ReleaseRef},
    },
    workspace::Workspace,
};
use std::os::unix::fs::PermissionsExt;

const INDEX: &[u8] = include_bytes!("fixtures/yuzuno-core-linux-x86_64.json");
const SIGNATURE: &str = include_str!("fixtures/yuzuno-core-linux-x86_64.json.minisig");
const ARCHIVE: &[u8] = include_bytes!("fixtures/yuzuno-core-linux-x86_64.tar.gz");
fn config() -> Config {
    Config {
        repository: "owner/repo".into(),
        public_key: include_str!("fixtures/publisher.pub")
            .lines()
            .nth(1)
            .unwrap()
            .into(),
    }
}
fn descriptor() -> Descriptor {
    serde_json::from_slice(INDEX).unwrap()
}
fn job() -> Job {
    Job {
        cancelled: AtomicBool::new(false),
        verified_files: AtomicU64::new(0),
        wake: Notify::new(),
    }
}

#[test]
fn authentic_signature_binds_source_manifest_and_archive() {
    let d = descriptor();
    assert!(verify_descriptor(&config(), INDEX, SIGNATURE, &d.manifest).is_ok());
    let mut altered = INDEX.to_vec();
    altered[20] ^= 1;
    assert!(verify_descriptor(&config(), &altered, SIGNATURE, &d.manifest).is_err());
    let mut wrong = config();
    wrong.repository = "another/repo".into();
    assert!(verify_descriptor(&wrong, INDEX, SIGNATURE, &d.manifest).is_err());
    let dir = tempfile::tempdir().unwrap();
    let archive = dir.path().join("archive");
    fs::write(&archive, ARCHIVE).unwrap();
    let work = job();
    let bundle = unpack(&archive, dir.path(), &d, &work).unwrap();
    assert_eq!(work.verified_files.load(Ordering::Relaxed) as usize, d.manifest.files.len() + 1);
    assert_eq!(bundle.manifest.release_id, "signed-test");
    fs::write(&archive, b"corrupt").unwrap();
    assert!(unpack(&archive, dir.path(), &d, &job())
        .err()
        .unwrap()
        .to_string()
        .contains("signed size"));
}

#[test]
fn archives_never_materialize_links_or_traversal() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("malicious.tar.gz");
    let mut writer = tar::Builder::new(flate2::write::GzEncoder::new(
        File::create(&path).unwrap(),
        flate2::Compression::fast(),
    ));
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(tar::EntryType::Symlink);
    header.set_size(0);
    header.set_mode(0o777);
    writer
        .append_link(&mut header, "escape", "../../outside")
        .unwrap();
    writer.into_inner().unwrap().finish().unwrap();
    let mut d = descriptor();
    d.archive_bytes = fs::metadata(&path).unwrap().len();
    d.archive_sha256 = package::sha256(&path).unwrap();
    assert!(unpack(&path, root.path(), &d, &job())
        .err()
        .unwrap()
        .to_string()
        .contains("only regular files"));
    assert!(!root.path().join("bundle/escape").exists());
}

fn fixture() -> (tempfile::TempDir, Arc<Controller>) {
    let dir = tempfile::tempdir().unwrap();
    // Running a release of the signed fixture's record format (an earlier
    // one, T-140): what is checked here is the download, not the format.
    let initial = package::fixture_records(&dir.path().join("initial"), "initial",
        package::Schema { writes: 1, reads_min: 0, reads_max: 1 });
    let root = dir.path().join("managed");
    catalog::register(
        &root,
        &initial.path,
        &initial.manifest_sha256,
        "Local test",
        true,
    )
    .unwrap();
    package::atomic_json(
        &root.join("release-source.json"),
        &json!({"repository":"owner/repo","publicKey":config().public_key}),
    )
    .unwrap();
    let layout = Layout::open(&root).unwrap();
    let running = layout.release(&ReleaseRef::from(&initial)).unwrap();
    let ws = Workspace::new(dir.path().join("data"), "/fixture".into(), "unused".into()).unwrap();
    let mut controller = Controller::new(
        Some(layout),
        Some(running),
        Launch {
            port: 4492,
            data_dir: dir.path().join("data"),
            cwd: dir.path().into(),
            codex: "unused".into(),
        },
        Arc::new(WorkspaceRuntime(ws.clone())),
        ws.admission.clone(),
    )
    .unwrap();
    let files = [INDEX, SIGNATURE.as_bytes(), ARCHIVE];
    for (i, bytes) in files.into_iter().enumerate() {
        fs::write(dir.path().join(format!("asset-{}", i + 1)), bytes).unwrap();
    }
    let script = dir.path().join("gh-fixture.py");
    fs::write(&script, r#"#!/usr/bin/python3
import json,sys,time
from pathlib import Path
root=Path(__file__).parent
assert sys.argv[1:6] == ['api','--hostname','github.com','--method','GET']
if (root/'offline').exists():
 print('network unavailable secret diagnostic',file=sys.stderr);sys.exit(1)
endpoint=sys.argv[-1]
if endpoint.endswith('/releases?per_page=100'):
 names=['yuzuno-core-linux-x86_64.json','yuzuno-core-linux-x86_64.json.minisig','yuzuno-core-linux-x86_64.tar.gz']
 assets=[{'id':i+1,'name':n,'state':'uploaded','size':(root/f'asset-{i+1}').stat().st_size} for i,n in enumerate(names)]
 print(json.dumps([{'tag_name':'desktop-newer','draft':False,'prerelease':False,'published_at':'2026-10-15T00:00:00Z','assets':[]},{'tag_name':'core-test','draft':False,'prerelease':False,'published_at':'2026-10-14T00:00:00Z','assets':assets}]))
elif '/releases/assets/' in endpoint:
 number=endpoint.rsplit('/',1)[1]
 if number=='3' and (root/'slow').exists(): time.sleep(60)
 sys.stdout.buffer.write((root/f'asset-{number}').read_bytes())
else: raise AssertionError(endpoint)
"#).unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
    Arc::get_mut(&mut Arc::get_mut(&mut controller).unwrap().releases)
        .unwrap()
        .client
        .program = script.to_string_lossy().into();
    (dir, controller)
}
async fn wait(controller: &Controller, phase: &str) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let s = controller.releases.status();
            if s["phase"] == phase {
                return;
            }
            assert_ne!(s["phase"], "failed", "{s}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn signed_download_registers_only_then_requires_manual_prepare() {
    let (dir, c) = fixture();
    Releases::check(&c).unwrap();
    Releases::check(&c).unwrap();
    wait(&c, "available").await;
    assert_eq!(c.releases.status()["candidate"]["releaseId"], "signed-test");
    assert_eq!(c.releases.status()["via"], "gh");
    assert_eq!(c.releases.status()["candidate"]["source"], "owner/repo · core-test · Signature verified");
    Releases::download(&c, "signed-test").unwrap();
    Releases::download(&c, "signed-test").unwrap();
    wait(&c, "downloaded").await;
    c.check().await.unwrap();
    assert_eq!(
        c.status().await.unwrap()["candidates"][0]["releaseId"],
        "signed-test"
    );
    assert!(c
        .layout
        .as_ref()
        .unwrap()
        .journal()
        .unwrap()
        .operation
        .is_none());
    use std::os::unix::fs::MetadataExt;
    let managed = &c.layout.as_ref().unwrap().root;
    let incoming = managed.join("incoming/signed-test");
    let inode = fs::metadata(incoming.join("bin/yuzuno-workspace")).unwrap().ino();
    c.prepare("signed-test").await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while c.status().await.unwrap()["operation"]["phase"] != "prepared" {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(c.status().await.unwrap()["current"]["releaseId"], "initial");
    assert!(!incoming.exists());
    assert_eq!(fs::metadata(managed.join("releases/signed-test/bin/yuzuno-workspace")).unwrap().ino(), inode);
    fs::write(dir.path().join("offline"), "offline").unwrap();
    Releases::check(&c).unwrap();
    wait(&c, "failed").await;
    let s = c.releases.status();
    assert_eq!(s["candidate"]["releaseId"], "signed-test");
    assert!(!s.to_string().contains("secret diagnostic"));
}

#[tokio::test]
async fn a_changed_archive_of_the_signed_size_never_enters_the_catalog() {
    let (dir, c) = fixture();
    Releases::check(&c).unwrap();
    wait(&c, "available").await;
    let mut changed = ARCHIVE.to_vec();
    changed[0] ^= 1;
    fs::write(dir.path().join("asset-3"), changed).unwrap();
    Releases::download(&c, "signed-test").unwrap();
    wait(&c, "failed").await;
    assert!(c.releases.status()["error"].as_str().unwrap().contains("signed checksum"));
    assert!(!c.layout.as_ref().unwrap().root.join("incoming/signed-test").exists());
}

#[test]
fn extraction_rejects_a_file_that_differs_from_the_signed_entry() {
    let dir = tempfile::tempdir().unwrap();
    let archive = dir.path().join("archive");
    fs::write(&archive, ARCHIVE).unwrap();
    let mut d = descriptor();
    d.manifest.files.get_mut("web/index.html").unwrap().sha256 = "0".repeat(64);
    let error = unpack(&archive, dir.path(), &d, &job()).err().unwrap();
    assert!(error.to_string().contains("Archive file differs from its signed checksum: web/index.html"));
}

#[tokio::test]
async fn a_signed_out_gh_checks_and_downloads_the_public_way() {
    let (dir, mut c) = fixture();
    let github = stand_in::serve(|path, _| {
        let names = ["yuzuno-core-linux-x86_64.json", "yuzuno-core-linux-x86_64.json.minisig", "yuzuno-core-linux-x86_64.tar.gz"];
        let files = [INDEX, SIGNATURE.as_bytes(), ARCHIVE];
        if path == "/repos/owner/repo/releases?per_page=100" {
            let assets: Vec<_> = names.iter().zip(files).enumerate()
                .map(|(i, (name, bytes))| json!({"id":i+1,"name":name,"state":"uploaded","size":bytes.len()})).collect();
            return Answer::ok(json!([{"tag_name":"core-test","draft":false,"prerelease":false,"published_at":"2026-10-14T00:00:00Z","assets":assets}]).to_string());
        }
        // As GitHub does, each asset answers with a redirect to its file.
        match path.strip_prefix("/repos/owner/repo/releases/assets/").or_else(|| path.strip_prefix("/files/")) {
            Some(n) if path.starts_with("/repos/") => Answer::redirect(format!("/files/{n}")),
            Some(n) => n.parse::<usize>().ok().and_then(|n| files.get(n.wrapping_sub(1))).map_or(Answer::status(404), |b| Answer::ok(*b)),
            None => Answer::status(404),
        }
    });
    let script = dir.path().join("gh-signed-out");
    fs::write(&script, "#!/bin/sh\necho 'To get started with GitHub CLI, please run:  gh auth login' >&2\nexit 4\n").unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
    {
        let releases = Arc::get_mut(&mut Arc::get_mut(&mut c).unwrap().releases).unwrap();
        releases.client.program = script.to_string_lossy().into();
        releases.public = github.reader(&[]);
    }
    Releases::check(&c).unwrap();
    wait(&c, "available").await;
    let s = c.releases.status();
    assert_eq!((&s["via"], &s["candidate"]["releaseId"]), (&json!("public"), &json!("signed-test")));
    assert_eq!(s["candidate"]["source"], "owner/repo · core-test · Signature verified · public download");
    Releases::download(&c, "signed-test").unwrap();
    wait(&c, "downloaded").await;
    assert_eq!(c.releases.status()["via"], "public");
    c.check().await.unwrap();
    assert_eq!(c.status().await.unwrap()["candidates"][0]["releaseId"], "signed-test");
    let paths: Vec<_> = github.requests().iter().map(|head| head.split_whitespace().nth(1).unwrap().to_owned()).collect();
    assert_eq!(paths, ["/repos/owner/repo/releases?per_page=100", "/repos/owner/repo/releases/assets/1", "/files/1",
        "/repos/owner/repo/releases/assets/2", "/files/2", "/repos/owner/repo/releases/assets/3", "/files/3"]);
}

#[tokio::test]
async fn cancelled_download_leaves_no_candidate_and_releases_admission() {
    let (dir, c) = fixture();
    Releases::check(&c).unwrap();
    wait(&c, "available").await;
    fs::write(dir.path().join("slow"), "slow").unwrap();
    Releases::download(&c, "signed-test").unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    c.releases.cancel().unwrap();
    wait(&c, "cancelled").await;
    c.check().await.unwrap();
    assert!(c.status().await.unwrap()["candidates"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(c.admission.snapshot().in_flight, 0);
    assert!(!c
        .layout
        .as_ref()
        .unwrap()
        .updates()
        .join("release-download.json")
        .exists());
}

/// Opt-in transport acceptance only. A private Draft never enters production
/// discovery; call the same bounded gh reader, verifier and unpacker directly.
/// The host supplies a reviewed public key, exact Draft ID and disposable paths.
#[tokio::test]
#[ignore = "requires an explicitly authorized private Draft Release and isolated config"]
async fn private_draft_uses_real_gh_download_and_signature_verification() {
    let input = std::env::var("YUZUNO_RELEASE_ACCEPTANCE").expect("explicit acceptance config");
    let input: Value = serde_json::from_reader(File::open(input).unwrap()).unwrap();
    let value = |key: &str| input[key].as_str().unwrap();
    let root = Path::new(value("output"));
    let checkout = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    assert!(root.starts_with(checkout.join("target")));
    fs::create_dir(root).unwrap(); // never reuse a prior run
    let temporary = tempfile::Builder::new()
        .prefix("draft-")
        .tempdir_in(root)
        .unwrap();
    let config = Config {
        repository: value("repository").into(),
        public_key: value("publicKey").into(),
    };
    assert_eq!(
        crate::github::client::parse(&config.repository, false)
            .unwrap()
            .repo,
        config.repository
    );
    let initial = Bundle::verify(
        Path::new(value("initialBundle")),
        value("initialManifestSha256"),
    )
    .unwrap();
    let client = Client::default();
    let id = input["draftId"].as_u64().unwrap();
    let release = client
        .get(&format!("repos/{}/releases/{id}", config.repository))
        .await
        .unwrap();
    assert_eq!(
        release["draft"], true,
        "acceptance must not publish to the stable feed"
    );
    assert_eq!(release["tag_name"], value("tag"));
    let assets = release["assets"].as_array().unwrap();
    let prefix = format!("yuzuno-core-{}", package::platform());
    let progress = AtomicU64::new(0);
    let mut archive_size = 0;
    for (suffix, limit) in [
        ("json", MAX_DESCRIPTOR),
        ("json.minisig", 4096),
        ("tar.gz", MAX_ARCHIVE),
    ] {
        let (id, size) = asset(assets, &format!("{prefix}.{suffix}"), limit).unwrap();
        client
            .download(
                &format!("repos/{}/releases/assets/{id}", config.repository),
                &temporary.path().join(suffix),
                size,
                Duration::from_secs(300),
                &progress,
                None,
            )
            .await
            .unwrap();
        if suffix == "tar.gz" {
            archive_size = size;
        }
    }
    let descriptor = verify_descriptor(
        &config,
        &fs::read(temporary.path().join("json")).unwrap(),
        &fs::read_to_string(temporary.path().join("json.minisig")).unwrap(),
        &initial.manifest,
    )
    .unwrap();
    assert_eq!(descriptor.tag, value("tag"));
    assert_eq!(descriptor.archive_bytes, archive_size);
    assert_eq!(descriptor.archive_sha256, package::sha256(&temporary.path().join("tar.gz")).unwrap());
    let bundle = unpack(
        &temporary.path().join("tar.gz"),
        temporary.path(),
        &descriptor,
        &job(),
    )
    .unwrap();
    fs::write(root.join("receipt.json"), serde_json::to_vec_pretty(&json!({
        "passed":true,"transport":"official gh private draft","repository":config.repository,
        "draftId":id,"tag":descriptor.tag,"releaseId":bundle.manifest.release_id,
        "gitSha":bundle.manifest.git_sha,"archiveBytes":archive_size,
        "archiveSha256":descriptor.archive_sha256,"manifestSha256":bundle.manifest_sha256,
        "limits":"Direct bounded download/signature/unpack only; not stable discovery or application"
    })).unwrap()).unwrap();
}
