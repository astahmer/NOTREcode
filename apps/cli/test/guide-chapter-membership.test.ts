import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, type Scope } from 'effect'
import { runMainIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The one line a `--json` failure puts on stderr. */
const Envelope = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  ok: Schema.Literal(false),
  error: Schema.Struct({ code: Schema.String, message: Schema.String, hint: Schema.String }),
})

const decodeEnvelope = (text: string) => {
  const lines = text.trim().split('\n')
  assert.strictEqual(lines.length, 1, `exactly one envelope line on stderr: ${text}`)
  return Schema.decodeUnknownSync(Schema.fromJsonString(Envelope))(lines[0] ?? '')
}

const Chapter = Schema.Struct({ chapter: Schema.String, text: Schema.String })

// Four `notre` boots per case, each loading the full CLI profile: 60 s is what `guide.test.ts` budgets for three.
const boots = 60_000

describe.concurrent('notre guide: a chapter is one of its own keys', () => {
  live(
    'an inherited key fails like a typo, with the chapter list',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runMainIn({ home: dirs.home, project: dirs.project, args })
        const typo = yield* notre('guide', 'nope', '--json')
        assert.strictEqual(typo.exitCode, 4)
        assert.strictEqual(typo.stdout, '')
        const expected = decodeEnvelope(typo.stderr)
        assert.strictEqual(expected.error.code, 'not_found')
        assert.include(expected.error.hint, 'Chapters: commands, start')
        for (const name of ['toString', 'constructor']) {
          const inherited = yield* notre('guide', name, '--json')
          assert.strictEqual(inherited.exitCode, 4, `notre guide ${name} is not a chapter`)
          assert.strictEqual(inherited.stdout, '', `notre guide ${name} renders nothing`)
          const envelope = decodeEnvelope(inherited.stderr)
          assert.strictEqual(envelope.error.code, 'not_found')
          assert.include(envelope.error.message, `no guide chapter named ${name}`)
          assert.include(envelope.error.hint, 'Chapters: commands, start')
        }
      }),
    boots,
  )

  live(
    'valid chapters, overview and the commands view keep their JSON',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runMainIn({ home: dirs.home, project: dirs.project, args })
        const bare = yield* notre('guide', '--json')
        assert.strictEqual(bare.exitCode, 0)
        const overview = Schema.decodeUnknownSync(Schema.fromJsonString(Chapter))(bare.stdout)
        assert.strictEqual(overview.chapter, 'overview')
        assert.isAbove(overview.text.length, 0)
        const start = yield* notre('guide', 'start', '--json')
        assert.strictEqual(start.exitCode, 0)
        assert.strictEqual(Schema.decodeUnknownSync(Schema.fromJsonString(Chapter))(start.stdout).chapter, 'start')
        const commands = yield* notre('guide', 'commands', '--json')
        assert.strictEqual(commands.exitCode, 0)
        const entries = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ path: Schema.String, json: Schema.String }))))(
          commands.stdout,
        )
        assert.isAbove(entries.length, 0)
      }),
    boots,
  )
})
