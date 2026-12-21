import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { webServerInvoke } from '../src/contracts.ts'

/**
 * Settings › Secrets' machine picker reads a paired server's secrets list through `web.serverInvoke`. The list carries
 * names only; a value (`secrets.reveal`) or a write never crosses to another machine this way.
 */
describe('web.serverInvoke allowlist', () => {
  const decode = Schema.decodeUnknownExit(webServerInvoke.input)
  const allows = (operation: string) => decode({ server: 'worker-b', operation, input: {} })._tag === 'Success'

  it('lets Settings › Secrets read a paired server’s list', () => {
    assert.isTrue(allows('secrets.list'))
  })

  it("lets an open fleet thread's model picker read that machine's agents, models and accounts", () => {
    for (const operation of ['agents.list', 'models.list', 'accounts.list']) assert.isTrue(allows(operation), operation)
  })

  it('never carries a value or a write to another machine', () => {
    for (const operation of ['secrets.reveal', 'secrets.set', 'secrets.remove', 'accounts.add', 'accounts.remove', 'models.set'])
      assert.isFalse(allows(operation), operation)
  })
})
