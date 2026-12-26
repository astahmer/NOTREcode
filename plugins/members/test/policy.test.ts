import { assert, describe, it } from '@effect/vitest'
import type { Membership, Right } from '../src/contracts.ts'
import { type DecideOptions, defaultOperationRights, emptySnapshot, Policy, type Snapshot } from '../src/policy.ts'

const member = (participant: string, role: string, options: { readonly org?: string; readonly project?: string } = {}): Membership => ({
  org: options.org ?? 'acme',
  participant,
  name: null,
  source: 'token',
  role,
  project: options.project ?? null,
  reportsTo: null,
  addedBy: 'root',
  addedAt: 0,
})

const snapshot: Snapshot = {
  ...emptySnapshot,
  orgs: [
    { id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 0 },
    { id: 'labs', name: 'Labs', isDefault: false, createdBy: 'root', createdAt: 1 },
  ],
  memberships: [member('ana', 'owner'), member('ben', 'viewer'), member('ben', 'member', { project: 'web' }), member('cleo', 'member', { org: 'labs' })],
  projects: [{ org: 'labs', project: 'research' }],
}

const base: DecideOptions = {
  snapshot,
  subject: 'ben',
  installationOwners: new Set(['root']),
  operation: 'messages.send',
  right: 'queue',
  thread: { id: 't1', project: null, createdBy: 'ana' },
  project: null,
  defaultVisibility: 'shared',
}

