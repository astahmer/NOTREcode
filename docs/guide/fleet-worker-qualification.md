# Qualify a fleet worker's official CLI lanes

A fleet worker runs a turn for an account whose CLI profile lives on it: the coordinator snapshots the thread workspace,
`fleet.exec` carries the snapshot to the worker, the CLI runs there under that profile, and the files it changed come
back. Two of those lanes are official provider CLIs: `codex exec --json` (OpenAI Codex) and `vibe -p` (Mistral Vibe).

This page is the recipe that qualifies one worker for those two lanes, and the record it must produce.
[`plugins/agent-runtimes/test/fleet-official-clis.system.test.ts`](../../plugins/agent-runtimes/test/fleet-official-clis.system.test.ts)
is the executable half: five scripted journeys plus two consent-gated canaries. It proves the wiring — protocol
selection, profile isolation, the setup receipt, the edit hand-back, the resume marker, the usage receipt and the
publication boundary. It does **not** prove a subscription is healthy, and it never spends a provider turn.

```sh
pnpm exec vitest run plugins/agent-runtimes/test/fleet-official-clis.system.test.ts
```

## What the scripted journey runs

Each case boots a scratch installation (`NOTRECODE_HOME` in a temp folder), hosts the fleet coordinator on
`127.0.0.1:0`, joins one real worker over a real loopback WebSocket, and points the lane's binary at a scripted CLI
instead of the provider's. The scripted CLI answers with recorded protocol lines — `thread.started` and `turn.completed`
for `codex exec`, the history entries and `export.json` report for Vibe — so the adapter code under test is the shipped
one and no account is touched.

| case                                              | what it proves                                                                                                                                                                                                                                                     |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| the codex lane runs in the worker snapshot        | the CLI's `cwd` is the worker's run directory and never the coordinator workspace; `CODEX_HOME` is the profile the lease named; the setup program left its receipt in that same snapshot before the CLI started; the run records `ranOn: w1` and the account alias |
| the codex lane hands edits back                   | one file the lane wrote and one it deleted arrive here, a path it did not touch keeps its bytes, and the coordinator's digest of what it received equals the digest the lane computed on the worker                                                                |
| the worker's identity cannot publish              | the lane builds a commit and pushes with the worker's committer identity; the origin's role policy refuses it and no ref moves; only the queue's separate lander pushes, and only then does the origin carry `main`                                                |
| a codex app-server profile cannot run on a worker | a profile naming `codex-app-server` is refused with the protocol id, the machine it lives on and the `codex exec` runtime named as the way out, and no app-server process starts — so no local server run is ever reported as remote                                  |
| the vibe lane runs on the worker                  | the profile and the model the protocol asked for (`deepseek-v4-1-flash-1017`) are the ones the CLI saw, the session marker the report named comes back through `Collected`, and the tokens that report counts are recorded here                                    |

The scripted CLI is a fixture written at test time, not a mock: it is a real `node` process the runtime spawns through
the same `ChildProcessSpawner` a provider CLI goes through, on the worker, in the snapshot. Nothing in it imports `node:*`;
it reads builtins with `process.getBuiltinModule`.

## The record a qualification keeps

The test asserts each field, so a green run is the record. On a real machine, take the same six values by hand from the run
detail (`runs.get`, or `notre runs get <runId>`) and keep them next to the worker's entry:

| field         | where it comes from                                                                                     | what a green run shows                                      |
| ------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| host          | the account lease's `host`, echoed as the run's `output.ranOn`                                          | the worker id, never `local`                                |
| account alias | `output.account`                                                                                        | the alias the lease named, e.g. `codex-w1`                  |
| model         | the CLI's own marker (`--model <id>`, or Vibe's default `deepseek-v4-1-flash-1017`)                     | the model this turn selected                                |
| resume marker | the thread's session marker part                                                                        | the CLI session id a follow-up turn resumes                 |
| setup receipt | the file `remoteSetup` writes in the run directory, read back by the CLI                                | `setup:w1:<worker run dir>`, a path under the worker's home |
| diff SHA-256  | `sha256` over the sorted `path:sha256(content)` lines of the changed paths, deletions as `path:deleted` | the digest the CLI computed on the worker, byte for byte    |

A lane that ran on the wrong machine, in another profile, or in the coordinator's own workspace fails these fields instead
of passing quietly: the markers name the `cwd`, the profile and the receipt path, and the digest covers the content that
actually arrived. Breaking the worker binding (leasing the account as `host: 'local'`) turns four of the five scripted
cases red on unchanged production code.

## The publication boundary

A worker holds a profile and a read-only credential for the origin. It never publishes: `fleet.exec` returns the turn's
edits over the worker link, and the queue's `workspaces.stackLand` is the step that pushes, in the lander's identity. The
journey models that boundary with the origin's own role policy — a `pre-receive` hook that refuses any push whose
commits are authored by the worker's identity — so an attempt made on the worker fails at the origin, and the origin
stays empty until the separate lander pushes. Keep the cascade worker's deploy key read-only for the same reason.

## Live canaries, and the owner's consent

Two canaries are in the same file and are **skipped by default**:

- the installed Codex CLI answers on this machine
- the installed Vibe CLI answers on this machine

They run the provider's own binary (`<cli> --version`), which is why they need explicit consent: set
`NOTRECODE_FLEET_LIVE_CANARY=1` on a machine that already holds the target-local grant (Codex device grant) or the keyed
Vibe profile. Their names carry the reason when skipped, so a run without consent reads `not run: NOTRECODE_FLEET_LIVE_CANARY=1,
the owner's consent, is absent` rather than a silent pass.

The same gate covers anything beyond a version check: a turn that spends a real subscription is a person's decision, not
a test's. Provision the profile per the fleet account rules (one profile per account, `CODEX_HOME`/`VIBE_HOME`, no
`auth.json` copying, no key in argv or traces), then run one short turn by hand and record the six fields above.

## What was and was not run

This recipe was executed on `Darwin arm64`, Node `v24.21.0`, with the scripted fixtures: five cases green, two canaries
skipped for lack of consent. The live checks against a real provider — a Codex turn on the macOS worker and a Vibe turn
on the Linux worker, with the session and usage receipts above — were **not run**: they need the owner's consent plus an
independently granted Codex device profile and a keyed Vibe profile on the target itself.

What no scripted run can prove: that a subscription is healthy, that a grant has not expired, or that the provider's
next CLI release still emits the lines this adapter reads. A qualification goes stale with the CLI; re-run the journey
after upgrading a lane's CLI, and record the version beside the six fields.
