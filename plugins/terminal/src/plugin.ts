import { Host } from '@notrecode/host/host'
import { contribute } from '@notrecode/kernel/contribution'
import { type InvokeError } from '@notrecode/kernel/errors'
import { CallerSession, callerRootedAtOwner, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { invoke, type Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { type Process, processesInput, processesList, processesLogs, processesResize, processesStart, processesStop } from '@notrecode/processes/contracts'
import { readLogFrom } from '@notrecode/processes/log'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { type Cause, Clock, Config, Effect, FileSystem, Option, Queue, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import {
  type Terminal,
  type TerminalError,
  type TerminalEvent,
  TerminalRefused,
  terminalClose,
  terminalFollow,
  terminalInput,
  terminalList,
  terminalOpen,
  terminalAppsQuery,
  terminalOpenApp,
  terminalOperations,
  terminalResize,
  terminalRun,
} from './contracts.ts'
import { foundApps, openApp, type TerminalAppDefinition } from './apps.ts'
import { entries as catalogRows } from './exposures.ts'
import { FollowPace, FollowWakes } from './follow-pace.ts'
import { makeRunInTerminal, terminalName } from './run-in-terminal.ts'
import { makeShellReader } from './shell-reader.ts'
import { type TerminalAppId, TerminalAppRefused, terminalAppSetting } from './terminal-app.ts'
import {
  localButtons,
  openCodeBlockInApp,
  openInAppCommand,
  runCodeBlock,
  runCodeBlockAgain,
  runInNewTerminalCommand,
  runInTerminalCommand,
  showTerminalCommand,
  terminalPanel,
} from './ui-metadata.ts'

export interface TerminalOptions {
  /** How often a follow reads the terminal's log for new output. Default 16 ms: a key's echo should feel immediate. */
  readonly followPollMs?: number | undefined
  /**
   * How often it reads the log once the terminal has been quiet for a few seconds (`follow-pace.ts`). Default 250 ms:
   * typing into the terminal goes back to `followPollMs` at once, so only output nobody asked for can come this late.
   */
  readonly followIdlePollMs?: number | undefined
  /** Lines of the terminal's past output a new follow replays. Default 2 000. */
  readonly replayLines?: number | undefined
  /** The command line a terminal runs. Default: the person's own `$SHELL` as a login shell. */
  readonly shell?: string | undefined
  /** How long a shell may take to show its prompt before Run in terminal stops waiting for it. Default 5 s. */
  readonly startupMs?: number | undefined
  /** How long Run in terminal waits for the first prompt of a terminal it opened; the tab says so meanwhile. Default 30 s. */
  readonly newShellMs?: number | undefined
  /** How long a new terminal named by `terminal.run`'s `key` waits for its panel to resize it before typing. Default 2 s. */
  readonly sizedWaitMs?: number | undefined
  /** The terminal app Open in <app> starts, when this machine has it. Default Ghostty when it is installed, else Terminal (`apps.ts`). */
  readonly app?: TerminalAppId | undefined
  /** The apps looked for; a host, or a test, replaces the table. */
  readonly apps?: ReadonlyArray<TerminalAppDefinition> | undefined
  /** The platform's name, as `host-open` reads it: `darwin`, `linux`, `win32`. Default this machine's. */
  readonly platform?: string | undefined
  /** How long Open in <app> waits for the app's program to exit before calling it started. Default 3 s. */
  readonly launchTimeoutMillis?: number | undefined
}

const ended = (status: Process['status']) => status !== 'running' && status !== 'orphaned' && status !== 'unknown'

const terminalOf = (record: Process): Terminal => ({
  name: record.name,
  thread: record.thread,
  cwd: record.cwd,
  status: record.status,
  pid: record.pid,
  startedAt: record.startedAt,
})

/** A login shell: the person's own `$SHELL`, with their profile, as a new terminal window opens it. */
const loginShell = 'exec "${SHELL:-/bin/sh}" -l'

/**
 * One command as the terminal's own process, in the person's shell with their profile: the terminal ends when it does,
 * with its exit code. The command is one quoted word, so nothing in it reaches the shell that starts theirs.
 */
const commandShell = (command: string) => `exec "\${SHELL:-/bin/sh}" -lc '${command.replaceAll("'", `'\\''`)}'`

/**
 * The caller is the installation owner: its live session says so, or it is an in-process caller rooted at the owner (the
 * same test `webmcp` uses). A non-loopback bind always has sessions: without web-auth `notre serve` binds loopback only.
 */
const ownerCalls = Effect.fn('terminal owner check')(function* (operation: string) {
  const session = yield* CallerSession
  if (session === undefined) return yield* callerRootedAtOwner
  return yield* session.check(operation).pipe(
    Effect.map(authority => authority.owner),
    Effect.catch(() => Effect.succeed(false)),
  )
})

const requireOwner = (operation: string) =>
  Effect.flatMap(ownerCalls(operation), owner =>
    owner
      ? Effect.void
      : Effect.fail(
          new TerminalRefused({
            message: 'only the owner of this installation can use its terminals',
            hint: 'Open the page as the owner (`notre serve` prints the owner’s link), or run the shell on the machine itself.',
          }),
        ),
  )

/**
 * The caller reached us from a page on this machine: the live session says so (`local`, filled by the transport from the
 * upgrade's peer and proxy headers, and on `POST /invoke` from the request's own peer and headers). A relay or an
 * in-memory pipe says nothing, and nothing is taken for this machine: Open in <app> opens a window where the server sits,
 * so silence is a refusal.
 */
const pageIsHere = Effect.map(CallerSession, session => session?.local === true)

/**
 * A terminal panel's server half: a login shell on a pseudo-terminal the processes supervisor owns, so it outlives the
 * page, the kernel and a server restart, and lists and stops like any process. Owner only: a shell is the machine.
 */
export const terminalPlugin = (options: TerminalOptions = {}) =>
  definePlugin({
    id: 'terminal',
    version: '0.1.0',
    operations: terminalOperations,
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const pace = new FollowPace({ activePollMs: options.followPollMs ?? 16, idlePollMs: options.followIdlePollMs ?? 250 })
      const wakes = new FollowWakes()
      const replayLines = options.replayLines ?? 2_000
      const home = Option.getOrElse(yield* Config.option(Config.String('HOME')), () => '/')
      const shells = yield* makeShellReader
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const host = yield* Host
      const platform = options.platform ?? host.platform
      const launchTimeoutMillis = options.launchTimeoutMillis ?? 3_000
      /**
       * The app Open in <app> would start, read once at load: the one the setting names when this machine has it, else the
       * first found, and nothing on a machine that is not macOS. A folder that cannot be read is no app, never a reason for
       * the whole plugin to fail: the terminal and Run in terminal keep working.
       */
      const appFound = yield* foundApps({ fs, home, apps: options.apps }).pipe(Effect.orElseSucceed(() => []))
      const appHere =
        platform !== 'darwin' ? undefined : ((options.app === undefined ? undefined : appFound.find(app => app.id === options.app)) ?? appFound[0])
      // A forwarded localhost port looks local too. Name the destination or omit the shortcut.
      const machine = appHere === undefined ? undefined : (yield* host.hostname)?.trim()

      /** The caller's invocation in the thread's own scope, so what it calls resolves that thread's workspace. */
      const inThread = (thread: string | undefined) =>
        Effect.map(CurrentInvocation, invocation => (thread === undefined ? invocation : { ...invocation, scope: { ...invocation.scope, thread } }))

      /** The thread's workspace folder; none when no project resolves: `workspace.root` says so by dying, not by failing. */
      const folderOf = (thread: string | undefined) =>
        Effect.flatMap(inThread(thread), asThread =>
          invoke(workspaceRoot, {}).pipe(
            withInvocation(asThread),
            Effect.map(resolved => Option.some(resolved.root)),
            Effect.catchCause(() => Effect.succeedNone),
          ),
        )

      /** The folder a shell starts in: the thread's, else the person's home, as a new terminal window's. */
      const workspaceOf = (thread: string | undefined) =>
        Effect.map(
          folderOf(thread),
          Option.getOrElse(() => home),
        )

      const runner = yield* makeRunInTerminal({
        shells,
        workspaceOf,
        startupMs: options.startupMs ?? 5_000,
        newShellMs: options.newShellMs ?? 30_000,
        sizedWaitMs: options.sizedWaitMs ?? 2_000,
        wake: name => wakes.wake(name),
      })

      const terminals = (thread: string | undefined) =>
        Effect.map(invoke(processesList, thread === undefined ? {} : { thread }), records =>
          records
            .filter(record => record.terminal)
            .toSorted((a, b) => b.startedAt - a.startedAt)
            .map(terminalOf),
        )

      const follow = (input: { readonly name: string; readonly from?: number | undefined }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* requireOwner(terminalFollow.id)
            const queue = yield* Queue.bounded<TerminalEvent, TerminalError | InvokeError | Cause.Done>(256)
            const first = yield* invoke(processesLogs, { name: input.name, tail: replayLines })
            const wake = yield* wakes.register(input.name)
            const state = {
              cursor: input.from ?? first.cursor,
              checkedAt: 0,
              runningAt: 0,
              running: '',
              waiting: runner.waiting(input.name),
              activeAt: yield* Clock.currentTimeMillis,
            }
            if (input.from === undefined && first.text !== '') yield* Queue.offer(queue, { _tag: 'Output', text: first.text, cursor: first.cursor })
            // A remounted panel can still show the wait that ended while it was away.
            yield* Queue.offer(queue, { _tag: 'Waiting', until: state.waiting })
            // The log is read every tick; the record (one supervisor round trip) only about once a second, less when quiet.
            const loop: Effect.Effect<void, TerminalError | InvokeError, Kernel> = Effect.gen(function* () {
              const waiting = runner.waiting(input.name)
              if (waiting !== state.waiting) {
                state.waiting = waiting
                yield* Queue.offer(queue, { _tag: 'Waiting', until: waiting })
              }
              // On the same slower beat, output or not: what the shell runs in the foreground, sent when it changes. An
              // unreadable process table reads as nothing (closing never asks then).
              const at = yield* Clock.currentTimeMillis
              if (at - state.runningAt > pace.checkMs(at - state.activeAt)) {
                state.runningAt = at
                const commands = (yield* shells.foreground(first.process.pid))?.commands ?? []
                if (commands.length === 0) yield* runner.settled(input.name)
                if (commands.join('\n') !== state.running) {
                  state.running = commands.join('\n')
                  yield* Queue.offer(queue, { _tag: 'Running', commands })
                }
              }
              const chunk = yield* readLogFrom(fs, first.process.log, state.cursor)
              if (chunk !== undefined) {
                state.cursor = chunk.cursor
                state.activeAt = at
                yield* Queue.offer(queue, { _tag: 'Output', text: chunk.text, cursor: chunk.cursor })
                return yield* loop
              }
              const now = yield* Clock.currentTimeMillis
              if (now - state.checkedAt > pace.checkMs(now - state.activeAt)) {
                state.checkedAt = now
                const record = (yield* invoke(processesLogs, { name: input.name, tail: 1 })).process
                if (ended(record.status)) {
                  const rest = yield* readLogFrom(fs, record.log, state.cursor)
                  if (rest !== undefined) yield* Queue.offer(queue, { _tag: 'Output', text: rest.text, cursor: rest.cursor })
                  yield* Queue.offer(queue, { _tag: 'Ended', status: record.status, exitCode: record.exitCode })
                  return
                }
              }
              if (yield* wake.within(pace.pollMs(now - state.activeAt))) state.activeAt = yield* Clock.currentTimeMillis
              return yield* loop
            })
            yield* loop.pipe(Effect.matchEffect({ onFailure: error => Queue.fail(queue, error), onSuccess: () => Queue.end(queue) }), Effect.forkScoped)

            return Stream.fromQueue(queue)
          }).pipe(Effect.withSpan('terminal follow')),
        ).pipe(Stream.scoped)

      return [
        whenLoaded(exposeTools({ name: 'terminal-catalog', defaults: true, entries: catalogRows })),
        contribute(terminalOpen).impl({
          name: 'processes',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              yield* requireOwner(terminalOpen.id)
              const at = yield* Clock.currentTimeMillis
              const cwd = input.cwd ?? (yield* workspaceOf(input.thread))
              const started = yield* invoke(processesStart, {
                name: terminalName(input.thread, input.key ?? at.toString(36)),
                command: input.command === undefined ? (options.shell ?? loginShell) : commandShell(input.command),
                cwd,
                terminal: input.size,
              }).pipe(withInvocation(yield* inThread(input.thread)))

              return terminalOf(started)
            }).pipe(Effect.withSpan('terminal open')),
        }),
        contribute(terminalList).impl({
          name: 'processes',
          strength: 'default',
          run: input => Effect.andThen(requireOwner(terminalList.id), terminals(input.thread)),
        }),
        contribute(terminalInput).impl({
          name: 'processes',
          strength: 'default',
          run: input =>
            Effect.andThen(
              requireOwner(terminalInput.id),
              runner
                .inputLock(input.name)
                .withPermit(Effect.andThen(runner.beforeInput(input.name, input.data), invoke(processesInput, { name: input.name, data: input.data }))),
            ).pipe(Effect.tap(() => wakes.wake(input.name))),
        }),
        contribute(terminalRun).impl({
          name: 'processes',
          strength: 'default',
          run: input => Effect.andThen(requireOwner(terminalRun.id), runner.run(input)),
        }),
        contribute(terminalResize).impl({
          name: 'processes',
          strength: 'default',
          run: input =>
            Effect.andThen(requireOwner(terminalResize.id), invoke(processesResize, { name: input.name, size: input.size })).pipe(
              Effect.tap(() => runner.resized(input.name)),
            ),
        }),
        contribute(terminalFollow).impl({ name: 'processes', strength: 'default', run: input => follow(input) }),
        contribute(terminalClose).impl({
          name: 'processes',
          strength: 'default',
          run: input =>
            Effect.andThen(requireOwner(terminalClose.id), Effect.map(invoke(processesStop, { name: input.name, timeoutMs: 2_000 }), terminalOf)).pipe(
              // The panels following it learn that it ended at once, however quiet it was.
              Effect.tap(() => wakes.wake(input.name)),
            ),
        }),
        contribute(terminalAppsQuery).impl({
          name: 'processes',
          strength: 'default',
          run: () =>
            Effect.map(Effect.andThen(requireOwner(terminalAppsQuery.id), pageIsHere), here => ({
              here,
              app: appHere === undefined ? null : { id: appHere.id, title: appHere.title },
              setting: terminalAppSetting,
            })),
        }),
        contribute(terminalOpenApp).impl({
          name: 'processes',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              // A window opens on the server's screen, so a page from another machine is refused here, not only hidden.
              if (!(yield* pageIsHere))
                return yield* new TerminalAppRefused({
                  message: 'Open in <app> opens a window on the machine this server runs on, and this call did not come from a page on that machine.',
                  hint: 'Open the page from that machine, or open the folder yourself where it lives.',
                })
              yield* requireOwner(terminalOpenApp.id)
              // The button promises the thread's folder: with none there is nothing to open, and the home folder is not it.
              const folder = yield* folderOf(input.thread)
              if (Option.isNone(folder))
                return yield* new TerminalAppRefused({
                  message: 'This thread has no folder to open.',
                  hint: 'Pick a project under Where the thread works, then try again.',
                })
              return yield* openApp({
                fs,
                spawner,
                platform,
                home,
                folder: folder.value,
                app: options.app,
                apps: options.apps,
                timeoutMillis: launchTimeoutMillis,
              })
            }),
        }),
        contributeUi({
          plugin: 'terminal',
          entries: [
            terminalPanel,
            runInTerminalCommand,
            runInNewTerminalCommand,
            showTerminalCommand,
            runCodeBlock,
            runCodeBlockAgain,
            openInAppCommand,
            // Only load the locality check when the menu can offer a desktop app.
            ...(appHere === undefined || !machine ? [] : [localButtons, openCodeBlockInApp(appHere.title, machine)]),
          ],
        }),
      ]
    }),
  })
