/**
 * Rex carrier client for Pi Team Bright.
 *
 * Purpose: the one place PTB calls the Superlogical Rex `rex` CLI. It mirrors the
 * AmPi carrier seam vocabulary (apps/ampi/src/pi/carrier.cjs in HyperCarrier):
 * target, process, programStatus, resume, create, label, close, runLine, with
 * typed CarrierError codes. PTB is its own package, so it mirrors the shapes
 * instead of importing them.
 *
 * Rules: every call names the server with `-S` and passes `--autostart=false`,
 * so a missing server is `unreachable`, never a silently started or different
 * server. The binary is REX_BIN, else REX_BIN_DIR/rex, else the macOS app
 * bundle, else `rex` on PATH.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostEnv, type ExecOutcome } from "../env/host-env";

export type CarrierErrorCode = "unreachable" | "not_found" | "busy" | "refused" | "unknown";

export class CarrierError extends Error {
  constructor(readonly code: CarrierErrorCode, message: string, readonly detail?: unknown) {
    super(message);
    this.name = "CarrierError";
  }
}

export function isCarrierError(error: unknown, code?: CarrierErrorCode): error is CarrierError {
  return error instanceof CarrierError && (code === undefined || error.code === code);
}

export type ProgramState = "idle" | "working" | "done" | "blocked" | "error";
export interface Rect { x: number; y: number; width: number; height: number }
export interface TargetInfo { id: string; group: string | null; window: string | null; label: string | null; exists: boolean }
export interface ForegroundProcess { pid: number; name: string; argv0: string | null; cwd: string | null }
export interface ProcessInfo { shellPid: number | null; foreground: ForegroundProcess | null; shellOwnsForeground: boolean }
export interface ProgramStatus { app: string | null; state: ProgramState; kind?: string; msg?: string; since?: number }
/**
 * One program resume record (OSC 7577). Rex gives `command` as an argv array
 * that begins with the program; `owner` is the process that reported it.
 */
export interface ResumeRecord { argv: string[]; program: string | null; ownerPid: number | null; chosen: boolean }
export interface WindowLayout { group: string; window: string; targets: Array<{ id: string; label: string; rect: Rect | null }> }
export interface CreateOptions {
  beside: string;
  direction?: "right" | "down" | "left" | "up";
  /** The new target's share of the split, 0 < ratio < 1. PTB extension of the AmPi seam. */
  ratio?: number;
  cwd?: string;
  env?: Record<string, string>;
  label?: string;
  focus?: boolean;
  command?: readonly string[];
}

const PROGRAM_STATES: readonly ProgramState[] = ["idle", "working", "done", "blocked", "error"];
const SHELLS = new Set(["zsh", "bash", "sh", "dash", "fish", "ksh", "tcsh", "csh", "nu", "elvish", "xonsh"]);
/**
 * Reads: a timeout maps to unknown, which proves nothing and starts no action.
 * Measured `rex whoami` at 0.13-0.34 s under load average 44, so 2 s is ample.
 */
const DEFAULT_TIMEOUT_MS = 2000;
/**
 * Actuations (split, send, rename, close): a timeout leaves the effect unknown,
 * the costliest outcome. Wait past rex's own 10 s request limit, so rex ends
 * the request and reports instead of being killed mid-flight.
 */
export const REX_ACTUATION_TIMEOUT_MS = 12_000;
const MAC_BUNDLE_REX = path.join("Library", "Application Support", "com.superlogical.rex", "RexServer",
  "Versions", "Current", "Rex Server.app", "Contents", "MacOS", "rex");

function isExecutableFile(file: string): boolean {
  try { return fs.statSync(file).isFile() && (fs.accessSync(file, fs.constants.X_OK), true); } catch { return false; }
}

/**
 * Locate the rex binary as an absolute executable path, or null. Never a bare
 * `rex`: a relative or later PATH entry could name another program, and the
 * caller passes it a server address and Worker env. An explicit REX_BIN is
 * used only when it is absolute; a searched candidate must be an executable
 * file. Follows AmPi findRexBin.
 */
