import { strings, type Language } from "./i18n";

/** One first-run item of an SSH machine's check (YN-280): what a first Job or
 * Agent there needs, as Core found it at that check. Facts only; this page
 * says them. `detail` is the machine's, the shell's or Core's own words. */
export interface FirstRunItem {
  key:
    | "ssh"
    | "python"
    | "machineId"
    | "jobsHelper"
    | "linger"
    | "killUserProcesses"
    | "controllers"
    | "limits"
    | "gpu"
    | "git"
    | "node"
    | "socketPath"
    | string;
  state: "ok" | "problem" | "notice" | "unconfirmed" | string;
  /** Where it is fixed: this Core's host (its SSH), the machine, or this
   * machine's entry in Settings → Machines. */
  place: "thisHost" | "machine" | "settings" | string;
  neededFor: "all" | "jobs" | "strict" | "gpu" | "agents" | "guardGit" | string;
  found?: Record<string, unknown>;
  detail?: string;
}

type Found = Record<string, unknown>;
const str = (found: Found | undefined, key: string) => (typeof found?.[key] === "string" ? (found[key] as string) : "");
const num = (found: Found | undefined, key: string) => (typeof found?.[key] === "number" ? (found[key] as number) : 0);
const list = (found: Found | undefined, key: string) =>
  Array.isArray(found?.[key]) ? (found[key] as unknown[]).filter((v): v is string => typeof v === "string") : [];
const gpus = (found: Found | undefined) =>
  Array.isArray(found?.devices)
    ? (found.devices as { name?: unknown; memoryMiB?: unknown }[]).map((d) =>
        typeof d?.name === "string" ? d.name + (typeof d.memoryMiB === "number" ? ` (${Math.round(d.memoryMiB / 1024)} GiB)` : "") : "?",
      )
    : [];

const LINGER = "loginctl enable-linger $USER";
const CONTROLLERS = "cat /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers";
const KILL = "busctl get-property org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager KillUserProcesses";

