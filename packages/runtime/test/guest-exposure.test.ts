import { assert, describe, it } from '@effect/vitest'
import { guestExposure } from '../src/index.ts'
import { expand } from './distributed-operations.ts'

/**
 * Exactly what a guest browser may call (invite-collab C1). The door refuses anything else whatever the server
 * exposes, so this list is the whole of a guest's reach: every addition here is a permission change, not a feature.
 */
const guest = [
  'runtime.info',
  'serve.hot',
  'operations.contracts',
  'threads.get',
  'threads.list',
  // A page's thread chips in one read (upstream 3633d39e1c): the members guard drops every thread the caller cannot
  // read, as it does for `threads.list`, so a guest names its one thread and learns nothing of any other.
  'threads.titles',
  'threads.many',
  'threads.watch',
  'threads.access',
  'messages.list',
  'messages.watch',
  'messages.send',
  'presence.list',
  'presence.watch',
  'presence.leave',
  // The live watching chip (owner round 40): who joins, leaves or moves in the invited thread, as it happens.
  'presence.changed',
  // The guest's own "hide where I am" preference: the watching chip reads and writes it, never another participant's.
  'presence.visibility',
  'presence.setVisibility',
  // Who sees you (multiplayer M75): a guest is a person and sets its own status, never another participant's.
  'presence.setStatus',
  // Faces on the thread rows (multiplayer M11): only threads the guest may read, so its one thread.
  'presence.overview',
  // Who is typing (multiplayer M17): the guest's composer says it types in its one thread, and reads who else does there.
  'presence.typing',
  'participants.get',
  'participants.resolve',
  'participants.set',
  'participants.watch',
  'participants.avatar',
  'artifacts.get',
  'runs.get',
  'runs.list',
  'runs.watch',
  'runs.timeline',
  'runs.approve',
  'runs.reject',
  'runs.decideMany',
  'agent.events',
  'agent.run',
  'agent.steer',
  'agent.interrupt',
  'agent.context',
  'agents.ofThread',
  'agent.queue.list',
  'agent.queue.add',
  'agent.queue.remove',
  'agent.queue.move',
  'agent.queue.send',
  'portals.list',
  'portals.ticket',
  'drafts.open',
  'drafts.get',
  'drafts.watch',
  'drafts.update',
  'drafts.cursor',
  'drafts.claim',
  // The caller's own unsent text, never another person's.
  'drafts.kept',
  'drafts.keep',
  'drafts.keptWatch',
  // People's comments on the thread's messages (multiplayer M7): the members guard decides read and comment per grant.
  'comments.list',
  'comments.watch',
  'comments.add',
  'comments.resolve',
  'comments.edit',
  // Drafted annotations on a passage (multiplayer M14): the members guard needs comment to draft and queue to send.
  'annotations.list',
  'annotations.watch',
  'annotations.add',
  'annotations.update',
  'annotations.remove',
  'annotations.reveal',
  'annotations.send',
  // A commenter's drafts to the people (M15): discussions as comments.add makes them, so the guard needs comment.
  'annotations.discuss',
  'drop.send',
  'drop.list',
  'drop.watch',
  'drop.open',
  'drop.keys.register',
  'drop.keys.get',
  'ui.contributions',
  'ui.operations',
  'ui.module',
  'docklayout.get',
  // Push for the guest's own device (M53, D132): a phone paired from an invitation subscribes over the relay as a served
  // page does. Each call reads or writes only the caller's own subscriptions; rows addressed to the guest are all it gets.
  'push.publicKey',
  'push.subscribe',
  'push.list',
  'push.unsubscribe',
] as const

