import { assert, describe, it } from '@effect/vitest'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import type { TransportClient } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { queryAnswers } from '@notrecode/web-plugin/query-answers'
import { Effect, FileSystem, Option, Path, Queue, Schema, Stream } from 'effect'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { processesStart } from '../src/contracts.ts'
import { processesPanel, processesStatusItem } from '../src/ui-metadata.ts'
import { installation, kernelWith, nodeCommand, script, shutdown } from './harness.ts'

/**
 * An idle page read `processes.count` every 30 s for the Processes rail badge, and `processes.statusLines` for the
 * Processes status item (11 reads each in a 5-minute recording), because nothing said when a process started or stopped.
 * `processes.watch` says so from the kernel, which reads the supervisor's table: a process that exits on its own drops
 * the count within seconds, with no timer on the page.
 */

/** The page's connection over a real kernel, as the web transport answers it. */
const pageClient = (kernel: KernelShape): TransportClient => ({
  participant: { id: 'local', kind: 'human' },
  invoke: (operation, input) => kernel.invoke(operation, input),
  invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
  stream: (operation, input) =>
    Stream.unwrap(
      Effect.map(Effect.orDie(Schema.encodeEffect(operation.input)(input)), encoded =>
        kernel.streamEncoded(operation.id, encoded).pipe(
          Stream.mapEffect(value => Schema.decodeUnknownEffect(operation.output)(value)),
          Stream.orDie,
        ),
      ),
    ),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

const Count = Schema.Struct({ running: Schema.Int })
const decodeCount = Schema.decodeUnknownOption(Count)
const Lines = Schema.Struct({ lines: Schema.Array(Schema.String) })
const decodeLines = Schema.decodeUnknownOption(Lines)

/** A declared read and what it counts as running in an answer. */
interface DeclaredRead {
  readonly query: Parameters<typeof queryAnswers>[0]
  readonly running: (answer: Schema.Json) => Option.Option<number>
}

const badgeRead: DeclaredRead = { query: processesPanel.badge, running: answer => Option.map(decodeCount(answer), count => count.running) }
const statusItemRead: DeclaredRead = { query: processesStatusItem.query, running: answer => Option.map(decodeLines(answer), read => read.lines.length) }

/** A process that runs until the file `flag` exists next to it, then exits 0 by itself. */
const waiter = (flag: string) => `import { existsSync } from 'node:fs'\nsetInterval(() => { if (existsSync(${JSON.stringify(flag)})) process.exit(0) }, 20)\n`

/** Follows a declared read while a process starts, then exits on its own: the count moves with each, with no poll. */
const followsStartAndExit = (read: DeclaredRead) =>
  Effect.gen(function* () {
    const { home } = yield* installation
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const flagDirectory = yield* fs.makeTempDirectoryScoped({ prefix: 'processes-flag-' })
    const flag = path.join(flagDirectory, 'exit')
    const { file, directory } = yield* script(waiter(flag))
    const kernel = yield* kernelWith(home)
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const counts = yield* Queue.unbounded<number>()
        yield* Effect.forkScoped(
          Stream.runForEach(queryAnswers(read.query), answer =>
            Option.match(read.running(answer), { onNone: () => Effect.void, onSome: running => Queue.offer(counts, running) }),
          ).pipe(Effect.provideService(KernelClient, pageClient(kernel))),
        )
        const until = (running: number) => Queue.take(counts).pipe(Effect.repeat({ until: (seen: number) => seen === running }), Effect.timeout('10 seconds'))
        yield* until(0)
        yield* kernel.invoke(processesStart, { name: 'waiter', command: nodeCommand(file), cwd: directory })
        yield* until(1)
        yield* fs.writeFileString(flag, '')
        yield* until(0)
        assert.isTrue(true, 'the count followed the start and the exit')
      }),
      shutdown(kernel),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('processes.watch', () => {
  it.live(
    'the Processes badge reads its count again when a process starts and when it exits on its own, with no poll',
    () => followsStartAndExit(badgeRead),
    30_000,
  )

  it.live(
    'the Processes status item reads its rows again when a process starts and when it exits on its own, with no poll',
    () => followsStartAndExit(statusItemRead),
    30_000,
  )
})
