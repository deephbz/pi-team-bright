/**
 * Worker pane tiling from a carrier layout, in cells.
 *
 * Purpose: choose where the next Team Worker pane goes from live geometry,
 * independent of the carrier that reports it. The rules are the Team
 * pane-placement invariant: the first Worker splits the leader to the right and
 * leaves the leader at least `leader_share` of the width; later Workers split
 * the last Worker below (linear) or the largest viable registered Worker pane
 * (adaptive, `grid` is an alias).
 */
import {
  DEFAULT_COLUMNS_PER_ROW,
  MIN_WORKER_PANE_HEIGHT,
  MIN_WORKER_PANE_WIDTH,
  type TeamPaneLayout,
} from "./team-pane-layout";

export interface CellRect { x: number; y: number; width: number; height: number }
export interface WorkerSplit {
  /** Existing target to split. */
  beside: string;
  direction: "right" | "down";
  /** The new pane's share of the split, 0 < ratio < 1. */
  ratio: number;
}

export function planWorkerSplit(input: {
  carrier: string;
  leaderId: string;
  leaderRect: CellRect;
  /** Registered Worker targets present in the leader's window, in registration order. */
  workers: ReadonlyArray<{ id: string; rect: CellRect }>;
  layout: TeamPaneLayout;
}): WorkerSplit {
  const { carrier, leaderId, leaderRect, workers, layout } = input;
  const adaptive = layout.worker_tiling === "adaptive" || layout.worker_tiling === "grid";
  if (workers.length === 0) {
    // Round the leader share up so the leader never renders below the configured share.
    const leaderWidth = Math.ceil(leaderRect.width * layout.leader_share);
    const workerWidth = leaderRect.width - leaderWidth;
    if (workerWidth <= 0) {
      throw new Error(`${carrier} leader pane ${leaderId} is too narrow to represent leader_share=${layout.leader_share} while leaving a Worker region.`);
    }
    if (adaptive && (leaderWidth < MIN_WORKER_PANE_WIDTH || workerWidth < MIN_WORKER_PANE_WIDTH || leaderRect.height < MIN_WORKER_PANE_HEIGHT)) {
      throw new Error(`${carrier} pane geometry is insufficient for the first Worker: leader and Worker panes require at least ${MIN_WORKER_PANE_WIDTH}x${MIN_WORKER_PANE_HEIGHT}.`);
    }
    return { beside: leaderId, direction: "right", ratio: Math.floor((workerWidth / leaderRect.width) * 100) / 100 || 0.01 };
  }
  const inWorkerRegion = (rect: CellRect) => rect.x >= leaderRect.x + leaderRect.width;
  if (!adaptive) {
    const last = workers.at(-1)!;
    if (!inWorkerRegion(last.rect)) {
      throw new Error(`${carrier} Team Worker pane ${last.id} is outside the leader Worker region; refusing to split it.`);
    }
    return { beside: last.id, direction: "down", ratio: 0.5 };
  }
  const columnsPerRow = layout.columns_per_row ?? DEFAULT_COLUMNS_PER_ROW;
  const candidates: Array<{ id: string; fallback: boolean; score: number; direction: "right" | "down" }> = [];
  for (const { id, rect } of workers) {
    if (!inWorkerRegion(rect) || rect.y < leaderRect.y || rect.y + rect.height > leaderRect.y + leaderRect.height) continue;
    // Prefer the longer visual axis; fall back to the other axis when only it keeps both children viable.
    const preferRight = rect.width / columnsPerRow >= rect.height;
    const direction = ([preferRight ? "right" : "down", preferRight ? "down" : "right"] as const).find(axis => {
      const smallerChild = Math.floor((axis === "right" ? rect.width : rect.height) / 2);
      return axis === "right"
        ? smallerChild >= MIN_WORKER_PANE_WIDTH && rect.height >= MIN_WORKER_PANE_HEIGHT
        : smallerChild >= MIN_WORKER_PANE_HEIGHT && rect.width >= MIN_WORKER_PANE_WIDTH;
    });
    if (!direction) continue;
    candidates.push({ id, fallback: direction !== (preferRight ? "right" : "down"), score: Math.max(rect.width / columnsPerRow, rect.height), direction });
  }
  candidates.sort((a, b) => Number(a.fallback) - Number(b.fallback) || b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const selected = candidates[0];
  if (!selected) {
    throw new Error(`Insufficient ${carrier} pane geometry for another Worker: every registered Worker pane would create a child below ${MIN_WORKER_PANE_WIDTH}x${MIN_WORKER_PANE_HEIGHT}.`);
  }
  return { beside: selected.id, direction: selected.direction, ratio: 0.5 };
}
