import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runWithHostEnv } from "../env/host-env";
import { FakeRex, FAKE_SERVER, fakeRexHost } from "../../test/fake-rex";
import { REX_ACTUATION_TIMEOUT_MS, RexCarrier, isCarrierError, locateRexBinary } from "../carrier/rex-carrier";
import { onRexServer } from "../carrier/rex-descriptors";
import { RexAdapter, forwardedWorkerEnv } from "./rex-adapter";
import type { SpawnOptions } from "../utils/terminal-adapter";
import type { TeamPaneLayout } from "../utils/team-pane-layout";

const PREFIX = ["-S", FAKE_SERVER, "--autostart=false"];

function spawn(rex: FakeRex, workerPaneIds: string[] = [], paneLayout?: TeamPaneLayout, name = "worker-a"): SpawnOptions {
  return { name, cwd: "/synthetic/repo", argv: ["pi", "--session", "/synthetic/sessions/a.jsonl"],
    env: { PI_TEAM_NAME: "team-a", SECRET_TOKEN: "do-not-forward", HTTPS_PROXY: "http://proxy.invalid",
      PI_API_KEY: "do-not-forward", ALL_PROXY: "http://user:pass@192.0.2.1" },
    panePlacement: { leaderPaneId: rex.leader, workerPaneIds, ...(paneLayout ? { paneLayout } : {}) } };
}

describe("forwardedWorkerEnv", () => {
  it("passes Pi and proxy settings but never secrets, credentialed URLs, empty or NUL values", () => {
    expect(forwardedWorkerEnv({
      PI_TEAM_NAME: "team-a",
      PI_CODING_AGENT_DIR: "/synthetic/agent",
      HTTPS_PROXY: "http://proxy.invalid:8080",
      no_proxy: "localhost",
      PI_API_KEY: "sk-synthetic",
      PI_AUTH_X: "synthetic",
      PI_PASSWORD: "synthetic",
      ALL_PROXY: "http://user:pass@192.0.2.1:8080",
      HTTP_PROXY: "http://token@192.0.2.1",
      SECRET_TOKEN: "synthetic",
      HOME: "/synthetic/home",
      PI_EMPTY: "",
      PI_NUL: "a\0b",
      PI_UNSET: undefined,
    })).toEqual({
      PI_TEAM_NAME: "team-a",
      PI_CODING_AGENT_DIR: "/synthetic/agent",
      HTTPS_PROXY: "http://proxy.invalid:8080",
      no_proxy: "localhost",
    });
  });
});

