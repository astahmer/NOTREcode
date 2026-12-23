import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { capabilitiesList, capabilitiesRevoke, type HeldCapability, type IssuedShare, sharesList } from '@notrecode/federation/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { callsUntil, frameMatching } from './screen-frames.ts'

/**
 * The Federation screen: the plugin's own `tui/federation` module, opened through `/federation` in the real TUI loop over
 * a real kernel. Its rows are the grants this installation issued (who may use what here) and the capabilities another
 * installation granted this one, and `r` takes an issued grant back after a second press. The frames are the screen's
 * only rendering proof: the plugin tests cover the operations, this one covers what a person sees.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

/** Two installations: this one (`owner`) and the peer it shared an agent with. Base58, as did:key and `notre://` ids are. */
const owner = 'z6MkownerBBBbbBBBbbBBBbbBBBbbBBBbbBBBbbBBBbbB'
const peer = 'did:key:z6MkpeerAAAaaAAAaaAAAaaAAAaaAAAaaAAAaaAA'

const sharedAgent = `notre://${owner}/agent/reviewer`
const heldThread = `notre://${peer.slice('did:key:'.length)}/thread/thread-1`

const at = 1_764_000_000_000
const until = at + 24 * 60 * 60 * 1_000

/** One grant this installation issued, live: the row a person revokes. One it revoked already: the row that stays. */
const issued: ReadonlyArray<IssuedShare> = [
  {
    capabilityId: '6f1c2a44-0000-4000-8000-000000000001',
    resource: sharedAgent,
    kind: 'agent',
    name: 'reviewer',
    grantee: peer,
    operations: ['invoke', 'observe'],
    grantedAt: at,
    expiresAt: until,
    revoked: false,
  },
  {
    capabilityId: '6f1c2a44-0000-4000-8000-000000000002',
    resource: `notre://${owner}/thread/thread-9`,
    kind: 'thread',
    name: 'thread-9',
    grantee: peer,
    operations: ['messages.send', 'messages.list'],
    grantedAt: at,
    expiresAt: until,
    revoked: true,
  },
]

/** One capability another installation granted this one: readable here, revocable only by its owner there. */
const held: ReadonlyArray<HeldCapability> = [
  { resource: heldThread, operations: ['messages.send', 'messages.list'], expiresAt: until, host: 'http://127.0.0.1:7340' },
]

/** The real contracts, with an implementation that answers the samples above and records what the TUI really sent. */
const fixture = (calls: Ref.Ref<ReadonlyArray<Call>>, shares: Ref.Ref<ReadonlyArray<IssuedShare>>) => {
  const record = (operation: string, input: Schema.Json) => Ref.update(calls, all => [...all, { operation, input }])
  return definePlugin({
    id: 'federation-fixture',
    version: '0.1.0',
    operations: [sharesList, capabilitiesList, capabilitiesRevoke],
    setup: Effect.succeed([
      contribute(sharesList).impl({
        name: 'federation-fixture',
        run: input => Effect.andThen(record('shares.list', input), Ref.get(shares)),
      }),
      contribute(capabilitiesList).impl({
        name: 'federation-fixture',
        run: input => Effect.andThen(record('capabilities.list', input), Effect.succeed(held)),
      }),
      contribute(capabilitiesRevoke).impl({
        name: 'federation-fixture',
        run: input =>
          Effect.gen(function* () {
            yield* record('capabilities.revoke', input)
            yield* Ref.update(shares, all => all.map(share => (share.capabilityId === input.capabilityId ? { ...share, revoked: true } : share)))
          }),
      }),
    ]),
  })
}

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'federation' && seen.model.overlay.rows.length > 0 && settled(seen)
const atRow = (seen: Seen, label: string) => inScreen(seen) && seen.text.includes(label)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

