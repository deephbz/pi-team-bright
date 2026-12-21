/**
 * Carrier observation sources: terminal presence and Pi activity per Worker target.
 *
 * Purpose: one interface between the CarrierObserver and the terminal carrier,
 * so observation does not name a carrier's CLI. A source answers, for a set of
 * exact Worker targets: which targets exist, where the carrier sees a Pi agent
 * at all, and, for each Worker whose own Session is proven in its target, that
 * agent's activity.
 *
 * - Rex (`rex`): Pi names its own target. The pi-hc-control descriptor
 *   (`<agentDir>/hc-control/<sessionId>.json`, `carrierTargets`) joins a block
 *   to a Session file; without a descriptor the OSC 7577 resume record
 *   (`pi --session <uuid>`) joins by Session UUID. Activity is the OSC 7501
 *   program status Pi reports itself (`app=pi`).
 *
 * A partial or failed read never proves absence: that half is unavailable.
 */
import { hostEnv } from "./env/host-env";
import type { CarrierView } from "./carrier-observation";
import { RexCarrier, type ProgramStatus } from "./carrier/rex-carrier";
import { descriptorTargets, readRexControlDescriptors, resumeMatchesSession } from "./carrier/rex-descriptors";
export { readRexControlDescriptors, resumeMatchesSession } from "./carrier/rex-descriptors";

export interface WorkerTargetRef { worker: string; targetId: string; sessionFile?: string }
export interface AgentObservation { activity: CarrierView["activity"]; fact: string }
export interface CarrierSample {
  /** Present targets among those asked; undefined when this half is unavailable. */
  terminals?: ReadonlySet<string>;
  terminalsFact?: string;
  /** Targets where the carrier sees any Pi agent, joined or not. */
  agentTargets?: ReadonlySet<string>;
  /** Activity of Workers whose own Session is proven in their target, keyed by target. */
  agents?: ReadonlyMap<string, AgentObservation>;
  agentsFact?: string;
}
export interface CarrierObservationSource {
  readonly backend: string;
  observe(teamName: string, targets: readonly WorkerTargetRef[]): Promise<CarrierSample>;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** OSC 7501 states. A finished turn (`done`, `error`) leaves the Worker idle. */
export function programStatusActivity(status: ProgramStatus | null): CarrierView["activity"] {
  switch (status?.state) {
    case "working": case "idle": case "blocked": return status.state;
    case "done": case "error": return "idle";
    default: return "unknown";
  }
}

export class RexObservationSource implements CarrierObservationSource {
  readonly backend = "rex";
  constructor(private readonly carrierFactory: () => RexCarrier = () => new RexCarrier()) {}

  async observe(_teamName: string, targets: readonly WorkerTargetRef[]): Promise<CarrierSample> {
    const carrier = this.carrierFactory();
    const descriptors = readRexControlDescriptors();
    const ids = [...new Set(targets.map(target => target.targetId))];
    const presence = await Promise.allSettled(ids.map(id => carrier.target(id)));
    let failedPresence = presence.find((result): result is PromiseRejectedResult => result.status === "rejected");
    const present = new Set(presence.flatMap(result => result.status === "fulfilled" && result.value.exists ? [result.value.id] : []));
    // A closed recorded block is not absence yet: a Rex move is close + create.
    // The Worker's Session descriptor names its current block, if it still runs.
    const movedTo = new Map<string, string>();
    if (!failedPresence) {
      for (const target of targets) {
        if (present.has(target.targetId) || movedTo.has(target.targetId)) continue;
        const candidates = descriptorTargets(descriptors, target.sessionFile, carrier.server).filter(id => id !== target.targetId);
        try {
          const live = (await Promise.all(candidates.map(id => carrier.target(id)))).filter(info => info.exists);
          if (live.length === 1) movedTo.set(target.targetId, live[0].id);
        } catch (error) { failedPresence = { status: "rejected", reason: error }; break; }
      }
    }
    const terminals = failedPresence ? undefined : new Set([...present, ...movedTo.keys()]);
    /** The block that answers for a recorded target now. */
    const liveId = (id: string) => movedTo.get(id) ?? id;
    const live = (terminals ? ids.filter(id => terminals.has(id)) : ids).map(liveId);
    const statuses = await Promise.allSettled(live.map(id => carrier.programStatus(id)));
    const failedStatus = statuses.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failedStatus) {
      return { terminals, ...(failedPresence ? { terminalsFact: `rex_target_unavailable:${message(failedPresence.reason)}` } : {}),
        agentsFact: `rex_program_status_unavailable:${message(failedStatus.reason)}` };
    }
    const statusById = new Map(live.map((id, index) => [id, (statuses[index] as PromiseFulfilledResult<ProgramStatus | null>).value]));
    const agentTargets = new Set(ids.filter(id => statusById.get(liveId(id))?.app === "pi"));
    const agents = new Map<string, AgentObservation>();
    for (const target of targets) {
      const blockId = liveId(target.targetId);
      const status = statusById.get(blockId) ?? null;
      if (status?.app !== "pi" || !target.sessionFile) continue;
      // A descriptor naming another Rex server does not join: block IDs are per server.
      let join = descriptorTargets(descriptors, target.sessionFile, carrier.server).includes(blockId)
        ? movedTo.has(target.targetId) ? `descriptor; moved_to=${blockId}` : "descriptor" : undefined;
      if (!join) {
        try {
          // Only the record of the process in the foreground now counts: an exited owner's record proves nothing.
          const [records, process] = await Promise.all([carrier.resumeRecords(blockId), carrier.process(blockId)]);
          const foregroundPid = process.foreground?.pid;
          if (foregroundPid !== undefined && records.some(record => record.ownerPid === foregroundPid
            && resumeMatchesSession(record.argv, target.sessionFile))) join = "resume_record";
        } catch { /* No resume evidence; the Session stays unproven. */ }
      }
      if (join) agents.set(target.targetId, { activity: programStatusActivity(status), fact: `program_status=${status.state}; join=${join}` });
    }
    return { terminals, ...(failedPresence ? { terminalsFact: `rex_target_unavailable:${message(failedPresence.reason)}` } : {}),
      agentTargets, agents };
  }
}

/** The observation source for a Team backend, or undefined when the backend has none. */
export function observationSourceFor(backend: string | undefined): CarrierObservationSource | undefined {
  if (backend === "rex") return new RexObservationSource();
  return undefined;
}
