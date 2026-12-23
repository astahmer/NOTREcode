// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { Schema } from 'effect'
import { pageActions, panelOpenAction } from '../src/web/shell-actions.ts'
import { pageRegistry as registry } from '../src/web/shell/page-registry.ts'
import { PanelPlacesStore } from '../src/web/shell/panel-places.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { bootModel, shellUpdate } from './fixtures/shell-root.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The last place a panel kind was opened on this device (owner ask00012/ask00037, VS Code's view containers): a kind a
 * person put somewhere opens there next time, the view's declared `opensIn` stands in until then and again once the
 * chevron's Reset to default place forgets it, and one kind's place never moves another's. The places live in this
 * browser, so a test writes them as a visit would.
 */

const shell = shellUpdate()

type Place = 'main' | 'beside' | 'left' | 'right' | 'bottom'

/** This browser's places before a test, and none after it: the store reads the browser, not the shell's Model. */
const placed = (places: Readonly<Record<string, Place>>): void => {
  globalThis.localStorage.setItem(PanelPlacesStore.key, JSON.stringify(places))
}

const nothingPlaced = (): void => globalThis.localStorage.removeItem(PanelPlacesStore.key)

/** A kind declaring `opensIn`, registered for the test and removed after. */
const withKind = <T>(
  opensIn: Place | undefined,
  run: (id: string) => T,
  extra: { readonly params?: ReadonlyArray<string>; readonly narrowedBy?: ReadonlyArray<string> } = {},
): T => {
  const id = `test.lastplace.${WallClock.randomFloat().toString(36).slice(2)}`
  const base = { ...extra, id, title: 'Last place', plugin: 'test', body: () => Promise.reject(new Error('Listing a panel must not load its body')) }
  const remove = registry.registerKind(opensIn === undefined ? base : { ...base, opensIn })
  try {
    return run(id)
  } finally {
    remove()
  }
}

/** A page command's messages, or the test fails with its refusal. */
const ran = (name: string, model: ShellModel, input: Schema.Json = {}): ReadonlyArray<ShellMessage> => {
  const action = pageActions().find(candidate => candidate.name === name)
  if (action === undefined) throw new Error(`${name} is not a page command`)
  const messages = action.run({ m: ShellMessage, model, correlationId: '', input })
  if (typeof messages === 'string') throw new Error(`${name} refused: ${messages}`)
  return messages
}

/** The shell step the messages make: the model, and the Commands the root would run. */
const applied = (model: ShellModel, messages: ReadonlyArray<ShellMessage>) => {
  const commands: Array<unknown> = []
  let current = model
  for (const message of messages) {
    const next = shell.update(current, message)
    current = next.model
    commands.push(...next.commands)
  }
  return { model: current, commands }
}

const opened = (messages: ReadonlyArray<ShellMessage>) => {
  const message = messages.find(each => each._tag === 'GotPanelsMessage')
  if (message === undefined || message._tag !== 'GotPanelsMessage' || message.message._tag !== 'OpenedPanel')
    throw new Error(`no panel opened: ${JSON.stringify(messages)}`)
  return message.message
}

describe('the last place a panel kind was opened', () => {
  it('opens a kind where this device last put it, not where it declares', () => {
    nothingPlaced()
    withKind('right', kind => {
      placed({ [kind]: 'bottom' })
      assert.deepStrictEqual(opened(ran('panel.open', bootModel(), { kind })).to, { _tag: 'Bottom', index: 0 })
    })
  })

  it('falls back to the declared place once Reset to default place forgot it', () => {
    nothingPlaced()
    withKind('right', kind => {
      placed({ [kind]: 'bottom' })
      const reset = applied(bootModel(), ran('panel.place.reset', bootModel(), { kind }))
      assert.deepStrictEqual(PanelPlacesStore.read(), {})
      assert.deepStrictEqual(opened(ran('panel.open', reset.model, { kind })).to, { _tag: 'Dock', side: 'right', index: 0 })
    })
  })

  it('opened on one thing, a view never takes the sidebar the person keeps the whole view in', () => {
    nothingPlaced()
    withKind(
      'main',
      kind => {
        placed({ [kind]: 'left' })
        assert.notDeepEqual(opened(ran('panel.open', bootModel(), { kind, params: { thread: 't1' } })).to, { _tag: 'Dock', side: 'left', index: 0 })
        assert.deepStrictEqual(opened(ran('panel.open', bootModel(), { kind })).to, { _tag: 'Dock', side: 'left', index: 0 })
        assert.deepStrictEqual(PanelPlacesStore.read(), { [kind]: 'left' }, 'the place stays remembered')
      },
      { params: ['thread'], narrowedBy: ['thread'] },
    )
  })

  it("keeps each kind's own place: one kind's move never drags another", () => {
    nothingPlaced()
    withKind('right', first =>
      withKind('left', second => {
        placed({ [first]: 'bottom' })
        assert.deepStrictEqual(opened(ran('panel.open', bootModel(), { kind: first })).to, { _tag: 'Bottom', index: 0 })
        // The second kind declares its own place and has none remembered; picking one moves only its own row.
        assert.deepStrictEqual(opened(ran('panel.open', bootModel(), { kind: second })).to, { _tag: 'Dock', side: 'left', index: 0 })
        ran('panel.open', bootModel(), { kind: second, to: 'main' })
        assert.deepStrictEqual(PanelPlacesStore.read(), { [first]: 'bottom', [second]: 'main' })
      }),
    )
  })

  it('falls back to the standard open when the remembered place is no longer there', () => {
    nothingPlaced()
    withKind(undefined, kind => {
      // `beside` names a split of the focused tab's group: none is focused, so the layout opens it its own way.
      placed({ [kind]: 'beside' })
      assert.isFalse(Object.hasOwn(opened(ran('panel.open', bootModel(), { kind })), 'to'))
    })
  })

  it('records the place a person picked, so the next plain open lands there', () => {
    nothingPlaced()
    withKind('right', kind => {
      const after = applied(bootModel(), ran('panel.open', bootModel(), { kind, to: 'left' }))
      assert.deepStrictEqual(PanelPlacesStore.read(), { [kind]: 'left' })
      assert.deepStrictEqual(opened(ran('panel.open', after.model, { kind })).to, { _tag: 'Dock', side: 'left', index: 0 })
    })
  })

  it('a tab of the kind left elsewhere never decides: a plain open goes where the last active tab stood, else where the view declares', () => {
    nothingPlaced()
    withKind('right', kind => {
      const openedModel = applied(bootModel(), ran('panel.open', bootModel(), { kind })).model
      const panel = Object.values(openedModel.panels.layout.panels).find(candidate => candidate.kind === kind)
      if (panel === undefined) throw new Error('the kind did not open')
      // The person drags it to the bottom panel (the layout's own move). The shell records where a focused tab stands
      // (`panel-place`), not the open: until then, the tab sitting there does not pull the next open with it.
      const moved = shell.update(
        openedModel,
        ShellMessage.GotPanelsMessage({ message: LayoutMessage.MovedPanel({ panel: panel.id, to: { _tag: 'Bottom', index: 0 } }) }),
      ).model
      assert.strictEqual(PanelPlacesStore.placeOf(moved.panels.layout, panel.id), 'bottom')
      assert.strictEqual(opened(ran('panel.open', moved, { kind })).to?._tag, 'Dock')
      assert.deepStrictEqual(PanelPlacesStore.read(), {})
      // Once recorded (the tab took the focus there), the kind opens there, the tab closed or not.
      placed({ [kind]: 'bottom' })
      // A bottom place names the dock's last tab, so the index follows how many tabs it holds.
      assert.strictEqual(opened(ran('panel.open', openedModel, { kind })).to?._tag, 'Bottom')
    })
  })

  it('keeps the places on this browser only, and forgets a value it cannot read instead of failing an open', () => {
    globalThis.localStorage.setItem(PanelPlacesStore.key, JSON.stringify({ review: 'left', files: 'nowhere' }))
    assert.deepStrictEqual(PanelPlacesStore.read(), {})
    placed({ review: 'left' })
    assert.deepStrictEqual(PanelPlacesStore.read(), { review: 'left' })
    nothingPlaced()
    assert.deepStrictEqual(PanelPlacesStore.read(), {})
  })

  it('a page without a remembered place opens the kind as it declares, behind the panel opener', () => {
    nothingPlaced()
    withKind('bottom', kind => {
      const viaAction = panelOpenAction.run({ m: ShellMessage, model: bootModel(), input: { kind }, correlationId: '' })
      assert.deepStrictEqual(viaAction, [
        ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind, params: {}, to: { _tag: 'Bottom', index: 0 } } }),
      ])
    })
  })
})
