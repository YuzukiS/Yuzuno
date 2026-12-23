import { Component, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Info, LoaderCircle, RotateCcw, TriangleAlert } from "lucide-react";
import { CopyButton, Prose } from "../components";
import { useFullItem } from "../item-payload";
import type { NativeItem } from "../types";
import { parseReply, type ReplySegment, type ResultProblem } from "./message";
import type { ResultSpec } from "./spec";
import { BlockStream } from "./stream";
import { resultText } from "./result-text";
import { reserveFor, type Reserve } from "./result-reserve";
import { rawKey, useFoldedRaw, type RawText } from "./result-raw";
import { useStrings } from "../i18n";
import "./result-states.css";

type ResultProps = {
  resultId?: string;
  spec: ResultSpec;
  /** Its JSON: a reply's block text, or a published result's made when read (result-raw.ts). */
  raw: RawText;
  identity: string;
  onFile?: (path: string, line?: number) => void;
  onDraft?: (text: string) => void;
  onInteract?: () => void;
  /** Read as the renderer mounts: a placeholder stood in for this result, so
   * it comes in with a fade (T-19 HM:I5). */
  arrival?: { readonly current: boolean };
  /** Its block is still being written: `spec` is what can be drawn so far
   * (stream.ts), shown inert, and checked whole only once the block closes. */
  live?: boolean;
  /** It was drawn while its block was written (live now, or before): it stays
   * mounted as the block grows and closes, rather than anew for each text. */
  streamed?: boolean;
  /** Rows and bars can be marked (the default); false where the block is only shown, such as a reply's whole answer (R-118). */
  selectable?: boolean;
  /** Escape in it that none of its controls took: what closes around it (a reply's whole answer, R-118). Without it,
   * Escape stays in the result. */
  onEscape?: () => void;
};

/** The renderer chunk could not be loaded (offline, or replaced by an update). */
export class ResultChunkError extends Error {
  /** It can be fetched again in place; otherwise only a reload brings it. */
  readonly retryable: boolean;
  constructor(cause: unknown, retryable: boolean) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ResultChunkError";
    this.retryable = retryable;
  }
}

type ResultModule = { default: ComponentType<ResultProps> };
/** How the renderer is loaded; replaceable by tests. */
export const resultChunk = {
  load: (): Promise<ResultModule> => import("./InteractiveResult"),
  loadFrom: (url: string): Promise<ResultModule> => import(/* @vite-ignore */ url),
  reloadPage: () => window.location.reload(),
};

/**
 * The chunk's own URL, when the failure names it (Chromium and Firefox do).
 * Only a same-origin script is ever imported again.
 */
function failedChunk(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  const match = /\bhttps?:\/\/[^\s'"]+\.js\b/.exec(message);
  if (!match) return null;
  try {
    const url = new URL(match[0]);
    if (url.origin !== window.location.origin) return null;
    url.search = "";
    return url.href;
  } catch {
    return null;
  }
}

// One import shared by every reply. A browser keeps a failed module fetch for
// its URL, and React.lazy keeps a rejected promise for good, so a retry
// imports the same chunk under a new URL into a new lazy component. A
// component that loaded is kept, so shown results never remount.
let loading: Promise<ResultModule> | null = null;
let failed = false;
let retryFrom: string | null = null;
let retries = 0;
function loadResult() {
  loading ??= (retryFrom ? resultChunk.loadFrom(`${retryFrom}?retry=${retries}`) : resultChunk.load()).catch(
    (error: unknown) => {
      loading = null;
      failed = true;
      retryFrom = failedChunk(error) ?? retryFrom;
      throw new ResultChunkError(error, retryFrom !== null);
    },
  );
  return loading;
}
let LazyResult = lazy(loadResult);
/** Start loading the renderer before it is needed: a block has begun. A
 * failure is the renderer's own to show, when it is drawn. */
function preloadResult() {
  loadResult().catch(() => {});
}
function retryResult() {
  if (!failed) return;
  failed = false;
  retries += 1;
  LazyResult = lazy(loadResult);
}

/**
 * Kept outside the lazy chunk: a chunk that fails to load must leave the
 * reply readable too, not only a failure inside the renderer.
 */
class ResultBoundary extends Component<
  {
    children: ReactNode;
    fallback: (error: unknown, reset: () => void) => ReactNode;
    /** A failure is let go when this changes: a result drawn as its block was
     * written gets a fresh try once the block is closed and checked whole. */
    resetOn?: unknown;
  },
  { error: unknown; failed: boolean }
> {
  state = { error: null as unknown, failed: false };
  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }
  componentDidUpdate(previous: { resetOn?: unknown }) {
    if (this.state.failed && previous.resetOn !== this.props.resetOn) this.reset();
  }
  reset = () => this.setState({ error: null, failed: false });
  render() {
    return this.state.failed ? this.props.fallback(this.state.error, this.reset) : this.props.children;
  }
}

