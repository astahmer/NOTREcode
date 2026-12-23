import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
// The real drafts and spaces plugins, by path: a package dependency would link their code into members for one test.
import { draftsUpdate } from '@notrecode/drafts/contracts'
import { makeDraftsPlugin } from '@notrecode/drafts'
import { makeSpacesPlugin } from '@notrecode/spaces'
import { spacesCreate, spacesGet, spacesList, spacesPageAppend, spacesPageCreate, spacesPageRead, spacesPin, spacesSearch } from '@notrecode/spaces/contracts'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Exit } from 'effect'
import { membersAdd, orgsCreate, orgsProjectsAdd, threadsUnshare } from '../src/contracts.ts'
import { defaultOperationRights } from '../src/policy.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { database, root } from './harness.ts'

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** A member who may read, who may not edit: the role the spaces rights are decided against in this file. */
const viewer = as('viewer')
const outsider = as('outsider')
const member = as('member')

/**
 * Threads, the draft store, spaces and membership: the four plugins a spaces call actually loads. The spaces rights are
 * decided by members on the space's own scope, so every case here goes through the real guard chain.
 */
const spacesKernel = () => makeKernelWithBus([threadsPlugin, makeDraftsPlugin(), makeSpacesPlugin(), makeMembersPlugin({ owners: ['root'] })])

/** The failure behind an `Exit`, for asserting the reason in its message. */
const refused = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? assert.fail('expected a refusal') : JSON.stringify(exit.cause))

