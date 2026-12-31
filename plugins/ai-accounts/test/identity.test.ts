import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { accountsAdd, accountsList, accountsSignIn, accountsStatus } from '../src/contracts.ts'
import { drivers } from '../src/drivers.ts'
import { accountsKernel, fakeCli } from './harness.ts'

const output = (stdout: ReadonlyArray<string>, exitCode = 0, stderr: ReadonlyArray<string> = []) => ({ exitCode, stdout, stderr })

describe('signed-in identity', () => {
  it('reads the email and organization Claude Code reports, and an email Codex prints', () => {
    const claude = drivers.claude.status
    assert(claude !== null)
    const reading = claude.parse(
      output([
        JSON.stringify({
          loggedIn: true,
          authMethod: 'claude.ai',
          email: 'alice@example.com',
          orgName: 'Acme',
          orgId: 'org-1',
        }),
      ]),
    )
    assert.strictEqual(reading.state, 'authenticated')
    assert.deepStrictEqual(reading.identity, { email: 'alice@example.com', organization: 'Acme' })
    const codex = drivers.codex.status
    assert(codex !== null)
    const codexReading = codex.parse(output([], 0, ['Logged in using ChatGPT (bob@example.com)']))
    assert.deepStrictEqual(codexReading.identity, { email: 'bob@example.com' })
    assert.isUndefined(codex.parse(output([], 0, ['Logged in using ChatGPT'])).identity, 'no identity is invented when none is printed')
  })

  it.effect('stores the signed-in identity on the account status and accepts a declared expected identity', () =>
    Effect.gen(function* () {
      const where = yield* accountsKernel({ accounts: { probeOnSelect: false } })
      const configured = yield* accountsKernel({
        accounts: {
          cli: fakeCli(where.fakeCli, { 'claude-work': { loggedIn: true, method: 'claude.ai', email: 'alice@example.com', orgName: 'Acme' } }),
          probeOnSelect: false,
        },
      })
      const account = yield* configured.kernel.invoke(accountsAdd, {
        id: 'claude-work',
        kind: 'claude',
        displayName: 'Claude work',
        expectedIdentity: 'alice@example.com',
      })
      assert.strictEqual(account.expectedIdentity, 'alice@example.com')
      const status = yield* configured.kernel.invoke(accountsStatus, { account: 'claude-work' })
      assert.strictEqual(status.state, 'authenticated')
      assert.deepStrictEqual(status.identity, { email: 'alice@example.com', organization: 'Acme' })
      const signedIn = yield* configured.kernel.invoke(accountsSignIn, { account: 'claude-work', mode: 'interactive' })
      assert.strictEqual(signedIn.status?.state, 'authenticated')
      const listed = (yield* configured.kernel.invoke(accountsList, {}))[0]
      assert.deepStrictEqual(listed?.auth?.identity, { email: 'alice@example.com', organization: 'Acme' })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('fails an interactive login with IdentityMismatch when the CLI signs in as another identity', () =>
    Effect.gen(function* () {
      const where = yield* accountsKernel({ accounts: { probeOnSelect: false } })
      const configured = yield* accountsKernel({
        accounts: {
          cli: fakeCli(where.fakeCli, { 'claude-work': { loggedIn: true, method: 'claude.ai', email: 'alice@example.com', orgName: 'Acme' } }),
          probeOnSelect: false,
        },
      })
      yield* configured.kernel.invoke(accountsAdd, { id: 'claude-work', kind: 'claude', expectedIdentity: 'bob@example.com' })
      const refusal = yield* Effect.flip(configured.kernel.invoke(accountsSignIn, { account: 'claude-work', mode: 'interactive' }))
      assert.strictEqual(refusal._tag, 'IdentityMismatch')
      if (refusal._tag !== 'IdentityMismatch') return
      assert.strictEqual(refusal.expected, 'bob@example.com')
      assert.include(refusal.actual, 'alice@example.com')
      assert.include(refusal.hint, 'expectedIdentity')
      const listed = (yield* configured.kernel.invoke(accountsList, {}))[0]
      assert.strictEqual(listed?.auth?.state, 'unauthenticated', 'a mismatched login is not left recorded as signed in')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
