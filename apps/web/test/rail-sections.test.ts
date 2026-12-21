// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Layouts } from '@notrecode/runtime-contracts/layout'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { pageActions } from '../src/web/shell-actions.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { RailOrganize } from '../src/web/shell/rail-organize.ts'
import { shellRegistry, shellUpdate } from './fixtures/shell-root.ts'

/**
 * The rail's two sections as page commands (owner round 31, r31-img7): page.rail.section takes a view to the foot or a
 * foot launcher to the top, as a drag does; Reset to default puts both back.
 */
describe('page.rail.section', () => {
  const update = shellUpdate()
  const apply = (model: ShellModel, input: { readonly item: string; readonly section: 'top' | 'foot' }) => {
    const action = pageActions().find(candidate => candidate.name === 'rail.section')
    if (action === undefined) throw new Error('rail.section is not a page command')
    const ran = action.run({ m: ShellMessage, model, correlationId: '', input })
    if (typeof ran === 'string') throw new Error(ran)
    return ran.reduce((current, message) => update.update(current, message).model, model)
  }
  const booted = () => {
    const started = update.init('').model
    return update.update(
      started,
      ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'settings', params: {}, to: { _tag: 'Dock', side: 'left', index: 0 } }) }),
    ).model
  }

  it('takes a view to the foot and lifts a foot launcher to the top; Reset puts both back', () => {
    const model = booted()
    const panel = Object.values(model.panels.layout.panels).find(candidate => candidate.kind === 'settings')?.id ?? ''
    const moved = apply(apply(model, { item: panel, section: 'foot' }), { item: 'core:theme', section: 'top' })
    const left = Layouts.docksOf(moved.panels.layout).left
    assert.deepStrictEqual(left.foot, [panel])
    assert.deepStrictEqual(left.lifted, ['core:theme'])
    assert.isTrue(RailOrganize.propsOf(moved, shellRegistry(), each => each.kind).resettable)
    const reset = pageActions().find(candidate => candidate.name === 'rail.reset')
    const ran = reset?.run({ m: ShellMessage, model: moved, correlationId: '', input: {} })
    const after = (Array.isArray(ran) ? ran : []).reduce((current, message) => update.update(current, message).model, moved)
    assert.notProperty(Layouts.docksOf(after.panels.layout).left, 'foot')
    assert.notProperty(Layouts.docksOf(after.panels.layout).left, 'lifted')
  })

  it('Organize rail lists the views in the foot last, under its Bottom group', () => {
    const model = booted()
    const panel = Object.values(model.panels.layout.panels).find(candidate => candidate.kind === 'settings')?.id ?? ''
    const before = RailOrganize.propsOf(model, shellRegistry(), each => each.kind).rows
    assert.strictEqual(before.find(row => row.key === panel)?.section, 'top')
    const rows = RailOrganize.propsOf(apply(model, { item: panel, section: 'foot' }), shellRegistry(), each => each.kind).rows
    assert.deepStrictEqual(
      rows.filter(row => row.section === 'foot').map(row => row.key),
      [panel],
    )
    assert.strictEqual(rows.at(-1)?.key, panel)
  })
})
