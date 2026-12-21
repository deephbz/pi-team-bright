/**
 * Simulator assumptions and the recorded probe that backs each one.
 *
 * Purpose: every fake behavior the simulator relies on cites an assumption;
 * `assumptionEvidence` reports it as probe-backed only when its fixture holds
 * and the cited behavior is inside the probed scope. Evidence applies to the
 * versions recorded in the fixture.
 *
 * | Id | Assumption | Fixture | Recorded with | Runner |
 * | --- | --- | --- | --- | --- |
 * | A1 | A new Rex shell block has no Pi program status; the shell owns the foreground. | A1.json | Pi 1.9.0, Rex 1.0.1 | scripts/probes/rex-carrier.mjs |
 * | A2 | After Pi exits, its block stays open with the shell in the foreground and no Pi status. | A2.json | Pi 1.9.0, Rex 1.0.1 | rex-carrier.mjs |
 * | A3 | Pi emits session_shutdown(quit) before process exit. | A3.json | Pi 0.83.0 (recorded in a Herdr pane; carrier-independent) | retired terminal lane; rerun by hand |
 * | A4 | Pi queues a custom follow-up while streaming. | A4.json | Pi 0.83.0 | scripts/probes/run.mjs |
 * | A5 | getBranch() keeps raw entries after compaction. | A5.json | Pi 0.83.0 | run.mjs |
 * | A6 | Rex refuses inspect and input for a closed block with exit status 3. | A6.json | Pi 1.9.0, Rex 1.0.1 | rex-carrier.mjs |
 * | A7 | Linux /proc starttime changes on PID reuse. | A7.json | Linux 6.8 | scripts/probes/host-os |
 * | A8 | While Pi runs, program_status has an app=pi record; a resume record names the Session. | A8.json | Pi 1.9.0, Rex 1.0.1 | rex-carrier.mjs |
 * | A9 | rename, exclusive create and fsync behave as the fake states. | A9.json | Linux 6.8 | host-os |
 *
 * The carrier liveness fixtures `real-rex-{1,3,5,9}.json` (rex-carrier.mjs)
 * back the Rex fake's exit cases: a quit leaves the shell block (1), a missing
 * executable leaves no Pi status (3), /reload keeps the process (5), and an
 * unreachable server exits 4 (9).
 */
import A1 from "./fixtures/probes/A1.json";
import A2 from "./fixtures/probes/A2.json";
import A3 from "./fixtures/probes/A3.json";
import A4 from "./fixtures/probes/A4.json";
import A5 from "./fixtures/probes/A5.json";
import A6 from "./fixtures/probes/A6.json";
import A7 from "./fixtures/probes/A7.json";
import A8 from "./fixtures/probes/A8.json";
import A9 from "./fixtures/probes/A9.json";

export type AssumptionId = "A1" | "A2" | "A3" | "A4" | "A5" | "A6" | "A7" | "A8" | "A9";
const probes = { A1, A2, A3, A4, A5, A6, A7, A8, A9 };
const versionKeys = ["pi", "rex", "kernel"] as const;
export interface FakeEvidence {
  assumption: AssumptionId; behavior: string; status: "probe-backed" | "advisory";
  fixture?: string; versions?: { pi?: string; rex?: string; kernel?: string }; reason?: string;
}

/** Evidence applies to the fixture's recorded versions and observed scope only. */
export function assumptionEvidence(assumption: AssumptionId, behavior: string, unprobedScope?: string): FakeEvidence {
  const fixture = probes[assumption as keyof typeof probes];
  const environment = fixture?.observed.environment as Record<string, string> | undefined;
  return {
    assumption, behavior,
    status: fixture?.verdict === "holds" && !unprobedScope ? "probe-backed" : "advisory",
    ...(fixture ? { fixture: `sim/fixtures/probes/${assumption}.json`, versions: Object.fromEntries(versionKeys.filter(key => environment?.[key]).map(key => [key, environment![key]])) } : {}),
    ...(unprobedScope ? { reason: unprobedScope } : !fixture || fixture.verdict !== "holds" ? { reason: fixture?.verdict ?? "no_probe" } : {}),
  };
}
