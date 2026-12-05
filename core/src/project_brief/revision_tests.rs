//! YN-248 ①: a report put again whole keeps what its last version showed.
//!
//! The fixture is a synthetic stand-in for YN-246 v6 → v7: v6 led its card
//! with a Table, had Findings in a folded detail and Sources under the root;
//! v7, put again to reword it, was one Markdown block with a file. Each case
//! of the acceptance is here, through brief_update as an Agent calls it:
//! the card's figure gone, a block only in the body gone, a block replaced by
//! an equivalent form, and a report that was text to begin with; and the
//! same for a report the user marked seen and the Agent puts again.
use super::*;

const KEY: &str = "mcp-review";

fn v6_body() -> Value {
    json!({"root":"body","elements":{
        "body":{"type":"BriefBody","props":{"summary":{"lead":"lead","visual":"items","size":"wide"},"details":["more"]},
            "children":["lead","items","more","sources"]},
        "lead":{"type":"Markdown","props":{"text":"Seven problems; the first three are structural."}},
        "items":{"type":"Table","props":{"id":"items","title":"By impact","columns":[{"key":"item","label":"Item"},{"key":"kind","label":"Kind"}],
            "rows":[{"id":"p1","cells":{"item":"Splitting a request","kind":"structural"}},{"id":"p2","cells":{"item":"Own request","kind":"structural"}}]}},
        "more":{"type":"Group","props":{"title":"Each problem"},"children":["findings"]},
        "findings":{"type":"Findings","props":{"items":[{"id":"f1","source":"routes.rs:112","severity":"high","text":"No entry to open a request."}]}},
        "sources":{"type":"Sources","props":{"items":[{"id":"s1","label":"Public main","href":"https://example.com/main"}]}},
    }})
}

fn v6() -> Value {
    json!({"op":"put","key":KEY,"kind":"report","title":"MCP review: seven problems","body":v6_body()})
}

/// What v7 sent: the whole report as Markdown, the memo as a file.
fn v7() -> Value {
    json!({"op":"put","key":KEY,"kind":"report","title":"MCP review: seven problems, shorter step names","size":"wide",
        "markdown":"Seven problems; the first is the brief_update description.\n\n| Item | Kind |\n|---|---|\n| Splitting a request | structural |"})
}

fn body_now(ws: &Workspace, project: &str) -> Value {
    sections::live_key(&ws.store.db.read().unwrap(), project, KEY).unwrap().unwrap().data["body"].clone()
}

fn problem_of(rejected: &Value) -> &Value {
    let problems = rejected["problems"].as_array().unwrap();
    assert_eq!(problems.len(), 1, "{rejected}");
    &problems[0]
}

#[tokio::test]
async fn a_markdown_put_over_a_live_report_with_a_figure_is_refused_naming_what_it_drops_and_how_to_keep_it() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("v6", 0, vec![v6()])).await;
    let before = version(&ws, &project);
    // The pre-check says it before anything is written ...
    let mut checked = input("v7-check", before, vec![v7()]);
    checked["validateOnly"] = json!(true);
    let preview = accept(&ws, "a", checked).await;
    assert_eq!(preview["valid"], false, "{preview}");
    assert_eq!(codes(&preview), ["visual_dropped"]);
    // ... and the write itself refuses it, writing nothing.
    let rejected = reject(&ws, "a", input("v7", before, vec![v7()])).await;
    let problem = problem_of(&rejected);
    assert_eq!(problem["code"], "visual_dropped");
    assert_eq!(problem["path"], "changes[0].markdown");
    assert_eq!(problem["guide"], "brief_guide sections");
    let reason = problem["reason"].as_str().unwrap();
    for named in ["report mcp-review whole", "last version (1)", "the card's figure (summary.visual: Table items)", "Findings findings",
        "Sources sources", "{op:\"edit\", key:\"mcp-review\"", "name the figure as summary.visual",
        "drops:[\"summary.visual\",\"items\",\"findings\",\"sources\"]"]
    {
        assert!(reason.contains(named), "{named} in {reason}");
    }
    assert_eq!(preview["problems"][0]["reason"], problem["reason"], "the pre-check and the write say the same");
    assert_eq!(version(&ws, &project), before, "nothing written");
    assert_eq!(body_now(&ws, &project), v6_body(), "v6 stays whole");
}

