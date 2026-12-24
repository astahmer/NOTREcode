import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsList } from '@notrecode/runs'
import { messagesSend, threadsCreate, type Message } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Option, Path, Queue, Schedule, Schema, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { KeeperClient } from '../src/keeper/client.ts'
import { decodeKeeperEnd } from '../src/keeper/wire.ts'
import { scratch, textOf } from './harness.ts'
import { type TurnServerCommand, TurnServerEvent, type TurnServerOptions } from './turn-server.ts'

/** One home with a warm fake Claude session, and other servers of that home in processes of their own. */

export const eventually = <A, E, R>(what: string, read: Effect.Effect<A, E, R>, until: (value: A) => boolean) =>
  Effect.suspend(() => {
    let last: A | undefined

    return read.pipe(
      Effect.tap(value => Effect.sync(() => (last = value))),
      Effect.repeat({ schedule: Schedule.spaced('50 millis'), until }),
      Effect.timeoutOrElse({
        duration: '20 seconds',
        orElse: () => Effect.die(new Error(`never seen: ${what}; last: ${JSON.stringify(last)?.slice(0, 4000)}`)),
      }),
    )
  })

export const countOf = (messages: ReadonlyArray<Message>, text: string) => textOf(messages).split(text).length - 1

/** The CLI sessions a home keeps, by the id of their keeper. */
export const sessionsOf = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names = yield* fs.readDirectory(path.join(home, 'agent-runtimes', 'keepers'))

    return names.flatMap(name => (name.endsWith('.spool.jsonl') ? [name.replace(/\.spool\.jsonl$/, '')] : []))
  })

/** Ends every session a test left warm. */
export const reapSessions = (home: string) =>
  Effect.flatMap(sessionsOf(home), ids =>
    Effect.forEach(
      ids,
      runId => Effect.flatMap(KeeperClient.find({ home, runId }), record => (Option.isSome(record) ? KeeperClient.reap(record.value) : Effect.void)),
      { discard: true },
    ),
  ).pipe(Effect.ignore)

/** Leases short enough for a case that waits for a killed server's to lapse. */
export const shortLease = { lease: 1_500, heartbeat: 300, timerPollInterval: 300 }

/**
 * A home whose fake CLI writes down each start and each message it reads. A message with LATE is answered once `late`
 * exists, a background task reports once `tasks` and then `report` exist, and the command that report runs ends at `call`.
 */
export const turnHome = Effect.gen(function* () {
  const dirs = yield* scratch
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const beside = (name: string) => path.join(path.dirname(dirs.home), name)
  const script = yield* path.fromFileUrl(new URL('./fixtures/fake-claude-warm.mjs', import.meta.url))
  const claude = beside('claude')
  yield* fs.writeFileString(
    claude,
    `#!/bin/sh\nexec env FAKE_WARM_INPUTS='${beside('inputs')}' FAKE_WARM_LATE_GATE='${beside('late')}' FAKE_CLI_SPAWNS='${beside('spawns')}' FAKE_WARM_TASK_GATE='${beside('tasks')}' FAKE_WARM_REPORT_GATE='${beside('report')}' FAKE_WARM_CALL_GATE='${beside('call')}' '${process.execPath}' '${script}' "$@"\n`,
  )
  yield* fs.chmod(claude, 0o755)
  yield* Effect.addFinalizer(() => reapSessions(dirs.home))
  const linesOf = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map(text => text.trim().split('\n')),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    )
  const read = linesOf(beside('inputs'))
  /** How the home's one session was asked to end, and what came of it. */
  const ends = Effect.gen(function* () {
    // Only the end log stays once a session ended.
    const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
    const log = (yield* fs.readDirectory(keepers)).find(name => name.startsWith('session-') && name.endsWith('.end.jsonl'))
    const lines = log === undefined ? [] : yield* linesOf(path.join(keepers, log))

    return lines.flatMap(line => Option.toArray(Option.map(decodeKeeperEnd(line), end => ({ cause: end.cause, usedBy: end.usedBy }))))
  })

  return {
    dirs: { ...dirs, claudeBinary: claude },
    options: { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } },
    read,
    ends,
    starts: linesOf(beside('spawns')),
    answerLate: fs.writeFileString(beside('late'), ''),
    endTask: fs.writeFileString(beside('tasks'), ''),
    report: fs.writeFileString(beside('report'), ''),
    endCall: fs.writeFileString(beside('call'), ''),
  }
})

/** They carry no message: a refused send means the process is gone. */
const signal = (pid: number, name: 'SIGSTOP' | 'SIGCONT') => Effect.ignore(Effect.try(() => process.kill(pid, name)))

const serverEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TurnServerEvent))

/** Another server of the home, in a process of its own (`turn-server.ts`), ready to take commands. */
export const serverProcess = (options: typeof TurnServerOptions.Type) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const worker = yield* path.fromFileUrl(new URL('./turn-server.ts', import.meta.url))
    const commands = yield* Queue.unbounded<string>()
    const events = yield* Queue.unbounded<typeof TurnServerEvent.Type>()
    const handle = yield* ChildProcess.make(process.execPath, ['--disable-warning=ExperimentalWarning', worker, JSON.stringify(options)], {
      stdin: { stream: Stream.encodeText(Stream.fromQueue(commands)) },
      stderr: 'inherit',
    })
    // Its log lines share stdout and are skipped.
    yield* handle.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach(line => Option.match(serverEvent(line), { onNone: () => Effect.void, onSome: event => Queue.offer(events, event) })),
      Effect.forkScoped,
    )
    const next = (type: (typeof TurnServerEvent.Type)['type']) =>
      Queue.take(events).pipe(
        Effect.repeat({ until: event => event.type === type }),
        Effect.timeoutOrElse({ duration: '30 seconds', orElse: () => Effect.die(new Error(`the other server never said: ${type}`)) }),
      )
    yield* next('ready')

    return {
      next,
      tell: (command: typeof TurnServerCommand.Type) => Queue.offer(commands, `${JSON.stringify(command)}\n`),
      /** SIGSTOP and SIGCONT: a server that stalls, and wakes up later as if no time had passed. */
      freeze: signal(handle.pid, 'SIGSTOP'),
      thaw: signal(handle.pid, 'SIGCONT'),
      /** SIGKILL: no finalizer runs, so what it held stays held. */
      kill: Effect.andThen(handle.kill({ killSignal: 'SIGKILL' }), Effect.ignore(handle.exitCode)),
    }
  })

export const turnsOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId, limit: 50 }))

export const ended = (runs: ReadonlyArray<{ readonly state: string }>) =>
  runs.length > 0 && runs.every(run => run.state === 'completed' || run.state === 'failed')

export const threadSaying = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'two servers' })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  })
