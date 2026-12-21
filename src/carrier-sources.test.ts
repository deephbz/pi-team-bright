import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runWithHostEnv } from "./env/host-env";
import { FakeRex, FAKE_SERVER, fakeRexHost } from "../test/fake-rex";
import { RexObservationSource, observationSourceFor, programStatusActivity, resumeMatchesSession } from "./carrier-sources";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function agentDir(descriptors: Array<Record<string, unknown>>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ptb-rex-source-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "hc-control"));
  descriptors.forEach((descriptor, index) => fs.writeFileSync(path.join(dir, "hc-control", `s${index}.json`), JSON.stringify(descriptor)));
  fs.writeFileSync(path.join(dir, "hc-control", "broken.json"), "{");
  return dir;
}

const SESSION_A = "/synthetic/sessions/2026-01-01T00-00-00-000Z_11111111-1111-4111-8111-111111111111.jsonl";
const SESSION_B = "/synthetic/sessions/2026-01-01T00-00-00-000Z_22222222-2222-4222-8222-222222222222.jsonl";

describe("program status activity", () => {
  it("maps OSC 7501 states; a finished turn is idle", () => {
    expect(["idle", "working", "blocked", "done", "error"].map(state => programStatusActivity({ app: "pi", state } as never)))
      .toEqual(["idle", "working", "blocked", "idle", "idle"]);
    expect(programStatusActivity(null)).toBe("unknown");
  });

  it("joins a resume argv by Session UUID or exact path", () => {
    expect(resumeMatchesSession(["pi", "--session", "11111111-1111-4111-8111-111111111111"], SESSION_A)).toBe(true);
    expect(resumeMatchesSession(["pi", "--session", SESSION_A], SESSION_A)).toBe(true);
    expect(resumeMatchesSession(["pi", `--session=${SESSION_A}`], SESSION_A)).toBe(true);
    expect(resumeMatchesSession(["pi", "--session", "11111111-1111-4111-8111-111111111111"], SESSION_B)).toBe(false);
    expect(resumeMatchesSession(["pi", "--continue"], SESSION_A)).toBe(false);
    expect(resumeMatchesSession(["pi", "--session"], SESSION_A)).toBe(false);
  });
});

