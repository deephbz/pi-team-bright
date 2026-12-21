# Fake-drift host probes

Stage: exploration. Architecture impact: none.

These opt-in runners record real-component evidence for the simulator
assumptions in
[Fake drift control](../../docs/journal/2026-10-12-deterministic-simulation-verification.md#fake-drift-control).
`sim/assumptions.ts` maps each assumption to its fixture. The runners do not
test PTB authority or launch a Team. They are outside `npm test`.

```sh
node scripts/probes/rex-carrier.mjs           # A1, A2, A6, A8 and real-rex-{1,3,5,9}; prints only
node scripts/probes/rex-carrier.mjs --write   # same, and writes sim/fixtures/probes/
node scripts/probes/run.mjs                   # A4 and A5: isolated Pi sessions
```

Fixtures record the Pi, Rex, Node and OS versions, the date and the source
base. `holds` applies only to the recorded version, path and bounds.

| Fixture | Runner | Recorded with |
| --- | --- | --- |
| A1, A2, A6, A8, real-rex-1/3/5/9 | `rex-carrier.mjs` | Pi 1.9.0, Rex 1.0.1 (api 31), macOS |
| A3 | retired Herdr terminal lane (see below) | Pi 0.83.0 |
| A4, A5 | `run.mjs` | Pi 0.83.0 |
| A7, A9 | `host-os/` | Linux 6.8 (A9 also macOS) |

## Rex carrier lane

`rex-carrier.mjs` drives the real Rex CLI and a real Pi at the carrier
boundary that the simulator's Rex fake (`sim/rex.ts`) models. It takes about
30 seconds. `REX_BIN` overrides the Rex CLI path and `PI_BIN` the Pi CLI path.

- It creates one Rex session labelled `hc-probe-r4-c-<pid>`. It writes only
  to blocks of that session; every write checks the block's session first.
  It kills the session at the end and reports how many probe sessions remain.
- It never restarts or reconfigures a Rex server. The unreachable-server
  check (real-rex-9) points at a socket path in its own sandbox.
- Pi runs with `--no-extensions`, a sandbox agent dir and a sandbox Session
  dir. It never calls a model.
- Fixtures replace block, window and session IDs with synthetic IDs and the
  sandbox and home paths with `<SANDBOX>` and `<HOME>`.

| Probe | Expected witness |
| --- | --- |
| A1 | A new block's shell owns the foreground, and the block has no Pi program status. |
| A2 | After `/quit`, the block stays, the shell owns the foreground again, and no working or blocked Pi status remains. |
| A6 | `block inspect`, `send` and `send-key` against a closed block exit 3. |
| A8 | While Pi runs, `program_status` has an `app=pi` record. A resume record, when present, names the Session. |
| real-rex-1 | After a Pi quit, the same shell block survives and the Pi process is gone. |
| real-rex-3 | A missing executable leaves the shell block open with no Pi program status. |
| real-rex-5 | `/reload` keeps the same foreground Pi process and its `app=pi` record. |
| real-rex-9 | A read against an unreachable server exits 4 without reaching the shared server. |

A shell's startup files run their own programs first. The probe therefore
waits until the shell owns the foreground, by the production rule: a login
`argv0` such as `-zsh`, or a known shell name.

Limits: A6 tests input after a confirmed close, not a close during an
in-flight start. Pi 1.9.0 reported no resume record before the first turn, so
the simulator's start-time resume record stays advisory. Block geometry and
block-close process-tree effects are unprobed. Items 1, 3, 5 and 9 cover the
carrier half only; Pi Team Bright receipts, stop evidence and outage
attention are covered by unit tests.

## Pi session lane

`run.mjs` runs A4 and A5 against an isolated real Pi over RPC with the
harness's loopback scripted provider. No model runs. Set `PI_PROBE_CLI` to an
absolute `dist/cli.js` path to probe another Pi version.

- A4 holds a real SSE stream after a text delta, queues a custom follow-up,
  then releases the stream. The follow-up must be absent from the held
  stream's branch and present in the next provider request. The immediate
  `hasPendingMessages()` sample is recorded but does not decide the verdict.
- A5 supplies a static compaction summary through the real extension hook.
  Compaction must prune old context while `getBranch()` keeps every prior
  entry exactly.

A3 (`session_shutdown` with reason `quit` precedes process exit) was recorded
by the retired Herdr terminal lane with Pi 0.83.0. The behavior is Pi's, not
the carrier's, so the fixture still backs the simulator. Its runner is in Git
history: `git show 1fec2ad:scripts/probes/run.mjs`.

## A7 and A9 host-OS lane

`host-os/probe.ts` runs the production process-generation, lock, and atomic
JSON modules. `host-os/pidwrap.c` forces PID reuse by cycling the PID space with
short-lived forks; it needs no privilege. Bundle the probe, copy both files to
the host, and use a throwaway HOME:

```sh
npx esbuild scripts/probes/host-os/probe.ts --bundle --platform=node --format=cjs --outfile=/tmp/host-os/probe.cjs
cc -O2 -o /tmp/host-os/pidwrap scripts/probes/host-os/pidwrap.c   # on the host
HOME=$(mktemp -d) node /tmp/host-os/probe.cjs a7 > A7.json        # Linux only
HOME=$(mktemp -d) node /tmp/host-os/probe.cjs a9 > A9.json
```

A7 takes about 72 seconds per trial at pid_max 4194304. A9 takes about two
minutes, mostly the 30-second stale-lock recovery. Replace boot IDs with
aliases before committing a fixture. Neither probe covers a host crash.

## Retired Herdr lanes

The Herdr terminal lane (A1, A2, A3, A6, A8 on Herdr 0.9.3) and the D5
real-Team campaign (`real-herdr-liveness.mjs`, items 1, 3, 5 and 9) were
removed with the Herdr carrier. Their runners and fixtures are recoverable
with `git show 1fec2ad:<path>`, for example
`git show 1fec2ad:sim/fixtures/probes/real-herdr-3.json`. The
[D5 journal](../../docs/journal/2026-10-13-real-herdr-liveness.md) keeps the
results and reasoning.
