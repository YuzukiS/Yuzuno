//! YN-248 ⑦: a status's asOf says when its facts were checked, never later
//! than now. More than five minutes ahead is refused, before commit and on
//! the write, by put and by an edit or patch that sends status; within five
//! minutes is clock difference and accepted.
use super::*;

fn status_put(key: &str, as_of: &str) -> Value {
    json!({"op":"put","key":key,"kind":"status","title":"Build","status":{"asOf":as_of,"validFor":3600},"body":{"root":"body","elements":{
        "body":{"type":"BriefBody","props":{},"children":["text"]},"text":{"type":"Markdown","props":{"text":"Building."}}}}})
}

fn from_now(seconds: i64) -> String {
    (chrono::Utc::now() + chrono::Duration::seconds(seconds)).to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

#[tokio::test]
async fn a_put_whose_as_of_is_an_hour_ahead_is_refused_and_one_a_minute_ahead_is_taken() {
    let (_dir, ws, project) = lab();
    let ahead = from_now(3600);
    let mut checked = input("pre", 0, vec![status_put("build", &ahead)]);
    checked["validateOnly"] = json!(true);
    let preview = accept(&ws, "a", checked).await;
    assert_eq!(preview["valid"], false, "{preview}");
    let rejected = reject(&ws, "a", input("ahead", 0, vec![status_put("build", &ahead)])).await;
    assert_eq!(codes(&rejected), ["invalid_field"]);
    let problem = &rejected["problems"][0];
    assert_eq!(problem["path"], "changes[0].status.asOf");
    let reason = problem["reason"].as_str().unwrap();
    assert!(reason.contains(&ahead) && reason.contains("never later than now") && reason.contains("with Z or with its offset"), "{reason}");
    assert_eq!(version(&ws, &project), 0, "nothing written");
    // A minute ahead is clock difference; so is a time written with its offset that is now.
    accept(&ws, "a", input("near", 0, vec![status_put("build", &from_now(60))])).await;
    let offset = (chrono::Utc::now().with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap())).to_rfc3339_opts(chrono::SecondsFormat::Secs, false);
    accept(&ws, "a", input("offset", version(&ws, &project), vec![status_put("build", &offset)])).await;
}

#[tokio::test]
async fn an_edit_or_patch_that_sends_an_as_of_ahead_is_refused_and_one_that_sends_none_is_stamped_now() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("v1", 0, vec![status_put("build", &from_now(0))])).await;
    let ahead = from_now(8 * 3600);
    let edit = json!({"op":"edit","key":"build","status":{"asOf":ahead,"validFor":3600}});
    let rejected = reject(&ws, "a", input("edit", version(&ws, &project), vec![edit])).await;
    assert_eq!((codes(&rejected), rejected["problems"][0]["path"].clone()), (vec!["invalid_field".to_owned()], json!("changes[0].status.asOf")));
    let patch = json!({"op":"patch","key":"build","patch":[{"op":"replace","path":"/elements/text/props/text","value":"Built."}],
        "status":{"asOf":ahead,"validFor":3600}});
    let rejected = reject(&ws, "a", input("patch", version(&ws, &project), vec![patch])).await;
    assert_eq!(rejected["problems"][0]["path"], "changes[0].status.asOf", "{rejected}");
    // Without status, an edit is current as of its write, as before.
    let edit = json!({"op":"edit","key":"build","elements":{"text":{"type":"Markdown","props":{"text":"Built."}}}});
    accept(&ws, "a", input("plain", version(&ws, &project), vec![edit])).await;
}