describe('policy', () => {
  it('requires steer to ask an advisor', () => {
    assert.strictEqual(defaultOperationRights['advisor.ask'], defaultOperationRights['agent.run'])
    const request = { ...base, operation: 'advisor.ask', right: 'steer' as const }
    assert.isFalse(Policy.decide(request).allowed)
    assert.isTrue(Policy.decide({ ...request, thread: { id: 't2', project: 'web', createdBy: 'ana' } }).allowed)
  })
  it('decides the temporary-thread create like threads.create: queue, never a viewer', () => {
    assert.strictEqual(defaultOperationRights['threads.createTemporary'], 'queue')
    const request = { ...base, operation: 'threads.createTemporary', right: 'queue' as const, thread: undefined }
    assert.isFalse(Policy.decide(request).allowed, 'a viewer cannot create a temporary thread')
    const queued = { ...snapshot, memberships: [...snapshot.memberships, member('dina', 'member')] }
    assert.isTrue(Policy.decide({ ...request, snapshot: queued, subject: 'dina' }).allowed, 'a member with queue can')
  })

  it('needs read on the thread to ask which agents there can still change files', () => {
    const request = { ...base, operation: 'agent.onlyReads', right: defaultOperationRights['agent.onlyReads'] }
    assert.strictEqual(request.right, 'read')
    assert.isTrue(Policy.decide(request).allowed, 'a viewer of the organization')
    assert.isFalse(Policy.decide({ ...request, subject: 'cleo' }).allowed, 'a member of another organization')
  })

  it('a project role overrides the organization role in that project only', () => {
    assert.isFalse(Policy.decide(base).allowed, 'viewer in the organization')
    assert.isTrue(Policy.decide({ ...base, thread: { id: 't2', project: 'web', createdBy: 'ana' } }).allowed, 'member in project web')
  })

  it('a claimed project follows its organization; others fall back to the default one', () => {
    const research = { id: 't3', project: 'research', createdBy: 'cleo' }
    assert.isTrue(Policy.decide({ ...base, subject: 'cleo', thread: research }).allowed)
    assert.isFalse(Policy.decide({ ...base, subject: 'ana', thread: research }).allowed, 'an acme owner is nobody in labs')
    assert.isFalse(Policy.decide({ ...base, subject: 'cleo' }).allowed, 'an unclaimed thread is in acme')
  })

  it('no organization, or an installation owner: allowed', () => {
    assert.isTrue(Policy.decide({ ...base, snapshot: emptySnapshot, subject: 'stranger' }).allowed)
    assert.isTrue(Policy.decide({ ...base, subject: 'root' }).allowed)
    assert.isTrue(Policy.decide({ ...base, snapshot: emptySnapshot, subject: 'stranger', thread: undefined }).allowed, 'not a guest: no thread, still allowed')
  })

  it('a guest is decided by its invitation grant even with no organization', () => {
    const granted = (rights: ReadonlyArray<Right>, pattern = 'guest:inv_a:*'): Snapshot => ({
      ...emptySnapshot,
      threads: new Map([['t1', { visibility: 'shared', grants: [{ participant: pattern, rights: [...rights], grantedBy: 'root', at: 0 }] }]]),
    })
    const guest: DecideOptions = { ...base, snapshot: granted(['read']), subject: 'guest:inv_a:1', operation: 'messages.list', right: 'read' }
    assert.isTrue(Policy.decide(guest).allowed, 'read on the thread its invitation granted')
    assert.isFalse(Policy.decide({ ...guest, operation: 'messages.send', right: 'queue' }).allowed, 'a viewer grant cannot send')
    assert.isFalse(Policy.decide({ ...guest, thread: { id: 't2', project: null, createdBy: 'root' } }).allowed, 'another thread')
    assert.isFalse(Policy.decide({ ...guest, thread: undefined, operation: 'threads.create', right: 'queue' }).allowed, 'a call without a thread')
    assert.isFalse(Policy.decide({ ...guest, subject: 'guest:inv_ab:1' }).allowed, "another invitation's guest")
    assert.isFalse(Policy.decide({ ...guest, subject: 'guest:inv_b:1' }).allowed)
    assert.isTrue(Policy.decide({ ...guest, snapshot: granted(['read', 'queue']), operation: 'messages.send', right: 'queue' }).allowed)
    assert.isTrue(Policy.decide({ ...guest, snapshot: granted(['read'], 'guest:inv_a:1') }).allowed, 'an exact grant still matches')
  })

  it("a guest grant pattern matches only its own invitation's guests", () => {
    assert.isTrue(Policy.grantMatches('guest:inv_a:*', 'guest:inv_a:3'))
    assert.isFalse(Policy.grantMatches('guest:inv_a:*', 'guest:inv_ab:1'), 'a prefix is not a match')
    assert.isFalse(Policy.grantMatches('guest:inv_a:*', 'guest:inv_a'), 'a guest is numbered')
    assert.isTrue(Policy.grantMatches('alice', 'alice'))
    assert.isFalse(Policy.grantMatches('alice', 'alicia'))
    assert.isFalse(Policy.grantMatches('*', 'anyone'), 'only an invitation pattern is a wildcard')
  })

  it('private by default keeps a thread to its creator, admins and grants', () => {
    const privately = { ...base, defaultVisibility: 'private' as const, operation: 'messages.list', right: 'read' as const }
    assert.isFalse(Policy.decide({ ...privately, thread: { id: 't4', project: 'web', createdBy: 'ana' } }).allowed)
    assert.isTrue(Policy.decide({ ...privately, thread: { id: 't4', project: 'web', createdBy: 'ben' } }).allowed, 'the creator')
    const granted: Snapshot = {
      ...snapshot,
      threads: new Map([['t4', { visibility: 'private', grants: [{ participant: 'ben', rights: ['read'], grantedBy: 'ana', at: 0 }] }]]),
    }
    assert.isTrue(Policy.decide({ ...privately, snapshot: granted, thread: { id: 't4', project: 'web', createdBy: 'ana' } }).allowed)
  })

  it('patterns match exact ids, prefixes and everything', () => {
    assert.isTrue(Policy.matches('*', 'runs.approve'))
    assert.isTrue(Policy.matches('runs.*', 'runs.approve'))
    assert.isFalse(Policy.matches('runs.*', 'runsx.approve'))
    assert.isFalse(Policy.matches('messages.list', 'messages.send'))
  })

  it('an agent decides as the person it acts for', () => {
    assert.strictEqual(
      Policy.subjectOf({ id: 'agent:a', kind: 'agent', onBehalfOf: { id: 'agent:b', kind: 'agent', onBehalfOf: { id: 'ben', kind: 'human' } } }).id,
      'ben',
    )
  })

  it('a participant another installation vouches for is its own subject', () => {
    assert.strictEqual(
      Policy.subjectOf({ id: 'did:key:bob', kind: 'human', installation: 'did:key:b', onBehalfOf: { id: 'local', kind: 'human' } }).id,
      'did:key:bob',
      'a remote chain cannot claim the local owner',
    )
    assert.strictEqual(
      Policy.subjectOf({ id: 'agent:x', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } }).id,
      'alice',
      'a local chain keeps its principal',
    )
    assert.strictEqual(
      Policy.subjectOf({ id: 'agent:x', kind: 'agent', onBehalfOf: { id: 'did:key:bob', kind: 'human', installation: 'did:key:b' } }).id,
      'did:key:bob',
      'a local agent acting for a remote human decides as that human',
    )
  })
})

// Owner 2026-12-18: who needs approval moved out of its own panel; the installation default is a Settings choice
// (`members.defaultApprovals`) and a thread's own choice, made in Share, still wins.
describe('who needs approval falls back to the installation default', () => {
  const thread = { id: 't1', project: null, createdBy: 'ana' }
  const options = { snapshot, subject: 'ben', installationOwners: new Set(['root']), thread, defaultVisibility: 'shared' as const }

  it('a thread nobody chose for follows members.defaultApprovals', () => {
    assert.strictEqual(Policy.approvalPolicyOf(options), 'everyone')
    assert.strictEqual(Policy.approvalPolicyOf({ ...options, defaultApprovals: 'nobody' }), 'nobody')
    assert.isTrue(Policy.asksApproval(options))
    assert.isFalse(Policy.asksApproval({ ...options, defaultApprovals: 'nobody' }))
  })

  it('a thread that chose keeps its choice over the default', () => {
    const chosen = { ...snapshot, threads: new Map([['t1', { visibility: 'shared' as const, grants: [], approvals: 'everyone' as const }]]) }
    assert.strictEqual(Policy.approvalPolicyOf({ ...options, snapshot: chosen, defaultApprovals: 'nobody' }), 'everyone')
    assert.isTrue(Policy.asksApproval({ ...options, snapshot: chosen, defaultApprovals: 'nobody' }))
  })
})
