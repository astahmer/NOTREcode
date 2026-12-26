import { assert, describe, it } from '@effect/vitest'
import { fieldsOf } from '@notrecode/runtime-contracts/schema-fields'
import { builtinOperations } from '../src/exposed/builtin-operations.gen.ts'

/**
 * QA 2026-11-28, m7: `notre approve --help` printed `--id string (required)` and `--as choice` with nothing beside them, and
 * so did most generated flags: the help reads `description` off the input Schema, so a field without `.annotate({
 * description })` is an empty column.
 *
 * The registry still carries undescribed flags (the cap below). It only goes down: annotate the Schema field and lower the
 * number in the same change, never raise it.
 */
const undescribed = 579

const blankFlags = () =>
  builtinOperations.flatMap(operation =>
    fieldsOf(operation.inputSchema)
      .filter(field => field.description === undefined || field.description === '')
      .map(field => `${operation.operation} --${field.flag}`),
  )

const described = (operation: string) => {
  const found = builtinOperations.find(candidate => candidate.operation === operation)
  assert.isDefined(found, operation)
  return Object.fromEntries(fieldsOf(found.inputSchema).map(field => [field.flag, field.description]))
}

describe('a generated flag describes itself', () => {
  it('never grows past the number of undescribed flags this installation already has', () => {
    const blank = blankFlags()
    assert.isAtMost(
      blank.length,
      undescribed,
      `${blank.length - undescribed} new undescribed flag(s), e.g. ${blank.slice(-5).join(', ')}: annotate the field with .annotate({ description }) and lower the cap`,
    )
  })

  it('describes the flags of the account, sign-in approval and thread commands a first run types', () => {
    // `notre accounts add` is the first command of a setup: the id names the account everywhere else.
    assert.deepInclude(described('accounts.add'), {
      id: 'The account id to create: lower-case letters, digits, "-" and "_", as `notre accounts list` prints existing ones; omitted, it is `<kind>-<n>`.',
      'profile-dir':
        'An existing CLI profile to adopt, as an absolute path left as is (e.g. <home>/.claude); omitted makes a private 0700 directory under the profiles root.',
    })
    // `notre approve` and `notre deny` are the one-use sign-in gate: an owner comparing the two-word match code reads these.
    assert.deepStrictEqual(described('web.approveAccess'), {
      id: 'The request id `notre web requests` prints, or the two-word match code the waiting page shows.',
      as: 'viewer reads the request’s thread, commenter also comments on it, owner signs the browser in as you; at most the role asked (default: the role asked).',
    })
    assert.deepStrictEqual(described('web.denyAccess'), {
      id: 'The request id `notre web requests` prints, or the two-word match code the waiting page shows.',
    })
    const thread = 'Thread id, as `notre threads list` prints it; omitted reads $NOTRE_THREAD_ID.'
    for (const operation of ['threads.get', 'threads.archive', 'threads.unarchive']) assert.deepStrictEqual(described(operation), { thread })
    assert.notProperty(described('threads.create'), 'temporary')
  })

  it('describes a redacted field: a pasted secret keeps its text in the flag help', () => {
    // Effect writes a transformation's JSON Schema from its encoded side, so `RedactedFromValue(String).annotate(…)`
    // printed `--value string (required)` with an empty column; `RedactedString` carries the text on both sides.
    assert.strictEqual(described('secrets.set')['value'], 'The credential. The CLI reads it from a prompt or stdin, never a flag.')
  })
})
