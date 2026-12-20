import { Result, Schema } from 'effect'
import { CompileAnswer, type FixtureKind, GuardSpec, type GuardStatus } from './contracts.ts'
import { Coverage } from './coverage.ts'

/**
 * Plan 32 C3, G7: a sentence becomes a guard in one model turn. The model never decides whether its guard is right: it
 * also writes worlds the guard must decide (fixtures), and a program evaluates the guard on each. Trust is counterexample
 * coverage: every kind present and every fixture decided as the compiler said, never an agreement count.
 */

const kinds: ReadonlyArray<FixtureKind> = ['positive', 'negative', 'empty', 'incomplete']

/** The verdict a fixture kind fixes; an empty world is met or unmet depending on the objective, so the compiler says which. */
const fixedBy: ReadonlyMap<FixtureKind, GuardStatus> = new Map([
  ['positive', 'met'],
  ['negative', 'unmet'],
  ['incomplete', 'unknown'],
])

const document = (schema: Schema.Top) => JSON.stringify(Coverage.outputDocument({ output: schema, perRow: false }) ?? 'not expressible as JSON Schema')

const system = [
  'You compile an objective into a guard: a program that reads query operations and decides, with no model, whether the objective holds.',
  'Answer with one JSON object and nothing else: { "spec": <GuardSpec>, "weakenings": [<string>], "fixtures": [<Fixture>] }.',
  'Rules:',
  '1. Read only the operations listed, with inputs their input schema accepts. Write every value the objective names; never leave a <PLACEHOLDER>.',
  '2. With `scope`, clause paths start with `item.`; otherwise with a read name. Inside `each` and `count`, paths read the element.',
  '3. A read a scope, `each`, `count` or `forEach` lists must declare `complete` (how it knows it returned everything).',
  '4. A clause testing an enum field needs `enumCoverage` sorting every value of the enum as fine or violating.',
  '5. `weakenings`: every way the guard answers a narrower question than the objective, in plain words. Empty only when it answers exactly the objective.',
  '6. `fixtures`: worlds the guard must decide, each `{ kind, why, expect, outputs }` with `outputs` what every read returns, by its `as`, valid against the output schema. Write at least one of each kind: `positive` (expect met), `negative` (expect unmet: the objective is broken), `empty` (no items: expect what the objective means then), `incomplete` (a read says it is not whole: expect unknown).',
].join('\n')

const prompt = (input: {
  readonly objective: string
  readonly operations: ReadonlyArray<{ readonly id: string; readonly description: string; readonly input: Schema.Top; readonly output: Schema.Top }>
}) =>
  [
    `Objective: ${input.objective}`,
    '',
    'Operations the guard may read:',
    ...input.operations.flatMap(operation => [
      `## ${operation.id}`,
      operation.description,
      `input schema: ${document(operation.input)}`,
      `output schema: ${document(operation.output)}`,
    ]),
    '',
    `GuardSpec schema: ${document(GuardSpec)}`,
  ].join('\n')

const decodeAnswer = Schema.decodeUnknownResult(Schema.fromJsonString(CompileAnswer))

/** The answer's JSON object, around any prose or code fence the model put around it. */
const readAnswer = (text: string) => {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end < start) return Result.fail('it holds no JSON object')

  return Result.mapError(decodeAnswer(text.slice(start, end + 1)), error => error.message.slice(0, 600))
}

/** Each fixture's verdict, or why it could not be evaluated, against what the compiler expected. */
interface Judged {
  readonly kind: FixtureKind
  readonly why: string
  readonly expected: GuardStatus
  readonly got: GuardStatus | null
  readonly problem: string | null
}

const distrustOf = (judged: ReadonlyArray<Judged>): ReadonlyArray<string> => [
  ...judged.flatMap((fixture, index) => {
    const name = `fixture ${index + 1} (${fixture.kind})`
    const fixed = fixedBy.get(fixture.kind)
    if (fixed !== undefined && fixture.expected !== fixed) return [`${name} expects ${fixture.expected}, but a ${fixture.kind} fixture is ${fixed}`]
    if (fixture.problem !== null) return [`${name}: ${fixture.problem}`]

    return fixture.got === fixture.expected ? [] : [`${name}: expected ${fixture.expected}, got ${fixture.got ?? 'nothing'}`]
  }),
  ...kinds.filter(kind => !judged.some(fixture => fixture.kind === kind)).map(kind => `no ${kind} fixture`),
]

export class Compile {
  static readonly system = system
  static readonly prompt = prompt
  static readonly readAnswer = readAnswer
  static readonly distrustOf = distrustOf
}
