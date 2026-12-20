import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { Effect, Ref, type Schema } from 'effect'
import type { Prompt } from 'effect/ai'
import { type GuardSpec, guardsCompile, guardsList, guardsReview, guardsRevise } from '../src/contracts.ts'
import { guardsPlugin } from '../src/index.ts'
import { database, fixture } from './harness.ts'

type Json = typeof Schema.Json.Type
type Page = { readonly items: ReadonlyArray<Json>; readonly next: string | null }

/**
 * Plan 32 C3, G7: `guards.compile` turns a sentence into a guard in one model turn, and trusts it only when the guard
 * decides the compiler's own positive, negative, empty and incomplete fixtures as the compiler said it would.
 */
const objective = 'no open pull request is a draft'

const spec: GuardSpec = {
  objective,
  reads: [{ as: 'prs', op: 'fixture.prs', complete: { _tag: 'Cursor', path: 'next' } }],
  scope: 'prs.items',
  label: 'title',
  clauses: [
    {
      any: [
        { path: 'item.draft', equals: false },
        { path: 'item.state', equals: 'closed' },
      ],
    },
  ],
}

const page = (items: ReadonlyArray<Json>, next: string | null = null) => ({ prs: { items, next } })
const fine = { title: 'a', state: 'open', draft: false }
const draft = { title: 'c', state: 'open', draft: true }

const faithful = [
  { kind: 'positive', why: 'every open pull request is ready', expect: 'met', outputs: page([fine, { title: 'b', state: 'closed', draft: true }]) },
  { kind: 'negative', why: 'an open draft', expect: 'unmet', outputs: page([fine, draft]) },
  { kind: 'empty', why: 'no pull requests at all', expect: 'met', outputs: page([]) },
  { kind: 'incomplete', why: 'a further page may hold a draft', expect: 'unknown', outputs: page([fine], 'p2') },
]

const answer = (body: Json) => [`Here is the guard:\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\``]

/** A kernel whose compiler model answers `text`, recording every prompt it was sent. */
const boot = (text: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const prompts: Array<Prompt.Prompt> = []
    const kernel = yield* makeKernel([
      modelsPlugin(),
      scriptedModels({
        provider: 'scripted',
        models: ['compiler'],
        price: { inputPerMillion: 1, outputPerMillion: 1 },
        turns: [{ text }],
        onPrompt: prompt => prompts.push(prompt),
      }),
      fixture(yield* Ref.make<Page>({ items: [], next: null }), yield* Ref.make(0)),
      guardsPlugin(),
    ])
    const compile = kernel.invoke(guardsCompile, { objective, operations: ['fixture.prs'], model: 'scripted/compiler' })

    return { kernel, prompts, compile }
  })

describe('guards.compile', () => {
  it.effect('stores the compiled guard and trusts it when it decides all four fixture kinds as the compiler said', () =>
    Effect.gen(function* () {
      const { kernel, prompts, compile } = yield* boot(answer({ spec, weakenings: ['reads one repository only'], fixtures: faithful }))
      const compiled = yield* compile
      assert.strictEqual(compiled.guard.revision, 1)
      assert.strictEqual(compiled.guard.objective, objective)
      assert.isTrue(compiled.trusted)
      assert.deepStrictEqual(compiled.distrust, [])
      assert.deepStrictEqual(
        compiled.fixtures.map(entry => [entry.kind, entry.expected, entry.got]),
        [
          ['positive', 'met', 'met'],
          ['negative', 'unmet', 'unmet'],
          ['empty', 'met', 'met'],
          ['incomplete', 'unknown', 'unknown'],
        ],
      )
      assert.lengthOf(prompts, 1, 'one model turn')
      const sent = JSON.stringify(prompts[0])
      assert.include(sent, objective)
      assert.include(sent, 'fixture.prs')
      const review = yield* kernel.invoke(guardsReview, { id: compiled.guard.id })
      assert.deepStrictEqual(
        { trusted: review.compiled?.trusted, weakenings: review.compiled?.weakenings, model: review.compiled?.model },
        { trusted: true, weakenings: ['reads one repository only'], model: 'scripted/compiler' },
      )
      const { id, revision: _revision, createdAt: _createdAt, ...rest } = compiled.guard
      yield* kernel.invoke(guardsRevise, { ...rest, id, expectedRevision: 1, label: 'state' })
      const revised = yield* kernel.invoke(guardsReview, { id })
      assert.isNull(revised.compiled, 'trust belongs to the compiled revision; a revision earns its own')
    }).pipe(Effect.provide(database)),
  )

  it.effect('stores but distrusts a guard that misjudges a fixture, lacks a kind, or reads an output the operation cannot return', () =>
    Effect.gen(function* () {
      const fixtures = [
        { kind: 'positive', why: 'ready', expect: 'met', outputs: page([fine]) },
        {
          kind: 'negative',
          why: 'the compiler thinks a closed draft breaks it',
          expect: 'unmet',
          outputs: page([{ title: 'b', state: 'closed', draft: true }]),
        },
        { kind: 'empty', why: 'nothing open', expect: 'met', outputs: { prs: { items: 'none', next: null } } },
        { kind: 'positive', why: 'a positive that expects unknown', expect: 'unknown', outputs: page([fine]) },
      ]
      const { kernel, compile } = yield* boot(answer({ spec, weakenings: [], fixtures }))
      const compiled = yield* compile
      assert.isFalse(compiled.trusted)
      assert.deepStrictEqual(compiled.distrust, [
        'fixture 2 (negative): expected unmet, got met',
        'fixture 3 (empty): prs is not an output fixture.prs can return',
        'fixture 4 (positive) expects unknown, but a positive fixture is met',
        'no incomplete fixture',
      ])
      const listed = yield* kernel.invoke(guardsList, {})
      assert.lengthOf(listed.guards, 1, 'a distrusted guard is stored, for a person to review')
    }).pipe(Effect.provide(database)),
  )

  it.effect('refuses, storing nothing, an answer that is not a guard or a spec create would refuse', () =>
    Effect.gen(function* () {
      const unreadable = yield* boot(['I would rather not.'])
      const notAGuard = yield* Effect.flip(unreadable.compile)
      assert.strictEqual(notAGuard._tag, 'GuardRefused')
      assert.match(notAGuard.message, /the compiler's answer is not a guard/)
      const placeholder = yield* boot(answer({ spec: { ...spec, clauses: [{ path: 'item.title', equals: '<TITLE>' }] }, weakenings: [], fixtures: faithful }))
      const unfinished = yield* Effect.flip(placeholder.compile)
      assert.match(unfinished.message, /item\.title: <TITLE> is a placeholder/)
      assert.lengthOf((yield* placeholder.kernel.invoke(guardsList, {})).guards, 0)
      const mutation = yield* boot(answer({ spec, weakenings: [], fixtures: faithful }))
      const refused = yield* Effect.flip(mutation.kernel.invoke(guardsCompile, { objective, operations: ['fixture.merge'], model: 'scripted/compiler' }))
      assert.match(refused.message, /fixture\.merge is a mutation/)
    }).pipe(Effect.provide(database)),
  )
})
