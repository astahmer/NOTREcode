import { assert, describe, it } from '@effect/vitest'
import { PairOptions } from '@notrecode/relay/pair-options'
import { builtinOperations } from '../src/exposed/builtin-operations.gen.ts'
import snapshot from './exposure-audiences.snapshot.json' with { type: 'json' }
import { expand } from './distributed-operations.ts'

/**
 * The four client audiences as sets, pinned while their ids move from the runtime's lists onto each operation's own
 * `exposure` (tooling/composition/README.md, decisions). A move that drops, adds or regroups an id fails here:
 * changing the snapshot is a permission change, not a refactor.
 */
const audiences: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ['@default', snapshot.default],
  ['@ui', snapshot.ui],
  ['@admin', snapshot.admin],
  ['@guest', snapshot.guest],
]

describe('the exposure audiences', () => {
  it('keeps shared invitations out of generated commands and every client audience', () => {
    const commands = builtinOperations.map(entry => entry.operation)
    assert.include(commands, 'sharedWork.preview')
    for (const id of ['sharedWork.invite', 'sharedWork.join']) {
      assert.notInclude(commands, id)
      for (const [group] of audiences) assert.notInclude(expand([group]), id)
    }
  })

  for (const [group, expected] of audiences)
    it(`${group} serves exactly the pinned operations`, () => {
      assert.deepStrictEqual([...new Set(expand([group]))].sort(), [...expected].sort())
    })

  it('serves plugin installs to @admin only', () => {
    assert.notInclude(expand(['@default', '@ui']), 'plugins.install')
    assert.includeMembers([...expand(['@default', '@admin'])], ['plugins.install', 'plugins.remove', 'plugins.revert', 'packs.install'])
  })

  // Without an audience only the owner's own credential was served it: every other page dropped the lines under a thread's row.
  it('serves the subagents watch the thread list follows to a full client, never to a guest', () => {
    assert.include(expand(['@ui']), 'delegation.subagentsWatch')
    assert.notInclude(expand(['@guest']), 'delegation.subagentsWatch')
  })

  // It declared no audience, so a page signed in with a client token was refused the feed and its Host panel stood still.
  it('serves the open Host panel’s feed to @admin, and to no smaller client: it lists the machine’s processes', () => {
    assert.include(expand(['@admin']), 'machine.watch')
    assert.notInclude(expand(['@default', '@ui', '@guest']), 'machine.watch')
  })

  // The feed's own guard refuses a client one of these is missing from, so `@admin` alone still never lists the processes.
  it('serves the reads the Host panel’s feed carries through @tools only, not to @admin', () => {
    const groups = expand(['@default', '@ui', '@admin', '@guest'])
    for (const read of ['machine.metrics', 'machine.processes', 'machine.limits']) assert.notInclude(groups, read)
  })

  // Owner decision 2026-12-23: a phone paired as a full client reads plans, the keep-awake sign and a thread's subagents.
  // What a device or a guest may call is its expanded grant: the transport refuses everything outside it.
  describe('plans, keep-awake and a thread’s subagents', () => {
    const device = new Set(expand(PairOptions.exposeOf('ui')))
    const smaller = new Set([...expand(PairOptions.exposeOf('drive')), ...expand(PairOptions.exposeOf('view'))])
    const guest = new Set(expand(['@guest']))
    const reads = ['plans.list', 'plans.get', 'plans.watch', 'keepAwake.status', 'keepAwake.watch', 'delegation.threadSubagents']
    const writes = [
      'keepAwake.release',
      'plans.start',
      'plans.pause',
      'plans.resume',
      'plans.cancel',
      'plans.extend',
      'plans.approve',
      'plans.reject',
      'delegation.fill',
      'delegation.report',
      'delegation.resolve',
    ]
    for (const operation of reads)
      it(`${operation}: a device paired ui is served, a smaller device and a guest are refused`, () => {
        assert.deepStrictEqual(
          { ui: device.has(operation), smaller: smaller.has(operation), guest: guest.has(operation) },
          { ui: true, smaller: false, guest: false },
        )
      })
    for (const operation of writes)
      it(`${operation}: a device paired ui and a guest are refused`, () => {
        assert.deepStrictEqual({ ui: device.has(operation), guest: guest.has(operation) }, { ui: false, guest: false })
      })
  })

  // Orchestrator decision 2026-12-26: the page alone follows them. A guest, also one of a paired server, carries `@guest` as its ceiling.
  for (const signal of ['chrome.watch', 'threads.personWaits'])
    it(`${signal}: a full client is served, a smaller device, a client token and a guest are refused`, () => {
      const served = (expose: ReadonlyArray<string>) => expand(expose).includes(signal)
      assert.deepStrictEqual(
        {
          ui: served(PairOptions.exposeOf('ui')),
          drive: served(PairOptions.exposeOf('drive')),
          view: served(PairOptions.exposeOf('view')),
          token: served(['@default']),
          guest: served(['@guest']),
        },
        { ui: true, drive: false, view: false, token: false, guest: false },
      )
    })

  it('serves the Profile tab reads to a full client and keeps switching profiles on @admin', () => {
    for (const operation of ['profiles.list', 'profiles.get']) {
      assert.notInclude(expand(['@default']), operation, `${operation} is a page read, not a @default client read`)
      assert.include(expand(['@default', '@ui']), operation, `the owner's page reads ${operation}`)
    }
    assert.notInclude(expand(['@default', '@ui']), 'profiles.use', 'profiles.use writes the installation: not a @ui write')
    assert.include(expand(['@admin']), 'profiles.use')
  })
})