function RawResult({ raw, problem }: { raw?: RawText; problem?: ResultProblem }) {
  const t = useStrings(resultText);
  const shown = useFoldedRaw(raw);
  return (
    <details className="result-state-details" onToggle={shown.onToggle}>
      <summary>{raw === undefined ? t.details : problem ? t.detailsJson : t.json}</summary>
      {problem && (
        <dl className="result-problem">
          <div><dt>{t.code}</dt><dd><code>{problem.code}</code></dd></div>
          {problem.path && <div><dt>{t.where}</dt><dd><code>{problem.path}</code></dd></div>}
          <div><dt>{t.reason}</dt><dd>{problem.reason}</dd></div>
        </dl>
      )}
      {raw !== undefined && (
        <>
          <CopyButton text={raw} label={t.copy} />
          {shown.text !== null && <pre>{shown.text}</pre>}
        </>
      )}
    </details>
  );
}

/** Where a result goes while it is still being written or loaded. */
export function ResultPlaceholder({
  what,
  onShown,
  reserve,
}: {
  what: keyof ReturnType<typeof resultText>["placeholder"];
  /** Called once it is shown. */
  onShown?: () => void;
  /** The room its spec's kinds keep, when its spec is known (see result-reserve.ts). */
  reserve?: Reserve | null;
}) {
  const t = useStrings(resultText);
  useLayoutEffect(() => {
    onShown?.();
  }, [onShown]);
  return (
    <div
      className="result-state result-placeholder"
      role="status"
      aria-live="polite"
      data-reserve={reserve?.kinds.join(" ")}
      style={reserve ? { minHeight: reserve.height } : undefined}
    >
      <LoaderCircle size={15} className="spin" aria-hidden="true" />
      <span>{t.placeholder[what]}</span>
    </div>
  );
}

type Unavailable = keyof ReturnType<typeof resultText>["unavailable"];

export function ResultUnavailable({
  kind,
  raw,
  problem,
  onRetry,
  onReload,
}: {
  kind: Unavailable;
  /** The result's JSON, when there is one to show. */
  raw?: RawText;
  problem?: ResultProblem;
  onRetry?: () => void;
  onReload?: () => void;
}) {
  const t = useStrings(resultText);
  // A part no longer shown (YN-14 A5) is information, not a failure.
  const notice = kind === "acts";
  return (
    <div className={`result-state result-unavailable${notice ? " result-notice" : ""}`} data-result-state={kind}>
      <p role="status">
        {notice ? <Info size={15} aria-hidden="true" /> : <TriangleAlert size={15} aria-hidden="true" />}
        <span>{t.unavailable[kind]}</span>
        {onRetry && (
          <button type="button" className="quiet-button result-retry" onClick={onRetry}>
            <RotateCcw size={13} aria-hidden="true" />
            {t.tryAgain}
          </button>
        )}
        {onReload && (
          <button type="button" className="quiet-button result-retry" onClick={onReload}>
            <RotateCcw size={13} aria-hidden="true" />
            {t.reload}
          </button>
        )}
      </p>
      <RawResult raw={raw} problem={problem} />
    </div>
  );
}

