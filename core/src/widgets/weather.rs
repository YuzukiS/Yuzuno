//! A weather widget's read and what Home shows of it (spec 3; R-130,
//! YN-309 design v2).
//!
//! - **One read, written by Core.** A weather definition names its places
//!   only (spec.rs `Place`). Its one read is Open-Meteo's forecast for all
//!   of them at once: a fixed URL on `api.open-meteo.com` with the places'
//!   latitudes and longitudes, two decimals each, and a fixed list of
//!   variables and units (°C, km/h, mm, Unix times). It is an `http` read as
//!   any other (chain.rs `reads`): planned, checked, offered, tried, granted
//!   and scheduled as one, so enabling it grants that host alone and the
//!   offer shows each value it sends.
//! - **A typed snapshot.** The answer is checked into each place's current
//!   conditions, its next `FORECAST_HOURS` hours and `FORECAST_DAYS` days,
//!   in the places' order, never shown as it came: a value missing, `null`
//!   or out of its range is `null`; a series of the wrong length, units
//!   other than those asked for, or a place missing fails the read
//!   (`mapping_missing`, `mapping_type`), and the widget keeps its last good
//!   snapshot and the time it was read.
//! - **A search the user asks for.** `search_source` is the one request a
//!   place search sends, to `geocoding-api.open-meteo.com`, with the name
//!   the user typed; `candidates` keeps of its answer what the user picks a
//!   place by. It is the user's route alone (routes.rs), never a widget's
//!   read, and nothing of it is kept.
use super::{
    chain,
    map::{MapFailure, Mapped},
    spec::{self, Place, Source},
};
use anyhow::{ensure, Result};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

/// Open-Meteo's forecast, the host a weather widget is granted.
pub(crate) const FORECAST: &str = "https://api.open-meteo.com/v1/forecast";
/// Open-Meteo's place search (open-meteo.com/en/docs/geocoding-api).
pub(crate) const GEOCODING: &str = "https://geocoding-api.open-meteo.com/v1/search";
/// Hours from the current one: 24 to show and 12 more, so a snapshot a few
/// hours old still has the next 24 hours.
pub(crate) const FORECAST_HOURS: usize = 36;
/// Days from today: the 7 shown and one more, for a snapshot read before
/// midnight and shown after it.
pub(crate) const FORECAST_DAYS: usize = 8;
/// The most candidates a search asks for.
const SEARCH_COUNT: u32 = 10;
/// A search's name, in characters: Open-Meteo matches from two.
const SEARCH_NAME: std::ops::RangeInclusive<usize> = 2..=64;
/// The languages a search answers names in: Home's own.
const LANGUAGES: [&str; 2] = ["zh", "en"];

/// What a value is, and what it is kept as.
#[derive(Clone, Copy)]
enum Kind {
    /// A finite number within its range, rounded to `decimals`.
    Number { low: f64, high: f64, decimals: u8 },
    /// A WMO weather code, 0 to 99.
    Code,
    /// 0 or 1, kept as false or true.
    Flag,
    /// A Unix time in seconds.
    Time,
}

const TEMPERATURE: Kind = Kind::Number { low: -100.0, high: 70.0, decimals: 1 };
const FEELS_LIKE: Kind = Kind::Number { low: -120.0, high: 80.0, decimals: 1 };
const PERCENT: Kind = Kind::Number { low: 0.0, high: 100.0, decimals: 0 };
const MILLIMETRES: Kind = Kind::Number { low: 0.0, high: 1000.0, decimals: 1 };
const SPEED: Kind = Kind::Number { low: 0.0, high: 500.0, decimals: 1 };
const DEGREES: Kind = Kind::Number { low: 0.0, high: 360.0, decimals: 0 };
const UV: Kind = Kind::Number { low: 0.0, high: 30.0, decimals: 1 };

