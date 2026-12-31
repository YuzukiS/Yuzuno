# Home widgets

A Home widget is a value that Core keeps fresh on Home on its own schedule, with no model and no Turn: the weather, a price, the user's subscription usage. Core reads it with a fixed HTTPS GET of a public host, or a few such GETs in a row on one host (spec 2), and shows the fields the definition maps, gives them to a page of the widget's own (spec 3), or shows what the quota reader already reads. For something a model has to write, such as a digest or a summary, use a card that refreshes itself (yuzuno_guide topic "brief") instead.

These tools come with the Core release that has them. A session without `widget_draft` cannot draft a widget.

## What you do and what the user does

- **You draft.** `widget_draft` keeps a definition as a draft, or with `widgetId` as a widget's new version. A definition equal to your own latest version of that widget is that version. After a version the user or another Agent wrote, each draft is a new version of yours, whatever it holds. A draft reads nothing: Core sends no request and does not ask the quota reader. A widget's enabled version keeps running until the user enables the new one.
- **The user enables.** On Home the user previews the draft, tries it once and enables that exact version. Enabling authorizes that version's digest, its hosts, the key in each slot as it is then and, for spec 2 and 3, each step's flow. A spec 2 or 3 version is enabled only after a trial of it that read every step, from a page that showed every step. A new version, or a key set again, waits until the user enables the widget again.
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

## A page of its own (spec 3 `view`)

Some widgets need more than metrics and a line: several places side by side, a tab per day, an icon per state. Spec 3 is spec 2 with a `view` instead of a `display` or a `transform`:

- **`view`.** `html` is one self-contained HTML file, 1 byte to 96 KiB, with inline `<style>` and `<script>` and images only as `data:` URIs. `fields` names the 1 to 16 values it is given, each by a name (`a-z`, `0-9`, `_`): `{"path": "/current/temperature_2m"}`, the value at that JSON Pointer of the source's answer, or `{"each": "", "take": {"temp": "/current/temperature_2m"}}`, the list at `each` (the answer itself for `""`; an object there is a list of one), each item as the values `take` names in it. Each value is a number, a text, a boolean, null, or a list of those: an object, a list of lists, or the answer whole is refused (`view_type`), and every pointer names one value of its own (64 pointers in all). A pointer ending in the name of a parameter the source sends from a value, such as `latitude` where the URL has `latitude={places.lat}`, is refused: a page is never given what a read sends. `display` is `{}`. Beside its page, a definition is at most 64 KiB. An Agent sends the whole draft as one MCP request of at most 128 KiB of JSON, where each quote, backslash, tab or line end counts twice; a request over that is refused whole and drafts nothing.
- **No key.** A definition with a page reads no source with a key: no `secretHeaders` in any step or in the source (`view`). Keep a keyed source in a definition without a page.
- **The user sees all of it.** Home shows the page's size and digest, each value it takes by its pointer, and tells the user the page sees the public names of the places chosen and the values it shows. The user tries it once and enables that exact version, as any spec 2 version. `needs.view` gives the page's bytes and the names of its fields, and its `sha256` for your own version. Reading a version back with `widget_get` leaves its `html` out (`htmlLeftOut`): draft a new version with the whole definition.

### How the page runs

Home shows the page in the card's sandboxed frame: scripts only, an opaque origin, with Core's preview policy (no `fetch`, XHR, WebSocket, workers, storage, forms, popups, navigation, or outside fonts, images or scripts). Home can't promise a page has no network at all, so never write a page that tries. Home stops showing a page that loads anything else. The card draws the title, how old the data is, the next read, the host and the attribution around it: the page draws only its own content.

It talks with Home by `postMessage`, and Home reads only these, only from its frame:

- From Home, `{type: "yuzuno:theme", vars, scheme}`: Home's colours (`--paper`, `--ink`, `--line`, `--accent-ink`, `--green`) and font (`--font`), and `light` or `dark`, on load and when they change. Use them, with light defaults until the first.
- From Home, `{type: "yuzuno:widget", v: 1, locale, data, status, choices, state}`, once the page says it is ready and again whenever anything changes. Each replaces the last, and the page is not loaded again: keep what the user selected (a tab, a place) while it still applies.
  - `locale` is `zh` or `en`: write every text in both.
  - `data` is null before a first read, and after the user removes the last place. Otherwise `{observedAt, stale, fields, choiceIds}`: `fields` holds each value the view names, by its name; `stale` is true when the read is past its time (show the last data, never zeros); `choiceIds` names the places read, in order, one item of each field for each.
  - `status` is `{reading, error, nextDue, intervalMinutes}`; `error` is null or `{code, at}` for the newest failed read.
  - `choices` is `{<name>: {items, default, max}}` (`{}` without a list): each item `{id, show}`, its texts as the definition names them, in the user's order; `default` is the item shown first on every device, or null for the first. An item not in `choiceIds` yet is being read.
  - `state` is what the page last kept on this device, or null.
- To Home, `{type: "yuzuno:ready"}` once its listener is set; `{type: "yuzuno:height", px}` whenever its content's height changes (kept within 120–1600 px); `{type: "yuzuno:state", value}`, a JSON value of at most 2 KiB kept on this device alone; `{type: "yuzuno:manage", choice}`, which opens Home's own panel for that list.

Keep the page steady and plain:

- **A height that doesn't jump.** At the card's narrowest, 300 px wide (361 px on a phone), every line stays one line: cut a long place name or region with an ellipsis, never wrap it, so switching places, tabs or days never changes the height.
- **At most four font sizes**, each at least 1.2 times the one below, with weight for the rest of the hierarchy.
- **Every state drawn**: no data yet, reading, stale, a failed read with the last data, and an empty list, which asks the user to add a place (`yuzuno:manage`).

### Places the user chooses (spec 3 `choices`)

A page may read a list the user chooses on Home, such as the cities of a weather card. `choices` names one list:

- **`search`.** `url` is an `https://` GET with no header or key, as a step's, whose query takes the text the user types as `{query}`, once, and may take Home's language as `{locale}`; `each` is the pointer to the list of candidates in its answer.
- **`send`.** 1 to 4 numbers of each candidate, by name, each `{"path", "min", "max", "decimals"}`: a pointer of its own, a range, and 0 to 2 decimals, a city's point and never an exact place. `show`: 1 to 6 texts of each candidate shown to the user and the page, by name, each a pointer (a `name` text is the one shown first). `max`: 1 to 8 places.
- **The source takes them** as a query parameter's whole value, `latitude={places.lat}`, each place's number in the list's order, joined by commas. No other step takes them, and no answer's value goes to another host (`flow`).
- **The page takes one value of each place**: every field of its `view` is `each`, with one item for each place read (`view_items` otherwise).
- **Only the user chooses.** On Home the user searches, picks a candidate and confirms the numbers it sends, where they go and how often; then removes, orders and sets the default. You and the page can only ask Home to open that panel. A draft may have no place yet: the user picks the first one in its review, before trying it. So does a new version of an enabled widget whose enabled version has no list of that name (none, or one named otherwise): its places are for its trial alone, and the card reads as before until the user enables it. A version that sends the places otherwise (another path, parameter or number) is tried again with them, as the user confirms that use. A place added to an enabled widget is read once with the list, and kept only if that read works.

Several cities' weather, each in its own tab, every 30 minutes (the page's `html` is shortened here: write the whole page):

```text
{"spec": 3, "title": "Weather", "intervalMinutes": 30, "size": "large",
 "choices": {"places": {"search": {"url": "https://geocoding.weather.example.com/v1/search?name={query}&language={locale}&count=8", "each": "/results"},
                        "send": {"lat": {"path": "/latitude", "min": -90, "max": 90, "decimals": 2},
                                 "lon": {"path": "/longitude", "min": -180, "max": 180, "decimals": 2}},
                        "show": {"name": "/name", "region": "/admin1", "country": "/country"}, "max": 8}},
 "source": {"type": "http", "url": "https://api.weather.example.com/v1/forecast?latitude={places.lat}&longitude={places.lon}&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto"},
 "view": {"fields": {"now": {"each": "", "take": {"temp": "/current/temperature_2m", "code": "/current/weather_code"}},
                     "days": {"each": "", "take": {"high": "/daily/temperature_2m_max", "low": "/daily/temperature_2m_min"}}},
          "html": "<!doctype html><html><head><meta charset=\"utf-8\"><style>…</style></head><body><script>…</script></body></html>"},
 "display": {}}
```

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
