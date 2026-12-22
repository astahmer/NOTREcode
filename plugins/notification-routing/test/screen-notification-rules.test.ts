import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { Effect, Ref, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import {
  runTui,
  makeFrames,
  makeTestTerminal,
  scratchHome,
  type Seen,
  frameMatching,
  localConnection,
  type Connection,
} from '@notrecode/cli-plugin/testing/tui'

/**
 * The Notification rules screen (`plugins/notification-routing/src/tui/rules.ts`), the terminal half of Settings ›
 * Notification rules, over the real routing built-in on a scratch home: quiet hours first, then each declared kind under
 * the desktop channel this home installs. `t` flips one kind on one channel and `q` turns quiet hours on, each one write
 * the screen reloads from.
 */

interface Call {
  readonly operation: string
  readonly input: unknown
}

const recorded = (inner: Connection, calls: Ref.Ref<ReadonlyArray<Call>>): Connection => ({
  ...inner,
  invokeEncoded: (operation, input) =>
    Effect.andThen(
      Ref.update(calls, all => [...all, { operation, input }]),
      inner.invokeEncoded(operation, input),
    ),
})

const callsOf = (calls: Ref.Ref<ReadonlyArray<Call>>, operation: string) =>
  Effect.map(Ref.get(calls), all => all.filter(call => call.operation === operation).map(call => call.input))

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-notification-routing-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'notification-rules' && seen.text.includes('Notification rules ·') && settled(seen)
const keysOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows.map(row => row.key) : [])
const selectedOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rowKey : null)
const detailOf = (seen: Seen, key: string) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows.find(row => row.key === key)?.detail : undefined)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The home installs a desktop channel, so the screen has kinds to list under it. */
const config = { plugins: { builtin: { 'notification-routing': { config: { channels: ['in-app', 'desktop'] } } } } }

/** Opens the screen at one terminal size and drives its three keys; each size keeps its own snapshot. */
const drive = (size: { readonly columns: number; readonly rows: number }) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<Call>>([])
    const home = yield* scratchHome(config)
    const connection = localConnection({ home, project: null, capabilities: ['models', 'agent-loop'], scripted: [{ text: ['Ready.'] }] })
    yield* Effect.addFinalizer(() => connection.close)
    const term = yield* makeTestTerminal(size)
    const frames = yield* makeFrames
    yield* runTui({ connection: recorded(connection, calls), color: '256', onFrame: frames.onFrame }).pipe(
      Effect.provideService(Terminal.Terminal, term.terminal),
      Effect.forkScoped,
    )
    yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('no threads yet'), 'the ready runtime')

    yield* term.type('/notification-rules')
    yield* frameMatching(frames, seen => seen.text.includes('/notification-rules') && seen.model.focus === 'composer', 'the slash row')
    yield* term.press('return')
    const opened = yield* frameMatching(frames, seen => inScreen(seen) && keysOf(seen).length > 2, 'the rule rows')
    const keys = keysOf(opened)
    assert.deepStrictEqual(keys.slice(0, 3), ['quiet', 'cell:*/desktop', 'cell:budgets.exceeded/desktop'], 'quiet hours, then every kind under desktop')
    assert.include(keys, 'cell:web.access-request/desktop', 'a kind the runtime’s own web-auth entry declares')
    assert.include(keys, 'cell:disk.lowSpace/desktop', 'a kind a plugin package declares on its own entry')
    assert.include(keys, 'cell:accounts.device-login-waiting/desktop', 'a blocking kind the accounts entry declares beside its update notice')
    assert.include(keys, 'cell:agent.osc/desktop', 'the runtimes entry’s kind')
    assert.include(keys, 'cell:questions.asked/desktop', 'a kind the agent loop declares is listed by its title')
    assert.include(keys, 'cell:web.access-request/desktop', 'a kind the web plugin declares is listed by its title')
    assert.include(opened.text, 'Quiet hours')
    assert.include(opened.text, '● All notifications')
    assert.include(opened.text, 'A budget is exceeded')
    yield* snapshot('opened', opened)

    // Down to All notifications, then `t`: one rule muting every kind on desktop, and the reload shows it off.
    yield* term.press('down')
    yield* frameMatching(frames, seen => inScreen(seen) && selectedOf(seen) === 'cell:*/desktop', 'All notifications picked')
    yield* term.type('t')
    yield* frameMatching(frames, seen => inScreen(seen) && detailOf(seen, 'cell:*/desktop') === 'off', 'All notifications off on desktop')
    assert.deepStrictEqual(yield* callsOf(calls, 'notifications.setPreference'), [{ kind: '*', channel: 'desktop', decision: 'muted' }])

    // Up to quiet hours, then `q`: the window this terminal's zone gets by default.
    yield* term.press('up')
    yield* frameMatching(frames, seen => inScreen(seen) && selectedOf(seen) === 'quiet', 'quiet hours picked')
    yield* term.type('q')
    const quiet = yield* frameMatching(frames, seen => inScreen(seen) && (detailOf(seen, 'quiet') ?? '').startsWith('Every day, 22:00–08:00'), 'quiet hours on')
    assert.include(detailOf(quiet, 'quiet') ?? '', 'blocking breaks through')
    assert.lengthOf(yield* callsOf(calls, 'notifications.setQuietHours'), 1)
  })

describe('the notification rules screen', () => {
  live(
    'lists quiet hours and every kind under desktop, flips one kind with t and turns quiet hours on with q (80x24)',
    () => drive({ columns: 80, rows: 24 }),
    60_000,
  )
  live(
    'lists quiet hours and every kind under desktop, flips one kind with t and turns quiet hours on with q (120x40)',
    () => drive({ columns: 120, rows: 40 }),
    60_000,
  )
})