/// Each variable asked for, as Open-Meteo names it, as the snapshot names
/// it, and what it is.
const CURRENT: [(&str, &str, Kind); 9] = [
    ("temperature_2m", "temperature", TEMPERATURE),
    ("apparent_temperature", "apparentTemperature", FEELS_LIKE),
    ("weather_code", "weatherCode", Kind::Code),
    ("is_day", "isDay", Kind::Flag),
    ("wind_speed_10m", "windSpeed", SPEED),
    ("wind_direction_10m", "windDirection", DEGREES),
    ("wind_gusts_10m", "windGusts", SPEED),
    ("relative_humidity_2m", "humidity", PERCENT),
    ("uv_index", "uvIndex", UV),
];
const HOURLY: [(&str, &str, Kind); 5] = [
    ("temperature_2m", "temperature", TEMPERATURE),
    ("weather_code", "weatherCode", Kind::Code),
    ("precipitation_probability", "precipitationProbability", PERCENT),
    ("precipitation", "precipitation", MILLIMETRES),
    ("is_day", "isDay", Kind::Flag),
];
const DAILY: [(&str, &str, Kind); 8] = [
    ("weather_code", "weatherCode", Kind::Code),
    ("temperature_2m_max", "temperatureMax", TEMPERATURE),
    ("temperature_2m_min", "temperatureMin", TEMPERATURE),
    ("precipitation_probability_max", "precipitationProbabilityMax", PERCENT),
    ("precipitation_sum", "precipitationSum", MILLIMETRES),
    ("sunrise", "sunrise", Kind::Time),
    ("sunset", "sunset", Kind::Time),
    ("uv_index_max", "uvIndexMax", UV),
];
/// The units asked for, and the one variable whose unit Core checks for each.
const UNITS: [(&str, &str, &str); 3] = [
    ("current_units", "temperature_2m", "°C"),
    ("current_units", "wind_speed_10m", "km/h"),
    ("hourly_units", "precipitation", "mm"),
];

fn names(variables: &[(&str, &str, Kind)]) -> String {
    variables.iter().map(|(name, _, _)| *name).collect::<Vec<_>>().join(",")
}

/// A coordinate as the URL sends it: two decimals, `-0.00` as `0.00`.
fn coordinate(value: f64) -> String {
    let text = format!("{value:.2}");
    if text == "-0.00" { "0.00".into() } else { text }
}

/// The URL of a weather widget's one read: every place's coordinates, in
/// order, and the fixed variables and units. None without a place.
pub(crate) fn url(places: &[Place]) -> Option<String> {
    if places.is_empty() {
        return None;
    }
    let latitudes = places.iter().map(|place| coordinate(place.latitude)).collect::<Vec<_>>().join(",");
    let longitudes = places.iter().map(|place| coordinate(place.longitude)).collect::<Vec<_>>().join(",");
    Some(format!("{FORECAST}?latitude={latitudes}&longitude={longitudes}&current={}&hourly={}&daily={}&timezone=auto\
        &timeformat=unixtime&forecast_hours={FORECAST_HOURS}&forecast_days={FORECAST_DAYS}&temperature_unit=celsius\
        &wind_speed_unit=kmh&precipitation_unit=mm", names(&CURRENT), names(&HOURLY), names(&DAILY)))
}

/// The `http` source a weather source reads: its URL, with no header or key.
pub(crate) fn source(places: &[Place]) -> Option<Source> {
    Some(Source {
        kind: "http".into(),
        url: url(places)?,
        headers: BTreeMap::new(),
        secret_headers: BTreeMap::new(),
        show: Vec::new(),
        places: Vec::new(),
    })
}

/// `answer`, Open-Meteo's forecast for `places`, as Home shows it: an array
/// of one object per place in their order, or the object itself for one
/// place. Each place's id, name, region and time zone are the definition's.
pub(crate) fn map(places: &[Place], answer: &Value) -> Result<Mapped, MapFailure> {
    let each: Vec<&Value> = match answer {
        Value::Array(items) => items.iter().collect(),
        Value::Object(_) => vec![answer],
        _ => return Err(MapFailure::Type),
    };
    if each.len() != places.len() || places.is_empty() {
        return Err(MapFailure::Type);
    }
    let shown = places.iter().zip(each).map(|(place, item)| shown(place, item)).collect::<Result<Vec<_>, _>>()?;
    Ok(Mapped { body: json!({"weather": {"provider": "open-meteo", "places": shown}}), point: None })
}

fn shown(place: &Place, item: &Value) -> Result<Value, MapFailure> {
    if !item.is_object() {
        return Err(MapFailure::Type);
    }
    for (units, variable, unit) in UNITS {
        match item.get(units).and_then(|units| units.get(variable)) {
            None => return Err(MapFailure::Missing),
            Some(found) if found != unit => return Err(MapFailure::Type),
            Some(_) => {}
        }
    }
    let offset = item.get("utc_offset_seconds").ok_or(MapFailure::Missing)?.as_i64()
        .filter(|seconds| seconds.abs() <= 18 * 3600).ok_or(MapFailure::Type)?;
    let current = item.get("current").ok_or(MapFailure::Missing)?;
    let mut now = Map::new();
    now.insert("time".into(), json!(time(current.get("time").ok_or(MapFailure::Missing)?).ok_or(MapFailure::Type)?));
    for (name, out, kind) in CURRENT {
        now.insert(out.into(), current.get(name).map_or(Value::Null, |value| value_of(value, kind)));
    }
    Ok(json!({
        "id": place.id,
        "name": place.name,
        "region": place.region,
        "timezone": place.timezone,
        "utcOffsetSeconds": offset,
        "current": now,
        "hourly": series(item.get("hourly").ok_or(MapFailure::Missing)?, &HOURLY, FORECAST_HOURS + 12)?,
        "daily": series(item.get("daily").ok_or(MapFailure::Missing)?, &DAILY, FORECAST_DAYS + 8)?,
    }))
}

