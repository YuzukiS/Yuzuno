//! YN-296 slice 1c: what a widget shows is mapped by Core from its source's
//! answer, and only finite numbers become values or history. Synthetic data.
use super::{
    map::{self, MapFailure, MAX_POINTS},
    spec::{self, Display},
};
use serde_json::{json, Value};

fn display(value: Value) -> Display {
    let definition = json!({"spec":1,"title":"Synthetic","intervalMinutes":30,"size":"small",
        "source":{"type":"http","url":"https://weather.example.test/v1/now","headers":{},"secretHeaders":{}},"display":value});
    spec::parse(&definition).unwrap().display
}

fn weather() -> Display {
    display(json!({"metrics":[{"label":"Now","path":"/current/temp","unit":"°C","decimals":1},{"label":"Humidity","path":"/current/rh"}],
        "line":{"label":"Next hours","x":"/hourly/time","y":"/hourly/temp","unit":"°C"},"history":{"path":"/current/temp","label":"Now"}}))
}

#[test]
fn metrics_a_line_and_a_history_value_come_from_the_answer() {
    let answer = json!({"current":{"temp":6.4321,"rh":81},"hourly":{"time":["09:00","10:00"],"temp":[5.1,6.4]}});
    let mapped = map::map(&weather(), &answer, None).unwrap();
    assert_eq!(mapped.point, Some(6.4321), "history keeps the value as read");
    let elements = &mapped.body["elements"];
    assert_eq!(mapped.body["root"], "r");
    assert_eq!(elements["r"], json!({"type":"Group","props":{},"children":["m","c"]}));
    assert_eq!(elements["m"]["props"]["items"], json!([{"label":"Now","value":6.4,"unit":"°C"},{"label":"Humidity","value":81.0}]));
    assert_eq!(elements["c"]["type"], "LineChart");
    assert_eq!(elements["c"]["props"]["series"], json!([{"name":"Next hours","points":[["09:00",5.1],["10:00",6.4]]}]));
    assert_eq!(elements["c"]["props"]["y"], json!({"label":"temp","unit":"°C"}));
    // The snapshot before gives each metric its previous value.
    let next = json!({"current":{"temp":7.0,"rh":80},"hourly":{"time":[9,10],"temp":[5.0,6.0]}});
    let again = map::map(&weather(), &next, Some(&mapped.body)).unwrap();
    assert_eq!(again.body["elements"]["m"]["props"]["items"][0], json!({"label":"Now","value":7.0,"unit":"°C","previous":6.4}));
    assert_eq!(again.body["elements"]["c"]["props"]["series"][0]["points"], json!([[9,5.0],[10,6.0]]), "an x may be a number");
    // Without a line or history, only the metrics.
    let plain = display(json!({"metrics":[{"label":"Now","path":"/current/temp"}]}));
    let mapped = map::map(&plain, &answer, None).unwrap();
    assert_eq!((mapped.point, mapped.body["elements"]["r"]["children"].clone()), (None, json!(["m"])));
}

#[test]
fn a_redacted_key_or_any_other_non_number_is_a_type_failure_never_a_value() {
    let good = json!({"current":{"temp":6.4,"rh":81},"hourly":{"time":["09:00","10:00"],"temp":[5.1,6.4]}});
    assert!(map::map(&weather(), &good, None).is_ok());
    let cases: Vec<(&str, Value, MapFailure)> = vec![
        // A key the source echoed as a number, already redacted by the reader.
        ("/current/temp", json!("[redacted]"), MapFailure::Type),
        ("/current/rh", json!("[redacted]"), MapFailure::Type),
        ("/hourly/temp", json!([5.1, "[redacted]"]), MapFailure::Type),
        ("/current/temp", json!("6.4"), MapFailure::Type),
        ("/current/temp", json!(true), MapFailure::Type),
        ("/current/temp", Value::Null, MapFailure::Type),
        ("/current/temp", json!({"value": 6.4}), MapFailure::Type),
        ("/hourly/temp", json!([5.1]), MapFailure::Type),
        ("/hourly/temp", json!(6.4), MapFailure::Type),
        ("/hourly/time", json!(["09:00", null]), MapFailure::Type),
        ("/hourly/time", json!(["09:00", "x".repeat(65)]), MapFailure::Type),
        ("/hourly/time", json!([]), MapFailure::Type),
    ];
    for (path, value, expected) in cases {
        let mut answer = good.clone();
        *answer.pointer_mut(path).unwrap() = value.clone();
        if path == "/hourly/time" && value.as_array().is_some_and(Vec::is_empty) {
            answer["hourly"]["temp"] = json!([]);
        }
        assert_eq!(map::map(&weather(), &answer, None).unwrap_err(), expected, "{path} = {value}");
    }
    let mut missing = good.clone();
    missing["current"].as_object_mut().unwrap().remove("rh");
    assert_eq!(map::map(&weather(), &missing, None).unwrap_err(), MapFailure::Missing);
    assert_eq!(MapFailure::Missing.code(), "mapping_missing");
    assert_eq!(MapFailure::Type.code(), "mapping_type");
    // A line longer than the Brief's chart is no line.
    let long = json!({"current":{"temp":1,"rh":1},"hourly":{"time":(0..=MAX_POINTS).collect::<Vec<_>>(),
        "temp":vec![1.0; MAX_POINTS + 1]}});
    assert_eq!(map::map(&weather(), &long, None).unwrap_err(), MapFailure::Type);
    // Only the history value redacted still fails the whole read.
    let history = display(json!({"metrics":[{"label":"Now","path":"/current/rh"}],"history":{"path":"/current/temp","label":"Now"}}));
    let mut answer = good;
    answer["current"]["temp"] = json!("[redacted]");
    assert_eq!(map::map(&history, &answer, None).unwrap_err(), MapFailure::Type);
}