// What each item says, in the interface language. Commands, paths, versions,
// GPU names and the machine's own words stay as written.
const text = strings({
  heading: "First run",
  place: { thisHost: "Fix on this host (Core’s)", machine: "Fix on the machine", settings: "Fix in this machine’s settings here" } as Record<string, string>,
  state: { problem: "To fix", notice: "Note", unconfirmed: "Not confirmed", ok: "Ready" } as Record<string, string>,
  neededFor: { all: "Everything", jobs: "Jobs", strict: "Strict limits", gpu: "GPU Jobs", agents: "Agents", guardGit: "Git guard" } as Record<string, string>,
  ready: "Ready",
  untested:
    "Not checked here: a Job that runs on across a dropped connection, and a remote Agent’s turn across one. Try each once after this check passes.",
  name: {
    ssh: "SSH", python: "Python", machineId: "machine-id", jobsHelper: "Jobs helper", linger: "linger",
    killUserProcesses: "logind", controllers: "cgroup controllers", limits: "limits", gpu: "GPUs", git: "git", node: "Node.js",
    socketPath: "socket path",
  } as Record<string, string>,
  ssh: {
    ok: "SSH from this host works without a prompt (batch mode, known host key).",
    hostKey: (target: string) => `The machine’s host key is unknown or has changed. On this host, connect once with ssh ${target} and verify its fingerprint.`,
    auth: "The machine refused this host’s key. Add this host’s public key to the machine’s ~/.ssh/authorized_keys, or fix the key in this host’s SSH configuration. A machine that asks for a one-time code or a hardware key touch cannot be used.",
    resolve: "This host cannot resolve the address. Check its Host entry in this host’s ~/.ssh/config.",
    network: "The machine did not accept the connection. Check that it is on, that sshd runs there, and that this host can reach it.",
    python: "python3 is not on the PATH SSH gives on the machine.",
    other: "SSH failed for a reason Core cannot sort; its message is below.",
  },
  python: {
    ok: (version: string) => `Python ${version} runs the Jobs helper.`,
    problem: "python3 there cannot run the Jobs helper, which needs Python 3.6 or newer. Install one on the PATH SSH gives.",
  },
  machineId: {
    ok: "The machine has a machine-id.",
    problem: "The machine has no machine-id, so Core cannot tell it from another machine at the same address. On the machine: sudo systemd-machine-id-setup",
  },
  jobsHelper: "The Jobs helper did not answer, so its items were not checked:",
  linger: {
    ok: "The account lingers: its systemd user manager keeps running without a login.",
    problem: "The account does not linger, so its systemd user manager can stop when the last login ends: strict starts no Job and limited holds no limit. On the machine (may need an administrator):",
  },
  kill: {
    ok: "logind keeps a session’s processes when it ends (KillUserProcesses=no).",
    problem: "logind stops a session’s processes when it ends (KillUserProcesses=yes): a Job’s supervisor started over SSH would stop when its connection closes. An administrator sets KillUserProcesses=no in /etc/systemd/logind.conf, or names this account in KillExcludeUsers.",
    unconfirmed: "logind’s KillUserProcesses could not be read (no busctl or system bus). Read it on the machine:",
  },
  controllers: {
    ok: "The systemd user manager answers, with cpu and memory delegated.",
    manager: "This account’s systemd user manager does not answer over SSH (systemctl --user), so no limit can be held.",
    busctl: "busctl is missing on the machine, so no limit can be held.",
    missing: (missing: string) => `The user manager is not delegated ${missing}. See what it has; an administrator delegates the rest (Delegate= of user@.service):`,
  },
  limits: {
    strictOk: "Strict: each Job’s CPU and memory are held there.",
    strictNo: "Strict starts no Job there until the items above are fixed; or choose Limited for this machine.",
    limitedOk: "Limited: each Job’s CPU and memory are held there.",
    limitedNo: (lingers: boolean): string =>
      lingers
        ? "Limited: Jobs run, and what cannot be held is only recorded."
        : "Limited: Jobs run, and their limits are only recorded until the account lingers.",
    legacy: "Record only: this machine was added before limits. Choose Strict or Limited in its settings to hold them.",
    mac: "A Mac: every Job runs limited, its limits recorded only (macOS has no cgroup).",
  },
  gpu: {
    ok: (names: string) => `The machine’s remote session last read ${names}. GPU Jobs start only on a fresh reading.`,
    none: "The machine’s remote session ran nvidia-smi there, but it lists no GPU.",
    absent: "The machine’s remote session found no nvidia-smi on the PATH SSH gives, so GPU Jobs there would wait. If the machine has NVIDIA GPUs, put nvidia-smi on that PATH.",
    problem: "The machine’s remote session could not read GPUs there: nvidia-smi failed or the driver is unavailable.",
    unread: "Not read by this check. The machine’s remote session reads GPUs while a GPU Job waits there, and the Job starts only on a fresh reading.",
  },
  git: {
    ok: (version: string) => `${version}.`,
    notice: "git is not on the PATH SSH gives: Jobs there need guardGit set to false.",
  },
  node: {
    ok: (version: string) => `Node.js ${version}.`,
    old: (version: string, needs: number) => `Node.js ${version} is older than ${needs}: Claude Agents there need Node.js ${needs} or newer.`,
    absent: (needs: number) => `Node.js was not found: Claude Agents there need Node.js ${needs} or newer.`,
  },
  socket: {
    ok: (length: number, limit: number) => `Agent sockets under the data root fit: ${length} of fewer than ${limit} bytes.`,
    problem: (root: string, length: number, limit: number) =>
      `The data root ${root} makes Agent sockets ${length} bytes, and they must stay under ${limit}. Choose a shorter data root for this machine.`,
    unconfirmed: "The data root could not be resolved, so the socket length is not known:",
  },
  summaryReady: "First run: ready",
  summaryNone: "First run: not checked yet",
  summary: (parts: string[]) => `First run: ${parts.join(", ")}`,
  toFix: (n: number, place: string) => `${n} to fix ${place}`,
  where: { thisHost: "on this host", machine: "on the machine", settings: "in its settings" } as Record<string, string>,
  notConfirmed: (n: number) => `${n} not confirmed`,
}, {
  heading: "首次运行",
  place: { thisHost: "在本机（Core 所在机器）修复", machine: "在那台机器上修复", settings: "在这里的机器设置中修复" },
  state: { problem: "待修复", notice: "提示", unconfirmed: "未确认", ok: "就绪" },
  neededFor: { all: "全部功能", jobs: "Jobs", strict: "严格限额", gpu: "GPU Job", agents: "Agent", guardGit: "Git 守护" },
  ready: "就绪",
  untested: "这里没有检查：断网期间 Job 是否继续运行，以及远端 Agent 的回合能否跨过断线。检查通过后，请各试一次。",
  name: {
    ssh: "SSH", python: "Python", machineId: "machine-id", jobsHelper: "Jobs helper", linger: "linger",
    killUserProcesses: "logind", controllers: "cgroup 控制器", limits: "限额", gpu: "GPU", git: "git", node: "Node.js",
    socketPath: "socket 路径",
  },
  ssh: {
    ok: "从本机 SSH 连接无需任何提示（批处理模式，主机密钥已知）。",
    hostKey: (target) => `那台机器的主机密钥未知或已变化。请在本机用 ssh ${target} 连接一次，并核对指纹。`,
    auth: "那台机器拒绝了本机的密钥。请把本机公钥加入那台机器的 ~/.ssh/authorized_keys，或修正本机 SSH 配置中的密钥。需要一次性验证码或硬件密钥按键的机器无法使用。",
    resolve: "本机无法解析这个地址。请检查本机 ~/.ssh/config 中的 Host 条目。",
    network: "那台机器没有接受连接。请确认它已开机、sshd 在运行，且本机能访问到它。",
    python: "那台机器上 SSH 给出的 PATH 中没有 python3。",
    other: "SSH 失败，Core 无法判断原因；原始消息见下方。",
  },
  python: {
    ok: (version) => `Python ${version} 可以运行 Jobs helper。`,
    problem: "那里的 python3 无法运行 Jobs helper（需要 Python 3.6 或更新版本）。请在 SSH 给出的 PATH 中安装一个。",
  },
  machineId: {
    ok: "这台机器有 machine-id。",
    problem: "这台机器没有 machine-id，Core 无法把它和同一地址上的另一台机器区分开。在那台机器上运行：sudo systemd-machine-id-setup",
  },
  jobsHelper: "Jobs helper 没有回答，以下各项未检查：",
  linger: {
    ok: "账户已开启 linger：没有登录时，它的 systemd 用户管理器也会继续运行。",
    problem: "账户没有开启 linger，最后一个登录结束时 systemd 用户管理器可能停止：严格模式不会启动 Job，有限模式不会限住任何额度。在那台机器上运行（可能需要管理员）：",
  },
  kill: {
    ok: "会话结束时 logind 保留其进程（KillUserProcesses=no）。",
    problem: "会话结束时 logind 会停止其进程（KillUserProcesses=yes）：经 SSH 启动的 Job supervisor 会在连接关闭时停止。请管理员在 /etc/systemd/logind.conf 中设置 KillUserProcesses=no，或把这个账户写入 KillExcludeUsers。",
    unconfirmed: "无法读取 logind 的 KillUserProcesses（没有 busctl 或系统总线）。请在那台机器上读取：",
  },
  controllers: {
    ok: "systemd 用户管理器有回应，并已委派 cpu 和 memory。",
    manager: "这个账户的 systemd 用户管理器在 SSH 下没有回应（systemctl --user），无法限住任何额度。",
    busctl: "那台机器上没有 busctl，无法限住任何额度。",
    missing: (missing) => `用户管理器没有被委派 ${missing}。先看看它有哪些；其余的由管理员委派（user@.service 的 Delegate=）：`,
  },
  limits: {
    strictOk: "严格模式：每个 Job 的 CPU 和内存都在那里限住。",
    strictNo: "修好上面的各项之前，严格模式不会在那里启动任何 Job；也可以给这台机器改选有限模式。",
    limitedOk: "有限模式：每个 Job 的 CPU 和内存都在那里限住。",
    limitedNo: (lingers) => (lingers ? "有限模式：Job 会运行，无法限住的部分只做记录。" : "有限模式：Job 会运行；账户开启 linger 之前，限额只做记录。"),
    legacy: "仅记录：这台机器是在限额功能之前添加的。在它的设置中选择严格或有限模式，才会限住额度。",
    mac: "Mac：每个 Job 都以有限模式运行，限额只做记录（macOS 没有 cgroup）。",
  },
  gpu: {
    ok: (names) => `这台机器的远端会话上次读到 ${names}。GPU Job 只依据新的读数启动。`,
    none: "这台机器的远端会话运行了 nvidia-smi，但它没有列出 GPU。",
    absent: "这台机器的远端会话在 SSH 给出的 PATH 中没有找到 nvidia-smi，那里的 GPU Job 会一直等待。如果这台机器有 NVIDIA GPU，请把 nvidia-smi 加入这个 PATH。",
    problem: "这台机器的远端会话无法读取那里的 GPU：nvidia-smi 运行失败，或驱动不可用。",
    unread: "本次检查不读取 GPU。那里有 GPU Job 等待时，远端会话才会读取 GPU，Job 只依据新的读数启动。",
  },
  git: {
    ok: (version) => `${version}。`,
    notice: "SSH 给出的 PATH 中没有 git：那里的 Job 需要把 guardGit 设为 false。",
  },
  node: {
    ok: (version) => `Node.js ${version}。`,
    old: (version, needs) => `Node.js ${version} 低于 ${needs}：那里的 Claude Agent 需要 Node.js ${needs} 或更新版本。`,
    absent: (needs) => `没有找到 Node.js：那里的 Claude Agent 需要 Node.js ${needs} 或更新版本。`,
  },
  socket: {
    ok: (length, limit) => `数据目录下的 Agent socket 长度合适：${length} 字节，需小于 ${limit}。`,
    problem: (root, length, limit) => `数据目录 ${root} 使 Agent socket 达到 ${length} 字节，必须小于 ${limit}。请给这台机器选一个更短的数据目录。`,
    unconfirmed: "无法解析数据目录，socket 长度未知：",
  },
  summaryReady: "首次运行：就绪",
  summaryNone: "首次运行：尚未检查",
  summary: (parts) => `首次运行：${parts.join("，")}`,
  toFix: (n, place) => `${place} ${n} 项待修复`,
  where: { thisHost: "本机", machine: "那台机器", settings: "机器设置" },
  notConfirmed: (n) => `${n} 项未确认`,
});

