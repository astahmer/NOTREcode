import { assert, describe, it } from '@effect/vitest'
import { emptySnapshot, Policy, type Snapshot } from '../src/policy.ts'

/**
 * Multiplayer M45 (D116): a person posting in a Discord thread bridged to a notrecode thread speaks as
 * `bridge:discord:<user>`. That subject is confined like an invitation's guest — its exact grant on the thread it was
 * admitted to and nothing else — so an open channel never reaches another thread, an admin operation or a turn of its own,
 * even on a solo installation where no organization is enforced.
 */
const bridged = 'bridge:discord:42'

const snapshot: Snapshot = {
  ...emptySnapshot,
  threads: new Map([
    ['t1', { visibility: 'shared', grants: [{ participant: bridged, rights: ['read', 'queue'], grantedBy: 'root', at: 0 }] }],
    ['t2', { visibility: 'shared', grants: [] }],
  ]),
}
const decide = (operation: string, right: Parameters<typeof Policy.decide>[0]['right'], thread = 't1', subject = bridged) =>
  Policy.decide({
    snapshot,
    subject,
    installationOwners: new Set(['root']),
    operation,
    right,
    thread: { id: thread, project: null, createdBy: 'root' },
    project: null,
    defaultVisibility: 'shared',
  }).allowed

describe('a bridged chat guest is confined to its exact grant', () => {
  it('counts as a guest, like an invitation joiner', () => {
    assert.isTrue(Policy.isGuest(bridged))
    assert.isTrue(Policy.isGuest('guest:inv_a:1'), 'invitation guests are unchanged')
    assert.isFalse(Policy.isGuest('josselin'), 'a person stays a person')
  })

  it('reads and queues on the thread it was admitted to, with no organization enforced', () => {
    assert.isTrue(decide('messages.list', 'read'))
    assert.isTrue(decide('messages.send', 'queue'))
  })

  it('never reaches another thread, a turn of its own, an approval, a comment it was not given or a share', () => {
    assert.isFalse(decide('messages.send', 'queue', 't2'), 'another thread')
    assert.isFalse(decide('messages.list', 'read', 't2'), 'not even to read another thread')
    assert.isFalse(decide('agent.run', 'steer'), 'starting or steering a turn is the bridge’s, not the guest’s')
    assert.isFalse(decide('runs.approve', 'approve'), 'never approves')
    assert.isFalse(decide('threads.share', 'manage'), 'never admin')
    assert.isFalse(decide('comments.add', 'comment'), 'queue does not imply comment')
  })

  it('reaches nothing that names no thread', () => {
    const anywhere = Policy.decide({
      snapshot,
      subject: bridged,
      installationOwners: new Set(['root']),
      operation: 'threads.list',
      right: undefined,
      thread: undefined,
      project: null,
      defaultVisibility: 'shared',
    })
    assert.isFalse(anywhere.allowed)
  })

  it('is one person: another Discord user of the same channel holds nothing through it', () => {
    assert.isFalse(decide('messages.send', 'queue', 't1', 'bridge:discord:43'))
    assert.isFalse(Policy.grantMatches(bridged, 'bridge:discord:43'))
  })
})
