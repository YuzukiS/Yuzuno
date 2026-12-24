import type { SettingEntry, SettingsCategory } from "./settings-catalog.ts";

/**
 * Settings' directory in Simplified Chinese (T-189): each category's and
 * entry's visible text, by id. Product names (Agent, Core, Job, Home, Brief,
 * Workspace, Turn, Codex, Claude, MCP) stay as they are written, as other
 * names and identifiers do. An entry or field missing here is shown in
 * English (localizedEntry).
 */
export const categoriesZh: Record<SettingsCategory, { label: string; short: string; description: string }> = {
  appearance: { label: "外观与交互", short: "外观", description: "此设备如何显示你的 Workspace。" },
  notifications: { label: "通知与提醒", short: "通知", description: "Yuzuno 内的提醒，以及通知能力。" },
  agents: { label: "Agent 与运行环境", short: "Agent", description: "先选择一个 Agent，再更改它的运行设置。" },
  connections: { label: "连接与设备", short: "连接", description: "客户端、Workspace 服务与执行机器各有分工。" },
  projects: { label: "项目与协作", short: "项目", description: "项目配置与 Workspace 共享偏好。" },
  jobs: { label: "Job 与资源", short: "Job", description: "预算作用于所选机器上的托管 Job。" },
  data: { label: "数据、隐私与恢复", short: "数据", description: "存储信息与恢复能力。" },
  updates: { label: "更新与关于", short: "更新", description: "Workspace 服务与桌面客户端的版本和更新，以及帮助、发布说明与许可证。" },
};

type EntryText = Partial<Pick<SettingEntry, "title" | "scope" | "source" | "effect">> & { reason?: string };

