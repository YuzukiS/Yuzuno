//! R-130, YN-309: the weather widget (spec 3). Its definition names places
//! only; Core writes its one read of Open-Meteo, keeps a typed snapshot of
//! the answer, searches places for the user and keeps the place the widget
//! shows first. A Workspace in a temporary folder; every read goes to a
//! stand-in on 127.0.0.1 through the test network (fetch.rs `TestNet`), and
//! each test looks at the widgets itself (`schedule::tick`). The places are
//! public cities; every answer is synthetic and no model is started.
use super::{
    authorize::{self, Offer},
    chain,
    fetch::TestNet,
    limits::{self, Limits},
    map::MapFailure,
    schedule::{self, Trial},
    secrets::Keys,
    spec::{self, Place},
    store::{self, RunStatus, State},
    tools, weather,
};
use crate::{
    model::AgentDetail,
    server,
    updates::public_github::stand_in::{self, Answer},
    workspace::Workspace,
};
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use chrono::{Duration as Span, Utc};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    net::SocketAddr,
    path::Path,
    sync::{atomic::Ordering, Arc, Mutex},
    time::Duration,
};
use tower::ServiceExt;

const FORECAST_HOST: &str = "api.open-meteo.com";
const SEARCH_HOST: &str = "geocoding-api.open-meteo.com";
const FORECAST_PATH: &str = "/v1/forecast";
const SEARCH_PATH: &str = "/v1/search";
const AGENT: &str = "agent-weather-a";
/// 2026-12-30T00:00:00Z.
const START: i64 = 1_798_588_800;
const HOUR: i64 = 3600;
const DAY: i64 = 86_400;

fn berlin() -> Value {
    json!({"id": "berlin", "name": "Berlin", "region": "Germany", "latitude": 52.52, "longitude": 13.41, "timezone": "Europe/Berlin"})
}

fn sydney() -> Value {
    json!({"id": "sydney", "name": "Sydney", "region": "New South Wales, Australia", "latitude": -33.87, "longitude": 151.21,
        "timezone": "Australia/Sydney"})
}

fn definition(places: Value) -> Value {
    json!({"spec": 3, "title": "Weather", "intervalMinutes": 30, "size": "small", "source": {"type": "weather", "places": places},
        "display": {}})
}

/// The design's two places, Berlin first.
fn two() -> Value {
    definition(json!([berlin(), sydney()]))
}

/// A definition of spec 1 reading one value of Open-Meteo, as a widget
/// before spec 3 would.
fn spec_1() -> Value {
    json!({"spec": 1, "title": "Berlin now", "intervalMinutes": 30, "size": "small",
        "source": {"type": "http", "url": "https://api.open-meteo.com/v1/forecast?latitude=52.52&longitude=13.41&current=temperature_2m"},
        "display": {"metrics": [{"label": "Now", "path": "/current/temperature_2m", "unit": "°C"}]}})
}

/// `value` with `pointer` set to `to`, a field added if its object has none.
fn with(mut value: Value, pointer: &str, to: Value) -> Value {
    let (parent, field) = pointer.rsplit_once('/').unwrap_or_else(|| panic!("{pointer}"));
    match value.pointer_mut(parent).unwrap_or_else(|| panic!("{pointer}")) {
        Value::Object(object) => {
            object.insert(field.to_owned(), to);
        }
        Value::Array(items) => items[field.parse::<usize>().unwrap_or_else(|_| panic!("{pointer}"))] = to,
        _ => panic!("{pointer}"),
    }
    value
}

/// `value` without the field at `pointer`.
fn without(mut value: Value, pointer: &str) -> Value {
    let (parent, field) = pointer.rsplit_once('/').unwrap_or_else(|| panic!("{pointer}"));
    value.pointer_mut(parent).and_then(Value::as_object_mut).unwrap_or_else(|| panic!("{pointer}")).remove(field);
    value
}

fn code(error: &anyhow::Error) -> String {
    error.to_string().split(':').next().unwrap().to_string()
}

fn refusal(value: &Value) -> String {
    code(&spec::parse(value).unwrap_err())
}

fn places(value: &Value) -> Vec<Place> {
    spec::parse(value).unwrap().source.places
}

/// Open-Meteo's answer for one place, `offset` seconds from UTC: its
/// current conditions at `start`, 36 hours from then and 8 days from then.
fn forecast_at(start: i64, offset: i64, temperature: f64) -> Value {
    let hours: Vec<i64> = (0..36).map(|i| start + i * HOUR).collect();
    let days: Vec<i64> = (0..8).map(|i| start + i * DAY).collect();
    json!({
        "latitude": 52.52, "longitude": 13.419998, "generationtime_ms": 0.12, "utc_offset_seconds": offset,
        "timezone": "Europe/Berlin", "timezone_abbreviation": "GMT+1", "elevation": 38.0,
        "current_units": {"time": "unixtime", "interval": "seconds", "temperature_2m": "°C", "apparent_temperature": "°C",
            "weather_code": "wmo code", "is_day": "", "wind_speed_10m": "km/h", "wind_direction_10m": "°", "wind_gusts_10m": "km/h",
            "relative_humidity_2m": "%", "uv_index": ""},
        "current": {"time": start, "interval": 900, "temperature_2m": temperature, "apparent_temperature": temperature - 2.5,
            "weather_code": 61, "is_day": 0, "wind_speed_10m": 12.4, "wind_direction_10m": 250, "wind_gusts_10m": 30.2,
            "relative_humidity_2m": 87, "uv_index": 0.0},
        "hourly_units": {"time": "unixtime", "temperature_2m": "°C", "weather_code": "wmo code", "precipitation_probability": "%",
            "precipitation": "mm", "is_day": ""},
        "hourly": {
            "time": hours,
            "temperature_2m": (0..36).map(|i| temperature + f64::from(i) * 0.1).collect::<Vec<_>>(),
            "weather_code": vec![61; 36],
            "precipitation_probability": (0..36).map(|i| (i * 7) % 101).collect::<Vec<_>>(),
            "precipitation": (0..36).map(|i| if i % 5 == 0 { 0.4 } else { 0.0 }).collect::<Vec<_>>(),
            "is_day": (0..36).map(|i| i32::from((8..16).contains(&(i % 24)))).collect::<Vec<_>>(),
        },
        "daily_units": {"time": "unixtime", "weather_code": "wmo code", "temperature_2m_max": "°C", "temperature_2m_min": "°C",
            "precipitation_probability_max": "%", "precipitation_sum": "mm", "sunrise": "unixtime", "sunset": "unixtime",
            "uv_index_max": ""},
        "daily": {
            "time": days,
            "weather_code": vec![61; 8],
            "temperature_2m_max": vec![temperature + 3.0; 8],
            "temperature_2m_min": vec![temperature - 3.0; 8],
            "precipitation_probability_max": vec![80; 8],
            "precipitation_sum": vec![2.4; 8],
            "sunrise": days.iter().map(|day| day + 8 * HOUR).collect::<Vec<_>>(),
            "sunset": days.iter().map(|day| day + 16 * HOUR).collect::<Vec<_>>(),
            "uv_index_max": vec![1.2; 8],
        },
    })
}

