import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Participants } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { Effect, FileSystem, Option, Redacted, Scope } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { makePlanTokens } from '../src/tokens.ts'
import { type PlanEndpoints, PlanError, PlanVault, type PlanVaultShape, planSecretAlias } from '../src/shared.ts'
import { secretVault } from '../src/vault.ts'
import { accessMarker, expiredSession, fileSecrets, freshSession, otherStore, refreshed, refreshMarker, startTokenServer } from './fixtures/vault.ts'

/** A scratch home per test, removed with the test scope. The real file backend lives in `<home>/secrets/store.json`. */
const run = (name: string, body: (home: string) => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(
    name,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'chatgpt-plan-vault-' })
        yield* body(home)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    10_000,
  )

/** The vault built over the real secret stores of `home`: what `secrets.set` and `Secrets.resolve` do in the product. */
const vaultAt = (home: string) =>
  Effect.gen(function* () {
    const stores = yield* fileSecrets(home)
    const vault = yield* PlanVault.pipe(Effect.provide(secretVault(Effect.succeed(stores.kernel))), Effect.provide(stores.layer))

    return { vault, stores }
  })

const textOf = (error: PlanError) => [error._tag, error.reason, error.message, error.hint].join('\n')

/** Puts text that is not a session under the plan alias, through the kernel as the product writes it: a damaged entry. */
const writeRaw = (stores: { readonly kernel: KernelShape }, text: string) =>
  Participants.asPartOf('chatgpt-plan')(stores.kernel.invoke(secretsSet, { value: Redacted.make(text), alias: planSecretAlias, replace: true })).pipe(
    Effect.asVoid,
  )

/** The renewal and sign-out over a vault, with the real HTTP client and the loopback OpenAI stand-in's endpoints. */
const tokensOver = (vault: PlanVaultShape, endpoints: PlanEndpoints) =>
  makePlanTokens(endpoints, { retryDelay: 0 }).pipe(Effect.provideService(PlanVault, vault), Effect.provide(FetchHttpClient.layer))