describe("RexObservationSource", () => {
  it("reports presence, Pi targets, and activity only for a proven Session join", async () => {
    const rex = new FakeRex();
    const a = rex.addBlock(rex.leader, "right");
    const b = rex.addBlock(a, "below");
    const c = rex.addBlock(b, "below");
    rex.blocks.get(a)!.status = { app: "pi", state: "working" };
    rex.blocks.get(b)!.status = { app: "pi", state: "done" };
    // The Rex API shape: command is an argv array; owner is the reporting process (the fake's Pi is pid 2000).
    rex.blocks.get(b)!.foreground = "pi";
    rex.blocks.get(b)!.resume = { owner: { pid: 2000, name: "node" }, program: "pi", reported_at: "2026-01-01T00:00:00Z",
      command: ["pi", "--session", "22222222-2222-4222-8222-222222222222"] };
    rex.blocks.get(c)!.status = { app: "pi", state: "idle" };
    const dir = agentDir([
      { schema: "hc-control/1", sessionFile: SESSION_A, carrierTargets: [{ carrier: "rex", target: a, server: FAKE_SERVER }] },
      // Another server's block with the same ID never joins.
      { schema: "hc-control/1", sessionFile: "/synthetic/sessions/c.jsonl", carrierTargets: [{ carrier: "rex", target: c, server: "unix:///other.sock" }] },
    ]);
    await runWithHostEnv(fakeRexHost(rex, { PI_CODING_AGENT_DIR: dir }), async () => {
      const sample = await new RexObservationSource().observe("team-a", [
        { worker: "a", targetId: a, sessionFile: SESSION_A },
        { worker: "b", targetId: b, sessionFile: SESSION_B },
        { worker: "c", targetId: c, sessionFile: "/synthetic/sessions/c.jsonl" },
        { worker: "gone", targetId: "block:gone", sessionFile: "/synthetic/sessions/gone.jsonl" },
      ]);
      expect([...sample.terminals!].sort()).toEqual([a, b, c].sort());
      expect([...sample.agentTargets!].sort()).toEqual([a, b, c].sort());
      expect(Object.fromEntries(sample.agents!)).toEqual({
        [a]: { activity: "working", fact: "program_status=working; join=descriptor" },
        [b]: { activity: "idle", fact: "program_status=done; join=resume_record" },
      });
    });
  });

  it("joins a resume record only in the Rex argv shape and only for the foreground owner", async () => {
    const rex = new FakeRex();
    const stringShape = rex.addBlock(rex.leader, "right");
    const staleOwner = rex.addBlock(stringShape, "below");
    const inherited = rex.addBlock(staleOwner, "below");
    const session = (n: number) => `/synthetic/sessions/2026-01-01T00-00-00-000Z_${String(n).repeat(8)}-0000-4000-8000-000000000000.jsonl`;
    const uuid = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
    for (const id of [stringShape, staleOwner, inherited]) rex.blocks.get(id)!.foreground = "pi";
    rex.blocks.get(stringShape)!.status = { app: "pi", state: "idle" };
    // The pre-schema string shape is not a Rex record: it never joins.
    rex.blocks.get(stringShape)!.resume = { owner: { pid: 2000, name: "node" }, program: "pi", command: `pi --session ${uuid(3)}` };
    rex.blocks.get(staleOwner)!.status = { app: "pi", state: "idle" };
    // A record left by an exited process (pid 1999) does not prove the Session of the Pi in the foreground now.
    rex.blocks.get(staleOwner)!.resume = { owner: { pid: 1999, name: "" }, program: "pi", command: ["pi", "--session", uuid(4)] };
    // A child record names its program through effective_app only.
    rex.blocks.get(inherited)!.status = { id: "turn", effective_app: "pi", state: "working" };
    rex.blocks.get(inherited)!.resume = { owner: { pid: 2000, name: "node" }, program: "pi", command: ["pi", "--session", uuid(5)] };
    await runWithHostEnv(fakeRexHost(rex, { PI_CODING_AGENT_DIR: agentDir([]) }), async () => {
      const sample = await new RexObservationSource().observe("team-a", [
        { worker: "s", targetId: stringShape, sessionFile: session(3) },
        { worker: "o", targetId: staleOwner, sessionFile: session(4) },
        { worker: "i", targetId: inherited, sessionFile: session(5) },
      ]);
      expect([...sample.agentTargets!].sort()).toEqual([stringShape, staleOwner, inherited].sort());
      expect(Object.fromEntries(sample.agents!)).toEqual({ [inherited]: { activity: "working", fact: "program_status=working; join=resume_record" } });
    });
  });

  it("never proves absence from a failed read", async () => {
    const rex = new FakeRex();
    const a = rex.addBlock(rex.leader, "right");
    await runWithHostEnv(fakeRexHost(rex), async () => {
      rex.failWord = { word: "program_status", status: 1, stderr: "error: synthetic failure" };
      const partial = await new RexObservationSource().observe("team-a", [{ worker: "a", targetId: a }]);
      expect(partial.terminals).toEqual(new Set([a]));
      expect(partial.agents).toBeUndefined();
      expect(partial.agentsFact).toMatch(/^rex_program_status_unavailable:/);
      rex.failWord = undefined;
      rex.outage = "unreachable";
      const outage = await new RexObservationSource().observe("team-a", [{ worker: "a", targetId: a }]);
      expect(outage.terminals).toBeUndefined();
      expect(outage.agents).toBeUndefined();
      expect(outage.terminalsFact).toMatch(/^rex_target_unavailable:/);
    });
  });

  it("selects the source by Team backend", () => {
    expect(observationSourceFor("rex")?.backend).toBe("rex");
    expect(observationSourceFor("herdr")).toBeUndefined();
    expect(observationSourceFor("tmux")).toBeUndefined();
  });
});
