import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { ConfirmOptIn, PlainOptIn } from '@notrecode/kernel/operation'
import { fieldsOf, optInsOf } from '../src/schema-fields.ts'

/**
 * Multiplayer M72 (D170): a generated command read the FIRST `true`-only input field as its confirm opt-in, the one `--yes`
 * (or a terminal's "yes") sets with no flag of its own. So the order of the fields decided what `--yes` meant: an
 * `unredacted` declared before `confirm` would have been shipped by `--yes`, and `agent.run`'s `freshSession` was set by
 * it. The confirm is now chosen by its name (`confirm`, `yes`) or by `ConfirmOptIn`, never by position.
 */
const flagsOf = (input: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(input)
  return fieldsOf({ ...document.schema, ...(Object.keys(document.definitions).length === 0 ? {} : { $defs: document.definitions }) })
}
const optIns = (input: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(input)
  return optInsOf({ ...document.schema, $defs: document.definitions })
}

describe('the confirm opt-in is named, never the first `true`-only field', () => {
  it('a `true`-only field before `confirm` is a flag of its own, and `confirm` is the opt-in', () => {
    const fields = flagsOf(
      Schema.Struct({
        resource: Schema.String,
        unredacted: Schema.optionalKey(Schema.Literal(true)),
        confirm: Schema.optionalKey(Schema.Literal(true)),
      }),
    )
    assert.deepStrictEqual(
      fields.filter(field => field.confirm).map(field => field.flag),
      ['confirm'],
    )
    assert.deepInclude(fields.find(field => field.flag === 'unredacted') ?? {}, { type: 'boolean', confirm: false })
  })

  it('an undeclared `true`-only field is never the opt-in, even when it is the only one', () => {
    const fields = flagsOf(Schema.Struct({ thread: Schema.String, freshSession: Schema.optionalKey(Schema.Literal(true)) }))
    assert.isUndefined(
      fields.find(field => field.confirm),
      'freshSession is not a confirmation: --yes must set nothing',
    )
    assert.deepInclude(fields.find(field => field.flag === 'fresh-session') ?? {}, { type: 'boolean', confirm: false })
  })

  it('`yes` is a known name, and ConfirmOptIn declares a confirm under another name; PlainOptIn never is one', () => {
    assert.deepStrictEqual(
      flagsOf(Schema.Struct({ yes: Schema.Literal(true) }))
        .filter(field => field.confirm)
        .map(field => field.flag),
      ['yes'],
    )
    const declared = flagsOf(
      Schema.Struct({
        replace: Schema.optionalKey(PlainOptIn.annotate({ description: 'Overwrite it.' })),
        apply: Schema.optionalKey(ConfirmOptIn).annotate({ description: 'Fold them; without it, only the preview.' }),
      }),
    )
    assert.deepStrictEqual(
      declared.filter(field => field.confirm).map(field => field.flag),
      ['apply'],
    )
    assert.deepInclude(declared.find(field => field.flag === 'replace') ?? {}, { type: 'boolean', confirm: false, description: 'Overwrite it.' })
  })

  it('optInsOf names every top-level `true`-only field with its role, for the guard and MCP', () => {
    assert.deepStrictEqual(
      optIns(
        Schema.Struct({
          id: Schema.String,
          retry: Schema.optionalKey(Schema.Literal(true)),
          replace: Schema.optionalKey(PlainOptIn),
          approved: ConfirmOptIn,
          confirm: Schema.optionalKey(Schema.Literal(true)),
          wait: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      [
        { key: 'retry', role: 'undeclared', required: false },
        { key: 'replace', role: 'opt-in', required: false },
        { key: 'approved', role: 'confirm', required: true },
        { key: 'confirm', role: 'confirm', required: false },
      ],
    )
  })
})
