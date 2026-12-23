import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { fieldForms } from '../src/field-forms.ts'
import { fieldsOf } from '../src/schema-fields.ts'

/** A field of fixed words beside a pattern (`personal | project | role:<id>`) is spelled as plain text on a command line, never as JSON. */
const flagsOf = (input: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(input)
  return fieldsOf({ ...document.schema, $defs: document.definitions })
}
const Words = Schema.Literals(['personal', 'project'])
const Role = Schema.TemplateLiteral(['role:', Schema.String])
const Scope = Schema.Union([Words, Role])

describe('a field that is one of fixed words or a pattern', () => {
  it('is a string flag, so `--scope project` needs no quotes', () => {
    const [scope] = flagsOf(Schema.Struct({ scope: Schema.optionalKey(Scope.annotate({ description: 'Where.' })) }))
    assert.deepInclude(scope ?? {}, { flag: 'scope', type: 'string', repeated: false, choices: [] })
    assert.strictEqual(scope?.description, 'Where. (personal, project or role:…)')
  })

  it('names the allowed words for a wrong one, and leaves a right start to the Schema', () => {
    const [scope, open] = flagsOf(Schema.Struct({ scope: Scope, open: Schema.Union([Words, Schema.String]) }))
    if (scope === undefined || open === undefined) return assert.fail('two fields')
    assert.deepStrictEqual(fieldForms.refused(scope.forms, ['projct']), { value: 'projct', hint: 'Pass personal, project or role:….' })
    assert.strictEqual(fieldForms.refused(scope.forms, ['project', 'nope'])?.value, 'nope', 'each value of a repeated flag is read')
    for (const value of ['personal', 'project', 'role:reviewer', 'role:none']) assert.isUndefined(fieldForms.refused(scope.forms, [value]), value)
    assert.isUndefined(fieldForms.refused(open.forms, ['anything']), 'free text beside the words refuses nothing')
  })

  it('reads no fixed start from a pattern that may start another way', () => {
    const beside = (pattern: RegExp) => flagsOf(Schema.Struct({ x: Schema.Union([Words, Schema.String.check(Schema.isPattern(pattern))]) }))[0]
    for (const pattern of [/^ab?$/u, /^a|b$/u, /^(a|b)$/u, /role:/u, /^\d+$/u]) {
      const starts = beside(pattern)?.forms?.starts ?? []
      assert.isTrue(
        starts.every(start => 'a'.startsWith(start)),
        `${pattern.source}: ${JSON.stringify(starts)}`,
      )
    }
    assert.deepStrictEqual(beside(/^a\.b:[a-z]+$/u)?.forms?.starts, ['a.b:'])
  })

  it('is a string flag beside null, and a repeated one in a list', () => {
    const [scope, scopes] = flagsOf(Schema.Struct({ scope: Schema.NullOr(Scope), scopes: Schema.Array(Scope) }))
    assert.deepInclude(scope ?? {}, { type: 'string', repeated: false })
    assert.deepInclude(scopes ?? {}, { type: 'string', repeated: true })
  })

  it('stays a choice with fixed words alone, and JSON beside anything that is not text', () => {
    const [words, object, number] = flagsOf(
      Schema.Struct({ words: Words, object: Schema.Union([Role, Schema.Struct({ id: Schema.String })]), number: Schema.Union([Words, Schema.Int]) }),
    )
    assert.deepInclude(words ?? {}, { type: 'choice', choices: ['personal', 'project'] })
    assert.strictEqual(object?.type, 'json')
    assert.strictEqual(number?.type, 'json')
  })
})
