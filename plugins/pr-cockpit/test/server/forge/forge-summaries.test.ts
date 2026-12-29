import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makeForgeRegistry } from '../../../src/server/forge/forge-registry.ts'
import { ForgeRequestFailed, ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import { listForgeSummaries } from '../../../src/server/forge/forge-summaries.ts'

describe('listForgeSummaries', () => {
  it.effect('names each forge with its capabilities and who the viewer is signed in as, or what to run to sign in', () =>
    Effect.gen(function* () {
      const enterprise = ForgeHost.make('github.example.com')
      const broken = ForgeHost.make('git.example.org')
      const registry = makeForgeRegistry([
        makeInMemoryForgeStrategy({ forgeName: 'GitHub', viewer: 'ada', capabilities: { actions: ['merge'], mergeMethods: ['squash'] } }).strategy,
        makeInMemoryForgeStrategy({
          host: enterprise,
          forgeName: 'GitHub',
          viewer: new ForgeSignInRequired({
            host: enterprise,
            reason: 'signed-out',
            message: 'GitHub CLI not signed in',
            hint: 'Run `gh auth login --hostname github.example.com`.',
          }),
        }).strategy,
        makeInMemoryForgeStrategy({
          host: broken,
          forgeName: 'Example forge',
          viewer: new ForgeRequestFailed({ host: broken, message: 'Example forge answered 502' }),
        }).strategy,
      ])

      const { forges } = yield* listForgeSummaries(registry)

      expect(forges).toEqual([
        { host: 'github.com', forgeName: 'GitHub', capabilities: { actions: ['merge'], mergeMethods: ['squash'] }, viewer: { _tag: 'SignedIn', login: 'ada' } },
        {
          host: 'github.example.com',
          forgeName: 'GitHub',
          capabilities: { actions: ['merge', 'ready'], mergeMethods: ['squash'] },
          viewer: {
            _tag: 'SignInRequired',
            reason: 'signed-out',
            message: 'GitHub CLI not signed in',
            hint: 'Run `gh auth login --hostname github.example.com`.',
          },
        },
        {
          host: 'git.example.org',
          forgeName: 'Example forge',
          capabilities: { actions: ['merge', 'ready'], mergeMethods: ['squash'] },
          viewer: { _tag: 'Unavailable', message: 'Example forge answered 502' },
        },
      ])
    }),
  )
})
