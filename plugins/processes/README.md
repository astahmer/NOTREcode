# @notrecode/processes

Long-running processes (dev servers, watchers, `pnpm dev`) owned by a small **detached supervisor per installation**, so
they survive a harness restart and a plugin hot reload. The supervisor is the only writer of the process table (SQLite)
and of the output logs; the plugin finds it, starts it once, and talks to it through a control directory. A new kernel
reattaches to the same supervisor instead of starting a second one.

## Operations (`@notrecode/processes/contracts`)

| Operation                | Kind         | What it does                                                                                                                                                                                                                                                                                          |
| ------------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `processes.start`        | mutation     | Starts `command` (through `/bin/sh`) in `cwd` under the supervisor. Idempotent by `name`: while that name runs, the running record comes back instead of a duplicate. Named `ports` become `NOTRECODE_PORT_<NAME>`.                                                                                   |
| `processes.input`        | mutation     | Types into a process started with `terminal: { cols, rows }` (a shell on a pseudo-terminal): `data` is what a keyboard sends, escapes included. Skips the start lock, so typing never waits on another start.                                                                                         |
| `processes.resize`       | mutation     | Sets a terminal process's size in cells; the shell redraws for it.                                                                                                                                                                                                                                    |
| `processes.prepare`      | mutation     | Makes the supervisor ready so the next start opens at once: starts one when none runs, replaces an idle one from another build, leaves one that runs something alone; starts no command and is safe to call again.                                                                                    |
| `processes.replaceIdle`  | subscription | Internal at server start: emits `{ replaced }` once and ends; replaces an idle supervisor from another build only after the server is ready, never starts one where none runs, and leaves one that runs something, does not answer, or is too old to check alone.                                     |
| `processes.list`         | query        | Every process of the installation: running first, then by name. `thread` keeps only the processes that thread started.                                                                                                                                                                                |
| `processes.running`      | query        | Internal to the thread list: how many jobs run now per thread, terminals left out. Kept until the supervisor changes its table; another machine's last known jobs count, and it is never waited for.                                                                                                  |
| `processes.limits`       | query        | The per-command spawn limits this installation enforces, with each limit's resolved mode and wait bound.                                                                                                                                                                                              |
| `processes.guardAcquire` | mutation     | Internal spawn-guard seam: shell, code-intel and supervised starts claim one slot for a command line before spawning it; answers `Granted`, `Unlimited` or `Refused` with the limit, count and recovery hint.                                                                                         |
| `processes.guardRelease` | mutation     | Internal spawn-guard seam: releases the ticket (or supervised process name) a slot holds; idempotent.                                                                                                                                                                                                 |
| `processes.logs`         | query        | The last `tail` lines of a log plus the record, the byte `cursor` after the text, and whether older output was dropped. Works for a stopped process.                                                                                                                                                  |
| `processes.follow`       | subscription | A `Snapshot` (tail), then an `Append` per new output and a `Status` whenever the status changes. Ends once the process is stopped and its output is drained. Pass `from` to continue without replaying.                                                                                               |
| `processes.stop`         | mutation     | Stops the process and its whole group (SIGTERM, SIGKILL after `timeoutMs`, default 5 s) and keeps the record and log.                                                                                                                                                                                 |
| `processes.restart`      | mutation     | Stops it if needed and starts it again with the same command, cwd, environment and ports; output is appended to the same log.                                                                                                                                                                         |
| `processes.shutdown`     | mutation     | Stops every process and the supervisor itself. Requires `confirm: true`. Owned by the `processes-supervisor` plugin, so it works while `processes` is disabled. Answers only once the supervisor removed its registration, released its lock and exited, so the next start spawns a fresh supervisor. |

A process started with `terminal: { cols, rows }` runs `/bin/sh -c <command>` on a pseudo-terminal the supervisor owns (`src/supervisor/pty.ts`: under Node the prebuilt `@lydell/node-pty`, imported only there and only when a terminal starts, listed in `tooling/tree-rules/node-adapters.ts`; under Bun, which the release binary and its supervisor run on, Bun's own PTY, since node-pty loses the session's output there; `test/pty-runtime.system.test.ts` runs one session in each). Its record says `terminal: true`, its output goes to the same log byte for byte (no header, so a replay redraws the screen), and it survives a page reload or a kernel restart like any process; `processes.stop` hangs it up and ends its group. `test/terminal.system.test.ts` proves keys, size and stop against a real supervisor.