type Words = ReturnType<typeof text>;

/** What one item says, and the command it names where one fixes or reads it. */
export function describe(item: FirstRunItem, t: Words, target: string): { text: string; command?: string } {
  const f = item.found;
  const ok = item.state === "ok";
  switch (item.key) {
    case "ssh": {
      if (ok) return { text: t.ssh.ok };
      const cause = str(f, "cause");
      if (cause === "hostKey") return { text: t.ssh.hostKey(target), command: `ssh ${target}` };
      if (cause === "auth" || cause === "resolve" || cause === "network" || cause === "python") return { text: t.ssh[cause] };
      return { text: t.ssh.other };
    }
    case "python":
      return ok ? { text: t.python.ok(str(f, "version")) } : { text: t.python.problem };
    case "machineId":
      return ok ? { text: t.machineId.ok } : { text: t.machineId.problem };
    case "jobsHelper":
      return { text: t.jobsHelper };
    case "linger":
      return ok ? { text: t.linger.ok } : { text: t.linger.problem, command: LINGER };
    case "killUserProcesses":
      if (ok) return { text: t.kill.ok };
      return item.state === "unconfirmed" ? { text: t.kill.unconfirmed, command: KILL } : { text: t.kill.problem };
    case "controllers": {
      if (ok) return { text: t.controllers.ok };
      if (f?.manager !== true) return { text: t.controllers.manager };
      if (f?.busctl !== true) return { text: t.controllers.busctl };
      return { text: t.controllers.missing(list(f, "missing").join(", ")), command: CONTROLLERS };
    }
    case "limits": {
      if (str(f, "platform") === "Darwin") return { text: t.limits.mac };
      const mode = str(f, "mode");
      if (mode === "legacy") return { text: t.limits.legacy };
      if (mode === "strict") return { text: ok ? t.limits.strictOk : t.limits.strictNo };
      return { text: ok ? t.limits.limitedOk : t.limits.limitedNo(f?.lingers === true) };
    }
    case "gpu": {
      if (f?.read !== true) return { text: t.gpu.unread };
      if (ok) return { text: t.gpu.ok(gpus(f).join(", ")) };
      if (item.state === "problem") return { text: t.gpu.problem };
      return { text: f?.found === true ? t.gpu.none : t.gpu.absent };
    }
    case "git":
      return ok ? { text: t.git.ok(str(f, "version")) } : { text: t.git.notice };
    case "node": {
      if (ok) return { text: t.node.ok(str(f, "version")) };
      const needs = num(f, "needs") || 20;
      return str(f, "version") ? { text: t.node.old(str(f, "version"), needs) } : { text: t.node.absent(needs) };
    }
    case "socketPath": {
      const limit = num(f, "limit") || 104;
      if (ok) return { text: t.socket.ok(num(f, "length"), limit) };
      if (item.state === "unconfirmed") return { text: t.socket.unconfirmed };
      return { text: t.socket.problem(str(f, "root"), num(f, "length"), limit) };
    }
    default:
      return { text: item.key };
  }
}

