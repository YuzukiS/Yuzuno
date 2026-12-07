import { useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { applyAppearance, defaultAppearance, MIN_FONT_SIZE, MAX_FONT_SIZE } from "../../src/appearance";
import { SettingsSlider } from "../../src/SettingsSlider";
import { TipProvider } from "../../src/Tip";
import { RequestBlockView } from "../../src/home/RequestBlocks";
import { pageBlocks } from "../../src/home/request-blocks";
import { agents, requests, sections } from "../request-progress-fixture.mjs";
import "../../src/assets/fonts/fonts.css";
import "../../src/styles.css";
import "../../src/appearance.css";
import "../../src/palettes.css";
import "../../src/updates.css";
import "../../src/home/home.css";
import "./preview.css";

const block = pageBlocks(requests, sections).blocks.find((item) => item.request.n === 14);
const common = { projectId: "p-dev", workspaceId: "sample", agents, readOnly: true, upFront: () => false };
const sample = block.look.now.body;

function Preview() {
  const [size, setSize] = useState(defaultAppearance.fontSize);
  const [theme, setTheme] = useState("system");
  const [view, setView] = useState(null);
  useLayoutEffect(() => {
    applyAppearance({ ...defaultAppearance, theme, fontSize: size });
  }, [size, theme]);
  useLayoutEffect(() => {
    const onMessage = ({ data, source }) => {
      if (source === parent && data?.type === "yuzuno:theme" && ["light", "dark"].includes(data.scheme))
        setTheme(data.scheme);
    };
    window.addEventListener("message", onMessage);
    const observer = new ResizeObserver(([entry]) => {
      if (parent !== window) parent.postMessage({ type: "yuzuno:height", px: Math.ceil(entry.contentRect.height) + 2 }, "*");
    });
    observer.observe(document.getElementById("root"));
    return () => { observer.disconnect(); window.removeEventListener("message", onMessage); };
  }, []);

  return <main className="home-view preview-page">
    <SettingsSlider name="preview-font-size" label="会话字号" min={MIN_FONT_SIZE} max={MAX_FONT_SIZE}
      value={size} unit="px" onChange={setSize} />
    <section className="preview-sample">
      <h2>会话正文</h2><p className="user-text">{sample}</p>
    </section>
    <section className="preview-request">
      <h2>请求卡</h2>
      <RequestBlockView block={block} common={common} open={view !== null} view={view ?? "cards"}
        onToggle={() => setView(view === null ? "cards" : null)} onView={setView} />
    </section>
  </main>;
}

createRoot(document.getElementById("root")).render(<TipProvider><Preview /></TipProvider>);
