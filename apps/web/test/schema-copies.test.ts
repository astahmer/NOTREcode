import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'

/**
 * A plugin is handed a copy of Effect's `Schema` (`@notrecode/web-plugin/module-schema`), and the page keeps its own: the
 * build gives each a module instance over the same shared files under it. This loads that second instance as the build
 * does and hands schemas, values and errors across, both ways.
 */
const loadCopy = async (): Promise<typeof Schema> => await import(/* @vite-ignore */ `${import.meta.resolve('effect/Schema')}?plugin-module`)

/** What one side declares: a class, a brand, a transformation and a typed error. */
const declare = (S: typeof Schema, side: string) => {
  class Note extends S.Class<Note>(`${side}/Note`)({ id: S.String.pipe(S.brand('NoteId')), at: S.DateFromString, count: S.NumberFromString }) {}
  class Refused extends S.TaggedError<Refused>()(`${side}Refused`, { reason: S.String }) {}

  return { Note, Refused }
}

const wire = { note: { id: 'n1', at: '2026-01-02T03:04:05.000Z', count: '7' }, all: ['1', '2'] }

describe("a plugin's Schema beside the page's", () => {
  it.effect('decodes, encodes and refuses with a schema the other side made', () =>
    Effect.gen(function* () {
      const copy = yield* Effect.promise(loadCopy)
      assert.notStrictEqual(copy.Struct, Schema.Struct, 'the two are separate instances')
      for (const [name, maker, reader] of [
        ['plugin', copy, Schema],
        ['page', Schema, copy],
      ] as const) {
        const { Note, Refused } = declare(maker, name)
        // The reader puts the other side's class into a struct of its own.
        const Page = reader.Struct({ note: Note, all: reader.Array(maker.NumberFromString) })
        const decoded = yield* reader.decodeUnknownEffect(Page)(wire)
        assert.isTrue(decoded.note instanceof Note, `${name}: the class`)
        assert.strictEqual(decoded.note.count, 7)
        assert.deepStrictEqual(yield* reader.encodeEffect(Page)(decoded), wire, `${name}: encoded back`)
        assert.isTrue(reader.is(Note)(decoded.note) && maker.is(Page)(decoded), `${name}: each side recognises the value`)
        assert.isTrue(reader.isSchema(Note) && reader.isSchema(Page) && maker.isSchema(Page), `${name}: each side recognises the schema`)

        // A refusal of one side is the other's too: by its tag and by Effect's own check.
        const refusal = yield* Effect.flip(maker.decodeUnknownEffect(Page)({ ...wire, all: ['x', 3] }))
        assert.isTrue(reader.isSchemaError(refusal), `${name}: isSchemaError`)
        assert.strictEqual(yield* Effect.fail(refusal).pipe(Effect.catchTag('SchemaError', () => Effect.succeed('caught'))), 'caught')

        // A typed error crosses the wire with the other side's codec and keeps its class.
        const sent = yield* reader.encodeEffect(Refused)(new Refused({ reason: 'no' }))
        assert.isTrue((yield* reader.decodeUnknownEffect(Refused)(sent)) instanceof Refused, `${name}: the error class`)
        assert.deepStrictEqual(reader.toJsonSchemaDocument(Page), maker.toJsonSchemaDocument(Page), `${name}: the same JSON Schema`)
      }
    }),
  )
})
