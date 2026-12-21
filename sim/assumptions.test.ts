import { expect, it } from "vitest";
import { assumptionEvidence } from "./assumptions";
import { ProcessTable } from "./process-table";
import { RexFake, SIM_REX_SERVER } from "./rex";
import { RexCarrier } from "../src/carrier/rex-carrier";
import { resumeMatchesSession } from "../src/carrier/rex-descriptors";
import { nodeHostEnv, runWithHostEnv } from "../src/env/host-env";

const rex = (fake: RexFake, ...args: string[]) => fake.run(["-S", SIM_REX_SERVER, "--autostart=false", ...args]);

it("models a shell-only block, a typed Pi start and the missing-block exit status", () => {
  const fake = new RexFake(new ProcessTable());
  fake.spawn("shell-pane");
  const shell = JSON.parse(rex(fake, "block", "call", "-b", "shell-pane", "process").stdout);
  expect(shell.foreground.argv0).toBe("-zsh");
  expect(JSON.parse(rex(fake, "block", "call", "-b", "shell-pane", "program_status").stdout).records).toEqual([]);
  rex(fake, "send", "-b", "shell-pane", "--", "'pi' '--session' '/s/a b.jsonl'");
  let argv: string[] = [];
  fake.onStart = (_pane, started) => { argv = started; };
  rex(fake, "send-key", "-b", "shell-pane", "enter");
  expect(argv).toEqual(["pi", "--session", "/s/a b.jsonl"]);
  expect(JSON.parse(rex(fake, "block", "call", "-b", "shell-pane", "program_status").stdout).records[0]).toMatchObject({ app: "pi", state: "idle" });
  const missing = rex(fake, "block", "inspect", "absent", "--json");
  expect(missing.status).toBe(3);
  expect(rex(fake, "send-key", "-b", "absent", "enter").status).toBe(3);
  expect(fake.run(["-S", "unix:///other.sock", "--autostart=false", "whoami"]).status).toBe(4);
});

it("keeps unprobed scopes advisory without downgrading the passing probes", () => {
  for (const id of ["A1", "A2", "A6", "A8"] as const) {
    expect(assumptionEvidence(id, "recorded scope")).toMatchObject({ status: "probe-backed", fixture: `sim/fixtures/probes/${id}.json`, versions: { pi: "1.9.0", rex: "1.0.1 api 31" } });
  }
  for (const id of ["A3", "A4", "A5"] as const) {
    expect(assumptionEvidence(id, "recorded scope")).toMatchObject({ status: "probe-backed", fixture: `sim/fixtures/probes/${id}.json`, versions: { pi: "0.83.0" } });
  }
  expect(assumptionEvidence("A8", "resume record", "No resume record before the first turn")).toMatchObject({ status: "advisory" });
  for (const id of ["A7", "A9"] as const) {
    expect(assumptionEvidence(id, "process crash and PID reuse")).toMatchObject({ status: "probe-backed", versions: { kernel: "6.8.0-124-generic" } });
  }
  expect(assumptionEvidence("A9", "host crash", "No host-crash probe").status).toBe("advisory");
  expect(assumptionEvidence("A6", "pane geometry", "No geometry probe").status).toBe("advisory");
});

it("answers resume records and program status in the Rex API shape the production client reads", async () => {
  const fake = new RexFake(new ProcessTable());
  const pane = fake.spawn("pi-pane");
  fake.start("pi-pane", "w1");
  pane.sessionFile = "/s/2026-01-01T00-00-00-000Z_11111111-1111-4111-8111-111111111111.jsonl";
  const env = { ...nodeHostEnv, process: { ...nodeHostEnv.process, env: { REX_BIN: "/synthetic/bin/rex", REX_SERVER: SIM_REX_SERVER } },
    exec: { ...nodeHostEnv.exec, run: async (_command: string, args: readonly string[]) => fake.run([...args]) } };
  await runWithHostEnv(env as never, async () => {
    const carrier = new RexCarrier();
    const [records, status, process] = await Promise.all([carrier.resumeRecords("pi-pane"), carrier.programStatus("pi-pane"), carrier.process("pi-pane")]);
    expect(records).toEqual([{ argv: ["pi", "--session", pane.sessionFile], program: "pi", ownerPid: pane.agentPid, chosen: false }]);
    expect(records[0]!.ownerPid).toBe(process.foreground?.pid);
    expect(resumeMatchesSession(records[0]!.argv, pane.sessionFile)).toBe(true);
    expect(status).toMatchObject({ app: "pi", state: "idle" });
  });
});