function stateOf(problem: ResultProblem): Unavailable {
  if (problem.code === "unfinished") return "unfinished";
  if (problem.code === "multiple_results") return "multiple";
  if (problem.code === "display_only") return "acts";
  return "format";
}

/** One valid result, drawn by the lazily loaded renderer; or, `live`, what
 * can be drawn of one whose block is still being written. */
export function ShownResult({ arrived = false, ...props }: Omit<ResultProps, "arrival"> & {
  /** A placeholder stood in for it until now: its read, or its block still being written. */
  arrived?: boolean;
}) {
  // Re-rendered on retry, so the boundary gets the current lazy component.
  const [, setTries] = useState(0);
  // It comes in with a fade if a placeholder stood in for it, here (the
  // renderer still loading) or before (T-19 HM:I5); one drawn at once does not.
  const waited = useRef(arrived);
  if (arrived) waited.current = true;
  // Its spec is known while the renderer loads: its placeholder keeps room
  // for what the spec holds (T-19 HM:I5, F3).
  const reserve = useMemo(() => reserveFor(props.spec), [props.spec]);
  return (
    <ResultBoundary
      // A new text is a new result, except while its block is written and as
      // it closes: that is one result arriving (YN-15).
      key={props.identity + (props.streamed ? "" : rawKey(props.raw))}
      resetOn={props.live}
      fallback={(error, reset) =>
        error instanceof ResultChunkError ? (
          <ResultUnavailable
            kind="load"
            raw={props.raw}
            problem={{ code: "viewer_unavailable", reason: error.message }}
            // Try again is a real second import (a new lazy component, a new
            // request), offered when the failure names the chunk; it helps
            // after a dropped connection. A reload is always offered: after an
            // update the old chunk is gone for good, and only a reload loads
            // the new one.
            onRetry={
              error.retryable
                ? () => {
                    retryResult();
                    setTries((tries) => tries + 1);
                    reset();
                  }
                : undefined
            }
            onReload={resultChunk.reloadPage}
          />
        ) : props.live ? (
          // Drawing it as it is written failed; the whole check decides once it closes.
          <ResultPlaceholder what="generating" />
        ) : (
          <ResultUnavailable
            kind="render"
            raw={props.raw}
            problem={{ code: "render_error", reason: error instanceof Error ? error.message : String(error) }}
          />
        )
      }
    >
      <Suspense
        fallback={
          <ResultPlaceholder what={props.live ? "generating" : "result"} reserve={reserve} onShown={() => (waited.current = true)} />
        }
      >
        <LazyResult {...props} arrival={waited} />
      </Suspense>
    </ResultBoundary>
  );
}

function Segment({
  segment,
  arrived,
  writing,
  props,
}: {
  segment: ReplySegment;
  /** A placeholder stood in for the reply's rest while it was read. */
  arrived: boolean;
  /** The reply is still being written. */
  writing: boolean;
  props: Omit<ResultProps, "spec" | "raw" | "arrival">;
}) {
  // A block still being written showed a placeholder, or was drawn as it was
  // written: once whole, it comes in, or stays as it is.
  const pending = useRef(false);
  useLayoutEffect(() => {
    if (segment.kind === "pending") pending.current = true;
  }, [segment.kind]);
  // What can be drawn of a block as it is written (YN-15): read from where
  // the last text stopped. Not for a block that will not be shown.
  const stream = useRef<BlockStream | null>(null);
  const live = useMemo(
    () =>
      segment.kind === "pending" && !segment.extra
        ? (stream.current ??= new BlockStream()).update(segment.raw).view()
        : null,
    [segment],
  );
  // The text a live card closed into: that result is the card that arrived
  // and stays mounted. Any other text is a new result, drawn anew with its
  // own views (ResultContext). Undefined: not drawn live.
  const closedInto = useRef<string | null | undefined>(undefined);
  if (live) closedInto.current = null;
  else if (segment.kind === "result" && closedInto.current === null) closedInto.current = segment.raw;
  useEffect(() => {
    if (segment.kind === "pending") preloadResult();
  }, [segment.kind]);
  switch (segment.kind) {
    case "text":
      return <Prose text={segment.text} onFile={props.onFile} live={writing} />;
    case "pending":
      return live ? (
        // Only checked elements and placeholders are in it (stream.ts).
        <ShownResult {...props} spec={live as ResultSpec} raw={segment.raw} live streamed arrived={arrived || pending.current} />
      ) : (
        <ResultPlaceholder what="generating" />
      );
    case "invalid":
      return <ResultUnavailable kind={stateOf(segment.problem)} raw={segment.raw} problem={segment.problem} />;
    case "result":
      return (
        <ShownResult
          {...props}
          spec={segment.spec}
          raw={segment.raw}
          streamed={closedInto.current === segment.raw}
          arrived={arrived || pending.current}
        />
      );
  }
}

