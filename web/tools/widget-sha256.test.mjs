// YN-295 R-114: the page's own SHA-256 (src/home/widgets/sha256.ts) is the one Core takes of a widget's code
// (authorize.rs `offered_code`, the SHA-256 of its UTF-8 bytes) and the byte count it is over, checked against Node's
// crypto: the review draws no code whose offer says otherwise, and its trial confirms that digest (`runCode.sha256`).
//   node --experimental-strip-types --test tools/widget-sha256.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { sha256Hex, utf8 } from "../src/home/widgets/sha256.ts";

const node = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const cases = {
  empty: "",
  abc: "abc",
  "55 bytes, one block with its length": "a".repeat(55),
  "56 bytes, two blocks": "a".repeat(56),
  "64 bytes": "a".repeat(64),
  "1000 bytes": "a".repeat(1000),
  "Chinese, an emoji and a line end": "function transform(input) {\n  // 温度 🌡️\n  return { metrics: [] };\n}\n",
  "32 KiB, the most a transform's code is": "x".repeat(32 << 10),
  "a lone surrogate, as TextEncoder writes it": "a\ud800b",
};

for (const [name, text] of Object.entries(cases)) {
  test(`sha256 of ${name}`, () => {
    assert.equal(sha256Hex(text), node(text));
    assert.equal(utf8(text).length, Buffer.byteLength(text, "utf8"));
    // Asked again (the review draws each second while it counts down): the same digest.
    assert.equal(sha256Hex(text), node(text));
  });
}

test("the digests it keeps for texts asked again never answer another text", () => {
  const texts = Array.from({ length: 20 }, (_, i) => `code ${i}`);
  for (const text of [...texts, ...texts.reverse()]) assert.equal(sha256Hex(text), node(text));
});
