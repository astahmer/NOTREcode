import '../../support/no-network.ts'
import { Component } from '@effect/ui'
import { Dialog, DialogEvents } from '@effect/ui-kit'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import type { RealProjects } from '../../../src/domain/real-projects.ts'
import { makeListedPage } from '../../support/ui/pull-request-list-pages.ts'
import { RestoreFocusAfterRemount } from '../../../src/ui/pull-requests/focus-after-remount.ts'
import { LocatePanel } from '../../../src/ui/pull-requests/locate-panel.ts'
import { MoveFocusWithArrows } from '../../../src/ui/pull-requests/move-focus-with-arrows.ts'
import {
  ChangeSavedViews,
  KeepLastSettings,
  PullRequestListPanel,
  ReadPanelParams,
  ReadProjects,
  ReadPullRequestList,
  RecallPullRequestList,
  RememberFocusForRemount,
  RememberPickedView,
  SaveNewView,
} from '../../../src/ui/pull-requests/pull-request-list-panel.ts'
import { PullRequestListPanelMessage } from '../../../src/ui/pull-requests/pull-request-list-panel-message.ts'
import {
  defaultPullRequestListParams,
  pullRequestListArgsOf,
  readPullRequestListParams,
  writePullRequestListParams,
  writeProjectsParam,
} from '../../../src/ui/pull-requests/pull-request-list-params.ts'
import type { SavedView, SavedViewsChange } from '../../../src/ui/pull-requests/saved-views.ts'

const merged: SavedView = {
  id: 'merged',
  name: 'Merged lately',
  params: { ...defaultPullRequestListParams, state: 'merged', sort: 'newest', search: 'login', projects: writeProjectsParam(['/work/app', '/work/site']) },
}
const mine: SavedView = { id: 'mine', name: 'Mine', params: { ...defaultPullRequestListParams, involvement: 'authored' } }

const withProject = (path: string): SavedView['params'] => ({ ...defaultPullRequestListParams, projects: writeProjectsParam([path]) })

interface Opened {
  readonly params?: Partial<SavedView['params']>
  readonly views?: ReadonlyArray<SavedView>
  readonly pickedViewId?: string
  readonly setAsideAs?: string
  readonly found?: RealProjects
}

const listed = (params: SavedView['params'], repositories?: []) =>
  PullRequestListPanelMessage.SucceededReadPullRequestList({
    args: pullRequestListArgsOf(params),
    page: makeListedPage([], repositories === undefined ? {} : { repositories }),
  })

const openedPanel = ({ params = {}, views = [], pickedViewId, setAsideAs, found = { projects: [], workingFolders: [] } }: Opened = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PullRequestListPanel, {})

    const all = { ...defaultPullRequestListParams, ...params }
    return s
      .mounted(LocatePanel, { inSidebar: false })
      .resolve(
        ReadPanelParams,
        PullRequestListPanelMessage.CompletedReadPanelParams({
          params: writePullRequestListParams(all),
          savedViews: { views, setAsideAs: setAsideAs ?? null },
          pickedViewId: pickedViewId ?? null,
        }),
      )
      .expectMount(RestoreFocusAfterRemount({}))
      .resolve(RecallPullRequestList, PullRequestListPanelMessage.CompletedRecallPullRequestList({ recalled: null, stale: true }))
      .resolve(ReadProjects, PullRequestListPanelMessage.SucceededReadProjects({ found }))
      .resolve(ReadPullRequestList, listed(readPullRequestListParams(writePullRequestListParams(all))))
  })

const openedMenu = (opened: Opened = {}) =>
  Effect.map(openedPanel(opened), s =>
    s.childEmit(Dialog, 'pull-request-saved-views', DialogEvents.RequestedOpen({ triggerId: null })).expectMount(MoveFocusWithArrows({})),
  )

const viewsButton = Locator.attr('id', 'pull-request-saved-views-button')
const menu = Locator.attr('data-pr-views-menu')
const nameDialog = Locator.attr('data-pr-view-name')
const menuButton = (name: string) => Locator.inside(menu, HtmlLocator.role('button', { name, hidden: true }))
const inNameDialog = (role: 'button' | 'textbox' | 'heading', name: string) => Locator.inside(nameDialog, HtmlLocator.role(role, { name, hidden: true }))
const nameField = inNameDialog('textbox', 'Name')
const nameProblem = Locator.attr('id', 'pull-request-view-name-problem')
const modifiedMark = Locator.attr('data-pr-view-modified')

const changed = (change: SavedViewsChange, views: ReadonlyArray<SavedView>) =>
  PullRequestListPanelMessage.SucceededChangeSavedViews({ change, outcome: { _tag: 'Changed', views } })