A process remembers the thread whose call started it; `notre processes list --thread <id>` shows only those.

When a pointer, focus or touch reaches a Run in terminal button, the page calls `processes.prepare` with `{}` before the press: it starts the supervisor when none runs and replaces an idle one from another build, starts no shell or other process in it, leaves one that runs something alone, and is safe to call again. Merely opening a thread calls nothing. When a server starts on a home with an idle supervisor of another build, `processes.replaceIdle` runs once in the background after the server is ready and replaces it; a supervisor that runs something is never touched, and one that does not answer or is too old to check is left alone.

With the fleet loaded, `processes.start { placement: { workerId } }` (or `{ labels }`) runs the process on that worker
under the worker's own supervisor, so it outlives the call and the worker session that started it. Its record carries
`worker`, and `cwd`/`log` are paths there; `logs`, `follow`, `stop`, `restart` and `list` reach it from the host by
name, and a portal on it goes through `fleet.tunnel`. A list for one `thread` asks only the machines that hold a process of
that thread; when a machine stops answering, what was running there is listed as `unknown`, never left out, also after this server started again (`<dataDir>/fleet/placed-processes.json`, without any `env`); `notre fleet host-forget` takes a machine's processes off the list. Without the fleet a placed start is refused.

A record carries `status` (`running`, `exited`, `failed`, `stopped`, `orphaned`, `lost`, `unknown`), `pid`, `exitCode`, `restarts`,
`restart: { policy, maxRestarts }`, `startedAt`/`updatedAt`, and the absolute `log` path. Every error is a
`Schema.TaggedError` with a recovery `hint`: `ProcessNotFound`, `ProcessStartFailed`, `ProcessSignalFailed`,
`ProcessStorageFailure`, `ProcessRequestInvalid`, `ProcessControlFailure`, `SupervisorUnavailable`. A destructive call without `confirm: true` is rejected by the kernel as `InvalidInput` (the field is `Schema.Literal(true)`).

`restart.policy` is `never` (default), `on-failure` (restart a nonzero exit) or `always`; `maxRestarts` defaults to 3
and the supervisor backs off 1 s between attempts. The decision is the pure `decideRestart` function, unit-tested.

## Plugin, options

`processesPlugin(options?)`:

- `home`: where `<home>/processes` lives. Default `NOTRECODE_HOME`, else `$HOME/.notrecode` (the same rule
  `packages/runtime` uses). Tests and other installations pass it explicitly.
- `requestTimeoutMs` (10 s), `spawnTimeoutMs` (15 s): bounds on one control request and on a freshly spawned supervisor.
- `supervisorIdleExitMs` (10 min): a supervisor that runs nothing and handled no request for this long stops, so one whose serve is gone does not outlive it; the next call spawns a new one (`test/supervisor-idle-exit.test.ts`). It also stops when its home is deleted.
- `followPollMs` (100 ms): how often `processes.follow` asks the supervisor and the log for changes.
- `command`: spawn a specific program instead of the TypeScript supervisor entry, for a bundled installation.
- `terminalNotifications` (true), `notifyPollMs` (1000 ms): terminal notification escapes, below.
- `limits`: per-command limits for processes notrecode spawns or that its threads own, e.g. `{ command: 'tsrs', max: 1 }`,
  `{ command: 'vitest', max: 1, mode: 'queue', waitMs: 30000 }`, `{ command: 'pnpm install', max: 1 }`. A command line
  matches by program or leading words (paths and `.mjs`/`.cjs`/`.js` extensions ignored, case-insensitive). `mode: 'refuse'`
  (default) fails the spawn at once; `mode: 'queue'` waits up to `waitMs` (default 60 000 ms) for a slot. Shell, language
  servers and supervised starts claim a slot through `processes.guardAcquire` and release it when the child ends or the
  process stops; a supervised process already running under the supervisor counts even after a kernel restart. Refusals
  carry the limit, the running count and a recovery hint naming the config setting and `notre machine end-surplus`.