/// Berlin's answer, an hour from UTC.
fn forecast(temperature: f64) -> Value {
    forecast_at(START, HOUR, temperature)
}

/// Open-Meteo's answer for `two`: Berlin, then Sydney, eleven hours from UTC.
fn both(temperature: f64) -> Value {
    json!([forecast(temperature), forecast_at(START, 11 * HOUR, temperature + 15.0)])
}

/// What Home would show of `answer` for `definition`'s places; a weather
/// widget keeps no history point.
fn mapped(definition: &Value, answer: &Value) -> Result<Value, MapFailure> {
    weather::map(&places(definition), answer).map(|mapped| {
        assert!(mapped.point.is_none(), "a weather widget keeps no history");
        mapped.body
    })
}

// ---- The definition.

#[test]
fn a_weather_widget_is_spec_3_names_its_places_only_and_is_small() {
    let spec = spec::parse(&two()).unwrap();
    assert!(spec.is_weather());
    assert_eq!(spec.source.places.iter().map(|place| place.id.as_str()).collect::<Vec<_>>(), ["berlin", "sydney"]);
    // No region; the equator, the antimeridian and -0; UTC, a zone of three parts, an Etc zone; names in Chinese.
    for place in [json!({"id": "a", "name": "Null Island", "latitude": 0.0, "longitude": -0.0, "timezone": "UTC"}),
        json!({"id": "b-2", "name": "Buenos Aires", "latitude": -34.61, "longitude": -58.38, "timezone": "America/Argentina/Buenos_Aires"}),
        json!({"id": "c", "name": "Suva", "latitude": -18.14, "longitude": 180, "timezone": "Etc/GMT-12"}),
        json!({"id": "d", "name": "北京", "region": "中国", "latitude": 39.9, "longitude": 116.4, "timezone": "Asia/Shanghai"})] {
        assert!(spec::parse(&definition(json!([place]))).is_ok(), "{place}");
    }
    let eight: Vec<Value> = (0..8)
        .map(|i| json!({"id": format!("p{i}"), "name": format!("Place {i}"), "latitude": i, "longitude": i, "timezone": "UTC"}))
        .collect();
    assert!(spec::parse(&definition(json!(eight))).is_ok());
    let mut nine = eight.clone();
    nine.push(json!({"id": "p8", "name": "Place 8", "latitude": 8, "longitude": 8, "timezone": "UTC"}));

    let http = with(spec_1(), "/spec", json!(3));
    let quota = json!({"spec": 3, "title": "Usage", "intervalMinutes": 5, "size": "wide",
        "source": {"type": "quota", "show": ["claude"]}, "display": {"quota": "weekLeft"}});
    let cases: Vec<(Value, &str)> = vec![
        // Spec 3 is a weather source, and a weather source is spec 3.
        (with(two(), "/spec", json!(2)), "spec_version"),
        (with(two(), "/spec", json!(1)), "spec_version"),
        (http, "spec_version"),
        (quota, "spec_version"),
        // Core writes the read: the definition names no address, header or key.
        (with(two(), "/source/url", json!("https://api.open-meteo.com/v1/forecast?latitude=1&longitude=2")), "source"),
        (with(two(), "/source/headers", json!({"accept": "application/json"})), "source"),
        (with(two(), "/source/secretHeaders", json!({"x-api-key": "weather-key"})), "source"),
        (with(two(), "/source/show", json!(["claude"])), "source"),
        (with(two(), "/inputs", json!({"city": {"type": "text", "value": "Berlin"}})), "source"),
        (with(two(), "/before", json!([{"id": "geo",
            "source": {"type": "http", "url": "https://geocoding-api.open-meteo.com/v1/search?name=Berlin"},
            "keep": {"lat": {"path": "/results/0/latitude", "type": "number"}}}])), "source"),
        (with(two(), "/transform", json!({"lang": "js", "fields": {"current": {"path": "/current"}},
            "code": "function transform(input) { return {metrics: []}; }"})), "source"),
        // Only places name places.
        (with(spec_1(), "/source/places", json!([berlin()])), "source"),
        // Small, every 15 minutes or more, and Home draws it.
        (with(two(), "/size", json!("wide")), "size"),
        (with(two(), "/intervalMinutes", json!(10)), "interval"),
        (with(two(), "/display", json!({"metrics": [{"label": "Now", "path": "/current/temperature_2m"}]})), "display"),
        (with(two(), "/display", json!({"quota": "weekLeft"})), "display"),
        // Each place.
        (definition(json!(nine)), "places"),
        (definition(json!([berlin(), berlin()])), "places"),
        (with(two(), "/source/places/0/id", json!("Berlin")), "places"),
        (with(two(), "/source/places/0/id", json!("b".repeat(17))), "places"),
        (with(two(), "/source/places/0/name", json!("")), "places"),
        (with(two(), "/source/places/0/name", json!(" Berlin")), "places"),
        (with(two(), "/source/places/0/name", json!("Ber\nlin")), "places"),
        (with(two(), "/source/places/0/name", json!("x".repeat(81))), "places"),
        (with(two(), "/source/places/0/region", json!("x".repeat(81))), "places"),
        (with(two(), "/source/places/0/region", json!("Germany\u{7}")), "places"),
        (with(two(), "/source/places/0/latitude", json!(90.01)), "places"),
        (with(two(), "/source/places/0/longitude", json!(-180.5)), "places"),
        (with(two(), "/source/places/0/latitude", json!(52.521)), "places"),
        (with(two(), "/source/places/0/timezone", json!("")), "places"),
        (with(two(), "/source/places/0/timezone", json!("Europe/../etc")), "places"),
        (with(two(), "/source/places/0/timezone", json!("Europe/Berlin West")), "places"),
        (with(two(), "/source/places/0/timezone", json!(format!("A/{}", "b".repeat(63)))), "places"),
        (with(two(), "/source/places/0/country", json!("DE")), "spec_invalid"),
        (with(two(), "/source/places/0/latitude", json!("52.52")), "spec_invalid"),
        (with(two(), "/source/places", json!("Berlin")), "spec_invalid"),
    ];
    for (value, expected) in &cases {
        assert_eq!(refusal(value), *expected, "{value}");
    }
}