describe('@guest exposure', () => {
  it('expands to exactly the operations a guest needs to read, chat and co-edit one thread', () => {
    assert.deepStrictEqual([...expand(['@guest'])].sort(), [...guest].sort())
    assert.deepStrictEqual([...expand([guestExposure])].sort(), [...guest].sort())
  })

  it('serves nothing beyond what a full client already serves, so a guest is never the only route to an operation', () => {
    const full = expand(['@default', '@ui'])
    assert.includeMembers([...full], [...guest])
  })

  // Opening any file on the machine is the owner's own read (owner round 108): a full client reaches it, a guest or a
  // share link never does, and `ownerOnly` refuses it to a paired device even where a server exposes it.
  it('never lets a guest or a share link open a file on the machine', () => {
    const full = expand(['@ui'])
    const guests: ReadonlySet<string> = new Set(guest)
    assert.include(full, 'fs.open')
    assert.include(full, 'fs.browseRoots')
    assert.isFalse(guests.has('fs.open'))
    assert.isFalse(guests.has('fs.browseRoots'))
  })

  it('shares no operation with @admin, and names no configuration, invite, credential or thread start', () => {
    const admin = new Set(expand(['@admin']))
    assert.deepStrictEqual(
      guest.filter(operation => admin.has(operation)),
      [],
    )
    for (const operation of guest) {
      assert.isFalse(operation.startsWith('config.'), `${operation} would hand a guest the installation's settings`)
      assert.isFalse(operation.startsWith('invites.'), `${operation} would let a guest invite further people`)
      assert.isFalse(operation.startsWith('web.'), `${operation} would mint or list browser credentials`)
    }
    for (const operation of ['threads.create', 'drafts.list', 'drafts.create', 'docklayout.set', 'threads.share']) assert.notInclude(guest, operation)
  })

  // "Here now" (multiplayer M17): who else is where, across every thread the caller reads. A full client's read only; a
  // guest's sidebar draws the section from `presence.overview`, which names its one thread and nothing else.
  it('serves presence.here to a full client and never to a guest', () => {
    assert.include(expand(['@default']), 'presence.here')
    assert.notInclude(guest, 'presence.here')
  })

  it('files the invites and shared-draft operations the invitation flow adds where their callers can reach them', () => {
    // A guest is never an inviter and never audits; only an owner token and a UI client reach these.
    assert.includeMembers([...expand(['@ui'])], ['invites.create', 'invites.list', 'invites.revoke'])
    assert.includeMembers([...expand(['@admin'])], ['invites.audit'])
    for (const operation of ['invites.create', 'invites.list', 'invites.revoke', 'invites.audit']) assert.notInclude(guest, operation)
    assert.includeMembers([...expand(['@default'])], ['drafts.open', 'drafts.cursor'])
  })

  it('files the Publish tab operations for a full client and keeps every public page out of a guest’s reach', () => {
    // A guest only ever reaches its one thread: it never publishes, previews, summarizes or downloads a page of it.
    const publish = [
      'shareLinks.create',
      'shareLinks.list',
      'shareLinks.revoke',
      'shareLinks.reset',
      'shareLinks.preview',
      'shareLinks.summarize',
      'shareLinks.download',
    ]
    assert.includeMembers([...expand(['@ui'])], publish)
    for (const operation of [...publish, 'shareLinks.open']) assert.notInclude(guest, operation)
    assert.notInclude([...expand(['@ui', '@default'])], 'shareLinks.open', 'the token is the credential: the /share/ route is its only caller')
  })

  it("serves the sharer's side of a guest join to a UI client only, and its internal calls to no client", () => {
    // Multiplayer D66–D68: the sharer lists waiting browsers, approves or denies one, and shows an in-person code. A
    // guest never decides its own join, and the calls between web-auth and invites stay in-process.
    const sharer = ['invites.pending', 'invites.approve', 'invites.deny', 'invites.code']
    assert.includeMembers([...expand(['@ui'])], sharer)
    const everyClient = new Set(expand(['@default', '@ui', '@admin', '@guest']))
    for (const operation of sharer) assert.notInclude(guest, operation)
    for (const operation of ['invites.joinRequested', 'web.guestRequests', 'web.guestDecide', 'web.guestCode'])
      assert.isFalse(everyClient.has(operation), `${operation} is an in-process call, never a client's`)
  })

  it('keeps project rules and Keep private away from a guest: only members decide who a project shares with', () => {
    const rules = ['orgs.rules.list', 'orgs.rules.set', 'orgs.rules.remove', 'threads.keepPrivate']
    assert.includeMembers([...expand(['@default'])], rules)
    for (const operation of rules) assert.notInclude(guest, operation)
  })

  it('files the multiplayer inventory and its revokes on @ui only, never on a guest', () => {
    // Settings › Multiplayer and the header reach chip: what is exposed and the way to take it back are the owner's and
    // each sharer's, so a guest reads none of it and revokes nothing.
    const multiplayer = ['multiplayer.status', 'multiplayer.exposure', 'multiplayer.revoke', 'multiplayer.revokeAll', 'multiplayer.summary']
    assert.includeMembers([...expand(['@ui'])], multiplayer)
    for (const operation of multiplayer) {
      assert.notInclude(guest, operation)
      assert.notInclude(expand(['@default']), operation)
    }
  })
})
