import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { FILE_TEXT_BYTE_LIMIT } from '../../../src/domain/pull-request-file-text.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestDetail, makePullRequestTarget, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { makeForgeRegistry } from '../../../src/server/forge/forge-registry.ts'
import { ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import { readPullRequestFileText } from '../../../src/server/pull-requests/pull-request-file-text.ts'

const target = makePullRequestTarget(7)
const repository = makeRepositoryRef()
const headSha = 'b'.repeat(40)
const parentSha = 'a'.repeat(40)
const text = 'line one\nline two\n'
const bytes = new TextEncoder().encode(text)

const input = {
  pullRequest: target,
  shownDiff: { _tag: 'AllChanges' as const, headSha },
  path: 'src/queue.ts',
}

const registryWith = (viewer: string | ForgeSignInRequired, contents = [{ repository, commit: headSha, path: 'src/queue.ts', bytes }]) => {
  const forge = makeInMemoryForgeStrategy({
    viewer,
    details: [makePullRequestDetail({ number: 7, headSha })],
    contents,
  })
  return { registry: makeForgeRegistry([forge.strategy]), forge }
}

describe('readPullRequestFileText', () => {
  it.effect('answers the file text through the registered forge, at the head or one commit', () =>
    Effect.gen(function* () {
      const { registry, forge } = registryWith('ada')
      expect(yield* readPullRequestFileText(registry, input)).toEqual({ _tag: 'Found', text })
      expect(yield* readPullRequestFileText(registry, { ...input, shownDiff: { _tag: 'OneCommit', sha: headSha, parentSha } })).toEqual({
        _tag: 'Found',
        text,
      })
      expect(forge.fileTextReads().map(read => read.request.shownDiff)).toEqual([
        { _tag: 'AllChanges', headSha },
        { _tag: 'OneCommit', sha: headSha, parentSha },
      ])
    }),
  )

  it.effect('answers unavailable reasons for missing, too large and not text', () =>
    Effect.gen(function* () {
      const { registry } = registryWith('ada', [
        { repository, commit: headSha, path: 'src/queue.ts', bytes: new Uint8Array([0xff]) },
        { repository, commit: headSha, path: 'src/big.ts', bytes: new Uint8Array(FILE_TEXT_BYTE_LIMIT + 1) },
      ])
      expect(yield* readPullRequestFileText(registry, input)).toEqual({ _tag: 'Unavailable', reason: 'not-text' })
      expect(yield* readPullRequestFileText(registry, { ...input, path: 'src/big.ts' })).toEqual({
        _tag: 'Unavailable',
        reason: 'too-large',
      })
      expect(yield* readPullRequestFileText(registry, { ...input, path: 'src/missing.ts' })).toEqual({
        _tag: 'Unavailable',
        reason: 'missing',
      })
    }),
  )

  it.effect('answers an unsupported host and a forge that needs a sign-in as read failures', () =>
    Effect.gen(function* () {
      const unsupported = yield* readPullRequestFileText(registryWith('ada').registry, {
        ...input,
        pullRequest: { ...target, host: ForgeHost.make('forge.example') },
      })
      expect(unsupported).toMatchObject({ _tag: 'UnsupportedHost', host: 'forge.example' })

      const signedOut = yield* readPullRequestFileText(
        registryWith(new ForgeSignInRequired({ host: target.host, reason: 'signed-out', message: 'Nobody is signed in.', hint: 'Run `gh auth login`.' }))
          .registry,
        input,
      )
      expect(signedOut).toMatchObject({ _tag: 'SignInRequired', reason: 'signed-out' })
    }),
  )
})