const noItem: NativeItem = { id: "", type: "agentMessage" };

/**
 * An Agent reply: Markdown, with one explicit interactive result rendered in
 * place. While a result is still being written or loaded a small placeholder
 * stands in for it; one that cannot be shown says why in a line, with the
 * details and its JSON folded away. The rest of the reply always reads as
 * Markdown, and the reply text itself is never changed.
 */
export function AgentReply({
  text,
  identity,
  complete = true,
  source,
  onFile,
  onDraft,
  onInteract,
}: {
  text: string;
  identity: string;
  /** Nothing more is coming for this message (it finished, its Turn ended, or
   * execution is unconfirmed): an unclosed block is then unfinished. */
  complete?: boolean;
  /** Where to read the full text when the shown text is only a preview. */
  source?: { agentId: string; turnId: string; item: NativeItem };
  onFile?: (path: string, line?: number) => void;
  onDraft?: (text: string) => void;
  onInteract?: () => void;
}) {
  // A preview with a result block is read in full first: its cut-off end
  // would look like a broken result. Others stay previews, so a long history
  // never reads replies it has no result in.
  const t = useStrings(resultText);
  const preview = !!source?.item._yuzunoTruncated?.text && text.includes("yuzuno-ui");
  const full = useFullItem(source?.agentId, source?.turnId, source?.item ?? noItem);
  const expand = full.expand;
  useEffect(() => {
    if (preview && !full.expanded) expand();
  }, [preview, full.expanded, expand]);
  const loaded = preview && full.expanded && !full.loading && !full.error;
  // Its result comes in with a fade once the rest is read (T-19 HM:I5).
  const readRest = useRef(false);
  const shownText = loaded && typeof full.item.text === "string" ? full.item.text : text;
  const segments = useMemo(
    () => (preview && !loaded ? null : parseReply(shownText, complete)),
    [preview, loaded, shownText, complete],
  );
  if (preview && !loaded)
    return (
      <>
        <Prose text={text} onFile={onFile} />
        {full.error ? (
          <div className="result-state result-unavailable" data-result-state="payload">
            <p role="status">
              <TriangleAlert size={15} aria-hidden="true" />
              <span>{t.restFailed}</span>
              <button type="button" className="quiet-button result-retry" onClick={expand}>
                <RotateCcw size={13} aria-hidden="true" />
                {t.tryAgain}
              </button>
            </p>
          </div>
        ) : (
          <ResultPlaceholder what="reply" onShown={() => (readRest.current = true)} />
        )}
      </>
    );
  if (!segments) return <Prose text={shownText} onFile={onFile} live={!complete} />;
  return (
    <>
      {segments.map((segment, index) => (
        <Segment key={index} segment={segment} arrived={readRest.current} writing={!complete} props={{ identity, onFile, onDraft, onInteract }} />
      ))}
    </>
  );
}
