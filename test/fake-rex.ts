/**
 * Fake Rex: an in-memory model of the `rex` CLI subset Pi Team Bright uses.
 *
 * Purpose: unit tests for the Rex carrier, adapter, observation source and
 * Task graph pane host, without a Rex server. It answers argv the way Rex API
 * revision 31 does: exit 3 for a missing block, exit 4 for another server,
 * JSON on stdout. All IDs are synthetic.
 *
 * Model: one session with one window; a binary tiling tree with fractional
 * rects; per-block foreground (shell or program), program status (OSC 7501)
 * and resume record (OSC 7577). `onLine` decides what an entered command
 * line starts; by default a line that starts `'pi'` makes Pi report idle.
 */
import { nodeHostEnv, type ExecOutcome, type ExecResult, type HostEnv } from "../src/env/host-env";

export const FAKE_SERVER = "unix:///synthetic/rex/server.sock";
export const FAKE_SESSION = "session:00000000-0000-4000-8000-000000000001";
export const FAKE_WINDOW = "window:00000000-0000-4000-8000-000000000002";

type Node = { block: string } | { direction: "right" | "below"; ratio: number; before: Node; after: Node };
export interface FakeBlock {
  id: string;
  label: string;
  cwd?: string;
  env: Record<string, string>;
  foreground: "shell" | string;
  status: Record<string, unknown> | null;
  resume: Record<string, unknown> | null;
  typed: string;
  lines: string[];
}

export class FakeRex {
  readonly blocks = new Map<string, FakeBlock>();
  readonly calls: string[][] = [];
  private tree: Node;
  private seq = 0;
  /** Window size in cells. */
  columns = 200;
  rows = 50;
  /** When set, every call fails this way. */
  outage?: "unreachable" | "spawn_failed" | "timeout";
  /** Fail only calls whose argv includes this word. */
  failWord?: { word: string; status: number; stderr: string };
  /** What an entered command line does in a block. */
  onLine: (block: FakeBlock, line: string) => void = (block, line) => {
    if (line.startsWith("'pi'") || line.startsWith("pi ")) {
      block.foreground = "pi";
      block.status = { app: "pi", state: "idle", updated_at: "2026-01-01T00:00:00Z" };
    }
  };

  constructor(readonly leader = this.newId()) {
    this.blocks.set(leader, this.block(leader, "leader"));
    this.tree = { block: leader };
  }

  newId(): string {
    this.seq += 1;
    return `block:00000000-0000-4000-8000-${String(this.seq).padStart(12, "0")}`;
  }

  private block(id: string, label: string): FakeBlock {
    return { id, label, env: {}, foreground: "shell", status: null, resume: null, typed: "", lines: [] };
  }

  /** Fractional rect of every leaf: [x, y, w, h]. */
  rects(): Map<string, [number, number, number, number]> {
    const out = new Map<string, [number, number, number, number]>();
    const walk = (node: Node, rect: [number, number, number, number]) => {
      if ("block" in node) { out.set(node.block, rect); return; }
      const [x, y, w, h] = rect;
      if (node.direction === "right") {
        const first = w * (1 - node.ratio);
        walk(node.before, [x, y, first, h]); walk(node.after, [x + first, y, w - first, h]);
      } else {
        const first = h * (1 - node.ratio);
        walk(node.before, [x, y, w, first]); walk(node.after, [x, y + first, w, h - first]);
      }
    };
    walk(this.tree, [0, 0, 1, 1]);
    return out;
  }

  private layout(node: Node): Record<string, unknown> {
    if ("block" in node) return { block_id: node.block, rect: this.rects().get(node.block) };
    return { split: { direction: node.direction === "right" ? "horizontal" : "vertical", ratio: 1 - node.ratio,
      before: this.layout(node.before), after: this.layout(node.after) } };
  }

  private replace(node: Node, id: string, next: Node): Node {
    if ("block" in node) return node.block === id ? next : node;
    return { ...node, before: this.replace(node.before, id, next), after: this.replace(node.after, id, next) };
  }

  private remove(node: Node, id: string): Node | undefined {
    if ("block" in node) return node.block === id ? undefined : node;
    const before = this.remove(node.before, id), after = this.remove(node.after, id);
    if (!before) return after;
    if (!after) return before;
    return { ...node, before, after };
  }

