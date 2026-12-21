#!/usr/bin/env node
/**
 * Real-Rex carrier probes for the simulator's carrier assumptions.
 *
 * Purpose: record what a real Rex server and a real Pi do at the carrier
 * boundary the simulator's Rex fake (sim/rex.ts) models, and write redacted
 * fixtures to sim/fixtures/probes/. sim/assumptions.ts cites them.
 *
 * Scope: carrier facts only. It never creates a Team and never runs Pi Team
 * Bright. Pi runs with --no-extensions, a sandbox agent dir and a sandbox
 * Session dir, and never calls a model.
 *
 * Safety: it creates, writes to and kills only Rex sessions labelled
 * `hc-probe-r4-c-*` that it created itself. Every write checks the target
 * block's session first. It never restarts or reconfigures a Rex server.
 * Fixtures replace block, window and session IDs with synthetic IDs and
 * replace the sandbox and home paths with placeholders.
 *
 * Usage: node scripts/probes/rex-carrier.mjs [--write]
 *   Without --write it prints the fixtures and writes nothing.
 *   REX_BIN overrides the Rex CLI path; PI_BIN overrides the Pi CLI path.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WRITE = process.argv.includes("--write");
const PREFIX = "hc-probe-r4-c-";
const REX = process.env.REX_BIN || path.join(os.homedir(), "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex");
const PI = process.env.PI_BIN || path.join(os.homedir(), ".pi/agent/bin/pi");
const SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), PREFIX)));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function run(file, args, timeout = 10000) {
  return new Promise(resolve => {
    const env = { ...process.env }; delete env.REX_BLOCK; delete env.REX_SERVER;
    execFile(file, args, { timeout, env, maxBuffer: 8 << 20 }, (error, stdout, stderr) =>
      resolve({ rc: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout: String(stdout), stderr: String(stderr).trim() }));
  });
}
const rex = args => run(REX, ["--autostart=false", ...args]);
const json = async args => { const r = await rex(args); try { return { ...r, json: JSON.parse(r.stdout) }; } catch { return { ...r, json: null }; } };

const owned = new Set();
async function guard(block) {
  const r = await json(["block", "inspect", block, "--json"]);
  const session = r.json?.session_id ?? r.json?.block?.session_id;
  if (!owned.has(session)) throw new Error(`refusing to write to ${block}: not in a session this probe created`);
}
async function until(read, accept, timeoutMs, everyMs = 200) {
  const deadline = Date.now() + timeoutMs; let last;
  for (;;) { last = await read(); if (accept(last) || Date.now() > deadline) return last; await sleep(everyMs); }
}
const status = async block => (await json(["block", "call", "-b", block, "program_status"])).json?.records ?? null;
// The production rule (src/carrier/rex-carrier.ts isShell): a login argv0 ("-zsh") or a known shell name.
const SHELLS = new Set(["zsh", "bash", "sh", "dash", "fish", "ksh", "tcsh", "csh", "nu", "elvish", "xonsh"]);
const isShell = fg => !!fg && (String(fg.argv0 ?? "").startsWith("-") || SHELLS.has(String(fg.name ?? "")));
const proc = async block => { const p = (await json(["block", "call", "-b", block, "process"])).json; return p && { foreground: p.foreground && { argv0: p.foreground.argv0, name: p.foreground.name, pid: p.foreground.pid }, shellOwnsForeground: isShell(p.foreground) }; };
const resume = async block => {
  const records = (await json(["block", "call", "-b", block, "program_resume_records"])).json?.records ?? [];
  return records.map(r => { const command = r.command ?? []; const i = command.indexOf("--session"); return { app: r.app ?? r.rule ?? null, session: i >= 0 ? command[i + 1] : null, argc: command.length }; });
};
const piRecord = records => (records ?? []).find(r => r.app === "pi");
async function line(block, text) { await guard(block); const a = await rex(["send", "-b", block, "--", text]); const b = await rex(["send-key", "-b", block, "enter"]); return [a.rc, b.rc]; }

const ids = new Map();
function redact(value) {
  let text = JSON.stringify(value);
  text = text.replace(/\b(block|session|window|split|layer|client):([0-9a-f]{8}-[0-9a-f-]{27})/g, (_, kind, id) => {
    const key = `${kind}:${id}`;
    if (!ids.has(key)) ids.set(key, `${kind}:00000000-0000-4000-8000-${String(ids.size + 1).padStart(12, "0")}`);
    return ids.get(key);
  });
  text = text.split(SANDBOX).join("<SANDBOX>").split(os.homedir()).join("<HOME>");
  return JSON.parse(text);
}

async function main() {
  const who = (await json(["whoami", "--json"])).json ?? {};
  const pi = (await run(PI, ["--version"])).stdout.trim();
  const base = (await run("git", ["-C", PACKAGE, "rev-parse", "HEAD"])).stdout.trim();
  const environment = { date: new Date().toISOString(), platform: process.platform, arch: process.arch, node: process.version, pi, rex: `${who.rex_version ?? "?"} api ${who.api_revision ?? "?"}`, base };
  const created = await json(["new", `${PREFIX}${process.pid}`, "-c", SANDBOX, "--json"]);
  if (created.rc !== 0) throw new Error(`rex new failed: ${created.stderr}`);
  const session = created.json.session_id ?? created.json.id; owned.add(session);
  const block = created.json.initial_windows?.[0]?.block_ids?.[0];
  const fixtures = {};
  try {
    // A1: a new shell block has no program status; its shell owns the foreground.
    // Shell startup files run their own programs first; wait until the shell itself owns the foreground.
    const shell = await until(() => proc(block), p => p?.shellOwnsForeground, 10000);
    const shellStatus = await status(block);
    fixtures.A1 = { assumption: "A new Rex shell block reports no Pi program status; its shell owns the foreground.",
      verdict: shell?.shellOwnsForeground && !piRecord(shellStatus) ? "holds" : "refuted",
      command: ["rex new <probe> -c <SANDBOX> --json", "rex block call -b <block> process", "rex block call -b <block> program_status"],
      observed: { environment, block, process: shell, programStatus: shellStatus } };

    // Item 3 counterpart: a failed start leaves the shell block, with no Pi status.
    const failedRc = await line(block, "/nonexistent/hc-probe-missing-pi --no-session");
    await sleep(1500);
    const afterFailure = { exists: (await rex(["block", "inspect", block, "--json"])).rc === 0, process: await proc(block), programStatus: await status(block) };
    fixtures["real-rex-3"] = { item: 3, expected: { carrier: "a start whose executable is missing leaves the shell block open with no Pi program status" },
      verdict: afterFailure.exists && !piRecord(afterFailure.programStatus) ? "holds" : "refuted",
      command: "type a missing executable into the shell block and press enter",
      observed: { environment, sendRc: failedRc, afterFailure },
      scope: "Carrier level only. The Pi Team Bright receipt and retry of the Herdr-era run are not repeated here." };

    // A2, A8 and items 1 and 5: Pi starts, reports status and resume, reloads in place, quits back to the shell.
    const typed = `PI_CODING_AGENT_DIR=${SANDBOX}/agent ${PI} --no-extensions --session-dir ${SANDBOX}/sessions`;
    const startRc = await line(block, typed);
    const t0 = Date.now();
    const running = await until(() => status(block), r => piRecord(r), 20000);
    const startedMs = Date.now() - t0;
    const runningProcess = await proc(block);
    const resumeRecords = await until(() => resume(block), r => r.length > 0, 3000);
    const sessionFiles = fs.existsSync(path.join(SANDBOX, "sessions")) ? fs.readdirSync(path.join(SANDBOX, "sessions"), { recursive: true }).map(String) : [];
    fixtures.A8 = { assumption: "While Pi runs in a Rex block, program_status carries an app=pi record; a resume record, when present, names the Pi Session.",
      verdict: piRecord(running) ? (resumeRecords.length ? (resumeRecords.some(r => r.session) ? "holds" : "refuted") : "holds") : "refuted",
      command: ["rex send -b <block> -- 'PI_CODING_AGENT_DIR=<SANDBOX>/agent pi --no-extensions --session-dir <SANDBOX>/sessions'", "rex send-key -b <block> enter", "rex block call -b <block> program_status", "rex block call -b <block> program_resume_records"],
      observed: { environment, sendRc: startRc, startedMs, programStatus: running, process: runningProcess, resumeRecords, sessionFiles },
      scope: resumeRecords.length ? "Resume record observed." : "No resume record before the first turn: Pi reports OSC 7577 only once it has a resume token, so the descriptor is the first-turn join." };

    const beforeReload = runningProcess?.foreground?.pid;
    const reloadRc = await line(block, "/reload");
    await sleep(2500);
    const afterReload = { process: await proc(block), programStatus: await status(block) };
    fixtures["real-rex-5"] = { item: 5, expected: { reload: "Pi /reload keeps the same foreground process in the block and keeps an app=pi status record" },
      verdict: beforeReload && afterReload.process?.foreground?.pid === beforeReload && piRecord(afterReload.programStatus) ? "holds" : "refuted",
      command: "rex send -b <block> -- /reload; rex send-key -b <block> enter",
      observed: { environment, sendRc: reloadRc, pidBefore: beforeReload, afterReload },
      scope: "Carrier level only. The Session-switch half (/new) of the Herdr-era run is not repeated here." };

    const quitRc = await line(block, "/quit");
    const afterQuit = await until(async () => ({ process: await proc(block), programStatus: await status(block), exists: (await rex(["block", "inspect", block, "--json"])).rc === 0 }),
      s => s.process?.shellOwnsForeground, 10000);
    const quitPiAlive = beforeReload ? (() => { try { process.kill(beforeReload, 0); return true; } catch { return false; } })() : null;
    const exitState = piRecord(afterQuit.programStatus)?.state ?? null;
    fixtures.A2 = { assumption: "When Pi exits, its Rex block stays open with the shell in the foreground, and no working or blocked Pi status remains.",
      verdict: afterQuit.exists && afterQuit.process?.shellOwnsForeground && !["working", "blocked"].includes(exitState) ? "holds" : "refuted",
      command: ["rex send -b <block> -- /quit", "rex send-key -b <block> enter", "rex block call -b <block> process", "rex block call -b <block> program_status"],
      observed: { environment, sendRc: quitRc, pidBefore: beforeReload, piProcessAlive: quitPiAlive, afterQuit, exitState } };
    fixtures["real-rex-1"] = { item: 1, expected: { pane: "the same shell block survives a Pi quit and the Pi process is gone" },
      verdict: afterQuit.exists && quitPiAlive === false ? "holds" : "refuted",
      command: "rex send -b <block> -- /quit; rex send-key -b <block> enter",
      observed: { environment, pidBefore: beforeReload, piProcessAlive: quitPiAlive, afterQuit },
      scope: "Carrier level only. Pi Team Bright stop evidence and lead attention of the Herdr-era run are not repeated here." };

    // A6: input to a closed block fails with exit status 3 (not found).
    await guard(block);
    const split = await json(["split", "-b", block, "--split=right", "--focus=false", "--json"]);
    const closed = Array.isArray(split.json?.block_ids) ? split.json.block_ids[0] : undefined;
    if (closed) await guard(closed);
    const close = closed ? await rex(["block", "close", closed]) : { rc: null };
    await sleep(300);
    const after = closed ? { inspect: (await rex(["block", "inspect", closed, "--json"])).rc, send: (await rex(["send", "-b", closed, "--", "true"])).rc, sendKey: (await rex(["send-key", "-b", closed, "enter"])).rc } : null;
    fixtures.A6 = { assumption: "Rex refuses inspect and input for a closed block with exit status 3.",
      verdict: after && after.inspect === 3 && after.send === 3 && after.sendKey === 3 ? "holds" : "refuted",
      command: ["rex split -b <block> --split=right --focus=false --json", "rex block close <split>", "rex block inspect <split> --json; rex send -b <split> -- true; rex send-key -b <split> enter"],
      observed: { environment, splitRc: split.rc, closeRc: close.rc, exitStatus: after },
      scope: "Start after a confirmed close; this does not test a close during an in-flight start." };

    // Item 9 counterpart: an unreachable server fails fast with its own exit status; the shared server is untouched.
    const unreachable = await run(REX, ["-S", `unix://${SANDBOX}/no-server.sock`, "--autostart=false", "whoami", "--json"], 5000);
    fixtures["real-rex-9"] = { item: 9, expected: { carrier: "a Rex read against an unreachable server exits non-zero with a distinct status, without reaching the shared server" },
      verdict: unreachable.rc !== 0 ? "holds" : "refuted",
      command: "rex -S unix://<SANDBOX>/no-server.sock --autostart=false whoami --json",
      observed: { environment, exitStatus: unreachable.rc, stderr: unreachable.stderr.slice(0, 300) },
      scope: "Carrier level only. The observer outage attention of the Herdr-era run is covered by carrier-observer tests, not by this probe." };
  } finally {
    const killed = await rex(["kill", session]);
    const left = ((await json(["ls", "--json"])).json?.sessions ?? []).filter(s => String(s.label ?? "").startsWith(PREFIX)).length;
    fs.rmSync(SANDBOX, { recursive: true, force: true });
    console.error(`cleanup: kill rc=${killed.rc}; ${left} ${PREFIX}* sessions left`);
  }
  for (const [name, fixture] of Object.entries(fixtures)) {
    const text = JSON.stringify(redact(fixture), null, 2) + "\n";
    if (WRITE) fs.writeFileSync(path.join(PACKAGE, "sim/fixtures/probes", `${name}.json`), text);
    console.log(`${name}: ${fixture.verdict}`);
  }
  if (!WRITE) console.log(JSON.stringify(redact(fixtures), null, 2));
}
main().catch(error => { console.error("FAILED", error); process.exit(1); });