#[tokio::test]
async fn an_edit_rewords_the_report_and_keeps_its_figure_details_sources_and_files() {
    let (_dir, ws, project) = lab();
    let mut first = v6();
    first["attachments"] = json!([{"name":"memo","url":"https://example.com/memo","caption":"The memo"}]);
    accept(&ws, "a", input("v6", 0, vec![first])).await;
    let edit = json!({"op":"edit","key":KEY,"elements":{"lead":{"type":"Markdown","props":{"text":"Seven problems; step names 10-20 characters."}}}});
    accept(&ws, "a", input("v7", version(&ws, &project), vec![edit])).await;
    let mut expected = v6_body();
    expected["elements"]["lead"]["props"]["text"] = json!("Seven problems; step names 10-20 characters.");
    assert_eq!(body_now(&ws, &project), expected);
    let kept = sections::live_key(&ws.store.db.read().unwrap(), &project, KEY).unwrap().unwrap();
    assert_eq!(kept.data["attachments"][0]["name"], "memo");
    assert_eq!(kept.version, 2);
    // So does a patch of one cell.
    let patch = json!({"op":"patch","key":KEY,"patch":[{"op":"replace","path":"/elements/items/props/rows/@p2/cells/kind","value":"text"}]});
    accept(&ws, "a", input("v8", version(&ws, &project), vec![patch])).await;
    let now = body_now(&ws, &project);
    assert_eq!(now["elements"]["items"]["props"]["rows"][1]["cells"]["kind"], "text");
    assert_eq!(now["elements"]["body"], expected["elements"]["body"]);
}

#[tokio::test]
async fn drops_let_a_put_leave_out_what_it_names_on_purpose_and_no_more() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("v6", 0, vec![v6()])).await;
    let mut some = v7();
    some["drops"] = json!(["items", "findings"]);
    let rejected = reject(&ws, "a", input("v7a", version(&ws, &project), vec![some])).await;
    // The figure went with its block; Sources are still unnamed.
    let reason = problem_of(&rejected)["reason"].as_str().unwrap().to_owned();
    assert!(reason.contains("leaves out: Sources sources.") && reason.contains("drops:[\"sources\"]"), "{reason}");
    let mut all = v7();
    all["drops"] = json!(["summary.visual", "items", "findings", "sources"]);
    accept(&ws, "a", input("v7b", version(&ws, &project), vec![all])).await;
    // Simplified on purpose: v7 is written (the stand-in validator builds no body from its markdown);
    // drops is the put's, never the section's.
    let kept = sections::live_key(&ws.store.db.read().unwrap(), &project, KEY).unwrap().unwrap();
    assert_eq!(kept.version, 2, "{}", kept.data);
    assert_eq!(kept.data["title"], v7()["title"], "{}", kept.data);
    assert!(kept.data.get("drops").is_none(), "{}", kept.data);
    // An edit or patch takes no drops; a put's must be names.
    let edit = json!({"op":"edit","key":KEY,"elements":{"text":{"type":"Markdown","props":{"text":"x"}}},"drops":["x"]});
    assert_eq!(codes(&reject(&ws, "a", input("e", version(&ws, &project), vec![edit])).await), ["invalid_change"]);
    let mut bad = v7();
    bad["drops"] = json!("summary.visual");
    let rejected = reject(&ws, "a", input("d", version(&ws, &project), vec![bad])).await;
    assert_eq!(problem_of(&rejected)["path"], "changes[0].drops");
}

#[tokio::test]
async fn a_kept_card_figure_still_names_a_block_that_was_only_in_the_body() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("v6", 0, vec![v6()])).await;
    let mut next = v6();
    let elements = next["body"]["elements"].as_object_mut().unwrap();
    elements.remove("more");
    elements.remove("findings");
    elements["body"]["props"]["details"] = json!([]);
    elements["body"]["children"] = json!(["lead", "items", "sources"]);
    let rejected = reject(&ws, "a", input("v7", version(&ws, &project), vec![next])).await;
    let problem = problem_of(&rejected);
    assert_eq!(problem["path"], "changes[0].body");
    let reason = problem["reason"].as_str().unwrap();
    assert!(reason.contains("leaves out: Findings findings.") && !reason.contains("card's figure"), "{reason}");
    assert!(reason.contains("drops:[\"findings\"]"), "{reason}");
}

#[tokio::test]
async fn an_equivalent_form_is_accepted_as_it_is() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("v6", 0, vec![v6()])).await;
    // The table as a chart on the card, the findings as a checklist, the sources kept.
    let next = json!({"op":"put","key":KEY,"kind":"report","title":"MCP review","body":{"root":"body","elements":{
        "body":{"type":"BriefBody","props":{"summary":{"lead":"lead","visual":"chart","size":"wide"}},"children":["lead","chart","list","sources"]},
        "lead":{"type":"Markdown","props":{"text":"Seven problems."}},
        "chart":{"type":"BarChart","props":{"id":"by-kind","x":{"label":"Kind"},"y":{"label":"Problems"},"series":[{"name":"n","points":[["structural",3]]}]}},
        "list":{"type":"Checklist","props":{"items":[{"id":"f1","text":"No entry to open a request.","done":false}]}},
        "sources":{"type":"Sources","props":{"items":[{"id":"s1","label":"Public main","href":"https://example.com/main"}]}},
    }}});
    accept(&ws, "a", input("v7", version(&ws, &project), vec![next])).await;
    assert_eq!(body_now(&ws, &project)["elements"]["chart"]["type"], "BarChart");
}

