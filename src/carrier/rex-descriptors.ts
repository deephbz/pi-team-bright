/**
 * Rex control descriptors: which Rex block runs which Pi Session.
 *
 * Purpose: join a Rex block to a Pi Session and find a Worker again after Rex
 * replaced its block. pi-hc-control writes one descriptor per live Pi process
 * at `<agentDir>/hc-control/<sessionId>.json` (schema `hc-control/1`) with
 * `carrierTargets: [{ carrier: "rex", target: "block:<uuid>", server? }]`.
 * A Rex 1.0.1 move is close + create, so a recorded block ID can disappear
 * while the Worker keeps running in a new block. The descriptor follows the
 * process; the recorded block ID does not.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostEnv } from "../env/host-env";
import type { RexCarrier } from "./rex-carrier";

export interface ControlDescriptor { sessionFile: string; rexTargets: Array<{ target: string; server?: string }> }

/** Read live pi-hc-control descriptors that name a Rex target. Unreadable files are skipped. */
export function readRexControlDescriptors(env: Record<string, string | undefined> = hostEnv().process.env): ControlDescriptor[] {
  const configured = env.PI_CODING_AGENT_DIR;
  const agentDir = configured
    ? configured === "~" ? os.homedir() : configured.startsWith("~/") ? path.join(os.homedir(), configured.slice(2)) : configured
    : path.join(env.HOME || os.homedir(), ".pi", "agent");
  const dir = path.join(agentDir, "hc-control");
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const descriptors: ControlDescriptor[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const value = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (value?.schema !== "hc-control/1" || typeof value.sessionFile !== "string" || !Array.isArray(value.carrierTargets)) continue;
      const rexTargets = value.carrierTargets
        .filter((target: unknown) => !!target && typeof target === "object" && (target as Record<string, unknown>).carrier === "rex"
          && typeof (target as Record<string, unknown>).target === "string")
        .map((target: Record<string, unknown>) => ({ target: target.target as string,
          ...(typeof target.server === "string" ? { server: target.server } : {}) }));
      if (rexTargets.length) descriptors.push({ sessionFile: value.sessionFile, rexTargets });
    } catch { /* A descriptor being replaced is read on the next sample. */ }
  }
  return descriptors;
}

/** A resume argv `pi --session <uuid|path>` names the Session whose file is, or whose file name carries, that value. */
export function resumeMatchesSession(argv: readonly string[], sessionFile: string | undefined): boolean {
  if (!sessionFile) return false;
  const at = argv.findIndex(arg => arg === "--session" || arg.startsWith("--session="));
  const value = at < 0 ? undefined : argv[at] === "--session" ? argv[at + 1] : argv[at].slice("--session=".length);
  if (!value) return false;
  if (value.includes("/")) return value === sessionFile;
  const base = path.basename(sessionFile, ".jsonl");
  return /^[0-9a-f-]{8,}$/i.test(value) && (base === value || base.endsWith(`_${value}`));
}


const ADDRESS = /^(?:[a-z][a-z0-9+.-]*:\/\/|\/)/i;

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** One spelling per server address: unix path forms, percent-encoding, trailing slash, scheme and host case, default ports. */
function normalizeServer(raw: string): string {
  let s = raw.trim();
  if (s.startsWith("/")) s = `unix://${s}`;
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(s);
  if (!m) return safeDecode(s);
  const scheme = m[1].toLowerCase();
  if (scheme === "unix") return `unix://${safeDecode(m[2]).replace(/\/+$/, "")}`;
  const slash = m[2].indexOf("/");
  let host = (slash < 0 ? m[2] : m[2].slice(0, slash)).toLowerCase();
  const rest = slash < 0 ? "" : safeDecode(m[2].slice(slash)).replace(/\/+$/, "");
  const port = ({ http: "80", https: "443", ws: "80", wss: "443" } as Record<string, string>)[scheme];
  if (port && host.endsWith(`:${port}`)) host = host.slice(0, -(port.length + 1));
  return `${scheme}://${host}${rest}`;
}

/**
 * Whether a descriptor's server can be this carrier's server. Two addresses
 * compare after normalization (AmPi carrier sameServer). A missing server or a
 * host label cannot disprove a match, so it matches; the block is still
 * checked live on this server before use.
 */
export function onRexServer(reported: string | undefined, mine: string): boolean {
  if (!reported || !ADDRESS.test(reported) || !ADDRESS.test(mine)) return true;
  return normalizeServer(reported) === normalizeServer(mine);
}

/** Rex blocks that a descriptor for `sessionFile` names on `server`. */
export function descriptorTargets(descriptors: readonly ControlDescriptor[], sessionFile: string | undefined, server: string): string[] {
  if (!sessionFile) return [];
  return [...new Set(descriptors.filter(d => d.sessionFile === sessionFile)
    .flatMap(d => d.rexTargets.filter(t => onRexServer(t.server, server)).map(t => t.target)))];
}

/**
 * The live block for a Worker: its recorded block when present, else the one
 * live block its Session descriptor names. Returns null only on decisive
 * absence of both. An unreachable server rejects: it proves nothing.
 */
export async function resolveRexTarget(carrier: RexCarrier, targetId: string, sessionFile: string | undefined,
  descriptors: readonly ControlDescriptor[] = readRexControlDescriptors()): Promise<{ targetId: string; moved: boolean } | null> {
  if ((await carrier.target(targetId)).exists) return { targetId, moved: false };
  const candidates = descriptorTargets(descriptors, sessionFile, carrier.server).filter(id => id !== targetId);
  const live: string[] = [];
  for (const id of candidates) if ((await carrier.target(id)).exists) live.push(id);
  // Two live blocks for one Session cannot be told apart here; refuse to guess.
  if (live.length > 1) throw new Error(`Session ${sessionFile} names ${live.length} live Rex blocks; refusing to choose.`);
  return live.length === 1 ? { targetId: live[0], moved: true } : null;
}
