import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { Console, Effect, Schema } from 'effect'
import { Audit, type Finding } from './rules.ts'

/**
 * `pnpm run audit:self-test`: every rule fires on a known-bad source and stays quiet on its corrected twin, so a rule
 * that can no longer fail is caught. Sources are built in memory: a fixture file with a real `node:` import, a `process`
 * read or a credential-shaped literal would trip the repository's own lint and node-imports rule.
 */

class SelfTestFailed extends Schema.TaggedError<SelfTestFailed>()('SelfTestFailed', { message: Schema.String, hint: Schema.String }) {}

const nodeScheme = ['node', 'fs'].join(':')
const processEnv = ['process', 'env'].join('.')
const fakeKey = ['sk', 'live', 'abcdefghijklmnopqrstuvwxyz012345'].join('-')

const bad = `
import { readFileSync } from '${nodeScheme}'
import { defineOperation } from '@notrecode/kernel/operation'
import { Queue, Schema } from 'effect'

export class Broken extends Schema.TaggedError<Broken>()('Broken', { message: Schema.String }) {}

export const thingsRemove = defineOperation({
  id: 'things.remove',
  kind: 'mutation',
  description: 'Removes a thing from the store by id.',
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Void,
})

export const thingsGet = defineOperation({ id: 'things.get', kind: 'query', description: 'Get.', input: Schema.Struct({}), output: Schema.Void })

const queue = Queue.unbounded<number>()
const home = ${processEnv}.HOME
const argv = globalThis.${processEnv}
const key = '${fakeKey}'
const fail = () => { throw new Error('boom') }
const spawn = ChildProcess.make('ls')
const hidden = { _tag: 'Internal', operation: 'things.hidden', reason: '' }
`

const good = `
import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Queue, Schema } from 'effect'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'

export class Broken extends Schema.TaggedError<Broken>()('Broken', { message: Schema.String, hint: Schema.String }) {}

const consent = 'Runs only when the user asked.'

export const thingsRemove = defineOperation({
  id: 'things.remove',
  kind: 'mutation',
  description: \`Removes a thing from the store by id. \${consent}\`,
  input: Schema.Struct({ id: Schema.String, confirm: Schema.Literal(true) }),
  output: Schema.Void,
})

export const thingsSeam = defineOperation({ id: 'things.seam', kind: 'query', description: 'The seam another plugin drives.', input: Schema.Struct({}), output: Schema.Void })

const exposures = exposeTools({
  name: 'things',
  entries: [
    { _tag: 'Tool', operation: thingsRemove.id },
    { _tag: 'Internal', operation: 'things.seam', reason: 'a seam the things store drives' },
  ],
})
const queue = Queue.bounded<number>(64)
const fail = () => { throw new Error('the store is locked; retry after the other writer finishes') }
const spawn = Effect.withSpan(ChildProcess.make('ls'), 'things list')
`

/** A justified hit stays visible as `info` with its reason; a comment naming another rule justifies nothing. */
const justified = `
import { Queue, Schema } from 'effect'

// audit-justified error-hint: control flow, never shown to a person
export class Parked extends Schema.TaggedError<Parked>()('Parked', {}) {}

// audit-justified unbounded-queue: one producer, drained every tick
const queue = Queue.unbounded<number>()
// audit-justified error-hint: wrong rule
const other = Queue.unbounded<number>()
`

const expectedBad = [
  'dead-end-error',
  'destructive-confirm',
  'error-hint',
  'internal-reason',
  'io-span',
  'node-import',
  'op-description',
  'process-global',
  'secret-literal',
  'unbounded-queue',
  'unexposed-operation',
  'write-consent',
]

const rulesOf = (findings: ReadonlyArray<Finding>) => [...new Set(findings.map(finding => finding.rule))].sort()

const run = (text: string) => {
  const report = Audit.analyzeFile({ path: 'plugins/things/src/contracts.ts', text })
  const entries = report.exposureEntries
  const exposure = Audit.exposureFindings({
    operations: report.operations,
    exposedIds: new Set(entries.flatMap(entry => (entry.id === undefined ? [] : [entry.id]))),
    exposedNames: new Set([...report.exposedNames, ...entries.flatMap(entry => (entry.constName === undefined ? [] : [entry.constName]))]),
  })
  return [...report.findings, ...exposure]
}

const program = Effect.gen(function* () {
  const badRules = rulesOf(run(bad))
  const goodFindings = run(good)
  const justifiedFindings = run(justified).map(finding => `${finding.rule}:${finding.severity}`)
  const expectedJustified = ['error-hint:info', 'unbounded-queue:info', 'unbounded-queue:warn']
  const packageRules = rulesOf(Audit.packageFindings({ root: 'plugins/things', hasReadme: false, testFiles: 0 }))
  const failures = [
    ...(JSON.stringify(badRules) === JSON.stringify(expectedBad) ? [] : [`bad source fired ${badRules.join(', ')}; expected ${expectedBad.join(', ')}`]),
    ...(goodFindings.length === 0 ? [] : [`good source fired ${goodFindings.map(finding => `${finding.rule}:${finding.line}`).join(', ')}`]),
    ...(JSON.stringify([...justifiedFindings].sort()) === JSON.stringify(expectedJustified)
      ? []
      : [`justified source fired ${justifiedFindings.join(', ')}; expected ${expectedJustified.join(', ')}`]),
    ...(JSON.stringify(packageRules) === JSON.stringify(['missing-readme', 'missing-tests']) ? [] : [`package rules fired ${packageRules.join(', ')}`]),
  ]
  if (failures.length > 0)
    return yield* new SelfTestFailed({
      message: failures.join('\n'),
      hint: 'a rule regressed: fix tooling/audit/rules.ts or update this self-test with the reason',
    })
  yield* Console.log(
    `audit self-test: ${expectedBad.length} rules fire on the bad source, none on the corrected one, justified hits stay info, package rules ok`,
  )
})

program.pipe(NodeRuntime.runMain)
