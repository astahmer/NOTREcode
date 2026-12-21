// @vitest-environment happy-dom
import { describe, expect, it } from '@effect/vitest'
import type { IslandParams } from '@notrecode/web-plugin'
import { KeyHints } from '../src/keys.ts'
import { documentVersion, emptyLayout, type LayoutDocument, Layouts } from '@notrecode/runtime-contracts/layout'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, type LayoutModel } from '../src/ui/model.ts'
import { ApplyPreset, byName, type LayoutStep, makeLayoutPart } from '../src/ui/update.ts'
import { emptyDocument, registerDemoKinds } from './ui-host.ts'

/**
 * Owner round 33 #19: named layouts switched quickly, after JetBrains' Window > Layouts (the current one checked, Save
 * Changes in Current Layout) and Arc's spaces (Ctrl+1, Ctrl+2): the layout remembers which named layout it shows, the
 * group menu's save field starts on that name, and Ctrl+Alt+1…9 switches to the saved layouts in name order.
 */
const setup = () => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  let model: LayoutModel = { ...part.layoutInit().model, restored: true }
  const issued: Array<LayoutStep['commands'][number]> = []
  const send = (message: LayoutMessage) => {
    const result = part.layoutUpdate(model, message)
    model = result.model
    issued.push(...result.commands)
    return model
  }
  return { send, current: () => model, issued: () => issued }
}

const document = (kind: string): LayoutDocument => ({ version: documentVersion, layout: Layouts.openPanel(emptyLayout, { kind }), states: {} })

describe('named layouts', () => {
  it('knows which named layout it shows: applied or saved names it, a reset forgets it', () => {
    const { send, current } = setup()
    expect(current().preset).toBeNull()
    send(LayoutMessage.AppliedDocument({ document: document('notes'), preset: 'Review' }))
    expect(current().preset).toBe('Review')
    send(LayoutMessage.TypedPresetName({ value: 'Write' }))
    send(LayoutMessage.SavedPreset())
    expect(current().preset).toBe('Write')
    send(LayoutMessage.ResetLayout())
    expect(current().preset).toBeNull()
  })

  it('starts the menu’s field empty for Save as new…: switching away keeps the changes in the shown layout', () => {
    const { send, current } = setup()
    send(LayoutMessage.OpenedPanel({ kind: 'notes', params: {} }))
    send(LayoutMessage.AppliedDocument({ document: document('notes'), preset: 'Review' }))
    send(LayoutMessage.ToggledMenu({ menu: `menu:${current().layout.active ?? ''}` }))
    expect(current().presetName).toBe('')
  })

  it('switches by position on Ctrl+Alt+1…9, in name order', () => {
    expect(KeyHints.layoutIndex('Digit2', { ctrlKey: true, altKey: true, shiftKey: false, metaKey: false })).toBe(2)
    expect(KeyHints.layoutIndex('Digit2', { ctrlKey: true, altKey: true, shiftKey: true, metaKey: false })).toBeUndefined()
    expect(KeyHints.layoutIndex('Digit0', { ctrlKey: true, altKey: true, shiftKey: false, metaKey: false })).toBeUndefined()
    const { send, issued } = setup()
    send(LayoutMessage.ChosePreset({ name: '', index: 2 }))
    expect(issued().find(command => 'name' in command && command.name === ApplyPreset.key)).toMatchObject({ args: { name: '', index: 2 } })
    const saved = [
      { name: 'Write', panels: 1 },
      { name: 'Review', panels: 2 },
    ]
    expect(byName(saved).map(preset => preset.name)).toEqual(['Review', 'Write'])
    expect(byName(saved)[2 - 1]?.name).toBe('Write')
  })
})