const PLACES = ["thisHost", "machine", "settings"] as const;

/** Problems to fix by place, and what could not be confirmed. */
export function firstRunCounts(items: FirstRunItem[] | undefined) {
  const toFix: Record<string, number> = { thisHost: 0, machine: 0, settings: 0 };
  let unconfirmed = 0;
  for (const item of items ?? []) {
    if (item.state === "problem") toFix[item.place] = (toFix[item.place] ?? 0) + 1;
    if (item.state === "unconfirmed") unconfirmed += 1;
  }
  return { toFix, unconfirmed };
}

/** The one line Home shows of a machine's last check: what is left to fix
 * where, or that it is ready; nothing claimed for a machine never checked. */
export function firstRunSummary(items: FirstRunItem[] | undefined, language: Language) {
  const t = text(language);
  if (!items || items.length === 0) return t.summaryNone;
  const { toFix, unconfirmed } = firstRunCounts(items);
  const parts = PLACES.filter((place) => toFix[place] > 0).map((place) => t.toFix(toFix[place], t.where[place]));
  if (unconfirmed > 0) parts.push(t.notConfirmed(unconfirmed));
  return parts.length === 0 ? t.summaryReady : t.summary(parts);
}

/** A check's first-run items, by where each problem is fixed; what is ready
 * in one line. `target` is the machine's SSH destination, for its commands. */
