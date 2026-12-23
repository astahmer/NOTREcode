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
import { type Cause, Clock, Config, Duration, Effect, FileSystem, Option, Queue, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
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
  terminalOperations,
  terminalResize,
} from './contracts.ts'
import { entries as catalogRows } from './exposures.ts'
import { foregroundCommands } from './foreground.ts'
import { runCodeBlock, runInTerminalCommand, terminalPanel } from './ui-metadata.ts'

export interface TerminalOptions {
  /** How often a follow reads the terminal's log for new output. Default 16 ms: a key's echo should feel immediate. */
  readonly followPollMs?: number | undefined
  /** Lines of the terminal's past output a new follow replays. Default 2 000. */
  readonly replayLines?: number | undefined
}

const ended = (status: Process['status']) => status !== 'running' && status !== 'orphaned'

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

/** A name `notre processes list` reads as whose it is: the thread (or `here`) and a short id. */
const terminalName = (thread: string | undefined, key: string) => `terminal:${thread ?? 'here'}:${key}`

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
      const pollMs = options.followPollMs ?? 16
      const replayLines = options.replayLines ?? 2_000
      const home = Option.getOrElse(yield* Config.option(Config.String('HOME')), () => '/')
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      /** What `shell` runs in the foreground now; an unreadable process table reads as nothing (closing never asks then). */
      const running = (shell: number | null) =>
        shell === null
          ? Effect.succeed([])
          : spawner.string(ChildProcess.make('ps', ['-A', '-o', 'pid=,pgid=,tpgid=,comm='])).pipe(
              Effect.map(table => foregroundCommands({ table, shell })),
              Effect.orElseSucceed(() => []),
            )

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
            const state = { cursor: input.from ?? first.cursor, checkedAt: 0, runningAt: 0, running: '' }
            if (input.from === undefined && first.text !== '') yield* Queue.offer(queue, { _tag: 'Output', text: first.text, cursor: first.cursor })
            // The log is read every tick; the record (one supervisor round trip) only about once a second.
            const loop: Effect.Effect<void, TerminalError | InvokeError, Kernel> = Effect.gen(function* () {
              // About once a second, output or not: what the shell runs in the foreground, sent when it changes.
              const at = yield* Clock.currentTimeMillis
              if (at - state.runningAt > 1_000) {
                state.runningAt = at
                const commands = yield* running(first.process.pid)
                if (commands.join('\n') !== state.running) {
                  state.running = commands.join('\n')
                  yield* Queue.offer(queue, { _tag: 'Running', commands })
                }
              }
              const chunk = yield* readLogFrom(fs, first.process.log, state.cursor)
              if (chunk !== undefined) {
                state.cursor = chunk.cursor
                yield* Queue.offer(queue, { _tag: 'Output', text: chunk.text, cursor: chunk.cursor })
                return yield* loop
              }
              const now = yield* Clock.currentTimeMillis
              if (now - state.checkedAt > 1_000) {
                state.checkedAt = now
                const record = (yield* invoke(processesLogs, { name: input.name, tail: 1 })).process
                if (ended(record.status)) {
                  const rest = yield* readLogFrom(fs, record.log, state.cursor)
                  if (rest !== undefined) yield* Queue.offer(queue, { _tag: 'Output', text: rest.text, cursor: rest.cursor })
                  yield* Queue.offer(queue, { _tag: 'Ended', status: record.status, exitCode: record.exitCode })
                  return
                }
              }
              yield* Effect.sleep(Duration.millis(pollMs))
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
              const invocation = yield* CurrentInvocation
              // The thread's own scope, so `processes.start` resolves that thread's workspace as the directory.
              const asThread = input.thread === undefined ? invocation : { ...invocation, scope: { ...invocation.scope, thread: input.thread } }
              // The thread's workspace, else the person's home (a new terminal window's directory) when no project resolves:
              // `workspace.root` says so by dying, not by failing.
              const cwd =
                input.cwd ??
                (yield* invoke(workspaceRoot, {}).pipe(
                  withInvocation(asThread),
                  Effect.map(resolved => resolved.root),
                  Effect.catchCause(() => Effect.succeed(home)),
                ))
              const started = yield* invoke(processesStart, {
                name: terminalName(input.thread, input.key ?? at.toString(36)),
                command: loginShell,
                cwd,
                terminal: input.size,
              }).pipe(withInvocation(asThread))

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
          run: input => Effect.andThen(requireOwner(terminalInput.id), invoke(processesInput, { name: input.name, data: input.data })),
        }),
        contribute(terminalResize).impl({
          name: 'processes',
          strength: 'default',
          run: input => Effect.andThen(requireOwner(terminalResize.id), invoke(processesResize, { name: input.name, size: input.size })),
        }),
        contribute(terminalFollow).impl({ name: 'processes', strength: 'default', run: input => follow(input) }),
        contribute(terminalClose).impl({
          name: 'processes',
          strength: 'default',
          run: input => Effect.andThen(requireOwner(terminalClose.id), Effect.map(invoke(processesStop, { name: input.name, timeoutMs: 2_000 }), terminalOf)),
        }),
        contributeUi({ plugin: 'terminal', entries: [terminalPanel, runInTerminalCommand, runCodeBlock] }),
      ]
    }),
  })
