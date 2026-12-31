# Home widgets

A Home widget is a value that Core keeps fresh on Home on its own schedule, with no model and no Turn: the weather, a price, the user's subscription usage. Core reads it with a fixed HTTPS GET of a public host, or a few such GETs in a row on one host (spec 2), and shows the fields the definition maps, or shows what the quota reader already reads. A weather widget (spec 3) names the user's places only, and Home draws their weather itself. For something a model has to write, such as a digest or a summary, use a card that refreshes itself (yuzuno_guide topic "brief") instead.

These tools come with the Core release that has them. A session without `widget_draft` cannot draft a widget.

## What you do and what the user does

- **You draft.** `widget_draft` keeps a definition as a draft, or with `widgetId` as a widget's new version. A definition equal to your own latest version of that widget is that version. After a version the user or another Agent wrote, each draft is a new version of yours, whatever it holds. A draft reads nothing: Core sends no request and does not ask the quota reader. A widget's enabled version keeps running until the user enables the new one.
- **The user enables.** On Home the user previews the draft, tries it once and enables that exact version. Enabling authorizes that version's digest, its hosts, the key in each slot as it is then and, for spec 2, each step's flow. A spec 2 version is enabled only after a trial of it that read every step, from a page that showed every step. A new version, or a key set again, waits until the user enables the widget again.
- **You cannot** try, enable, pause, resume, refresh or delete a widget, or set its keys, and you never read what a widget shows. Ask the user for any of these. The widget routes refuse an Agent's credential.
- **Read-only Agents** have neither tool.

After a draft, tell the user what it is, that it waits on Home, and what enabling it would reach. The answer's `needs` has it: the hosts, the key slots and the reads a day, and for spec 2 each step with the query parameters it sends and how many requests it makes.

## Writing a definition

- **Spec 1.** A definition is `spec`, `title`, `intervalMinutes` (1 to 1440), `size` (`small`, `wide` or `large`), `source`, `display` and an optional `attribution`. A refusal starts with its code (`url`, `header`, `display`, …), followed by what to fix.
- **Source `http`.** One `https://` URL of a public host, on port 443. Plain HTTP, private addresses, redirects and other ports are refused. `headers` are fixed values. A key goes only in `secretHeaders`, which maps a header to a key slot. Never write a key in the URL or a header. The user sets each slot's key on Home, bound to the widget's host.
- **Source `quota`.** `show` lists `claude`, `codex` and `deepseek`, each at most once, and the display is `{"quota": "weekLeft"}`. It has no URL, headers or keys. It reads no more often than the quota reader, every 5 minutes. Enabling it grants every account Core lists in those scopes at that moment, a DeepSeek key kept in 1Password never among them. The user confirms that whole list and does not pick accounts one by one. An account added later is neither read nor shown for the widget until the user enables a version again.
- **Display.** `metrics` are 1 to 6 values. Each has a `label` and a JSON Pointer `path` into the answer, with an optional `unit` and `decimals`. `history` keeps one value's recent points. `line` draws `x` against `y`.
- **Personal values.** A location or an account in a URL is the user's: use what the user asked for, and nothing from elsewhere.
- **Reading widgets.** `widget_get` shows each widget's state and codes, and each version's author and `needs`. It shows a version's definition, its digest and its steps' paths only if you wrote it. Its list says which specs this Core reads (`capabilities.specs`) and whether a transform can run here (`capabilities.transforms`).

## Reads chained on one host (spec 2)

Some values take two reads: a city's coordinates, then the weather there. Spec 2 is spec 1 with these:

- **`inputs`.** Up to 8 values the definition holds, by name (`a-z`, `0-9`, `_`): `{"type": "text", "value": "Berlin"}` (at most `maxLength` bytes, 64 unless given, at most 128), or a `number` or an `integer`.
- **`before`.** Up to 4 steps read in order before the `source`. Each has an `id` (`a-z`, `0-9`, `-`; not `source` or `history`), an `http` `source` of its own, and `keep`: 1 to 8 values it keeps of its answer, each a JSON Pointer `path` with a `type` (`number` or `integer`, with an optional `min` and `max`; or `text`, with an optional `maxLength`). `cacheMinutes` (5 to 10080) keeps them that long between scheduled runs. Nothing else of a step's answer is kept.
- **Placeholders.** A later step's URL takes an input or a kept value only as a query parameter's whole value: `name={city}`, `latitude={geo.lat}`. Never in the host, the path, a parameter's name, part of a value or a header (`url`, `header`). A value is sent percent-encoded, so it never changes the URL's shape.
- **Same host only** (`flow`). A kept value goes only to a step on the very host it came from, through any steps between. Two hosts both granted are never a way to pass a value between them. An input may go to any step.
- **Every value kept is sent** (`unused_step`), and the longest the URL could be once written is at most 2048 bytes (`url_too_long`).
- **What Home shows** comes from the source's answer through `display`, as in spec 1, unless the definition has a `transform` (below).
- **Each run is bounded** by the user's run limits: at most 3 reads unless the user allows up to 5, 45 seconds and 2 MiB in all. A step's failure is named after it, such as `http_500@geo`.
- **The user tries every step.** Home shows each step's host, path and parameters, and the requests it makes; a trial reads each step once, and only a trial that read every step enables the version. You cannot try or enable it.

A definition that would send a value elsewhere is refused when you draft it, for example a coordinate found on `geo.example.com` sent to `api.weather.example.com`:

```text
flow: geo.lat comes from geo.example.com and is never sent to api.weather.example.com: a value goes back only to the host it came from, even when both hosts are granted
```

## Code that works out what Home shows (spec 2 `transform`)

Some values take arithmetic a mapping cannot do, such as the low and high of a week of prices. A spec 2 definition may give a `transform` instead of a mapping:

- **`transform`.** `lang` is `js`. `code` (1 byte to 32 KiB) defines `function transform(input)`. `fields` names the 1 to 16 values `input` holds, each by a name (`a-z`, `0-9`, `_`): `{"path": "/prices"}` from the source's answer (`null` where the answer has none), `{"keep": "coin.id"}` a value a step before kept, or `{"history": true}` the widget's recent points as `[observedAt, value]`, oldest first. The code is given these and nothing else: no URL, header, key, other answer or other widget.
- **`display` is `{}`.** The code returns what Home shows: `metrics`, 1 to 6 of `{label, value, unit, decimals}` (a value is a number or a short text; `unit` and `decimals` are optional), an optional `line` `{label, unit, points}` of 1 to 500 `[x, y]` points, and an optional `point`, the number `history` keeps. Anything else is refused (`transform_output`), and so is an input over the user's limit (`transform_input`).
- **It runs only where it can.** Core runs the code in a runner process of its own, within the user's run limits for memory, time, input and output. `capabilities.transforms` is `ready` where it can run, or says why not: `unsupported` (not on this platform: only Linux x86_64 runs transforms), `off` (the user turned transforms off, or Core couldn't read the run limits saved: Settings says so until the user saves them), `missing` or `untrusted` (the runner is not there, or not the bytes its release names). Until it is `ready`, a version with code is drafted and shown but never tried, enabled or resumed, and an enabled one pauses with that reason.
- **The user confirms the code.** Home shows the whole code, its size and its digest. A trial runs it once, only after the user confirms that code, and enabling takes that trial. Any changed byte is a new version, which the user tries and enables again. `needs.transform` gives the code's size and fields, and its `sha256` for your own version. You cannot try or enable it.
- **Failures** are named by what failed: `transform_script`, `transform_deadline`, `transform_memory`, `transform_stack`, `transform_output`, `transform_input`, and `runner_*` for the runner. A trial shows the user a short detail, with keys hidden. A run keeps only the code.

## The weather of the user's places (spec 3)

Spec 3 is a weather widget and nothing else. Home draws it itself, always in °C: each place's current conditions, the next 24 hours and 7 days, with precipitation, wind, humidity, UV and sunrise and sunset.

