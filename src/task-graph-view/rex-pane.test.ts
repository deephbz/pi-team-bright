import { describe, expect, it } from "vitest";
import { runWithHostEnv } from "../env/host-env";
import { FakeRex, FAKE_SERVER, FAKE_SESSION, FAKE_WINDOW, fakeRexHost } from "../../test/fake-rex";
import { RexCliTaskGraphPaneHost, rexTaskGraphPaneOrigin } from "./rex-pane";

describe("Rex Task graph pane host", () => {
  it("splits right without focus, types one line, renames and closes exact blocks", async () => {
    const rex = new FakeRex();
    await runWithHostEnv(fakeRexHost(rex), async () => {
      const host = new RexCliTaskGraphPaneHost();
      expect(host.getPane(rex.leader)).toEqual({ paneId: rex.leader, tabId: FAKE_WINDOW, workspaceId: FAKE_SESSION });
      expect(host.getPane("block:gone")).toBeUndefined();
      const id = host.splitRight(rex.leader, "/synthetic/repo");
      expect(rex.calls.at(-1)).toEqual(["-S", FAKE_SERVER, "--autostart=false", "split", "-b", rex.leader, "--split=right",
        "--ratio", "35", "-c", "/synthetic/repo", "--focus=false", "--json"]);
      expect(host.getPane(id)).toMatchObject({ tabId: FAKE_WINDOW, workspaceId: FAKE_SESSION });
      host.run(id, "node graph.js --source '/synthetic/view.json'");
      expect(rex.blocks.get(id)!.lines).toEqual(["node graph.js --source '/synthetic/view.json'"]);
      expect(() => host.run(id, "two\nlines")).toThrow(/one line/);
      host.rename(id, "Task graph · team-a");
      expect(rex.blocks.get(id)!.label).toBe("Task graph · team-a");
      host.close(id);
      expect(host.getPane(id)).toBeUndefined();
      rex.outage = "unreachable";
      expect(() => host.getPane(rex.leader)).toThrow(/status 4/);
    });
  });

  it("takes its origin from REX_BLOCK only", async () => {
    const rex = new FakeRex();
    await runWithHostEnv(fakeRexHost(rex), async () => {
      expect(rexTaskGraphPaneOrigin("/synthetic/repo")).toEqual({ paneId: rex.leader, cwd: "/synthetic/repo" });
    });
    await runWithHostEnv(fakeRexHost(rex, { REX_BLOCK: undefined }), async () => {
      expect(() => rexTaskGraphPaneOrigin("/synthetic/repo")).toThrow(/REX_BLOCK/);
    });
  });
});