### Terminal notifications

A process that prints an OSC 9, OSC 99 or OSC 777 notification escape (a dev server saying it is ready, a test watcher
saying it failed) gets an inbox row for whoever started it. `processes.logs` and `processes.follow` strip those escapes
from the text they return (an escape cut in half is held back: the returned `cursor` stops before it). At
`processes.start` the plugin records the caller's human (an agent's `onBehalfOf`) and thread in
`<home>/processes/attention.json`, with the log's current size, so old output never notifies; a background scan (sleeps
first, every `notifyPollMs`) reads only what each tracked log appended and calls `notifications.terminal` with source
`{ kind: 'process', id: <name> }`. The cursor survives a restart. Without the inbox plugin the scan only advances its
cursors. `terminalNotifications: false` stops the scan; the escapes are still stripped. The CLI's
`plugins.builtin.processes.config` takes both options.

Setup needs `FileSystem`, `Path` and `ChildProcessSpawner` (all in `@effect/platform-node`'s `NodeServices.layer`) and
attaches to an existing supervisor when there is one; it never spawns during setup. `cwd` defaults to the
`workspace.root` (`@notrecode/tools-core`) of the thread the start names, else of the calling thread, and the recipe of a thread workspace reaches a process through the
`env`/`ports` a caller passes: `env: (await workspaces.recipe).environment`, or `ports` from the same view.

```ts
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernel } from '@notrecode/kernel/kernel'
import { processesPlugin } from '@notrecode/processes'
import { processesFollow, processesLogs, processesStart, processesStop } from '@notrecode/processes/contracts'
import { Effect, Stream } from 'effect'

const program = Effect.gen(function* () {
  const kernel = yield* makeKernel([processesPlugin({ home: '/Users/me/.notrecode' })])
  const server = yield* kernel.invoke(processesStart, { name: 'web', command: 'pnpm dev', env: { NODE_ENV: 'development' } })
  // server.status is 'running' and server.pid names the shell; killing it takes the whole group with it.
  const logs = yield* kernel.invoke(processesLogs, { name: 'web', tail: 50 })
  yield* kernel.stream(processesFollow, { name: 'web', tail: 20 }).pipe(Stream.take(20), Stream.runDrain)
  const stopped = yield* kernel.invoke(processesStop, { name: 'web' })
})

program.pipe(Effect.scoped, Effect.provide(NodeServices.layer))
```

## Preview panel

`Preview` (panel kind `preview`, one per thread, beside it) is a browser for the web app a thread builds: address bar,
Back, Forward, Reload, Open in a new tab, a desktop or 390 px width, and the thread's dev servers. Borrowed from the
Codex app's and Claude Code desktop's in-app browser (beside the conversation) and VS Code's Simple Browser (toolbar).

1. Every address is checked with `processes.probe` before it is framed: one headers-only GET from the server, read
   against `X-Frame-Options` and CSP `frame-ancestors` for the page's own origin. `refused` shows the header and Open
   in a new tab, `unreachable` says the server stopped and offers the dev servers, an https page framing http says
   so. DSH's Browser tab drew these as a grey frame (cached probe, typed addresses never probed).
2. `localhost` from a page reached over the network means the server's machine (the page's host), never the viewer's.
3. Same-origin pages are framed without `allow-same-origin`, so they cannot reach the GUI's storage.
4. The address, Back/Forward history and width are the panel's params (`IslandEvents.ParamsChanged`): the layout saves
   them, so a new load of the app restores the page.
5. Agents: `page.processes.preview.open { url }` loads an address in the focused thread's preview (an open one is
   retargeted, `PanelKind.retargets`), `page.processes.preview.reload {}` loads it again.

Evidence: [desktop](artifacts/preview-desktop.png), [phone](artifacts/preview-phone.png),
[refused](artifacts/preview-refused-desktop.png).

## Design decisions

