/** Executor routing's words (YN-49 S4a), in English and Chinese, and what
 * a candidate, a condition or a schedule is called in a line; and what keeps a
 * candidate from being saved, as YN-34 S3a's check refuses it. */
import { DEEPSEEK_PEAK, LOCAL_MACHINE, credentialFits, isKnown, keyFits, modelShort, sameSchedule, type AnyCondition, type Candidate, type Harness, type NamedMachine, type PoolPick, type PresetId, type Schedule, type Slot } from "./executor-routing";
import { strings } from "./i18n";
import type { AccountsView, RoutingKey } from "./routing-keys";


export const harnessName: Record<Harness, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", dsh: "DeepSeek Harness" };
export const providerName: Record<string, string> = { deepseek: "DeepSeek", anthropic: "Anthropic", openai: "OpenAI" };

export const text = strings({
  // YN-291: the page's two orders, from the same candidates.
  tabsLabel: "Routing for",
  tabExecution: "Executors",
  tabReview: "Reviews",
  title: "Executor routing",
  intro: "When a new executor starts, Core takes the first candidate from the top whose conditions all hold now, that this machine can run, and that starts. Executors already running are never switched.",
  on: "On",
  off: "Off",
  switchLabel: "Executor routing",
  offNote: "Routing is off: new executors start with their templates' own settings.",
  reading: "Reading the routing order…",
  version: (n: number) => `version ${n}`,
  orderTitle: "Candidate order",
  orderHelp: "Drag a handle to reorder, or use the arrows. A candidate keeps its colour when it moves; its number is its place.",
  none: "No candidate yet: add one, or start from a preset.",
  grip: (title: string) => `Reorder ${title}: drag, or press the up and down arrow keys`,
  movedTo: (title: string, n: number) => `${title} moved to place ${n}`,
  moveUp: (title: string) => `Move ${title} up`,
  moveDown: (title: string) => `Move ${title} down`,
  enable: (title: string) => `Use ${title}`,
  edit: (title: string) => `Edit ${title}`,
  collapse: (title: string) => `Close ${title}`,
  tagSub: "Subscription",
  tagApi: "API",
  loginClaude: "This host's login",
  loginCodex: "This host's login (ChatGPT subscription)",
  loginOpencode: "OpenCode's own login",
  pool: (n: number | "all", pick: PoolPick) => `claude-swap pool · ${pick === "soonestReset" ? "the account that resets soonest" : "the account with most left"} · ${n === "all" ? "all accounts" : `${n} ${n === 1 ? "account" : "accounts"}`}`,
  key: (provider: string, source: string) => `API key: ${provider} · ${source}`,
  keyLocal: "this host",
  key1p: "1Password",
  keyMissing: (id: string) => `API key ${id} · not added yet: add it under Accounts & keys`,
  keyPending: (id: string) => `API key ${id}`,
  codexHome: (label: string) => `Codex account: ${label}`,
  codexHomeMissing: (id: string) => `Codex account ${id} · not in the list`,
  codexHomePending: (id: string) => `Codex account ${id} · not checked yet`,
  manageKeys: "Manage accounts & keys",
  keysUnread: (why: string) => `Couldn't read the keys in Accounts & keys (${why}): until they can be read, keys aren't checked here and can't be added here.`,
  keysStale: (why: string) => `Couldn't refresh the keys in Accounts & keys (${why}): this page checks them as last read.`,
  accountsUnread: (why: string) => `Couldn't read claude-swap and Codex accounts (${why}): until they can be read, accounts aren't checked here.`,
  accountsStale: (why: string) => `Couldn't refresh claude-swap and Codex accounts (${why}): this page checks them as last read.`,
  poolUnread: "Couldn't read claude-swap's accounts",
  chipPeakOff: (m?: number) => (m ? `DeepSeek off-peak · at least ${m} min before peak` : "DeepSeek off-peak"),
  chipPeakOn: "DeepSeek peak hours",
  chipInside: (s: string, m?: number) => `Within ${s}${m ? ` · ${m} min left at least` : ""}`,
  chipOutside: (s: string, m?: number) => `Outside ${s}${m ? ` · ${m} min left at least` : ""}`,
  chipQuota: (week?: number) => (week != null ? `Week left ≥ ${week}%` : ""),
  chipCap: (usd: number) => `Today ≤ $${usd}`,
  chipPick: (pick: PoolPick): string => (pick === "soonestReset" ? "The account that resets soonest" : "The account with most left"),
  chipSkip: "Skipped when a reading is unavailable",
  chipPass: "Counted as met when a reading is unavailable",
  chipUnknownKind: (kind: string) => `A condition this version can't show (${kind})`,
  // YN-139: a machine condition's chip, its machines joined.
  chipMachines: (names: string) => `${names} only`,
  chipThisHost: "This host",
  machineJoin: ", ",
  utc: "UTC",
  local: "Core host time",
  days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
  dayRange: (a: string, b: string) => `${a}–${b}`,
  moreSlots: (n: number) => ` +${n}`,
  slotJoin: "; ",
  // The editor.
  label: "Name",
  labelPlaceholder: "Empty: tool and model",
  modelPlaceholder: "The tool's default",
  harness: "Tool",
  model: "Model",
  effort: "Reasoning effort",
  // The model picker (YN-57 S2b): where each tool's list comes from, and its groups.
  modelOther: "Other (type it)…",
  modelTyped: "Model, typed",
  modelReading: (tool: string) => `Reading ${tool}'s models…`,
  modelFromClaude: "From Claude Code on this Core host: its aliases, and the versions they point to now.",
  modelFromCodex: "From Codex on this Core host: its own model list.",
  modelFromDsh: "From DeepSeek Harness on this Core host: the models it offers, as a new executor sees them.",
  modelFromOpencode: (version: string) => `From OpenCode${version ? ` ${version}` : ""} on this Core host: its release's catalog and your OpenCode config, as a new executor sees them.`,
  modelUnreadable: (tool: string, why: string) => `Couldn't read ${tool}'s models on this Core host (${why}). Showing Yuzuno's short list; choose Other to type any model.`,
  modelReread: "Read again",
  modelNotListed: (model: string) => `${model} · not in the list now`,
  modelNotListedNote: (tool: string) => `${tool} doesn't list this model now: it runs only if the executor's ${tool} has it.`,
  modelNeedsKey: (provider: string) => `${provider}'s models need an API key for ${provider}: choose one under Account or key.`,
  groupAliases: "Aliases · follow new releases",
  groupPinned: "Pinned versions",
  groupCodex: "Codex's models",
  groupDsh: "DeepSeek Harness's models",
  groupWithKey: (provider: string) => `${provider} · with this candidate's API key`,
  groupNeedsKey: (provider: string) => `${provider} · only with its own API key`,
  groupEnv: (provider: string) => `${provider} · from this host's environment`,
  groupReady: (provider: string) => `${provider} · no login needed`,
  groupLoggedIn: (provider: string) => `${provider} · logged in`,
  groupShortList: "Yuzuno's short list",
  effortDefault: "The model's own",
  effortDshDefault: "DeepSeek's default",
  credential: "Account or key",
  credLoginClaude: "This host's login",
  credLoginCodex: "This host's login (ChatGPT subscription)",
  credLoginOpencode: "OpenCode's own login",
  credPool: "claude-swap pool",
  credKey: (provider: string, id: string) => `API key: ${provider} (${id})`,
  credHome: (label: string) => `Codex account: ${label}`,
  // An API key for a candidate, added in place (YN-57 S3).
  credGroupAccounts: "Accounts",
  credGroupKeys: "API keys",
  credAddKey: (provider: string) => `Add an API key for ${provider}…`,
  credAddKeyNotHere: (provider: string) => `Add an API key for ${provider} (keys can't be read here)`,
  keyInlineNote: "Saved under Accounts & keys as soon as you save it here, and never shown again. The candidate itself is saved with the page.",
  poolAccounts: "Accounts in the pool",
  poolAll: "All accounts claude-swap lists",
  poolSome: "Only these:",
  poolPick: "Which account first",
  poolPickMost: "The one with most left",
  poolPickSoonest: "The one that resets soonest, until it runs low",
  poolPickHelp: "Among the accounts whose conditions hold, the one whose week resets first; once it falls below \"This week left at least\" or reaches 0%, the next one. Accounts with no known reset come last.",
  account: (n: number) => `Account #${n}`,
  noAccounts: "claude-swap lists no account now.",
  conditions: "Conditions",
  noConditions: "No condition: it's chosen whenever it's reached and can start.",
  addTime: "Time window",
  addQuota: "Subscription left",
  addCap: "Daily spend",
  addMachine: "Only on these machines",
  removeCondition: "Remove this condition",
  timeWindow: "Time window",
  insideOption: "Within these hours",
  outsideOption: "Outside these hours",
  timeZone: "Time zone",
  useDeepseek: "DeepSeek's peak hours",
  deepseekHelp: "UTC, Monday to Friday, 01–04 and 06–10. Its off-peak price is outside them.",
  slot: (n: number) => `Period ${n}`,
  dayOf: (n: number, day: string) => `Period ${n}: ${day}`,
  from: (n: number) => `Period ${n}: from`,
  to: (n: number) => `Period ${n}: to`,
  toHelp: "An end at or before the start runs past midnight; 00:00 as the end is midnight.",
  removeSlot: (n: number) => `Remove period ${n}`,
  addSlot: "Add a period",
  minLeft: "At least this many minutes left in it",
  minutes: "min",
  quota: "Subscription left",
  week: "This week left at least",
  cap: "Daily spend",
  capOwn: "This candidate, at most $ a day",
  machines: "Machines",
  machineHere: "This Core host",
  machineGone: (id: string) => `${id} (removed, or not read)`,
  machineQuotaNote: "On another machine, a subscription-left condition still reads this host's account.",
  unknown: "When a reading is unavailable",
  skip: "Skip this candidate",
  pass: "Count it as met",
  // YN-70: the kinds of work a candidate takes.
  serves: "Work it takes",
  tierStrong: "Strong work only · design, investigation, decisions, checks",
  tierFast: "Fast work only · building what was decided",
  tierBoth: "Both · as before",
  servesHelp: "An executor's kind of work comes from its template, or from the lead for one dispatch. To have this one take fast work while the fast candidate is out of its window, choose Both.",
  chipStrongOnly: "Strong work only",
  chipFastOnly: "Fast work only",
  remove: "Remove this candidate",
  done: "Done",
  // Problems.
  needsFix: "Needs a fix",
  /** The pill is a button that opens the candidate's editor (YN-57). */
  fixIt: (title: string) => `Needs a fix: edit ${title}`,
  modelSpaces: "A model is one name, without spaces.",
  modelOpencode: "An OpenCode model is <provider>/<model>, such as deepseek/deepseek-flash.",
  /** A candidate's harness choice; where Yuzuno's OpenCode support stops is Core's `opencode::VERIFIED` (YN-119). */
  harnessOption: (harness: Harness) => (harness === "opencode" ? "OpenCode (stops at 2.2.5)" : harnessName[harness]),
  keyNeeded: (id: string) => `The key ${id} isn't added yet: add it under Accounts & keys, or choose another.`,
  homeNeeded: (id: string) => `The Codex account ${id} isn't listed: add it under Accounts & keys, or choose another.`,
  labelTooLong: "A name is at most 60 characters.",
  credNotFit: "This tool can't use that account or key.",
  dshKeyOnly: "DeepSeek Harness runs with a DeepSeek API key: choose one under Account or key.",
  poolEmpty: "Choose an account, or all.",
  quotaEmpty: "Give the share of this week left, or remove the condition: a 5-hour share is no longer read.",
  capBad: "A daily spend above $0, at most $10,000.",
  slotsEmpty: "A time window needs a period.",
  slotNoDay: (n: number) => `Period ${n} needs a day.`,
  slotBad: (n: number) => `Period ${n} starts and ends at the same time.`,
  minBad: "1 to 1440 minutes.",
  machinesEmpty: "Choose at least one machine.",
  // Below the list.
  add: "Add a candidate",
  max: (n: number) => `At most ${n} candidates.`,
  presets: "Presets:",
  preset: { deepseekFirst: "DeepSeek off-peak first", subscriptions: "Subscriptions only", subscriptionsThenApi: "Subscriptions first, API after" } as Record<PresetId, string>,
  presetReplace: (name: string) => `Replace the list with “${name}”? It stays unsaved until you save.`,
  replace: "Replace",
  cancel: "Cancel",
  whenNoneTitle: "When none is available",
  whenNoneWait: "New executors wait in the queue. Core checks again every minute and whenever a reading changes; the Agent that dispatched one is told when a candidate may be available first.",
  capTitle: "Daily API spend for the Workspace",
  capHelp: "Applies to every candidate with an API key, on top of its own cap. At the cap no new executor starts with an API key; running ones go on. Spend is what the tools report, not a bill; a day is the Core host's date.",
  capInput: "At most $ a day, all API keys",
  capNone: "No cap",
  // Saving.
  conflict: (n: number, at: string) => `A newer version (${n}${at ? `, saved ${at}` : ""}) is in Core. Nothing was overwritten; your changes are still here.`,
  conflictOrder: "Its order:",
  conflictOff: "Routing off.",
  useSaved: "Use the saved version",
  keepMine: "Keep mine, to save over it",
  refusedAt: (candidate: number, condition?: number) => condition != null ? `Core didn't accept condition ${condition + 1} of candidate ${candidate}:` : `Core didn't accept candidate ${candidate}:`,
  refused: "Core didn't accept the routing order:",
}, {
  tabsLabel: "路由用于",
  tabExecution: "执行",
  tabReview: "审查",
  title: "执行者路由",
  intro: "新开执行者时，Core 从上往下找第一个此刻条件都满足、这台机器能跑、启动也成功的候选。已经在运行的执行者不换。",
  on: "开启",
  off: "关闭",
  switchLabel: "执行者路由",
  offNote: "路由关着：新开的执行者按各自模板的固定设置启动。",
  reading: "正在读取路由顺序…",
  version: (n) => `版本 ${n}`,
  orderTitle: "候选顺序",
  orderHelp: "拖动左边的把手排序，或用上下按钮。候选移动时颜色跟着它走，编号是它现在的位置。",
  none: "还没有候选：添加一个，或从预设开始。",
  grip: (title) => `给 ${title} 排序：拖动，或按上下方向键`,
  movedTo: (title, n) => `${title} 移到了第 ${n} 位`,
  moveUp: (title) => `上移 ${title}`,
  moveDown: (title) => `下移 ${title}`,
  enable: (title) => `启用 ${title}`,
  edit: (title) => `编辑 ${title}`,
  collapse: (title) => `收起 ${title}`,
  tagSub: "订阅",
  tagApi: "API",
  loginClaude: "主机的登录",
  loginCodex: "主机的登录（ChatGPT 订阅）",
  loginOpencode: "OpenCode 自己的登录",
  pool: (n, pick) => `claude-swap 账号池 · ${pick === "soonestReset" ? "先用快重置的" : "选剩余最多的"} · ${n === "all" ? "全部账号" : `${n} 个账号`}`,
  key: (provider, source) => `API key：${provider} · ${source}`,
  keyLocal: "本机密钥库",
  key1p: "1Password",
  keyMissing: (id) => `API key ${id} · 还没添加：在「账号与密钥」里添加`,
  keyPending: (id) => `API key ${id}`,
  codexHome: (label) => `Codex 账号：${label}`,
  codexHomeMissing: (id) => `Codex 账号 ${id} · 不在列表里`,
  codexHomePending: (id) => `Codex 账号 ${id} · 还没核对`,
  manageKeys: "管理账号与密钥 →",
  keysUnread: (why) => `读不到账号与密钥里的 key（${why}）：能读到之前，这里不检查 key，也不能在这里添加。`,
  keysStale: (why) => `刷新账号与密钥里的 key 失败（${why}）：这里按上次读到的检查。`,
  accountsUnread: (why) => `读不到 claude-swap 和 Codex 账号（${why}）：能读到之前，这里不检查账号。`,
  accountsStale: (why) => `刷新 claude-swap 和 Codex 账号失败（${why}）：这里按上次读到的检查。`,
  poolUnread: "读不到 claude-swap 的账号",
  chipPeakOff: (m) => (m ? `DeepSeek 闲时 · 离高峰至少 ${m} 分钟` : "DeepSeek 闲时"),
  chipPeakOn: "DeepSeek 高峰时段",
  chipInside: (s, m) => `在 ${s} 内${m ? ` · 至少还剩 ${m} 分钟` : ""}`,
  chipOutside: (s, m) => `在 ${s} 以外${m ? ` · 至少还剩 ${m} 分钟` : ""}`,
  chipQuota: (week) => (week != null ? `本周剩 ≥ ${week}%` : ""),
  chipCap: (usd) => `今日本项 ≤ $${usd}`,
  chipPick: (pick) => (pick === "soonestReset" ? "先用快重置的账号" : "选剩余最多的账号"),
  chipSkip: "读不到时跳过",
  chipPass: "读不到时当作满足",
  chipUnknownKind: (kind) => `这个版本显示不了的条件（${kind}）`,
  // 机器名以拉丁字母开头时留一个空格：「只在 Mac mini」「只在这台主机」。
  chipMachines: (names) => `只在${/^[\x21-\x7e]/.test(names) ? " " : ""}${names}`,
  chipThisHost: "这台主机",
  machineJoin: "、",
  utc: "UTC",
  local: "Core 主机时间",
  days: ["周一", "周二", "周三", "周四", "周五", "周六", "周日"],
  dayRange: (a, b) => `${a}至${b.replace("周", "")}`,
  moreSlots: (n) => ` 等 ${n + 1} 段`,
  slotJoin: "；",
  label: "名称",
  labelPlaceholder: "不填就用工具和模型",
  modelPlaceholder: "工具的默认模型",
  harness: "工具",
  model: "模型",
  effort: "推理强度",
  modelOther: "其他（手动输入）…",
  modelTyped: "手动输入的模型",
  modelReading: (tool) => `正在读取 ${tool} 的模型…`,
  modelFromClaude: "来自这台 Core 主机上的 Claude Code：它的别名，和别名现在指向的版本。",
  modelFromCodex: "来自这台 Core 主机上 Codex 自己的模型列表。",
  modelFromDsh: "来自这台 Core 主机上的 DeepSeek Harness：它提供的模型，也就是新执行者看到的那份。",
  modelFromOpencode: (version) => `来自这台 Core 主机上的 OpenCode${version ? ` ${version}` : ""}：它这个版本自带的目录加上你的 OpenCode 配置，也就是新执行者看到的那份。`,
  modelUnreadable: (tool, why) => `读不到这台 Core 主机上 ${tool} 的模型（${why}）。先列出 Yuzuno 自带的几个；要别的就选「其他（手动输入）」。`,
  modelReread: "重新读取",
  modelNotListed: (model) => `${model} · 现在不在列表里`,
  modelNotListedNote: (tool) => `${tool} 现在没有列出这个模型：只有执行者的 ${tool} 有它时才能跑。`,
  modelNeedsKey: (provider) => `${provider} 的模型需要 ${provider} 的 API key：在「账号或 key」里选一把。`,
  groupAliases: "别名 · 跟着新版本走",
  groupPinned: "固定版本",
  groupCodex: "Codex 的模型",
  groupDsh: "DeepSeek Harness 的模型",
  groupWithKey: (provider) => `${provider} · 用这个候选的 API key`,
  groupNeedsKey: (provider) => `${provider} · 只能用它自己的 API key`,
  groupEnv: (provider) => `${provider} · 来自主机的环境变量`,
  groupReady: (provider) => `${provider} · 免登录`,
  groupLoggedIn: (provider) => `${provider} · 已登录`,
  groupShortList: "Yuzuno 自带的几个",
  effortDefault: "模型自己的",
  effortDshDefault: "DeepSeek 的默认",
  credential: "账号或 key",
  credLoginClaude: "主机的登录",
  credLoginCodex: "主机的登录（ChatGPT 订阅）",
  credLoginOpencode: "OpenCode 自己的登录",
  credPool: "claude-swap 账号池",
  credKey: (provider, id) => `API key：${provider}（${id}）`,
  credHome: (label) => `Codex 账号：${label}`,
  credGroupAccounts: "账号",
  credGroupKeys: "API key",
  credAddKey: (provider) => `添加 ${provider} 的 API key…`,
  credAddKeyNotHere: (provider) => `添加 ${provider} 的 API key（这里读不到 key）`,
  keyInlineNote: "在这里一保存就存进「账号与密钥」，之后不再显示。候选本身随页面一起保存。",
  poolAccounts: "池里的账号",
  poolAll: "claude-swap 列出的全部账号",
  poolSome: "只用这些：",
  poolPick: "先用哪个账号",
  poolPickMost: "剩得最多的",
  poolPickSoonest: "离重置最近的，用完再换下一个",
  poolPickHelp: "在满足条件的账号里，先用本周额度最早重置的；它低于「本周至少剩」或用到 0% 后，再用下一个。不知道重置时间的排在最后。",
  account: (n) => `账号 #${n}`,
  noAccounts: "claude-swap 现在没有列出账号。",
  conditions: "条件",
  noConditions: "没有条件：轮到它、能启动就选它。",
  addTime: "时间窗口",
  addQuota: "订阅额度",
  addCap: "每日花费",
  addMachine: "只在这些机器上跑",
  removeCondition: "删除这个条件",
  timeWindow: "时间窗口",
  insideOption: "在这些时段内",
  outsideOption: "在这些时段以外",
  timeZone: "时区",
  useDeepseek: "DeepSeek 高峰时段",
  deepseekHelp: "UTC 周一至五 01–04、06–10 点。闲时价格在这些时段以外。",
  slot: (n) => `时段 ${n}`,
  dayOf: (n, day) => `时段 ${n}：${day}`,
  from: (n) => `时段 ${n}：开始`,
  to: (n) => `时段 ${n}：结束`,
  toHelp: "结束早于或等于开始就是跨过午夜；结束填 00:00 就是到午夜。",
  removeSlot: (n) => `删除时段 ${n}`,
  addSlot: "添加时段",
  minLeft: "至少还剩多少分钟",
  minutes: "分钟",
  quota: "订阅额度",
  week: "本周至少剩",
  cap: "每日花费",
  capOwn: "这一项每天最多 $",
  machines: "机器",
  machineHere: "这台 Core 主机",
  machineGone: (id) => `${id}（已移除或未读到）`,
  machineQuotaNote: "在别的机器上，订阅额度条件读的仍是这台主机的账号。",
  unknown: "读不到读数时",
  skip: "跳过这一项",
  pass: "当作满足",
  serves: "接哪种活",
  tierStrong: "只接强 · 设计、调查、决定、核查",
  tierFast: "只接快 · 照定下的做",
  tierBoth: "都接 · 和以前一样",
  servesHelp: "执行者是哪种活，由它的模板定，负责人派发时也可以改。想让它在快候选不在时间窗口里时也接快活，就选「都接」。",
  chipStrongOnly: "只接强活",
  chipFastOnly: "只接快活",
  remove: "删除这一项",
  done: "完成",
  needsFix: "需要修改",
  fixIt: (title) => `需要修改：编辑 ${title}`,
  modelSpaces: "模型是一个名字，不带空格。",
  modelOpencode: "OpenCode 的模型写成 <提供方>/<模型>，例如 deepseek/deepseek-flash。",
  harnessOption: (harness) => (harness === "opencode" ? "OpenCode（停在 2.2.5）" : harnessName[harness]),
  keyNeeded: (id) => `还没有 key ${id}：在「账号与密钥」里添加，或换一个。`,
  homeNeeded: (id) => `Codex 账号 ${id} 不在列表里：在「账号与密钥」里添加，或换一个。`,
  labelTooLong: "名称最多 60 个字。",
  credNotFit: "这个工具用不了这个账号或 key。",
  dshKeyOnly: "DeepSeek Harness 要用 DeepSeek 的 API key：在「账号或 key」里选一个。",
  poolEmpty: "选一个账号，或全部。",
  quotaEmpty: "填本周至少剩多少，或删掉这个条件：5 小时额度已不再判断。",
  capBad: "每日花费要大于 $0，最多 $10,000。",
  slotsEmpty: "时间窗口至少要有一个时段。",
  slotNoDay: (n) => `时段 ${n} 要选至少一天。`,
  slotBad: (n) => `时段 ${n} 的开始和结束是同一时间。`,
  minBad: "1 到 1440 分钟。",
  machinesEmpty: "选至少一台机器。",
  add: "添加候选",
  max: (n) => `最多 ${n} 项。`,
  presets: "预设：",
  preset: { deepseekFirst: "闲时 DeepSeek 优先", subscriptions: "只用订阅", subscriptionsThenApi: "订阅优先，API 兜底" },
  presetReplace: (name) => `用「${name}」替换现在的列表？保存之前不会写入。`,
  replace: "替换",
  cancel: "取消",
  whenNoneTitle: "都不可用时",
  whenNoneWait: "新开的执行者排队等。Core 每分钟、以及每次读数变化时重新判断；派发它的 Agent 会收到最早什么时候可能有候选可用。",
  capTitle: "工作区每日 API 花费",
  capHelp: "对所有用 API key 的候选生效，另外还有各自的上限。到了上限不再新开用 API key 的执行者，正在跑的继续跑。花费是各工具自己报的估算，不是账单；一天按 Core 主机的日期算。",
  capInput: "所有 API key 合计每天最多 $",
  capNone: "不设上限",
  conflict: (n, at) => `Core 里有更新的版本（${n}${at ? `，${at} 保存` : ""}）。什么都没有被覆盖，你的改动还在这里。`,
  conflictOrder: "它的顺序：",
  conflictOff: "路由关着。",
  useSaved: "用保存的版本",
  keepMine: "保留我的，保存时覆盖它",
  refusedAt: (candidate, condition) => condition != null ? `Core 不接受第 ${candidate} 项的第 ${condition + 1} 个条件：` : `Core 不接受第 ${candidate} 项：`,
  refused: "Core 不接受这个路由顺序：",
});
export type Text = ReturnType<typeof text>;

