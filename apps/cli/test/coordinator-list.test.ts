import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runMainIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { fsGlob, fsGrep, fsRead } from '@notrecode/tools-core/contracts'
import { Effect, Schema } from 'effect'
import { builtinOperations } from '../src/exposed/builtin-operations.gen.ts'

/** Operations the coordinator allows that a default installation lacks: the tracing plugin serves these three and is not loaded by default. */
const tracingOnly = ['runs.inspect', 'traces.get', 'traces.list']

const ShownPreset = Schema.fromJsonString(Schema.Struct({ tools: Schema.Struct({ allow: Schema.Array(Schema.String) }) }))
const decodeShown = Schema.decodeUnknownEffect(ShownPreset)

const ops = (dirs: { readonly home: string; readonly project: string }, operation: string, input: Schema.Json) =>
  runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', operation, JSON.stringify(input), '--json'] })

describe('the coordinator preset in a default installation', () => {
  it.effect('allows only operations a default installation exposes, except the tracing plugin’s three', () =>
    Effect.gen(function* () {
      const shown = yield* ops(yield* scratch, 'agentPresets.show', { id: 'coordinator' })
      assert.strictEqual(shown.exitCode, 0, shown.output)
      const allowed = (yield* decodeShown(shown.stdout)).tools.allow
      assert.include(allowed, 'agent.delegate')
      // The three file tools reach an agent without an exposure, so the table leaves them out: their definitions stand for them.
      const operations = [...builtinOperations.map(row => row.operation), fsRead.id, fsGlob.id, fsGrep.id]
      const missing = allowed.filter(entry =>
        entry.endsWith('.*') ? !operations.some(operation => operation.startsWith(entry.slice(0, -1))) : !operations.includes(entry),
      )
      assert.deepStrictEqual(missing.sort(), tracingOnly)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // The list's call rule reads only well-formed fields and leaves the others to the operation itself.
  it.effect('wake.me and agents.send refuse a malformed field of their own', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      for (const [operation, input, field] of [
        ['wake.me', { on: 'timer', target: '1h', agent: 5 }, 'agent'],
        ['wake.me', { on: 5 }, 'on'],
        ['agents.send', { to: 5, body: 'b' }, 'to'],
        ['agents.send', { to: 'run:r-1', body: 'b', wake: 'no' }, 'wake'],
      ] as const) {
        const refused = yield* ops(dirs, operation, input)
        assert.strictEqual(refused.exitCode, 2, `${operation} with ${JSON.stringify(input)}: ${refused.output}`)
        assert.match(refused.output, new RegExp(`at \\[\\\\*"${field}\\\\*"\\]`), 'the refusal names the malformed field')
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
