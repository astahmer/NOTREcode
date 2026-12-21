// @vitest-environment happy-dom
import { assert, describe, expect, it } from '@effect/vitest'
import '@notrecode/web-plugin/testing-popover-api'
import type { IslandParams } from '@notrecode/web-plugin'
import { BrowserHost, Html } from '@effect/ui/html'
import { Effect, Layer, Record, Ref } from 'effect'
import { documentVersion, emptyLayout, type LayoutDocument, Layouts } from '@notrecode/runtime-contracts/layout'
import { LayoutStore } from '../src/store.ts'
import { createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { ApplyPreset, layoutCommands, type LayoutStep, makeLayoutPart, RemovePreset, RenamePreset, SaveLayout } from '../src/ui/update.ts'
import { RailPopoversChunk, makeLayoutView } from '../src/ui/view.ts'
import { appeared, emptyDocument, layoutHost, registerDemoKinds } from './ui-host.ts'

/**
 * Lead review of round 33's named layouts: switching asks nothing and loses nothing, as JetBrains' layouts and Arc's
 * spaces do: the arrangement you leave is saved into the named layout you were on, "Revert to saved" goes back to what it
 * held, "Save as new…" forks it, and a quiet status-bar chip names the layout shown and opens the same menu (switch, save
 * as, rename, delete, reset). Reset to default never touches a named layout.
 */
const setup = () => {
  const registry = createRegistry<IslandParams>()
  registerDemoKinds(registry)
  const part = makeLayoutPart({ registry, defaultDocument: emptyDocument })
  let model: LayoutModel = { ...part.layoutInit().model, restored: true }
  let issued: Array<LayoutStep['commands'][number]> = []
  const send = (message: LayoutMessage) => {
    const result = part.layoutUpdate(model, message)
    model = result.model
    issued = [...issued, ...result.commands]
    return model
  }
  const named = (key: string) => issued.filter(command => 'name' in command && command.name === key)
  return { registry, send, current: () => model, named, clear: () => (issued = []) }
}

const layoutDoc = (kind: string): LayoutDocument => ({ version: documentVersion, layout: Layouts.openPanel(emptyLayout, { kind }), states: {} })

describe('switching named layouts', () => {
  it('saves the arrangement into the layout it leaves, then applies the next one, without asking', () => {
    const { send, named, current } = setup()
    send(LayoutMessage.AppliedDocument({ document: layoutDoc('notes'), preset: 'Review' }))
    send(LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't1' } }))
    send(LayoutMessage.ChosePreset({ name: 'Write' }))
    const [apply] = named(ApplyPreset.key)
    expect(apply).toMatchObject({ args: { name: 'Write', leave: { name: 'Review' } } })
    expect(JSON.stringify(apply)).toContain('"kind":"thread"')
    expect(current().menu).toBeNull()
  })

  it('leaves nothing to save while no named layout is shown, and Ctrl+Alt+digit saves the left one too', () => {
    const { send, named } = setup()
    send(LayoutMessage.ChosePreset({ name: 'Write' }))
    expect(named(ApplyPreset.key)[0]).not.toHaveProperty('args.leave')
    send(LayoutMessage.AppliedDocument({ document: layoutDoc('notes'), preset: 'Review' }))
    send(LayoutMessage.ChosePreset({ name: '', index: 2 }))
    expect(named(ApplyPreset.key)[1]).toMatchObject({ args: { index: 2, leave: { name: 'Review' } } })
  })

  it('reverts to what the shown layout holds, saving nothing', () => {
    const { send, named, clear } = setup()
    send(LayoutMessage.RevertedPreset())
    expect(named(ApplyPreset.key)).toEqual([])
    send(LayoutMessage.AppliedDocument({ document: layoutDoc('notes'), preset: 'Review' }))
    clear()
    send(LayoutMessage.RevertedPreset())
    expect(named(ApplyPreset.key)).toMatchObject([{ args: { name: 'Review' } }])
    expect(named(ApplyPreset.key)[0]).not.toHaveProperty('args.leave')
  })

  it('saves as new under another name and shows that one; renames and deletes the shown one', () => {
    const { send, named, current } = setup()
    send(LayoutMessage.AppliedDocument({ document: layoutDoc('notes'), preset: 'Review' }))
    send(LayoutMessage.SavedPresetAs({ name: 'Review 2' }))
    expect(current().preset).toBe('Review 2')
    send(LayoutMessage.RenamedPreset({ name: 'Wide' }))
    expect(named(RenamePreset.key)).toMatchObject([{ args: { from: 'Review 2', to: 'Wide' } }])
    expect(current().preset).toBe('Wide')
    send(LayoutMessage.DeletedPreset())
    expect(named(RemovePreset.key)).toMatchObject([{ args: { name: 'Wide' } }])
    expect(current().preset).toBeNull()
  })

  it('resets to the default without saving into, renaming or deleting a named layout', () => {
    const { send, named, current } = setup()
    send(LayoutMessage.AppliedDocument({ document: layoutDoc('notes'), preset: 'Review' }))
    send(LayoutMessage.ResetLayout())
    expect(current().preset).toBeNull()
    expect([...named(ApplyPreset.key), ...named(RenamePreset.key), ...named(RemovePreset.key)]).toEqual([])
    expect(named('notrecode/docklayout/SavePreset')).toEqual([])
  })

  it('keeps the shown layout’s name with the device’s layout, so a reload still names it', () => {
    const { send, named, current } = setup()
    send(LayoutMessage.AppliedDocument({ document: layoutDoc('notes'), preset: 'Review' }))
    send(LayoutMessage.SaveDue({ revision: current().revision }))
    expect(named(SaveLayout.key)).toMatchObject([{ args: { document: { preset: 'Review' } } }])
    const fresh = setup()
    fresh.send(LayoutMessage.Restored({ document: { ...layoutDoc('notes'), preset: 'Review' }, notice: '' }))
    expect(fresh.current().preset).toBe('Review')
  })

  it.effect('saves the left layout before it reads the next, through the chip’s menu, and names the next one', () =>
    Effect.gen(function* () {
      const saved = yield* Ref.make<Record.ReadonlyRecord<string, LayoutDocument>>({ Review: layoutDoc('notes'), Write: layoutDoc('traces') })
      const store = Layer.succeed(LayoutStore, {
        load: Effect.succeed({ ...layoutDoc('usage'), preset: 'Review' }),
        save: () => Effect.void,
        presets: {
          list: Effect.map(Ref.get(saved), all => Object.entries(all).map(([name, each]) => ({ name, panels: Object.keys(each.layout.panels).length }))),
          get: name => Effect.map(Ref.get(saved), all => all[name] ?? layoutDoc('missing')),
          save: (name, each) => Ref.update(saved, all => ({ ...all, [name]: each })),
          remove: name => Ref.update(saved, all => Record.remove(all, name)),
        },
      })
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const { Host } = layoutHost({ registry, defaultDocument: emptyDocument }, { part: 'status' })
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provide(layoutCommands.pipe(Layer.provide(store))))
      const chip = yield* appeared(element, '[data-wb-layout-chip="Review"]')
      chip.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      const write = yield* appeared(element, '[data-wb-preset="Write"]')
      write.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      yield* appeared(element, '[data-wb-layout-chip="Write"]')
      const review = (yield* Ref.get(saved)).Review
      expect(Object.values(review?.layout.panels ?? {}).map(panel => panel.kind)).toEqual(['usage'])
    }).pipe(Effect.scoped),
  )

  it.effect('draws a status-bar chip naming the shown layout, whose menu switches, saves as, renames, deletes and resets', () =>
    Effect.gen(function* () {
      const { registry, send, current } = setup()
      yield* Effect.promise(RailPopoversChunk.fetch)
      send(LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
      send(LayoutMessage.AppliedDocument({ document: layoutDoc('notes'), preset: 'Review' }))
      send(
        LayoutMessage.LoadedPresets({
          presets: [
            { name: 'Review', panels: 1 },
            { name: 'Write', panels: 2 },
          ],
        }),
      )
      const view = makeLayoutView(registry)
      const draw = (model: LayoutModel) =>
        Effect.gen(function* () {
          const element = document.body.appendChild(document.createElement('div'))
          const Host = Html.component({ name: 'StatusHost', model: LayoutModel, message: LayoutMessage }).make({
            init: $ => $.set(model),
            update: $ => $,
            view: (h, each) => view(h, each, { wrap: message => message, part: 'status' }),
          })
          yield* BrowserHost.mountEffect(Host, {}, element, { head: false })

          return element
        })
      const closed = yield* draw(current())
      const chip = closed.querySelector('[data-wb-layout-chip]')
      expect(chip?.textContent).toContain('Review')
      expect(chip?.getAttribute('aria-haspopup')).toBe('menu')
      expect(chip?.getAttribute('aria-controls')).toBe('wb-layouts')
      expect(closed.querySelector('[data-wb-preset]')).toBeNull()
      send(LayoutMessage.ToggledMenu({ menu: 'layouts' }))
      const open = yield* draw(current())
      assert.isNotNull(open.querySelector('[data-wb-menu-popover="wb-layouts"] [role="menu"][aria-label="Layouts"] [data-wb-preset]'))
      expect([...open.querySelectorAll('[data-wb-preset]')].map(item => item.getAttribute('data-wb-preset'))).toEqual(['Review', 'Write'])
      for (const hook of ['data-wb-preset-revert', 'data-wb-preset-new', 'data-wb-preset-rename', 'data-wb-preset-delete', 'data-wb-reset'])
        assert.isNotNull(open.querySelector(`[${hook}]`), hook)
    }).pipe(Effect.scoped),
  )

  // Owner round 38 (r38-img8): JetBrains' Window › Layouts and VS Code's profile switcher, not a list of rows and a text
  // field mixed together: the layouts first, each with a small map of its docks and the current one checked; then what
  // the shown layout can do, each naming it; the default last. The name field appears only once asked for.
  it.effect('lists the layouts with their maps and a check, then actions that name the shown layout, and asks a name only on demand', () =>
    Effect.gen(function* () {
      const { registry, send, current } = setup()
      yield* Effect.promise(RailPopoversChunk.fetch)
      send(LayoutMessage.LoadedBody({ key: RailPopoversChunk.key }))
      send(LayoutMessage.AppliedDocument({ document: layoutDoc('notes'), preset: 'Review' }))
      send(
        LayoutMessage.LoadedPresets({
          presets: [
            { name: 'Review', panels: 1, shape: { left: true, right: true, bottom: false, main: 2 } },
            { name: 'Write', panels: 2, shape: { left: true, right: false, bottom: true, main: 1 } },
          ],
        }),
      )
      send(LayoutMessage.ToggledMenu({ menu: 'layouts' }))
      const view = makeLayoutView(registry)
      const draw = (model: LayoutModel) =>
        Effect.gen(function* () {
          const element = document.body.appendChild(document.createElement('div'))
          const Host = Html.component({ name: 'StatusHost', model: LayoutModel, message: LayoutMessage }).make({
            init: $ => $.set(model),
            update: $ => $,
            view: (h, each) => view(h, each, { wrap: message => message, part: 'status' }),
          })
          yield* BrowserHost.mountEffect(Host, {}, element, { head: false })

          return element
        })
      const open = yield* draw(current())
      const rows = [...open.querySelectorAll('[data-wb-preset]')]
      expect(rows.map(row => row.getAttribute('aria-checked'))).toEqual(['true', 'false'])
      // A map of each layout's docks instead of a panel count nobody reads; the shown one maps what is on screen now.
      expect(rows.map(row => row.querySelector('[data-wb-preset-map]')?.getAttribute('data-wb-preset-map'))).toEqual(['main-1', 'left bottom main-1'])
      expect(rows.map(row => row.textContent?.replace(/⌃⌥\d|Ctrl\+Alt\+\d/u, '').trim())).toEqual(['Review', 'Write'])
      const label = (hook: string) => open.querySelector(`[${hook}]`)?.textContent?.trim()
      expect(label('data-wb-preset-new')).toBe('Save as new layout…')
      expect(label('data-wb-preset-rename')).toBe('Rename “Review”…')
      expect(label('data-wb-preset-revert')).toBe('Revert “Review” to saved')
      expect(label('data-wb-preset-delete')).toBe('Delete “Review”')
      expect(label('data-wb-reset')).toBe('Restore default layout')
      expect(open.querySelector('[data-wb-preset-name]')).toBeNull()
      send(LayoutMessage.NamingPreset())
      const naming = yield* draw(current())
      expect(naming.querySelector('[data-wb-preset-name="new"]')).not.toBeNull()
      expect(naming.querySelector('[data-wb-preset]')).toBeNull()
      send(LayoutMessage.CancelledPresetForm())
      expect(current().presetForm).toBeNull()
      expect(current().menu).toBe('layouts')
      send(LayoutMessage.RenamingPreset())
      expect(current()).toMatchObject({ presetForm: 'rename', presetName: 'Review' })
    }).pipe(Effect.scoped),
  )

  // The saved layouts arrive after the menu opened (and after its other keys were labelled): each still names its key.
  it.effect('names Ctrl+Alt+1…9 beside saved layouts that load after the menu opened', () =>
    Effect.gen(function* () {
      const saved = yield* Ref.make<Record.ReadonlyRecord<string, LayoutDocument>>({ Review: layoutDoc('notes'), Write: layoutDoc('traces') })
      const store = Layer.succeed(LayoutStore, {
        load: Effect.succeed(null),
        save: () => Effect.void,
        presets: {
          list: Effect.map(Ref.get(saved), all => Object.keys(all).map(name => ({ name, panels: 1 }))),
          get: name => Effect.map(Ref.get(saved), all => all[name] ?? layoutDoc('missing')),
          save: (name, each) => Ref.update(saved, all => ({ ...all, [name]: each })),
          remove: () => Effect.void,
        },
      })
      const registry = createRegistry<IslandParams>()
      registerDemoKinds(registry)
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const { Host } = layoutHost({ registry, defaultDocument: emptyDocument }, { part: 'status' })
      yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provide(layoutCommands.pipe(Layer.provide(store))))
      ;(yield* appeared(element, '[data-wb-layout-chip]')).dispatchEvent(new MouseEvent('click', { bubbles: true }))
      const write = yield* appeared(element, '[data-wb-preset="Write"]')
      expect(write.getAttribute('data-wb-keys')).toMatch(/2$/u)
    }).pipe(Effect.scoped),
  )
})
