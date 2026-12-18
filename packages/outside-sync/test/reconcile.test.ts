import { assert, describe, it } from '@effect/vitest'
import type { Link, LocalEntity, Ownership, RemoteEntity } from '@notrecode/outside-sync/contracts'
import { SyncReconcile } from '@notrecode/outside-sync/reconcile'
import { Option, Schema } from 'effect'

/**
 * The three-way reconcile (packages/outside-sync/README.md): local state at a commit, the last agreed
 * base and the remote state decide, per field and by its owner, what to push, apply, propose or settle — never by time.
 */

const ownership: Ownership = { title: 'local', status: 'local', assignee: 'remote', note: 'ignored' }

const local = (fields: LocalEntity['fields'], id = 'n1'): LocalEntity => ({ id, fields })
const remote = (fields: RemoteEntity['fields'], version = 'v2', remoteId = 'r1'): RemoteEntity => ({ remoteId, version, fields })
const linked = (base: Link['base'], localId = 'n1'): Link => ({ localId, remoteId: 'r1', remoteVersion: 'v1', base, archived: false, promoted: true })

const base = { title: 'Ship it', status: 'open', assignee: null }
const asText = Schema.decodeUnknownOption(Schema.String)

const plan = (input: Partial<Parameters<typeof SyncReconcile.plan>[0]>) =>
  SyncReconcile.plan({ ownership, local: [], links: [], remote: [], blocked: new Map(), localComplete: true, remoteComplete: false, ...input })

const empty = {
  creates: [],
  updates: [],
  archives: [],
  applies: [],
  proposals: [],
  settles: [],
  adopts: [],
  withdrawals: [],
  unpromoted: [],
  remoteMissing: [],
  leftScope: [],
}

