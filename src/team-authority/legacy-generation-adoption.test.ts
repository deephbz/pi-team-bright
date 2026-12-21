import { beforeEach, expect, it, vi } from "vitest";
import { nodeHostEnv, runWithHostEnv } from "../env/host-env";
const f = vi.hoisted(() => ({ member: {} as any, status: {} as any, paneSession: "" as string | undefined, observeFails: false, beforeLease: undefined as undefined | (() => void), write: vi.fn() }));
vi.mock("../utils/teams", () => ({ currentMembership: async () => structuredClone(f.member), withCurrentMembershipLease: async (_: string, id: string, fn: any) => { f.beforeLease?.(); return fn(f.member); } }));
vi.mock("../utils/runtime", () => ({ readRuntimeStatus: async () => structuredClone(f.status), writeRuntimeStatus: (...args: unknown[]) => f.write(...args) }));
// The Rex source proves a Worker's own Session in its block (descriptor or resume record).
vi.mock("../carrier-sources", () => ({ RexObservationSource: class {
  async observe(_team: string, targets: { targetId: string; sessionFile?: string }[]) {
    if (f.observeFails) throw new Error("rex unreachable");
    const own = targets.filter(t => t.sessionFile !== undefined && t.sessionFile === f.paneSession);
    return { agentTargets: new Set(targets.map(t => t.targetId)), agents: new Map(own.map(t => [t.targetId, { activity: "idle", fact: "synthetic" }])) };
  }
} }));
import { adoptLegacyGeneration } from "./legacy-generation-adoption";
beforeEach(() => {
  f.member = { membershipId: "m", sessionFile: "/session", terminalTarget: { backend: "rex", kind: "pane", targetId: "pane" } };
  f.status = { membershipId: "m", pid: 42, startedAt: 100 };
  f.paneSession = "/session"; f.observeFails = false;
  f.beforeLease = undefined; f.write.mockReset();
});
const adopt = (generation = vi.fn(() => ({ kind: "found" as const, generation: { pid: 42, osBirthToken: "birth", bootId: "boot" } }))) => runWithHostEnv({ ...nodeHostEnv, process: { ...nodeHostEnv.process, generations: async pids => new Map(pids.map(pid => [pid, generation()])) } }, () => adoptLegacyGeneration("team", "worker", "m"));
it("adopts a tokenless generation only after exact Rex and process checks", async () => {
  expect(await adopt()).toBe(true);
  expect(f.write).toHaveBeenCalledWith("team", "worker", { osBirthToken: "birth", bootId: "boot" }, "m");
});
it.each(["session", "pane", "stop", "generation"])("refuses adoption when %s changes during verification", async field => {
  f.beforeLease = () => {
    if (field === "session") f.member.sessionFile = "/successor";
    if (field === "pane") f.member.terminalTarget.targetId = "successor";
    if (field === "stop") f.status.lastStop = { piReason: "quit" };
    if (field === "generation") f.status.startedAt++;
  };
  expect(await adopt()).toBe(false); expect(f.write).not.toHaveBeenCalled();
});
it("refuses a mismatched Rex Session, an unreadable or non-Rex carrier, or a reused PID", async () => {
  f.paneSession = "/other";
  expect(await adopt()).toBe(false);
  f.paneSession = "/session"; f.observeFails = true;
  expect(await adopt()).toBe(false);
  f.observeFails = false; f.member.terminalTarget.backend = "tmux";
  expect(await adopt()).toBe(false);
  f.member.terminalTarget.backend = "rex";
  const probe = vi.fn().mockReturnValueOnce({ kind: "found", generation: { pid: 42, osBirthToken: "old", bootId: "boot" } }).mockReturnValue({ kind: "found", generation: { pid: 42, osBirthToken: "new", bootId: "boot" } });
  expect(await adopt(probe)).toBe(false); expect(f.write).not.toHaveBeenCalled();
});
