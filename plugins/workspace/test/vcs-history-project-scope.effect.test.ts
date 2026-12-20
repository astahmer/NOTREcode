import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { LoadLog, LoadRoots, offeredRoots, ReadOpening, VcsHistoryMessage, VcsHistoryNoDeps } from '../src/ui/vcs-history.ts'

/**
 * VCS history follows the page's project scope (views-and-projects VP7): with no `data-scoped-project` its repository
 * picker chooses as before (the pick, else the focused thread); with a project scoped the picker hides and the graph reads
 * that project's repository, following each change; All has no one repository, so it follows the focused thread.
 */

const thread = 'thread-1'
const read = { revset: '', hideEmpty: true, hideLanded: true, limit: 200 }
const failed = VcsHistoryMessage.LoadFailed({ problem: { message: 'no repository', hint: '' } })
const picker = Locator.attr('data-vcs-source')

/** The panel as it opens on the page's scope (`undefined`: none), following `thread-1`. */
const opened = (scoped: string | undefined) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(VcsHistoryNoDeps, {})
    s.expectExact(ReadOpening.make(), LoadRoots.make())
    s.resolve(
      ReadOpening,
      VcsHistoryMessage.Opened({
        revision: '',
        thread: '',
        pick: '',
        query: '',
        landed: '',
        focused: thread,
        ...(scoped === undefined ? {} : { scoped }),
      }),
    )
    s.resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots: [], serverProject: null }))

    return s
  })

describe('VCS history and the page’s project scope', () => {
  it.effect('scope off: its own repository picker, following the focused thread as before', () =>
    Effect.gen(function* () {
      const s = yield* opened(undefined)
      s.expectHas(LoadLog.make({ root: '', thread, ...read })).resolve(LoadLog, failed)
      s.expect(picker).toHaveAttribute('data-vcs-source', 'thread')
    }),
  )

  it.effect('scope on a project: the picker hides and the graph reads that project, following each change and scope off', () =>
    Effect.gen(function* () {
      const s = yield* opened('/home/me/app')
      s.expectHas(LoadLog.make({ root: '/home/me/app', thread: '', ...read })).resolve(LoadLog, failed)
      s.expect(picker).toBeAbsent()

      s.subscription('vcsScopedProject', VcsHistoryMessage.ScopedProject({ project: '/home/me/lib' }))
      s.expectHas(LoadLog.make({ root: '/home/me/lib', thread: '', ...read })).resolve(LoadLog, failed)
      s.expect(picker).toBeAbsent()

      // The focused thread moving does not move a scoped graph: the bubble chooses it.
      s.subscription('vcsFocusedThread', VcsHistoryMessage.FollowedThread({ threadId: 'thread-2' }))
      s.expectNone()

      s.subscription('vcsScopedProject', VcsHistoryMessage.ScopedProject({}))
      s.expectHas(LoadLog.make({ root: '', thread: 'thread-2', ...read })).resolve(LoadLog, failed)
      s.expect(picker).toHaveAttribute('data-vcs-source', 'thread')
    }),
  )

  it.effect('scope on All: no one repository, so the picker hides and the graph follows the focused thread', () =>
    Effect.gen(function* () {
      const s = yield* opened('')
      s.expectHas(LoadLog.make({ root: '', thread, ...read })).resolve(LoadLog, failed)
      s.expect(picker).toBeAbsent()
    }),
  )

  const roots = [
    { root: '/home/me/app', label: 'app' },
    { root: '/home/me/lib', label: 'lib' },
    { root: '/home/me/other', label: 'other' },
  ]
  const offered = (model: Parameters<typeof offeredRoots>[0]) => offeredRoots(model).map(option => option.root)

  /** A story opened with scope off under `view` (`undefined`: none), its repositories read. */
  const story = (view?: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const s = yield* Story.make(VcsHistoryNoDeps, {})
      s.resolve(
        ReadOpening,
        VcsHistoryMessage.Opened({ revision: '', thread: '', pick: '', query: '', landed: '', focused: thread, ...(view === undefined ? {} : { view }) }),
      )
        .resolve(LoadLog, failed)
        .resolve(LoadRoots, VcsHistoryMessage.RootsLoaded({ roots, serverProject: null }))

      return s
    })

  it.effect('scope off under a view: the picker offers only the view’s projects, following each change of the view', () =>
    Effect.gen(function* () {
      const s = yield* story(['/home/me/app', '/home/me/lib'])
      assert.deepStrictEqual(offered(s.model), ['/home/me/app', '/home/me/lib'])
      s.send(VcsHistoryMessage.LayoutProjects({ projects: ['/home/me/other'] }))
      assert.deepStrictEqual(offered(s.model), ['/home/me/other'])
      // The view gone: every repository again.
      s.send(VcsHistoryMessage.LayoutProjects({}))
      assert.deepStrictEqual(offered(s.model), ['/home/me/app', '/home/me/lib', '/home/me/other'])
    }),
  )

  it.effect('scope off with no view: the picker offers every repository, as before', () =>
    Effect.gen(function* () {
      const s = yield* story()
      assert.deepStrictEqual(offered(s.model), ['/home/me/app', '/home/me/lib', '/home/me/other'])
    }),
  )
})