describe('saved views of the pull request list', () => {
  it.effect('applies every setting of the view picked, and closes the menu', () =>
    Effect.gen(function* () {
      const s = yield* openedMenu({ views: [merged, mine] })
      s.expect(viewsButton).toHaveAttribute('aria-label', 'Saved views').expect(viewsButton).toHaveText('Views')
      s.click(menuButton('Merged lately'))
        .expect(menu)
        .toBeAbsent()
        .expect(viewsButton)
        .toHaveText('Merged lately')
        .expect(viewsButton)
        .toHaveAttribute('aria-label', 'Saved views: Merged lately')
        .expect(HtmlLocator.role('button', { name: 'Projects: app, site' }))
        .toHaveText('2 projects')
        .resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(IslandEvents.ParamsChanged({ params: writePullRequestListParams(merged.params) }))
        .resolve(ReadPullRequestList, listed(merged.params))
    }),
  )

  it.effect('marks the picked view as modified after a remount, and offers to update it', () =>
    Effect.gen(function* () {
      const s = yield* openedMenu({ views: [merged, mine], pickedViewId: 'merged', params: { state: 'closed' } })
      s.expect(viewsButton)
        .toHaveAttribute('aria-label', 'Saved views: Merged lately, modified')
        .expect(modifiedMark)
        .toExist()
        .expect(menuButton('Merged lately'))
        .toHaveAttribute('aria-current', 'true')
        .click(menuButton('Update saved view'))
      const params = { ...defaultPullRequestListParams, state: 'closed' } as const
      const update = { _tag: 'Update', id: 'merged', params } as const
      expect(s.pending.map(entry => entry.command.args)).toEqual([{ change: update }])
      s.resolve(ChangeSavedViews, changed(update, [{ ...merged, params }, mine]))
        .resolve(RememberPickedView, Component.noop)
        .expect(menu)
        .toBeAbsent()
        .expect(modifiedMark)
        .toBeAbsent()
    }),
  )

  it.effect('selects a view that holds a working folder as unmodified, whichever of the two paths the settings hold', () =>
    Effect.gen(function* () {
      const views = [{ id: 'old', name: 'Old view', params: withProject('/threads/thread-1') }]
      const found = { projects: [{ path: '/work/app', name: 'app' }], workingFolders: [{ path: '/threads/thread-1', project: '/work/app' }] }
      for (const path of ['/threads/thread-1', '/work/app']) {
        const s = yield* openedPanel({ views, pickedViewId: 'old', params: withProject(path), found })
        s.expect(viewsButton)
          .toHaveAttribute('aria-label', 'Saved views: Old view')
          .expect(modifiedMark)
          .toBeAbsent()
          .expect(HtmlLocator.role('button', { name: 'Projects: app' }))
          .toHaveText('app')
      }
    }),
  )

  it.effect('offers no update of an unmodified view, and only a save without a selected one', () =>
    Effect.gen(function* () {
      const selected = yield* openedMenu({ views: [merged, mine], params: mine.params })
      selected
        .expect(viewsButton)
        .toHaveText('Mine')
        .expect(menuButton('Update saved view'))
        .toBeAbsent()
        .expect(menuButton('Rename view…'))
        .toExist()
        .expect(menuButton('Delete view'))
        .toExist()
      const none = yield* openedMenu()
      none
        .expect(menu)
        .toHaveText(/No saved view yet\./)
        .expect(menuButton('Save current view…'))
        .toExist()
        .expect(menuButton('Rename view…'))
        .toBeAbsent()
        .expect(menuButton('Delete view'))
        .toBeAbsent()
    }),
  )

  it.effect('remembers the picked view for the settings changed next', () =>
    Effect.gen(function* () {
      const s = yield* openedPanel({ views: [mine], pickedViewId: 'mine', params: mine.params })
      s.childEmit(SelectField, 'sort', SelectFieldEvents.Changed({ value: 'oldest' }))
      const params = { ...mine.params, sort: 'oldest' } as const
      expect(s.pending.map(entry => entry.command.args)).toEqual([{ params }, { focus: 'sort', pickedView: { params, id: 'mine' } }])
      s.resolve(KeepLastSettings, Component.noop)
        .resolve(RememberFocusForRemount, PullRequestListPanelMessage.CompletedRememberFocusForRemount())
        .emitted(IslandEvents.ParamsChanged({ params: writePullRequestListParams(params) }))
        .expect(modifiedMark)
        .toExist()
    }),
  )

  it.effect('saves the current settings under the name typed, once it is a valid one', () =>
    Effect.gen(function* () {
      const s = yield* openedMenu({ views: [mine], params: { state: 'closed' } })
      s.click(menuButton('Save current view…')).expect(menu).toBeAbsent().expect(nameField).toHaveValue('').expect(nameProblem).toHaveText('')
      s.submit(Locator.inside(nameDialog, Locator.tag('form')))
        .expect(nameProblem)
        .toHaveText('Enter a name for this view.')
        .expect(nameField)
        .toHaveAttribute('aria-invalid', 'true')
        .type(nameField, 'MINE')
        .expect(nameProblem)
        .toHaveText('A view with this name already exists.')
        .submit(Locator.inside(nameDialog, Locator.tag('form')))
        .expectNone()
        .type(nameField, 'Closed ones')
        .expect(nameProblem)
        .toHaveText('')
        .submit(Locator.inside(nameDialog, Locator.tag('form')))
      const params = { ...defaultPullRequestListParams, state: 'closed' } as const
      expect(s.pending.map(entry => entry.command.args)).toEqual([{ name: 'Closed ones', params }])
      const closed: SavedView = { id: 'closed', name: 'Closed ones', params }
      s.resolve(SaveNewView, changed({ _tag: 'Add', ...closed }, [mine, closed]))
        .resolve(RememberPickedView, Component.noop)
        .expect(nameDialog)
        .toBeAbsent()
        .expect(viewsButton)
        .toHaveText('Closed ones')
    }),
  )

  it.effect('suggests a name for the pull requests to review', () =>
    Effect.gen(function* () {
      const s = yield* openedMenu({ params: { involvement: 'reviewing' } })
      s.click(menuButton('Save current view…')).expect(nameField).toHaveValue('PRs Requesting My Review')
    }),
  )

  it.effect('says that the browser refused to keep a view, and keeps the dialog and its text', () =>
    Effect.gen(function* () {
      const s = yield* openedMenu()
      s.click(menuButton('Save current view…'))
        .type(nameField, 'Everything')
        .submit(Locator.inside(nameDialog, Locator.tag('form')))
        .resolve(SaveNewView, PullRequestListPanelMessage.FailedChangeSavedViews())
        .expect(nameDialog)
        .toHaveText(/This browser refused to keep the change/)
        .expect(nameField)
        .toHaveValue('Everything')
    }),
  )

  it.effect('offers to save a renamed view as a new one once another window removed it', () =>
    Effect.gen(function* () {
      const s = yield* openedMenu({ views: [mine], params: mine.params })
      s.click(menuButton('Rename view…'))
        .expect(nameField)
        .toHaveValue('Mine')
        .type(nameField, 'My work')
        .submit(Locator.inside(nameDialog, Locator.tag('form')))
        .resolve(
          ChangeSavedViews,
          PullRequestListPanelMessage.SucceededChangeSavedViews({
            change: { _tag: 'Rename', id: 'mine', name: 'My work' },
            outcome: { _tag: 'ViewMissing', views: [] },
          }),
        )
        .expect(nameDialog)
        .toHaveText(/This view was removed in another window\. Save it as a new view with the current settings\./)
        .expect(nameField)
        .toHaveValue('My work')
        .expect(inNameDialog('heading', 'Save current view'))
        .toExist()
        .submit(Locator.inside(nameDialog, Locator.tag('form')))
      const saved: SavedView = { ...mine, id: 'again', name: 'My work' }
      expect(s.pending.map(entry => entry.command.args)).toEqual([{ name: 'My work', params: mine.params }])
      s.resolve(SaveNewView, changed({ _tag: 'Add', ...saved }, [saved]))
        .resolve(RememberPickedView, Component.noop)
        .expect(viewsButton)
        .toHaveText('My work')
    }),
  )

  it.effect('deletes the selected view, and says in the menu when the browser refuses', () =>
    Effect.gen(function* () {
      const s = yield* openedMenu({ views: [mine], params: mine.params })
      s.click(menuButton('Delete view'))
        .resolve(ChangeSavedViews, PullRequestListPanelMessage.FailedChangeSavedViews())
        .expect(menu)
        .toHaveText(/This browser refused to keep the change/)
        .click(menuButton('Delete view'))
        .resolve(ChangeSavedViews, changed({ _tag: 'Delete', id: 'mine' }, []))
        .expect(menu)
        .toBeAbsent()
        .expect(viewsButton)
        .toHaveText('Views')
    }),
  )

  it.effect('says where views that could not be read were set aside', () =>
    Effect.gen(function* () {
      const s = yield* openedMenu({ setAsideAs: 'pr-cockpit:pull-request-views:v1:unreadable:1' })
      s.expect(menu).toHaveText(/pr-cockpit:pull-request-views:v1:unreadable:1/)
    }),
  )
})
