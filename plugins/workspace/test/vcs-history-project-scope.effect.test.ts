import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { LoadLog, LoadRoots, ReadOpening, VcsHistoryMessage, VcsHistoryNoDeps } from '../src/ui/vcs-history.ts'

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
      VcsHistoryMessage.Opened({ revision: '', thread: '', pick: '', query: '', landed: '', focused: thread, ...(scoped === undefined ? {} : { scoped }) }),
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
})
