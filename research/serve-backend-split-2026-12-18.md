# Should `notre serve` split into an auto-started backend daemon, should it be renamed, and how do you stop it from elsewhere?

Owner question, 2026-12-18: should `notre serve` split into a background backend daemon that the CLI and the web app
start automatically (like opencode's server, or Docker's dockerd/docker split), with serve only the web server? Is
`notre serve` the right name, against `notre web` or similar? And how do you stop serve when it is not in your terminal?

Decision memo, not a decision: nothing here is `DECIDED` until the owner accepts it. Method: megacook (`ask-rephrased`
round 1 on a neutral description to three seats, round 2 on our default, then an `ask-council` round with read access
to this memo and the code). Round material: `.tmp/megacook/2026-12-18/` (ignored). Nothing was implemented, and no test
or dev server ran (the M4 was overloaded).

## Answer

1. **No Docker-style split.** A separate web-server process in front of a backend daemon is the confusion all three
   seats named first; the web UI is static assets and the same WebSocket transport, so it stays mounted in the backend.
2. **Unify the two servers instead, behind one lifecycle noun, in stages.** First one stop/status view over every
   resident process of a home (cheap, now). Then, only if a falsifier spike passes, merge the shared terminal daemon
   and `notre serve` into one home backend whose "server role" (address, web, triggers, chat bridge, relay) one process
   holds at a time. The supervisor stays its own process.
3. **Keep `notre serve`.** It becomes an exact alias of `notre server run`; `notre server` is the canonical group;
   `notre web open` (next to the existing `web login`) ensures the backend and opens the link. No mass rename.
