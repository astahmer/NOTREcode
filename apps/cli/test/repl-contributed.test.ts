import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Queue, Ref, type Schema, Stdio, Stream, Terminal } from 'effect'
import type { ReplCalls } from '@notrecode/agent-loop/cli/turn'
import { type ReplGeneratedCall, replLoop } from '@notrecode/cli-repl/loop'
import { cliErrors } from '../src/errors.ts'
import type { GeneratedCommand } from '../src/exposed/plan.ts'
import { bufferedOutput } from '../src/output.ts'
import { replShellCommands } from '../src/repl-shell.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * A plugin adds a REPL slash command the way it adds one to the web composer: a `ComposerCommand` (ownership-round-2 S3).
 * A name the REPL does not own itself is looked up in `ui.contributions` before it is read as a table command. It runs
 * its operation (`run`, or `terminal` where `run` drives the page) as that operation's `notre` command: the words after
 * the name are that command's flags and arguments over the declared input, and `opens` moves the session to the thread
 * the answer names.
 */

const command = (change: Record<string, Schema.Json>) => ({ _tag: 'ComposerCommand', plugin: 'fixture', title: 'Fixture', section: 'commands', ...change })

const contributions = [
  // A page command on the web, a list in a terminal.
  command({
    id: 'fixture.inbox',
    slash: 'inbox',
    run: { _tag: 'Page', command: 'page.panel.open', input: { kind: 'notification-inbox' } },
    terminal: { _tag: 'Operation', operation: 'inbox.list', input: { status: 'unread' } },
  }),
  // Its answer names the thread a terminal moves to.
  command({ id: 'fixture.spawn', slash: 'spawn', run: { _tag: 'Operation', operation: 'threads.create', input: { title: 'Scratch' } }, opens: 'id' }),
  // `opens` names a field the answer does not hold.
  command({ id: 'fixture.lost', slash: 'lost', run: { _tag: 'Operation', operation: 'threads.create', input: {} }, opens: 'thread.id' }),
  command({ id: 'fixture.fork', slash: 'fork', run: { _tag: 'Operation', operation: 'threads.fork', input: { threadId: '{threadId}' } }, opens: 'id' }),
]

/** A line-mode terminal fed from a list: `readLine` returns each line, then fails like a closed stdin. */
const scriptedTerminal = (lines: ReadonlyArray<string>) =>
  Layer.effect(
    Terminal.Terminal,
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<string, Terminal.QuitError>()
      for (const line of lines) yield* Queue.offer(queue, line)
      yield* Queue.fail(queue, new Terminal.QuitError({}))

      return Terminal.make({
        columns: Effect.succeed(80),
        rows: Effect.succeed(24),
        size: Effect.die('not a terminal'),
        readInput: Effect.die('not a terminal'),
        readLine: Queue.take(queue),
        display: () => Effect.void,
      })
    }),
  )

const refused = (id: string) => cliErrors.failure(`no ${id} here`, 'This test answers ui.contributions only.', 'operation_failed')

/** Answers `ui.contributions` with the fixture commands and refuses every other call, so nothing pretends to be a kernel. */
const calls: ReplCalls = {
  invoke: operation => Effect.fail(refused(operation.id)),
  stream: operation => Stream.fail(refused(operation.id)),
  invokeEncoded: operationId => (operationId === 'ui.contributions' ? Effect.succeed(contributions) : Effect.fail(refused(operationId))),
  streamEncoded: operationId => Stream.fail(refused(operationId)),
}

describe('REPL slash commands plugins contribute', () => {
  it.live(
    'runs each through its operation’s notre grammar, moves to the thread it opens, and says what it cannot do',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const ran = yield* Ref.make<ReadonlyArray<ReplGeneratedCall<GeneratedCommand>>>([])
        const moved = yield* Ref.make<ReadonlyArray<{ readonly threadId: string; readonly runId: string | null }>>([])
        const output = yield* bufferedOutput
        const lines = ['/fork', '/inbox --status all', '/spawn', '/lost', '/exit']
        yield* replLoop({
          calls,
          home: dirs.home,
          project: dirs.project,
          options: { agent: undefined, model: undefined, thread: undefined, continueLast: false, resumePick: false, initialPrompt: undefined },
          shell: {
            ...replShellCommands,
            slashFallback: words => Effect.die(`/${words.join(' ')} reached the table commands`),
            runGenerated: call =>
              Effect.as(
                Ref.update(ran, all => [...all, call]),
                call.command.exposed.operation === 'threads.create' && call.input === '{"title":"Scratch"}' ? { id: 't-9' } : { items: [] },
              ),
          },
          onThread: opened => Ref.update(moved, all => [...all, { threadId: opened.threadId, runId: opened.runId }]),
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Stdio.layerTest({ stdin: Stream.make(new TextEncoder().encode(`${lines.join('\n')}\n`)), stdinIsTerminal: Effect.succeed(false) }),
              scriptedTerminal(lines),
              output.layer,
            ),
          ),
        )
        const calls_ = yield* Ref.get(ran)
        const text = yield* output.text
        // `/fork` acts on a thread and none is open: nothing runs.
        assert.include(text, '/fork acts on a thread')
        // `/inbox --status all`: `notre inbox list`'s own flag over the declared input.
        const [inbox, spawn, lost] = calls_
        assert.deepStrictEqual(inbox?.command.path, ['inbox', 'list'])
        assert.strictEqual(inbox?.input, '{"status":"unread"}')
        assert.strictEqual(inbox?.values[inbox.command.fields.findIndex(field => field.flag === 'status')], 'all')
        // `/spawn` answers thread t-9: the session moves there (a run the answer names is followed: threads-tree.test.ts).
        assert.strictEqual(spawn?.command.exposed.operation, 'threads.create')
        assert.deepStrictEqual(yield* Ref.get(moved), [{ threadId: 't-9', runId: null }])
        assert.include(text, '[now in t-9]')
        // `/lost` ran, but its answer has no thread where `opens` says: a typed error with the way out.
        assert.strictEqual(lost?.command.exposed.operation, 'threads.create')
        assert.include(text, 'its answer has no thread at thread.id')
        assert.include(text, 'notre threads list')
        assert.strictEqual(calls_.length, 3)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    20_000,
  )
})
