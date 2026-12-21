import { beforeEach, expect, it, vi } from "vitest";
import { nodeHostEnv, runWithHostEnv, type GenerationProbe } from "./env/host-env";
const f = vi.hoisted(() => ({ hold: Promise.resolve(), now: 1000, events: [] as any[], status: {} as any, member: {} as any, blocked: false, activity: "idle", outage: false, noAgent: false, paneId: "pane", panePresent: true, configFailure: false, journalFailure: false, appendFailures: 0, leaseFailures: 0, beforeLease: undefined as undefined | (() => void) }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, default: { ...actual, readFileSync: (...args: any[]) => {
    if (!String(args[0]).endsWith("/config.json")) return (actual.readFileSync as any)(...args);
    if (f.configFailure) throw new Error("config unavailable");
    return JSON.stringify({ terminalBackend: "rex", members: [f.member] });
  } } };
});
// A Rex observation source driven by the fixture. The Rex wire itself is
// covered by carrier-sources.test and carrier-observer.rex.test.
vi.mock("./carrier-sources", async importOriginal => {
  const actual = await importOriginal<typeof import("./carrier-sources")>();
  const observe = async (_team: string, targets: readonly { targetId: string; sessionFile?: string }[]) => {
    await f.hold;
    if (f.outage) throw new Error("offline");
    const state = f.blocked ? "blocked" : f.activity;
    const agentTargets = new Set(f.noAgent ? [] : ["pane"].filter(id => targets.some(t => t.targetId === id)));
    const agents = new Map(targets.filter(t => agentTargets.has(t.targetId) && t.sessionFile === "/session")
      .map(t => [t.targetId, { activity: actual.programStatusActivity({ app: "pi", state } as any), fact: `program_status=${state}; join=descriptor` }]));
    return { terminals: new Set(targets.map(t => t.targetId).filter(id => f.panePresent && id === f.paneId)), agentTargets, agents };
  };
  return { ...actual, observationSourceFor: (backend?: string) => backend === "rex" ? { backend: "rex", observe } : undefined };
});
vi.mock("./utils/teams", () => ({ withCurrentMembershipLease: async (_: string, id: string, fn: any) => { if (f.leaseFailures > 0) { f.leaseFailures--; throw new Error("lease unavailable"); } f.beforeLease?.(); return fn(f.member); } }));
vi.mock("./utils/runtime", async importOriginal => ({ ...await importOriginal<any>(), readRuntimeStatus: async () => structuredClone(f.status) }));
vi.mock("./coordination/event-journal", () => ({
  readTeamEvents: (_: string, options: any) => { if (f.journalFailure) throw new Error("journal unavailable"); return { events: f.events.filter(e => Number(e.cursor) > Number(options.afterCursor)), cursor: String(f.events.length), truncated: false }; },
  appendTeamEvent: async (_: string, event: any) => { if (f.appendFailures > 0) { f.appendFailures--; throw new Error("EIO"); } const saved = { ...event, cursor: String(f.events.length + 1) }; f.events.push(saved); return saved; },
}));
import { CarrierObserver, publishPredecessorExit, CARRIER_SAMPLE_TTL_MS } from "./carrier-observation";
import { DurableCoordinationTeamRuntimeQuery } from "./adapters/durable-coordination-team-runtime";
import { CoordinationObservationService } from "./coordination/observation-service";
import { snapshotEntry } from "../test/support/branch-observation";
import { createModelToolJourneyExecutors } from "./model-tool-contract/executors";
import { projectToolResult } from "./model-tool-contract/result-projection";
import { projectionLines } from "./model-tool-contract/tui-message-projection";
import { projectToolTuiMessage } from "./model-tool-contract/tui-projection";
import { formatCarrierStatus } from "./utils/team-status";
const env = () => ({ ...nodeHostEnv, clock: { ...nodeHostEnv.clock, now: () => f.now, setTimeout: (() => 0) as any, clearTimeout: () => {} }, process: { ...nodeHostEnv.process,
  generations: async (pids: readonly number[]): Promise<Map<number, GenerationProbe>> => new Map(pids.map(pid => [pid, { kind: "found" as const, generation: { pid, osBirthToken: "birth", bootId: "boot" } }])),
} });
beforeEach(() => {
  f.now = 1000; f.events = []; f.noAgent = false; f.paneId = "pane"; f.panePresent = true; f.blocked = false; f.activity = "idle"; f.outage = false; f.configFailure = false; f.journalFailure = false; f.appendFailures = 0; f.leaseFailures = 0; f.beforeLease = undefined;
  f.member = { name: "worker", agentType: "teammate", membershipId: "m", sessionFile: "/session", terminalTarget: { backend: "rex", kind: "pane", targetId: "pane" } };
  f.status = { membershipId: "m", pid: 42, startedAt: 10, osBirthToken: "birth", bootId: "boot" };
});
it("journals a finished Rex turn as idle without unknown activity", async () => runWithHostEnv(env(), async () => {
  f.activity = "working"; const observer = await running();
  f.activity = "done"; await observer.refresh(); await observer.refresh();
  expect(observer.views.get("m")?.activity).toBe("idle");
  expect(f.events.filter(e => e.carrier?.field === "activity").map(e => e.carrier.to)).toEqual(["working", "idle"]);
  observer.stop();
}));
it.each(["found", "absent"] as const)("expires legacy %s advice with the process sample (production-probe regression)", async kind => {
  const host = env();
  host.process.generations = (async (pids: readonly number[]) => new Map(pids.map(pid => [pid, kind === "found"
    ? { kind, generation: { pid, osBirthToken: "birth", bootId: "boot" } } : { kind }]))) as any;
  await runWithHostEnv(host, async () => {
    delete f.status.osBirthToken; f.status.pid = 4242; f.now = 10000;
    const observer = await running();
    expect(observer.views.get("m")?.attention?.message).toContain(`probe=${kind === "found" ? "present" : "absent"}`);
    const probe = host.process.generations;
    let entered!: () => void, release!: () => void;
    const sampling = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    host.process.generations = async pids => { entered(); await held; return probe(pids); };
    const stalled = observer.refresh(); await sampling;
    f.now += CARRIER_SAMPLE_TTL_MS;
    const expired = observer.views.get("m")!;
    expect(expired.attention).toMatchObject({ reason: "legacy_unverified", nextActionHint: "ask_human" });
    expect(expired.attention?.message).toContain("probe=unknown (sample_expired)");
    expect(expired.attention?.message).not.toMatch(/probe=(present|absent)/);
    expect(formatCarrierStatus(expired).line).toContain("Verify");
    expect(formatCarrierStatus(expired).facts.process).toContain("sample_expired");
    expect(f.events.filter(e => e.carrier?.attention)).toHaveLength(1);
    release(); await stalled;
    expect(observer.views.get("m")?.attention?.message).toContain("sample_expired");
    await observer.refresh(); await observer.refresh();
    expect(observer.views.get("m")?.attention?.message).toContain(`probe=${kind === "found" ? "present" : "absent"}`);
    expect(f.events.filter(e => e.carrier?.attention).map(e => e.carrier.attention.message.match(/probe=(\w+)/)[1]))
      .toEqual([kind === "found" ? "present" : "absent", "unknown", kind === "found" ? "present" : "absent"]);
    observer.stop();
  });
});
it("retains an unrecognized Rex program status as raw evidence", async () => runWithHostEnv(env(), async () => {
  f.activity = "future-status"; const observer = await running();
  expect(observer.views.get("m")?.activity).toBe("unknown");
  expect(observer.views.get("m")?.evidence.find(e => e.source === "rex_agents")?.fact).toBe("program_status=future-status; join=descriptor");
  observer.stop();
}));
it("upgrades a historical unknown baseline and retries failed legacy attention", async () => runWithHostEnv(env(), async () => {
  delete f.status.osBirthToken;
  let observer = await running(); observer.stop();
  const before = f.events.find(e => e.carrier?.field === "process");
  delete before.carrier.attention; before.carrier.nextActionHint = "wait"; before.carrier.cause.fact = "birth_token_missing";
  const initial = f.events.length; f.appendFailures = 1;
  observer = await running(); expect(f.events).toHaveLength(initial);
  await observer.refresh(); await observer.refresh();
  expect(f.events.slice(initial)).toHaveLength(1);
  expect(f.events.at(-1).carrier).toMatchObject({ from: "unknown", to: "unknown", nextActionHint: "ask_human", attention: { reason: "legacy_unverified" } });
  observer.stop();
}));
it.each(["absent", "found", "unknown"] as const)("journals one legacy attention for probe %s, including restart", async kind => {
  const host = env();
  host.process.generations = (async (pids: readonly number[]) => new Map(pids.map(pid => [pid, kind === "found"
    ? { kind, generation: { pid, osBirthToken: "birth", bootId: "boot" } }
    : kind === "unknown" ? { kind, reason: "generation_helper_missing" } : { kind }]))) as any;
  await runWithHostEnv(host, async () => {
    delete f.status.osBirthToken;
    const notify = vi.fn();
    let observer = new CarrierObserver("team", notify); observer.start(); await observer.refresh(); await observer.refresh(); observer.stop();
    observer = await running(); await observer.refresh();
    expect(notify.mock.calls.flat().join("\n")).not.toContain("Unknown generation evidence never authorizes");
    expect(notify.mock.calls.flat().join("\n")).toContain("pid=42");
    const events = f.events.filter(e => e.carrier?.field === "process");
    expect(events).toHaveLength(1);
    expect(events[0].carrier).toMatchObject({ to: "unknown", cause: { fact: "legacy_unverified" }, nextActionHint: "ask_human" });
    expect(JSON.stringify(events[0])).toContain("pid=42");
    expect(JSON.stringify(events[0])).toContain(`probe=${kind === "found" ? "present" : kind}`);
    expect(observer.views.get("m")?.process).toBe("unknown");
    const service = syncService();
    const executors = createModelToolJourneyExecutors({ coordination: {
      readTeamSync: (...args: Parameters<typeof service.readTeamSync>) => service.readTeamSync(...args),
      setPendingObservationResult: () => {},
    } } as any);
    const snapshot = await executors.teamSync("/lead" as any, { view: "snapshot" });
    const model = projectToolResult("team_sync", snapshot) as any;
    expect(model.workers[0].attention).toEqual(observer.views.get("m")?.attention);
    const lines = projectionLines(projectToolTuiMessage({ tool: "team_sync", details: snapshot, expanded: false }), { expanded: false }).join("\n");
    expect(lines).toContain("legacy_unverified"); expect(lines).toContain("pid=42"); expect(lines).toContain("ask_human");
    expect(lines).toContain(kind === "absent" ? "Restart this Worker" : kind === "found" ? "Reload this Worker" : "build:process-generation");
    service.clearPending("/lead");
    service.setBranchEntries("/lead", [snapshotEntry("base", "team", "epoch", "lead")]);
    const updates = await executors.teamSync("/lead" as any, { view: "updates" });
    expect(JSON.stringify(projectToolResult("team_sync", updates))).toContain("legacy_unverified");
    expect(JSON.stringify(updates)).toContain("pid=42");
    expect(JSON.stringify(updates)).not.toContain("Unknown generation evidence never authorizes");
    expect(model.workers[0].attention.message).toContain("Unknown generation evidence never authorizes");
    observer.stop();
  });
});
function syncService() {
  const runtime = new DurableCoordinationTeamRuntimeQuery();
  return new CoordinationObservationService({
    teamRuntime: {
      readRuntime: runtime.readRuntime.bind(runtime),
      readLeaderBinding: async () => ({ teamName: "team", purpose: "Carrier regression", epochId: "epoch", sessionFile: "/lead", logicalWorkers: [{ name: "worker", scope: "work" }],
        members: [{ name: "team-lead", agentType: "lead", membershipId: "lead", sessionFile: "/lead" }, f.member] }),
    },
    taskStateDelivery: { listTaskIds: async () => [], readTasks: async () => [], readDeliveryEvidence: async () => ({ known: true, pending: false }) },
    alertActuation: { readInboxEvidence: async () => ({ known: true, pending: false }) },
    receivedAlerts: { readRecentReceivedAlerts: async () => ({ alerts: [], omitted: 0 }) },
  }, { projectNonterminalTaskIds: () => [], projectTaskChanges: () => ({ kind: "projected", changes: [] }) }, {
    readEventCursor: () => String(f.events.length),
    readEvents: () => ({ events: f.events, cursor: String(f.events.length), headCursor: String(f.events.length), truncated: false, remaining: 0 }),
  });
}
it.each([17, 50])("batches %i Coordination runtime reads through one async provider call", async count => {
  const host = env();
  const generations = vi.fn(host.process.generations);
  host.process.generations = generations;
  await runWithHostEnv(host, async () => {
    const query = new DurableCoordinationTeamRuntimeQuery();
    const results = await Promise.all(Array.from({ length: count }, () => query.readRuntime("team", f.member)));
    expect(results).toHaveLength(count);
    expect(generations).toHaveBeenCalledExactlyOnceWith([42]);
    expect(results.every(result => result?.pid === 42)).toBe(true);
  });
});
it("retries predecessor exit publication without duplicate accepted death", async () => {
  const host = env();
  host.process.generations = async pids => new Map(pids.map(pid => [pid, { kind: "absent" }]));
  await runWithHostEnv(host, async () => {
    f.appendFailures = 1;
    await expect(publishPredecessorExit("team", f.member, f.status, "rex")).rejects.toThrow("EIO");
    expect(f.events).toEqual([]);
    await publishPredecessorExit("team", f.member, f.status, "rex");
    await publishPredecessorExit("team", f.member, f.status, "rex");
    expect(f.events).toHaveLength(1);
    expect(f.events[0].carrier).toMatchObject({ field: "process", to: "gone", generation: { pid: 42, startedAt: 10 } });
  });
});
it("refuses predecessor publication without verified death or matching runtime coordinates", async () => {
  const host = env();
  host.process.generations = async pids => new Map(pids.map(pid => [pid, { kind: "unknown", reason: "offline" }]));
  await runWithHostEnv(host, async () => {
    await expect(publishPredecessorExit("team", f.member, f.status, "rex")).rejects.toThrow("not verified");
    host.process.generations = async pids => new Map(pids.map(pid => [pid, { kind: "absent" }]));
    await expect(publishPredecessorExit("team", f.member, { ...f.status, startedAt: 5 }, "rex")).rejects.toThrow("coordinates changed");
    expect(f.events).toEqual([]);
  });
});
it.each(["pane", "pane-2"])("records repeated terminal loss after low-noise presence at %s", async target => runWithHostEnv(env(), async () => {
  // Fixed sequence from c2-v3-terminal-probe.json, plus same-target recovery.
  const observer = await running();
  f.panePresent = false; await observer.refresh();
  f.paneId = target; f.member.terminalTarget.targetId = target; f.panePresent = true; await observer.refresh();
  f.panePresent = false; await observer.refresh(); await observer.refresh();
  expect(f.events.filter(e => e.carrier?.field === "terminal" && e.carrier.to === "absent").map(e => [e.carrier.paneId, e.carrier.from, e.carrier.to])).toEqual([
    ["pane", "present", "absent"], [target, "present", "absent"],
  ]); observer.stop();
}));
it.each(["appendFailures", "leaseFailures"] as const)("retries a lost carrier event after %s without changing fresh source truth", async failure => {
  const host = env();
  await runWithHostEnv(host, async () => {
    const observer = await running(); const initial = f.events.length; f[failure] = 1;
    host.process.generations = (async (pids: readonly number[]) => new Map(pids.map(pid => [pid, { kind: "absent" }]))) as any;
    await observer.refresh(); expect(observer.views.get("m")?.process).toBe("gone"); expect(f.events).toHaveLength(initial);
    f.now += 100; await observer.refresh(); await observer.refresh();
    expect(f.events.slice(initial).filter(e => e.carrier?.field === "process")).toHaveLength(1);
    expect(f.events[initial].carrier).toMatchObject({ from: "live", to: "gone" }); observer.stop();
  });
});
it("discards an unpublished predecessor death when a successor admits", async () => runWithHostEnv(env(), async () => {
  const observer = await running(); const initial = f.events.length; f.status.osBirthToken = "dead"; f.appendFailures = 1;
  await observer.refresh(); expect(f.events).toHaveLength(initial);
  f.status.osBirthToken = "birth"; f.status.startedAt = 20;
  await observer.refresh(); await observer.refresh();
  expect(observer.views.get("m")?.process).toBe("live");
  expect(f.events.slice(initial).filter(e => e.carrier?.field === "process").map(e => e.carrier.to)).toEqual(["live"]); observer.stop();
}));
it.each([1000, 20000])("journals verified reload death at %i ms, never false stopping", async delay => runWithHostEnv(env(), async () => {
  const observer = await running();
  f.status.lastStop = { piReason: "reload", observedAt: f.now, suspectedHumanStop: false };
  await observer.refresh(); f.now += delay; f.status.osBirthToken = "dead"; await observer.refresh();
  expect(observer.views.get("m")?.process).toBe("gone");
  expect(f.events.filter(e => e.carrier?.field === "process").map(e => e.carrier.to)).toEqual(["live", "gone"]);
  observer.stop(); const restarted = await running();
  expect(f.events.filter(e => e.carrier?.field === "process")).toHaveLength(2); restarted.stop();
}));
it("expires old truth after failed config and isolates failed journal reads", async () => runWithHostEnv(env(), async () => {
  const observer = await running(); f.now += 86400000; f.configFailure = true;
  await expect(observer.refresh()).rejects.toThrow("config unavailable");
  expect(observer.views.get("m")).toMatchObject({ process: "unknown", terminal: "unknown", activity: "unknown" });
  f.configFailure = false; f.journalFailure = true; f.status.osBirthToken = "dead";
  await observer.refresh(); expect(observer.views.get("m")?.process).toBe("gone"); observer.stop();
}));
it("keeps process sample time independent from delayed Rex reads", async () => {
  const host = env(); let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  f.hold = held;
  await runWithHostEnv(host, async () => {
    const observer = new CarrierObserver("team"); const refresh = observer.refresh();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(observer.views.get("m")?.process).toBe("live");
    f.now += 7000; expect(observer.views.get("m")?.process).toBe("unknown");
    release(); await refresh;
    expect(observer.views.get("m")?.process).toBe("unknown");
    expect(observer.views.get("m")?.evidence[0].observedAt).toBe(1000);
  });
});
it("times out a stalled verifier without starting a duplicate flight", async () => {
  const host = env();
  const timers = new Map<number, () => void>(); let id = 0;
  host.clock.setTimeout = ((callback: () => void) => { timers.set(++id, callback); return id; }) as any;
  host.clock.clearTimeout = ((key: number) => { timers.delete(key); }) as any;
  const verifier = vi.fn(() => new Promise<Map<number, any>>(() => {}));
  host.process.generations = verifier;
  await runWithHostEnv(host, async () => {
    const observer = new CarrierObserver("team");
    for (let attempt = 0; attempt < 2; attempt++) {
      const refresh = observer.refresh();
      for (let i = 0; i < 30; i++) await Promise.resolve();
      f.now += 2000;
      for (const callback of [...timers.values()]) callback();
      await refresh;
      expect(observer.views.get("m")?.process).toBe("unknown");
      expect(observer.views.get("m")?.evidence.find(e => e.source === "process_generation")?.fact).toContain("process_generation_timeout");
      expect(observer.views.get("m")?.terminal).toBe("present");
    }
    expect(verifier).toHaveBeenCalledOnce();
  });
});
it("lets a current PTB stop request outrank earlier human suspicion and keeps launch cause", async () => runWithHostEnv(env(), async () => {
  f.status.osBirthToken = "dead"; f.status.stopRequested = "worker_stop";
  f.status.lastStop = { piReason: "quit", observedAt: 1, suspectedHumanStop: true };
  f.member.launch = { launchId: "launch", state: "refused", requestedAt: 1, observedAt: 20, fact: "agent_pane_busy: shell warming" };
  const observer = await running();
  expect(f.events.find(e => e.carrier?.field === "process").carrier).toMatchObject({ to: "gone", suspectedHumanStop: false });
  expect(f.events.find(e => e.carrier?.field === "launch").carrier).toMatchObject({ cause: { source: "launch", fact: "agent_pane_busy: shell warming" }, observedAt: 20 });
  observer.stop();
}));
it.each(["started", "unknown"])("emits one hung %s launch attention without authorizing another launch", async state => runWithHostEnv(env(), async () => {
  delete f.member.sessionFile; f.noAgent = true; f.member.launch = { launchId: "launch", state, requestedAt: 1 };
  const observer = await running(); f.now += 16000; await observer.refresh(); await observer.refresh();
  expect(f.events.filter(e => e.carrier?.cause.fact === "launch_stalled")).toHaveLength(1);
  expect(f.events.find(e => e.carrier?.cause.fact === "launch_stalled").carrier).toMatchObject({ to: state, paneId: "pane", nextActionHint: "ask_human" });
  observer.stop();
}));
it.each(["missing", "prior"])("journals one stalled recovery with %s runtime and a retained Session", async runtimeKind => runWithHostEnv(env(), async () => {
  f.noAgent = true; f.member.launch = { launchId: "recovery", state: "started", requestedAt: 1,
    priorGeneration: { pid: 42, osBirthToken: "birth", bootId: "boot" } };
  if (runtimeKind === "missing") f.status = null;
  const observer = await running(); f.now += 16000; await observer.refresh(); await observer.refresh();
  expect(f.events.filter(e => e.carrier?.cause.fact === "launch_stalled")).toHaveLength(1);
  expect(f.events.find(e => e.carrier?.cause.fact === "launch_stalled").carrier)
    .toMatchObject({ launchId: "recovery", to: "started", nextActionHint: "ask_human" });
  observer.stop();
}));
it("fences stalled-recovery publication when a successor admits after sampling", async () => runWithHostEnv(env(), async () => {
  f.noAgent = true; f.member.launch = { launchId: "recovery", state: "started", requestedAt: 1,
    priorGeneration: { pid: 42, osBirthToken: "birth", bootId: "boot" } };
  const observer = await running(); f.now += 16000;
  f.beforeLease = () => { f.status = { ...f.status, pid: 43, osBirthToken: "successor", startedAt: 20 }; };
  await observer.refresh(); f.beforeLease = undefined; await observer.refresh();
  expect(f.events.filter(e => e.carrier?.cause.fact === "launch_stalled")).toEqual([]);
  observer.stop();
}));
it.each(["pid", "osBirthToken", "bootId"])("does not stall a recovered Worker after admission changes %s", async changed => runWithHostEnv(env(), async () => {
  f.noAgent = true; f.member.launch = { launchId: "recovery", state: "started", requestedAt: 1,
    priorGeneration: { pid: 42, osBirthToken: "birth", bootId: "boot" } };
  f.status[changed] = changed === "pid" ? 43 : "successor";
  f.status.startedAt = 20; f.status.lastStop = { piReason: "new", observedAt: 25, suspectedHumanStop: true };
  const observer = await running(); f.now += 16000; await observer.refresh(); await observer.refresh();
  expect(f.events.filter(e => e.carrier?.cause.fact === "launch_stalled")).toEqual([]);
  observer.stop();
}));
it.each(["new", "resume", "fork", "quit"])("does not journal a stalled launch for a bound Worker after %s", async piReason => runWithHostEnv(env(), async () => {
  f.noAgent = true; f.member.launch = { launchId: "launch", state: "started", requestedAt: 1 };
  f.status.lastStop = { piReason, observedAt: 2, suspectedHumanStop: true };
  const observer = await running(); f.now += 16000; await observer.refresh(); await observer.refresh();
  expect(f.events.filter(e => e.carrier?.cause.fact === "launch_stalled")).toEqual([]);
  expect(f.events.find(e => e.carrier?.field === "process").carrier).toMatchObject({ to: "stopping", cause: { source: "session_shutdown", fact: piReason } });
  observer.stop();
}));
it("rehydrates low-noise terminal changes and failed appends without a hidden checkpoint", async () => runWithHostEnv(env(), async () => {
  const notify = vi.fn(); let observer = new CarrierObserver("team", notify); observer.start(); await observer.refresh();
  f.panePresent = false; await observer.refresh();
  f.status.lastStop = { piReason: "quit", observedAt: f.now, suspectedHumanStop: true };
  f.panePresent = true; await observer.refresh();
  const notices = notify.mock.calls.length;
  f.outage = true; await observer.refresh();
  // The outage alert is separate. Terminal unknown/present must not ask for human action.
  expect(notify.mock.calls.slice(notices).flat().every(text => !String(text).includes("terminal"))).toBe(true);
  f.outage = false; await observer.refresh();
  for (const event of f.events.filter(e => e.carrier?.field === "terminal" && e.carrier.to !== "absent")) {
    expect(event.carrier).toMatchObject({ nextActionHint: "wait", suspectedHumanStop: false });
  }
  observer.stop(); observer = await running();
  f.appendFailures = 1; f.panePresent = false; await observer.refresh(); observer.stop();
  observer = await running(); await observer.refresh();
  expect(f.events.filter(e => e.carrier?.field === "terminal").map(e => e.carrier.to)).toEqual([
    "present", "absent", "present", "unknown", "present", "absent",
  ]); observer.stop();
}));
it("keeps the reload pair silent across restart using durable stop evidence", async () => runWithHostEnv(env(), async () => {
  let observer = await running(); const initial = f.events.length;
  f.status.lastStop = { piReason: "reload", observedAt: f.now, suspectedHumanStop: false };
  observer.stop(); observer = await running(); await observer.refresh();
  observer.stop(); delete f.status.lastStop; observer = await running();
  expect(f.events).toHaveLength(initial);
  f.status.lastStop = { piReason: "quit", observedAt: f.now, suspectedHumanStop: true }; await observer.refresh();
  expect(f.events.slice(initial).map(e => [e.carrier.field, e.carrier.to])).toEqual([["process", "stopping"]]); observer.stop();
}));
it.each(["backend", "kind", "targetId"])("fences a changed terminal-target %s before publication", async part => runWithHostEnv(env(), async () => {
  const observer = await running(); const initial = f.events.length;
  f.panePresent = false;
  f.beforeLease = () => { f.member.terminalTarget[part] = part === "kind" ? "window" : "replacement"; };
  await observer.refresh(); expect(f.events).toHaveLength(initial); observer.stop();
}));
it("keeps pane and window publication coordinates distinct even when their IDs match", async () => runWithHostEnv(env(), async () => {
  const observer = await running(); f.panePresent = false; await observer.refresh();
  f.member.terminalTarget.kind = "window"; f.panePresent = true; await observer.refresh();
  f.panePresent = false; await observer.refresh();
  expect(f.events.filter(e => e.carrier?.field === "terminal" && e.carrier.to === "absent").map(e => e.carrier.terminalTarget.kind)).toEqual(["pane", "window"]);
  observer.stop();
}));
const running = async () => { const observer = new CarrierObserver("team"); observer.start(); await observer.refresh(); return observer; };
it("keeps normal reload silent and reports a hung reload once", async () => runWithHostEnv(env(), async () => {
  const observer = await running(); const initial = f.events.length;
  f.status.lastStop = { piReason: "reload", observedAt: f.now, suspectedHumanStop: false };
  await observer.refresh();
  delete f.status.lastStop; await observer.refresh();
  expect(f.events).toHaveLength(initial);
  f.status.lastStop = { piReason: "reload", observedAt: f.now, suspectedHumanStop: false };
  await observer.refresh(); f.now += 16000; await observer.refresh(); await observer.refresh();
  expect(f.events).toHaveLength(initial + 1); expect(f.events[initial].carrier).toMatchObject({ to: "stopping", nextActionHint: "ask_human" });
  observer.stop();
}));
it("journals blocked once until the next Worker Task event, including observer restart", async () => runWithHostEnv(env(), async () => {
  f.blocked = true;
  const observer = await running(); f.now += 4000; await observer.refresh(); await observer.refresh();
  expect(f.events.filter(e => e.carrier?.field === "blocked")).toHaveLength(1);
  observer.stop(); const restarted = await running(); f.now += 4000; await restarted.refresh();
  expect(f.events.filter(e => e.carrier?.field === "blocked")).toHaveLength(1);
  f.events.push({ type: "task", actor: "worker", cursor: String(f.events.length + 1) });
  await restarted.refresh(); f.now += 4000; await restarted.refresh();
  expect(f.events.filter(e => e.carrier?.field === "blocked")).toHaveLength(2); restarted.stop();
}));
it("discards a process observation after a successor admits", async () => runWithHostEnv(env(), async () => {
  f.status.osBirthToken = "dead";
  f.beforeLease = () => { f.status.osBirthToken = "birth"; f.status.startedAt = 20; };
  const observer = await running(); expect(f.events).toEqual([]); observer.stop();
}));
it("reports one attention per Rex outage while process truth stays live", async () => runWithHostEnv(env(), async () => {
  f.outage = true; const notify = vi.fn(); const observer = new CarrierObserver("team", notify); observer.start(); await observer.refresh(); await observer.refresh();
  expect(notify).toHaveBeenCalledOnce();
  expect(f.events.find(e => e.type === "alert").alertId).toMatch(/^rex-observation:/);
  expect(f.events.filter(e => e.type === "alert")).toHaveLength(1);
  expect(observer.views.get("m")?.process).toBe("live");
  f.outage = false; await observer.refresh(); f.outage = true; await observer.refresh();
  expect(f.events.filter(e => e.type === "alert")).toHaveLength(2); observer.stop();
}));
it("does not journal diagnostic refreshes or repeat historical death", async () => runWithHostEnv(env(), async () => {
  f.status.osBirthToken = "dead";
  const diagnostic = new CarrierObserver("team"); await diagnostic.refresh(); expect(f.events).toEqual([]);
  const observer = await running(); const initial = f.events.length;
  expect(f.events.filter(e => e.carrier?.to === "gone")).toHaveLength(1); observer.stop();
  const restarted = await running(); expect(f.events).toHaveLength(initial); restarted.stop();
}));