describe('the secret vault of the plan session', () => {
  run('a written session reads back the same, tokens included', home =>
    Effect.gen(function* () {
      const { vault } = yield* vaultAt(home)
      assert.isNull(yield* vault.read, 'nothing stored yet: no session')
      const session = freshSession()
      yield* vault.write(session)
      const back = yield* vault.read
      assert.strictEqual(back?.clientId, session.clientId)
      assert.strictEqual(back?.sub, session.sub)
      assert.strictEqual(Redacted.value(back?.tokens?.access ?? Redacted.make('')), 'fresh-access')
      assert.strictEqual(Redacted.value(back?.tokens?.refresh ?? Redacted.make('')), 'fresh-refresh')
      assert.strictEqual(back?.tokens?.expiresAt, session.tokens?.expiresAt)
    }),
  )

  run('a write replaces the whole entry: nothing of the earlier set is left in the file', home =>
    Effect.gen(function* () {
      const { vault } = yield* vaultAt(home)
      yield* vault.write({ ...expiredSession(), tokens: { ...expiredSession().tokens!, access: Redacted.make('ALPHA-LEFTOVER-1') } })
      yield* vault.write({ ...expiredSession(), tokens: null })
      const fs = yield* FileSystem.FileSystem
      const text = yield* fs.readFileString(`${home}/secrets/store.json`)
      assert.notInclude(text, 'ALPHA-LEFTOVER-1', 'the earlier access token is gone')
      const back = yield* vault.read
      assert.isNull(back?.tokens ?? null, 'signed out is what is stored')
      assert.strictEqual(back?.clientId, 'oaiapp_fake_1', 'the registration stays')
    }),
  )

  run('the file store keeps the session in a 0600 file inside a 0700 folder', home =>
    Effect.gen(function* () {
      const { vault } = yield* vaultAt(home)
      yield* vault.write(freshSession())
      const fs = yield* FileSystem.FileSystem
      const file = yield* fs.stat(`${home}/secrets/store.json`)
      assert.strictEqual(file.mode & 0o777, 0o600)
      const folder = yield* fs.stat(`${home}/secrets`)
      assert.strictEqual(folder.mode & 0o777, 0o700)
    }),
  )

  run('a folder that cannot be written fails with not-stored, and the message names no path and no token', home =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      // A file where the secrets folder should be: the file store cannot make its folder.
      yield* fs.writeFileString(`${home}/secrets`, 'in the way')
      const { vault } = yield* vaultAt(home)
      const failure = yield* Effect.flip(vault.write(freshSession()))
      assert.instanceOf(failure, PlanError)
      assert.strictEqual(failure.reason, 'not-stored')
      const text = textOf(failure)
      assert.notInclude(text, home, 'no path in the message')
      assert.notInclude(text, accessMarker)
      assert.notInclude(text, refreshMarker)
    }),
  )

  run('a session that was never stored reads as nothing, and a stored one is found under the plan alias only', home =>
    Effect.gen(function* () {
      const { vault, stores } = yield* vaultAt(home)
      assert.isNull(yield* vault.read)
      yield* vault.write(freshSession())
      const found = yield* stores.secrets.resolve('secret:CHATGPT_PLAN_SESSION')
      assert.include(Redacted.value(found), '"clientId":"oaiapp_fake_1"')
      const missing = yield* Effect.option(stores.secrets.resolve('secret:OTHER_ALIAS'))
      assert.isTrue(Option.isNone(missing))
    }),
  )

  run('a session that cannot be encoded fails with not-stored and does not throw', home =>
    Effect.gen(function* () {
      const { vault } = yield* vaultAt(home)
      const broken = { ...freshSession(), tokens: { ...freshSession().tokens!, expiresAt: Infinity } }
      const failure = yield* Effect.flip(Effect.suspend(() => vault.write(broken)))
      assert.instanceOf(failure, PlanError)
      assert.strictEqual(failure.reason, 'not-stored')
    }),
  )

  run('an unreadable saved entry is replaced by adopt: the new sign-in is stored over it', home =>
    Effect.gen(function* () {
      const stores = yield* fileSecrets(home)
      yield* writeRaw(stores, '{not json')
      const { vault } = yield* vaultAt(home)
      const unreadable = yield* Effect.flip(vault.read)
      assert.strictEqual(unreadable.reason, 'signed-out', 'positive control: the entry cannot be read')
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const tokens = yield* tokensOver(vault, server.endpoints)
      yield* tokens.adopt(freshSession())
      const stored = yield* vault.read
      assert.strictEqual(Redacted.value(stored?.tokens?.refresh ?? Redacted.make('')), 'fresh-refresh', 'the new sign-in is stored')
    }),
  )

  run('an adopt into a store that cannot be reached still fails with not-stored', home =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(`${home}/secrets`, 'in the way')
      const { vault } = yield* vaultAt(home)
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const tokens = yield* tokensOver(vault, server.endpoints)
      assert.strictEqual((yield* Effect.flip(tokens.adopt(freshSession()))).reason, 'not-stored')
    }),
  )

  run('a sign-out over an unreadable saved entry withdraws nothing, writes nothing, and answers withdrawn false', home =>
    Effect.gen(function* () {
      const stores = yield* fileSecrets(home)
      yield* writeRaw(stores, '{not json')
      const { vault } = yield* vaultAt(home)
      const server = yield* startTokenServer({ refresh: refreshed, revoke: () => ({ status: 200 }) })
      const tokens = yield* tokensOver(vault, server.endpoints)
      assert.deepStrictEqual(yield* tokens.signOut, { withdrawn: false })
      assert.strictEqual(server.recorded.filter(request => request.path === '/api/accounts/oauth/revoke').length, 0, 'no token is known, so none is sent')
      assert.strictEqual(Redacted.value(yield* stores.secrets.resolve('secret:CHATGPT_PLAN_SESSION')), '{not json', 'the entry is left as it was')
    }),
  )

  run('a store that cannot be read is not an empty one: the read says so, with the way out and no path', home =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { vault } = yield* vaultAt(home)
      yield* vault.write(freshSession())
      yield* fs.writeFileString(`${home}/secrets/store.json`, '{cut off')
      const failure = yield* Effect.flip(vault.read)
      assert.strictEqual(failure.reason, 'not-readable')
      assert.include(failure.hint, 'notre secrets backends')
      assert.notInclude(textOf(failure), home)
    }),
  )

  run('nothing found while another store is locked is not known to be nothing; a store that is not installed changes nothing', home =>
    Effect.gen(function* () {
      const over = (state: 'locked' | 'missing') =>
        Effect.gen(function* () {
          const stores = yield* fileSecrets(home, [otherStore(state)])
          return yield* PlanVault.pipe(Effect.provide(secretVault(Effect.succeed(stores.kernel))), Effect.provide(stores.layer))
        })
      const locked = yield* over('locked')
      assert.strictEqual((yield* Effect.flip(locked.read)).reason, 'not-readable')
      assert.isNull(yield* (yield* over('missing')).read)
      yield* locked.write(freshSession())
      assert.strictEqual((yield* locked.read)?.clientId, 'oaiapp_fake_1', 'a sign-in found in the readable store is used')
    }),
  )
})