#[test]
fn core_writes_one_read_for_every_place_with_two_decimals_and_the_units_home_shows() {
    assert_eq!(weather::url(&places(&two())).unwrap(),
        "https://api.open-meteo.com/v1/forecast?latitude=52.52,-33.87&longitude=13.41,151.21\
         &current=temperature_2m,apparent_temperature,weather_code,is_day,wind_speed_10m,wind_direction_10m,wind_gusts_10m,\
         relative_humidity_2m,uv_index&hourly=temperature_2m,weather_code,precipitation_probability,precipitation,is_day\
         &daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,sunrise,sunset,\
         uv_index_max&timezone=auto&timeformat=unixtime&forecast_hours=36&forecast_days=8&temperature_unit=celsius\
         &wind_speed_unit=kmh&precipitation_unit=mm");
    let null_island = definition(json!([{"id": "a", "name": "Null Island", "latitude": -0.0, "longitude": 0.0, "timezone": "UTC"},
        {"id": "b", "name": "Beijing", "latitude": 39.9, "longitude": 116.4, "timezone": "Asia/Shanghai"}]));
    assert!(weather::url(&places(&null_island)).unwrap().starts_with(
        "https://api.open-meteo.com/v1/forecast?latitude=0.00,39.90&longitude=0.00,116.40&current="));
    let spec = spec::parse(&two()).unwrap();
    let reads = chain::reads(&spec).unwrap();
    assert_eq!((reads.len(), reads[0].host()), (1, FORECAST_HOST));
    let needs = spec.needs().unwrap();
    assert_eq!((needs.hosts, needs.slots.len(), needs.requests_per_day), (vec![FORECAST_HOST.to_owned()], 0, 48));
    let quarter = spec::parse(&with(two(), "/intervalMinutes", json!(15))).unwrap();
    assert_eq!(quarter.needs().unwrap().requests_per_day, 96);
}

// ---- The snapshot.

#[test]
fn the_snapshot_keeps_each_place_in_order_with_its_own_name_and_time_zone() {
    let body = mapped(&two(), &both(6.54)).unwrap();
    let shown = &body["weather"];
    assert_eq!(shown["provider"], "open-meteo");
    assert_eq!(shown["places"].as_array().unwrap().len(), 2);
    let (berlin, sydney) = (&shown["places"][0], &shown["places"][1]);
    assert_eq!((berlin["id"].clone(), berlin["name"].clone(), berlin["region"].clone(), berlin["timezone"].clone(),
        berlin["utcOffsetSeconds"].clone()), (json!("berlin"), json!("Berlin"), json!("Germany"), json!("Europe/Berlin"), json!(3600)));
    // The time zone is the definition's, whatever the answer names.
    assert_eq!((sydney["id"].clone(), sydney["name"].clone(), sydney["timezone"].clone(), sydney["utcOffsetSeconds"].clone()),
        (json!("sydney"), json!("Sydney"), json!("Australia/Sydney"), json!(39_600)));
    assert_eq!(berlin["current"], json!({"time": START, "temperature": 6.5, "apparentTemperature": 4.0, "weatherCode": 61,
        "isDay": false, "windSpeed": 12.4, "windDirection": 250.0, "windGusts": 30.2, "humidity": 87.0, "uvIndex": 0.0}));
    assert_eq!(sydney["current"]["temperature"], json!(21.5));
    let hourly = &berlin["hourly"];
    assert_eq!(hourly.as_object().unwrap().keys().map(String::as_str).collect::<BTreeSet<_>>(),
        BTreeSet::from(["time", "temperature", "weatherCode", "precipitationProbability", "precipitation", "isDay"]));
    let hours: Vec<i64> = (0..36).map(|i| START + i * HOUR).collect();
    assert_eq!(hourly["time"], json!(hours));
    assert_eq!((hourly["temperature"][1].clone(), hourly["precipitationProbability"][1].clone(), hourly["precipitation"][0].clone(),
        hourly["precipitation"][1].clone(), hourly["isDay"][0].clone(), hourly["isDay"][8].clone(), hourly["weatherCode"][35].clone()),
        (json!(6.6), json!(7.0), json!(0.4), json!(0.0), json!(false), json!(true), json!(61)));
    let daily = &berlin["daily"];
    assert_eq!(daily.as_object().unwrap().keys().map(String::as_str).collect::<BTreeSet<_>>(),
        BTreeSet::from(["time", "weatherCode", "temperatureMax", "temperatureMin", "precipitationProbabilityMax", "precipitationSum",
            "sunrise", "sunset", "uvIndexMax"]));
    assert_eq!(daily["time"].as_array().unwrap().len(), 8);
    assert_eq!((daily["temperatureMax"][0].clone(), daily["temperatureMin"][7].clone(), daily["precipitationProbabilityMax"][0].clone(),
        daily["precipitationSum"][0].clone(), daily["sunrise"][0].clone(), daily["sunset"][0].clone(), daily["uvIndexMax"][0].clone()),
        (json!(9.5), json!(3.5), json!(80.0), json!(2.4), json!(START + 8 * HOUR), json!(START + 16 * HOUR), json!(1.2)));
    // Nothing of the answer is shown as it came.
    let text = body.to_string();
    for raw in ["generationtime_ms", "elevation", "13.419998", "timezone_abbreviation", "temperature_2m", "interval"] {
        assert!(!text.contains(raw), "{raw} in {text}");
    }
}

#[test]
fn one_place_may_come_as_an_object_and_an_answer_for_other_places_fails_as_a_type() {
    let one = definition(json!([berlin()]));
    assert_eq!(mapped(&one, &forecast(6.5)).unwrap()["weather"]["places"][0]["id"], "berlin");
    assert_eq!(mapped(&one, &json!([forecast(6.5)])).unwrap()["weather"]["places"].as_array().unwrap().len(), 1);
    for (definition, answer) in [(two(), json!([forecast(6.5)])), (two(), forecast(6.5)), (one.clone(), both(6.5)),
        (one.clone(), json!("rain")), (one.clone(), json!([])), (two(), json!([forecast(6.5), "rain"]))] {
        assert_eq!(mapped(&definition, &answer), Err(MapFailure::Type), "{answer}");
    }
}

