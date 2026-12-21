import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { runWithHostEnv, type GenerationProbe } from "./env/host-env";
import { FakeRex, FAKE_SERVER, fakeRexHost } from "../test/fake-rex";

const f = vi.hoisted(() => ({ events: [] as any[], status: {} as any, member: {} as any }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, default: { ...actual, readFileSync: (...args: any[]) => {
    if (!String(args[0]).endsWith("/config.json")) return (actual.readFileSync as any)(...args);
    return JSON.stringify({ terminalBackend: "rex", members: [f.member] });
  } } };
});
vi.mock("./utils/teams", () => ({ withCurrentMembershipLease: async (_: string, _id: string, fn: any) => fn(f.member) }));
vi.mock("./utils/runtime", async importOriginal => ({ ...await importOriginal<any>(), readRuntimeStatus: async () => structuredClone(f.status) }));
vi.mock("./coordination/event-journal", () => ({
  readTeamEvents: (_: string, options: any) => ({ events: f.events.filter(e => Number(e.cursor) > Number(options.afterCursor)), cursor: String(f.events.length), truncated: false }),
  appendTeamEvent: async (_: string, event: any) => { const saved = { ...event, cursor: String(f.events.length + 1) }; f.events.push(saved); return saved; },
}));
import { CarrierObserver } from "./carrier-observation";

const SESSION = "/synthetic/sessions/worker.jsonl";
let rex: FakeRex;
let worker: string;
let agentDir: string;

function host() {
  const base = fakeRexHost(rex, { PI_CODING_AGENT_DIR: agentDir });
  return { ...base, process: { ...base.process,
    generations: async (pids: readonly number[]): Promise<Map<number, GenerationProbe>> => new Map(pids.map(pid => [pid, { kind: "found" as const, generation: { pid, osBirthToken: "birth", bootId: "boot" } }])) } };
}

beforeEach(() => {
  rex = new FakeRex();
  worker = rex.addBlock(rex.leader, "right", 0.4, "worker");
  rex.blocks.get(worker)!.status = { app: "pi", state: "working" };
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "ptb-rex-observer-"));
  fs.mkdirSync(path.join(agentDir, "hc-control"));
  fs.writeFileSync(path.join(agentDir, "hc-control", "worker.json"), JSON.stringify({ schema: "hc-control/1", sessionFile: SESSION,
    carrierTargets: [{ carrier: "rex", target: worker, server: FAKE_SERVER }] }));
  f.events = [];
  f.member = { name: "worker", agentType: "teammate", membershipId: "m", sessionFile: SESSION, terminalTarget: { backend: "rex", kind: "pane", targetId: worker } };
  f.status = { membershipId: "m", pid: 42, startedAt: 10, osBirthToken: "birth", bootId: "boot" };
});

it("observes a Rex Worker's activity from Pi's program status, joined by its control descriptor", async () => runWithHostEnv(host(), async () => {
  const observer = new CarrierObserver("team"); observer.start(); await observer.refresh();
  const view = observer.views.get("m")!;
  expect(view).toMatchObject({ terminal: "present", activity: "working", process: "live" });
  expect(view.evidence.map(item => item.source)).toEqual(expect.arrayContaining(["rex_agents", "rex_panes"]));
  expect(view.evidence.find(item => item.source === "rex_agents")?.fact).toBe("program_status=working; join=descriptor");
  rex.blocks.get(worker)!.status = { app: "pi", state: "done" };
  await observer.refresh();
  expect(observer.views.get("m")?.activity).toBe("idle");
  expect(f.events.filter(e => e.carrier?.field === "activity").map(e => e.carrier.to)).toEqual(["working", "idle"]);
  expect(f.events.find(e => e.carrier?.field === "activity")?.carrier.cause.source).toBe("rex_agents");
  rex.answer(["-S", FAKE_SERVER, "--autostart=false", "block", "close", worker]);
  await observer.refresh();
  expect(observer.views.get("m")?.terminal).toBe("absent");
  observer.stop();
}));

it("keeps a moved Worker present: a closed block re-resolves through its Session descriptor (Rex move = close + create)", async () => runWithHostEnv(host(), async () => {
  const observer = new CarrierObserver("team"); observer.start(); await observer.refresh();
  // Rex 1.0.1 moves a block by closing it and creating a new one; Pi updates its descriptor.
  const moved = rex.addBlock(rex.leader, "below", 0.5, "worker");
  rex.blocks.get(moved)!.status = { app: "pi", state: "working" };
  rex.answer(["-S", FAKE_SERVER, "--autostart=false", "block", "close", worker]);
  fs.writeFileSync(path.join(agentDir, "hc-control", "worker.json"), JSON.stringify({ schema: "hc-control/1", sessionFile: SESSION,
    carrierTargets: [{ carrier: "rex", target: moved, server: FAKE_SERVER }] }));
  await observer.refresh();
  const view = observer.views.get("m")!;
  expect(view).toMatchObject({ terminal: "present", activity: "working" });
  expect(view.evidence.find(item => item.source === "rex_agents")?.fact).toBe(`program_status=working; join=descriptor; moved_to=${moved}`);
  expect(f.events.filter(e => e.carrier?.field === "terminal").map(e => e.carrier.to)).toEqual(["present"]);
  // Without a live descriptor target, the closed block is absence.
  rex.answer(["-S", FAKE_SERVER, "--autostart=false", "block", "close", moved]);
  await observer.refresh();
  expect(observer.views.get("m")?.terminal).toBe("absent");
  observer.stop();
}));

it("reports one Rex observation alert per outage while process truth stays live", async () => runWithHostEnv(host(), async () => {
  rex.outage = "unreachable";
  const notify = vi.fn(); const observer = new CarrierObserver("team", notify); observer.start(); await observer.refresh(); await observer.refresh();
  expect(notify).toHaveBeenCalledOnce();
  const alerts = f.events.filter(e => e.type === "alert");
  expect(alerts).toHaveLength(1);
  expect(alerts[0].alertId).toMatch(/^rex-observation:/);
  expect(alerts[0].text).toMatch(/^Rex observation unavailable/);
  expect(observer.views.get("m")?.process).toBe("live");
  expect(observer.views.get("m")?.terminal).not.toBe("absent");
  observer.stop();
}));
