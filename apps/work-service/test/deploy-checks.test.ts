// @vitest-environment node
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type Answer, domainCheck } from '../src/domain-check.ts'
import { Settings } from '../src/settings.ts'
import { StateStore } from '../src/state-store.ts'

/** What the deploy decides before it writes anything, on invented answers. */

const read = <A>(value: A): Answer<A> => ({ read: true, value })
const unread = { read: false } as const
const ours = 'invented-worker'
const attachment = { type: 'AAAA', content: '100::' }
const address = { type: 'A', content: '203.0.113.7' }
const check = (records: Parameters<typeof domainCheck>[0]['records'], attachedTo: Parameters<typeof domainCheck>[0]['attachedTo']) =>
  domainCheck({ hostname: 'tasks.example.com', worker: ours, records, attachedTo })

describe('the check of the host name', () => {
  it('goes on with a free name, and with the name this Worker holds already', () => {
    assert.strictEqual(check(read([]), read(undefined))._tag, 'Go')
    assert.strictEqual(check(read([attachment]), read(ours))._tag, 'Go')
    assert.strictEqual(check(unread, read(ours))._tag, 'Go')
    assert.strictEqual(check(unread, unread)._tag, 'Go', 'Cloudflare’s own refusal is the check then')
  })

  it('refuses every other record and names it', () => {
    for (const refused of [
      check(read([address]), read(undefined)),
      check(read([address]), read(ours)),
      check(read([attachment, address]), read(ours)),
      check(read([address]), unread),
    ]) {
      assert.strictEqual(refused._tag, 'Refuse')
      assert.include(refused.said, 'A record of its own (203.0.113.7)')
    }
    assert.strictEqual(check(read([attachment]), read(undefined))._tag, 'Refuse', 'the shape of a record alone does not make it ours')
    assert.strictEqual(check(read([attachment]), unread)._tag, 'Refuse', 'nor does an attachment nobody could read')
  })

  it('refuses a name another Worker holds, also when the records could not be read', () => {
    for (const records of [read([attachment]), read([]), unread]) {
      const refused = check(records, read('another-worker'))
      assert.strictEqual(refused._tag, 'Refuse')
      assert.include(refused.said, 'another-worker')
    }
  })
})

describe('the settings of a deploy', () => {
  it('refuses a setup code under 32 characters and does not repeat it', () => {
    for (const setupCode of ['', 'x'.repeat(31), `${'x'.repeat(31)} \n`]) {
      const said = Settings.problemOf({ setupCode, liveClaims: '5' }) ?? ''
      assert.include(said, 'openssl rand -hex 32')
      assert.isFalse(said.includes('xxx'))
    }
    assert.isUndefined(Settings.problemOf({ setupCode: 'x'.repeat(32), liveClaims: '5' }))
  })

  it('takes a whole number of live claims, five when nothing is set', () => {
    for (const liveClaims of ['0', '-1', '2.5', 'many', '']) assert.include(Settings.problemOf({ setupCode: 'x'.repeat(64), liveClaims }) ?? '', 'LIVE_CLAIMS')
    assert.deepStrictEqual([undefined, 'many', '12'].map(Settings.liveClaimsOf), [5, 5, 12])
  })
})

describe('the state store of NOTREcode', () => {
  const name = 'notrecode-state'

  it('refuses a missing, misspelled or other name, and every option that could name another store', () => {
    for (const typed of [
      [],
      [name],
      ['bootstrap'],
      ['teardown'],
      ['bootstrap', ''],
      ['bootstrap', 'notrecode-stat'],
      ['teardown', 'alchemy-state-store'],
      ['bootstrap', '--profile', 'mine'],
      ['bootstrap', name, '--force'],
      ['bootstrap', name, '--name', 'alchemy-state-store'],
      ['bootstrap', name, '--profile'],
      ['bootstrap', name, '--profile', '--force'],
      ['teardown', name, '--profile', 'mine', '--name=alchemy-state-store'],
    ]) {
      const command = StateStore.commandOf(typed)
      if (command._tag !== 'Refuse') return assert.fail(`ran: ${typed.join(' ')}`)
      assert.include(command.said, 'Nothing was changed')
      assert.include(command.said, `bootstrap ${name}`)
    }
  })

  it('always hands Alchemy the name', () => {
    assert.deepStrictEqual(StateStore.commandOf(['bootstrap', name]), {
      _tag: 'Run',
      args: ['state', 'bootstrap', '--backend', 'cloudflare', '--name', name],
    })
    assert.deepStrictEqual(StateStore.commandOf(['teardown', name, '--profile', 'mine']), {
      _tag: 'Run',
      args: ['state', 'teardown', '--backend', 'cloudflare', '--name', name, '--profile', 'mine'],
    })
  })

  it.effect('is the one the stack deploys with', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const stack = yield* fs.readFileString(path.join(import.meta.dirname, '../alchemy.run.ts'))
      assert.deepStrictEqual(stack.match(/Cloudflare\.state\(.*?\)/gu), ['Cloudflare.state({ workerName: StateStore.workerName })'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