- **`source`** is `{"type": "weather", "places": [...]}`, up to 8 places. Each has its own `id` (1 to 16 of `a-z`, `0-9` and `-`, starting with a letter), a `name` (1 to 80 characters), an optional `region` the user tells it apart by, its `latitude` and `longitude` with at most two decimals (about a kilometre), and its IANA `timezone`, such as `Europe/Berlin`, which its hours are shown in.
- **Only the places the user named.** A place is the user's: never guess one from the machine's time zone, an address or anything else. With none named, draft no place: a draft may have none yet, and the user adds them on Home.
- **Nothing else to write.** No URL, headers, keys, `inputs`, `before` or `transform`; `display` is `{}`, `size` is `small` and `intervalMinutes` is 15 or more. A spec 3 definition of another source type, and a weather source of spec 1 or 2, are refused (`spec_version`).
- **Core writes its one read**: Open-Meteo's forecast for every place at once, on `api.open-meteo.com`, with each place's coordinates and a fixed list of variables and units. It needs no key. `needs` gives that host, what the read sends, and `places`, how many places it shows; a version that names no place reads nothing and is not tried or enabled until one does.
- **The user keeps the places on Home.** Adding, removing or reordering one is a new version, which the user tries and enables there. Which place the widget shows first is the user's setting on every device, no part of a version. Home's city search sends the name the user types to Open-Meteo's place search; you have no search.
- **Credit.** Home credits Open-Meteo (CC BY 4.0) on the widget; `attribution` is optional.

## Examples

Each example below is a whole definition, followed by the `needs` that `widget_draft` answers for it. The hosts are examples: use a real service the user chose.

Weather, with no key, every 30 minutes:

```json
{"spec": 1, "title": "Weather", "intervalMinutes": 30, "size": "small",
 "source": {"type": "http", "url": "https://api.weather.example.com/v1/forecast?latitude=52.52&longitude=13.41&current=temperature_2m"},
 "display": {"metrics": [{"label": "Now", "path": "/current/temperature_2m", "unit": "°C", "decimals": 1}],
             "history": {"path": "/current/temperature_2m", "label": "Temperature"}},
 "attribution": {"text": "Weather data: Example Weather", "url": "https://weather.example.com"}}
```

```json
{"hosts": ["api.weather.example.com"], "secretSlots": [], "requestsPerDay": 48}
```

A price, with a key the user sets in the slot `prices-key`, every 15 minutes:

```json
{"spec": 1, "title": "Coin price", "intervalMinutes": 15, "size": "wide",
 "source": {"type": "http", "url": "https://api.prices.example.com/v3/simple/price?ids=coin&vs=usd",
            "headers": {"accept": "application/json"}, "secretHeaders": {"x-api-key": "prices-key"}},
 "display": {"metrics": [{"label": "USD", "path": "/coin/usd", "decimals": 2},
                         {"label": "24 h", "path": "/coin/usd_24h_change", "unit": "%", "decimals": 1}],
             "history": {"path": "/coin/usd", "label": "USD"}}}
```

```json
{"hosts": ["api.prices.example.com"], "secretSlots": ["prices-key"], "requestsPerDay": 96}
```

Subscription usage, as the quota reader reads it every 5 minutes:

```json
{"spec": 1, "title": "Subscription usage", "intervalMinutes": 5, "size": "wide",
 "source": {"type": "quota", "show": ["claude", "codex", "deepseek"]},
 "display": {"quota": "weekLeft"}}
```

```json
{"hosts": [], "secretSlots": [], "requestsPerDay": 288, "shows": ["claude", "codex", "deepseek"]}
```

A usage widget sends no request of its own. Its `requestsPerDay` is the quota reader's reads of each account a day while the widget is on.

Weather by city, reading the city's coordinates once a day and the weather at them every 30 minutes, both on one host:

```json
{"spec": 2, "title": "Weather by city", "intervalMinutes": 30, "size": "small",
 "inputs": {"city": {"type": "text", "value": "Berlin"}},
 "before": [{"id": "geo",
             "source": {"type": "http", "url": "https://api.weather.example.com/v1/search?name={city}&count=1"},
             "keep": {"lat": {"path": "/results/0/latitude", "type": "number", "min": -90, "max": 90},
                      "lon": {"path": "/results/0/longitude", "type": "number", "min": -180, "max": 180}},
             "cacheMinutes": 1440}],
 "source": {"type": "http", "url": "https://api.weather.example.com/v1/forecast?latitude={geo.lat}&longitude={geo.lon}&current=temperature_2m"},
 "display": {"metrics": [{"label": "Now", "path": "/current/temperature_2m", "unit": "°C", "decimals": 1}]}}
```

```json
{"hosts": ["api.weather.example.com"], "secretSlots": [], "requestsPerDay": 96,
 "steps": [{"id": "geo", "host": "api.weather.example.com", "path": "/v1/search", "secretSlots": [], "sends": ["name", "count"], "cacheMinutes": 1440},
           {"id": "source", "host": "api.weather.example.com", "path": "/v1/forecast", "secretSlots": [], "sends": ["latitude", "longitude", "current"]}],
 "requests": {"scheduledExpected": 49, "scheduledMax": 96, "perTrial": 2, "perRefresh": 2},
 "transform": null}
```

Its `requests` are a day on schedule while the coordinates are cached (about), and while they are not (at most), then for each trial and each refresh the user asks for, which read every step.

The low and high of a week of prices, worked out by code, every 15 minutes:

```json
{"spec": 2, "title": "Coin range", "intervalMinutes": 15, "size": "wide",
 "source": {"type": "http", "url": "https://api.prices.example.com/v3/coins/coin/market_chart?vs=usd&days=7",
            "headers": {"accept": "application/json"}, "secretHeaders": {"x-api-key": "prices-key"}},
 "transform": {"lang": "js", "fields": {"prices": {"path": "/prices"}},
               "code": "function transform({prices}) { const v = prices.map(p => p[1]); return {metrics: [{label: 'Low', value: Math.min(...v), decimals: 2}, {label: 'High', value: Math.max(...v), decimals: 2}], line: {label: 'USD', points: prices.map(p => [new Date(p[0]).toISOString().slice(5, 13), p[1]])}, point: v[v.length - 1]}; }"},
 "display": {}}
```

```json
{"hosts": ["api.prices.example.com"], "secretSlots": ["prices-key"], "requestsPerDay": 96,
 "steps": [{"id": "source", "host": "api.prices.example.com", "path": "/v3/coins/coin/market_chart", "secretSlots": ["prices-key"], "sends": ["vs", "days"]}],
 "requests": {"scheduledExpected": 96, "scheduledMax": 96, "perTrial": 1, "perRefresh": 1},
 "transform": {"bytes": 312, "fields": ["prices"], "sha256": "250d67dac74e984b941f7beb12b1ac8e73015df2d21eddbfd9eab2718fadc6f4"}}
```

Its `transform` says what the user confirms on Home: the code's size, the fields it is given and the digest of the code it shows them whole.

The weather in two places the user named, every 30 minutes:

```json
{"spec": 3, "title": "Weather", "intervalMinutes": 30, "size": "small",
 "source": {"type": "weather", "places": [
   {"id": "berlin", "name": "Berlin", "region": "Germany", "latitude": 52.52, "longitude": 13.41, "timezone": "Europe/Berlin"},
   {"id": "sydney", "name": "Sydney", "region": "New South Wales, Australia", "latitude": -33.87, "longitude": 151.21, "timezone": "Australia/Sydney"}]},
 "display": {}}
```

```json
{"hosts": ["api.open-meteo.com"], "secretSlots": [], "requestsPerDay": 48, "places": 2,
 "steps": [{"id": "source", "host": "api.open-meteo.com", "path": "/v1/forecast", "secretSlots": [], "sends": ["latitude", "longitude", "current", "hourly", "daily", "timezone", "timeformat", "forecast_hours", "forecast_days", "temperature_unit", "wind_speed_unit", "precipitation_unit"]}],
 "requests": {"scheduledExpected": 48, "scheduledMax": 48, "perTrial": 1, "perRefresh": 1},
 "transform": null}
```

Home shows the user the coordinates it sends (`latitude=52.52,-33.87`) before they enable it.