export function FirstRunList({ items, target, language = "en" }: { items: FirstRunItem[]; target: string; language?: Language }) {
  const t = text(language);
  const ready = items.filter((item) => item.state === "ok");
  return (
    <div className="first-run" data-first-run>
      <strong className="first-run-heading">{t.heading}</strong>
      {PLACES.map((place) => {
        const shown = items.filter((item) => item.state !== "ok" && item.place === place);
        if (shown.length === 0) return null;
        return (
          <section className="first-run-place" data-place={place} key={place}>
            <h4>{t.place[place]}</h4>
            <ul>
              {shown.map((item) => {
                const said = describe(item, t, target);
                return (
                  <li key={item.key} className={`first-run-item is-${item.state}`} data-item={item.key}>
                    <span className="first-run-state">{t.state[item.state] ?? item.state}</span>
                    <span className="first-run-text">{said.text}</span>
                    {said.command && <code className="first-run-command">{said.command}</code>}
                    {item.detail && <span className="first-run-detail">{item.detail}</span>}
                    <span className="first-run-for">{t.neededFor[item.neededFor] ?? item.neededFor}</span>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
      {ready.length > 0 && (
        <p className="first-run-ready" data-ready>
          <span className="first-run-state">{t.ready}</span>{" "}
          {ready.map((item) => describe(item, t, target).text).join(language === "zh-Hans" ? "" : " ")}
        </p>
      )}
      <p className="first-run-untested">{t.untested}</p>
    </div>
  );
}
