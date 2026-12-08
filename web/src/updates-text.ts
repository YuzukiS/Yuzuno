import { strings } from "./i18n";
import type { UpdateStatus } from "./updates";

type SourcePhase = NonNullable<UpdateStatus["releaseSource"]>["phase"];

/**
 * Settings → Workspace service in the interface language (T-189). Versions,
 * release IDs, hashes, sizes, platforms, repositories, sources, release
 * notes and what Core says (its reasons and errors) are shown as they came;
 * only this window's own words are here.
 */
/**
 * The system a Core runs on, named from its release's platform (YN-108):
 * `linux-*` is Linux or WSL and `macos-*` is macOS; any other is shown as it
 * came. None while Core has not said.
 */
export function coreSystem(platform: string | undefined): string | undefined {
  if (!platform) return undefined;
  if (platform.startsWith("linux-")) return "Linux / WSL";
  if (platform.startsWith("macos-")) return "macOS";
  return platform;
}

export const updatesText = strings({
  title: "Workspace service",
  intro: (system?: string) =>
    `The Workspace service, Core + Web UI${system ? ` on ${system}` : ""}, changes only when you choose a version to update to. Checking restarts nothing.`,
  installedNow: "Installed now",
  status: "Update status",
  download: "Release download",
  verifiedFiles: (written: number, total: number) => `${written} / ${total} files verified and written`,
  cancelDownload: "Cancel download",
  check: "Check for updates",
  updateTo: (version: string) => `Update to ${version}`,
  cancelUpdate: "Cancel update",
  oneClick: (from: "published" | "local" | "prepared") =>
    `One click ${
      from === "published"
        ? "downloads and verifies it, prepares it, and switches"
        : from === "local"
          ? "prepares it and switches"
          : "switches"
    } once your agents finish their current turns. Conversations and drafts stay.`,
  whatsNew: "What’s new",
  loading: "Checking your version…",
  unmanaged: "Updates are off for this Core",
  development: "This Core uses a development checkout. Install a managed release to enable updates here.",
  updating: (version: string | null) => `Updating to ${version ?? "a new version"}`,
  checkingSigned: "Checking signed releases…",
  downloading: "Downloading the signed package. You can close Settings; the update keeps going.",
  preparing: "Checking the complete release and making room. Your workspace is still available.",
  waiting: "Waiting for your agents. Active agents are asked to save progress and finish their current turn. Long tools may need more time; delivery does not mean paused.",
  elsewhere: "Prepared. The window where you chose this update saves its drafts, then switches once your agents finish their current turns.",
  asking: "Saving your drafts and asking Workspace to switch once your agents finish their current turns…",
  restoring: (recovered: number, total: number | undefined) =>
    `Returning to the same sessions${total ? ` · ${recovered} of ${total}` : ""}. No previous task is sent again.`,
  installing: (label: string | null) => `${label ?? "Installing"}. This window reconnects by itself; your unfinished draft stays with you.`,
  waitEnds: "Wait ends at ",
  continueHere: "Continue in this window",
  installed: (version: string) => `Yuzuno ${version} is installed`,
  reloadLine: "This window still shows the previous version. Reload to use the new one; your drafts are kept.",
  reload: "Reload this window",
  ready: (version: string | undefined) => `Version ${version} is ready`,
  preparedHere: "Prepared on this Core. ",
  available: (version: string | undefined) => `Version ${version} is available`,
  reviewedLocal: "Reviewed local release",
  sized: (bytes: string) => ` · ${bytes}. `,
  signedFrom: (repository: string) => `Signed release from ${repository}`,
  signature: "Publisher signature verified · ",
  upToDate: (version: string) => `Yuzuno ${version} is up to date`,
  checked: (when: string) => `Checked ${when}`,
  noneWaiting: "No newer version is waiting.",
  waitingFor: "Waiting for",
  waitingForLabel: "What the update is waiting for",
  resume: {
    label: "Continued after update",
    sent: "Continued",
    pending: "Continues when its current Turn ends",
    failed: (error?: string) => (error ? `Not sent: ${error}` : "Not sent"),
    uncertain: "Delivery unconfirmed; not sent again. Check the conversation",
    notContinued: "Not continued",
    skipped: {
      newer_input: "Something newer was sent; not sent again",
      closed: "Closed",
      released: "Being released",
      disconnected: "You disconnected it",
      session_changed: "Its session changed",
      turn_not_completed: "Its Turn was stopped or failed; not continued",
    } as Record<string, string>,
  },
  // Keeping busy local Claude sessions running through an update (YN-266,
  // core/src/updates/handoff.rs). What Core said in a refusal's detail is
  // shown as it came.
  handoff: {
    title: "Keep busy Claude sessions running through updates",
    help: "Off by default. When it is on, a local Claude session whose Turn is running or waiting for an approval is not waited for: it goes on in the same Turn and the new version takes it over. That happens only on Linux or WSL, when the new version runs the same Claude bridge and says it can take sessions over; otherwise every busy session is waited for, as before. dsh takes its Workspace credential only when a session starts and cannot switch to the new version's, so dsh sessions are still waited for, as are other harnesses and Agents on other machines. Applies from the next update you start.",
    kept: "Kept running through the update",
    keptLabel: "Sessions the update keeps running",
    adopted: "Taken over; its Turn went on",
    notAdopted: "Not taken over: whether its last step finished is unconfirmed, and nothing is sent again",
    handedBack: "Claude sessions handed to the new version did not go on in their Turn. Whether their last step finished is unconfirmed, and nothing is sent again; each conversation says so.",
    refused: (code: string, detail: string) =>
      code === "platform" ? "Keeping sessions through an update is not available on this system, so this update waits for every busy session."
      : code === "bridge" ? "The new version runs a different Claude bridge, so this update waits for every busy session."
      : code === "release" ? "The new version cannot take sessions over, so this update waits for every busy session."
      : `Whether sessions can be kept was not confirmed (${detail}), so this update waits for every busy session.`,
  },
  finished: {
    complete: "Your workspace, conversations and drafts are still here. Agents that yielded for the update continue on their own.",
    rolledBack: "The previous compatible version is running. Your Workspace data was kept. Agents that yielded for the update continue on their own.",
    cancelled: "The pause request was cancelled. Agents that yielded continue on their own.",
    other: "The operation is saved. Review the details before trying again.",
  },
  lastKept: " The last verified release is kept.",
  reconnecting: "Reconnecting to Workspace service… Your update and drafts are saved.",
  unavailable: (error: string) => `Workspace is unavailable. ${error}`,
  // The status this window could not read (useWorkspaceUpdates).
  statusUnavailable: "Workspace update status is unavailable.",
  stopped: (version: string, reason: string) => `The update to ${version} stopped. ${reason}`,
  notSaved: (error: string) => `This window could not save your choice, so nothing started. ${error}`,
  timedOut: "Request timed out. Check the saved update status before trying again.",
  alsoPublished: (version: string) => `Version ${version} is also published · `,
  details: "Version details",
  installedLabel: "Installed",
  runsAs: "Runs as",
  runsAsValue: (system?: string) => `Workspace service · Core + Web UI${system ? ` · ${system}` : ""}`,
  preparedLabel: "Prepared",
  nextVersion: "Next version",
  release: (platform: string, protocol: number, schema: number, records: number) => `${platform} · API ${protocol} · data ${schema} · records ${records}`,
  source: "Update source",
  localOnly: "Local releases only",
  publishedReleases: "Published releases",
  usesCli: "Uses GitHub CLI on the Core host",
  storage: "Storage",
  stored: (bytes: string, kept: number, keep: number) => `${bytes} on the Core host · ${kept} releases kept · up to ${keep} retained for recovery`,
  progress: "Update progress",
  reusedTitle: "Already done before this update",
  reusedNote: ", already done",
  doneNote: ", done",
  sources: {
    idle: "Check for a published release",
    checking: "Checking signed releases…",
    available: "Signed release available",
    current: "You’re on the latest published version",
    downloading: "Downloading update…",
    verifying: "Verifying and unpacking files…",
    registering: "Registering the verified files as a local update…",
    downloaded: "Download verified — ready to prepare",
    failed: "Release check or download needs attention",
    cancelled: "Download cancelled",
  } as Record<SourcePhase, string>,
}, {
  title: "Workspace 服务",
  intro: (system) =>
    `Workspace 服务（${system ? `${system} 上的 ` : ""}Core + Web UI）只会在你选择要更新到的版本时改变。检查更新不会重启任何东西。`,
  installedNow: "当前已安装",
  status: "更新状态",
  download: "发行版下载",
  verifiedFiles: (written, total) => `已校验并写入 ${written} / ${total} 个文件`,
  cancelDownload: "取消下载",
  check: "检查更新",
  updateTo: (version) => `更新到 ${version}`,
  cancelUpdate: "取消更新",
  oneClick: (from) =>
    `只需点击一次：在你的 Agent 完成当前 Turn 后，${
      from === "published" ? "下载并验证它、准备它，然后切换" : from === "local" ? "准备它，然后切换" : "切换"
    }。会话和草稿都会保留。`,
  whatsNew: "新内容",
  loading: "正在检查你的版本…",
  unmanaged: "此 Core 未开启更新",
  development: "此 Core 使用开发检出。安装受管理的发行版后，才能在这里更新。",
  updating: (version) => `正在更新到 ${version ?? "新版本"}`,
  checkingSigned: "正在检查已签名的发行版…",
  downloading: "正在下载已签名的软件包。你可以关闭设置，更新会继续进行。",
  preparing: "正在检查完整的发行版并腾出空间。你的 Workspace 仍可使用。",
  waiting: "正在等待你的 Agent。活跃的 Agent 会被要求保存进度并完成当前 Turn。耗时较长的工具可能需要更多时间；请求送达不代表已暂停。",
  elsewhere: "已准备好。选择此更新的窗口会先保存其草稿，再在你的 Agent 完成当前 Turn 后切换。",
  asking: "正在保存你的草稿，并请求 Workspace 在你的 Agent 完成当前 Turn 后切换…",
  restoring: (recovered, total) => `正在回到相同的会话${total ? ` · ${recovered} / ${total}` : ""}。不会重新发送之前的任何任务。`,
  installing: (label) => `${label ?? "正在安装"}。此窗口会自行重新连接；你未完成的草稿会保留。`,
  waitEnds: "等待截止于 ",
  continueHere: "在此窗口中继续",
  installed: (version) => `Yuzuno ${version} 已安装`,
  reloadLine: "此窗口仍显示之前的版本。重新载入即可使用新版本；你的草稿会保留。",
  reload: "重新载入此窗口",
  ready: (version) => `版本 ${version} 已就绪`,
  preparedHere: "已在此 Core 上准备好。",
  available: (version) => `版本 ${version} 可用`,
  reviewedLocal: "已审核的本地发行版",
  sized: (bytes) => ` · ${bytes}。`,
  signedFrom: (repository) => `来自 ${repository} 的已签名发行版`,
  signature: "发布者签名已验证 · ",
  upToDate: (version) => `Yuzuno ${version} 已是最新`,
  checked: (when) => `检查于 ${when}`,
  noneWaiting: "没有等待安装的新版本。",
  waitingFor: "正在等待",
  waitingForLabel: "更新正在等待的内容",
  resume: {
    label: "更新后继续",
    sent: "已继续",
    pending: "等它结束当前 Turn 后继续",
    failed: (error) => (error ? `没能发送：${error}` : "没能发送"),
    uncertain: "送达未确认，没有重发，请到会话里核对",
    notContinued: "没有继续",
    skipped: {
      newer_input: "已有新的消息，没有重复发送",
      closed: "已关闭",
      released: "正在释放",
      disconnected: "你断开了它",
      session_changed: "会话已更换",
      turn_not_completed: "原 Turn 被停下或出错，没有继续",
    },
  },
  handoff: {
    title: "更新时让忙碌的 Claude 会话继续运行",
    help: "默认关闭。开启后，本机 Claude 会话的 Turn 正在运行或等待审批时，更新不再等它：它在原 Turn 中继续，由新版本接回。仅在 Linux 或 WSL 上、新版本使用相同的 Claude 连接部分并表明能接回会话时才会这样；否则照常等所有忙碌的会话空闲。dsh 只在会话开始时接收 Workspace 凭证，无法换用新版本的凭证，所以 dsh 会话仍要等它空闲；其他工具和在其他机器上的 Agent 也一样。从下次开始的更新起生效。",
    kept: "更新期间继续运行",
    keptLabel: "更新期间继续运行的会话",
    adopted: "已接回，原 Turn 继续进行",
    notAdopted: "没能接回：上一步是否完成尚未确认，不会自动重发",
    handedBack: "已交给新版本的 Claude 会话没有在原 Turn 中继续。上一步是否完成尚未确认，不会自动重发；各会话中会注明。",
    refused: (code, detail) =>
      code === "platform" ? "此系统不支持在更新中保持会话，这次更新会等所有忙碌的会话空闲。"
      : code === "bridge" ? "新版本的 Claude 连接部分与当前版本不同，这次更新会等所有忙碌的会话空闲。"
      : code === "release" ? "新版本不能接回会话，这次更新会等所有忙碌的会话空闲。"
      : `没能确认能否保持会话（${detail}），这次更新会等所有忙碌的会话空闲。`,
  },
  finished: {
    complete: "你的 Workspace、会话和草稿都还在。按暂停请求让出的 Agent 会自动继续。",
    rolledBack: "正在运行之前的兼容版本。你的 Workspace 数据已保留。按暂停请求让出的 Agent 会自动继续。",
    cancelled: "暂停请求已取消。已让出的 Agent 会自动继续。",
    other: "此操作已保存。请先查看详情再重试。",
  },
  lastKept: " 上次验证过的发行版会保留。",
  reconnecting: "正在重新连接 Workspace 服务… 你的更新和草稿已保存。",
  unavailable: (error) => `Workspace 不可用。${error}`,
  statusUnavailable: "无法读取 Workspace 的更新状态。",
  stopped: (version, reason) => `到 ${version} 的更新已停止。${reason}`,
  notSaved: (error) => `此窗口无法保存你的选择，因此没有开始任何操作。${error}`,
  timedOut: "请求超时。请先查看已保存的更新状态再重试。",
  alsoPublished: (version) => `版本 ${version} 也已发布 · `,
  details: "版本详情",
  installedLabel: "已安装",
  runsAs: "运行方式",
  runsAsValue: (system) => `Workspace 服务 · Core + Web UI${system ? ` · ${system}` : ""}`,
  preparedLabel: "已准备",
  nextVersion: "下一个版本",
  release: (platform, protocol, schema, records) => `${platform} · API ${protocol} · 数据 ${schema} · 记录 ${records}`,
  source: "更新来源",
  localOnly: "仅本地发行版",
  publishedReleases: "已发布的发行版",
  usesCli: "使用 Core 主机上的 GitHub CLI",
  storage: "存储",
  stored: (bytes, kept, keep) => `Core 主机上 ${bytes} · 已保留 ${kept} 个发行版 · 最多保留 ${keep} 个用于恢复`,
  progress: "更新进度",
  reusedTitle: "此更新之前已完成",
  reusedNote: "，此前已完成",
  doneNote: "，已完成",
  sources: {
    idle: "检查已发布的发行版",
    checking: "正在检查已签名的发行版…",
    available: "有已签名的发行版可用",
    current: "你使用的是最新发布的版本",
    downloading: "正在下载更新…",
    verifying: "正在校验、解包并写入文件…",
    registering: "正在将已验证的文件登记为本地候选版本…",
    downloaded: "下载已验证，可以准备",
    failed: "发行版检查或下载需要处理",
    cancelled: "下载已取消",
  },
});