export const entriesZh: Record<string, EntryText> = {
  appearance: { title: "主题、文字与布局", scope: "此设备 · 此站点", source: "保存在此浏览器或 WebView 中的偏好；未设置时使用内置默认值。", effect: "更改会立即预览。存储成功后，重新打开仍会保留。可导出为文件，预览后再导入。" },
  "portal-open": { title: "网页与原型的打开方式", scope: "此设备 · 此站点", source: "保存在此浏览器或 WebView 中的选择；未设置时为“在 Yuzuno 内打开”。", effect: "作用于下一次打开的网页或原型。每个入口也提供另一种方式，仅限那一次。" },
  "send-key": { title: "发送消息", scope: "此设备 · 此站点", source: "保存在此浏览器或 WebView 中的选择；未设置时为“自动”。", effect: "立即作用于会话的输入框。存储成功后，重新打开仍会保留。" },
  shortcuts: { title: "键盘快捷键", scope: "此设备 · 此站点", source: "此版本已有的快捷键，按它们在此设备上的实际效果列出，包括此设备为“查找 Agent”“新建 Agent”“搜索此会话”和“下一个需要我的”选择的字母；未设置时使用原来的字母。", effect: "新字母立即生效；如果四者中另一个已在使用它，会被拒绝。存储成功后，重新打开时仍会保留。其他快捷键保持原来的按键。" },
  transfer: { title: "把偏好移到另一台设备", scope: "此设备 · 你保存的文件", source: "此设备当前生效的外观、发送键、时间显示、界面语言和通知选择。不含 Workspace、账户或权限的任何内容；此设备是否发送通知仍由它自己决定。", effect: "导出会写出一个文件。导入会把每组设置与你现有的并排显示；每组单独应用，只在保存到此设备后才生效。它不会在设备之间同步。" },
  "appearance-preset": { title: "共享外观预设", scope: "此 Workspace · 在此设备上应用", source: "此 Workspace 的 Core 保存的一个外观预设，由你选择时从某台设备保存；在那之前没有。", effect: "保存只在它自你读取后未被更改时才会替换它。应用会把每项设置与你的并排显示，并保存到此设备上。只有在你开启后，设备才会单向跟随它；它不是双向同步。" },
  clock: { title: "时钟与时区", scope: "此设备 · 此站点", source: "保存在此浏览器或 WebView 中的选择；未设置时为“系统”和此设备的时区。", effect: "立即改写会话和 Home 中的时间及其日期。保存的时间与相对时间不变。存储成功后，重新打开仍会保留。" },
  language: { title: "界面语言", scope: "此设备 · 此站点", source: "保存在此浏览器或 WebView 中的选择；未设置时为“系统”，即此浏览器的语言。此版本没有的语言显示为英文。", effect: "设置目录、搜索和此设备的页面会立即切换；其他页面仍为英文。人和 Agent 写下的内容、代码与日志从不翻译。" },
  notifications: { title: "通知偏好", scope: "此设备 · 此浏览器", source: "此设备的选择，保存在此浏览器中；权限由浏览器自己管理。“需要你处理”和未读动态始终在 Workspace 内显示。", effect: "仅在 Yuzuno 打开而你在看别处时通知；若选择了每日备份失败提醒，你正在看时也会通知。静音不会改变 Agent 或 Workspace 投递的任何内容；没有推送或后台通知。" },
  "agent-model": { title: "模型、推理与权限", scope: "所选 Agent", source: "此 Agent 保存的选择及其 harness 的目录。原生观测结果另行显示。", effect: "模型与推理强度的更改从下一个 Turn 起生效。编辑页会说明该 harness 的权限生效时机。" },
  "agent-context": { title: "上下文窗口与压缩", scope: "所选 Codex Agent", source: "保存的覆盖值、请求应用的值与原生观测到的用量分开显示。", effect: "“保存”保留选择；“应用”需要会话安全空闲。未知的原生值保持未知。" },
  "auto-continue": { title: "Claude 用量限额重置后继续", scope: "所选本地 Claude Agent", source: "Agent 可以选择继续或等待，也可以跟随 Workspace 默认值（它有自己的条目）。", effect: "当用量限额让 Agent 停下时，此策略决定重置后 Yuzuno 是否发送继续消息。" },
  "auto-continue-default": { title: "用量限额后继续：Workspace 默认值", scope: "此 Workspace · 未自行选择的本地 Claude Agent", source: "由 Core 保存；未保存时为内置：等你处理。", effect: "立即作用于跟随它的 Agent，包括现有 Agent。Agent 自己的选择保持不变。" },
  "agent-defaults": { title: "新 Agent 默认值", scope: "此 Workspace，或项目页面中的项目 · 此后创建的 Agent", source: "由 Core 为 Workspace 保存；项目可以在其页面中覆盖。未设置即 Yuzuno 的内置行为。“跟随 Codex 配置”使用每台机器自己的配置。", effect: "在创建 Agent 时使用。现有 Agent 保留各自的设置，机器仍会在启动时决定是否允许某项权限。" },
  "executor-templates": { title: "执行者模板", scope: "此 Workspace，所有项目通用 · 此后的派发", source: "由 Core 为整个 Workspace 保存；你在这里更改，任一项目的负责人也能更改。以前项目自己的模板已复制到这里。", effect: "派发时指定模板，Core 据此为该任务创建 Agent；不指定时，按新 Agent 的默认设置创建通用执行者。已创建的执行者保留各自的设置。同时运行的执行者数量按机器设置（在“机器”中），其余排队等候。" },
  "executor-routing": { title: "执行者路由", scope: "此 Workspace · 此后启动的执行者", source: "Core 为整个 Workspace 保存的候选顺序，按读到的版本整份保存；你开启之前是关着的。只有你在这里更改。", effect: "新开的执行者用第一个此刻条件都满足、它的机器能跑、启动也成功的候选。已经在运行的执行者不换。设为固定设置的模板不跟随它。" },
  "routing-keys": { title: "账号与密钥", scope: "此 Workspace · Core 自己的地址或手机入口", source: "API key 存在 Workspace 文件夹里一个只有你能读的文件（0600），或只记 1Password 引用；claude-swap 的账号和你指定的 Codex 账号文件夹。key 的值从不显示，也不传回来。登录了允许的 Tailscale 账号的设备都能更改；Agent 的令牌不能。", effect: "执行者路由可以用它们启动执行者。key 只交给用它启动的那一个执行者；已经在运行的执行者不变。" },
  review: { title: "代码审查", scope: "此 Workspace，或项目页面中的项目", source: "Core 为 Workspace 或项目（在其页面中）保存的审查 harness 与模型；未保存时使用内置审查者。", effect: "任务的新审查使用其项目的审查者，否则使用 Workspace 的。进行中的审查保留原来的设置。" },
  credentials: { title: "账户、凭据与 MCP", scope: "执行机器 · 原生 harness", source: "登录与凭据属于执行机器上的原生工具。", effect: "Agent 运行环境与 MCP 状态可在会话检查器中查看，也都在“运行环境与版本”中。", reason: "原生登录与 MCP 配置仍由原生工具管理。执行者路由用的 API key 在「账号与密钥」里。" },
  machines: { title: "执行机器与 SSH", scope: "所选执行机器", source: "机器注册由 Core 保存；SSH 密钥与主机配置属于 OpenSSH。", effect: "在“机器”中选择一台机器，编辑它的连接、新 Agent 默认文件夹和它上面同时运行的执行者数量（未设置时为 3）。现有 Agent 不会移动。" },
  phone: { title: "手机与远程访问", scope: "Workspace 服务 · 其 Windows 电脑上的 Tailscale", source: "Core 保存的手机入口、Core 监听的地址，以及 Tailscale Serve 入口，分别读取并分别显示。", effect: "打开和“检查”不会更改任何内容。“保存并应用”只更改 Core 的手机入口及其自己的 Serve 入口；其他 Serve 入口保持不变。" },
  projects: { title: "项目目录、仓库与服务", scope: "所选项目 · 按执行机器", source: "由 Core 保存的项目设置。默认目录按机器分别记录。", effect: "默认目录只用于预填新 Agent。注册服务不会启动它；归档不会移动文件。" },
  "merge-queue": { title: "合并队列", scope: "所选项目 → 仓库 · 每个已链接的仓库", source: "Core 为每个仓库保存的开关；你开启之前保持关闭。只有你能更改它；Agent 没有对应的工具。", effect: "开启后，Core 合并那里已放行合并的 PR；开启时会列出它可能做的每一项写入。关闭立即保存，Core 不再向那里的 GitHub 写入任何内容。暂停的队列会说明原因，并提供“解除暂停”。" },
  home: { title: "Home 展示", scope: "此 Workspace", source: "由 Core 保存的共享 Home 展示偏好。", effect: "用于之后的 Home 与结果交互。不会更改编辑权限或 Agent 权限。" },
  refreshes: { title: "定时刷新", scope: "此 Workspace · 所有项目的卡片", source: "每张卡片的定时刷新由 Core 随卡片保存，项目的负责人设定；三个上限为整个 Workspace 保存。", effect: "开关会立即暂停或重新开启一张卡片的定时刷新；上限对所有负责人生效。调低不会停掉已经开启的。卡片自己的时间和刷新说明在卡片和报告页上修改。" },
  widgets: { title: "Home 组件", scope: "此 Workspace · Home 上的我的组件", source: "组件、密钥和上限由 Core 为 Workspace 保存。密钥在这里写入，之后不再显示；Agent 只能起草组件，读不到它的数据或密钥。", effect: "Core 自己读取每个已启用的组件，不调用模型、不起 Turn。重新设置密钥不会恢复任何组件：用旧密钥启用的组件会等你在 Home 上重新试读并启用。调低上限不会停掉已经开启的。" },
  budget: { title: "Core 主机 Job 预算", scope: "Core 执行机器", source: "由 Core 保存的托管 Job 的 CPU、内存与交换空间、同时运行的数量、磁盘保留、Windows 上限与 GPU 设置；未保存时为默认值。", effect: "新 Job 的准入使用它们。运行中的 Job 保留各自的预留；原生后台任务不在其内。Job 面板显示 Job 现在的用量。" },
  "remote-budget": { title: "远程机器 Job 预算", scope: "所选执行机器", source: "所选机器保存的同时运行的 Job 数、Job 预算与限制方式，由 Core 随机器保存。", effect: "编辑前先选择机器。保存只影响尚未开始的 Job；限制取决于该执行器的能力。" },
  storage: { title: "数据与存储概览", scope: "此设备 · Workspace 服务 · 原生 CLI", source: "此浏览器为此站点保存的数据，在这里读取；Core 的数据文件夹，由 Core 读取。原生会话历史只计数，不测量大小。", effect: "打开它只会读取。这里不测量文件夹大小。除了你打开的构建输出自动清理和你移除的已准备 Claude 运行环境，这里不删除任何内容。" },
  "build-cleanup": { title: "构建输出自动清理", scope: "此 Workspace · Core 主机", source: "Core 保存的策略；你打开之前保持关闭。只有你能在这里更改；Agent 没有对应的工具。", effect: "打开后，执行者释放满你选的天数，Core 会在没有人使用时删除 Core 的记录能确认是它的目录里的 Cargo debug 构建输出；从不删源代码、分支或 release 构建。打开时会先统计之前释放的执行者留下了多少。" },
  diagnostics: { title: "复制诊断信息", scope: "此客户端 · Workspace 服务", source: "按需收集、已脱敏的诊断报告。", effect: "复制报告不会自动上传它。清除只会删除此设备上记录的错误。" },
  history: { title: "历史与内存信息", scope: "Workspace 服务", source: "Core 报告的历史构成与内存信息。", effect: "只读信息；不会清除会话或原生会话。" },
  backup: { title: "Workspace 备份与恢复", scope: "Workspace 服务 · 其电脑上的一个文件夹", source: "此 Core 制作的备份：数据库、图片副本、Brief 附件、已完成的审查和 Job 文件夹，并附一份未包含内容的清单。更新恢复用的数据库副本不是它。", effect: "在 Core 运行且没有 Job 运行时备份；只恢复到新的或空的文件夹。原生会话与 CLI 账户从不在备份中。" },
  drafts: { title: "草稿存储", scope: "此设备 · 此站点", source: "由此浏览器或 WebView 保存的草稿，每个 Workspace 中的每个 Agent 一份。Yuzuno 开始记录 Workspace 之前保存的草稿会列为未记录 Workspace，并原样保留。粘贴的文本单独保存，只在你选择的草稿中打开。", effect: "显示草稿或把它保存为文本文件不会更改任何内容；图片只计数，不会保存。草稿只在此设备上，不跨设备同步。" },
  updates: { title: "版本与更新", scope: "Workspace 服务 · 桌面客户端", source: "已安装的 Core 与客户端版本，以及可用的已签名发布。", effect: "检查不会安装任何内容。服务更新与桌面更新是分开的操作。" },
  runtime: { title: "运行环境与版本", scope: "Workspace 服务 · 每台执行机器 · 此客户端", source: "Core 的版本、每台机器保存的最近一次检查、Core 当前持有的 Core 主机上 Codex 的连接、Core 主机的 Job 预算、其 Claude bridge 使用的 Claude Agent SDK、每个 Agent 最近一次的 MCP 报告，以及此客户端自己的版本。", effect: "只读。检查在“机器”中进行；这里不会登录、重连或更新。读取 Job 预算可能让 Core 采样 GPU；MCP 的“刷新”会询问一个 Claude Code 会话；“检查模型”会在 Core 主机上进行“新建 Agent”对话框的目录读取。" },
  about: { title: "关于与帮助", scope: "Workspace 服务 · 此页面", source: "Workspace 服务所运行发布中的说明、随此页面提供的许可证文本，以及项目在 GitHub 上的页面。", effect: "只读。链接会在 Yuzuno 之外打开 GitHub；这里不会发送任何内容。" },
};

/** Each entry's short name, in the row of its category's entries. */
export const entriesShortZh: Record<string, string> = {
  appearance: "外观", "portal-open": "打开方式", "send-key": "发送", shortcuts: "快捷键", transfer: "迁移偏好", "appearance-preset": "共享预设",
  clock: "时钟", language: "语言", notifications: "通知", "agent-model": "模型与权限", "agent-context": "上下文",
  "auto-continue": "自动继续", "auto-continue-default": "自动继续默认值", "agent-defaults": "新 Agent 默认值", "executor-templates": "执行者模板", "executor-routing": "执行者路由", "routing-keys": "账号与密钥",
  review: "代码审查", credentials: "账户与 MCP", machines: "机器与 SSH", phone: "手机访问", projects: "项目", "merge-queue": "合并队列", home: "Home", refreshes: "定时刷新", widgets: "Home 组件",
  budget: "Core 主机预算", "remote-budget": "远程预算", storage: "存储", "build-cleanup": "构建清理", diagnostics: "诊断", history: "历史与内存",
  backup: "备份", drafts: "草稿", updates: "版本与更新", runtime: "运行环境", about: "关于与帮助",
};