/** One period in a few words: its days and hours. */
export function slotWords(slot: Slot, t: Text): string {
  const days = [...slot.days].sort((a, b) => a - b);
  const contiguous = days.length > 2 && days.every((d, i) => i === 0 || d === days[i - 1] + 1);
  const dayText = days.length === 7 ? "" : contiguous ? t.dayRange(t.days[days[0] - 1], t.days[days.at(-1)! - 1]) : days.map((d) => t.days[d - 1]).join(" ");
  return `${dayText ? `${dayText} ` : ""}${slot.from}–${slot.to}`;
}
export const zoneWords = (schedule: Schedule, t: Text) => (schedule.timeZone === "UTC" ? t.utc : t.local);
/** A schedule in a few words, for its chip: its zone, its first period, and how many more. */
export function scheduleWords(schedule: Schedule, t: Text): string {
  const slot = schedule.slots[0];
  if (!slot) return t.timeWindow;
  return `${zoneWords(schedule, t)} ${slotWords(slot, t)}${schedule.slots.length > 1 ? t.moreSlots(schedule.slots.length - 1) : ""}`;
}

/** A machine a machine condition names, by its name: this Core host, a listed machine's name, else its id (YN-139). */
export const machineWord = (id: string, t: Text, machines: readonly NamedMachine[] | null) =>
  id === LOCAL_MACHINE ? t.chipThisHost : machines?.find((m) => m.id === id)?.name || id;