  /** The argv after `-S server --autostart=false`, answered synchronously. */
  answer(args: readonly string[]): ExecResult {
    this.calls.push([...args]);
    const ok = (value: unknown = undefined): ExecResult => ({ status: 0, stdout: value === undefined ? "" : JSON.stringify(value), stderr: "" });
    const fail = (status: number, stderr: string): ExecResult => ({ status, stdout: "", stderr });
    if (args[0] !== "-S" || args[2] !== "--autostart=false") return fail(2, "error: expected -S SERVER --autostart=false");
    if (args[1] !== FAKE_SERVER || this.outage === "unreachable") return fail(4, "error: connecting to Rex server: no such file");
    if (this.failWord && args.includes(this.failWord.word)) return fail(this.failWord.status, this.failWord.stderr);
    const rest = args.slice(3);
    const flag = (name: string) => { const at = rest.indexOf(name); return at >= 0 ? rest[at + 1] : undefined; };
    const missing = (id: string | undefined) => fail(3, `error: block ${id} not found`);
    const [verb, sub] = rest;
    if (verb === "whoami") return ok({ rex_version: "0.0.0-synthetic", api_revision: 31 });
    if (verb === "block" && sub === "inspect") {
      const block = this.blocks.get(rest[2]);
      return block ? ok({ session_id: FAKE_SESSION, block: { block_id: block.id, label: block.label, window_id: FAKE_WINDOW, placement: "tiled" } }) : missing(rest[2]);
    }
    if (verb === "session" && sub === "inspect") {
      if (rest[2] !== FAKE_SESSION) return fail(3, "error: session not found");
      return ok({ session_id: FAKE_SESSION, windows: [{ window_id: FAKE_WINDOW, layers: [{ kind: "tiled", layout: this.layout(this.tree),
        blocks: [...this.blocks.values()].map(block => ({ block_id: block.id, label: block.label })) }] }] });
    }
    if (verb === "block" && sub === "call") {
      const block = this.blocks.get(flag("-b") ?? "");
      if (!block) return missing(flag("-b"));
      const method = rest[4];
      if (method === "process") {
        const shell = { pid: 1000, name: "zsh", argv0: "-zsh", cwd: block.cwd ?? "/synthetic" };
        return ok({ child: { pid: 1000, name: "login" }, foreground: block.foreground === "shell" ? shell : { pid: 2000, name: block.foreground, argv0: block.foreground, cwd: block.cwd ?? "/synthetic" } });
      }
      if (method === "program_status") return ok({ records: block.status ? [block.status] : [] });
      if (method === "program_resume_records") return ok({ records: block.resume ? [block.resume] : [] });
      if (method === "size") {
        const rect = this.rects().get(block.id)!;
        return ok({ columns: Math.round(rect[2] * this.columns), rows: Math.round(rect[3] * this.rows), owner: null });
      }
      return fail(2, `error: unknown method ${method}`);
    }
    if (verb === "split") {
      const anchor = flag("-b");
      if (!anchor || !this.blocks.has(anchor)) return missing(anchor);
      const direction = rest.find(arg => arg.startsWith("--split="))?.slice("--split=".length);
      if (direction !== "right" && direction !== "below") return fail(2, `error: unsupported split ${direction}`);
      const ratio = Number(flag("--ratio") ?? 50) / 100;
      const id = this.newId();
      const created = this.block(id, flag("--label") ?? "");
      created.cwd = flag("-c");
      rest.forEach((arg, index) => {
        if (arg === "--env") { const [key, ...value] = rest[index + 1].split("="); created.env[key] = value.join("="); }
      });
      this.blocks.set(id, created);
      this.tree = this.replace(this.tree, anchor, { direction, ratio, before: { block: anchor }, after: { block: id } });
      return ok({ anchor_id: anchor, block_ids: [id], split_ids: [`split:${this.seq}`], revision: this.seq });
    }
    if (verb === "block" && sub === "rename") {
      const block = this.blocks.get(rest[2]);
      if (!block) return missing(rest[2]);
      block.label = rest[3];
      return ok();
    }
    if (verb === "block" && sub === "close") {
      if (!this.blocks.delete(rest[2])) return missing(rest[2]);
      this.tree = this.remove(this.tree, rest[2]) ?? { block: this.leader };
      return ok();
    }
    if (verb === "send") {
      const block = this.blocks.get(flag("-b") ?? "");
      if (!block) return missing(flag("-b"));
      block.typed += rest.slice(rest.indexOf("--") + 1).join(" ");
      return ok();
    }
    if (verb === "send-key") {
      const block = this.blocks.get(flag("-b") ?? "");
      if (!block) return missing(flag("-b"));
      if (rest.includes("enter")) {
        const line = block.typed;
        block.typed = "";
        block.lines.push(line);
        this.onLine(block, line);
      }
      return ok();
    }
    return fail(2, `error: unsupported fake rex command ${rest.join(" ")}`);
  }

  async run(_command: string, args: readonly string[]): Promise<ExecOutcome> {
    if (this.outage === "spawn_failed") return { kind: "spawn_failed", code: "ENOENT", message: "synthetic" };
    if (this.outage === "timeout") return { kind: "timeout", afterMs: 2000 };
    return { kind: "exited", ...this.answer(args) };
  }

  /** Split `beside` directly, for test setup. */
  addBlock(beside: string, direction: "right" | "below", ratio = 0.5, label = ""): string {
    const reply = this.answer(["-S", FAKE_SERVER, "--autostart=false", "split", "-b", beside, `--split=${direction}`, "--ratio", String(Math.round(ratio * 100)), "--label", label, "--json"]);
    return JSON.parse(reply.stdout).block_ids[0];
  }
}

/**
 * A HostEnv routed to the fake. The clock is virtual: a timer advances `now`
 * by its delay and fires on the next macrotask, so bounded waits run instantly.
 */
export function fakeRexHost(rex: FakeRex, env: Record<string, string | undefined> = {}): HostEnv & { advance(ms: number): void } {
  let now = 1_700_000_000_000;
  return {
    ...nodeHostEnv,
    process: { ...nodeHostEnv.process, env: { REX_BIN: "/synthetic/bin/rex", REX_SERVER: FAKE_SERVER, REX_BLOCK: rex.leader, ...env } },
    exec: { run: (command, args) => rex.run(command, args), runSync: (_command, args) => rex.answer(args) },
    clock: {
      ...nodeHostEnv.clock,
      now: () => now,
      setTimeout: (callback, ms) => setImmediate(() => { now += ms; callback(); }) as never,
    },
    advance(ms: number) { now += ms; },
  };
}
