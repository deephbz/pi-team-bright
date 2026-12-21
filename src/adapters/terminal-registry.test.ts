import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeHostEnv } from "../env/host-env";
import { clearAdapterCache, getTerminalAdapter } from "./terminal-registry";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearAdapterCache();
});

describe("terminal backend detection precedence", () => {
  it("falls back to tmux when Rex block identity isn't usable", async () => {
    vi.stubEnv("REX_SERVER", "unix:///synthetic/rex/server.sock");
    vi.stubEnv("REX_BLOCK", "");
    vi.stubEnv("TMUX", "/tmp/tmux/default,1,0");
    const run = vi.spyOn(nodeHostEnv.exec, "run");

    expect((await getTerminalAdapter())?.name).toBe("tmux");
    expect(run.mock.calls.some(call => String(call[0]).includes("rex"))).toBe(false);
  });

  it("ignores Herdr pane identity: Herdr is no longer a carrier", async () => {
    vi.stubEnv("REX_SERVER", "");
    vi.stubEnv("REX_BLOCK", "");
    vi.stubEnv("HERDR_ENV", "1");
    vi.stubEnv("HERDR_PANE_ID", "synthetic-pane");
    vi.stubEnv("TMUX", "/tmp/tmux/default,1,0");

    expect((await getTerminalAdapter())?.name).toBe("tmux");
  });
});
