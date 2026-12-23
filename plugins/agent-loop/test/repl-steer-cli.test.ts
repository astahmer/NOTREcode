import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const editScript = [
  { text: ['Reading.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }] },
  { toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }] },
  { text: ['Edited.'] },
]

describe('notre repl steering a parked turn', () => {
  live(
    '/steer --now on a parked turn: the resumed turn reads it at its next step and the REPL shows delivered, then applied',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('notes.txt', 'hello world\n')
        const result = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['repl'],
          env: yield* withScript(dirs, editScript),
          lines: ['Change hello to goodbye in notes.txt', '/steer --now keep the trailing newline', '/approve', '/exit'],
        })
        assert.isTrue(result.success, result.output)
        assert.include(result.stderr, '[steer sent now]')
        assert.include(result.stderr, '[steer delivered (now)]')
        assert.include(result.stderr, '[steer applied (now)]')
        assert.isBelow(result.stderr.indexOf('[steer delivered (now)]'), result.stderr.indexOf('[steer applied (now)]'))
        yield* recordOutput({
          directory: 'plugins/agent-loop/artifacts',
          name: 'repl-steer',
          command: "notre repl  # then: 'Change hello…', '/steer --now keep the trailing newline', '/approve', '/exit'",
          text: result.output,
          replace: [
            [dirs.home, '<home>'],
            [dirs.project, '<project>'],
            ...[...result.output.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu)].flatMap(match => [
              [match[0], '<id>'] as const,
              [match[0].slice(0, 8), '<id8>'] as const,
            ]),
          ],
        })
      }),
    20_000,
  )
})