describe('SyncReconcile.plan', () => {
  it('an entity nobody changed plans nothing', () => {
    assert.deepStrictEqual(plan({ local: [local(base)], links: [linked(base)], remote: [remote(base)] }), empty)
  })

  it('a local edit to a local-owned field is one update carrying only that field and its expected base', () => {
    const result = plan({ local: [local({ ...base, title: 'Ship it now' })], links: [linked(base)], remote: [remote(base)] })
    assert.deepStrictEqual(result.updates, [{ localId: 'n1', remoteId: 'r1', patch: { title: 'Ship it now' }, expectedBase: { title: 'Ship it' } }])
    assert.deepStrictEqual(result.proposals, [])
  })

  it('a remote edit to a local-owned field is a proposal, never a push or an overwrite', () => {
    const result = plan({ local: [local(base)], links: [linked(base)], remote: [remote({ ...base, title: 'Renamed in the tracker' })] })
    assert.deepStrictEqual(result.updates, [])
    assert.deepStrictEqual(result.proposals, [
      { localId: 'n1', remoteId: 'r1', field: 'title', from: 'Ship it', to: 'Renamed in the tracker', remoteVersion: 'v2' },
    ])
  })

  it('both sides edited a local-owned field differently: a proposal, and the local value is not pushed over it', () => {
    const result = plan({ local: [local({ ...base, title: 'Mine' })], links: [linked(base)], remote: [remote({ ...base, title: 'Theirs' })] })
    assert.deepStrictEqual(result.updates, [])
    assert.deepStrictEqual(
      result.proposals.map(proposal => [proposal.field, proposal.from, proposal.to]),
      [['title', 'Mine', 'Theirs']],
    )
  })

  it('a remote edit to a remote-owned field applies, and the local side is never asked for it', () => {
    const result = plan({ local: [local({ title: 'Ship it', status: 'open' })], links: [linked(base)], remote: [remote({ ...base, assignee: 'ana' })] })
    assert.deepStrictEqual(result.applies, [{ localId: 'n1', fields: { assignee: 'ana' } }])
    assert.deepStrictEqual(result.updates, [])
  })

  it('both sides reached the same value: the base advances silently', () => {
    const result = plan({ local: [local({ ...base, status: 'done' })], links: [linked(base)], remote: [remote({ ...base, status: 'done' })] })
    assert.deepStrictEqual(result, { ...empty, settles: [{ localId: 'n1', fields: { status: 'done' } }] })
  })

  it('an ignored field is never pushed, applied or proposed', () => {
    const result = plan({ local: [local({ ...base, note: 'here' })], links: [linked(base)], remote: [remote({ ...base, note: 'there' })] })
    assert.deepStrictEqual(result, empty)
  })

  it('a new local entity is one create of its local-owned fields only', () => {
    const result = plan({ local: [local({ ...base, assignee: 'ignored-locally', note: 'x' }, 'n2')] })
    assert.deepStrictEqual(result.creates, [{ localId: 'n2', patch: { title: 'Ship it', status: 'open' } }])
  })

  it('linking an existing remote issue adopts its values and lists the differences, pushing and proposing nothing', () => {
    const result = plan({
      local: [local({ ...base, title: 'Local title' })],
      links: [{ localId: 'n1', remoteId: 'r1', remoteVersion: null, base: null, archived: false, promoted: false }],
      remote: [remote(base)],
    })
    assert.deepStrictEqual(result, { ...empty, adopts: [{ localId: 'n1', remoteId: 'r1', base, version: 'v2', differences: ['title'] }] })
  })

  it('a node removed locally archives its issue once; an issue missing from a partial read changes nothing', () => {
    assert.deepStrictEqual(plan({ links: [linked(base)] }).archives, [{ localId: 'n1', remoteId: 'r1' }])
    assert.deepStrictEqual(plan({ links: [{ ...linked(base), archived: true }] }), empty)
    assert.deepStrictEqual(plan({ local: [local({ ...base, title: 'Edited' })], links: [linked(base)] }).updates.length, 1, 'no remote read: push against base')
    assert.deepStrictEqual(plan({ local: [local(base)], links: [linked(base)] }), empty)
  })

  it('a field with an open proposal is not pushed until the proposal is decided; a newer remote value refreshes it', () => {
    const blocked = new Map([[SyncReconcile.blockKey({ localId: 'n1', field: 'title' }), 'Theirs']])
    const unread = plan({ local: [local({ ...base, title: 'Mine' })], links: [linked(base)], blocked })
    assert.deepStrictEqual(unread, empty)
    const unchanged = plan({ local: [local({ ...base, title: 'Mine' })], links: [linked(base)], remote: [remote({ ...base, title: 'Theirs' })], blocked })
    assert.deepStrictEqual(unchanged, empty, 'the waiting proposal already holds this remote value')
    const refreshed = plan({
      local: [local({ ...base, title: 'Mine' })],
      links: [linked(base)],
      remote: [remote({ ...base, title: 'Theirs v3' }, 'v3')],
      blocked,
    })
    assert.deepStrictEqual(refreshed.updates, [])
    assert.deepStrictEqual(
      refreshed.proposals.map(proposal => [proposal.to, proposal.remoteVersion]),
      [['Theirs v3', 'v3']],
    )
  })

  it('a proposal whose remote edit was undone is withdrawn', () => {
    const result = plan({
      local: [local(base)],
      links: [linked(base)],
      remote: [remote(base, 'v3')],
      blocked: new Map([[SyncReconcile.blockKey({ localId: 'n1', field: 'title' }), 'Theirs']]),
    })
    assert.deepStrictEqual(result, { ...empty, withdrawals: [{ localId: 'n1', field: 'title' }] })
  })

  it('a normalizer makes a representation-only difference plan nothing', () => {
    const result = plan({
      local: [local({ ...base, title: 'Ship it ' })],
      links: [linked(base)],
      remote: [remote({ ...base, title: '  Ship it' })],
      normalizers: { title: value => Option.match(asText(value), { onNone: () => value, onSome: text => text.trim() }) },
    })
    assert.deepStrictEqual(result, empty)
  })

  it('an adopted link waits for a person to promote it: its differences are listed, nothing is pushed, proposed or archived', () => {
    const adopted = { ...linked(base), promoted: false }
    const result = plan({ local: [local({ ...base, title: 'Local title' })], links: [adopted], remote: [remote({ ...base, title: 'Remote title' })] })
    assert.deepStrictEqual(result, { ...empty, unpromoted: [{ localId: 'n1', remoteId: 'r1', differences: ['title'] }] })
    assert.deepStrictEqual(plan({ links: [adopted] }).archives, [], 'an unpromoted issue is never archived')
  })

  it('a local read that skipped a file archives nothing', () => {
    assert.deepStrictEqual(plan({ links: [linked(base)], localComplete: false }), empty)
  })

  it('a complete remote read that no longer holds a linked issue lists it for a person, and pushes nothing to it', () => {
    const result = plan({ local: [local({ ...base, title: 'Edited' })], links: [linked(base)], remoteComplete: true })
    assert.deepStrictEqual(result, { ...empty, remoteMissing: [{ localId: 'n1', remoteId: 'r1' }] })
    assert.deepStrictEqual(
      plan({ local: [local(base)], links: [{ ...linked(base), archived: true }], remoteComplete: true }).remoteMissing,
      [],
      'an issue we archived is not missing',
    )
  })

  it('a create-owned field is sent with the create, then belongs to the tracker: applied, never pushed or proposed', () => {
    const owners: Ownership = { title: 'local', body: 'create' }
    const created = SyncReconcile.plan({
      ownership: owners,
      local: [local({ title: 'T', body: 'from the repo' }, 'n2')],
      links: [],
      remote: [],
      blocked: new Map(),
      localComplete: true,
      remoteComplete: false,
    })
    assert.deepStrictEqual(created.creates, [{ localId: 'n2', patch: { title: 'T', body: 'from the repo' } }])
    const later = SyncReconcile.plan({
      ownership: owners,
      local: [local({ title: 'T', body: 'edited in the repo' })],
      links: [linked({ title: 'T', body: 'from the repo' })],
      remote: [remote({ title: 'T', body: 'edited in the tracker' })],
      blocked: new Map(),
      localComplete: true,
      remoteComplete: true,
    })
    assert.deepStrictEqual([later.updates, later.proposals, later.applies], [[], [], [{ localId: 'n1', fields: { body: 'edited in the tracker' } }]])
  })

  it('an entity that left the sync scope is listed for a person and never archived', () => {
    const result = plan({ links: [linked(base)], outOfScope: new Set(['n1']) })
    assert.deepStrictEqual(result, { ...empty, leftScope: [{ localId: 'n1', remoteId: 'r1' }] })
  })
})