describe('members decide the spaces family on the space scope (spaces plan §3)', () => {
  it('the rights table maps every spaces operation to one right, and leaves the guard seam out', () => {
    assert.deepStrictEqual(
      Object.entries(defaultOperationRights).filter(([operation]) => operation.startsWith('spaces.')),
      [
        ['spaces.create', 'queue'],
        ['spaces.get', 'read'],
        ['spaces.remove', 'manage'],
        ['spaces.page.create', 'queue'],
        ['spaces.page.read', 'read'],
        ['spaces.page.write', 'queue'],
        ['spaces.page.append', 'queue'],
        ['spaces.page.patch', 'queue'],
        ['spaces.page.history', 'read'],
        ['spaces.page.restore', 'queue'],
        ['spaces.page.remove', 'manage'],
        ['spaces.page.move', 'queue'],
        ['spaces.page.rename', 'queue'],
        ['spaces.media.put', 'queue'],
        ['spaces.search', 'read'],
        ['spaces.pin', 'queue'],
        ['spaces.unpin', 'queue'],
        ['spaces.pins', 'read'],
        ['spaces.link', 'queue'],
        ['spaces.watch', 'read'],
      ],
      'every exposed spaces operation is decided; spaces.scopeOf is not, because the guard itself calls it',
    )
  })

  it.effect('(a) and (b): a project viewer reads a page, but appending to it or updating its draft is refused', () =>
    Effect.gen(function* () {
      const kernel = yield* spacesKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'proj-1' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'viewer', role: 'viewer' }).pipe(withInvocation(root))
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Launch', project: 'proj-1' }).pipe(withInvocation(root))
      const space = yield* kernel.invoke(spacesCreate, { title: 'Project docs', scope: { kind: 'project', ref: 'proj-1' } }).pipe(withInvocation(root))
      const page = yield* kernel.invoke(spacesPageCreate, { space: space.space.slug, title: 'Plan', text: 'v1\n' }).pipe(withInvocation(root))
      assert.strictEqual(thread.project, 'proj-1')

      const read = yield* kernel.invoke(spacesPageRead, { page: page.page.path }).pipe(withInvocation(viewer))
      assert.strictEqual(read.text, 'v1\n', 'a project viewer reads the page')

      const appended = yield* Effect.exit(kernel.invoke(spacesPageAppend, { page: page.page.path, text: 'more\n' }).pipe(withInvocation(viewer)))
      assert.include(refused(appended), 'OperationDenied')
      assert.strictEqual((yield* kernel.invoke(spacesPageRead, { page: page.page.path }).pipe(withInvocation(viewer))).text, 'v1\n', 'nothing was written')

      // (b) The body is an owned draft: editing it directly goes through the same project decision.
      const drafted = yield* Effect.exit(kernel.invoke(draftsUpdate, { draftId: page.page.draftId, update: 'AA==' }).pipe(withInvocation(viewer)))
      assert.include(refused(drafted), 'OperationDenied', 'a viewer cannot bypass the page guard through drafts.update')
    }).pipe(Effect.provide(database)),
  )

  it.effect('(c) a non-member of a private thread is refused the space of that thread', () =>
    Effect.gen(function* () {
      const kernel = yield* spacesKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      const secret = yield* kernel.invoke(threadsCreate, { title: 'Secret' }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsUnshare, { thread: secret.id }).pipe(withInvocation(root))
      const space = yield* kernel.invoke(spacesCreate, { title: 'Secret space', scope: { kind: 'thread', ref: secret.id } }).pipe(withInvocation(root))

      assert.include(refused(yield* Effect.exit(kernel.invoke(spacesGet, { space: space.space.slug }).pipe(withInvocation(outsider)))), 'OperationDenied')
      const read = yield* kernel.invoke(spacesGet, { space: space.space.slug }).pipe(withInvocation(root))
      assert.strictEqual(read.space.id, space.space.id, 'the installation owner still reads it')
    }).pipe(Effect.provide(database)),
  )

  it.effect('(d) spaces.list leaves out every row the caller cannot read', () =>
    Effect.gen(function* () {
      const kernel = yield* spacesKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'proj-1' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'viewer', role: 'viewer' }).pipe(withInvocation(root))
      yield* kernel.invoke(spacesCreate, { title: 'Project docs', scope: { kind: 'project', ref: 'proj-1' } }).pipe(withInvocation(root))
      const secret = yield* kernel.invoke(threadsCreate, { title: 'Secret' }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsUnshare, { thread: secret.id }).pipe(withInvocation(root))
      yield* kernel.invoke(spacesCreate, { title: 'Secret space', scope: { kind: 'thread', ref: secret.id } }).pipe(withInvocation(root))

      const listed = (who: Invocation) => Effect.map(kernel.invoke(spacesList, {}).pipe(withInvocation(who)), output => output.spaces.map(space => space.slug))
      assert.deepStrictEqual(yield* listed(viewer), ['project-docs'], 'a project viewer reads the project space, never the private one')
      assert.deepStrictEqual(yield* listed(outsider), [], 'a non-member lists nothing')
      assert.deepStrictEqual((yield* listed(root)).sort(), ['project-docs', 'secret-space'], 'the owner lists both')
    }).pipe(Effect.provide(database)),
  )

  it.effect('spaces.search across every space leaves out hits from spaces the caller cannot read', () =>
    Effect.gen(function* () {
      const kernel = yield* spacesKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'proj-1' }).pipe(withInvocation(root))
      yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'proj-2' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'viewer', role: 'viewer' }).pipe(withInvocation(root))
      const secret = yield* kernel.invoke(threadsCreate, { title: 'Secret', project: 'proj-2' }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsUnshare, { thread: secret.id }).pipe(withInvocation(root))
      const space = yield* kernel.invoke(spacesCreate, { title: 'Secret space', scope: { kind: 'thread', ref: secret.id } }).pipe(withInvocation(root))
      yield* kernel.invoke(spacesPageCreate, { space: space.space.slug, title: 'Keys', text: 'the zanzibar passphrase\n' }).pipe(withInvocation(root))

      const search = (who: Invocation) => kernel.invoke(spacesSearch, { query: 'zanzibar' }).pipe(withInvocation({ ...who, scope: { project: 'proj-1' } }))
      assert.deepStrictEqual((yield* search(viewer)).hits, [], 'a proj-1 viewer finds nothing in a private proj-2 thread space')
      assert.lengthOf((yield* search(root)).hits, 1, 'the owner still finds it')
    }).pipe(Effect.provide(database)),
  )

  it.effect('(e) a scope that cannot be resolved is refused, and nothing is written', () =>
    Effect.gen(function* () {
      const kernel = yield* spacesKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'proj-1' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'viewer', role: 'viewer' }).pipe(withInvocation(root))
      const space = yield* kernel.invoke(spacesCreate, { title: 'Project docs', scope: { kind: 'project', ref: 'proj-1' } }).pipe(withInvocation(root))
      yield* kernel.invoke(spacesPageCreate, { space: space.space.slug, title: 'Plan', text: 'v1\n' }).pipe(withInvocation(root))

      const denied = yield* Effect.exit(kernel.invoke(spacesPageAppend, { page: `${space.space.slug}/missing`, text: 'ghost\n' }).pipe(withInvocation(viewer)))
      assert.include(refused(denied), 'OperationDenied')
      assert.include(refused(denied), 'could not be resolved')
      const tree = yield* kernel.invoke(spacesGet, { space: space.space.slug }).pipe(withInvocation(viewer))
      assert.deepStrictEqual(
        tree.pages.map(page => page.path),
        [`${space.space.slug}/plan`],
        'the refused call wrote no page',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('a pin is decided on the thread and on the page: a readable page pins, a private one is refused', () =>
    Effect.gen(function* () {
      const kernel = yield* spacesKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'proj-1' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'member', role: 'member' }).pipe(withInvocation(root))
      const own = yield* kernel.invoke(threadsCreate, { title: 'Mine', project: 'proj-1' }).pipe(withInvocation(root))
      const docs = yield* kernel.invoke(spacesCreate, { title: 'Project docs', scope: { kind: 'project', ref: 'proj-1' } }).pipe(withInvocation(root))
      const plan = yield* kernel.invoke(spacesPageCreate, { space: docs.space.slug, title: 'Plan', text: 'v1\n' }).pipe(withInvocation(root))
      const secret = yield* kernel.invoke(threadsCreate, { title: 'Secret' }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsUnshare, { thread: secret.id }).pipe(withInvocation(root))
      const hidden = yield* kernel.invoke(spacesCreate, { title: 'Secret space', scope: { kind: 'thread', ref: secret.id } }).pipe(withInvocation(root))
      const leak = yield* kernel.invoke(spacesPageCreate, { space: hidden.space.slug, title: 'Keys', text: 'TOPSECRET\n' }).pipe(withInvocation(root))

      const pinned = yield* kernel.invoke(spacesPin, { thread: own.id, page: plan.page.path }).pipe(withInvocation(member))
      assert.strictEqual(pinned.pin.page.path, plan.page.path, 'a page the member reads pins into a thread the member queues on')
      const refusedPin = yield* Effect.exit(kernel.invoke(spacesPin, { thread: own.id, page: leak.page.path, mode: 'inline' }).pipe(withInvocation(member)))
      assert.include(refused(refusedPin), 'OperationDenied', 'a page of a private thread never pins into another thread')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a team space is decided by the organization role: a viewer reads it, a member edits it', () =>
    Effect.gen(function* () {
      const kernel = yield* spacesKernel()
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'viewer', role: 'viewer' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'member', role: 'member' }).pipe(withInvocation(root))
      const space = yield* kernel.invoke(spacesCreate, { title: 'Team handbook', scope: { kind: 'team' } }).pipe(withInvocation(root))
      const page = yield* kernel.invoke(spacesPageCreate, { space: space.space.slug, title: 'Onboarding', text: 'hello\n' }).pipe(withInvocation(root))

      assert.strictEqual((yield* kernel.invoke(spacesPageRead, { page: page.page.path }).pipe(withInvocation(viewer))).text, 'hello\n')
      assert.include(
        refused(yield* Effect.exit(kernel.invoke(spacesPageAppend, { page: page.page.path, text: 'x\n' }).pipe(withInvocation(viewer)))),
        'OperationDenied',
      )
      const edited = yield* kernel.invoke(spacesPageAppend, { page: page.page.path, text: 'welcome\n' }).pipe(withInvocation(member))
      assert.strictEqual(edited.text, 'hello\nwelcome\n', 'a member appends to a team space')
    }).pipe(Effect.provide(database)),
  )
})
