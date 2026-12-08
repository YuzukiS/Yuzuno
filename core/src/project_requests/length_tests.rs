//! YN-260: Core's words before the user's, as the production code composes
//! them, on the synthetic values of the R-73 audit (report yn-260 v7). Each
//! message is printed for the measurement (`cargo test --lib length_tests
//! -- --nocapture` prints a `YN260 {json}` line each) and held within a budget,
//! so the heads stay short.
use super::routes::{hand_off_head, Ctx};
use super::*;

pub(crate) const PROJECT: &str = "demo";
const WORDS: &str = "把导出按钮放到右上角，并在手机上也能看到。";
const FOLLOW: &str = "手机上还是看不到。";
const PROPOSED: &str = "每次访问只读一遍阶段 Job，按同一负载测前后。";

/// Prints what a measurement reads, and returns Core's part of `text`, in
/// characters: all but the user's words.
pub(crate) fn shown(id: &str, text: &str, user: &str) -> usize {
    println!("YN260 {}", json!({"id":id,"text":text,"user":user}));
    text.chars().count() - user.chars().count()
}

fn sent(head: &str, words: &str) -> String {
    message("m", head, words, None, &[], None).text
}

#[test]
fn heads_before_a_requests_words_stay_short() {
    let desk = [("DEM-34".to_owned(), "Designer".to_owned())];
    // YN-269: the report the follow-up was written beside.
    let about = About { section_id: 41, key: "dem-34".into(), version: 3, title: "导出按钮评审".into() };
    let ctx = Ctx {
        workspace: "11111111-2222-4333-8444-555555555555".into(), project: "66666666-7777-4888-9999-000000000000".into(),
        name: PROJECT.into(), front: "Front Desk".into(), todo: vec![], given: 0,
        request: Request {
            id: "r".into(), n: 12, text: WORDS.into(), text_blocks: None, title: None, created_at: String::new(),
            front_agent_id: "desk".into(), message_id: "m".into(), state: "open".into(), images: vec![], files: vec![], confirmed_at: None,
        },
    };
    let file = crate::input_files::FileRef { id: "0".repeat(64), name: "report.pdf".into(), bytes: 2_400_000 };
    let path = format!("/home/demo/.local/share/yuzuno/workspace/input-files/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/{}/report.pdf", "0".repeat(64));
    for (id, text, user, budget) in [
        ("request", sent(&request_head(PROJECT, 12), WORDS), WORDS, 125),
        ("followUp", sent(&follow_up_head(PROJECT, 12, 2, Some(&desk), None), FOLLOW), FOLLOW, 310),
        ("followUpNoTask", sent(&follow_up_head(PROJECT, 12, 2, Some(&[]), None), FOLLOW), FOLLOW, 220),
        ("followUpAbout", sent(&follow_up_head(PROJECT, 12, 2, Some(&desk), Some(&about)), FOLLOW), FOLLOW, 375),
        ("followUpNotDesk", sent(&follow_up_head(PROJECT, 12, 2, None, None), FOLLOW), FOLLOW, 90),
        ("handOff", sent(&hand_off_head(&ctx, "DEM-34"), WORDS), WORDS, 165),
        ("proposal", sent(&proposal_head(PROJECT, 13, 12, "dem-34/split"), PROPOSED), PROPOSED, 235),
        ("split", sent(&split_head(PROJECT, 13, 12, 2), FOLLOW), FOLLOW, 210),
        ("fileNotice", crate::input_files::with_notice("总结一下附件。", &[path], &[file]), "总结一下附件。", 270),
    ] {
        let core = shown(id, &text, user);
        // The words end a head's message; a file notice follows them.
        assert!(text.ends_with(user) || text.starts_with(user), "{id}: the user's words are whole in it");
        assert!(core <= budget, "{id}: Core adds {core} characters, more than {budget}: {text}");
    }
}
