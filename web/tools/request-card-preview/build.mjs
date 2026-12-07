// Build an offline Home attachment from the production request component and styles.
// From web/: node tools/request-card-preview/build.mjs <output.html>
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { bundledFiles, bundledPackages, noticesText } from "../third-party-notices.mjs";

const target = process.argv[2];
if (!target?.endsWith(".html")) throw new Error("Give an output .html file");
const entry = fileURLToPath(new URL("./main.jsx", import.meta.url));
const bundle = await build({
  configFile: false,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  publicDir: false,
  plugins: [react()],
  build: {
    write: false,
    lib: { entry, name: "RequestPreview", formats: ["iife"] },
    cssCodeSplit: false,
    rolldownOptions: { output: { codeSplitting: false } },
  },
});
const parts = (Array.isArray(bundle) ? bundle : [bundle]).flatMap((result) => result.output);
const js = parts.find((part) => part.type === "chunk" && part.isEntry)?.code;
const css = parts.find((part) => part.fileName.endsWith(".css"))?.source;
if (!js || !css || parts.length !== 2) throw new Error("The preview needs a single script and inline stylesheet");
const licenses = [
  await readFile(new URL("../../../LICENSE", import.meta.url), "utf8"),
  await readFile(new URL("../../src/assets/fonts/LICENSE-NotoSansSC.txt", import.meta.url), "utf8"),
  noticesText("Third-party notices", [], bundledPackages(bundledFiles(parts, process.cwd()))),
].join("\n");
const notices = JSON.stringify(licenses).replaceAll("<", "\\u003c");
const html = `<!doctype html><html lang="zh-Hans"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>请求卡字号预览</title><style>${css}</style><script id="licenses" type="application/json">${notices}</script><div id="root"></div><script>${js.replace(/<\/script/gi, "<\\/script")}</script></html>`;
await mkdir(dirname(resolve(target)), { recursive: true });
await writeFile(target, html);
