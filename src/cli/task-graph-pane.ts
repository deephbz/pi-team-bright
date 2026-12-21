#!/usr/bin/env node
import { hostEnv, type TimerHandle } from "../env/host-env";
import fs from "node:fs";
import path from "node:path";
import { ProcessTerminal } from "@earendil-works/pi-tui";
import { createMainScreenTui } from "./main-screen-tui";
import { TaskGraphPaneComponent } from "../task-graph-view/component";
import { parseTaskGraphLimit, parseTaskGraphViewSourceJson, type TaskGraphViewSource } from "../task-graph-view/source";

function argument(name: string): string | undefined {
  const index = hostEnv().process.argv.indexOf(name);
  return index >= 0 ? hostEnv().process.argv[index + 1] : undefined;
}

const sourcePath = argument("--source");
if (!sourcePath || !path.isAbsolute(sourcePath)) {
  process.stderr.write("task-graph-pane requires an absolute --source path.\n");
  process.exitCode = 2;
} else {
  const initialLimit = parseTaskGraphLimit(argument("--limit") ?? "");
  const readSource = (): TaskGraphViewSource => parseTaskGraphViewSourceJson(fs.readFileSync(sourcePath, "utf8"));
  let source = readSource();
  const terminal = new ProcessTerminal();
  const tui = createMainScreenTui(terminal, false);
  const component = new TaskGraphPaneComponent({
    source,
    initialLimit,
    terminalRows: () => terminal.rows,
    requestRender: () => tui.requestRender(),
  });
  tui.addChild(component);
  tui.setFocus(component);
  const elapsedTicker = hostEnv().clock.setInterval(() => tui.requestRender(), 30_000);
  if ("unref" in elapsedTicker) elapsedTicker.unref();

  let debounce: TimerHandle | undefined;
  const refresh = () => {
    if (debounce) hostEnv().clock.clearTimeout(debounce);
    debounce = hostEnv().clock.setTimeout(() => {
      try {
        const next = readSource();
        if (next.source_revision !== source.source_revision) {
          source = next;
          component.setSource(next);
        }
      } catch (error) {
        process.stderr.write(`Task graph refresh refused: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }, 25);
    if ("unref" in debounce) debounce.unref();
  };
  const watcher = hostEnv().watch.watchDirectory(path.dirname(sourcePath), (filename) => {
    if (!filename || filename.toString() === path.basename(sourcePath)) refresh();
  });

  let stopping = false;
  const stop = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    if (debounce) hostEnv().clock.clearTimeout(debounce);
    hostEnv().clock.clearInterval(elapsedTicker);
    watcher.close();
    tui.stop();
    await terminal.drainInput(100, 20).catch(() => undefined);
    process.exitCode = code;
  };
  process.once("SIGINT", () => void stop(0));
  process.once("SIGTERM", () => void stop(0));
  process.once("SIGHUP", () => void stop(0));
  process.once("uncaughtException", (error) => {
    process.stderr.write(`Task graph pane failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    void stop(1);
  });
  watcher.onError((error) => {
    process.stderr.write(`Task graph source watch failed: ${error instanceof Error ? error.message : String(error)}\n`);
  });

  terminal.setTitle(`Task graph: ${source.team_name}`);
  tui.start();
  // The lifecycle canary waits for this fixed signal through carrier output.
  process.stderr.write(`Task graph ready · ${source.team_name} · ${source.nodes.length} tasks\n`);
}