/** A condition in a few words, for its chip; a machine condition names its machines from `machines` when listed. */
export function chipText(c: AnyCondition, t: Text, machines: readonly NamedMachine[] | null = null): string {
  if (!isKnown(c)) return t.chipUnknownKind(c.kind);
  if (c.kind === "quota") return t.chipQuota(c.weekLeftPct) || t.quota;
  if (c.kind === "dailyApiCap") return t.chipCap(c.usd);
  if (c.kind === "machine") {
    // This Core host first, then the others as saved.
    const ids = [...c.machines.filter((id) => id === LOCAL_MACHINE), ...c.machines.filter((id) => id !== LOCAL_MACHINE)];
    return ids.length ? t.chipMachines(ids.map((id) => machineWord(id, t, machines)).join(t.machineJoin)) : t.addMachine;
  }
  if (sameSchedule(c.schedule, DEEPSEEK_PEAK)) return c.inside ? t.chipPeakOn : t.chipPeakOff(c.minMinutesLeft);
  return (c.inside ? t.chipInside : t.chipOutside)(scheduleWords(c.schedule, t), c.minMinutesLeft);
}

/** What a candidate's account or key is, in a line. */
export function credentialWords(c: Candidate, t: Text, keys: RoutingKey[] | null, accounts: AccountsView | null): { text: string; missing: boolean } {
  const cred = c.credential;
  // DeepSeek Harness has no login here (YN-119 §3.10): one saved so is said to need a key.
  if (cred.kind === "login" && c.harness === "dsh") return { text: t.dshKeyOnly, missing: true };
  if (cred.kind === "login") return { text: c.harness === "codex" ? t.loginCodex : c.harness === "claude" ? t.loginClaude : t.loginOpencode, missing: false };
  if (cred.kind === "pool") return { text: t.pool(cred.accounts === "all" ? "all" : cred.accounts.length, cred.pick), missing: false };
  if (cred.kind === "apiKey") {
    if (!keys) return { text: t.keyPending(cred.keyId), missing: false };
    const key = keys.find((k) => k.id === cred.keyId);
    return key ? { text: t.key(providerName[key.provider] ?? key.provider, key.source === "local" ? t.keyLocal : t.key1p), missing: false } : { text: t.keyMissing(cred.keyId), missing: true };
  }
  const home = accounts?.codexHomes.find((h) => h.id === cred.id);
  return home ? { text: t.codexHome(home.label), missing: false } : accounts ? { text: t.codexHomeMissing(cred.id), missing: true } : { text: t.codexHomePending(cred.id), missing: false };
}
export const titleOf = (c: Candidate) => c.label?.trim() || [harnessName[c.harness] ?? c.harness, modelShort(c.model ?? "")].filter(Boolean).join(" · ");
/** A candidate's name where its card's API tag isn't beside it (labels,
 * announcements, a newer version's order): one with an API key says so, so
 * "Claude Code · opus" by subscription and by API key are told apart. */
