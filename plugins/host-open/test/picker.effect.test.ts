// @vitest-environment happy-dom
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Schema } from 'effect'
import { hostEditors } from '../src/contracts.ts'
import { Load, Message, Open, OpenInEditorPickerNoDeps } from '../src/ui/picker.ts'
import scenes from '../ui/scenes.ts'

/**
 * The thread header's Open split button: the editor the last open used, and a menu of only the editors this machine has.
 * It draws nothing on a page from another machine and nothing when no editor was found (no dead end), and the file
 * manager's row runs the page's own `fs.reveal` command instead of a second launch path.
 */

const loaded = (over: Partial<Parameters<typeof Message.Loaded>[0]> = {}) =>
  Message.Loaded({
    thread: 't1',
    editors: [
      { id: 'vscode', label: 'VS Code' },
      { id: 'zed', label: 'Zed' },
    ],
    preferred: 'zed',
    ...over,
  })

const openedMenu = () => MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'open-in-editor-menu-trigger' })
const main = Locator.attr('id', 'open-in-editor')
const chevron = Locator.attr('id', 'open-in-editor-menu-trigger')
const group = Locator.attr('data-split', 'open')

/** A YumCSS class list carries one atom per declaration: the atom is a member of it. */
const hasClass = (atoms: string) => new RegExp(`(?:^|\\s)${atoms}(?:\\s|$)`, 'u')

/** A page served by this machine; `viewer.remote` is put back whatever the test does. */
const onThisPage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.ensuring(
    effect,
    Effect.sync(() => {
      viewer.remote = false
    }),
  )

/** What `machine.editors` answers in one scene, decoded through the operation's own output Schema. */
const sceneEditors = (scene: string) => {
  const reply = scenes.scenes.find(each => each.id === scene)?.fixtures.find(each => each.operation === 'machine.editors')?.reply
  assert.isTrue(reply?.ok === true, `machine.editors succeeds in scene ${scene}`)
  return Schema.decodeUnknownSync(hostEditors.output)(reply?.ok === true ? reply.output : undefined)
}

