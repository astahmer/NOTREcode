// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Layouts } from '@notrecode/runtime-contracts/layout'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { pageActions } from '../src/web/shell-actions.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { RailOrganize } from '../src/web/shell/rail-organize.ts'
import { RailFolderIcons } from '../src/web/shell/rail-folder-icons.ts'
import { shellRegistry, shellUpdate } from './fixtures/shell-root.ts'

/**
 * A rail folder's icon (owner round 31, r31-img6) is one of the icons the shell declares: page.rail.folder.icon picks it
 * (or none, for the preview of its views), refuses a name the shell does not offer, and Organize rail draws it.
 */
describe('page.rail.folder.icon', () => {
  const update = shellUpdate()
  const withFolder = () => {
    const started = update.init('').model
    const opened = update.update(
      started,
      ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'settings', params: {}, to: { _tag: 'Dock', side: 'left', index: 0 } }) }),
    ).model
    const panels =
      Layouts.docksOf(opened.panels.layout).left.group === null
        ? []
        : (opened.panels.layout.groups[Layouts.docksOf(opened.panels.layout).left.group ?? '']?.panels ?? [])
    const folded = update.update(
      opened,
      ShellMessage.GotPanelsMessage({ message: LayoutMessage.EditedRail({ edit: { _tag: 'CreateFolder', side: 'left', name: 'Work', panels: [...panels] } }) }),
    ).model
    return { model: folded, folder: Layouts.docksOf(folded.panels.layout).left.folders?.[0]?.id ?? '' }
  }
  const run = (model: ShellModel, input: { readonly folder: string; readonly icon?: string }) => {
    const action = pageActions().find(candidate => candidate.name === 'rail.folder.icon')
    if (action === undefined) throw new Error('rail.folder.icon is not a page command')
    return action.run({ m: ShellMessage, model, correlationId: '', input })
  }

  it('picks a declared icon, and Organize rail draws it on the folder row', () => {
    const { model, folder } = withFolder()
    const ran = run(model, { folder, icon: 'book' })
    assert.isArray(ran)
    const after = (Array.isArray(ran) ? ran : []).reduce((current, message) => update.update(current, message).model, model)
    assert.strictEqual(Layouts.docksOf(after.panels.layout).left.folders?.[0]?.icon, 'book')
    const row = RailOrganize.propsOf(after, shellRegistry(), panel => panel.kind).rows.find(each => each.key === folder)
    assert.strictEqual(row?.icon, iconMasks.book)
  })

  it('declares the icons it offers, the folder glyph among them', () => {
    assert.include(
      RailFolderIcons.all.map(each => each.name),
      'folder',
    )
  })
})
