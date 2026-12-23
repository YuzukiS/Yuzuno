# Home widgets

A Home widget is a value that Core keeps fresh on Home on its own schedule, with no model and no Turn: the weather, a price, the user's subscription usage. Core reads it with a fixed HTTPS GET of a public host and shows the fields the definition maps, or shows what the quota reader already reads. For something a model has to write, such as a digest or a summary, use a card that refreshes itself (yuzuno_guide topic "brief") instead.

These tools come with the Core release that has them. A session without `widget_draft` cannot draft a widget.

## What you do and what the user does

- **You draft.** `widget_draft` keeps a definition as a draft, or with `widgetId` as a widget's new version. A definition equal to your own latest version of that widget is that version. After a version the user or another Agent wrote, each draft is a new version of yours, whatever it holds. A draft reads nothing: Core sends no request and does not ask the quota reader. A widget's enabled version keeps running until the user enables the new one.
- **The user enables.** On Home the user previews the draft, tries it once and enables that exact version. Enabling authorizes that version's digest, its host and the key in each slot as it is then. A new version, or a key set again, waits until the user enables the widget again.
- **You cannot** try, enable, pause, resume, refresh or delete a widget, or set its keys, and you never read what a widget shows. Ask the user for any of these. The widget routes refuse an Agent's credential.
- **Read-only Agents** have neither tool.

After a draft, tell the user what it is, that it waits on Home, and what enabling it would reach. The answer's `needs` has it: the hosts, the key slots and the reads a day.

## Writing a definition

- **Spec 1.** A definition is `spec`, `title`, `intervalMinutes` (1 to 1440), `size` (`small`, `wide` or `large`), `source`, `display` and an optional `attribution`. A refusal starts with its code (`url`, `header`, `display`, …), followed by what to fix.
- **Source `http`.** One `https://` URL of a public host, on port 443. Plain HTTP, private addresses, redirects and other ports are refused. `headers` are fixed values. A key goes only in `secretHeaders`, which maps a header to a key slot. Never write a key in the URL or a header. The user sets each slot's key on Home, bound to the widget's host.
- **Source `quota`.** `show` lists `claude`, `codex` and `deepseek`, each at most once, and the display is `{"quota": "weekLeft"}`. It has no URL, headers or keys. It reads no more often than the quota reader, every 5 minutes. Enabling it grants every account Core lists in those scopes at that moment, a DeepSeek key kept in 1Password never among them. The user confirms that whole list and does not pick accounts one by one. An account added later is neither read nor shown for the widget until the user enables a version again.
- **Display.** `metrics` are 1 to 6 values. Each has a `label` and a JSON Pointer `path` into the answer, with an optional `unit` and `decimals`. `history` keeps one value's recent points. `line` draws `x` against `y`.
- **Personal values.** A location or an account in a URL is the user's: use what the user asked for, and nothing from elsewhere.
- **Reading widgets.** `widget_get` shows each widget's state and codes, and each version's author and `needs`. It shows a version's definition and digest only if you wrote it.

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
