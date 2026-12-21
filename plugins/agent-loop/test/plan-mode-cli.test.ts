import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-plugin/testing'
import { type RecordedOutput, recordOutput as recordIn } from '@notrecode/cli-plugin/testing/recording'
import { type Scratch, scratch, withScript } from '@notrecode/cli-plugin/testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Plan turn (read, then a plan), then the build turn the approval starts (edit, then a summary). */
const planScript = [
  { toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }], usage: { inputTokens: 1_200, outputTokens: 10, cachedTokens: 0 } },
  { text: ['## Plan\n1. Change hello to goodbye in notes.txt.\n2. Read it back.'], usage: { inputTokens: 1_400, outputTokens: 20, cachedTokens: 1_100 } },
  {
    toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }],
    usage: { inputTokens: 1_600, outputTokens: 10, cachedTokens: 1_300 },
  },
  { text: ['Edited.'], usage: { inputTokens: 1_800, outputTokens: 5, cachedTokens: 1_500 } },
]

/** `recordOutput` into this plugin's `artifacts/`. */
const recordOutput = (options: Omit<RecordedOutput, 'directory'>) =>
  Effect.flatMap(Path.Path, path => recordIn({ ...options, directory: path.resolve(import.meta.dirname, '..', 'artifacts') }))

const placeholders = (dirs: Scratch, text: string) => [
  [dirs.home, '<home>'] as const,
  [dirs.project, '<project>'] as const,
  ...[...text.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu)].flatMap(match => [
    [match[0], '<id>'] as const,
    [match[0].slice(0, 8), '<id8>'] as const,
  ]),
]

describe('plan mode and the context inspector from the CLI', () => {
  live(
    '/plan, a planning turn, /context, /plan approve: the plan becomes the instruction and the build turn edits; `notre context` and `notre mode` read the thread',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const env = yield* withScript(dirs, planScript)
        const repl = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['repl'],
          env,
          lines: ['/plan', 'Plan how to change hello to goodbye in notes.txt', '/context', '/plan approve', '/approve', '/exit'],
        })
        assert.isTrue(repl.success, repl.output)
        assert.include(repl.stderr, '[plan mode: the agent only reads and answers with a plan')
        assert.include(repl.stdout, 'default · scripted/default · plan mode')
        assert.match(repl.stdout, /tools\s+\d+ tokens\s+[\d.]+%\s+frozen/u)
        assert.include(repl.stderr, '[plan approved: build mode')
        assert.strictEqual(yield* dirs.read('notes.txt'), 'goodbye world\n')
        yield* recordOutput({
          name: 'repl-plan',
          command: "notre repl  # then: '/plan', 'Plan how to change…', '/context', '/plan approve', '/approve', '/exit'",
          text: repl.output,
          replace: placeholders(dirs, repl.output),
        })

        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list'] })
        const threadId = /^([0-9a-f-]{36})\t/mu.exec(listed.stdout)?.[1] ?? ''
        assert.isNotEmpty(threadId, listed.output)

        const context = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['context', threadId], env })
        assert.isTrue(context.success, context.output)
        assert.include(context.stdout, 'default · scripted/default · build mode')
        assert.include(context.stdout, 'cache   65% of 6000 prompt tokens served from the provider cache over 4 calls')
        for (const section of ['system', 'instructions', 'memory', 'mode', 'tools', 'history', 'attachments'])
          assert.match(context.stdout, new RegExp(`^${section}\\s+\\d+ tokens`, 'mu'))
        yield* recordOutput({ name: 'context', command: 'notre context <thread>', text: context.output, replace: placeholders(dirs, context.output) })

        const mode = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['mode', threadId, 'plan'], env })
        assert.isTrue(mode.success, mode.output)
        assert.include(mode.stdout, 'plan mode (was build)')
        yield* recordOutput({ name: 'mode', command: 'notre mode <thread> plan', text: mode.output, replace: placeholders(dirs, mode.output) })

        const usage = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['usage', '--by', 'thread'] })
        assert.include(usage.stdout, `${threadId}\t4 calls\t6000 in\t45 out\t3900 cached (65% hit)`)

        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['context', threadId, '--json'], env })
        assert.include(json.stdout, '"mode": "plan"')
      }),
    60_000,
  )
})
