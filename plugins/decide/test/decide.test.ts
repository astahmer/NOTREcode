import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { modelsPlugin, type ScriptedTurn, scriptedModels } from '@notrecode/models'
import { DecisionAdvice } from '@notrecode/runtime-contracts/decision-advice'
import { Effect, FileSystem, Option, Path, Schema, type Scope } from 'effect'
import type { Prompt } from 'effect/ai'
import { DecideOutcome, decideAsk } from '../src/contracts.ts'
import { decidePlugin, type DecideOptions, readVerdict } from '../src/index.ts'

const alice: Invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'test' }

const fakePrice = { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 }

/** Every user text part the judge was handed, joined: what it reads, and what it must not read. */
const promptText = (prompt: Prompt.Prompt) =>
  prompt.content.flatMap(message => (message.role === 'user' ? message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])) : [])).join('\n')

const failing = (text: string): ScriptedTurn => ({ text: [text] })

/** A kernel with a scripted judge model and the decision plugin; `turns` are answered in order, then repeated. */
const withJudge = <A>(input: {
  readonly turns: ReadonlyArray<ScriptedTurn>
  readonly decide?: DecideOptions
  readonly prompts: Array<Prompt.Prompt>
  readonly use: (kernel: KernelShape) => Effect.Effect<A, unknown, Scope.Scope>
}) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([
      modelsPlugin(),
      scriptedModels({ provider: 'scripted', models: ['judge'], price: fakePrice, turns: input.turns, onPrompt: prompt => input.prompts.push(prompt) }),
      decidePlugin(input.decide ?? { model: 'scripted/judge' }),
    ])
    return yield* Effect.scoped(input.use(kernel))
  })

describe('decide', () => {
  it.effect('passes only when the judge answers a JSON verdict, and shows it the question, criteria and evidence', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withJudge({
      turns: [failing('{"verdict":"pass","reason":"the receipt is green on the current revision"}')],
      prompts,
      use: kernel =>
        Effect.gen(function* () {
          const outcome = yield* kernel
            .invoke(decideAsk, {
              question: 'is the work done?',
              criteria: 'typecheck, lint and the touched tests pass',
              evidence: 'checks.run receipt c0ffee: typecheck 0, lint 0, 41 tests passed',
            })
            .pipe(withInvocation(alice))
          assert.deepInclude(outcome, {
            verdict: 'pass',
            reason: 'the receipt is green on the current revision',
            decidedBy: 'decide/judge-turn',
            model: 'scripted/judge',
          })
          assert.isAbove(outcome.costMicros, 0, 'a judged call is priced, so a plan can budget it')
          const prompt = promptText(prompts[0]!)
          assert.include(prompt, 'is the work done?')
          assert.include(prompt, 'typecheck, lint and the touched tests pass')
          assert.include(prompt, 'checks.run receipt c0ffee')
        }),
    })
  })

  it.effect('refuses prose instead of a verdict: an unreadable answer is never a pass', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withJudge({
      turns: [failing('looks fine to me, ship it')],
      prompts,
      use: kernel =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(kernel.invoke(decideAsk, { question: 'is it done?', criteria: 'the suite passes' }).pipe(withInvocation(alice)))
          assert.strictEqual(failure._tag, 'DecideRefused')
          assert.strictEqual(failure._tag === 'DecideRefused' ? failure.reason : '', 'unreadable')
          const hint = failure._tag === 'DecideRefused' ? failure.hint : ''
          // The hint names the setting `notre config set` accepts, not the config document's own path.
          assert.include(hint, 'decide.model')
          assert.notInclude(hint, 'plugins.builtin')
        }),
    })
  })

  it.effect('refuses a verdict wrapped in a Markdown fence', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withJudge({
      turns: [failing('```json\n{"verdict":"pass"}\n```')],
      prompts,
      use: kernel =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(kernel.invoke(decideAsk, { question: 'ok?', criteria: 'it builds' }).pipe(withInvocation(alice)))
          assert.strictEqual(failure._tag, 'DecideRefused')
          assert.strictEqual(failure._tag === 'DecideRefused' ? failure.reason : '', 'unreadable')
        }),
    })
  })

  it.effect('refuses a verdict outside pass/fail', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withJudge({
      turns: [failing('{"verdict":"maybe"}')],
      prompts,
      use: kernel =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(kernel.invoke(decideAsk, { question: 'ok?', criteria: 'it builds' }).pipe(withInvocation(alice)))
          assert.strictEqual(failure._tag, 'DecideRefused')
          assert.strictEqual(failure._tag === 'DecideRefused' ? failure.reason : '', 'unknown-verdict')
        }),
    })
  })

  it.effect('a plugin replaces the judge by overriding decide/judge-turn, and no model is called', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withJudge({
      turns: [failing('{"verdict":"pass"}')],
      prompts,
      use: () =>
        Effect.gen(function* () {
          const kernel = yield* makeKernel([
            modelsPlugin(),
            scriptedModels({
              provider: 'scripted',
              models: ['judge'],
              price: fakePrice,
              turns: [failing('{"verdict":"pass"}')],
              onPrompt: prompt => prompts.push(prompt),
            }),
            decidePlugin({ model: 'scripted/judge' }),
            {
              id: 'jev-test',
              version: '0.1.0',
              operations: [decideAsk],
              setup: Effect.succeed([
                contribute(decideAsk).impl({
                  name: 'jev',
                  strength: 'default',
                  overrides: ['decide/judge-turn'],
                  run: () =>
                    Effect.succeed({ verdict: 'fail' as const, reason: 'the classifier scored 0.12', decidedBy: 'jev-test/jev', model: null, costMicros: 1 }),
                }),
              ]),
            },
          ])
          const outcome = yield* kernel.invoke(decideAsk, { question: 'ok?', criteria: 'it builds' }).pipe(withInvocation(alice))
          assert.deepInclude(outcome, { verdict: 'fail', decidedBy: 'jev-test/jev', model: null, costMicros: 1 })
          assert.lengthOf(prompts, 0, 'the replacement adapter answers without a model call')
        }),
    })
  })
})

