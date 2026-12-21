import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { readFileSettings } from '@notrecode/runtime-contracts/cli-settings'
import { localConnection } from '@notrecode/sdk'
import type { Thread } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { runCommand } from '../src/app/commands.ts'
import { Lists } from '../src/app/lists.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { view } from '../src/app/view.ts'
import { Canvas } from '../src/render/screen.ts'
import { makeRawDriver, scratchHome } from './harness.ts'

/**
 * Solo, shared or team from a terminal (multiplayer M44). The status line draws the mode as a chip only when the person
 * asked for it (`tui.statusItems`), the way the web bar adds an item offered hidden; and a thread open on a solo home
 * offers the first Share in the palette, which opens `/sharing` where `s` turns it on.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }

const thread = (id: string, title: string): Thread => ({
  id,
  title,
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt: 1,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const base = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 140, height: 30, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads: [thread('t1', 'Plan the release')],
  selected: 't1',
  ...change,
})

const statusLine = (model: Model) => {
  const rows = Canvas.toPlainText(view(model, darkTheme).screen).split('\n')
  return rows[rows.length - 1] ?? ''
}

const chip = 'plugin-manager.sharing-mode'

describe('the solo, shared or team chip', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'is read only when the setting names it, and says solo on a home nobody shares',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({ tui: { statusItems: [chip] } })
          const connection = localConnection({ home, project: null, capabilities: [] })
          yield* Effect.addFinalizer(() => connection.close)
          const loaded = (statusItems: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              const messages: Array<Msg> = []
              yield* runCommand(connection, { _tag: 'LoadStatusItems', thread: null }, msg => Effect.sync(() => void messages.push(msg)), { statusItems })

              const answer = messages.find(msg => msg._tag === 'StatusItemsLoaded')
              return answer?._tag === 'StatusItemsLoaded' ? answer.items : []
            })

          // Offered hidden: a terminal that did not ask for it reads nothing for it, as before.
          assert.notInclude(
            (yield* loaded([])).map(item => item.id),
            chip,
          )
          const asked = (yield* loaded([chip])).filter(item => item.id === chip)
          assert.deepStrictEqual(
            asked.map(item => item.text),
            ['solo'],
          )
          // Asking for one hidden item shows that one: the rest stay off the line.
          assert.notInclude(
            (yield* loaded([chip])).map(item => item.id),
            'plugin-manager.sharing',
          )
          // The setting is the installation file's own `tui` section, read before any runtime exists.
          const settings = yield* readFileSettings({ home })
          assert.deepStrictEqual(settings.settings.tui?.statusItems, [chip])
        }).pipe(Effect.scoped),
      30_000,
    )
  })

  it('draws on the status line like any other item, the shared modes in the accent', () => {
    assert.include(statusLine(base({ statusItems: [{ id: chip, text: 'team', tone: 'accent' }] })), ' team ')
  })
})

describe('the first Share from a thread', () => {
  const share = (model: Model) => Lists.palette(model, 'share').find(row => row.key === 'share')

  it('is a palette row while a thread is open on a solo home, and opens Sharing', () => {
    const row = share(base({ sharing: 'solo' }))
    assert.isDefined(row)
    assert.strictEqual(row?.label, 'Share this thread')
    assert.deepStrictEqual(row?.action, { _tag: 'Screen', id: 'sharing' })
    // A shared home shares a thread from its own Share; with no thread open there is nothing to share yet.
    assert.isUndefined(share(base({ sharing: 'shared' })))
    assert.isUndefined(share(base({ sharing: 'solo', selected: null })))
    // Not read yet, or a server that does not say: no offer to guess with.
    assert.isUndefined(share(base({ sharing: null })))
  })

  it('reads solo or shared once connected, and again when the plugins reload', () => {
    const tui = makeRawDriver(base({ connection: 'connecting', sharing: null }))
    tui.send({ _tag: 'Connected', me: 'local' })
    assert.include(
      tui.commands.map((command: Command) => command._tag),
      'LoadSharing',
    )
    tui.send({ _tag: 'SharingRead', mode: 'solo' })
    assert.strictEqual(tui.model.sharing, 'solo')
    tui.commands.length = 0
    // The first Share turns the people plugins on: a new generation, after which the home is shared.
    tui.send({ _tag: 'Generation', id: 2 })
    assert.include(
      tui.commands.map((command: Command) => command._tag),
      'LoadSharing',
    )
  })

  it.layer(NodeServices.layer)(it => {
    it.effect(
      'reads solo from the installation',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({})
          const connection = localConnection({ home, project: null, capabilities: [] })
          yield* Effect.addFinalizer(() => connection.close)
          const messages: Array<Msg> = []
          yield* runCommand(connection, { _tag: 'LoadSharing' }, msg => Effect.sync(() => void messages.push(msg)))
          assert.deepStrictEqual(messages, [{ _tag: 'SharingRead', mode: 'solo' }])
        }).pipe(Effect.scoped),
      30_000,
    )
  })
})
