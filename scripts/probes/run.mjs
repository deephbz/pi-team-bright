#!/usr/bin/env node
// Exploratory fake-drift evidence for A4 and A5: isolated Pi sessions, never part of npm test.
// Pi has an empty HOME and no PTB extension. Carrier probes live in rex-carrier.mjs.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, LocalProviderFixture, PiRpcProcess, textResponse, PACKAGE } from "../team-sync-continuity-e2e/harness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(process.env.PI_PROBE_CLI ?? path.join(PACKAGE, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"));
const extension = path.join(HERE, "pi-extension.ts");
const out = path.join(PACKAGE, "sim/fixtures/probes");
const sandboxes = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const metadata = { date: new Date().toISOString(), platform: process.platform, arch: process.arch, node: process.version,
  pi: execFileSync(process.execPath, [CLI, "--version"], { encoding: "utf8" }).trim(), base: execFileSync("git", ["rev-parse", "HEAD"], { cwd: PACKAGE, encoding: "utf8" }).trim() };
const assumptions = {
  A4: "Pi queues a custom follow-up while streaming.",
  A5: "getBranch() keeps raw entries after compaction.",
};
function sandbox() { const s = createSandbox(); sandboxes.push(s); return s; }
function scrub(value) {
  let text = JSON.stringify(value, null, 2);
  const replacements = [...sandboxes.flatMap((s) => [[fs.realpathSync(s.root), "<SANDBOX>"], [s.root, "<SANDBOX>"]]), [path.resolve(fs.realpathSync(CLI), "../.."), "<PI_PACKAGE>"], [PACKAGE, "<REPO>"], [os.homedir(), "<HOME>"], [os.hostname(), "<HOST>"], [os.userInfo().username, "<USER>"]];
  for (const [from, to] of replacements) text = text.replaceAll(from, to);
  return text;
}
function save(id, verdict, command, observed) {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `${id}.json`), scrub({ assumption: assumptions[id], verdict, command, observed: { environment: metadata, ...observed } }) + "\n");
  console.log(`${id}: ${verdict}`);
}
function logs(s) {
  const file = s.path("events.jsonl");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
}
async function wait(fn, label, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); }
  throw new Error(`Timed out: ${label}`);
}
async function sessionProbes() {
  const s = sandbox();
  const provider = await new LocalProviderFixture().start();
  const pi = new PiRpcProcess(s, provider, { piCli: CLI, extension, env: { PROBE_LOG: s.path("events.jsonl"), PROBE_ALLOW_LOCAL: "1" } });
  fs.writeFileSync(s.path("agent", "settings.json"), JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 16, reserveTokens: 1000 } }));
  try {
    await pi.start();
    await pi.command("prompt", { message: "PROBE_OLD_SENTINEL " + "old context ".repeat(100) });
    const first = await provider.nextRequest();
    // Hold an actual SSE stream after a text delta. No model executes.
    first.response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: "probe-stream", object: "chat.completion.chunk", created: 1, model: first.body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    first.response.write(chunk({ role: "assistant", content: "PROBE_STREAM_DELTA" }));
    await pi.waitFor((e) => e.type === "message_update", 10000, "stream delta");
    const streamingState = await pi.command("get_state");
    await pi.command("prompt", { message: "/probe-followup" });
    const queued = await wait(() => logs(s).find((e) => e.event === "followup_queued"), "follow-up queued");
    const requestsWhileHeld = provider.requests.length;
    first.answered = true; provider.pending.splice(provider.pending.indexOf(first), 1);
    first.response.write(chunk({}, "stop")); first.response.end("data: [DONE]\n\n");
    const second = await provider.nextRequest(first.sequence);
    const hasFollowup = JSON.stringify(second.body.messages).includes("PROBE_FOLLOWUP_SENTINEL");
    provider.answer(second, textResponse("PROBE_FOLLOWUP_REPLY"));
    await pi.waitFor((e) => e.type === "agent_settled");
    const entries = pi.sessionEntries();
    const a4 = streamingState.data.isStreaming && queued.idleBefore === false && requestsWhileHeld === 1 && hasFollowup && !JSON.stringify(queued.branch).includes("PROBE_FOLLOWUP_SENTINEL");
    save("A4", a4 ? "holds" : "refuted", "isolated Pi RPC: prompt -> held loopback SSE text delta -> /probe-followup -> release SSE -> second provider request", { streamingState, requestsWhileHeld, queued, nextRequestMessages: second.body.messages.filter((m) => m.role !== "system"), persistedEntries: entries, pendingFlagNote: "The immediate hasPendingMessages value is recorded but does not decide this probe. Delayed delivery at the provider boundary is the oracle.", provider: "Scripted loopback HTTP only; no remote model or credentials." });
    const compact = await pi.command("compact", {}, 20000);
    const before = logs(s).find((e) => e.event === "before_compact");
    const after = logs(s).find((e) => e.event === "after_compact");
    const retained = before && after && before.branch.every((e) => after.branch.some((a) => JSON.stringify(a) === JSON.stringify(e)));
    const hasCompaction = after?.branch.some((e) => e.type === "compaction");
    const contextPruned = after && !JSON.stringify(after.contextEntries).includes("PROBE_OLD_SENTINEL");
    save("A5", compact.success && before && after && hasCompaction && contextPruned ? (retained ? "holds" : "refuted") : "inconclusive", "isolated Pi RPC compact; extension supplies static summary; compare getBranch() before/after and active context", { compact, before, after, rawEntriesRetainedExactly: retained, hasCompaction, contextPruned, providerRequests: provider.requests.length, scope: "Real AgentSession compaction and extension hooks; static summary avoids a model call." });
  } finally { await pi.close(); await provider.close(); }
}

try {
  await sessionProbes();
} finally { for (const s of sandboxes) s.cleanup(); }