1. **Supervisor owns the processes, the plugin owns nothing.** A detached Node process (`src/supervisor/daemon.ts`,
   spawned with `effect/process`, its own process group, `unref`ed so the spawner's scope release cannot kill it) holds
   the children and writes the process table (SQLite, WAL) and the per-process log files under
   `<home>/processes`. Reloading the plugin or restarting the kernel changes who talks to it, not what runs.
2. **Files are the control channel, not a socket.** A request is written atomically to
   `<home>/processes/control/<id>.req` and its answer read from `<id>.res`. No port to allocate, no credential to pass,
   no half-open socket after a crash; the supervisor can die between write and read without corrupting anything, and
   stale request files are swept after an hour. The cost is a ~15-30 ms round trip per call, which process management
   does not notice.
3. **One supervisor per installation, elected by a lock file.** The supervisor creates `supervisor.lock` with `O_EXCL`
   and writes `supervisor.json` (pid, protocol, home) atomically; a second one exits `busy` after asking the first over
   the control directory. A stale lock whose pid is gone is taken over. The plugin's `ensure` pings before spawning, so
   concurrent first calls still start exactly one supervisor.
4. **Children are detached too, and stop kills the group.** Every command is spawned in its own process group with
   `effect/process`, so `processes.stop` ends the whole tree (`pnpm dev` plus the Vite it spawned) rather than only the
   shell; closing the session scope does the same. Output is appended to one file per record, so `logs` and `follow`
   never need the supervisor for bytes, only for the record.
5. **Reattach is the normal path.** A restarted kernel finds the registration, pings it, and uses the same supervisor;
   the test that proves it compares the registration pid before and after a second kernel and checks the process keeps
   ticking. A supervisor that dies while children run leaves them alive: on its next start they are marked `orphaned`
   (still running, output no longer captured) and `processes.stop` can end them by process group.
   A supervisor another build started is used too while both speak the same protocol, for a start as well: a CLI and a
   server of different builds take turns on one home. Only a start replaces it, only when nothing runs, and the
   supervisor counts once more itself before it stops (`idleShutdown` in its registration). One started before that
   check existed is never stopped for a start; it stops by itself after its idle time.
6. **Logs are read from the end.** `processes.logs` reads at most 256 KiB back from EOF, drops the partial first line
   and reports `truncated`; `processes.follow` reads only the bytes after its cursor and caps a chunk, so a server that
   has been logging for days answers in bounded time. Log files are never truncated by the plugin, so a cursor stays
   valid across a restart.
7. **Start is idempotent and reports spawn failures.** `start` waits until the child reports its pid (or 10 s), so a
   missing `cwd` is a `ProcessStartFailed` with the reason, not a record that silently never runs. A dead record is
   reused for the new run (same log, counters reset); a running one is returned untouched.
8. **The environment is inherited, secrets included.** A dev server needs the real environment (`DATABASE_URL`, tokens).
   `tools-core`'s agent shell strips credential-looking names; a process the user started explicitly does not. `env` is
   merged over the supervisor's own environment, and `ports` are exported as `NOTRECODE_PORT_<NAME>`.

## Design: the panel

Running first with a state dot (Docker Desktop); a process is named by what it is and the thread that started it, never
by an id (VS Code's terminals), the command muted, its port a link to `http://localhost:<port>`, the restart count when
above zero (PM2). Exited, failed and stopped processes fold into one "N finished" group whose rows keep the line saying
why they ended, with Restart and Logs and no Stop. CPU and memory graphs belong to the Host panel. Start starts the process
for the thread the page acts on, the last one in front, and for none while there is none.

## Tests

`pnpm exec vitest run plugins/processes/test`

## Open

1. **The supervisor entry is TypeScript, except in the Node bundle and a compiled binary.** A source checkout spawns
   `node <src/supervisor/daemon.ts>` and relies on Node's type stripping and the workspace's `node_modules`. Neither a
   compiled `notre` nor `node dist/notre.mjs` can run that file, so both re-enter their own entry as `__supervisor --home
   <home>`, which loads the same daemon module from the bundle (`apps/cli/src/main.ts`, `supervisor/entry.ts`); that
   re-entry is proven from a bundle copied out of the checkout by
   [`apps/cli/test/bundle-processes.system.test.ts`](../../apps/cli/test/bundle-processes.system.test.ts) (start a supervisor,
   run and stop a process through it, no supervisor left behind) and from a compiled binary by
   [`apps/cli/test/build-targets.system.test.ts`](../../apps/cli/test/build-targets.system.test.ts). Any other
   build (an npm install that ships only JS, a copy without its script) must pass `processesPlugin({ command })` pointing
   at a built entry; the plugin does not build one itself. Without one, `processes list` answers the empty table (nothing
   can run there) and `processes start` fails at once with `this build has no supervisor entry` and how to run it from a
   source checkout (it used to wait 15 s and point at a `supervisor.log` nobody wrote; dogfooding F17). A supervisor that
   exits before logging is reported with the command to run it by hand instead of the log.
2. **No owner handoff ticket.** The plugin reattaches through the registration without proving who owns the
   installation; a second notrecode process with the same `NOTRECODE_HOME` shares the supervisor deliberately. Giving one
   caller exclusive ownership (opencode's handoff ticket) is not implemented.
3. **`orphaned` is a dead end for output.** Children left by a supervisor crash keep running but their pipes are gone;
   the record says so and `stop` can end them, but their output is lost. Re-adopting a pid's stdout is not possible
   without a PTY.
4. **`processes.follow` does not use the kernel's generation-change resume.** A subscription with
   `onGenerationChange: 'restart'` never completes (the kernel's `switchMap` over generations outlives the inner
   stream), so follow uses the default `keep`: an open follow keeps the generation it started with, which still works
   because the supervisor is external, and a caller that reconnects passes `from: cursor` to avoid a replay.
5. **One supervisor per home and one request at a time per mutation.** Mutations share a semaphore, so a slow `start`
   (up to 10 s) delays a concurrent `stop`; polling reads are not blocked. Multi-installation sharing beyond that is
   out of scope.
6. **No PTY.** Output is combined stdout/stderr bytes; a program that behaves differently without a TTY (colors,
   spinners) sees no TTY. Interactive input is not supported.
7. **A killed supervisor is noticed within 30 s, not at once.** `processes.watch` reads the table when the supervisor's
   mark (`processes.mark`, rewritten after each write) moved, and every 30 s in any case; a supervisor that was killed
   moves nothing. Starts, stops, exits and restarts are seen at the next look, within 2 s.
8. **Windows is untested.** Process groups, `/bin/sh` and detached spawns are POSIX behavior; the code compiles
   everywhere but only macOS/Linux are exercised.
9. **A placed process carries less than a local one.** `processes.start { placement }` runs it under the worker's
   own supervisor (`plugins/fleet/src/remote-processes.ts`), but `processes.input`/`resize` do not reach it, the spawn
   limits are not applied to it, `processes.follow` polls the worker every 250 ms and does not strip escapes, and which
   worker runs a name is remembered per generation only: a restarted host asks every connected worker for it,
   and one started before the restart on a machine that is away is listed as `unknown` until that machine answers.
   `processes.watch` tells a start, stop or restart made from here at once, but one that ends on its own within 30 s;
   a thread's process rows read the list every 2 s while one of theirs is placed. A list does not wait for a machine whose last answer was
   empty: what that machine turns out to run is on the next list, and `processes.watch`, which the Processes panel
   follows, tells it when the answer arrives.
10. **Any caller may stop any process.** Operations are not scoped per thread or participant: an agent in one workspace
    can stop another workspace's server. `processes.start` names are installation-wide, which is what makes restart
    recovery and idempotency simple, and the approval plugin can be pointed at these operation ids if a stricter policy
    is needed (`approvalsPlugin({ commands: ['processes.start', 'processes.stop'] })`).
11. **A pid can be reused between a record and its stop.** `processes.stop` signals the pid the record holds; if that
    process died and the OS handed its pid to an unrelated one, the signal reaches the unrelated one. The window is the
    orphaned record's lifetime, and the process group makes it narrower (the group leader must be reused too). No guard
    is implemented: a pid-reuse check would need a start-time comparison against the record, which the schema does not
    carry. `leftovers` inherits the same risk by calling this operation, so it adds no second signal path.
