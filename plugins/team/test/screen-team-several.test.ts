import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import * as Terminal from 'effect/Terminal'
import { frameMatching, makeFrames, makeTestTerminal, runTui, sceneConnection, SceneKernel } from '@notrecode/cli-plugin/testing/tui'
import declared from '../ui/scenes.ts'

/**
 * `/team 2` on one person's two teams (M39, D105): the real TUI over the `team-several` scene. The words after `/team`
 * run `team.pick` before the screen reads, so the first frame lists both teams numbered, marks the one shown, and holds
 * only that team's roster and feed. The snapshot is the renderer's own text, the feature's TUI evidence.
 */

/** The terminal pairs itself on connect; the panel's scene has no terminal, so the lease is answered here. */
const pair = {
  operation: 'tui.pair',
  reply: {
    ok: true as const,
    output: { _tag: 'Opened' as const, pairing: '33333333-4444-5555-6666-777777777777', expiresAt: 1_796_490_300_000, participant: 'pat' },
  },
}

const render = (columns: number, rows: number) =>
  Effect.gen(function* () {
    const scene = declared.scenes.find(each => each.id === 'team-several')
    assert.isDefined(scene, 'plugins/team/ui/scenes.ts declares team-several')
    const kernel = yield* SceneKernel.make({ scene: scene.id, fixtures: [...scene.fixtures, pair] })
    const term = yield* makeTestTerminal({ columns, rows })
    const frames = yield* makeFrames
    const tui = yield* runTui({ connection: sceneConnection({ kernel }), color: '256', onFrame: frames.onFrame }).pipe(
      Effect.provideService(Terminal.Terminal, term.terminal),
      Effect.forkScoped,
    )
    yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready connection')
    yield* term.type('/team 2')
    yield* term.press('return')
    const opened = yield* frameMatching(
      frames,
      seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'team' && seen.text.includes('Move the site to the new CDN'),
      'the globex feed after /team 2',
    )
    assert.include(opened.text, '▸ 2 globex', 'the team shown is marked and numbered')
    assert.include(opened.text, '1 acme', 'the other team is listed by its number')
    assert.notInclude(opened.text, 'Retry the upload with a queue', "acme's feed is not shown while globex is")
    const teamCalls = kernel.refusedCalls().filter(call => call.operation.startsWith('team.'))
    assert.deepStrictEqual(teamCalls, [], 'the scene answers team.pick, team.list and team.feed')
    yield* Effect.promise(() => expect(opened.text).toMatchFileSnapshot(`./__screens__/team-several-${columns}x${rows}.txt`))
    yield* term.press('escape', 'ctrl+q')
    yield* Fiber.join(tui)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie)

describe('the team screen on two teams', () => {
  it.live('/team 2 shows the second team at 80x24', () => render(80, 24), 20_000)
  it.live('/team 2 shows the second team at 120x40', () => render(120, 40), 20_000)
})
