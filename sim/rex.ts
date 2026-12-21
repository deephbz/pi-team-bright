/**
 * Rex carrier fake for the simulator: the `rex` CLI subset Pi Team Bright uses,
 * on top of the simulated process table.
 *
 * A block owns a shell process. A Pi command line typed into the shell and
 * entered with `send-key enter` starts the agent process and calls `onStart`.
 * Pi's own reports are modeled as the block's program status (OSC 7501) and
 * resume record (OSC 7577). No subprocess is ever launched.
 */
import path from "node:path";
import type { ExecResult } from "../src/env/host-env";
import { ProcessTable } from "./process-table";

import { assumptionEvidence, type AssumptionId, type FakeEvidence } from "./assumptions";
export type { AssumptionId, FakeEvidence } from "./assumptions";

export const SIM_REX_SERVER = "unix:///synthetic/rex/server.sock";
const SESSION = "session:sim";
const WINDOW = "window:sim";
const CELLS = { columns: 240, rows: 80 };

export interface Pane {
  id: string; shellPid: number; agentPid?: number; agentBirthToken?: string; agentBootId?: string; name?: string;
  state: "idle" | "working" | "blocked" | "done" | "unknown";
  sessionFile?: string;
  env: Record<string, string>; rect: { x: number; y: number; width: number; height: number };
  typed?: string;
}

/** Split a line of POSIX single-quoted or bare words. */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let word = "", inWord = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) throw new Error("unterminated quote");
      word += line.slice(i + 1, end); i = end; inWord = true;
    } else if (c === "\\" && i + 1 < line.length) { word += line[++i]; inWord = true; }
    else if (c === " ") { if (inWord) words.push(word); word = ""; inWord = false; }
    else { word += c; inWord = true; }
  }
  if (inWord) words.push(word);
  return words;
}

/** Wire-level fake only. Assumptions are advisory until the probe lane validates them. */
export class RexFake {
  readonly panes = new Map<string, Pane>();
  readonly evidence: FakeEvidence[] = [];
  available = true;
  private sequence = 0;
  onStart?: (pane: Pane, argv: string[]) => void;
  onPane?: (kind: "pane.create" | "pane.close", pane: Pane) => void;

  constructor(readonly processes: ProcessTable, private readonly stopProcess = (pid: number) => processes.kill(pid)) {}
  private cite(assumption: AssumptionId, behavior: string, unprobedScope?: string): void { this.evidence.push(assumptionEvidence(assumption, behavior, unprobedScope)); }

