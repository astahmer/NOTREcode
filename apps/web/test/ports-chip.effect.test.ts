// @vitest-environment happy-dom
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Load, Message, PortsNoDeps } from '@notrecode/processes/ui/ports'
import { Effect } from 'effect'

/**
 * DSH's ports in the thread's top bar (owner round 5, r5-img6), processes' `thread.header.lead` island: "2 ports", the
 * named ports of the thread's running processes, each with its Open link once the list opens. A thread with no port
 * draws nothing, and a failed read is a retry that says why.
 */

const chip = Locator.attr('id', 'ports-chip')
const ports = [
  { process: 'web', name: 'web', port: 5173 },
  { process: 'api', name: 'http', port: 8787 },
]

const loaded = (answer: typeof Message.Type) =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(PortsNoDeps, {})

    scene.expectHas(Load.make())
    return scene.resolve(Load, answer)
  })

describe('the ports in the top bar', () => {
  it.effect("counts the thread's ports and names each in its tip", () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Loaded({ ports }))
      scene.expect(chip).toHaveText('2 ports')
      scene.expect(chip).toHaveAttribute('aria-label', "2 ports this thread's processes listen on")
      scene.expect(chip).toHaveAttribute('data-tip', ':5173 web · :8787 http')
    }),
  )

  it.effect('opening re-reads the processes and lists each port with an Open link', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Loaded({ ports }))
      scene.childEmit(Menu, 'ports-menu', MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'ports-chip' })).expectHas(Load.make())
      scene.resolve(Load, Message.Loaded({ ports: ports.slice(0, 1) }))
      scene.expect(chip).toHaveText('1 port')
      const links = Locator.all(scene.root, Locator.attr('data-port'))
      assert.deepStrictEqual(
        links.map(link => link.attrs?.['data-port']),
        ['5173'],
      )
      scene.expect(Locator.attr('data-port', '5173')).toHaveText(':5173web · webOpen')
      scene.expect(Locator.attr('data-port', '5173')).toHaveAttribute('target', '_blank')
      scene.expect(Locator.attr('data-port', '5173')).toHaveAttribute('href', /:5173$/u)
    }),
  )

  it.effect('draws nothing for a thread with no running process on a port', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Loaded({ ports: [] }))
      scene.expect(chip).toBeAbsent()
      scene.expect(Locator.attr('data-ports', 'none')).toExist()
    }),
  )

  it.effect('a failed read is a retry that says why', () =>
    Effect.gen(function* () {
      const scene = yield* loaded(Message.Failed({ message: 'The ports could not be read (supervisor down). Press to retry.' }))
      const retry = Locator.attr('data-ports', 'failed')
      scene.expect(retry).toHaveAttribute('data-tip', 'The ports could not be read (supervisor down). Press to retry.')
      scene.click(retry).expectHas(Load.make())
      scene.resolve(Load, Message.Loaded({ ports }))
      scene.expect(chip).toHaveText('2 ports')
    }),
  )
})