/**
 * The callers that ask the seam for a second opinion. Each one reaches `decide.ask` by id and reads the answer with the
 * shared decoder, so the question shape, the operation id and the verdict never drift apart between them.
 */
const adviceCallers = [
  'plugins/watchtower/src/extract.ts',
  'plugins/goals/src/plugin.ts',
  'plugins/memory/src/plugin.ts',
  'plugins/backlog/src/service.ts',
  'plugins/tools-core/src/approvals.ts',
  'plugins/integration-queue/src/flake-advice.ts',
]

/** What the contract leaf is imported for, as a caller writes it. */
const adviceLeafImport = "from '@notrecode/runtime-contracts/decision-advice'"

/** A caller's own copy of the seam: the operation id, or the two verdicts it may answer. */
const handwrittenAdvice = /Schema\.Literals\(\s*\['pass',\s*'fail'\]\s*\)|['"]decide\.ask['"]/gu

const sourceOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))

    return { file, text: yield* fs.readFileString(path.join(root, file)) }
  })

describe('decision advice', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('every caller asks by the leaf id and decodes with the leaf decoder', () =>
      Effect.gen(function* () {
        const sources = yield* Effect.forEach(adviceCallers, sourceOf, { concurrency: 6 })
        assert.deepStrictEqual(
          sources.filter(source => !source.text.includes(adviceLeafImport)).map(source => source.file),
          [],
          'each caller imports @notrecode/runtime-contracts/decision-advice',
        )
        assert.deepStrictEqual(
          sources.filter(source => !source.text.includes('DecisionAdvice.')).map(source => source.file),
          [],
          'each caller decodes the answer with DecisionAdvice',
        )
      }),
    )

    it.effect('no caller keeps its own operation id or verdict literals', () =>
      Effect.gen(function* () {
        const sources = yield* Effect.forEach(adviceCallers, sourceOf, { concurrency: 6 })
        const handwritten = sources.flatMap(source => Array.from(source.text.matchAll(handwrittenAdvice), match => `${source.file}: ${match[0]}`))
        assert.deepStrictEqual(handwritten, [], 'the leaf owns the id and the verdict literals')
      }),
    )

    it.effect('the leaf is the only declaration of the id and the verdicts', () =>
      Effect.gen(function* () {
        const leaf = yield* sourceOf('packages/runtime-contracts/src/decision-advice.ts')
        assert.include(leaf.text, "'decide.ask'", 'the leaf declares the operation id')
        assert.match(leaf.text, /\[\s*'pass',\s*'fail'\s*\]/u, 'the leaf declares the verdict literals')
      }),
    )
  })
})

