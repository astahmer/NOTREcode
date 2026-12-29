import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { CompletionKind, MentionSuggestion, ReferenceSuggestion, WritingCompletion } from '../../../src/domain/writing-completion.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay, ReplayedGraphqlCall } from '../../support/replaying-github-port.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'
import { GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import { ForgeRequestFailed } from '../../../src/server/forge/forge-strategy.ts'

const target = makePullRequestTarget(7)
const pullRequest = { id: 'PR_7' }
const people: ReadonlyArray<MentionSuggestion> = [
  { login: 'grace', name: 'Grace Hopper' },
  { login: 'linus', name: null },
  { login: 'ada', name: 'Ada Lovelace' },
  { login: 'margaret', name: 'Margaret Hamilton' },
  { login: 'nikhil', name: null },
  { login: 'oscar', name: 'Oscar Wilde' },
  { login: 'dependabot', name: null },
  { login: 'katherine', name: 'Katherine Johnson' },
  { login: 'alan', name: 'Alan Turing' },
  { login: 'grace-hopper', name: null },
]
const references: ReadonlyArray<ReferenceSuggestion & { readonly updatedAt: number }> = [
  { number: 21, title: 'Retry 21 storm when the queue drains', state: 'open', updatedAt: 9 },
  { number: 22, title: 'Retry 21 cap', state: 'closed', updatedAt: 8 },
  { number: 23, title: 'Retry cap docs', state: 'merged', updatedAt: 7 },
  { number: 24, title: 'Queue ledger', state: 'open', updatedAt: 6 },
  { number: 25, title: 'Retry cap checks', state: 'closed', updatedAt: 5 },
  { number: 26, title: 'Retry loop', state: 'open', updatedAt: 4 },
  { number: 27, title: 'Retry delay bound', state: 'closed', updatedAt: 3 },
  { number: 28, title: 'Retry helper cleanup', state: 'merged', updatedAt: 2 },
  { number: 29, title: 'Retry runbook', state: 'open', updatedAt: 1 },
]
const stateToGitHub = (state: ReferenceSuggestion['state']): 'OPEN' | 'CLOSED' | 'MERGED' =>
  state === 'open' ? 'OPEN' : state === 'closed' ? 'CLOSED' : 'MERGED'
const nodeOf = (reference: ReferenceSuggestion & { readonly updatedAt?: number }) => ({
  number: reference.number,
  title: reference.title,
  state: stateToGitHub(reference.state),
})
const filteredReferences = (query: string) => {
  const phrase = /in:title "([^"]*)"/u.exec(query)?.[1]
  if (phrase === undefined) {
    return [...references].sort((left, right) => right.updatedAt - left.updatedAt)
  }
  const wanted = phrase.toLowerCase()
  return references.filter(reference => reference.title.toLowerCase().includes(wanted))
}
const filteredPeople = (search: string) => {
  const wanted = search.toLowerCase()
  return people.filter(person => `${person.login} ${person.name ?? ''}`.toLowerCase().includes(wanted))
}
const gitHubAnswer =
  (options: { readonly fail?: boolean } = {}) =>
  ({ operationName, variables }: ReplayedGraphqlCall): GraphqlReplay => {
    if (options.fail === true) {
      return { _tag: 'Failure', error: new GitHubRequestFailed({ host: target.host, status: 502, message: 'forge is down' }) }
    }
    if (operationName === 'PrCockpitWritingMentions') {
      const matched = filteredPeople(String(variables['search'] ?? ''))
      return {
        _tag: 'Answer',
        data: {
          repository: {
            pullRequest,
            mentionableUsers: { pageInfo: { hasNextPage: matched.length > 8 }, nodes: matched.slice(0, 8) },
          },
        },
      }
    }
    if (operationName === 'PrCockpitWritingReferenceNumber') {
      const exact = references.find(reference => reference.number === Number(variables['exact'])) ?? null
      const found = filteredReferences(String(variables['query'] ?? ''))
      return {
        _tag: 'Answer',
        data: {
          repository: { pullRequest, issueOrPullRequest: exact === null ? null : nodeOf(exact) },
          search: { pageInfo: { hasNextPage: found.length > 8 }, nodes: found.slice(0, 8).map(nodeOf) },
        },
      }
    }
    const found = filteredReferences(String(variables['query'] ?? ''))
    return {
      _tag: 'Answer',
      data: {
        repository: { pullRequest },
        search: { pageInfo: { hasNextPage: found.length > 8 }, nodes: found.slice(0, 8).map(nodeOf) },
      },
    }
  }

const gitHubOutcome = (kind: CompletionKind, search: string, fail = false) =>
  Effect.gen(function* () {
    const port = makeReplayingGitHubPort({ viewer: 'ada', answer: gitHubAnswer({ fail }) })
    const strategy = yield* makeGitHubStrategy(port.port)
    return yield* Effect.result(strategy.writingCompletion(target, { kind, search }))
  })

const inMemoryOutcome = (kind: CompletionKind, search: string, fail = false) => {
  const forge = makeInMemoryForgeStrategy({
    viewer: 'ada',
    details: [makePullRequestDetail({ number: 7 })],
    writingPeople: people,
    writingReferences: references,
    ...(fail ? { failWritingCompletion: () => new ForgeRequestFailed({ host: target.host, message: 'forge is down' }) } : null),
  })
  return Effect.result(forge.strategy.writingCompletion(target, { kind, search }))
}

type Outcome = { readonly _tag: 'Success'; readonly success: WritingCompletion } | { readonly _tag: 'Failure'; readonly failure: { readonly _tag: string } }

const outcomeTag = (outcome: Outcome) => (outcome._tag === 'Success' ? outcome.success : { failure: outcome.failure._tag })

describe('the in-memory forge completes writing as the GitHub strategy does', () => {
  const cases: ReadonlyArray<readonly [CompletionKind, string]> = [
    ['mention', ''],
    ['mention', 'gr'],
    ['mention', 'grace hopper'],
    ['mention', '"grace" is:pr\\'],
    ['reference', ''],
    ['reference', 'retry'],
    ['reference', '21'],
    ['reference', '999'],
    ['reference', '"retry" is:pr\\'],
  ]
  for (const [kind, search] of cases) {
    it.effect(`${kind}: ${JSON.stringify(search)} gives the same completion`, () =>
      Effect.gen(function* () {
        const gitHub = yield* gitHubOutcome(kind, search)
        const inMemory = yield* inMemoryOutcome(kind, search)
        expect(outcomeTag(inMemory)).toEqual(outcomeTag(gitHub))
      }),
    )
  }

  it.effect('both fail with ForgeRequestFailed when the forge refuses', () =>
    Effect.gen(function* () {
      const gitHub = yield* gitHubOutcome('reference', 'retry', true)
      const inMemory = yield* inMemoryOutcome('reference', 'retry', true)
      expect(gitHub._tag === 'Failure' ? gitHub.failure._tag : 'Success').toBe('ForgeRequestFailed')
      expect(inMemory._tag === 'Failure' ? inMemory.failure._tag : 'Success').toBe('ForgeRequestFailed')
    }),
  )
})