4. **Stopping today**, without any change: see [Stopping a server that is not in your terminal](#stopping-a-server-that-is-not-in-your-terminal-today).

## The current architecture

Three kinds of resident process per home (`NOTRECODE_HOME`), each with its own lifecycle:

| Process                                    | Started by                                             | Scope                                   | Runs triggers, chat bridge, relay | Ends                                                     | Stop command               |
| ------------------------------------------ | ------------------------------------------------------ | --------------------------------------- | --------------------------------- | -------------------------------------------------------- | -------------------------- |
| `notre serve :<port>`                      | a person, an agent, or the unit `serve install` writes | one project (the cwd), `server` profile | yes, the only one                 | Ctrl-C / SIGTERM (drains turns), a takeover, the unit    | none of its own            |
| `notre daemon <home>` (`notre server run`) | the first REPL/TUI (`cli.sharedServer: auto`)          | one runtime per project, any project    | no                                | 5 idle minutes, its home gone, a newer build draining it | `notre server stop`        |
| `notre supervisor <home>`                  | the first `processes.*` call                           | user dev servers in PTYs                | no                                | 10 idle minutes, `processes.shutdown`                    | `notre processes shutdown` |

Evidence:

1. `serve` boots the cwd project and refuses `$HOME` (`apps/cli/src/commands/serve.ts:412-418`); the background streams
   (`triggers.run`, `chatBridge.serve`, `relay.serve`) start only under the `server` profile
   (`packages/runtime/src/profiles.ts:810-853`), so schedules fire only while a `notre serve` runs.
2. One serve per home: `<home>/servers/served.json` (`apps/cli/src/served.ts:51`) and `servers/serve.lock`; a new build
   takes over without interrupting a turn (successor, probation, rollback, keepers; plans/03 "Zero-downtime `notre
   serve` restart"). Only a successor's SIGUSR2 drains. SIGINT and SIGTERM end the server at once
   (`apps/cli/src/commands/serve.ts:524`): warm external CLI sessions keep working under their keepers
   (`handOver(kernel, { warmOnly: true })`, `:560-565`), the other runs are interrupted and the next server resumes
   them from the journal, and a stop that has not ended 30 s later is SIGKILLed (`apps/cli/src/serve-exit.ts`). The
   `serve` help text, "stops it after its turns" (`apps/cli/src/command-table.ts:304`), contradicts this.
3. The shared daemon is keyed by home, build and secret set and idles out (`apps/cli/src/shared-server/daemon.ts:200-213`,
   plans/03 "Shared kernel for terminal sessions", `MUST` 2026-11-26, which also states "Mandatory local services: 0"
   and "no installed or self-updating service").
4. `notre server stop` drains only the shared daemon (`apps/cli/src/shared-server/commands.ts:267`); `notre processes
   shutdown` stops only the supervisor and its processes (`plugins/processes/README.md:23`); `serve install --remove`
   disables the unit and stops the supervisor (`apps/cli/src/command-table.ts:311-313`).
5. Two command groups one letter apart, `serve` and `server`, start and stop different processes.

## Stopping a server that is not in your terminal (today)

| How it runs                          | Stop it                                                                                                             | Notes                                                                                                                                                                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Another terminal, an agent, a script | `kill -TERM "$(jq .pid "${NOTRECODE_HOME:-$HOME/.notrecode}/servers/served.json")"`                                 | Same as Ctrl-C: it stops at once. Warm external CLI turns keep going under their keepers; other runs are interrupted and the next `notre serve` resumes them. `served.json` is the record, `pgrep -fl 'notre serve'` a hint: check the pid is a live `notre serve` first (a record can outlive a crash) |
| The launchd agent (macOS)            | `kill -TERM <pid>` or `launchctl bootout gui/$(id -u)/com.notrecode.serve`; `notre serve install --remove` for good | A clean exit is not restarted (`KeepAlive.SuccessfulExit=false`, `serve-install.ts:112-116`); `RunAtLoad` starts it again at next login unless removed                                                                                                                                                  |
| The systemd user unit (Linux)        | `systemctl --user stop notrecode-serve.service` (or `kill -TERM`); `notre serve install --remove` for good          | `Restart=on-failure` (`serve-install.ts:64`) does not restart a clean exit; an enabled unit starts again at boot or login. `--remove` also stops the supervisor and its dev servers                                                                                                                     |

Not a way to stop it: `notre server stop` (the shared daemon) and `notre processes shutdown` (the supervisor). Its dev
servers keep running after serve stops, by design (owner 2026-12-11); `notre processes shutdown` stops them. The
supervisor's 10-minute idle exit applies only while it runs nothing, so a running dev server keeps it alive.

## References (round 1, blind)

The three seats got a neutral product description (no names, no code) and answered from knowledge. Verbatim answers:
`.tmp/megacook/2026-12-18/r1/{opus,astra,flash}.out`. Products are recalled, not fetched _(recall)_.

| Element                                                 | Best product (seat)                                                                           | notrecode today                                                                                                       | Verdict                                                                           |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| One backend, many clients                               | opencode server + `attach` (Astra), Tailscale tailscaled (Opus, Flash), Syncthing (all three) | two servers, both with a loopback listener (the daemon's carries the project router); only serve has web and triggers | **Adapt**: one home backend, staged (S1)                                          |
| Web UI in the backend process                           | Syncthing, Tailscale `web` (Opus, Flash)                                                      | already in serve's process                                                                                            | **Copy**: keep it there; the Docker split is rejected                             |
| Auto-start on first client, idle exit                   | tmux, Mutagen (Opus), Gradle/Bazel-style daemons                                              | the shared daemon does it; serve does not                                                                             | **Copy** for the backend, with leases instead of a timer alone                    |
| Why-alive leases                                        | all three seats' "one idea" (named leases, `why`)                                             | none                                                                                                                  | **Copy** (S0 shows them, S1 idles out on zero)                                    |
| Stop/status from anywhere                               | Tailscale `status`, Jupyter `server list`, Docker contexts                                    | pid + kill, unit commands                                                                                             | **Copy**: `server status                                                          | stop` over every resident process, unit-aware |
| Service install noun                                    | `mutagen daemon register`, `code tunnel service install`, `brew services`                     | `serve install [--remove]`                                                                                            | **Adapt**: `server install                                                        | uninstall`, `serve install` kept              |
| Upgrade without killing turns                           | nginx reload (Opus)                                                                           | already built (successor, probation, keepers)                                                                         | **Keep** ours; SO_REUSEPORT and fd passing were rejected 2026-12-07 (plans/03)    |
| Docker's root daemon, Ollama's hidden self-updating app | all seats                                                                                     | —                                                                                                                     | **Skip**                                                                          |
| Supervisor folded into the backend                      | Opus, Flash round 1                                                                           | separate, outlives takeovers                                                                                          | **Skip**: dropped by all seats in round 2; it must outlive a takeover             |
| Schedules as launchd/systemd timers running one-shots   | Opus round 1                                                                                  | triggers run in serve                                                                                                 | **Skip for now**: one-shots would re-boot a runtime per tick; recorded as an idea |

## Options

| Option                                                                               | What the user gets                                                         | Cost                                                                 | Verdict                             |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------- |
| A. Status quo plus `serve status                                                     | stop`                                                                      | a stop command; still three processes and the serve/server collision | S                                   | Part of the recommendation (S0)     |
| B. Docker split: backend daemon auto-started, `serve` only the web server            | a fourth process to understand; the web UI is the same transport anyway    | L, and a new process                                                 | **Rejected** (all seats)            |
| C. One home backend: the shared daemon gains the server role; `serve` = `server run` | one thing to start, see and stop; triggers fire whenever the backend is up | XL (below)                                                           | **Recommended**, gated on the spike |
| D. One lifecycle view, processes kept apart (Astra's fallback)                       | one `server status                                                         | stop` over serve, daemon and supervisor; no merge                    | M                                   | **The fallback** if the spike fails |
| E. Rename `serve` to `web`                                                           | a word matching the browser, but the process does far more than the web    | ~3400 mentions in ~1000 files, units, nixfiles                       | **Rejected**                        |

## Recommendation

1. **S0, now (S–M).** New `notre serve status` and `notre serve stop`, and the same view behind `notre server status
   --all`: the serve, each shared-daemon generation and the supervisor. The existing `server status|stop` keep their
   daemon-only scope and JSON contract (scripts, tests and serve's own hint at `serve.ts:557` rely on it) until S2.
   `status` is read-only, never starts anything, has `--json`, and prints pid, build, address, how it runs (terminal,
   agent, unit), draining or not, the why-alive leases, and "enabled triggers but no unit" when true. `stop` needs one
   new piece: `served.json` records no credential and `serve.lock` only a pid (`apps/cli/src/served.ts:19-45`), so S0
   adds an authenticated, owner-only stop operation on the server (like the daemon's `server.drain`) and verifies that
   the pid is a live `notre serve` of this home before any signal. Default stop = today's Ctrl-C semantics (warm turns
   stay under keepers); `--drain` waits for runs to finish their step (the SIGUSR2 path without a successor); `--now`
   (asks, `--yes`) interrupts and names any external CLI turn left to its keeper. Under a unit it goes through
   `launchctl bootout` / `systemctl --user stop` and says it starts again at next login or boot unless `install
   --remove`. The supervisor stops only with `--all`. The lease list lives in one module S1 reuses. Same slice: correct
   the `serve` help text ("stops it after its turns").
2. **S0.5, before any merge code: the falsifier spike (M).** On two builds and two secret sets, with a 1 s schedule and
   a listener writing a tick ledger: (a) an installed owner on build A keeps the role when a terminal on build B attaches
   (the role pid is unchanged); (b) a forced takeover with a successor that dies in probation restores the role; (c) a
   no-unit backend with an enabled schedule does not idle out and offers `install`; (d) a terminal with another secret
   set never runs the owner's triggers; (e) a leaked lease is reaped within its TTL; (f) SIGTERM mid-turn under a unit,
   checked against the run ledger; (g) a one-shot `notre triggers run` (`plugins/triggers/src/cli/triggers.ts`) while
   the role is held; (h) two projects with different trust, plugins and config, the router authenticating before it
   boots a project runtime (`apps/cli/src/shared-server/router.ts`). Pass: 0 duplicate and 0 missing ticks, no
   credential crossover, the turn recovers. Any failure means option D, not C.
3. **S1, if the spike passes (XL).** The shared daemon gains the server role: HTTP listener on the configured address,
   web mount, background streams, claimed by at most one process per home with serve's takeover machinery. Rules:
   1. Triggers run for an explicit, persisted per-home set of projects, not every project the router loaded (serve
      today runs one: its cwd). An existing unit pins `NOTRECODE_PROJECT` and `--profile`
      (`apps/cli/src/commands/serve-install.ts`): S1 backfills that project into the set, or its schedules stop firing.
   2. The role holder's secret set runs the triggers; a terminal with another set stays client-only or in its own
      daemon without the role.
   3. A unit-held role yields only to a unit-started successor or an explicit `server restart`; a terminal on another
      build attaches as a client. With a unit installed, a terminal starts the backend through `launchctl kickstart` /
      `systemctl --user start`, never a detached child.
   4. Idle exit on zero leases: turns, attached terminals, open web or WebSocket clients, enabled triggers, chat bridge
      and relay listeners, `--pin`. Leases carry a reason and a TTL.
   5. A terminal's auto-start binds loopback only; a LAN or tailnet address stays an explicit `server run --host` or
      the installed unit.
   6. The supervisor stays a separate process; `server status|stop` shows and (with `--all`) stops it.
   7. `cli.sharedServer: off|attach`, `--safe`, profile and LKG terminals staying in-process, and the query fallback
      keep working (`apps/cli/src/shared-server/setting.ts`). Unclaimed-run adoption and run recovery move to the role
      holder (today serve adopts them at `serve.ts:538-541` and the daemon defers recovery to a live serve).
   8. Each bind keeps its auth: loopback and tailnet mint the owner token, a public bind still refuses an empty
      `server.tokens`.
4. **S2 naming (S).** `notre server` is the canonical group (`run|start|stop|status|logs|install|uninstall|restart|
   reload|unload`), and `server status|stop` take S0's all-process scope here, with their JSON contract versioned and
   their callers (`apps/cli/src/shared-server/attach.ts` spawning the hidden `server run`, serve's hint, tests) moved
   in the same slice. `notre serve` is an exact alias of `server run` forever, and S0's `serve stop|status` and `serve
   install` stay valid; help shows `serve → server run`. `notre web open` ensures the backend and opens the login link
   (bare `notre web` stays group help). New docs say `server`; old ones are not rewritten.

## Migration cost and what breaks (S1)

| Area           | Today                                                                         | After S1                                                                  | Breaks / work                                                                                                                                              |
| -------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project scope  | serve: the cwd project; refuses `$HOME`                                       | home backend, any project through the router's `?project=`                | the web app picks a project; the `$HOME` refusal goes; triggers need the enrollment set                                                                    |
| Upgrade paths  | two: serve's port takeover; the daemon's per-build slot drain                 | one: serve's takeover for the role, clients reattach                      | `shared-server/daemon.ts` slot keying and `serve-handoff.ts` merge; the per-build slot stays only for client-only daemons                                  |
| State files    | `servers/served.json`, `servers/serve.lock`, the daemon slot dir              | one record and one lock                                                   | readers of both (`web login`, `serve --restart`, `server status`, `apps/cli/src/remote.ts`, nixfiles' cachyos process matcher)                             |
| Units          | `com.notrecode.serve`, `notrecode-serve.service`, `NOTRECODE_SERVE_UNIT`      | same labels (kept for compatibility)                                      | `serve install` writes `server run`; existing units keep working because `serve` stays an alias; their pinned project and profile backfill the trigger set |
| Env vars       | `NOTRECODE_SERVE_{DRAIN,EXIT_GRACE,PROBATION}_MS`, `NOTRECODE_SHARED_SERVER*` | both families read; one documented                                        | none if both are read                                                                                                                                      |
| Memory         | daemon idles 77–79 MB; serve separately                                       | one process; HTTP + web mount loaded lazily                               | a terminal-only user must not pay for the web mount: measure idle RSS before and after                                                                     |
| Process titles | `notre serve :<port>`, `notre daemon <home>`                                  | one title naming the role and leases                                      | `process-titles` tests, nixfiles' matcher, Activity Monitor habits                                                                                         |
| Tests          | `serve-takeover`, `serve-running`, `serve-once`, shared-server system tests   | rewritten around the role                                                 | the largest cost; 244 test files mention `notre serve`                                                                                                     |
| Logs           | `<home>/logs/serve.log` (unit and successors), the daemon's slot log          | one `server logs`                                                         | both files read during the transition                                                                                                                      |
| Docs           | ~3400 `notre serve` mentions in ~1000 files                                   | unchanged (alias)                                                         | only the CLI README's process table and plans/03 change                                                                                                    |
| Principle      | "Mandatory local services: 0"                                                 | still true: nothing starts until a terminal, the web or `server run` asks | enabled triggers keep a backend alive: said in `status` and at enable time                                                                                 |

S0 adds `serve status|stop` and `server status --all`, and changes no existing contract except the corrected help text.
S2 changes `server status|stop`'s scope and JSON, a versioned break with its callers moved in one slice. S1 is the
expensive slice, which is why the spike gates it.

## Council

| Seat                   | Round 1 (blind) | Round 2 (our default) | Round 3 (this memo, read access) |
| ---------------------- | --------------- | --------------------- | -------------------------------- |
| Claude Opus 5.5        | answered        | 7/10                  | 6/10                             |
| GPT 6.3 Astra (medium) | answered        | 8/10                  | 7/10                             |
| DeepSeek 4.1 Flash     | answered        | 8/10                  | 5/10                             |

Astra's first round-1 run hit the first Codex account's usage limit (`r1/astra.failed-quota.out`); it was rerun on the
second Codex account, not substituted.

Round 2 findings folded in: S0 covers every resident process, not only serve (Opus, Astra); the explicit trigger
enrollment set (Opus, Astra); the role holder's secret set (Opus, Astra); a unit-held role does not yield to a terminal
on another build (Opus); unit-aware auto-start (Opus); `status` read-only with `--json` and leases with TTL (Flash);
supervisor stopped only with `--all` (Astra); the spike before the merge (all three). Dropped by the seats themselves:
a new control socket (served.json and the takeover path already are one), folding the supervisor in, any rename.

Round 3 (read access to this memo and the code, median 6) scored the first draft, not this one. All three seats
found the same two factual errors, both confirmed on main and fixed above: SIGTERM does not drain (`serve.ts:524`), and
neither unit restarts a clean exit (`serve-install.ts:64,112-116`). Also folded: S0 must not silently widen the existing
`server stop|status` (all three); `served.json` carries no credential, so S0 needs an authenticated stop (Astra, Flash);
the daemon already binds a loopback listener (Opus); spike cases (f)–(h) and S1 rules 7–8 (Astra, Opus, Flash); unit
project and profile backfill (Flash, Opus); `remote.ts` and the logs in the migration table (Opus). Every seat kept the
shape: no Docker split, no rename, the supervisor apart, S1 gated on the spike. No fourth round: the remaining findings
were facts, now checked against the code, not asks that changed the recommendation. Verbatim answers:
`.tmp/megacook/2026-12-18/r{1,2,3}/`.

## Owner decisions

1. Option C gated on the spike, with D as the fallback, or D directly?
2. A terminal with another secret set: client-only (recommended) or refused?
3. May an installed (unit) server ever yield its role to an unmanaged newer build? Recommended: no.