/// A series' times, strictly rising, 1 to `most` of them, and each
/// variable's values at those times, as many.
fn series(block: &Value, variables: &[(&str, &str, Kind)], most: usize) -> Result<Value, MapFailure> {
    let Value::Array(times) = block.get("time").ok_or(MapFailure::Missing)? else { return Err(MapFailure::Type) };
    if times.is_empty() || times.len() > most {
        return Err(MapFailure::Type);
    }
    let times = times.iter().map(time).collect::<Option<Vec<i64>>>().ok_or(MapFailure::Type)?;
    if times.windows(2).any(|pair| pair[0] >= pair[1]) {
        return Err(MapFailure::Type);
    }
    let mut out = Map::new();
    out.insert("time".into(), json!(times));
    for (name, key, kind) in variables {
        let values = match block.get(*name) {
            None => vec![Value::Null; times.len()],
            Some(Value::Array(values)) if values.len() == times.len() => values.iter().map(|value| value_of(value, *kind)).collect(),
            Some(_) => return Err(MapFailure::Type),
        };
        out.insert((*key).into(), Value::Array(values));
    }
    Ok(Value::Object(out))
}

fn time(value: &Value) -> Option<i64> {
    value.as_i64().filter(|seconds| *seconds > 0)
}

/// A value as the snapshot keeps it: of its kind and range, or `null`.
fn value_of(value: &Value, kind: Kind) -> Value {
    let number = value.as_f64().filter(|number| value.is_number() && number.is_finite());
    match (kind, number) {
        (Kind::Number { low, high, decimals }, Some(number)) if (low..=high).contains(&number) => {
            json!(super::map::rounded(number, Some(decimals)))
        }
        (Kind::Code, Some(_)) => value.as_u64().filter(|code| *code <= 99).map_or(Value::Null, |code| json!(code)),
        (Kind::Flag, Some(_)) => match value.as_u64() {
            Some(0) => json!(false),
            Some(1) => json!(true),
            _ => Value::Null,
        },
        (Kind::Time, Some(_)) => time(value).map_or(Value::Null, |seconds| json!(seconds)),
        _ => Value::Null,
    }
}

/// The one request a place search sends: `name`, as the user typed it, and
/// the language Home shows names in. Refused as `search` when the name is
/// not 2 to 64 characters or has a control character.
pub(crate) fn search_source(name: &str, language: &str) -> Result<Source> {
    let name = name.trim();
    ensure!(SEARCH_NAME.contains(&name.chars().count()) && !name.chars().any(char::is_control),
        "search: a place's name is {} to {} characters", SEARCH_NAME.start(), SEARCH_NAME.end());
    ensure!(LANGUAGES.contains(&language), "search: the language is {}", LANGUAGES.join(" or "));
    Ok(Source {
        kind: "http".into(),
        url: format!("{GEOCODING}?name={}&count={SEARCH_COUNT}&language={language}&format=json", chain::encode(name)),
        headers: BTreeMap::new(),
        secret_headers: BTreeMap::new(),
        show: Vec::new(),
        places: Vec::new(),
    })
}

/// What the user picks a place by, of a search's answer: each result with
/// a name, coordinates and a time zone this Core takes, its coordinates to
/// two decimals as a definition holds them. An answer with no `results` is
/// no place found.
pub(crate) fn candidates(answer: &Value) -> Vec<Value> {
    let Some(results) = answer.get("results").and_then(Value::as_array) else { return Vec::new() };
    let text = |result: &Value, field: &str| {
        result.get(field).and_then(Value::as_str).filter(|text| !text.chars().any(char::is_control)).map(str::trim).unwrap_or_default()
            .chars().take(80).collect::<String>()
    };
    results.iter().take(SEARCH_COUNT as usize).filter_map(|result| {
        let name = text(result, "name");
        let latitude = (result.get("latitude")?.as_f64()? * 100.0).round() / 100.0;
        let longitude = (result.get("longitude")?.as_f64()? * 100.0).round() / 100.0;
        let timezone = result.get("timezone")?.as_str()?;
        let usable = !name.is_empty() && latitude.abs() <= 90.0 && longitude.abs() <= 180.0 && spec::timezone(timezone);
        usable.then(|| json!({
            "name": name,
            "admin1": text(result, "admin1"),
            "admin2": text(result, "admin2"),
            "country": text(result, "country"),
            "countryCode": text(result, "country_code"),
            "population": result.get("population").and_then(Value::as_u64),
            "timezone": timezone,
            "latitude": latitude,
            "longitude": longitude,
        }))
    }).collect()
}
