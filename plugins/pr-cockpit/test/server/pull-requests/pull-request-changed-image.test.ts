import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makePng } from '../../support/image-fixtures.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestDetail, makePullRequestTarget, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { makeForgeRegistry } from '../../../src/server/forge/forge-registry.ts'
import { ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import { readPullRequestChangedImage } from '../../../src/server/pull-requests/pull-request-changed-image.ts'

const target = makePullRequestTarget(7)
const repository = makeRepositoryRef()
const headSha = 'b'.repeat(40)
const baseSha = 'a'.repeat(40)
const mergeBaseSha = 'c'.repeat(40)
const before = makePng(24, 16)
const after = makePng(32, 20)

const input = {
  pullRequest: target,
  shownDiff: { _tag: 'AllChanges' as const, headSha },
  path: 'assets/logo.png',
  previousPath: null,
  status: 'modified' as const,
}

const registryWith = (viewer: string | ForgeSignInRequired) => {
  const forge = makeInMemoryForgeStrategy({
    viewer,
    details: [makePullRequestDetail({ number: 7, headSha })],
    contents: [
      { repository, commit: mergeBaseSha, path: 'assets/logo.png', bytes: before },
      { repository, commit: headSha, path: 'assets/logo.png', bytes: after },
    ],
    baseShas: [{ pullRequest: target, baseSha }],
    mergeBases: [{ repository, baseSha, headSha, mergeBaseSha }],
  })
  return makeForgeRegistry([forge.strategy])
}

describe('readPullRequestChangedImage', () => {
  it.effect('answers the before and after image sides through the registered forge', () =>
    Effect.gen(function* () {
      const output = yield* readPullRequestChangedImage(registryWith('ada'), input)
      expect(output).toEqual({
        _tag: 'Found',
        before: { _tag: 'Image', mediaType: 'image/png', bytes: before, byteSize: before.byteLength },
        after: { _tag: 'Image', mediaType: 'image/png', bytes: after, byteSize: after.byteLength },
      })
    }),
  )

  it.effect('answers an unsupported host and a forge that needs a sign-in as read failures', () =>
    Effect.gen(function* () {
      const unsupported = yield* readPullRequestChangedImage(registryWith('ada'), {
        ...input,
        pullRequest: { ...target, host: ForgeHost.make('forge.example') },
      })
      expect(unsupported).toMatchObject({ _tag: 'UnsupportedHost', host: 'forge.example' })

      const signedOut = yield* readPullRequestChangedImage(
        registryWith(new ForgeSignInRequired({ host: target.host, reason: 'signed-out', message: 'Nobody is signed in.', hint: 'Run `gh auth login`.' })),
        input,
      )
      expect(signedOut).toMatchObject({ _tag: 'SignInRequired', reason: 'signed-out' })
    }),
  )

  it.effect('answers one side that fails without losing the other', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        details: [makePullRequestDetail({ number: 7, headSha })],
        contents: [{ repository, commit: headSha, path: 'assets/logo.png', bytes: after }],
        baseShas: [{ pullRequest: target, baseSha }],
      })
      const output = yield* readPullRequestChangedImage(makeForgeRegistry([forge.strategy]), input)
      expect(output).toEqual({
        _tag: 'Found',
        before: { _tag: 'Unavailable', reason: 'merge-base' },
        after: { _tag: 'Image', mediaType: 'image/png', bytes: after, byteSize: after.byteLength },
      })
    }),
  )
})
