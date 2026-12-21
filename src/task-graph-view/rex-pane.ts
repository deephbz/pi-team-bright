/**
 * Task graph side pane on Rex: the TaskGraphPaneHost port over the `rex` CLI.
 *
 * Every call names the server (`-S REX_SERVER`, `--autostart=false`) and an
 * exact block. A pane's location is its Rex window (tab) and session
 * (workspace). Splits never take focus.
 */
import path from "node:path";
import { hostEnv } from "../env/host-env";
import { locateRexBinary } from "../carrier/rex-carrier";
import { execCommand } from "../utils/terminal-adapter";
import type { PaneCoordinate, TaskGraphPaneHost, TaskGraphPaneOrigin } from "./pane";

type Execute = (command: string, args: string[]) => { stdout: string; stderr: string; status: number | null };

/** The new graph pane's share when it splits the origin block to the right. */
const GRAPH_PANE_PERCENT = "35";

export class RexCliTaskGraphPaneHost implements TaskGraphPaneHost {
  /** The server is checked at first use, so a process outside Rex can build the host. */
  constructor(
    private readonly server = hostEnv().process.env.REX_SERVER?.trim(),
    private readonly binary = locateRexBinary(),
    private readonly execute: Execute = execCommand,
  ) {}

  private call(args: string[]): string {
    if (!this.server) throw new Error("Task graph side panes on Rex require REX_SERVER.");
    if (!this.binary) throw new Error("Task graph side panes on Rex need the rex binary; set REX_BIN to its absolute path.");
    const result = this.execute(this.binary, ["-S", this.server, "--autostart=false", ...args]);
    if (result.status === 0) return result.stdout;
    throw Object.assign(new Error(`Rex ${args.slice(0, 2).join(" ")} failed with status ${result.status}: ${result.stderr.trim() || "unknown error"}`),
      { rexStatus: result.status });
  }

  getPane(paneId: string): PaneCoordinate | undefined {
    let reply: Record<string, any>;
    try { reply = JSON.parse(this.call(["block", "inspect", paneId, "--json"])); }
    catch (error) {
      if ((error as { rexStatus?: number }).rexStatus === 3) return undefined;
      throw error;
    }
    const block = reply?.block;
    if (!block || block.block_id !== paneId || typeof reply.session_id !== "string" || typeof block.window_id !== "string") {
      throw new Error(`Rex response did not prove exact placed block ${paneId}.`);
    }
    return { paneId, tabId: block.window_id, workspaceId: reply.session_id };
  }

  splitRight(originPaneId: string, cwd: string): string {
    const reply = JSON.parse(this.call(["split", "-b", originPaneId, "--split=right", "--ratio", GRAPH_PANE_PERCENT,
      "-c", cwd, "--focus=false", "--json"]));
    const id = Array.isArray(reply?.block_ids) ? reply.block_ids[0] : undefined;
    if (typeof id !== "string" || !id) throw new Error("Rex split did not return block_ids[0].");
    return id;
  }

  run(paneId: string, command: string): void {
    if (/[\r\n]/.test(command)) throw new Error("Rex pane command must be one line.");
    this.call(["send", "-b", paneId, "--", command]);
    this.call(["send-key", "-b", paneId, "enter"]);
  }

  rename(paneId: string, label: string): void {
    this.call(["block", "rename", paneId, label]);
  }

  close(paneId: string): void {
    this.call(["block", "close", paneId]);
  }
}

export function rexTaskGraphPaneOrigin(cwd: string): TaskGraphPaneOrigin {
  const block = hostEnv().process.env.REX_BLOCK?.trim();
  if (!block) throw new Error("Task graph side panes on Rex require an exact REX_BLOCK coordinate.");
  return { paneId: block, cwd: path.resolve(cwd) };
}
