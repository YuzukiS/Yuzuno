// Message links and saved reading positions (T-166): the link names a message
// by stable identities only, and positions stay bounded in this client. An
// Agent link (T-184) names only its Workspace and Agent.
import test from "node:test";
import assert from "node:assert/strict";
import { agentLinkHref, homeLinkHref, messageLinkHref, parseAgentLink, parseAppLink, parseHomeLink, parseMessageLink, parseReportLink, reportLinkHref } from "../src/deep-link.ts";
import { localReadingPositions } from "../src/reading-position.ts";

const link = { workspaceId: "ws-1", agentId: "agent-a", turnId: "019a-turn", itemId: "msg_7", threadId: "thread-9" };

test("a message link names its Workspace, Agent, Turn, Item and native session, and reads back from any origin", () => {
  const href = messageLinkHref("http://127.0.0.1:4317/", link);
  assert.equal(href, "http://127.0.0.1:4317/#/message?w=ws-1&a=agent-a&t=019a-turn&i=msg_7&s=thread-9");
  assert.deepEqual(parseMessageLink(href), link);
  // Another client of the same Workspace, a pasted fragment, spaces around it.
  assert.deepEqual(parseMessageLink(href.replace("http://127.0.0.1:4317", "https://core.example:8443")), link);
  assert.deepEqual(parseMessageLink("  #/message?w=ws-1&a=agent-a&t=019a-turn  "), { workspaceId: "ws-1", agentId: "agent-a", turnId: "019a-turn" });
  // Odd characters in an ID survive the round trip as data.
  const odd = { ...link, itemId: "item/1?x=#y" };
  assert.deepEqual(parseMessageLink(messageLinkHref("http://h/", odd)), odd);
});

test("anything else is not a message link", () => {
  for (const text of [
    "",
    "https://example.com/",
    "http://127.0.0.1:4317/#/messages?w=ws-1&a=a&t=t",
    "http://127.0.0.1:4317/?w=ws-1&a=a&t=t",
    "#/message?w=ws-1&a=a",
    "#/message?a=a&t=t",
    "#/message?w=ws-1&a=a&t=t&token=secret",
    "#/message?w=ws-1&a=a&t=t&t=u",
    "#/message?w=ws-1&a=a&t=two%20words",
    "#/message?w=ws-1&a=a&t=t%0A",
    `#/message?w=ws-1&a=a&t=${"x".repeat(257)}`,
    `#/message?w=ws-1&a=a&t=t&i=${"y".repeat(3000)}`,
  ]) assert.equal(parseMessageLink(text), null, text);
});

test("an Agent link names its Workspace and Agent only, and reads back from any origin", () => {
  const href = agentLinkHref("http://127.0.0.1:4317/", { workspaceId: "ws-1", agentId: "agent-a" });
  assert.equal(href, "http://127.0.0.1:4317/#/agent?w=ws-1&a=agent-a");
  assert.deepEqual(parseAgentLink(href), { workspaceId: "ws-1", agentId: "agent-a" });
  assert.deepEqual(parseAgentLink(href.replace("http://127.0.0.1:4317", "https://core.example:8443")), { workspaceId: "ws-1", agentId: "agent-a" });
  assert.deepEqual(parseAgentLink("  #/agent?w=ws-1&a=agent-a  "), { workspaceId: "ws-1", agentId: "agent-a" });
  assert.equal(parseMessageLink(href), null, "it is not a message link");
  for (const text of [
    "#/agent?w=ws-1",
    "#/agent?a=agent-a",
    "#/agents?w=ws-1&a=agent-a",
    "#/agent?w=ws-1&a=agent-a&t=t1",
    "#/agent?w=ws-1&a=agent-a&a=agent-b",
    "#/agent?w=ws-1&a=two%20words",
    "http://127.0.0.1:4317/?w=ws-1&a=agent-a",
  ]) assert.equal(parseAgentLink(text), null, text);
});

test("an address or paste is read as a message link or an Agent link, never both", () => {
  assert.deepEqual(parseAppLink(messageLinkHref("http://h/", link)), { kind: "message", ...link });
  assert.deepEqual(parseAppLink("http://h/#/agent?w=ws-1&a=agent-a"), { kind: "agent", workspaceId: "ws-1", agentId: "agent-a" });
  for (const text of ["", "agent-a", "https://example.com/#/agent", "#/message?w=ws-1&a=a"]) assert.equal(parseAppLink(text), null, text);
});

