import { hostEnv } from "../env/host-env";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { shellQuote } from "../utils/terminal-adapter";
import { parseTaskGraphLimit, parseTaskGraphViewSource, type TaskGraphRecentLimit, type TaskGraphViewSource } from "./source";

/** A pane's carrier location: Rex block, window and session. */
export interface PaneCoordinate {
  paneId: string;
  tabId: string;
  workspaceId: string;
}

export interface TaskGraphPaneHost {
  getPane(paneId: string): PaneCoordinate | undefined;
  splitRight(originPaneId: string, cwd: string): string;
  run(paneId: string, command: string): void;
  rename(paneId: string, label: string): void;
  close(paneId: string): void;
}

/** A caller proves an exact pane ID; the carrier resolves its live location at use time. */
export interface TaskGraphPaneOrigin {
  paneId: string;
  cwd: string;
}

export interface TaskGraphPaneToggleResult {
  kind: "opened" | "closed";
  paneId: string;
}

interface OwnedPane {
  paneId: string;
  originLocation: PaneCoordinate;
  directory: string;
  sourcePath: string;
}

function sameLocation(left: PaneCoordinate, right: PaneCoordinate): boolean {
  return left.tabId === right.tabId && left.workspaceId === right.workspaceId;
}

function validateOrigin(origin: TaskGraphPaneOrigin, host: TaskGraphPaneHost): PaneCoordinate {
  if (!origin.paneId || !path.isAbsolute(origin.cwd)) {
    throw new Error("Task graph pane requires an exact carrier pane and absolute working directory.");
  }
  const current = host.getPane(origin.paneId);
  if (!current || current.paneId !== origin.paneId || !current.tabId || !current.workspaceId) {
    throw new Error("The originating carrier pane no longer identifies one exact live location.");
  }
  return current;
}

function atomicWrite(target: string, source: TaskGraphViewSource): void {
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${hostEnv().process.pid}.${hostEnv().clock.now()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(parseTaskGraphViewSource(source))}\n`, { flag: "wx", mode: 0o600 });
  fs.renameSync(temp, target);
}

function removeDirectory(directory: string): void {
  fs.rmSync(directory, { recursive: true, force: true });
}

/** Process-local ownership for one derived pane. No terminal coordinate persists. */
export class TaskGraphPaneController {
  private owned?: OwnedPane;

  constructor(
    private readonly host: TaskGraphPaneHost,
    private readonly cliPath: string,
    private readonly nodePath = hostEnv().process.execPath,
  ) {}

  get isOpen(): boolean {
    return !!this.owned;
  }

  get ownedPaneId(): string | undefined {
    return this.owned?.paneId;
  }

  toggle(input: {
    origin: TaskGraphPaneOrigin;
    source: TaskGraphViewSource;
    limit?: TaskGraphRecentLimit;
  }): TaskGraphPaneToggleResult {
    if (this.owned) {
      const paneId = this.owned.paneId;
      this.close();
      return { kind: "closed", paneId };
    }
    const originLocation = validateOrigin(input.origin, this.host);
    const source = parseTaskGraphViewSource(input.source);
    const limit = parseTaskGraphLimit(String(input.limit ?? ""));
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-team-bright-graph-"));
    fs.chmodSync(directory, 0o700);
    const sourcePath = path.join(directory, "view.json");
    atomicWrite(sourcePath, source);
    let paneId: string | undefined;
    try {
      paneId = this.host.splitRight(input.origin.paneId, input.origin.cwd);
      const pane = this.host.getPane(paneId);
      if (!pane || pane.paneId !== paneId || !sameLocation(pane, originLocation)) {
        throw new Error("The new Task graph pane did not stay in the originating tab and workspace.");
      }
      // The pane inherits the operator's cwd, which can be outside this package.
      // Pin ts-node to this package's config instead of its cwd-based discovery.
      const tsconfigPath = path.resolve(path.dirname(this.cliPath), "../../tsconfig.json");
      const command = [
        "env", shellQuote(`TS_NODE_PROJECT=${tsconfigPath}`),
        shellQuote(this.nodePath),
        "--require", shellQuote(require.resolve("ts-node/register/transpile-only")),
        shellQuote(this.cliPath),
        "--source", shellQuote(sourcePath),
        "--limit", shellQuote(String(limit)),
      ].join(" ");
      this.host.run(paneId, command);
      this.host.rename(paneId, `Task graph · ${source.team_name}`);
      this.owned = { paneId, originLocation, directory, sourcePath };
      return { kind: "opened", paneId };
    } catch (error) {
      if (paneId) {
        const pane = this.host.getPane(paneId);
        if (pane && sameLocation(pane, originLocation)) {
          try { this.host.close(paneId); } catch { /* Keep the primary failure. */ }
        }
      }
      removeDirectory(directory);
      throw error;
    }
  }

  update(source: TaskGraphViewSource): void {
    if (!this.owned) return;
    atomicWrite(this.owned.sourcePath, parseTaskGraphViewSource(source));
  }

  close(): void {
    const owned = this.owned;
    if (!owned) return;
    const pane = this.host.getPane(owned.paneId);
    if (pane && !sameLocation(pane, owned.originLocation)) {
      throw new Error(`Refusing to close Task graph pane ${owned.paneId}: it moved outside the originating tab or workspace.`);
    }
    if (pane) this.host.close(owned.paneId);
    removeDirectory(owned.directory);
    this.owned = undefined;
  }

  /** Forget a created pane that disappeared before refresh or toggle. */
  forgetMissing(): boolean {
    const owned = this.owned;
    if (!owned || this.host.getPane(owned.paneId)) return false;
    removeDirectory(owned.directory);
    this.owned = undefined;
    return true;
  }

  /** Cleanup refuses a moved pane but still removes the private source file. */
  shutdown(): void {
    const owned = this.owned;
    if (!owned) return;
    try {
      const pane = this.host.getPane(owned.paneId);
      if (pane && sameLocation(pane, owned.originLocation)) this.host.close(owned.paneId);
    } finally {
      removeDirectory(owned.directory);
      this.owned = undefined;
    }
  }
}