#[tokio::test]
async fn a_report_that_was_text_and_a_new_report_are_never_judged() {
    let (_dir, ws, project) = lab();
    let note = |text: &str| json!({"op":"put","key":"note","kind":"report","title":"core.25 is out","markdown":text,"size":"small"});
    accept(&ws, "a", input("n1", 0, vec![note("**core.25** is installed.")])).await;
    accept(&ws, "a", input("n2", version(&ws, &project), vec![note(&"A much longer note. ".repeat(80))])).await;
    accept(&ws, "a", input("n3", version(&ws, &project), vec![note("Short again.")])).await;
    // A status that led with a Plan becomes its Task's report: another kind, not a revision.
    let mut status = v6();
    status["kind"] = json!("status");
    status["key"] = json!("work");
    status["status"] = json!({"asOf":now(),"validFor":3600});
    accept(&ws, "a", input("s1", version(&ws, &project), vec![status])).await;
    let mut report = v7();
    report["key"] = json!("work");
    accept(&ws, "a", input("s2", version(&ws, &project), vec![report])).await;
    // A put after the owner removed the report starts afresh.
    accept(&ws, "a", input("v6", version(&ws, &project), vec![v6()])).await;
    accept(&ws, "a", input("rm", version(&ws, &project), vec![op("remove", KEY)])).await;
    accept(&ws, "a", input("v7", version(&ws, &project), vec![v7()])).await;
}

#[tokio::test]
async fn a_seen_report_put_again_under_its_key_is_held_to_the_version_the_user_saw_which_brief_get_returns_under_left() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("v6", 0, vec![v6()])).await;
    sections::mark_seen(&ws.store, &project, &[(KEY.into(), 1)]).unwrap();
    assert_eq!(section(&brief(&ws, "a"), KEY), &Value::Null, "it left the live Brief");
    // The Agent that writes v7 may be another one (a lead), with no copy of v6.
    let rejected = reject(&ws, "b", input("v7", version(&ws, &project), vec![v7()])).await;
    let reason = problem_of(&rejected)["reason"].as_str().unwrap().to_owned();
    for named in ["last version (1, marked seen)", "the card's figure (summary.visual: Table items)",
        "brief_get keys:[\"mcp-review\"] returns that version under left", "drops:[\"summary.visual\",\"items\",\"findings\",\"sources\"]"]
    {
        assert!(reason.contains(named), "{named} in {reason}");
    }
    assert!(!reason.contains("op:\"edit\""), "edit needs a live section: {reason}");
    // It reads the version the user saw whole, and copies what it keeps.
    let read = get(&ws.store, Some("b"), &json!({"keys":[KEY]})).unwrap();
    assert_eq!(read["missingKeys"], json!([KEY]));
    let left = &read["left"][0];
    assert_eq!(left["key"], KEY);
    assert_eq!(left["version"], 1);
    assert_eq!(left["left"]["reason"], "seen");
    assert_eq!(left["body"], v6_body());
    let mut v7 = v7();
    v7.as_object_mut().unwrap().remove("markdown");
    v7.as_object_mut().unwrap().remove("size");
    let mut body = left["body"].clone();
    body["elements"]["lead"]["props"]["text"] = json!("Seven problems; step names 10-20 characters.");
    v7["body"] = body;
    accept(&ws, "b", input("v7-kept", version(&ws, &project), vec![v7])).await;
    assert_eq!(body_now(&ws, &project)["elements"]["items"]["type"], "Table", "v7 keeps v6's figure");
    // A key no live or kept section ever had is only missing.
    let read = get(&ws.store, Some("b"), &json!({"keys":["never"]})).unwrap();
    assert_eq!(read["missingKeys"], json!(["never"]));
    assert!(read.get("left").is_none(), "{read}");
}

/// With the generated validator as Core runs it: the refusal comes before the
/// faces are read; the edit that keeps the table answers with the card it
/// writes at 1440 px and at 390 px, its figure still the table.
#[tokio::test]
async fn the_generated_validator_tells_the_kept_card_its_table_wide_and_on_a_phone() {
    let (_dir, ws, _project) = lab();
    let checker = Checker::Node(Arc::new(crate::results::Validator::from_env()));
    update::update(&ws, &checker, "a", input("v6", 0, vec![v6()])).await.unwrap().unwrap();
    let rejected = update::update(&ws, &checker, "a", input("v7", 1, vec![v7()])).await.unwrap().unwrap_err();
    assert_eq!(codes(&rejected), ["visual_dropped"]);
    let edit = json!({"op":"edit","key":KEY,"elements":{"lead":{"type":"Markdown","props":{"text":"Seven problems; step names 10-20 characters."}}}});
    let answer = update::update(&ws, &checker, "a", input("v7-edit", 1, vec![edit])).await.unwrap().unwrap();
    let card = &answer["cards"][0];
    assert_eq!(card["key"], KEY, "{answer}");
    assert_eq!(card["visual"]["from"], "named", "{card}");
    assert_eq!(card["visual"]["type"], "Table", "{card}");
    assert!(card["wide"].is_object() && card["phone"].is_object(), "{card}");
}
