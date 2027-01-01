// @vitest-environment happy-dom
import { describe, expect, it } from '@effect/vitest'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { Effect } from 'effect'
import { railOfferedKey, railToOffer, readRailOffered, RememberRailOffered } from '@notrecode/web-plugin/rail-offers'
import { type ShellBodyRequirements, ShellLayout } from '../src/web/shell/shell-layout.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { makeShellActions, makeShellUpdate } from '../src/web/shell/shell-update.ts'

/**
 * A plugin's panel kind asking for a place in the left rail (`PanelKind.rail`): the shell offers such a kind one tab per
 * device, and a tab the person closed is not put back.
 */

const forget = (): void => {
  globalThis.localStorage.clear()
}

/** The kinds the layout draws, by panel id, so the test names what landed where. */
const kindsIn = (model: ShellModel, group: string): ReadonlyArray<string> => {
  const panels = model.panels.layout.groups[group]?.panels ?? []
  return panels.map(id => model.panels.layout.panels[id]?.kind ?? '')
}

describe('a panel kind asking for the rail', () => {
  it('is offered when it asks, when the layout does not draw it and when this device never offered it', () => {
    expect(railToOffer({ kinds: [{ id: 'x', rail: true }, { id: 'y' }], open: [], offered: [] })).toEqual(['x'])
    expect(railToOffer({ kinds: [{ id: 'x', rail: true }], open: ['x'], offered: [] })).toEqual([])
    expect(railToOffer({ kinds: [{ id: 'x', rail: true }], open: [], offered: ['x'] })).toEqual([])
    expect(railToOffer({ kinds: [{ id: 'y' }, { id: 'x', rail: true }], open: [], offered: [] })).toEqual(['x'])
  })

  it('offers exactly the kinds an installation names, in its order, asking or not', () => {
    const kinds = [{ id: 'x', rail: true }, { id: 'y' }, { id: 'z', rail: true }]
    expect(railToOffer({ kinds, open: [], offered: [], named: ['y', 'x', 'y', 'gone'] })).toEqual(['y', 'x'])
    expect(railToOffer({ kinds, open: ['y'], offered: ['x'], named: ['y', 'x', 'z'] })).toEqual(['z'])
    expect(railToOffer({ kinds, open: [], offered: [], named: [] })).toEqual([])
    expect(railToOffer({ kinds, open: [], offered: [], named: null })).toEqual(['x', 'z'])
  })

  it('follows the rail the installation names once the plugins load', () => {
    forget()
    const registry = createRegistry<ShellBodyRequirements>()
    ShellLayout.registerKinds(registry)
    const disposeAsking = registry.registerKind({ id: 'graph.rail', title: 'Rail', rail: true })
    const disposeNamed = registry.registerKind({ id: 'graph.plain', title: 'Plain' })
    const shell = makeShellUpdate({ registry, shellActions: makeShellActions(Effect.succeed(() => [])), dialogs: makeDialogHost() })
    const booted = shell.update(shell.init('').model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document: null, notice: '' }) }))
    const left = booted.model.panels.layout.docks?.left.group ?? ''
    const loaded = shell.update(booted.model, ShellMessage.LoadedPluginUi({ entries: 2, enabled: ['graph'], railKinds: ['graph.plain'] }))
    expect(kindsIn(loaded.model, left)).toContain('graph.plain')
    expect(kindsIn(loaded.model, left)).not.toContain('graph.rail')
    expect(loaded.model.railOffered).toEqual(['graph.plain'])
    disposeAsking()
    disposeNamed()
    forget()
  })

  it('remembers the offered kinds in storage, and reads only what it wrote', () => {
    forget()
    expect(readRailOffered()).toEqual([])
    globalThis.localStorage.setItem(railOfferedKey, '{not json')
    expect(readRailOffered()).toEqual([])
    globalThis.localStorage.setItem(railOfferedKey, JSON.stringify(['x', 3]))
    expect(readRailOffered()).toEqual([])
    Effect.runSync(RememberRailOffered.make({ kinds: ['x', 'y'] }).effect)
    expect(readRailOffered()).toEqual(['x', 'y'])
    forget()
  })

  it('lands in the left dock once, and a closed one is not put back', () => {
    forget()
    const registry = createRegistry<ShellBodyRequirements>()
    ShellLayout.registerKinds(registry)
    const dispose = registry.registerKind({ id: 'graph.rail', title: 'Rail', rail: true })
    const shell = makeShellUpdate({ registry, shellActions: makeShellActions(Effect.succeed(() => [])), dialogs: makeDialogHost() })
    const booted = shell.update(shell.init('').model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document: null, notice: '' }) }))
    const left = booted.model.panels.layout.docks?.left.group ?? ''
    const railShown = booted.model.panels.layout.groups[left]?.active

    const loaded = shell.update(booted.model, ShellMessage.LoadedPluginUi({ entries: 1, enabled: ['graph'] }))
    expect(kindsIn(loaded.model, left)).toContain('graph.rail')
    // The offer lands quietly: the rail keeps showing the tab it showed (the thread list), not the offered one.
    expect(railShown).toBeDefined()
    expect(loaded.model.panels.layout.groups[left]?.active).toBe(railShown)
    expect(loaded.model.panels.layout.active).toBe(booted.model.panels.layout.active)
    expect(loaded.model.railOffered).toEqual(['graph.rail'])
    // A reload before the layout's save lands lost the tab for good while storage said it was offered: the offer is
    // written once the save that holds the tab has landed.
    expect(loaded.commands.map(command => command.name)).not.toContain('RememberRailOffered')
    const earlier = shell.update(loaded.model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.Saved({ revision: loaded.model.panels.revision - 1 }) }))
    expect(earlier.commands.map(command => command.name)).not.toContain('RememberRailOffered')
    const saved = shell.update(earlier.model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.Saved({ revision: loaded.model.panels.revision }) }))
    expect(saved.commands.map(command => command.name)).toContain('RememberRailOffered')
    const twice = shell.update(saved.model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.Saved({ revision: loaded.model.panels.revision }) }))
    expect(twice.commands.map(command => command.name)).not.toContain('RememberRailOffered')

    const panel = Object.values(loaded.model.panels.layout.panels).find(candidate => candidate.kind === 'graph.rail')
    expect(panel).toBeDefined()
    if (panel === undefined) return
    const closed = shell.update(loaded.model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ClosedTab({ panel: panel.id }) }))
    expect(kindsIn(closed.model, left)).not.toContain('graph.rail')

    const again = shell.update(closed.model, ShellMessage.LoadedPluginUi({ entries: 1, enabled: ['graph'] }))
    expect(kindsIn(again.model, left)).not.toContain('graph.rail')
    expect(again.commands.map(command => command.name)).not.toContain('RememberRailOffered')
    dispose()
    forget()
  })

  it('waits for the saved layout when the plugins load first, so the offer joins it instead of replacing it', () => {
    forget()
    const registry = createRegistry<ShellBodyRequirements>()
    ShellLayout.registerKinds(registry)
    const dispose = registry.registerKind({ id: 'graph.rail', title: 'Rail', rail: true })
    const shell = makeShellUpdate({ registry, shellActions: makeShellActions(Effect.succeed(() => [])), dialogs: makeDialogHost() })
    const booted = shell.init('')
    // The device's saved layout: the boot default with Settings open, so it differs from what the page boots with.
    const arranged = shell.update(booted.model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'settings', params: {} }) }))
    const saved = arranged.model.panels.layout
    expect(saved).not.toBe(booted.model.panels.layout)

    const loaded = shell.update(booted.model, ShellMessage.LoadedPluginUi({ entries: 1, enabled: ['graph'] }))
    expect(loaded.model.railOffered).toEqual([])
    expect(loaded.model.panels.revision).toBe(booted.model.panels.revision)

    const restored = shell.update(
      loaded.model,
      ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document: { version: 2, layout: saved, states: {} }, notice: '' }) }),
    )
    const left = restored.model.panels.layout.docks?.left.group ?? ''
    expect(kindsIn(restored.model, left)).toContain('graph.rail')
    expect(restored.model.railOffered).toEqual(['graph.rail'])
    // Every panel of the saved layout is still there: the offer was added to it.
    for (const id of Object.keys(saved.panels)) expect(restored.model.panels.layout.panels[id]).toBeDefined()
    dispose()
    forget()
  })

  it('keeps a menu the person opened open while the offer lands (the plugin UI registers right after boot)', () => {
    forget()
    const registry = createRegistry<ShellBodyRequirements>()
    ShellLayout.registerKinds(registry)
    const dispose = registry.registerKind({ id: 'graph.rail', title: 'Rail', rail: true })
    const shell = makeShellUpdate({ registry, shellActions: makeShellActions(Effect.succeed(() => [])), dialogs: makeDialogHost() })
    const booted = shell.update(shell.init('').model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.Restored({ document: null, notice: '' }) }))
    const group = booted.model.panels.layout.active ?? ''
    const menu = `menu:${group}`
    const opened = shell.update(booted.model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ToggledMenu({ menu }) }))
    expect(opened.model.panels.menu).toBe(menu)
    const loaded = shell.update(opened.model, ShellMessage.LoadedPluginUi({ entries: 1, enabled: ['graph'] }))
    expect(loaded.model.railOffered).toEqual(['graph.rail'])
    expect(loaded.model.panels.menu).toBe(menu)
    dispose()
    forget()
  })

  it('offers nothing when the kind is not asking for the rail', () => {
    forget()
    const registry = createRegistry<ShellBodyRequirements>()
    ShellLayout.registerKinds(registry)
    const dispose = registry.registerKind({ id: 'graph.plain', title: 'Plain' })
    const shell = makeShellUpdate({ registry, shellActions: makeShellActions(Effect.succeed(() => [])), dialogs: makeDialogHost() })
    const booted = shell.init('')
    const loaded = shell.update(booted.model, ShellMessage.LoadedPluginUi({ entries: 1, enabled: ['graph'] }))
    const left = booted.model.panels.layout.docks?.left.group ?? ''
    expect(kindsIn(loaded.model, left)).not.toContain('graph.plain')
    expect(loaded.model.railOffered).toEqual([])
    dispose()
  })
})
