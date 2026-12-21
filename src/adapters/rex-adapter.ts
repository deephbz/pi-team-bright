/**
 * Rex terminal adapter: a two-stage Team Worker lifecycle on Superlogical Rex.
 *
 * prepareSpawn splits a shell block beside the exact Team placement and returns
 * its block ID before anything runs, so the caller records the target first.
 * startPrepared types the Pi command line into that shell and proves start from
 * the program status Pi reports itself (OSC 7501, `app=pi`). Rex has no agent
 * registry; block IDs are stable across moves and restored restarts.
 */
import { hostEnv } from "../env/host-env";
import { RexCarrier, isCarrierError, type Rect } from "../carrier/rex-carrier";
import { shellQuote, spawnArgv, validateSpawnOptions, type SpawnOptions, type TerminalAdapter } from "../utils/terminal-adapter";
import { DEFAULT_TEAM_PANE_LAYOUT, type TeamPaneLayout } from "../utils/team-pane-layout";
import { planWorkerSplit } from "../utils/worker-tiling";
import { resolveRexTarget } from "../carrier/rex-descriptors";

const FORWARDED_ENV = /^(?:PI_[A-Z0-9_]+|HTTP_PROXY|HTTPS_PROXY|WSS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|wss_proxy|all_proxy|no_proxy)$/;
const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|AUTH|CRED|COOKIE/i;
const URL_USERINFO = /:\/\/[^/\s]*@/;

/**
 * The environment a Worker block may receive. It travels as `--env` arguments
 * on the rex command line, so only Pi and proxy settings pass, and never a
 * secret-named variable, a URL with userinfo, an empty value, or a value with
 * NUL. Same rule as AmPi remote-agent spawnEnv.
 */
export function forwardedWorkerEnv(source: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(Object.entries(source).flatMap(([key, value]) =>
    typeof value === "string" && value !== "" && !value.includes("\0")
      && FORWARDED_ENV.test(key) && !SECRET_NAME.test(key) && !URL_USERINFO.test(value)
      ? [[key, value] as const] : []));
}

const SHELL_READY_RETRY_MS = 50;
const SHELL_READY_TIMEOUT_MS = 5_000;
const PI_READY_POLL_MS = 250;
/** Bound for Pi's first program status after its command line was entered. */
export const REX_PI_READY_TIMEOUT_MS = 120_000;

type StartResult = { state: "started" | "refused" | "unknown"; fact: string };

function env(): Record<string, string | undefined> { return hostEnv().process.env; }
function currentRexBlock(): string | null { return env().REX_BLOCK?.trim() || null; }
const pause = (ms: number) => new Promise<void>(resolve => hostEnv().clock.setTimeout(resolve, ms));

export class RexAdapter implements TerminalAdapter {
  readonly name = "rex";

  constructor(private readonly carrierFactory: () => RexCarrier = () => new RexCarrier()) {}

  private carrier(): RexCarrier { return this.carrierFactory(); }

  currentTargetId(): string | null {
    return currentRexBlock();
  }

  /**
   * A Rex block is a direct carrier only when no other multiplexer identity is
   * present: the environment cannot say which carrier is inner.
   */
  isDirectCarrier(): boolean {
    const e = env();
    return !e.TMUX && !e.TMUX_PANE && !e.ZELLIJ;
  }

  /** Synchronous precondition for detect: this process names a Rex block and server. */
  hasIdentity(): boolean {
    return !!currentRexBlock() && !!env().REX_SERVER?.trim();
  }

  async detect(): Promise<boolean> {
    const block = currentRexBlock();
    if (!block || !this.hasIdentity()) return false;
    try { return (await this.carrier().target(block)).exists; } catch { return false; }
  }

  async renamePane(blockId: string, label: string): Promise<void> {
    await this.carrier().label(blockId, label);
  }