export function locateRexBinary(env: Record<string, string | undefined> = hostEnv().process.env): string | null {
  const named = env.REX_BIN?.trim();
  // An explicit path is the operator's choice; a wrong one fails at spawn as unreachable.
  if (named) return path.isAbsolute(named) ? named : null;
  const candidates: string[] = [];
  if (env.REX_BIN_DIR?.trim()) candidates.push(path.join(env.REX_BIN_DIR.trim(), "rex"));
  for (const dir of (env.PATH ?? "").split(path.delimiter)) if (dir) candidates.push(path.join(dir, "rex"));
  candidates.push(path.join(env.HOME || os.homedir(), MAC_BUNDLE_REX), "/usr/bin/rex", "/usr/local/bin/rex", "/opt/homebrew/bin/rex");
  return candidates.find(file => path.isAbsolute(file) && isExecutableFile(file)) ?? null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string | null => typeof value === "string" && value ? value : null;

function isShell(process: Record<string, unknown> | undefined): boolean {
  if (!process) return false;
  const argv0 = str(process.argv0);
  if (argv0?.startsWith("-")) return true;
  const name = str(process.name) ?? path.basename(str(process.path) ?? "");
  return SHELLS.has(name);
}

/** Map one CLI outcome to a typed carrier error, or return stdout. */
function readOutcome(outcome: ExecOutcome, what: string): string {
  if (outcome.kind === "spawn_failed") throw new CarrierError("unreachable", `rex CLI could not start for ${what}: ${outcome.code}`, outcome);
  if (outcome.kind === "timeout") throw new CarrierError("unknown", `rex ${what} timed out after ${outcome.afterMs} ms; the effect is unknown`, outcome);
  if (outcome.kind === "aborted") throw new CarrierError("unknown", `rex ${what} was aborted; the effect is unknown`, outcome);
  if (outcome.status === 0) return outcome.stdout;
  const stderr = outcome.stderr.trim();
  if (outcome.status === 3 || / not found\b/.test(stderr)) throw new CarrierError("not_found", `rex ${what}: ${stderr || "not found"}`, outcome);
  if (outcome.status === 4 || /connecting to Rex server|no Rex server/i.test(stderr)) throw new CarrierError("unreachable", `rex ${what}: ${stderr || "server unreachable"}`, outcome);
  if (outcome.status === 2) throw new CarrierError("refused", `rex ${what} refused: ${stderr || "bad command line"}`, outcome);
  throw new CarrierError("unknown", `rex ${what} exited ${outcome.status}: ${stderr}`, outcome);
}

function parseJson(stdout: string, what: string): Record<string, unknown> {
  try {
    const value = JSON.parse(stdout);
    if (isRecord(value)) return value;
  } catch { /* Fall through to the typed error. */ }
  throw new CarrierError("unknown", `rex ${what} returned malformed JSON`, stdout.slice(0, 200));
}

/** Collect tiled leaf targets with their fractional rects from a Rex layout tree. */
function collectLeaves(node: unknown, out: Array<{ id: string; rect: [number, number, number, number] }>): void {
  if (!isRecord(node)) return;
  const rect = Array.isArray(node.rect) && node.rect.length === 4 && node.rect.every(n => typeof n === "number")
    ? node.rect as [number, number, number, number] : undefined;
  if (typeof node.block_id === "string" && rect) out.push({ id: node.block_id, rect });
  if (isRecord(node.split)) {
    collectLeaves(node.split.before, out);
    collectLeaves(node.split.after, out);
  }
}

export interface RexCarrierOptions {
  /** Server address or host label passed to `-S`. Default: REX_SERVER. */
  server?: string;
  binary?: string;
}

export class RexCarrier {
  readonly server: string;
  readonly binary: string;

  constructor(options: RexCarrierOptions = {}) {
    const env = hostEnv().process.env;
    const server = options.server ?? env.REX_SERVER?.trim();
    if (!server) throw new CarrierError("unreachable", "REX_SERVER is not set; refusing to address an implicit Rex server.");
    this.server = server;
    const binary = options.binary ?? locateRexBinary(env);
    if (!binary) throw new CarrierError("unreachable", "rex binary not found; set REX_BIN to its absolute path.");
    this.binary = binary;
  }

  private async call(args: string[], what: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<string> {
    const outcome = await hostEnv().exec.run(this.binary, ["-S", this.server, "--autostart=false", ...args], { timeoutMs });
    return readOutcome(outcome, what);
  }

  private async json(args: string[], what: string, timeoutMs?: number): Promise<Record<string, unknown>> {
    return parseJson(await this.call(args, what, timeoutMs), what);
  }

  async identity(): Promise<{ carrier: "rex"; server: string; version: string; apiRevision: number | null }> {
    const who = await this.json(["whoami", "--json"], "whoami");
    return { carrier: "rex", server: this.server, version: str(who.rex_version) ?? "unknown",
      apiRevision: typeof who.api_revision === "number" ? who.api_revision : null };
  }

  /** An unknown id resolves exists:false; an unreachable server rejects. */
  async target(id: string): Promise<TargetInfo> {
    try {
      const reply = await this.json(["block", "inspect", id, "--json"], `block inspect ${id}`);
      const block = isRecord(reply.block) ? reply.block : {};
      if (block.block_id !== id) throw new CarrierError("unknown", `rex block inspect did not return exact block ${id}`, reply);
      return { id, group: str(reply.session_id), window: str(block.window_id), label: str(block.label), exists: true };
    } catch (error) {
      if (isCarrierError(error, "not_found")) return { id, group: null, window: null, label: null, exists: false };
      throw error;
    }
  }

  async process(id: string): Promise<ProcessInfo> {
    const reply = await this.json(["block", "call", "-b", id, "process"], `process ${id}`);
    const child = isRecord(reply.child) ? reply.child : undefined;
    const fg = isRecord(reply.foreground) ? reply.foreground : undefined;
    const foreground = fg && typeof fg.pid === "number"
      ? { pid: fg.pid, name: str(fg.name) ?? "", argv0: str(fg.argv0), cwd: str(fg.cwd) } : null;
    const shellOwnsForeground = isShell(fg);
    const shellPid = isShell(child) && typeof child?.pid === "number" ? child.pid
      : shellOwnsForeground && foreground ? foreground.pid : null;
    return { shellPid, foreground, shellOwnsForeground };
  }

  /** The top program status record (OSC 7501), or null when the program reports none. */
  async programStatus(id: string): Promise<ProgramStatus | null> {
    const reply = await this.json(["block", "call", "-b", id, "program_status"], `program_status ${id}`);
    const records = Array.isArray(reply.records) ? reply.records.filter(isRecord) : [];
    const top = records.find(record => !str(record.id)) ?? records[0];
    if (!top || !PROGRAM_STATES.includes(top.state as ProgramState)) return null;
    const since = typeof top.since === "number" ? top.since : typeof top.updated_at === "string" ? Date.parse(top.updated_at) : undefined;
    // effective_app names the program for a child record that inherits its parent's app.
    return { app: str(top.effective_app) ?? str(top.app), state: top.state as ProgramState,
      ...(str(top.kind) ? { kind: str(top.kind)! } : {}), ...(str(top.msg) ? { msg: str(top.msg)! } : {}),
      ...(since !== undefined && Number.isFinite(since) ? { since } : {}) };
  }

  /**
   * The program resume records (OSC 7577); Pi reports one once its Session has
   * a file. A record whose command is not a non-empty string array is skipped.
   */
  async resumeRecords(id: string): Promise<ResumeRecord[]> {
    const reply = await this.json(["block", "call", "-b", id, "program_resume_records"], `program_resume_records ${id}`);
    const records = Array.isArray(reply.records) ? reply.records.filter(isRecord) : [];
    return records.flatMap(record => {
      const argv = record.command;
      if (!Array.isArray(argv) || !argv.length || !argv.every(arg => typeof arg === "string")) return [];
      const owner = isRecord(record.owner) ? record.owner : undefined;
      return [{ argv: argv as string[], program: str(record.program),
        ownerPid: typeof owner?.pid === "number" ? owner.pid : null, chosen: record.chosen === true }];
    });
  }

  /**
   * The tiled layout of the window that holds `id`, in cells. Rex reports
   * fractional rects; the target's own size converts them.
   */
  async windowLayout(id: string): Promise<WindowLayout> {
    const target = await this.target(id);
    if (!target.exists) throw new CarrierError("not_found", `Rex block ${id} does not exist.`);
    if (!target.group || !target.window) throw new CarrierError("refused", `Rex block ${id} is not placed in a window.`);
    const [session, size] = await Promise.all([
      this.json(["session", "inspect", target.group, "--json"], `session inspect ${target.group}`),
      this.json(["block", "call", "-b", id, "size"], `size ${id}`),
    ]);
    const windows = Array.isArray(session.windows) ? session.windows.filter(isRecord) : [];
    const window = windows.find(candidate => candidate.window_id === target.window);
    if (!window) throw new CarrierError("unknown", `Rex session ${target.group} does not list window ${target.window}.`);
    const layers = Array.isArray(window.layers) ? window.layers.filter(isRecord) : [];
    const leaves: Array<{ id: string; rect: [number, number, number, number] }> = [];
    const labels = new Map<string, string>();
    for (const layer of layers) {
      if (layer.kind !== "tiled") continue;
      collectLeaves(layer.layout, leaves);
      for (const block of Array.isArray(layer.blocks) ? layer.blocks.filter(isRecord) : []) {
        if (typeof block.block_id === "string") labels.set(block.block_id, str(block.label) ?? "");
      }
    }
    const own = leaves.find(leaf => leaf.id === id);
    const columns = typeof size.columns === "number" ? size.columns : 0;
    const rows = typeof size.rows === "number" ? size.rows : 0;
    if (!own || own.rect[2] <= 0 || own.rect[3] <= 0 || columns <= 0 || rows <= 0) {
      throw new CarrierError("unknown", `Rex block ${id} has no usable tiled geometry.`);
    }
    // Window size in cells, derived from this block's size and its fraction of the window.
    const windowColumns = Math.round(columns / own.rect[2]);
    const windowRows = Math.round(rows / own.rect[3]);
    const cells = ([x, y, w, h]: [number, number, number, number]): Rect => ({
      x: Math.round(x * windowColumns), y: Math.round(y * windowRows),
      width: Math.round(w * windowColumns), height: Math.round(h * windowRows),
    });
    return { group: target.group, window: target.window,
      targets: leaves.map(leaf => ({ id: leaf.id, label: labels.get(leaf.id) ?? "", rect: cells(leaf.rect) })) };
  }

  /** Split `beside`; returns the new target id. The new target runs a login shell unless `command` is given. */
  async create(options: CreateOptions): Promise<string> {
    const direction = { right: "right", down: "below", left: "left", up: "above" }[options.direction ?? "right"];
    const args = ["split", "-b", options.beside, `--split=${direction}`, `--focus=${options.focus === true}`, "--json"];
    if (options.ratio !== undefined) {
      if (!(options.ratio > 0 && options.ratio < 1)) throw new CarrierError("refused", `Split ratio ${options.ratio} is outside (0, 1).`);
      args.push("--ratio", String(Math.min(99, Math.max(1, Math.round(options.ratio * 100)))));
    }
    if (options.cwd) args.push("-c", options.cwd);
    if (options.label) args.push("--label", options.label);
    for (const [key, value] of Object.entries(options.env ?? {})) args.push("--env", `${key}=${value}`);
    if (options.command?.length) args.push("--", ...options.command);
    const reply = await this.json(args, `split ${options.beside}`, REX_ACTUATION_TIMEOUT_MS);
    const ids = Array.isArray(reply.block_ids) ? reply.block_ids : [];
    if (typeof ids[0] !== "string" || !ids[0]) throw new CarrierError("unknown", "rex split did not return block_ids[0]", reply);
    return ids[0];
  }

  async label(id: string, text: string): Promise<void> {
    await this.call(["block", "rename", id, text], `block rename ${id}`, REX_ACTUATION_TIMEOUT_MS);
  }

  /** Idempotent: an already closed target resolves. */
  async close(id: string): Promise<void> {
    try { await this.call(["block", "close", id], `block close ${id}`, REX_ACTUATION_TIMEOUT_MS); }
    catch (error) { if (!isCarrierError(error, "not_found")) throw error; }
  }

  async type(id: string, text: string): Promise<void> {
    await this.call(["send", "-b", id, "--", text], `send ${id}`, REX_ACTUATION_TIMEOUT_MS);
  }

  async keys(id: string, names: readonly string[]): Promise<void> {
    await this.call(["send-key", "-b", id, ...names], `send-key ${id}`, REX_ACTUATION_TIMEOUT_MS);
  }

  /** Type a command line into the target's shell and press enter. Refuses with `busy` unless the shell owns the foreground. */
  async runLine(id: string, commandLine: string): Promise<void> {
    if (/[\r\n]/.test(commandLine)) throw new CarrierError("refused", "A command line must not contain a newline.");
    const process = await this.process(id);
    if (!process.shellOwnsForeground) {
      throw new CarrierError("busy", `Rex block ${id} foreground is ${process.foreground?.name ?? "unknown"}, not its shell.`, process);
    }
    await this.type(id, commandLine);
    await this.keys(id, ["enter"]);
  }
}
