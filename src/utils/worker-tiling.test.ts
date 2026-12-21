import { describe, expect, it } from "vitest";
import { planWorkerSplit } from "./worker-tiling";

const leaderRect = { x: 0, y: 0, width: 200, height: 50 };
const linear = { leader_share: 0.6, worker_tiling: "linear" } as const;
const adaptive = { leader_share: 0.5, worker_tiling: "adaptive" } as const;

describe("planWorkerSplit", () => {
  it("splits the leader right and keeps at least leader_share for the leader", () => {
    expect(planWorkerSplit({ carrier: "Test", leaderId: "L", leaderRect, workers: [], layout: linear }))
      .toEqual({ beside: "L", direction: "right", ratio: 0.4 });
    // 101 columns: leader ceil(60.6) = 61, Worker 40 -> 0.39 rounds the Worker share down.
    expect(planWorkerSplit({ carrier: "Test", leaderId: "L", leaderRect: { ...leaderRect, width: 101 }, workers: [], layout: linear }).ratio).toBe(0.39);
  });

  it("refuses a leader too narrow for a Worker region", () => {
    expect(() => planWorkerSplit({ carrier: "Test", leaderId: "L", leaderRect: { ...leaderRect, width: 1 }, workers: [], layout: linear }))
      .toThrow(/too narrow/);
    expect(() => planWorkerSplit({ carrier: "Test", leaderId: "L", leaderRect: { ...leaderRect, width: 30 }, workers: [], layout: adaptive }))
      .toThrow(/insufficient for the first Worker/);
  });

  it("stacks linear Workers below the last Worker in the Worker region", () => {
    const workers = [{ id: "W1", rect: { x: 120, y: 0, width: 80, height: 25 } }, { id: "W2", rect: { x: 120, y: 25, width: 80, height: 25 } }];
    expect(planWorkerSplit({ carrier: "Test", leaderId: "L", leaderRect: { ...leaderRect, width: 120 }, workers, layout: linear }))
      .toEqual({ beside: "W2", direction: "down", ratio: 0.5 });
    expect(() => planWorkerSplit({ carrier: "Test", leaderId: "L", leaderRect: { ...leaderRect, width: 120 },
      workers: [{ id: "W1", rect: { x: 0, y: 0, width: 50, height: 25 } }], layout: linear })).toThrow(/outside the leader Worker region/);
  });

  it("picks the largest viable Worker on its longer visual axis under adaptive tiling", () => {
    const left = { ...leaderRect, width: 100 };
    const workers = [
      { id: "W1", rect: { x: 100, y: 0, width: 100, height: 25 } },
      { id: "W2", rect: { x: 100, y: 25, width: 50, height: 25 } },
      { id: "W3", rect: { x: 150, y: 25, width: 50, height: 25 } },
    ];
    expect(planWorkerSplit({ carrier: "Test", leaderId: "L", leaderRect: left, workers, layout: adaptive }))
      .toEqual({ beside: "W1", direction: "right", ratio: 0.5 });
    const tiny = [{ id: "W1", rect: { x: 100, y: 0, width: 30, height: 8 } }];
    expect(() => planWorkerSplit({ carrier: "Test", leaderId: "L", leaderRect: left, workers: tiny, layout: adaptive }))
      .toThrow(/Insufficient Test pane geometry/);
  });
});