function memoryStorage() {
  const values = new Map();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), values };
}

test("a Home link names its Workspace only, as a push notification opens it (T-200)", () => {
  const href = homeLinkHref("https://phone.example.ts.net/", { workspaceId: "ws-1" });
  assert.equal(href, "https://phone.example.ts.net/#/home?w=ws-1");
  assert.deepEqual(parseHomeLink(href), { workspaceId: "ws-1" });
  assert.deepEqual(parseAppLink(href), { kind: "home", workspaceId: "ws-1" });
  // A Project's page in Home names its project too (YN-86); a link without one is the whole of Home.
  const project = homeLinkHref("https://phone.example.ts.net/", { workspaceId: "ws-1", projectId: "p-1" });
  assert.equal(project, "https://phone.example.ts.net/#/home?w=ws-1&p=p-1");
  assert.deepEqual(parseHomeLink(project), { workspaceId: "ws-1", projectId: "p-1" });
  assert.deepEqual(parseAppLink(project), { kind: "home", workspaceId: "ws-1", projectId: "p-1" });
  for (const text of ["#/home?", "#/home?w=", "#/home?w=ws-1&a=agent-a", "#/home?w=ws 1", "#/homeland?w=ws-1", "#/home?w=ws-1&p=", "#/home?w=ws-1&p=a b"])
    assert.equal(parseHomeLink(text), null, text);
  // A request's block on a Project's page (YN-241), as a push about a request to accept opens it: a number, on a page.
  const request = homeLinkHref("https://phone.example.ts.net/", { workspaceId: "ws-1", projectId: "p-1", request: 12 });
  assert.equal(request, "https://phone.example.ts.net/#/home?w=ws-1&p=p-1&r=12");
  assert.deepEqual(parseHomeLink(request), { workspaceId: "ws-1", projectId: "p-1", request: 12 });
  assert.deepEqual(parseAppLink(request), { kind: "home", workspaceId: "ws-1", projectId: "p-1", request: 12 });
  assert.equal(homeLinkHref("https://phone.example.ts.net/", { workspaceId: "ws-1", request: 12 }), "https://phone.example.ts.net/#/home?w=ws-1", "no page, no request");
  for (const text of ["#/home?w=ws-1&r=12", "#/home?w=ws-1&p=p-1&r=0", "#/home?w=ws-1&p=p-1&r=-1", "#/home?w=ws-1&p=p-1&r=1.5", "#/home?w=ws-1&p=p-1&r=x",
    "#/home?w=ws-1&p=p-1&r=012", "#/home?w=ws-1&p=p-1&r=99999999999999999", "#/home?w=ws-1&p=p-1&r=1&r=2"])
    assert.equal(parseHomeLink(text), null, text);
  // R-107: an Ask's push opens its first item, a section key on a Project's page; never without the page.
  const section = homeLinkHref("https://phone.example.ts.net/", { workspaceId: "ws-1", projectId: "p-1", key: "yn-287/local" });
  assert.equal(section, "https://phone.example.ts.net/#/home?w=ws-1&p=p-1&k=yn-287%2Flocal");
  assert.deepEqual(parseHomeLink(section), { workspaceId: "ws-1", projectId: "p-1", key: "yn-287/local" });
  assert.equal(homeLinkHref("https://phone.example.ts.net/", { workspaceId: "ws-1", key: "rail" }), "https://phone.example.ts.net/#/home?w=ws-1", "no page, no key");
  for (const text of ["#/home?w=ws-1&k=rail", "#/home?w=ws-1&p=p-1&k=Rail", "#/home?w=ws-1&p=p-1&k=a/b/c", "#/home?w=ws-1&p=p-1&k=-x", "#/home?w=ws-1&p=p-1&k=a&k=b"])
    assert.equal(parseHomeLink(text), null, text);
  // A message or Agent link is still read as one, not as a Home.
  assert.equal(parseAppLink("#/agent?w=ws-1&a=agent-a").kind, "agent");
});