export const nameOf = (c: Candidate) => (c.label?.trim() || c.credential.kind !== "apiKey" ? titleOf(c) : `${titleOf(c)} · API`);

export const minutesOf = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
export const usdFits = (n: number | undefined) => n != null && n > 0 && n <= 10_000;

/** What keeps a candidate from being saved, by where it is ("" the candidate,
 * else a condition's place), as Core's check (YN-34 S3a) would refuse it, so
 * it is said here before a save. */
export function problemsOf(c: Candidate, t: Text, keys: RoutingKey[] | null, accounts: AccountsView | null): { at: string; text: string }[] {
  const list: { at: string; text: string }[] = [];
  const model = c.model ?? "";
  if (/\s/.test(model)) list.push({ at: "", text: t.modelSpaces });
  else if (c.harness === "opencode" && model && !/^[^/\s]+\/[^\s]+$/.test(model)) list.push({ at: "", text: t.modelOpencode });
  if ((c.label ?? "").trim().length > 60) list.push({ at: "", text: t.labelTooLong });
  const cred = c.credential;
  if (!credentialFits(c.harness, cred)) list.push({ at: "", text: c.harness === "dsh" ? t.dshKeyOnly : t.credNotFit });
  else if (cred.kind === "apiKey" && keys) {
    const key = keys.find((k) => k.id === cred.keyId);
    if (!key) list.push({ at: "", text: t.keyNeeded(cred.keyId) });
    else if (!keyFits(c.harness, key.provider)) list.push({ at: "", text: t.credNotFit });
  } else if (cred.kind === "codexHome" && accounts && !accounts.codexHomes.some((h) => h.id === cred.id)) list.push({ at: "", text: t.homeNeeded(cred.id) });
  if (cred.kind === "pool" && Array.isArray(cred.accounts) && cred.accounts.length === 0) list.push({ at: "", text: t.poolEmpty });
  c.conditions.forEach((cond, i) => {
    if (!isKnown(cond)) return;
    const at = String(i);
    if (cond.kind === "quota" && cond.weekLeftPct == null) list.push({ at, text: t.quotaEmpty });
    if (cond.kind === "dailyApiCap" && !usdFits(cond.usd)) list.push({ at, text: t.capBad });
    if (cond.kind === "machine" && !cond.machines.length) list.push({ at, text: t.machinesEmpty });
    if (cond.kind === "timeWindow") {
      if (!cond.schedule.slots.length) list.push({ at, text: t.slotsEmpty });
      cond.schedule.slots.forEach((s, n) => {
        if (!s.days.length) list.push({ at, text: t.slotNoDay(n + 1) });
        else if (minutesOf(s.from) === minutesOf(s.to)) list.push({ at, text: t.slotBad(n + 1) });
      });
      if (cond.minMinutesLeft != null && !(cond.minMinutesLeft >= 1 && cond.minMinutesLeft <= 1440)) list.push({ at, text: t.minBad });
    }
  });
  return list;
}
