import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import {
  runTui,
  makeFrames,
  makeTestTerminal,
  scratchHome,
  type Seen,
  frameMatching,
  bootedConnection,
  loadedBuiltins,
  threadScreenBuiltins,
} from '@notrecode/cli-plugin/testing/tui'

/**
 * The `/sharing` screen (`plugins/plugin-manager/src/tui/sharing.ts`) over the real plugin manager on a scratch home that
 * nobody shared yet (multiplayer M42): it reads Solo and offers the first Share; `t` twice turns the team profile on, the
 * reload reads Team and offers Back to solo, and `o` twice reads Solo again. Under the offers it lists the two sets
 * (M55), what solo leaves off and what team enables, as Settings › Sharing does.
 */

/** The thread screen and the people plugins the two sets name. */
const builtins = await loadedBuiltins([...threadScreenBuiltins, 'members', 'share-links', 'team', 'presence', 'multiplayer'])

/** The rows the offers come before: the sets, which follow them on every home. */
const offersOf = (seen: Seen) => keysOf(seen).filter(key => !key.startsWith('set:'))

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-sharing-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'sharing' && settled(seen)
const keysOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows.map(row => row.key) : [])
const selectedOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rowKey : null)
const labelOf = (seen: Seen, key: string) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows.find(row => row.key === key)?.label : undefined)
const armed = (seen: Seen, key: string) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === key

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const drive = (size: { readonly columns: number; readonly rows: number }) =>
  Effect.gen(function* () {
    const home = yield* scratchHome({})
    const connection = yield* bootedConnection({
      home,
      project: null,
      capabilities: ['models', 'agent-loop'],
      onlyBuiltins: builtins,
      scripted: [{ text: ['Ready.'] }],
    })
    yield* Effect.addFinalizer(() => connection.close)
    const term = yield* makeTestTerminal(size)
    const frames = yield* makeFrames
    yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)
    yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('no threads yet'), 'the ready runtime')

    yield* term.type('/sharing')
    yield* frameMatching(frames, seen => seen.text.includes('/sharing') && seen.model.focus === 'composer', 'the slash row')
    yield* term.press('return')
    const opened = yield* frameMatching(frames, seen => inScreen(seen) && labelOf(seen, 'state') === '○ Solo', 'the solo rows')
    assert.deepStrictEqual(offersOf(opened), ['state', 'share', 'team'])
    // The sets from the real `sharing.status`: solo leaves every people plugin off, team enables its own, minus sign-in.
    assert.includeMembers(keysOf(opened), ['set:solo:members', 'set:solo:share-links', 'set:solo:team', 'set:team:members', 'set:team:multiplayer'])
    assert.notInclude(keysOf(opened), 'set:team:web-auth')
    assert.include(opened.text, 'solo leaves it off')
    assert.include(opened.text, '○ Solo')
    assert.include(opened.text, 'Share with a team')
    yield* snapshot('solo', opened)

    // Down twice to Share with a team; `t` arms it and the second `t` writes the team profile, then the screen reloads.
    yield* term.press('down')
    yield* term.press('down')
    yield* frameMatching(frames, seen => inScreen(seen) && selectedOf(seen) === 'team', 'Share with a team picked')
    yield* term.type('t')
    yield* frameMatching(frames, seen => inScreen(seen) && armed(seen, 't'), 'the armed team profile')
    yield* term.type('t')
    const team = yield* frameMatching(frames, seen => inScreen(seen) && labelOf(seen, 'state') === '● Team', 'the team home')
    assert.deepStrictEqual(offersOf(team), ['state', 'solo'], 'a team home with nothing held offers back to solo')
    assert.include(keysOf(team), 'set:team:presence', 'a team home lists the sets too')
    yield* snapshot('team', team)

    // Back to solo, one row up from where the reload left the cursor (the row Share with a team had is now the first set
    // row): `o` twice unloads the people plugins and the screen reads Solo again.
    yield* term.press('up')
    yield* frameMatching(frames, seen => inScreen(seen) && selectedOf(seen) === 'solo', 'Back to solo picked')
    yield* term.type('o')
    yield* frameMatching(frames, seen => inScreen(seen) && armed(seen, 'o'), 'the armed back to solo')
    yield* term.type('o')
    yield* frameMatching(frames, seen => inScreen(seen) && labelOf(seen, 'state') === '○ Solo', 'solo again')
  })

describe('the sharing screen', () => {
  live('reads solo, turns the team profile on with t and goes back to solo with o (80x24)', () => drive({ columns: 80, rows: 24 }), 90_000)
  live('reads solo, turns the team profile on with t and goes back to solo with o (120x40)', () => drive({ columns: 120, rows: 40 }), 90_000)
})