describe("locateRexBinary", () => {
  it("returns only an absolute path: explicit REX_BIN, or a searched executable file", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-rexbin-"));
    try {
      const plain = path.join(root, "plain"); const good = path.join(root, "good"); const home = path.join(root, "home");
      for (const dir of [plain, good, home]) fs.mkdirSync(dir);
      fs.writeFileSync(path.join(plain, "rex"), "", { mode: 0o644 });
      fs.writeFileSync(path.join(good, "rex"), "#!/bin/sh\n", { mode: 0o755 });
      expect(locateRexBinary({ REX_BIN: "rex", PATH: good, HOME: home })).toBeNull();
      expect(locateRexBinary({ REX_BIN: "/synthetic/bin/rex", HOME: home })).toBe("/synthetic/bin/rex");
      expect(locateRexBinary({ PATH: ["relative-dir", plain, good].join(path.delimiter), HOME: home })).toBe(path.join(good, "rex"));
      // A non-executable file is skipped; the result is a fixed system path or null, never relative.
      const fallback = locateRexBinary({ PATH: ["relative-dir", plain].join(path.delimiter), HOME: home });
      expect(fallback === null || (path.isAbsolute(fallback) && fallback !== path.join(plain, "rex"))).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("refuses a relative REX_BIN as unreachable", async () => {
    await runWithHostEnv(fakeRexHost(new FakeRex(), { REX_BIN: "rex" }), async () => {
      expect(() => new RexCarrier()).toThrow(/REX_BIN to its absolute path/);
    });
  });
});

describe("onRexServer", () => {
  it("compares addresses after normalization and lets a label or a missing server match", () => {
    expect(onRexServer("/synthetic/rex/server.sock", "unix:///synthetic/rex/server.sock/")).toBe(true);
    expect(onRexServer("unix:///synthetic/rex/%73erver.sock", "unix:///synthetic/rex/server.sock")).toBe(true);
    expect(onRexServer("HTTPS://Rex.Invalid:443", "https://rex.invalid")).toBe(true);
    expect(onRexServer("unix:///synthetic/rex/other.sock", "unix:///synthetic/rex/server.sock")).toBe(false);
    expect(onRexServer("https://rex.invalid:8443", "https://rex.invalid")).toBe(false);
    expect(onRexServer(undefined, "unix:///synthetic/rex/server.sock")).toBe(true);
    expect(onRexServer("mac", "unix:///synthetic/rex/server.sock")).toBe(true);
  });
});

describe("RexCarrier", () => {
  it("gives actuations a longer bound than reads", async () => {
    const rex = new FakeRex();
    const host = fakeRexHost(rex);
    const seen: Array<[string, number]> = [];
    const recording = { ...host, exec: { ...host.exec, run: (command: string, args: readonly string[], options: { timeoutMs: number }) => {
      seen.push([args[3], options.timeoutMs]); return host.exec.run(command, args, options);
    } } };
    await runWithHostEnv(recording, async () => {
      const carrier = new RexCarrier();
      await carrier.identity();
      const id = await carrier.create({ beside: rex.leader, direction: "right" });
      await carrier.label(id, "renamed");
      await carrier.close(id);
    });
    expect(seen).toEqual([["whoami", 2000], ["split", REX_ACTUATION_TIMEOUT_MS], ["block", REX_ACTUATION_TIMEOUT_MS], ["block", REX_ACTUATION_TIMEOUT_MS]]);
    expect(REX_ACTUATION_TIMEOUT_MS).toBeGreaterThan(10_000);
  });

  it("names the server and never autostarts", async () => {
    const rex = new FakeRex();
    await runWithHostEnv(fakeRexHost(rex), async () => {
      expect(await new RexCarrier().identity()).toMatchObject({ carrier: "rex", apiRevision: 31 });
      expect(rex.calls[0].slice(0, 3)).toEqual(PREFIX);
    });
  });

  it("refuses without REX_SERVER", async () => {
    await runWithHostEnv(fakeRexHost(new FakeRex(), { REX_SERVER: undefined }), async () => {
      expect(() => new RexCarrier()).toThrow(/REX_SERVER is not set/);
    });
  });

  it("maps a missing block to exists:false and an absent server to unreachable", async () => {
    const rex = new FakeRex();
    await runWithHostEnv(fakeRexHost(rex), async () => {
      const carrier = new RexCarrier();
      expect(await carrier.target("block:missing")).toMatchObject({ exists: false });
      expect(await carrier.target(rex.leader)).toMatchObject({ exists: true, label: "leader" });
      rex.outage = "unreachable";
      await expect(carrier.target(rex.leader)).rejects.toSatisfy(error => isCarrierError(error, "unreachable"));
      rex.outage = "spawn_failed";
      await expect(carrier.target(rex.leader)).rejects.toSatisfy(error => isCarrierError(error, "unreachable"));
      rex.outage = "timeout";
      await expect(carrier.target(rex.leader)).rejects.toSatisfy(error => isCarrierError(error, "unknown"));
    });
  });

  it("converts fractional layout to cells from the block's own size", async () => {
    const rex = new FakeRex();
    const right = rex.addBlock(rex.leader, "right", 0.4, "right");
    await runWithHostEnv(fakeRexHost(rex), async () => {
      const layout = await new RexCarrier().windowLayout(rex.leader);
      expect(layout.targets).toEqual([
        { id: rex.leader, label: "leader", rect: { x: 0, y: 0, width: 120, height: 50 } },
        { id: right, label: "right", rect: { x: 120, y: 0, width: 80, height: 50 } },
      ]);
    });
  });

  it("closes idempotently and refuses to type into a busy block", async () => {
    const rex = new FakeRex();
    const block = rex.addBlock(rex.leader, "right");
    rex.blocks.get(block)!.foreground = "vim";
    await runWithHostEnv(fakeRexHost(rex), async () => {
      const carrier = new RexCarrier();
      await expect(carrier.runLine(block, "echo hi")).rejects.toSatisfy(error => isCarrierError(error, "busy"));
      expect(rex.blocks.get(block)!.typed).toBe("");
      await carrier.close(block);
      await carrier.close(block);
      expect(rex.blocks.has(block)).toBe(false);
    });
  });
});

describe("RexAdapter", () => {
  it("detects only with REX_BLOCK, REX_SERVER and a live block", async () => {
    const rex = new FakeRex();
    await runWithHostEnv(fakeRexHost(rex), async () => expect(await new RexAdapter().detect()).toBe(true));
    await runWithHostEnv(fakeRexHost(rex, { REX_BLOCK: undefined }), async () => {
      expect(await new RexAdapter().detect()).toBe(false);
      expect(new RexAdapter().hasIdentity()).toBe(false);
    });
    await runWithHostEnv(fakeRexHost(rex, { REX_BLOCK: "block:gone" }), async () => expect(await new RexAdapter().detect()).toBe(false));
    rex.outage = "unreachable";
    await runWithHostEnv(fakeRexHost(rex), async () => expect(await new RexAdapter().detect()).toBe(false));
  });

  it("is not a direct carrier inside another multiplexer", async () => {
    const rex = new FakeRex();
    await runWithHostEnv(fakeRexHost(rex), async () => expect(new RexAdapter().isDirectCarrier()).toBe(true));
    await runWithHostEnv(fakeRexHost(rex, { TMUX: "/tmp/synthetic" }), async () => expect(new RexAdapter().isDirectCarrier()).toBe(false));
  });

  it("prepares the first Worker right of the leader without running anything", async () => {
    const rex = new FakeRex();
    await runWithHostEnv(fakeRexHost(rex), async () => {
      const id = await new RexAdapter().prepareSpawn(spawn(rex));
      const block = rex.blocks.get(id)!;
      expect(block).toMatchObject({ label: "worker-a", cwd: "/synthetic/repo", foreground: "shell", lines: [] });
      expect(block.env).toEqual({ PI_TEAM_NAME: "team-a", HTTPS_PROXY: "http://proxy.invalid" });
      const split = rex.calls.find(call => call[3] === "split")!;
      expect(split).toEqual(expect.arrayContaining(["--split=right", "--ratio", "40", "--focus=false"]));
      expect(rex.rects().get(rex.leader)![2]).toBeCloseTo(0.6);
    });
  });

  it("closes a split that lands after the preparation budget", async () => {
    const rex = new FakeRex();
    const host = fakeRexHost(rex);
    const slow = { ...host, exec: { ...host.exec, run: (command: string, args: readonly string[], options: { timeoutMs: number }) => {
      if (args[3] === "split") host.advance(60_000);
      return host.exec.run(command, args, options);
    } } };
    await runWithHostEnv(slow, async () => {
      await expect(new RexAdapter().prepareSpawn(spawn(rex), host.clock.now() + 9000)).rejects.toThrow("rex_preparation_budget_expired");
    });
    expect(rex.calls.some(call => call[3] === "split")).toBe(true);
    expect([...rex.blocks.keys()]).toEqual([rex.leader]);
  });

  it("stacks linear Workers below the last Worker and refuses past the limit", async () => {
    const rex = new FakeRex();
    await runWithHostEnv(fakeRexHost(rex), async () => {
      const adapter = new RexAdapter();
      const first = await adapter.prepareSpawn(spawn(rex));
      const second = await adapter.prepareSpawn(spawn(rex, [first], undefined, "worker-b"));
      expect(rex.calls.at(-1)).toEqual(expect.arrayContaining(["split", "-b", first, "--split=below", "--ratio", "50"]));
      expect(rex.rects().get(second)).toEqual([0.6, 0.5, expect.closeTo(0.4), 0.5]);
      await expect(adapter.prepareSpawn(spawn(rex, [first, second], { leader_share: 0.6, worker_tiling: "linear", worker_limit: 2 })))
        .rejects.toThrow(/Worker limit 2/);
      await expect(adapter.prepareSpawn(spawn(rex, [first, first]))).rejects.toThrow(/distinct/);
    });
  });

  it("splits the largest viable Worker under adaptive tiling", async () => {
    const rex = new FakeRex();
    await runWithHostEnv(fakeRexHost(rex), async () => {
      const adapter = new RexAdapter();
      const adaptive: TeamPaneLayout = { leader_share: 0.5, worker_tiling: "adaptive" };
      const first = await adapter.prepareSpawn(spawn(rex, [], adaptive));
      // 100x50 Worker: width/2 = 50 >= height 50, so split right.
      await adapter.prepareSpawn(spawn(rex, [first], adaptive, "worker-b"));
      expect(rex.calls.at(-1)).toEqual(expect.arrayContaining(["-b", first, "--split=right"]));
    });
  });

  it("starts Pi by typing into the prepared shell and proves start from Pi's program status", async () => {
    const rex = new FakeRex();
    await runWithHostEnv(fakeRexHost(rex), async () => {
      const adapter = new RexAdapter();
      const options = spawn(rex);
      const id = await adapter.prepareSpawn(options);
      expect(await adapter.startPrepared(id, options)).toEqual({ state: "started", fact: "pi_program_status:idle" });
      expect(rex.blocks.get(id)!.lines).toEqual(["'pi' '--session' '/synthetic/sessions/a.jsonl'"]);
      expect(await adapter.isAlive(id)).toBe(true);
      await adapter.kill(id);
      expect(await adapter.isAlive(id)).toBe(false);
    });
  });

  it("refuses a vanished block before typing, and reports unknown when Pi never reports", async () => {
    const rex = new FakeRex();
    await runWithHostEnv(fakeRexHost(rex), async () => {
      const adapter = new RexAdapter();
      const options = spawn(rex);
      expect(await adapter.startPrepared("block:gone", options)).toEqual({ state: "refused", fact: "block_not_found:block:gone" });
      const busy = await adapter.prepareSpawn(options);
      rex.blocks.get(busy)!.foreground = "less";
      expect(await adapter.startPrepared(busy, options)).toMatchObject({ state: "refused", fact: expect.stringMatching(/^block_busy:/) });
      expect(rex.blocks.get(busy)!.lines).toEqual([]);
      rex.onLine = () => undefined;
      const silent = await adapter.prepareSpawn(spawn(rex, [busy], undefined, "worker-b"));
      expect(await adapter.startPrepared(silent, options)).toEqual({ state: "unknown", fact: "pi_program_status_timeout" });
    });
  });

  it("re-resolves a closed block through the Worker's Session descriptor before calling it gone", async () => {
    const rex = new FakeRex();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ptb-rex-resolve-"));
    fs.mkdirSync(path.join(dir, "hc-control"));
    const old = rex.addBlock(rex.leader, "right");
    const moved = rex.addBlock(rex.leader, "below");
    rex.answer(["-S", FAKE_SERVER, "--autostart=false", "block", "close", old]);
    const write = (target: string, server = FAKE_SERVER) => fs.writeFileSync(path.join(dir, "hc-control", "s.json"),
      JSON.stringify({ schema: "hc-control/1", sessionFile: "/synthetic/s.jsonl", carrierTargets: [{ carrier: "rex", target, server }] }));
    try {
      await runWithHostEnv(fakeRexHost(rex, { PI_CODING_AGENT_DIR: dir }), async () => {
        const adapter = new RexAdapter();
        expect(await adapter.resolveTarget(rex.leader, "/synthetic/s.jsonl")).toBe(rex.leader);
        expect(await adapter.resolveTarget(old, "/synthetic/s.jsonl")).toBeNull();
        write(moved);
        expect(await adapter.resolveTarget(old, "/synthetic/s.jsonl")).toBe(moved);
        expect(await adapter.resolveTarget(old, "/synthetic/other.jsonl")).toBeNull();
        write(moved, "unix:///other.sock");
        expect(await adapter.resolveTarget(old, "/synthetic/s.jsonl")).toBeNull();
        write(moved);
        rex.outage = "unreachable";
        await expect(adapter.resolveTarget(old, "/synthetic/s.jsonl")).rejects.toThrow();
      });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("ignores another program's status", async () => {
    const rex = new FakeRex();
    rex.onLine = block => { block.foreground = "other"; block.status = { app: "other", state: "working" }; };
    await runWithHostEnv(fakeRexHost(rex), async () => {
      const adapter = new RexAdapter();
      const options = spawn(rex);
      const id = await adapter.prepareSpawn(options);
      expect(await adapter.startPrepared(id, options)).toEqual({ state: "unknown", fact: "pi_program_status_timeout" });
    });
  });
});
