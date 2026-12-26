import { assert, describe, it } from '@effect/vitest'
import { withApproval } from '@notrecode/kernel/approval'
import { ApprovalRequired } from '@notrecode/kernel/errors'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent as agentCaller } from '@notrecode/kernel-test/invocation'
import { Effect, Ref } from 'effect'
import { type CodemodeSettings, codeRun, type CodeRunOutput } from '../src/contracts.ts'
import { approvals, kernelLayer, makeLedger, mathReport } from './harness.ts'

/** Each program starts one sandbox process. */
const processTimeout = 20_000

const agent = agentCaller('agent:coder', { scope: { thread: 'thread-1' }, correlationId: 'run-1' })

const run = (code: string) => Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(codeRun, { code }))

const valueOf = (output: CodeRunOutput) => {
  assert.isTrue(output.ok, `program failed: ${JSON.stringify(output.error)}`)
  return output.value
}

describe.each<NonNullable<CodemodeSettings['backend']>>(['process', 'psychoscript', 'quickjs'])('codemode.searchInside on the %s backend', backend => {
  const settings: CodemodeSettings = { searchInside: true, backend }

  it.effect(
    'a program finds a tool with its declaration and calls it, and forgotten awaits in an input or the result do no harm',
    () =>
      Effect.gen(function* () {
        const ledger = yield* makeLedger
        const output = yield* run(`
          const search_ = await search('add numbers')
          const again = await tools.search({ query: 'add numbers' })
          const nothing = await search('zebra')
          const tools_ = tools.math.add({ a: tools.math.add({ a: 1, b: 1 }).then(result => result.sum), b: 3 })
          return { search_, same: again.found.length === search_.found.length, nothing: nothing.found, late: [tools_] }
        `).pipe(Effect.provide(kernelLayer({ ledger, settings })))
        const value = JSON.stringify(valueOf(output))
        assert.include(value, '"found":["math.add"')
        assert.include(value, 'add(input: AddInput): Promise<AddOutput>')
        assert.include(value, 'declare const tools:')
        assert.include(value, '"same":true')
        assert.include(value, '"nothing":[]')
        assert.include(value, '"late":[{"sum":5}]')
      }),
    processTimeout,
  )

  it.effect(
    'a call that needs approval still parks the program, and the approved program repeats no finished call',
    () =>
      Effect.gen(function* () {
        const ledger = yield* makeLedger
        const code = `
          const { found } = await search('records who ran it')
          const { count } = await tools.ledger.bump({})
          const record = await tools.ledger.record({ note: 'n' + count })
          return { found: found[0], record }
        `
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          const refused = yield* Effect.flip(kernel.invoke(codeRun, { code }).pipe(withInvocation(agent)))
          assert.instanceOf(refused, ApprovalRequired)
          assert.deepStrictEqual(yield* Ref.get(ledger.records), [])
          const grant = approvals.issue({ operationId: codeRun.id, input: { code }, by: 'human:local' })
          const output = yield* kernel.invoke(codeRun, { code }).pipe(withApproval(grant), withInvocation(agent))
          assert.include(JSON.stringify(valueOf(output)), '"note":"n1"')
          assert.strictEqual(yield* Ref.get(ledger.bumps), 1)
        }).pipe(Effect.provide(kernelLayer({ ledger, settings })))
      }),
    processTimeout,
  )
})

describe('codemode.searchInside', () => {
  it.effect(
    'a search declares the best match and only names one whose declaration is long; its id finds it whole',
    () =>
      Effect.gen(function* () {
        const ledger = yield* makeLedger
        const extra = definePlugin({ id: 'report', version: '1.0.0', operations: [mathReport], setup: Effect.succeed([]) })
        const output = yield* run(`
          const both = await search('adds two numbers')
          const long = await search('math.report')
          return { found: both.found, report: both.declarations.includes('measuredColumnNumber'), named: both.alsoFound, whole: long.declarations.includes('measuredColumnNumber399') }
        `).pipe(Effect.provide(kernelLayer({ ledger, settings: { searchInside: true }, extra })))
        assert.deepStrictEqual(valueOf(output), {
          found: ['math.add', 'math.report'],
          report: false,
          named: ['math.report: Reports on numbers. Search its id for its declaration.'],
          whole: true,
        })
      }),
    processTimeout,
  )

  it.effect(
    'a caller that is no agent finds and calls only exposed operations',
    () =>
      Effect.gen(function* () {
        const ledger = yield* makeLedger
        const output = yield* run(`
          const { found } = await search('counts calls that really ran, adds numbers')
          const refused = await (async () => tools.ledger.bump({}))().then(() => 'ran', () => 'refused')
          return { found, refused, sum: (await tools.math.add({ a: 1, b: 2 })).sum }
        `).pipe(Effect.provide(kernelLayer({ ledger, settings: { searchInside: true }, exposed: ['math.add'] })))
        assert.deepStrictEqual(valueOf(output), { found: ['math.add'], refused: 'refused', sum: 3 })
        assert.strictEqual(yield* Ref.get(ledger.bumps), 0)
      }),
    processTimeout,
  )

  it.effect(
    'an error names the line of the program as written',
    () =>
      Effect.gen(function* () {
        const ledger = yield* makeLedger
        const output = yield* run("const one = 1\nthrow new TypeError('broken ' + one)").pipe(
          Effect.provide(kernelLayer({ ledger, settings: { searchInside: true } })),
        )
        assert.strictEqual(output.error?.line, 2)
      }),
    processTimeout,
  )
})
