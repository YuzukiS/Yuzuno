import { useEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { post } from "../../api";
import { useLanguage, useStrings } from "../../i18n";
import { themeMessage } from "../../intelligent-ui/page-bridge";
import { phonePreviewsOff, provesPreview } from "../../portal";
import type { CardMinted } from "../CardPage";
import type { BackgroundWidget, WidgetPage } from "./widget-api";
import { readPageState, readWidgetFrameMessage, widgetPageMessage, writePageState } from "./widget-page";
import { widgetText } from "./widget-text";

type State =
  | { state: "waiting" }
  | { state: "preparing" }
  | { state: "ready"; at: CardMinted }
  | { state: "static"; why: "here" | "phoneOff" };

/**
 * How long a loaded page has to say it is ready. Its script runs before its frame's load event (the page is one
 * self-contained file, with nothing else to wait for), and it says so once its listener is set (the guide's page
 * contract), so a working page has said so by then; the rest covers a slow device. One that hasn't is not left blank.
 */
const PAGE_START_MS = 5000;

/** Pages already proven in this window, by widget, version and digest, until shortly before Core lets them go. */
const proven = new Map<string, { at: CardMinted; until: number }>();
/** Forgets what this window was given (tests). */
export function forgetWidgetPages() {
  proven.clear();
}

/**
 * A Home widget's page of its own (YN-310, spec 3) on its card: asked for once the card is in view, kept by Core for
 * cards (previews.rs `Source::WidgetView`), proven reachable from this browser and shown in the Portal's sandbox
 * (scripts only), as a Brief card's page is (CardPage.tsx). Core keeps no data in the page: the card gives it the
 * widget's data by message (widget-page.ts), after it says it is ready and whenever the data, the list or the state
 * changes, without loading it again. Once the frame loads anything else the card stops showing it. Where it can't be
 * shown here, or it loaded and never said it is ready, the card names its list's places and says why.
 */
export function WidgetPageFrame({ widget, page, stale, title, onManage, trial = false }: {
  widget: BackgroundWidget;
  page: WidgetPage;
  stale: boolean;
  title: string;
  /** The page asked for Home's panel of its list. */
  onManage: () => void;
  /** A trial's data in a version's review: the page's state is neither given nor kept, and it opens no panel. */
  trial?: boolean;
}) {
  const t = useStrings(widgetText);
  const language = useLanguage();
  const box = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [shown, setShown] = useState<State>({ state: "waiting" });
  const [loads, setLoads] = useState<{ of: string; n: number }>({ of: "", n: 0 });
  const [frame, setFrame] = useState(0);
  const [ready, setReady] = useState("");
  const [height, setHeight] = useState<{ of: string; px: number } | null>(null);
  // The page (as `at` names it) that loaded and never said it is ready in time.
  const [silent, setSilent] = useState("");
  const key = JSON.stringify([widget.id, page.version, page.sha256]);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    let current = true;
    const ask = () => {
      const kept = proven.get(key);
      if (kept && kept.until > Date.now()) {
        setShown({ state: "ready", at: kept.at });
        return;
      }
      setShown({ state: "preparing" });
      post<CardMinted>("/previews", { kind: "widgetView", widget: widget.id, version: page.version })
        .then(async (at): Promise<State> => {
          // Only a page kept for cards, of this very version, and one this browser reaches.
          if (at.place !== "card" || at.version !== page.version) return { state: "static", why: "here" };
          if (!(await provesPreview(at.proof))) return { state: "static", why: "here" };
          proven.set(key, { at, until: Date.parse(at.expiresAt) - 60_000 });
          return { state: "ready", at };
        })
        .then((next) => current && setShown(next))
        .catch((error) => current && setShown({ state: "static", why: phonePreviewsOff(error) ? "phoneOff" : "here" }));
    };
    if (typeof IntersectionObserver === "undefined") {
      ask();
      return () => {
        current = false;
      };
    }
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seen.disconnect();
      ask();
    });
    seen.observe(element);
    return () => {
      current = false;
      seen.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const at = shown.state === "ready" ? `${shown.at.version} ${shown.at.url}` : "";
  const moved = shown.state === "ready" && loads.of === at && loads.n > 1;
  const live = shown.state === "ready" && !moved;
  const loaded = live && loads.of === at && loads.n > 0;
  const quiet = live && silent === at && ready !== at;
  const sized = height && height.of === at ? height.px : null;
  // What the page is given now; its own state as it last kept it on this device.
  const message = useMemo(() => widgetPageMessage(widget, language, stale, trial ? null : readPageState(widget.id)),
    [widget, language, stale, trial]);
  const latest = useRef(message);
  latest.current = message;
  const manage = useRef(onManage);
  manage.current = onManage;

  useEffect(() => {
    if (!live) return;
    let pending: number | null = null;
    let scheduled = 0;
    let lastTheme = "";
    const target = () => frameRef.current?.contentWindow ?? null;
    const giveTheme = () => {
      const message = themeMessage();
      lastTheme = JSON.stringify(message);
      // An opaque origin can only be named "*"; neither the theme nor the page's data is meant for anyone else.
      target()?.postMessage(message, "*");
    };
    const listen = (event: MessageEvent) => {
      const own = target();
      if (!own || event.source !== own || event.origin !== "null") return;
      const read = readWidgetFrameMessage(event.data);
      if (!read) return;
      if (read.kind === "ready") {
        giveTheme();
        own.postMessage(latest.current, "*");
        setReady(at);
      } else if (read.kind === "height") {
        // The newest height wins, once per frame.
        pending = read.px;
        scheduled ||= requestAnimationFrame(() => {
          scheduled = 0;
          if (pending !== null) setHeight({ of: at, px: pending });
        });
      } else if (read.kind === "state") {
        if (!trial) writePageState(widget.id, read.value);
      } else if (!trial && widget.choices && read.choice === widget.choices.name) {
        manage.current();
      }
    };
    window.addEventListener("message", listen);
    const watch = new MutationObserver(() => {
      if (JSON.stringify(themeMessage()) !== lastTheme) giveTheme();
    });
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-palette"] });
    return () => {
      window.removeEventListener("message", listen);
      watch.disconnect();
      if (scheduled) cancelAnimationFrame(scheduled);
    };
  }, [live, at, widget.id, widget.choices, trial]);

  // A page that loaded and hasn't said it is ready in time is not shown: the card says so and offers to load it again.
  useEffect(() => {
    if (!loaded || ready === at) return;
    const timer = window.setTimeout(() => setSilent(at), PAGE_START_MS);
    return () => window.clearTimeout(timer);
  }, [loaded, ready, at]);

  // New data, a changed list or language reach a page that said it is ready, in place: it is not loaded again.
  useEffect(() => {
    if (!live || ready !== at) return;
    frameRef.current?.contentWindow?.postMessage(message, "*");
  }, [message, live, ready, at]);

  const places = widget.choices?.items.map((item) => item.show.name ?? item.id) ?? [];
  const again = () => {
    setSilent("");
    setLoads({ of: at, n: 0 });
    setReady("");
    setFrame((n) => n + 1);
  };
  return (
    <div ref={box} className={`home-card-page home-bg-page${sized ? " is-sized" : ""}`} data-page-state={quiet ? "silent" : shown.state}>
      {quiet ? (
        <div className="home-card-page-state home-card-page-static" role="status">
          <p className="home-note">{t.pageSilent}</p>
          {places.length > 0 && <p className="home-bg-page-places">{t.pagePlaces(places)}</p>}
          <button type="button" className="secondary-button" onClick={again}>{t.pageReload}</button>
        </div>
      ) : moved ? (
        <div className="home-card-page-state" role="status">
          <p>{t.pageMoved}</p>
          <button type="button" className="secondary-button" onClick={again}>
            {t.pageBack}
          </button>
        </div>
      ) : shown.state === "ready" ? (
        <iframe
          ref={frameRef}
          key={`${frame} ${at}`}
          className="home-card-page-frame"
          style={sized ? { height: sized, minHeight: sized } : undefined}
          title={title}
          src={shown.at.url}
          // Scripts only: no same-origin, forms, popups or top navigation (as the Portal).
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          allow=""
          onLoad={() => setLoads((seen) => (seen.of === at ? { of: at, n: seen.n + 1 } : { of: at, n: 1 }))}
        />
      ) : shown.state === "static" ? (
        <div className="home-card-page-state home-card-page-static">
          <p className="home-note">{shown.why === "phoneOff" ? t.pagePhoneOff : t.pageNotHere}</p>
          {places.length > 0 && <p className="home-bg-page-places">{t.pagePlaces(places)}</p>}
        </div>
      ) : (
        <p className="home-card-page-state" role="status">
          <LoaderCircle size={14} className="spin" /> {t.pagePreparing}
        </p>
      )}
    </div>
  );
}
