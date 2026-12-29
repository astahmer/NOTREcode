import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestDetail, makePullRequestTarget, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { makeForgeRegistry } from '../../../src/server/forge/forge-registry.ts'
import { ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import { readPullRequestFileDiff } from '../../../src/server/pull-requests/pull-request-file-diff.ts'

const target = makePullRequestTarget(7)
const repository = makeRepositoryRef()
const baseSha = '1'.repeat(40)
const mergeBaseSha = '2'.repeat(40)
const headSha = '3'.repeat(40)
const diff = 'diff --git a/src/big.ts b/src/big.ts\n--- a/src/big.ts\n+++ b/src/big.ts\n@@ -1 +1 @@\n-old\n+new\n'
const input = {
  pullRequest: target,
  shownDiff: { _tag: 'AllChanges' as const, headSha },
  path: 'src/big.ts',
  previousPath: null,
  status: 'modified' as const,
  additions: 1,
  deletions: 1,
}

const registryWith = (viewer: string | ForgeSignInRequired) => {
  const forge = makeInMemoryForgeStrategy({
    viewer,
    details: [makePullRequestDetail({ number: 7, headSha })],
    baseShas: [{ pullRequest: target, baseSha }],
    mergeBases: [{ repository, baseSha, headSha, mergeBaseSha }],
    fileDiffs: [{ repository, from: mergeBaseSha, to: headSha, text: diff }],
  })
  return { registry: makeForgeRegistry([forge.strategy]), forge }
}

describe('readPullRequestFileDiff', () => {
  it.effect('answers a file patch through the registered forge, at the head or one commit', () =>
    Effect.gen(function* () {
      const { registry, forge } = registryWith('ada')
      expect(yield* readPullRequestFileDiff(registry, input)).toEqual({ _tag: 'Found', patch: diff })
      expect(yield* readPullRequestFileDiff(registry, { ...input, path: 'src/missing.ts' })).toEqual({ _tag: 'Unavailable', reason: 'absent' })
      expect(forge.fileDiffReads()).toHaveLength(2)
      expect(forge.fileDiffReads()[0]?.request.shownDiff).toEqual({ _tag: 'AllChanges', headSha })
    }),
  )

  it.effect('answers an unsupported host and a forge that needs a sign-in as read failures', () =>
    Effect.gen(function* () {
      const unsupported = yield* readPullRequestFileDiff(registryWith('ada').registry, {
        ...input,
        pullRequest: { ...target, host: ForgeHost.make('forge.example') },
      })
      expect(unsupported).toMatchObject({ _tag: 'UnsupportedHost', host: 'forge.example' })
      const signedOut = yield* readPullRequestFileDiff(
        registryWith(new ForgeSignInRequired({ host: target.host, reason: 'signed-out', message: 'Nobody is signed in.', hint: 'Run `gh auth login`.' }))
          .registry,
        input,
      )
      expect(signedOut).toMatchObject({ _tag: 'SignInRequired', reason: 'signed-out' })
    }),
  )
})