/** A real clock: the TUI loop and its frame waits run on it, so `it.live` is what the frames need. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('the federation screen', () => {
  live(
    'lists what this installation grants and what it holds, and revokes the picked grant after a second press',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const shares = yield* Ref.make<ReadonlyArray<IssuedShare>>(issued)
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [fixture(calls, shares)],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready connection')

        yield* term.type('/federation')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => atRow(seen, '● agent reviewer'), 'the shared rows')
        assert.include(opened.text, 'Federation · granted here · 3', 'the first section is what this installation grants, with the row count')
        assert.include(opened.text, '● agent reviewer', 'a live grant names what is shared')
        assert.include(opened.text, '2025-11-25 · invoke, observe', 'and until when, and what the peer may do with it')
        assert.include(opened.text, '[r] Revoke twice  [esc] close', 'the revoke key is offered, and it asks twice')
        assert.deepStrictEqual(yield* Ref.get(calls), [
          { operation: 'shares.list', input: {} },
          { operation: 'capabilities.list', input: {} },
        ])
        yield* snapshot('federation', opened)

        // Tab moves to the revoked section: a grant already taken back stays listed, so its reversal is visible.
        yield* term.press('tab')
        const revoked = yield* frameMatching(frames, seen => atRow(seen, 'Federation · revoked here · 3'), 'the revoked section')
        assert.include(revoked.text, 'Federation · revoked here · 3')
        assert.include(revoked.text, 'revoked', 'the row says the grant was taken back')
        yield* snapshot('federation-revoked-section', revoked)

        // Tab again reaches what another installation granted this one: held, so `r` refuses with the next step.
        yield* term.press('tab')
        const holds = yield* frameMatching(frames, seen => atRow(seen, 'Federation · granted to you · 3'), 'the held capability')
        assert.include(holds.text, 'Federation · granted to you · 3')
        assert.include(holds.text, '2025-11-25 · messages.send', 'a held capability names its expiry and what it covers')
        yield* snapshot('federation-held', holds)
        const beforeRefusal = (yield* Ref.get(calls)).length
        // A row that cannot be revoked answers on the first press, before any confirmation is asked ("refuse a screen
        // action before it asks to confirm", 990f3f286).
        yield* term.type('r')
        const refused = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.text.includes('only its owner can revoke it'),
          'the refusal on a held capability',
        )
        assert.include(refused.text, 'only its owner can revoke it', 'the refusal names who can take it back')
        assert.isNull(refused.model.overlay._tag === 'Screen' ? refused.model.overlay.confirming : null, 'a refused revoke never arms')
        assert.strictEqual((yield* Ref.get(calls)).length, beforeRefusal, 'a refused row runs nothing')
        yield* snapshot('federation-refused', refused)

        // Back on the live grant, `r` arms and the second press sends the picked row's own resource and capability id.
        yield* term.press('shift+tab', 'shift+tab')
        yield* frameMatching(frames, seen => atRow(seen, 'Federation · granted here · 3'), 'the granted section again')
        const beforeRevoke = (yield* Ref.get(calls)).length
        yield* term.type('r')
        const armed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'r',
          'the armed revocation',
        )
        assert.strictEqual((yield* Ref.get(calls)).length, beforeRevoke, 'the first press runs nothing')
        yield* snapshot('federation-armed', armed)

        yield* term.type('r')
        yield* callsUntil(calls, beforeRevoke + 1, 'capabilities.revoke')
        assert.deepStrictEqual((yield* Ref.get(calls)).slice(beforeRevoke), [
          { operation: 'capabilities.revoke', input: { resource: sharedAgent, capabilityId: '6f1c2a44-0000-4000-8000-000000000001', confirm: true } },
        ])
        const done = yield* frameMatching(frames, seen => shows(seen, 'revoked:'), 'the revocation result')
        assert.include(done.text, 'capabilities.revoke', 'the result names the operation it ran')
        yield* snapshot('federation-revoked', done)

        // Esc goes back to the list, which reloads without the live grant the revocation reported: nothing is left to grant.
        yield* term.press('escape')
        const reloaded = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.text.includes('Federation · revoked here · 3') && seen.model.overlay._tag === 'Screen',
          'the list after the revocation',
        )
        assert.notInclude(reloaded.text, '● agent reviewer', 'the grant is no longer live')
        assert.deepStrictEqual(
          (yield* Ref.get(calls)).slice(-2),
          [
            { operation: 'shares.list', input: {} },
            { operation: 'capabilities.list', input: {} },
          ],
          'the reload is what dropped it',
        )

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 4 s here, more when the machine is loaded.
    30_000,
  )
})
