// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { RailUndo } from '../src/web/views/rail-undo-toast.ts'
import { Layouts } from '@notrecode/docklayout/tree'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { shellActions } from '../src/web/shell-actions.ts'
import { shellUpdate } from './fixtures/shell-root.ts'

/**
 * The rail's × is one pixel from its icon (dogfood 2026-12-04 #13): hiding a view leaves a toast whose Undo brings it
 * back through `page.rail.hide { hidden: false }`, and the toast goes on its own.
 */
describe('hiding a rail view offers Undo', () => {
  const update = shellUpdate()
  const boot = () => {
    const started = update.init('').model
    const model = update.update(
      started,
      ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'settings', params: {}, to: { _tag: 'Dock', side: 'left', index: 0 } }) }),
    ).model
    const panel = Object.values(model.panels.layout.panels).find(candidate => candidate.kind === 'settings')?.id ?? ''
    return { model, panel }
  }
  const hidden = (model: ShellModel) => Layouts.docksOf(model.panels.layout).left.hidden ?? []
  const hide = (model: ShellModel, panel: string) =>
    update.update(model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.EditedRail({ edit: { _tag: 'SetHidden', panel, hidden: true } }) })).model

  it('the × hides the view and names it in the toast; Undo shows it again and closes the toast', () => {
    const { model, panel } = boot()
    assert.notStrictEqual(panel, '')
    const after = hide(model, panel)
    assert.include(hidden(after), panel)
    assert.deepStrictEqual(after.railUndo, { panel, title: 'Settings', last: null })
    const undone = update.update(after, ShellMessage.UndidRailHide())
    // The Undo is the page command: run at once once the actions are loaded, else waiting for them.
    const waiting = undone.model.pageRun
    if (waiting === null) assert.notInclude(hidden(undone.model), panel, 'shown again')
    else assert.deepStrictEqual(waiting, { id: 'page.rail.hide', input: { panel, hidden: false } })
    assert.isNull(undone.model.railUndo)
  })

  it('the toast goes after its moment, and an older moment leaves a newer toast alone', () => {
    const { model, panel } = boot()
    const after = hide(model, panel)
    assert.deepStrictEqual(update.update(after, ShellMessage.SettledRailUndo({ panel: 'another' })).model.railUndo, after.railUndo)
    assert.isNull(update.update(after, ShellMessage.SettledRailUndo({ panel })).model.railUndo)
  })

  /**
   * The lead's review: removing the last view of a side from the strip folds that side away and says so, with Undo and
   * the key that brings the side back (VS Code's "Activity bar hidden" notice, Linear's undo toast).
   */
  it('removing the last view on a side folds that side and names it; Undo shows the view and the side again', () => {
    const { model } = boot()
    const left = () => Layouts.docksOf(model.panels.layout).left
    const group = model.panels.layout.groups[left().group ?? '']
    assert.isDefined(group)
    const views = group?.panels ?? []
    const last = views.at(-1) ?? ''
    const before = views.slice(0, -1).reduce(hide, model)
    assert.isNull(before.railUndo?.last ?? null, 'a side with a view left stays open')
    const after = hide(before, last)
    assert.deepStrictEqual(after.railUndo?.last, 'left')
    assert.isTrue(Layouts.docksOf(after.panels.layout).left.collapsed)
    const undone = update.update(after, ShellMessage.UndidRailHide()).model
    assert.isFalse(Layouts.docksOf(undone.panels.layout).left.collapsed, 'the side opens again')
    assert.isNull(undone.railUndo)
  })

  it('the palette offers Show <view> for each view removed from the strip', () => {
    const action = shellActions.find(candidate => candidate.name === 'rail.hide')
    const context = {
      query: '',
      threadId: '',
      runId: '',
      busy: false,
      runFailed: false,
      pendingApproval: null,
      pendingReview: null,
      composerOpen: false,
      canSend: false,
      canAttach: false,
      enabledPlugins: [],
      pluginsLoaded: true,
      followedThreadId: '',
      hiddenViews: [{ panel: 'p9', title: 'Usage' }],
    }
    assert.deepStrictEqual(
      action?.palette(context).map(row => [row.label, row.input]),
      [['Show Usage', { panel: 'p9', hidden: false }]],
    )
  })

  it.effect('the toast says the side is hidden and names the key that brings it back', () =>
    Effect.gen(function* () {
      const side = yield* HtmlScene.make(RailUndo, { title: 'Usage', last: 'right' })
      side.expect(Locator.attr('id', 'rail-undo')).toHaveText(/^Right side hiddenUndo(⌃⌥⇧B|Ctrl\+Alt\+Shift\+B)$/u)
      const one = yield* HtmlScene.make(RailUndo, { title: 'Usage', last: null })
      one.expect(Locator.attr('id', 'rail-undo')).toHaveText('Usage hidden from rail' + 'Undo')
    }),
  )
})