describe('decision advice contract', () => {
  it('reads the projection each caller needs, and never more than the answer says', () => {
    const answer = { verdict: 'pass', reason: 'the receipt is green', decidedBy: 'decide/judge-turn', model: null, costMicros: 3 }
    assert.deepStrictEqual(Option.getOrThrow(DecisionAdvice.attributed(answer)), {
      verdict: 'pass',
      reason: 'the receipt is green',
      decidedBy: 'decide/judge-turn',
    })
    assert.deepInclude(Option.getOrThrow(DecisionAdvice.reasoned(answer)), { verdict: 'pass', reason: 'the receipt is green' })
    assert.deepStrictEqual(Option.getOrThrow(DecisionAdvice.verdictOnly({ verdict: 'fail' })), { verdict: 'fail' })
  })

  it("keeps each caller's requirement: a reason where one is shown, provenance where one is recorded", () => {
    assert.isTrue(Option.isNone(DecisionAdvice.verdictOnly({ verdict: 'abstain' })), 'an answer outside the two is unreadable')
    assert.isTrue(Option.isNone(DecisionAdvice.reasoned({ verdict: 'pass' })), "a reasoned caller needs the judge's words")
    assert.isTrue(Option.isNone(DecisionAdvice.attributed({ verdict: 'pass', reason: 'green' })), 'watchtower keeps who decided')
    assert.isTrue(Option.isNone(DecisionAdvice.verdictOnly({})), 'nothing at all is unreadable')
  })

  it('answers the verdicts the decide.ask operation declares, so no abstain is normalized into a fail', () => {
    const decodeOutcome = Schema.decodeUnknownOption(DecideOutcome)
    assert.isTrue(Option.isSome(decodeOutcome({ verdict: 'pass', reason: 'green', decidedBy: 'decide/judge-turn', model: null, costMicros: 0 })))
    assert.isTrue(Option.isSome(decodeOutcome({ verdict: 'fail', reason: 'red', decidedBy: 'decide/judge-turn', model: 'm', costMicros: 2 })))
    assert.isTrue(Option.isNone(decodeOutcome({ verdict: 'abstain', reason: 'unsure', decidedBy: 'decide/judge-turn', model: null, costMicros: 0 })))
  })

  it.effect('reaches decide.ask by the leaf id, and an installation with no judge is a fault, never a pass', () => {
    const prompts: Array<Prompt.Prompt> = []
    return withJudge({
      turns: [failing('{"verdict":"pass","reason":"the receipt is green on the current revision"}')],
      prompts,
      use: kernel =>
        Effect.gen(function* () {
          const encoded = yield* DecisionAdvice.ask(kernel, {
            question: 'is the work done?',
            criteria: 'the touched tests pass',
            evidence: 'checks.run receipt c0ffee: 41 tests passed',
          })
          assert.deepInclude(Option.getOrThrow(DecisionAdvice.attributed(encoded)), { verdict: 'pass', decidedBy: 'decide/judge-turn' })
          assert.include(promptText(prompts[0]!), 'is the work done?')
          const absent = yield* makeKernel([])
          const fault = yield* Effect.flip(DecisionAdvice.ask(absent, { question: 'is it done?', criteria: 'it builds', evidence: 'nothing ran' }))
          assert.strictEqual(fault._tag, 'ResolutionError', 'no judge loaded fails the call instead of answering one')
        }),
    })
  })
})

describe('readVerdict', () => {
  it('reads the one JSON object in an answer and reports everything else', () => {
    assert.deepInclude(readVerdict('{"verdict":"PASS","reason":" green "}'), { _tag: 'Verdict', verdict: 'pass', reason: 'green' })
    assert.deepInclude(readVerdict('  '), { _tag: 'Empty' })
    assert.deepInclude(readVerdict('sure'), { _tag: 'Unreadable' })
    assert.deepInclude(readVerdict('{"verdict":"perhaps"}'), { _tag: 'Unknown' })
  })
})