#[test]
fn a_value_missing_null_or_out_of_range_is_null_and_no_rain_stays_zero() {
    let one = definition(json!([berlin()]));
    let mut answer = forecast(6.5);
    let mut chances = vec![json!(10); 36];
    for (i, value) in [Value::Null, json!(150), json!("40"), json!(0), json!(-1), json!(54.6), json!(true)].into_iter().enumerate() {
        chances[i] = value;
    }
    answer["hourly"]["precipitation_probability"] = json!(chances);
    let mut rain = vec![json!(0.0); 36];
    for (i, value) in [json!(0), Value::Null, json!(-0.2), json!(1200), json!(0.04)].into_iter().enumerate() {
        rain[i] = value;
    }
    answer["hourly"]["precipitation"] = json!(rain);
    let mut codes = vec![json!(3); 36];
    for (i, value) in [json!(120), json!(3.5), json!(-1), json!(0)].into_iter().enumerate() {
        codes[i] = value;
    }
    answer["hourly"]["weather_code"] = json!(codes);
    let mut day = vec![json!(1); 36];
    for (i, value) in [json!(2), json!(true), json!(0)].into_iter().enumerate() {
        day[i] = value;
    }
    answer["hourly"]["is_day"] = json!(day);
    answer["hourly"]["temperature_2m"][0] = json!(71);
    answer["hourly"]["temperature_2m"][1] = json!(-100);
    answer["current"]["temperature_2m"] = json!("6.5");
    answer["current"]["relative_humidity_2m"] = Value::Null;
    let answer = without(answer, "/current/uv_index");
    let mut answer = without(answer, "/daily/uv_index_max");
    answer["daily"]["sunrise"][0] = json!(0);
    answer["daily"]["sunset"][1] = json!(-5);

    let place = mapped(&one, &answer).unwrap()["weather"]["places"][0].clone();
    let hourly = &place["hourly"];
    let first = |name: &str, count: usize| hourly[name].as_array().unwrap()[..count].to_vec();
    assert_eq!(first("precipitationProbability", 7),
        [Value::Null, Value::Null, Value::Null, json!(0.0), Value::Null, json!(55.0), Value::Null], "a chance missing is null, never 0");
    assert_eq!(first("precipitation", 5), [json!(0.0), Value::Null, Value::Null, Value::Null, json!(0.0)],
        "no rain is 0 and rain unknown is null");
    assert_eq!(first("weatherCode", 4), [Value::Null, Value::Null, Value::Null, json!(0)]);
    assert_eq!(first("isDay", 3), [Value::Null, Value::Null, json!(false)]);
    assert_eq!(first("temperature", 2), [Value::Null, json!(-100.0)]);
    assert_eq!((place["current"]["temperature"].clone(), place["current"]["humidity"].clone(), place["current"]["uvIndex"].clone(),
        place["current"]["apparentTemperature"].clone()), (Value::Null, Value::Null, Value::Null, json!(4.0)));
    assert_eq!(place["daily"]["uvIndexMax"], json!(vec![Value::Null; 8]), "a variable not answered is null at every time");
    assert_eq!((place["daily"]["sunrise"][0].clone(), place["daily"]["sunset"][1].clone()), (Value::Null, Value::Null));

    // Every chance unknown: null each hour, as many as the hours.
    let unknown = without(forecast(6.5), "/hourly/precipitation_probability");
    let place = mapped(&one, &unknown).unwrap()["weather"]["places"][0].clone();
    assert_eq!(place["hourly"]["precipitationProbability"], json!(vec![Value::Null; 36]));
    assert_eq!(place["hourly"]["precipitation"].as_array().unwrap().len(), 36);
}

#[test]
fn units_other_than_those_asked_for_or_a_part_missing_fail_the_read() {
    let one = definition(json!([berlin()]));
    let set = |pointer: &str, to: Value| mapped(&one, &with(forecast(6.5), pointer, to));
    let unset = |pointer: &str| mapped(&one, &without(forecast(6.5), pointer));
    let hours: Vec<i64> = (0..36).map(|i| START + i * HOUR).collect();
    let mut repeated = hours.clone();
    repeated[1] = repeated[0];
    let mut days: Vec<i64> = (0..8).map(|i| START + i * DAY).collect();
    days.reverse();
    for (failure, what) in [
        (set("/current_units/temperature_2m", json!("°F")), "°F"),
        (set("/current_units/wind_speed_10m", json!("mp/h")), "mp/h"),
        (set("/hourly_units/precipitation", json!("inch")), "inches"),
        (set("/current/time", json!("2026-12-30T00:00")), "an ISO time"),
        (set("/hourly/time", json!([])), "no hours"),
        (set("/hourly/time", json!((0..49).map(|i| START + i * HOUR).collect::<Vec<_>>())), "49 hours"),
        (set("/hourly/time", json!(repeated)), "an hour twice"),
        (set("/daily/time", json!(days)), "days backwards"),
        (set("/hourly/temperature_2m", json!(vec![6.5; 35])), "35 temperatures for 36 hours"),
        (set("/hourly/temperature_2m", json!(6.5)), "one temperature for 36 hours"),
        (set("/utc_offset_seconds", json!(19 * HOUR)), "19 hours from UTC"),
        (set("/utc_offset_seconds", json!(3600.5)), "a fraction of a second"),
    ] {
        assert_eq!(failure, Err(MapFailure::Type), "{what}");
    }
    for pointer in ["/hourly_units/precipitation", "/current_units", "/current", "/current/time", "/hourly", "/daily", "/hourly/time",
        "/utc_offset_seconds"] {
        assert_eq!(unset(pointer), Err(MapFailure::Missing), "{pointer}");
    }
    assert_eq!((MapFailure::Type.code(), MapFailure::Missing.code()), ("mapping_type", "mapping_missing"));
}

#[test]
fn a_clock_change_and_midnight_are_kept_as_unix_times_and_a_23_or_25_hour_day_is_a_day() {
    let one = definition(json!([sydney()]));
    // 2026-10-03T14:00Z is midnight in Sydney (+10); clocks go forward from 02:00 on 4 October.
    let midnight = 1_791_036_000;
    for (hours_from_midnight, what) in [([0, 23, 47, 71, 95, 119, 143, 167], "a day of 23 hours"),
        ([0, 25, 49, 73, 97, 121, 145, 169], "a day of 25 hours")] {
        let mut answer = forecast_at(midnight + HOUR, 10 * HOUR, 14.0);
        let days: Vec<i64> = hours_from_midnight.iter().map(|hours| midnight + hours * HOUR).collect();
        answer["daily"]["time"] = json!(days);
        let place = mapped(&one, &answer).unwrap()["weather"]["places"][0].clone();
        let hours: Vec<i64> = (1..37).map(|i| midnight + i * HOUR).collect();
        assert_eq!(place["hourly"]["time"], json!(hours), "an hour apart through the hour Sydney skips");
        assert_eq!(place["daily"]["time"], json!(days), "{what}");
        assert_eq!((place["timezone"].clone(), place["utcOffsetSeconds"].clone()), (json!("Australia/Sydney"), json!(36_000)));
    }
}

// ---- Drafted, offered, tried, enabled and read.

/// What the stand-in answers on a path, switched by a test.
#[derive(Clone)]
enum Reply {
    /// Open-Meteo's forecast for as many places as the request names.
    Forecast,
    Ok(Value),
    Status(u16),
    /// 429 with a Retry-After of so many seconds.
    Limited(u64),
}

struct Lab {
    _dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    server: stand_in::Server,
    replies: Arc<Mutex<BTreeMap<String, Reply>>>,
}

fn net(server: &stand_in::Server) -> TestNet {
    TestNet {
        names: [(FORECAST_HOST, "11.22.33.47"), (SEARCH_HOST, "11.22.33.48")].iter()
            .map(|(name, ip)| (name.to_string(), vec![ip.parse().unwrap()])).collect(),
        dial: SocketAddr::from(([127, 0, 0, 1], server.port)),
        root: server.root(),
    }
}