  spawn(id = `pane-${++this.sequence}`, env: Record<string, string> = {}): Pane {
    this.cite("A1", "a new block runs a shell and no Pi before the managed start");
    if (this.panes.has(id)) throw new Error(`Pane already exists: ${id}`);
    const shell = this.processes.spawn(`shell:${id}`, { command: "shell", identity: { processKind: "shell" } });
    const pane: Pane = { id, shellPid: shell.pid, state: "unknown", env, rect: { x: 0, y: 0, width: CELLS.columns, height: CELLS.rows } };
    this.panes.set(id, pane);
    this.onPane?.("pane.create", pane);
    return pane;
  }
  start(paneId: string, name: string, argv: string[] = []): Pane {
    this.cite("A6", "start fails for a closed block");
    const pane = this.panes.get(paneId);
    if (!pane) throw new Error("block_not_found");
    if (this.agentLive(pane)) throw new Error("block_busy");
    const actorName = pane.env.PI_AGENT_NAME || name;
    const actor = pane.env.PI_TEAM_NAME ? `${pane.env.PI_TEAM_NAME}/${actorName}` : actorName;
    const membershipId = pane.env.PI_TEAM_MEMBERSHIP_ID;
    const process = this.processes.spawn(actor, { parentPid: pane.shellPid,
      identity: membershipId ? { processKind: "worker_pi", membershipId } : { processKind: "other" },
    });
    pane.agentPid = process.pid;
    pane.agentBirthToken = process.osBirthToken;
    pane.agentBootId = process.bootId;
    pane.name = name;
    pane.state = "idle";
    this.onStart?.(pane, argv);
    return pane;
  }
  close(id: string): void {
    this.cite("A2", "block close kills its shell and agent", "A2 probes Pi exit, not block-close process-tree semantics");
    const pane = this.panes.get(id);
    if (!pane) return;
    if (this.agentLive(pane)) this.stopProcess(pane.agentPid!);
    if (this.processes.exists(pane.shellPid)) this.stopProcess(pane.shellPid);
    this.panes.delete(id);
    this.onPane?.("pane.close", pane);
  }
  /** Blocks whose Pi currently reports a program status. */
  list(): Array<{ block_id: string; label?: string; status: string }> {
    return [...this.panes.values()].filter(p => this.agentLive(p)).map(p => ({ block_id: p.id, label: p.name, status: p.state }));
  }
  agentLive(pane: Pane): boolean {
    const process = pane.agentPid === undefined ? undefined : this.processes.current(pane.agentPid);
    return !!process && process.osBirthToken === pane.agentBirthToken && process.bootId === pane.agentBootId;
  }
  private leaf(p: Pane) {
    return { block_id: p.id, rect: [p.rect.x / CELLS.columns, p.rect.y / CELLS.rows, p.rect.width / CELLS.columns, p.rect.height / CELLS.rows] };
  }
  private layout(): Record<string, unknown> {
    const leaves = [...this.panes.values()].map(p => this.leaf(p));
    if (!leaves.length) return {};
    let tree: Record<string, unknown> = leaves[leaves.length - 1]!;
    for (const before of leaves.slice(0, -1).reverse()) tree = { split: { direction: "horizontal", ratio: 0.5, before, after: tree } };
    return tree;
  }
  run(args: readonly string[]): ExecResult {
    const fail = (status: number, stderr: string): ExecResult => ({ status, stdout: "", stderr });
    if (!this.available) return fail(4, "error: connecting to Rex server: unavailable");
    if (args[0] !== "-S" || args[2] !== "--autostart=false") return fail(2, "error: expected -S SERVER --autostart=false");
    if (args[1] !== SIM_REX_SERVER) return fail(4, "error: connecting to Rex server: unknown server");
    const rest = args.slice(3);
    const flag = (name: string) => { const index = rest.indexOf(name); return index < 0 ? undefined : rest[index + 1]; };
    const ok = (result?: unknown): ExecResult => ({ stdout: result === undefined ? "" : JSON.stringify(result), stderr: "", status: 0 });
    const missing = (id: string | undefined) => fail(3, `error: block ${id} not found`);
    const [verb, sub] = rest;
    switch (verb === "block" || verb === "session" ? `${verb} ${sub}` : verb) {
      case "whoami": return ok({ rex_version: "0.0.0-sim", api_revision: 31 });
      case "block inspect": {
        this.cite("A2", "shell block remains queryable after agent exit");
        const pane = this.panes.get(rest[2]!);
        return pane ? ok({ session_id: SESSION, block: { block_id: pane.id, label: pane.name ?? "", window_id: WINDOW, placement: "tiled" } }) : missing(rest[2]);
      }
      case "session inspect": {
        this.cite("A6", "split geometry is visible at the block boundary", "No block geometry probe");
        if (rest[2] !== SESSION) return fail(3, "error: session not found");
        return ok({ session_id: SESSION, windows: [{ window_id: WINDOW, layers: [{ kind: "tiled", layout: this.layout(),
          blocks: [...this.panes.values()].map(p => ({ block_id: p.id, label: p.name ?? "" })) }] }] });
      }
      case "block call": {
        const pane = this.panes.get(flag("-b") ?? "");
        if (!pane) return missing(flag("-b"));
        const live = this.agentLive(pane);
        switch (rest[4]) {
          case "process": {
            this.cite("A2", "process-info distinguishes shell and Pi child");
            const foreground = this.processes.current(live ? pane.agentPid! : pane.shellPid)!;
            return ok({ child: { pid: pane.shellPid, name: "login" }, foreground: live
              ? { pid: foreground.pid, name: "node", argv0: "pi" } : { pid: foreground.pid, name: "zsh", argv0: "-zsh" } });
          }
          case "program_status":
            this.cite("A1", "program status is absent for shell-only blocks");
            this.cite("A2", "program status disappears after Pi exit while the shell remains");
            this.cite("A8", "program status carries an app=pi record while Pi runs");
            return ok({ records: live ? [{ app: "pi", effective_app: "pi", state: pane.state, updated_at: "2026-01-01T00:00:00Z" }] : [] });
          case "program_resume_records":
            this.cite("A8", "a resume record names the Pi Session", "The probe saw no resume record before the first turn; the fake reports it from the start");
            // The Rex API shape: command is an argv array; owner is the Pi process that reported it.
            return ok({ records: live && pane.sessionFile ? [{ owner: { pid: pane.agentPid!, name: "node" }, program: "pi",
              reported_at: "2026-01-01T00:00:00Z", command: ["pi", "--session", pane.sessionFile] }] : [] });
          case "size": return ok({ columns: pane.rect.width, rows: pane.rect.height, owner: null });
          default: return fail(2, `error: unknown method ${rest[4]}`);
        }
      }
      case "split": {
        const pane = this.panes.get(flag("-b") ?? "");
        if (!pane) return missing(flag("-b"));
        const env: Record<string, string> = {};
        rest.forEach((arg, i) => { if (arg === "--env") { const pair = rest[i + 1]!; const at = pair.indexOf("="); env[pair.slice(0, at)] = pair.slice(at + 1); } });
        const child = this.spawn(undefined, env);
        child.name = flag("--label");
        const share = Number(flag("--ratio") ?? "50") / 100;
        const below = rest.includes("--split=below") || rest.includes("--split=down");
        const axis = below ? "height" : "width";
        const coordinate = below ? "y" : "x";
        child.rect = { ...pane.rect };
        pane.rect[axis] = Math.floor(pane.rect[axis] * (1 - share));
        child.rect[coordinate] += pane.rect[axis];
        child.rect[axis] -= pane.rect[axis];
        return ok({ anchor_id: pane.id, block_ids: [child.id], split_ids: [`split:${this.sequence}`], revision: this.sequence });
      }
      case "block rename": {
        this.cite("A6", "a block label does not start an agent", "No relabel probe");
        const pane = this.panes.get(rest[2]!);
        if (!pane) return missing(rest[2]);
        pane.name = rest[3];
        return ok();
      }
      case "block close": {
        if (!this.panes.has(rest[2]!)) return missing(rest[2]);
        this.close(rest[2]!);
        return ok();
      }
      case "send": {
        const pane = this.panes.get(flag("-b") ?? "");
        if (!pane) return missing(flag("-b"));
        pane.typed = (pane.typed ?? "") + rest.slice(rest.indexOf("--") + 1).join(" ");
        return ok();
      }
      case "send-key": {
        const pane = this.panes.get(flag("-b") ?? "");
        if (!pane) return missing(flag("-b"));
        if (!rest.includes("enter")) return ok();
        const line = pane.typed ?? "";
        pane.typed = "";
        const argv = shellWords(line);
        // The simulator models only Pi launches: an entered line in a shell-owned block starts the agent.
        if (argv.length && !this.agentLive(pane)) this.start(pane.id, pane.name ?? "", argv);
        return ok();
      }
      default: throw new Error(`Unmodeled Rex command: ${rest.join(" ")}`);
    }
  }
}

/** No subprocess is ever launched. Unknown commands fail rather than returning success. */
export class ExecRouter {
  readonly calls: Array<{ command: string; args: string[]; result: ExecResult }> = [];
  readonly failures: Error[] = [];
  private readonly routes = new Map<string, (args: readonly string[]) => ExecResult>();
  constructor(rex: RexFake) { this.routes.set("rex", args => rex.run(args)); }
  register(command: string, handler: (args: readonly string[]) => ExecResult): void { this.routes.set(command, handler); }
  runSync(command: string, args: readonly string[]): ExecResult {
    const route = this.routes.get(command) ?? this.routes.get(path.basename(command));
    try {
      if (!route) throw new Error(`Unmodeled exec: ${command}`);
      const result = route(args);
      this.calls.push({ command, args: [...args], result });
      return result;
    } catch (error) {
      this.failures.push(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }
}
