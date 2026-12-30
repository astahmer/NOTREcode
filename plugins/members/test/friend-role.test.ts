import { assert, describe, it } from '@effect/vitest'
import type { Membership } from '../src/contracts.ts'
import { type DecideOptions, emptySnapshot, Policy, type Snapshot } from '../src/policy.ts'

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
  orgs: [{ id: 'acme', name: 'Acme', isDefault: true, createdBy: 'root', createdAt: 0 }],
  memberships: [member('ana', 'owner'), member('fay', 'friend'), member('max', 'member')],
}

const base: DecideOptions = {
  snapshot,
  subject: 'fay',
  installationOwners: new Set(['root']),
  operation: 'messages.list',
  right: 'read',
  thread: { id: 't1', project: null, createdBy: 'ana' },
  project: null,
  defaultVisibility: 'shared',
}

describe('the friend role', () => {
  it('reads and comments only, and starts and steers agents only when members.friendAgents is on', () => {
    assert.isTrue(Policy.decide(base).allowed, 'a friend reads')
    assert.isTrue(Policy.decide({ ...base, operation: 'comments.add', right: 'comment' }).allowed, 'a friend comments')
    assert.isFalse(Policy.decide({ ...base, operation: 'messages.send', right: 'queue' }).allowed, 'off: a friend sends nothing')
    assert.isTrue(Policy.decide({ ...base, operation: 'messages.send', right: 'queue', friendAgents: true }).allowed, 'on: a friend starts and steers agents')
    for (const friendAgents of [false, true]) {
      assert.isFalse(Policy.decide({ ...base, operation: 'runs.approve', right: 'approve', friendAgents }).allowed, 'never approves')
      assert.isFalse(Policy.decide({ ...base, operation: 'threads.share', right: 'manage', friendAgents }).allowed, 'never shares')
    }
  })

  it('never escapes its ceiling on a thread it created, even for sharing or with friendAgents on', () => {
    const own: DecideOptions = { ...base, thread: { id: 't2', project: null, createdBy: 'fay' } }
    assert.isFalse(Policy.decide({ ...own, operation: 'threads.share', right: 'manage' }).allowed, 'a friend creator cannot share')
    assert.isFalse(Policy.decide({ ...own, operation: 'messages.send', right: 'queue' }).allowed, 'agents off: a friend creator sends nothing')
    assert.isFalse(
      Policy.decide({ ...own, operation: 'threads.share', right: 'manage', friendAgents: true }).allowed,
      'even with agents on a friend creator still cannot share',
    )
  })

  it('still lets a member creator share the thread it created', () => {
    const own: DecideOptions = {
      ...base,
      subject: 'max',
      thread: { id: 't3', project: null, createdBy: 'max' },
      operation: 'threads.share',
      right: 'manage',
    }
    assert.isTrue(Policy.decide(own).allowed)
  })

  it('asks a friend creator for approval on its own turn, never a member creator', () => {
    const as = (subject: string, createdBy: string) => ({
      snapshot,
      subject,
      installationOwners: new Set(['root']),
      thread: { id: 't4', project: null, createdBy },
      defaultVisibility: 'shared' as const,
    })
    assert.isTrue(Policy.asksApproval(as('fay', 'fay')), 'a friend creator asks approval')
    assert.isFalse(Policy.asksApproval(as('max', 'max')), 'a member creator does not')
    assert.isTrue(Policy.asksApproval(as('fay', 'ana')), 'anyone but the creator asks under the default policy')
  })
})