fn workspace(dir: &Path, server: &stand_in::Server) -> Arc<Workspace> {
    let ws = Workspace::new(dir.join("data"), dir.display().to_string(), "unused-codex".into()).unwrap();
    ws.widgets.hold.store(true, Ordering::SeqCst);
    *ws.widgets.test.lock().unwrap() = Some(net(server));
    ws
}

async fn lab() -> Lab {
    let dir = tempfile::tempdir().unwrap();
    let replies = Arc::new(Mutex::new(BTreeMap::from([(FORECAST_PATH.to_owned(), Reply::Forecast)])));
    let answering = replies.clone();
    let server = stand_in::serve_as(&[FORECAST_HOST, SEARCH_HOST], move |path, _| {
        let route = path.split('?').next().unwrap_or_default();
        match answering.lock().unwrap().get(route).cloned().unwrap_or(Reply::Status(404)) {
            Reply::Forecast => Answer::ok(forecast_for(path).to_string()),
            Reply::Ok(body) => Answer::ok(body.to_string()),
            Reply::Status(status) => Answer::status(status),
            Reply::Limited(seconds) => Answer::status(429).header("Retry-After", seconds.to_string()),
        }
    });
    let ws = workspace(dir.path(), &server);
    let lab = Lab { _dir: dir, ws, server, replies };
    // No cooldown: a test tries and refreshes as often as it needs.
    lab.ws.stored(|store| limits::save(&*store.db.write()?, Limits { refresh_cooldown_seconds: 0, ..Limits::default() })).await.unwrap();
    lab
}

/// Open-Meteo's answer to a forecast request `target`: the object itself
/// for one place, Berlin's and then Sydney's for two, and so on.
fn forecast_for(target: &str) -> Value {
    let query = target.split_once('?').map_or("", |(_, query)| query);
    let latitudes = query.split('&').find_map(|part| part.strip_prefix("latitude=")).unwrap_or_default();
    match latitudes.split(',').count() {
        1 => forecast(6.5),
        count => json!((0..count).map(|i| if i == 0 { forecast(6.5) } else { forecast_at(START, 11 * HOUR, 21.5) }).collect::<Vec<_>>()),
    }
}

/// What a page's trial names: the offer it shows.
fn scope(offer: &Offer) -> Value {
    json!({"hash": offer.hash, "targets": offer.targets, "account": offer.account, "flowDigest": offer.flow_digest, "runCode": null})
}

impl Lab {
    fn reply(&self, route: &str, reply: Reply) {
        self.replies.lock().unwrap().insert(route.to_owned(), reply);
    }

    /// The request heads the stand-in got on `route`, in order.
    fn heads(&self, route: &str) -> Vec<String> {
        self.server.requests().into_iter()
            .filter(|head| head.split_whitespace().nth(1).and_then(|target| target.split('?').next()) == Some(route)).collect()
    }

    /// The request targets the stand-in got on `route`, in order.
    fn sent(&self, route: &str) -> Vec<String> {
        self.heads(route).iter().filter_map(|head| head.split_whitespace().nth(1).map(str::to_owned)).collect()
    }

    async fn draft(&self, spec: Value) -> String {
        self.ws.stored(move |store| Ok(authorize::draft(&*store.db.write()?, "user", &spec)?.0)).await.unwrap()
    }

    async fn redraft(&self, id: &str, spec: Value) -> i64 {
        let id = id.to_owned();
        self.ws.stored(move |store| Ok(authorize::redraft(&*store.db.write()?, &id, "user", &spec)?.version)).await.unwrap()
    }

    async fn offer(&self, id: &str, version: i64) -> anyhow::Result<Offer> {
        let (keys, id) = (Keys::of(&self.ws.data_dir), id.to_owned());
        self.ws.stored(move |store| authorize::offer(&*store.db.read()?, &keys, &id, version)).await
    }

    /// The user's trial of `version` from a page showing its offer now.
    async fn try_now(&self, id: &str, version: i64) -> anyhow::Result<Trial> {
        let offer = self.offer(id, version).await?;
        schedule::trial(&self.ws, id, version, Some(scope(&offer))).await
    }

    /// The user tries `version` and enables it with its trial's ID.
    async fn enable(&self, id: &str, version: i64) -> anyhow::Result<store::Grant> {
        let tried = self.try_now(id, version).await?;
        let trial_id = tried.trial_id.clone().unwrap_or_else(|| panic!("a trial that enables: {tried:?}"));
        let offer = self.offer(id, version).await?;
        schedule::enable(&self.ws, id, version, offer.hash, offer.targets, offer.account, Some(offer.flow_digest), Some(trial_id)).await
    }

    async fn widget(&self, id: &str) -> store::Widget {
        let id = id.to_owned();
        self.ws.stored(move |store| Ok(store::widget(&*store.db.read()?, &id)?.unwrap())).await.unwrap()
    }

    async fn snapshot(&self, id: &str) -> Option<store::Snapshot> {
        let id = id.to_owned();
        self.ws.stored(move |store| store::snapshot(&*store.db.read()?, &id)).await.unwrap()
    }

    async fn history(&self, id: &str) -> usize {
        let id = id.to_owned();
        self.ws.stored(move |store| store::history(&*store.db.read()?, &id)).await.unwrap().len()
    }

    async fn runs(&self, id: &str) -> Vec<store::Run> {
        let id = id.to_owned();
        self.ws.stored(move |store| store::runs(&*store.db.read()?, &id)).await.unwrap()
    }

    async fn prefs(&self) -> i64 {
        self.ws.stored(|store| Ok(store.db.read()?.query_row("SELECT COUNT(*) FROM widget_prefs", [], |row| row.get(0))?)).await.unwrap()
    }

