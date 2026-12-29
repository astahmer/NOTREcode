import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Option, Schema } from 'effect'
import { WritingCompletionInput } from '../../../src/contracts/writing-completion-contract.ts'
import type { MentionSuggestion, WritingCompletion } from '../../../src/domain/writing-completion.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import type { InMemoryForgeOptions } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeForgeRegistry } from '../../../src/server/forge/forge-registry.ts'
import { ForgeRequestFailed } from '../../../src/server/forge/forge-strategy.ts'
import { readWritingCompletion } from '../../../src/server/pull-requests/writing-completion.ts'

const target = makePullRequestTarget(7)

const references: InMemoryForgeOptions['writingReferences'] = [
  { number: 21, title: 'Retry storm when the queue drains', state: 'open', updatedAt: 3 },
  { number: 22, title: 'Retry cap', state: 'closed', updatedAt: 2 },
  { number: 23, title: 'Queue ledger', state: 'merged', updatedAt: 1 },
]
const people: InMemoryForgeOptions['writingPeople'] = [
  { login: 'grace', name: 'Grace Hopper' },
  { login: 'linus', name: null },
]

const registryWith = (options: Partial<InMemoryForgeOptions> = {}) => {
  const forge = makeInMemoryForgeStrategy({
    viewer: 'ada',
    forgeName: 'GitHub',
    details: [makePullRequestDetail({ number: 7 })],
    writingPeople: people,
    writingReferences: references,
    ...options,
  })
  return { forge, registry: makeForgeRegistry([forge.strategy]) }
}

const mention = (candidates: ReadonlyArray<MentionSuggestion>): WritingCompletion => ({
  _tag: 'Mention',
  candidates: [...candidates],
  truncated: false,
})

describe('readWritingCompletion', () => {
  it.effect('reads matching people and issues through the forge strategy', () =>
    Effect.gen(function* () {
      const { registry } = registryWith()
      expect(yield* readWritingCompletion(registry, { pullRequest: target, kind: 'mention', search: 'gra' })).toEqual({
        _tag: 'Found',
        completion: mention([{ login: 'grace', name: 'Grace Hopper' }]),
      })
      expect(yield* readWritingCompletion(registry, { pullRequest: target, kind: 'reference', search: 'retry' })).toEqual({
        _tag: 'Found',
        completion: {
          _tag: 'Reference',
          candidates: [
            { number: 21, title: 'Retry storm when the queue drains', state: 'open' },
            { number: 22, title: 'Retry cap', state: 'closed' },
          ],
          truncated: false,
        },
      })
    }),
  )

  it.effect('reports an unsupported host, a missing pull request, and a forge failure as read outcomes', () =>
    Effect.gen(function* () {
      const unsupported = yield* readWritingCompletion(makeForgeRegistry([]), { pullRequest: target, kind: 'mention', search: '' })
      expect(unsupported).toMatchObject({ _tag: 'UnsupportedHost', host: 'github.com' })

      const missing = registryWith({ details: [] })
      expect(yield* readWritingCompletion(missing.registry, { pullRequest: target, kind: 'mention', search: '' })).toMatchObject({ _tag: 'NotFound' })

      const failed = registryWith({
        failWritingCompletion: () => new ForgeRequestFailed({ host: target.host, message: 'forge is down' }),
      })
      expect(yield* readWritingCompletion(failed.registry, { pullRequest: target, kind: 'reference', search: 'retry' })).toMatchObject({
        _tag: 'ForgeRequestFailed',
        host: 'github.com',
        forgeName: 'GitHub',
        message: 'forge is down',
      })
    }),
  )

  it('takes a kind and a search of at most 100 characters', () => {
    const decode = Schema.decodeUnknownOption(WritingCompletionInput)
    expect(Option.isSome(decode({ pullRequest: target, kind: 'mention', search: 'a'.repeat(100) }))).toBe(true)
    expect(Option.isNone(decode({ pullRequest: target, kind: 'reference', search: 'a'.repeat(101) }))).toBe(true)
    expect(Option.isNone(decode({ pullRequest: target, kind: 'other', search: '' }))).toBe(true)
  })
})
