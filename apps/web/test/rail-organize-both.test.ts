// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { Layouts } from '@notrecode/runtime-contracts/layout'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { pageActions } from '../src/web/shell-actions.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { RailOrganize } from '../src/web/shell/rail-organize.ts'
import { toOtherRail } from '../src/web/shell/rail-organize-view.ts'
import { shellRegistry, shellUpdate } from './fixtures/shell-root.ts'

/**
 * Organize rail manages both rails (owner 2026-12-17, item 3): it listed the left rail only, and page.rail.hide read the
 * left rail's hidden list whatever rail the view sat in, so a right-rail view could be hidden but never shown again.
 */
describe('Organize rail on the right rail', () => {
  const update = shellUpdate()
  const run = (model: ShellModel, name: string, input: Schema.Json) => {
    const action = pageActions().find(candidate => candidate.name === name)
    if (action === undefined) throw new Error(`${name} is not a page command`)
    const ran = action.run({ m: ShellMessage, model, correlationId: '', input })
    if (typeof ran === 'string') throw new Error(ran)
    return ran.reduce((current, message) => update.update(current, message).model, model)
  }
  const onTheRight = () => {
    const model = update.update(
      update.init('').model,
      ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'settings', params: {}, to: { _tag: 'Dock', side: 'right', index: 0 } }) }),
    ).model
    const panel = Object.values(model.panels.layout.panels).find(candidate => candidate.kind === 'settings')?.id ?? ''
    return { model, panel }
  }

  it('lists a right-rail view under the right rail, not the left', () => {
    const { model, panel } = onTheRight()
    const rowsOf = (side: 'left' | 'right') => RailOrganize.propsOf(model, shellRegistry(), each => each.kind, side).rows.map(row => row.key)
    assert.include(rowsOf('right'), panel)
    assert.notInclude(rowsOf('left'), panel)
  })

  it('hides a right-rail view and shows it again', () => {
    const { model, panel } = onTheRight()
    const hidden = run(model, 'rail.hide', { panel })
    assert.deepStrictEqual(Layouts.docksOf(hidden.panels.layout).right.hidden, [panel])
    const shown = run(hidden, 'rail.hide', { panel })
    assert.notProperty(Layouts.docksOf(shown.panels.layout).right, 'hidden')
    assert.isFalse(RailOrganize.propsOf(shown, shellRegistry(), each => each.kind, 'right').rows.find(row => row.key === panel)?.hidden)
  })

  it("reads each rail's sidebar as shown or folded", () => {
    const { model } = onTheRight()
    const folded = run(model, 'sidebar.collapse', { side: 'right', collapsed: true })
    assert.isFalse(RailOrganize.propsOf(folded, shellRegistry(), each => each.kind, 'right').shown)
    assert.isTrue(RailOrganize.propsOf(folded, shellRegistry(), each => each.kind, 'left').shown)
  })

  it("moves a row's view to the other rail with the command its Move button runs", () => {
    const { model, panel } = onTheRight()
    const moved = toOtherRail('right', panel)
    const ran = run(model, moved.id.replace(/^page\./, ''), moved.input)
    const rowsOf = (side: 'left' | 'right') => RailOrganize.propsOf(ran, shellRegistry(), each => each.kind, side).rows.map(row => row.key)
    assert.include(rowsOf('left'), panel)
    assert.notInclude(rowsOf('right'), panel)
  })
})