    async fn settle(&self, id: &str) {
        for _ in 0..1000 {
            if self.ws.widgets.going(id).is_none() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the run of {id} did not end");
    }

    /// Looks at the widgets at `now` and waits for the runs it starts.
    async fn run(&self, now: chrono::DateTime<Utc>) -> Vec<store::Run> {
        let started = schedule::tick(&self.ws, now, false).await.unwrap().started;
        for run in &started {
            self.settle(&run.widget_id).await;
        }
        started
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_weather_widget_is_offered_tried_enabled_and_read_from_open_meteo_alone() {
    let lab = lab().await;
    let id = lab.draft(two()).await;
    let offer = lab.offer(&id, 1).await.unwrap();
    assert_eq!((offer.targets.clone(), offer.slots.len(), offer.requests_per_day), (vec![FORECAST_HOST.to_owned()], 0, 48));
    // The user is shown every value it sends, the places' coordinates among them.
    let steps = json!(offer.steps);
    assert_eq!((steps.as_array().unwrap().len(), steps[0]["host"].clone(), steps[0]["path"].clone()),
        (1, json!(FORECAST_HOST), json!(FORECAST_PATH)));
    let sends: BTreeMap<String, Value> = steps[0]["sends"].as_array().unwrap().iter()
        .map(|send| (send["param"].as_str().unwrap().to_owned(), send["value"].clone())).collect();
    assert_eq!((sends["latitude"].clone(), sends["longitude"].clone(), sends["timezone"].clone(), sends["temperature_unit"].clone()),
        (json!("52.52,-33.87"), json!("13.41,151.21"), json!("auto"), json!("celsius")));
    assert!(lab.server.requests().is_empty(), "drafting and offering read nothing");

    let tried = lab.try_now(&id, 1).await.unwrap();
    assert!(tried.ok, "{tried:?}");
    let snapshot = tried.snapshot.clone().unwrap();
    assert_eq!((snapshot["weather"]["places"][0]["name"].clone(), snapshot["weather"]["places"][1]["name"].clone()),
        (json!("Berlin"), json!("Sydney")));
    lab.enable(&id, 1).await.unwrap();
    assert!(lab.snapshot(&id).await.is_none(), "enabling writes no snapshot: the first run does");
    assert_eq!(lab.run(Utc::now()).await.len(), 1);
    let read = lab.snapshot(&id).await.unwrap();
    assert_eq!(read.body["weather"]["places"][0]["current"]["temperature"], json!(6.5));
    assert_eq!(read.body["weather"]["places"][1]["current"]["temperature"], json!(21.5));
    assert_eq!((lab.history(&id).await, lab.runs(&id).await[0].status), (0, RunStatus::Ok));

    // Two trials and a run, each the one URL Core writes, to Open-Meteo's forecast alone.
    let url = weather::url(&places(&two())).unwrap();
    let target = url.strip_prefix("https://api.open-meteo.com").unwrap();
    assert_eq!(lab.sent(FORECAST_PATH), vec![target.to_owned(); 3]);
    assert_eq!(lab.server.requests().len(), 3);
    for head in lab.heads(FORECAST_PATH) {
        let host = head.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("host:").map(|host| host.trim().to_owned()));
        assert_eq!(host.as_deref(), Some(FORECAST_HOST), "{head}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_or_unreadable_read_keeps_the_last_snapshot_and_the_time_it_was_read() {
    let lab = lab().await;
    let id = lab.draft(two()).await;
    lab.enable(&id, 1).await.unwrap();
    let now = Utc::now();
    lab.run(now).await;
    let good = lab.snapshot(&id).await.unwrap();
    lab.reply(FORECAST_PATH, Reply::Status(500));
    assert_eq!(lab.run(now + Span::hours(1)).await.len(), 1);
    let w = lab.widget(&id).await;
    assert_eq!((w.state, w.failures, w.last_error.as_deref()), (State::Active, 1, Some("http_500")));
    assert_eq!(lab.snapshot(&id).await.unwrap(), good);
    // Fahrenheit for Berlin: the whole read fails, Sydney's included.
    lab.reply(FORECAST_PATH, Reply::Ok(with(both(9.0), "/0/current_units/temperature_2m", json!("°F"))));
    assert_eq!(lab.run(now + Span::days(2)).await.len(), 1);
    let w = lab.widget(&id).await;
    assert_eq!((w.failures, w.last_error.as_deref()), (2, Some("mapping_type")));
    assert_eq!(lab.snapshot(&id).await.unwrap(), good, "the last good read, with the time it was read");
    // An answer for one place where there are two: a trial shows why, and enables nothing.
    lab.reply(FORECAST_PATH, Reply::Ok(forecast(9.0)));
    let tried = lab.try_now(&id, 1).await.unwrap();
    assert_eq!((tried.snapshot.is_none(), tried.error.as_deref(), tried.trial_id.is_none()), (true, Some("mapping_type"), true));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_draft_may_name_no_place_yet_and_is_tried_and_enabled_only_once_it_does() {
    let lab = lab().await;
    let none = definition(json!([]));
    let spec = spec::parse(&none).unwrap();
    assert!(weather::url(&spec.source.places).is_none());
    assert_eq!(code(&chain::reads(&spec).unwrap_err()), "source");
    let id = lab.draft(none).await;
    assert_eq!(code(&lab.offer(&id, 1).await.unwrap_err()), "source");
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let (status, version) = call(&app, "GET", &format!("/api/widgets/{id}/versions/1"), None, &[]).await;
    assert_eq!((status, json(&version)["offerError"]["error"].clone()), (StatusCode::OK, json!("source")), "{version}");
    let (status, tried) = call(&app, "POST", &format!("/api/widgets/{id}/versions/1/trial"), Some(json!({})), &[]).await;
    assert_ne!(status, StatusCode::OK, "{tried}");
    let (_, listed) = call(&app, "GET", "/api/widgets", None, &[]).await;
    let shown = &json(&listed)["widgets"][0];
    assert_eq!((shown["state"].clone(), shown["weather"].clone()), (json!("draft"), json!({"places": [], "default": null})));
    assert!(lab.server.requests().is_empty());
    // Its next version names a place, and is offered.
    let next = lab.redraft(&id, definition(json!([berlin()]))).await;
    assert_eq!(lab.offer(&id, next).await.unwrap().targets, [FORECAST_HOST]);
}

// ---- The user's routes: the place search and the default place.

/// A request as the user's browser on Core's port sends it, with `extra` headers.
async fn call(app: &Router, method: &str, uri: &str, body: Option<Value>, extra: &[(&str, &str)]) -> (StatusCode, String) {
    let mut builder = Request::builder().method(method).uri(uri).header("host", "127.0.0.1:4317")
        .header("x-yuzuno-client", "desktop").header("content-type", "application/json");
    for (name, value) in extra {
        builder = builder.header(*name, *value);
    }
    let request = builder.body(body.map_or_else(Body::empty, |b| Body::from(b.to_string()))).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or_else(|_| panic!("not JSON: {text}"))
}

/// Open-Meteo's place search answering for "Berlin": two places to pick
/// and three it cannot be: a time zone this Core does not take, no
/// coordinates, a name of control characters only.
fn found() -> Value {
    json!({"generationtime_ms": 0.6, "results": [
        {"id": 2950159, "name": "Berlin", "latitude": 52.52437, "longitude": 13.41053, "elevation": 74.0, "feature_code": "PPLC",
            "country_code": "DE", "admin1_id": 2950157, "timezone": "Europe/Berlin", "population": 3426354, "postcodes": ["10967"],
            "country_id": 2921044, "country": "Deutschland", "admin1": "Berlin"},
        {"id": 1, "name": "Berlin", "latitude": 1.0, "longitude": 2.0, "timezone": "Not a zone", "country": "Nowhere"},
        {"id": 2, "name": "Berlin", "timezone": "Europe/Berlin"},
        {"id": 3, "name": "\u{7}", "latitude": 1.0, "longitude": 2.0, "timezone": "UTC"},
        {"id": 5261585, "name": "Berlin", "latitude": 43.96804, "longitude": -88.94345, "country_code": "US",
            "timezone": "America/Chicago", "country": "United States", "admin1": "Wisconsin", "admin2": "Green Lake"}]})
}

#[tokio::test(flavor = "multi_thread")]
async fn a_place_search_sends_the_name_typed_and_answers_only_what_a_place_is_picked_by() {
    let lab = lab().await;
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    lab.reply(SEARCH_PATH, Reply::Ok(found()));
    let (status, answer) = call(&app, "POST", "/api/widgets/weather/search", Some(json!({"name": " Berlin ", "language": "en"})), &[]).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(json(&answer), json!({"results": [
        {"name": "Berlin", "admin1": "Berlin", "admin2": "", "country": "Deutschland", "countryCode": "DE", "population": 3426354,
            "timezone": "Europe/Berlin", "latitude": 52.52, "longitude": 13.41},
        {"name": "Berlin", "admin1": "Wisconsin", "admin2": "Green Lake", "country": "United States", "countryCode": "US",
            "population": null, "timezone": "America/Chicago", "latitude": 43.97, "longitude": -88.94}]}));
    assert_eq!(lab.sent(SEARCH_PATH), ["/v1/search?name=Berlin&count=10&language=en&format=json"]);
    let host = lab.heads(SEARCH_PATH)[0].lines()
        .find_map(|line| line.to_ascii_lowercase().strip_prefix("host:").map(|host| host.trim().to_owned()));
    assert_eq!(host.as_deref(), Some(SEARCH_HOST));
    // The name is sent percent-encoded, whatever it holds.
    lab.reply(SEARCH_PATH, Reply::Ok(json!({"generationtime_ms": 0.3})));
    let (status, answer) = call(&app, "POST", "/api/widgets/weather/search", Some(json!({"name": "São Paulo&count=1", "language": "zh"})), &[]).await;
    assert_eq!((status, json(&answer)), (StatusCode::OK, json!({"results": []})), "no place found");
    assert_eq!(lab.sent(SEARCH_PATH)[1], "/v1/search?name=S%C3%A3o%20Paulo%26count%3D1&count=10&language=zh&format=json");

    // Refused before anything is sent.
    for (body, expected) in [(json!({"name": "B", "language": "en"}), "search"), (json!({"name": "x".repeat(65), "language": "en"}), "search"),
        (json!({"name": "Ber\u{0}lin", "language": "en"}), "search"), (json!({"name": "Berlin", "language": "fr"}), "search"),
        (json!({"name": "Berlin"}), "invalid_input"), (json!({"name": "Berlin", "language": "en", "count": 50}), "invalid_input")] {
        let (status, answer) = call(&app, "POST", "/api/widgets/weather/search", Some(body.clone()), &[]).await;
        assert_eq!((status, json(&answer)["error"].clone()), (StatusCode::BAD_REQUEST, json!(expected)), "{body}");
    }
    assert_eq!(lab.sent(SEARCH_PATH).len(), 2);

    // A source that fails is named by its code; one that asks to wait is not asked again before then.
    lab.reply(SEARCH_PATH, Reply::Status(500));
    let (status, answer) = call(&app, "POST", "/api/widgets/weather/search", Some(json!({"name": "Paris", "language": "en"})), &[]).await;
    assert_eq!((status, json(&answer)["error"].clone()), (StatusCode::BAD_GATEWAY, json!("search_failed")), "{answer}");
    assert!(json(&answer)["message"].as_str().unwrap().contains("http_500"));
    lab.reply(SEARCH_PATH, Reply::Limited(600));
    for _ in 0..2 {
        let (status, answer) = call(&app, "POST", "/api/widgets/weather/search", Some(json!({"name": "Rome", "language": "en"})), &[]).await;
        assert_eq!((status, json(&answer)["error"].clone()), (StatusCode::TOO_MANY_REQUESTS, json!("rate_limited")), "{answer}");
    }
    assert_eq!(lab.sent(SEARCH_PATH).len(), 4, "the second search for Rome waits as asked: not sent");
    assert!(lab.sent(FORECAST_PATH).is_empty(), "a search reads no forecast");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_default_place_is_the_users_on_every_device_and_is_no_part_of_a_version() {
    let lab = lab().await;
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let id = lab.draft(two()).await;
    let grant = lab.enable(&id, 1).await.unwrap();
    let listed = |answer: &str| json(answer)["widgets"].as_array().unwrap().iter().find(|w| w["id"] == id.as_str()).unwrap().clone();
    let (_, answer) = call(&app, "GET", "/api/widgets", None, &[]).await;
    assert_eq!(listed(&answer)["weather"], json!({"places": [berlin(), sydney()], "default": null}));

    let path = format!("/api/widgets/{id}/weather/default");
    let sent = lab.server.requests().len();
    let (status, answer) = call(&app, "PUT", &path, Some(json!({"place": "sydney"})), &[]).await;
    assert_eq!((status, json(&answer)), (StatusCode::OK, json!({"default": "sydney"})));
    let (_, answer) = call(&app, "GET", "/api/widgets", None, &[]).await;
    assert_eq!(listed(&answer)["weather"]["default"], "sydney");
    // Setting it adds no version, reads nothing and keeps the grant.
    let w = lab.widget(&id).await;
    assert_eq!((w.latest_version, w.state, w.grant.map(|g| g.id)), (1, State::Active, Some(grant.id.clone())));
    assert_eq!(lab.server.requests().len(), sent);

    let (status, answer) = call(&app, "PUT", &path, Some(json!({"place": "paris"})), &[]).await;
    assert_eq!((status, json(&answer)["error"].clone()), (StatusCode::CONFLICT, json!("place_unknown")));
    let (status, answer) = call(&app, "PUT", &path, Some(json!({"place": "sydney", "device": "phone"})), &[]).await;
    assert_eq!((status, json(&answer)["error"].clone()), (StatusCode::BAD_REQUEST, json!("invalid_input")));
    let other = lab.draft(spec_1()).await;
    let (status, answer) = call(&app, "PUT", &format!("/api/widgets/{other}/weather/default"), Some(json!({"place": "berlin"})), &[]).await;
    assert_eq!((status, json(&answer)["error"].clone()), (StatusCode::BAD_REQUEST, json!("invalid_input")));
    let (status, answer) = call(&app, "PUT", "/api/widgets/w-none/weather/default", Some(json!({"place": "berlin"})), &[]).await;
    assert_eq!((status, json(&answer)["error"].clone()), (StatusCode::NOT_FOUND, json!("not_found")));
    let (_, answer) = call(&app, "GET", "/api/widgets", None, &[]).await;
    assert_eq!(listed(&answer)["weather"]["default"], "sydney", "a refusal changes nothing");

    // A version without Sydney: until it is enabled, the one enabled still shows Sydney first; enabling it clears that.
    let next = lab.redraft(&id, definition(json!([berlin()]))).await;
    let (_, answer) = call(&app, "GET", "/api/widgets", None, &[]).await;
    assert_eq!(listed(&answer)["weather"]["default"], "sydney");
    lab.enable(&id, next).await.unwrap();
    let (_, answer) = call(&app, "GET", "/api/widgets", None, &[]).await;
    assert_eq!(listed(&answer)["weather"], json!({"places": [berlin()], "default": null}));
    assert_eq!(lab.prefs().await, 0, "cleared, not only hidden");
    // Sydney added back is not its default again: the user sets one anew.
    let back = lab.redraft(&id, two()).await;
    lab.enable(&id, back).await.unwrap();
    let (_, answer) = call(&app, "GET", "/api/widgets", None, &[]).await;
    assert_eq!(listed(&answer)["weather"]["default"], Value::Null);
    // A version that still names the default keeps it.
    let (status, _) = call(&app, "PUT", &path, Some(json!({"place": "sydney"})), &[]).await;
    assert_eq!(status, StatusCode::OK);
    let reordered = lab.redraft(&id, definition(json!([sydney(), berlin()]))).await;
    lab.enable(&id, reordered).await.unwrap();
    let (_, answer) = call(&app, "GET", "/api/widgets", None, &[]).await;
    assert_eq!(listed(&answer)["weather"]["default"], "sydney");
    let only_berlin = lab.redraft(&id, definition(json!([berlin()]))).await;
    lab.enable(&id, only_berlin).await.unwrap();
    let (status, answer) = call(&app, "PUT", &path, Some(json!({"place": "sydney"})), &[]).await;
    assert_eq!((status, json(&answer)["error"].clone()), (StatusCode::CONFLICT, json!("place_unknown")));
    let (status, answer) = call(&app, "PUT", &path, Some(json!({"place": null})), &[]).await;
    assert_eq!((status, json(&answer)), (StatusCode::OK, json!({"default": null})));
    assert_eq!(lab.prefs().await, 0, "cleared");
    let (status, _) = call(&app, "PUT", &path, Some(json!({"place": "berlin"})), &[]).await;
    assert_eq!((status, lab.prefs().await), (StatusCode::OK, 1));
    // An older Core's list has no weather field; any other widget's is null.
    assert_eq!(listed(&call(&app, "GET", "/api/widgets", None, &[]).await.1)["weather"]["default"], "berlin");
    let (_, answer) = call(&app, "GET", "/api/widgets", None, &[]).await;
    let others = json(&answer)["widgets"].as_array().unwrap().iter().find(|w| w["id"] == other.as_str()).unwrap().clone();
    assert_eq!(others["weather"], Value::Null);
    // Gone with its widget.
    let (status, _) = call(&app, "DELETE", &format!("/api/widgets/{id}"), None, &[]).await;
    assert_eq!((status, lab.prefs().await), (StatusCode::OK, 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_weather_routes_refuse_an_agent_credential() {
    let lab = lab().await;
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let id = lab.draft(two()).await;
    for (method, path, body) in [("POST", "/api/widgets/weather/search".to_owned(), json!({"name": "Berlin", "language": "en"})),
        ("PUT", format!("/api/widgets/{id}/weather/default"), json!({"place": "berlin"}))] {
        let (status, answer) = call(&app, method, &path, Some(body), &[("authorization", "Bearer agent-token-synthetic")]).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}: {answer}");
    }
    assert!(lab.server.requests().is_empty());
    assert_eq!(lab.prefs().await, 0);
}

// ---- The Agent's tools.

fn agent(ws: &Workspace, id: &str) {
    let detail: AgentDetail = serde_json::from_value(json!({
        "agent": {"id": id, "name": id, "cwd": "/tmp", "model": "test", "color": "sage", "threadId": null, "status": "offline",
            "createdAt": "2026-12-23T00:00:00Z", "updatedAt": "2026-12-23T00:00:00Z", "unreadCount": 0, "pendingCount": 0,
            "lastMessage": null, "lastSeq": 0, "reviewedSeq": 0, "error": null},
        "turns": [], "pending": [], "artifacts": []
    }))
    .unwrap();
    ws.store.insert(&detail).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_drafts_a_weather_widget_and_is_told_what_it_would_reach() {
    let lab = lab().await;
    agent(&lab.ws, AGENT);
    let drafted = lab.ws.collaboration_call(Some(AGENT), tools::DRAFT, json!({"requestId": "weather-1", "spec": two()})).await.unwrap();
    assert_eq!(drafted["kind"], "weather");
    // As the guide's example says (yuzuno_guide topic widgets).
    assert_eq!(drafted["needs"], json!({"hosts": ["api.open-meteo.com"], "secretSlots": [], "requestsPerDay": 48, "places": 2,
        "steps": [{"id": "source", "host": "api.open-meteo.com", "path": "/v1/forecast", "secretSlots": [],
            "sends": ["latitude", "longitude", "current", "hourly", "daily", "timezone", "timeformat", "forecast_hours", "forecast_days",
                "temperature_unit", "wind_speed_unit", "precipitation_unit"]}],
        "requests": {"scheduledExpected": 48, "scheduledMax": 48, "perTrial": 1, "perRefresh": 1},
        "transform": null}));
    let guide = include_str!("../../../.agents/skills/yuzuno/references/widgets.md");
    assert!(guide.contains(r#""sends": ["latitude", "longitude", "current", "hourly", "daily", "timezone", "timeformat", "forecast_hours", "forecast_days", "temperature_unit", "wind_speed_unit", "precipitation_unit"]"#));
    let none = lab.ws.collaboration_call(Some(AGENT), tools::DRAFT, json!({"requestId": "weather-2", "spec": definition(json!([]))}))
        .await.unwrap();
    assert_eq!(none["needs"], json!({"hosts": [], "secretSlots": [], "requestsPerDay": 0, "steps": [], "places": 0}));
    let listed = lab.ws.collaboration_call(Some(AGENT), tools::GET, json!({})).await.unwrap();
    assert_eq!(listed["capabilities"]["specs"], json!([1, 2, 3]));
    let kinds: Vec<Value> = listed["widgets"].as_array().unwrap().iter().map(|w| w["kind"].clone()).collect();
    assert_eq!(kinds, [json!("weather"), json!("weather")]);
    let widget = drafted["widgetId"].as_str().unwrap();
    let version = lab.ws.collaboration_call(Some(AGENT), tools::GET, json!({"widgetId": widget, "version": 1})).await.unwrap();
    assert_eq!(version["version"]["spec"]["source"]["places"], json!([berlin(), sydney()]), "its own definition");
    assert!(lab.server.requests().is_empty(), "drafting reads nothing");
}