describe('the Open in editor picker', () => {
  it.effect('is one split control: a single border around both halves, a divider between them, none on either half', () =>
    onThisPage(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(OpenInEditorPickerNoDeps, {})
        s.resolve(Load, loaded())
        // The group draws the one border, the radius and the height the other header chips have.
        s.expect(group).toHaveAttribute('class', hasClass(headerChip.split))
        // Each half is a borderless chip inside it: the Open button first, the chevron after the divider.
        s.expect(main).toHaveAttribute('class', hasClass(headerChip.splitStart))
        s.expect(chevron).toHaveAttribute('class', hasClass(headerChip.splitEnd))
        s.expect(Locator.attr('data-split-part', 'start')).toExist()
        s.expect(Locator.attr('data-split-part', 'end')).toExist()
      }),
    ),
  )

  it.effect('scene: the populated scene opens Zed, and the empty one draws nothing', () =>
    onThisPage(
      Effect.gen(function* () {
        const populated = yield* HtmlScene.make(OpenInEditorPickerNoDeps, {})
        populated.resolve(Load, Message.Loaded({ thread: 't1', ...sceneEditors('host-open-populated') }))
        populated.expect(main).toHaveAttribute('aria-label', 'Open in Zed')
        const empty = yield* HtmlScene.make(OpenInEditorPickerNoDeps, {})
        empty.resolve(Load, Message.Loaded({ thread: 't1', ...sceneEditors('host-open-empty') }))
        empty.expect(main).toBeAbsent()
      }),
    ),
  )

  it.effect('opens the preferred editor on a press, and re-reads the list when its menu opens', () =>
    onThisPage(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(OpenInEditorPickerNoDeps, {})
        // The mount asked for the editors: the label comes from that one read.
        s.resolve(Load, loaded())
        s.expect(main).toHaveText('Open')
        s.expect(main).toHaveAttribute('aria-label', 'Open in Zed')
        // A press opens the preferred editor, not the first of the list.
        s.click(main).expectHas(Open.make({ editor: 'zed' }))
        s.resolve(Open, Message.Opened({ editor: 'zed', target: '/work/app' }))
        // Opening the chevron's menu re-reads the list (cheap server-side), never on a timer.
        s.childEmit(Menu, 'open-in-editor-menu', openedMenu()).expectHas(Load.make())
        s.resolve(Load, loaded())
        s.expect(chevron).toExist()
      }),
    ),
  )

  it.effect('offers exactly the editors this machine has, and opens the one picked', () =>
    onThisPage(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(OpenInEditorPickerNoDeps, {})
        s.resolve(Load, loaded())
        // The menu is built from the detected list: two editors, and no row for one this machine does not have.
        s.expect(Locator.attr('data-editors', 'vscode zed')).toExist()
        s.expect(Locator.text('Cursor')).toBeAbsent()
        s.childEmit(Menu, 'open-in-editor-menu', openedMenu())
        s.expectHas(Load.make())
        s.resolve(Load, loaded())
        // The open menu draws one row per detected editor, the preferred one checked, and no row for Cursor.
        s.expect(Locator.attr('data-editor-row', 'vscode')).toHaveText('VS Code')
        s.expect(Locator.attr('data-editor-row', 'zed')).toHaveText('✓ Zed')
        s.expect(Locator.attr('data-editor-row', 'cursor')).toBeAbsent()
        // An editor the list does not hold can never open: the pick maps back to a row of the list.
        s.childEmit(Menu, 'open-in-editor-menu', MenuEvents.Picked({ value: 'cursor' })).expectNone()
        s.childEmit(Menu, 'open-in-editor-menu', MenuEvents.Picked({ value: 'vscode' })).expectHas(Open.make({ editor: 'vscode' }))
        s.resolve(Open, Message.Opened({ editor: 'vscode', target: '/work/app' }))
      }),
    ),
  )

  it.effect("shows the folder in the file manager through the page's own command", () =>
    onThisPage(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(OpenInEditorPickerNoDeps, {})
        s.resolve(Load, loaded({ editors: [...loaded().editors, { id: 'file-manager', label: 'File manager' }] }))
        s.childEmit(Menu, 'open-in-editor-menu', MenuEvents.Picked({ value: 'file-manager' })).emitted(
          IslandEvents.RunCommand({ command: 'toolscore.reveal', input: { path: '.' } }),
        )
      }),
    ),
  )

  // Owner 2026-12-11: the button appeared in the thread's ⋯ seconds after it opened and pushed every entry down.
  it.effect('holds its place as a disabled button of the same shape while the editors load', () =>
    onThisPage(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(OpenInEditorPickerNoDeps, {})
        const loading = Locator.attr('data-host-open', 'loading')
        s.expect(loading).toHaveAttribute('class', hasClass(headerChip.split))
        s.expect(loading).toHaveAttribute('aria-busy', 'true')
        s.expect(Locator.attr('data-split-part', 'start')).toHaveAttribute('disabled', '')
        s.resolve(Load, loaded())
        s.expect(loading).toBeAbsent()
        s.expect(main).toExist()
      }),
    ),
  )

  it.effect('draws nothing when no editor was found, and nothing on a page from another machine', () =>
    onThisPage(
      Effect.gen(function* () {
        const empty = yield* HtmlScene.make(OpenInEditorPickerNoDeps, {})
        empty.resolve(Load, loaded({ editors: [], preferred: null }))
        empty.expect(Locator.attr('data-host-open', 'none')).toExist()
        empty.expect(main).toBeAbsent()

        // The page reached this installation from another machine: a window would open on a screen nobody is at.
        viewer.remote = true
        const remote = yield* HtmlScene.make(OpenInEditorPickerNoDeps, {})
        remote.resolve(Load, loaded())
        remote.expect(Locator.attr('data-host-open', 'remote')).toExist()
        remote.expect(main).toBeAbsent()
      }),
    ),
  )

  it.effect('shows the refusal where the press was made, and keeps the menu usable', () =>
    onThisPage(
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(OpenInEditorPickerNoDeps, {})
        s.resolve(Load, loaded())
        s.click(main).expectHas(Open.make({ editor: 'zed' }))
        s.resolve(Open, Message.Refused({ message: 'Zed was not found on this machine' }))
        s.expect(main).toHaveAttribute('data-tip', 'Zed was not found on this machine')
        s.expect(chevron).toExist()
      }),
    ),
  )
})