test("a report link names its Workspace, Project, section, version and section identity, and reads back from any origin (T-18)", () => {
  const report = { workspaceId: "ws-1", projectId: "p-1", key: "computable-workspace-report/example", version: 3, sectionId: 42 };
  const href = reportLinkHref("http://127.0.0.1:4317/", report);
  assert.equal(href, "http://127.0.0.1:4317/#/report?w=ws-1&p=p-1&k=computable-workspace-report%2Fexample&v=3&s=42");
  assert.deepEqual(parseReportLink(href), report);
  assert.deepEqual(parseReportLink(href.replace("http://127.0.0.1:4317", "https://core.example:8443")), report);
  assert.deepEqual(parseAppLink(href), { kind: "report", ...report });
  // Without the identity (an older Home): still a report link.
  const bare = { workspaceId: "ws-1", projectId: "p-1", key: "weekly", version: 1 };
  assert.deepEqual(parseReportLink(reportLinkHref("http://h/", bare)), bare);
  assert.deepEqual(parseReportLink("  #/report?w=ws-1&p=p-1&k=weekly&v=1  "), bare);
  // Not a report link: another kind, a field missing, twice or unknown, a key
  // or version that can't be one.
  for (const text of [
    "#/home?w=ws-1",
    "#/report?w=ws-1&p=p-1&k=weekly",
    "#/report?w=ws-1&k=weekly&v=1",
    "#/report?p=p-1&k=weekly&v=1",
    "#/report?w=ws-1&p=p-1&k=weekly&v=1&v=2",
    "#/report?w=ws-1&p=p-1&k=weekly&v=1&x=1",
    "#/report?w=ws-1&p=p-1&k=Weekly&v=1",
    "#/report?w=ws-1&p=p-1&k=a/b/c&v=1",
    "#/report?w=ws-1&p=p-1&k=weekly&v=0",
    "#/report?w=ws-1&p=p-1&k=weekly&v=-1",
    "#/report?w=ws-1&p=p-1&k=weekly&v=1.5",
    "#/report?w=ws-1&p=p-1&k=weekly&v=1e3",
    "#/report?w=ws-1&p=p-1&k=weekly&v=1&s=0",
    "#/report?w=ws-1&p=p-1&k=weekly&v=1&s=x",
  ]) assert.equal(parseReportLink(text), null, text);
  assert.equal(parseHomeLink(href), null, "a report link is not a Home link");
});

test("reading positions are kept per Workspace and Agent, and the oldest are forgotten past the bound", () => {
  const storage = memoryStorage();
  const positions = localReadingPositions("ws-1", storage, 3);
  positions.set("a", { mode: "anchor", turnId: "t1", itemId: "i1", offset: -12, threadId: "s", savedAt: 1 });
  positions.set("b", { mode: "latest", savedAt: 2 });
  assert.deepEqual(positions.get("a"), { mode: "anchor", turnId: "t1", itemId: "i1", offset: -12, threadId: "s", savedAt: 1 });
  assert.deepEqual(positions.get("b"), { mode: "latest", savedAt: 2 });
  assert.equal(localReadingPositions("ws-2", storage, 3).get("a"), null, "another Workspace has its own");
  positions.set("c", { mode: "latest", savedAt: 3 });
  positions.set("d", { mode: "latest", savedAt: 4 });
  assert.equal(positions.get("a"), null, "the oldest is forgotten");
  assert.deepEqual(Object.keys(JSON.parse(storage.values.get("yuzuno.reading.ws-1"))).sort(), ["b", "c", "d"]);
});

test("damaged or unwritable storage never breaks reading", () => {
  const storage = memoryStorage();
  storage.setItem("yuzuno.reading.ws-1", JSON.stringify({ a: { mode: "anchor", offset: 1, savedAt: 1 }, b: { mode: "latest", savedAt: 2 } }));
  const positions = localReadingPositions("ws-1", storage);
  assert.equal(positions.get("a"), null, "a position without its message is ignored");
  assert.deepEqual(positions.get("b"), { mode: "latest", savedAt: 2 });
  storage.setItem("yuzuno.reading.ws-1", "{not json");
  assert.equal(positions.get("b"), null);
  const full = localReadingPositions("ws-1", { getItem: () => null, setItem: () => { throw new Error("quota"); } });
  full.set("a", { mode: "latest", savedAt: 1 });
  assert.equal(full.get("a"), null);
});
