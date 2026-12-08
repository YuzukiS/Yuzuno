//! YN-260: Core's words around a reply from Home, as the production code
//! composes them, on the synthetic values of the R-73 audit (report yn-260
//! v7); printed for the measurement and held within a budget, as
//! project_requests/length_tests.rs does for a request's heads.
use super::*;
use crate::project_requests::length_tests::{shown, PROJECT};

const KEY: &str = "dem-34/layout";

fn ask(key: &str, title: &str, question: &str, state: &str) -> sections::Row {
    sections::Row {
        seq: 1, project_id: "p".into(), key: key.into(), live: true, kind: "ask".into(), version: 3,
        owner_id: "a".into(), owner_name: "A".into(),
        data: json!({"title": title, "ask": {"question": question, "reply": {}}}),
        ask_state: Some(state.into()), ask_since: None, replied_at: None, reply_text: None, deferred_until: None,
        updated_at: String::new(), updated_turn_id: None, history_reason: None, history_at: None, identity: 1, task_id: None,
        reply_images: vec![], reply_files: vec![], author_id: "a".into(), author_name: "A".into(), author_known: true,
    }
}

#[test]
fn words_around_a_reply_from_home_stay_short() {
    let layout = ask(KEY, "导出按钮放在哪里？", "导出按钮放在哪里？右上角还是工具栏里？", "open");
    let split = ask("dem-34/split", "另开一个请求？", "要把只读一遍阶段 Job 另开为一个请求吗？", "open");
    let proposal = crate::project_requests::Proposal {
        under: 12, identity: 1, version: 3, key: "dem-34/split".into(), title: "阶段 Job 只读一遍".into(),
        text: "每次访问只读一遍阶段 Job，按同一负载测前后。".into(),
    };
    let top = ("top".to_owned(), "右上角".to_owned());
    let note = "右上角是指标题栏那一行吗？";
    let card = "看起来不错，先这样。";
    let mut cases = vec![
        ("askReply", home::compose_answer(PROJECT, &layout, Some(&top), "", None), "右上角 (top)".to_owned(), 300),
        ("askNote", home::compose_note(PROJECT, &layout, note), note.to_owned(), 250),
        ("cardReply", home::compose_bound_card(PROJECT, "dem-34", 3, "导出按钮", Some("DEM-34"), card), card.to_owned(), 150),
    ];
    // A proposal's options as the guide's example labels them (brief_guide ask).
    for (id, option, label, budget) in [("proposalNew", "new", "新建请求并关联", 540), ("proposalMerge", "merge", "并入此请求", 400),
        ("proposalLater", "later", "先记下", 410)] {
        let chosen = (option.to_owned(), label.to_owned());
        let text = format!("{}{}", home::compose_answer(PROJECT, &split, Some(&chosen), "", None), home::proposal_said(&proposal, Some(&chosen)));
        cases.push((id, text, format!("{label} ({option})"), budget));
    }
    for (id, text, user, budget) in cases {
        let core = shown(id, &text, &user);
        assert!(text.contains(&user), "{id}: the user's answer is in it");
        assert!(core <= budget, "{id}: Core adds {core} characters, more than {budget}: {text}");
    }
}