  async prepareSpawn(options: SpawnOptions, deadline = hostEnv().clock.now() + 9000): Promise<string> {
    if (!options.argv) throw new Error("Rex spawn requires structured argv; legacy command strings are unsupported.");
    if (!options.panePlacement) throw new Error("Rex Worker spawn requires exact Team pane placement.");
    validateSpawnOptions(options);
    const { leaderPaneId, workerPaneIds } = options.panePlacement;
    const layout: TeamPaneLayout = options.panePlacement.paneLayout ?? DEFAULT_TEAM_PANE_LAYOUT;
    // Capacity counts registered Workers even when their panes have closed.
    if (layout.worker_limit !== undefined && workerPaneIds.length >= layout.worker_limit) {
      throw new Error(`Rex Worker limit ${layout.worker_limit} has been reached; refusing another Worker pane.`);
    }
    if (!workerPaneIds.every(id => !!id && id !== leaderPaneId) || new Set(workerPaneIds).size !== workerPaneIds.length) {
      throw new Error("Rex Worker spawn requires distinct exact Team pane targets.");
    }
    if (hostEnv().clock.now() >= deadline) throw new Error("rex_preparation_budget_expired");
    const carrier = this.carrier();
    const window = await carrier.windowLayout(leaderPaneId);
    const rectOf = (id: string): Rect | undefined => window.targets.find(target => target.id === id)?.rect ?? undefined;
    const leaderRect = rectOf(leaderPaneId);
    if (!leaderRect) throw new Error(`Rex leader block ${leaderPaneId} has no tiled geometry; refusing Worker spawn.`);
    // A registered Worker that closed or moved to another window is not a split candidate.
    const workers = workerPaneIds.flatMap(id => { const rect = rectOf(id); return rect ? [{ id, rect }] : []; });
    const split = planWorkerSplit({ carrier: "Rex", leaderId: leaderPaneId, leaderRect, workers, layout });
    if (hostEnv().clock.now() >= deadline) throw new Error("rex_preparation_budget_expired");
    const forwarded = forwardedWorkerEnv(options.env);
    const blockId = await carrier.create({ beside: split.beside, direction: split.direction, ratio: split.ratio, cwd: options.cwd,
      env: forwarded, label: options.name, focus: false });
    // A split that lands after the budget can no longer be recorded. Nothing runs in it yet, so close it.
    if (hostEnv().clock.now() >= deadline) {
      await carrier.close(blockId).catch(() => undefined);
      throw new Error("rex_preparation_budget_expired");
    }
    return blockId;
  }

  /** Only a refusal before any input is decisive; after the line is typed, failure is unknown. */
  async startPrepared(blockId: string, options: SpawnOptions): Promise<StartResult> {
    let commandLine: string;
    try { commandLine = spawnArgv(options).map(shellQuote).join(" "); }
    catch (error) { return { state: "refused", fact: `invalid_argv:${error instanceof Error ? error.message : String(error)}` }; }
    const carrier = this.carrier();
    // Reads cannot actuate: every failure before the line is typed is a decisive refusal.
    const shellDeadline = hostEnv().clock.now() + SHELL_READY_TIMEOUT_MS;
    for (;;) {
      let shellOwnsForeground: boolean;
      try { shellOwnsForeground = (await carrier.process(blockId)).shellOwnsForeground; }
      catch (error) {
        const code = isCarrierError(error) ? error.code : "unknown";
        return { state: "refused", fact: `${code === "not_found" ? "block_not_found" : `process_${code}`}:${blockId}` };
      }
      if (shellOwnsForeground) break;
      if (hostEnv().clock.now() >= shellDeadline) return { state: "refused", fact: `block_busy:${blockId}` };
      await pause(SHELL_READY_RETRY_MS);
    }
    try {
      await carrier.type(blockId, commandLine);
      await carrier.keys(blockId, ["enter"]);
    } catch (error) {
      return { state: "unknown", fact: `run_line:${error instanceof Error ? error.message : String(error)}` };
    }
    const readyDeadline = hostEnv().clock.now() + REX_PI_READY_TIMEOUT_MS;
    for (;;) {
      try {
        const status = await carrier.programStatus(blockId);
        if (status?.app === "pi") return { state: "started", fact: `pi_program_status:${status.state}` };
      } catch (error) {
        if (isCarrierError(error, "not_found")) return { state: "unknown", fact: `block_closed_after_start:${blockId}` };
      }
      if (hostEnv().clock.now() >= readyDeadline) return { state: "unknown", fact: "pi_program_status_timeout" };
      await pause(PI_READY_POLL_MS);
    }
  }

  async kill(blockId: string): Promise<void> {
    if (!blockId) return;
    await this.carrier().close(blockId);
  }

  /** Re-resolve a closed block through the Worker's Session descriptor before calling it gone. */
  async resolveTarget(blockId: string, sessionFile: string | undefined): Promise<string | null> {
    if (!blockId) return null;
    return (await resolveRexTarget(this.carrier(), blockId, sessionFile))?.targetId ?? null;
  }

  /** Decisive absence returns false; an unreachable server throws. */
  async isAlive(blockId: string): Promise<boolean> {
    if (!blockId) return false;
    return (await this.carrier().target(blockId)).exists;
  }

  setTitle(_title: string): void {
    // Pi reports its own title; the block label is set at creation.
  }

  supportsWindows(): boolean { return false; }

  async prepareWindow(_options: SpawnOptions): Promise<string> {
    throw new Error("The Rex adapter places Workers in the leader's window only.");
  }

  async killWindow(_windowId: string): Promise<void> {}

  async isWindowAlive(_windowId: string): Promise<boolean> { return false; }
}
