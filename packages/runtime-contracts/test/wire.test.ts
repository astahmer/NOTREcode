import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { isCacheKey } from '../src/cache-key.ts'
import { sameToken } from '../src/tokens.ts'

/**
 * Three rules the workspace wrote more than once, each now in one module: the cache key's shape (`cache-key.ts`), the
 * equal-time token comparison (`tokens.ts`) and the parts of a user profile (`runtime`'s `profile-parts.ts`). A second
 * copy of any of them is how the Worker started refusing keys the server accepts, and how an auth check drifts from
 * its neighbour, so the scan fails on one.
 */
const cacheKeyCopy = /const keyPattern = \/\^\[A-Za-z0-9._-\]/u
const tokenCopy = /const sameToken = /u
const profilePartsCopy = /'plugins',\s*'approvals',\s*'accounts'/u

/**
 * The one home of each rule, and the places allowed to spell it out: `compose.test.ts` asserts what a `use` entry
 * covering every part contributes, which is that value, written as the answer rather than read back from the source it
 * checks.
 */
const homes = {
  cacheKey: ['packages/runtime-contracts/src/cache-key.ts'],
  token: ['packages/runtime-contracts/src/tokens.ts'],
  profileParts: ['packages/runtime/src/profile-parts.ts', 'plugins/config/test/compose.test.ts'],
} satisfies Record<'cacheKey' | 'token' | 'profileParts', ReadonlyArray<string>>

const sourceFile = /\.(?:[cm]?[jt]s|tsx)$/u

const workspaceSources = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
  const files = (yield* fs.glob(['**/*', '!**/node_modules', '!**/dist', '!poc/*/.venv'], { root })).filter(file => sourceFile.test(file))

  assert.isAbove(files.length, 100, 'the scan reached the workspace sources')
  const read = (file: string) => fs.readFileString(path.join(root, file))
  return { files, read }
})

describe('the wire helpers', () => {
  it('accept a hash or a task name as a cache key and refuse a path', () => {
    assert.isTrue(isCacheKey('a1b2c3d4e5f6'))
    assert.isTrue(isCacheKey('kernel-typecheck.v2_1'))
    assert.isFalse(isCacheKey('.'))
    assert.isFalse(isCacheKey('..'))
    assert.isFalse(isCacheKey('nested/key'))
    assert.isFalse(isCacheKey(''))
    assert.isFalse(isCacheKey('a'.repeat(201)))
  })

  it('match a token exactly, and match nothing when no token is configured', () => {
    assert.isTrue(sameToken('secret-value', 'secret-value'))
    assert.isFalse(sameToken('secret-value', 'secret-valuf'))
    assert.isFalse(sameToken('secret', 'secret-value'))
    assert.isFalse(sameToken('', ''))
    assert.isFalse(sameToken('anything', ''))
    // Bytes, not code units: two texts that encode alike compare alike, which UTF-16 lengths alone would not fix.
    assert.isTrue(sameToken('clé', 'clé'))
  })

  it.layer(NodeServices.layer)(it => {
    it.effect('have one copy each', () =>
      Effect.gen(function* () {
        const sources = yield* workspaceSources
        const found = yield* Effect.forEach(
          sources.files.filter(file => file !== 'packages/runtime-contracts/test/wire.test.ts'),
          file =>
            Effect.map(sources.read(file), text =>
              (
                [['cacheKey', cacheKeyCopy] as const, ['token', tokenCopy] as const, ['profileParts', profilePartsCopy] as const] satisfies ReadonlyArray<
                  readonly [keyof typeof homes, RegExp]
                >
              )
                .filter(([rule, pattern]) => pattern.test(text) && !homes[rule].some(home => home === file))
                .map(([rule]) => `${rule}: ${file}`),
            ),
          { concurrency: 32 },
        )
        assert.deepStrictEqual(found.flat(), [])
      }),
    )
  })
})
