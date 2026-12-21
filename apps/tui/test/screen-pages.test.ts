import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type ShareLink, shareLinksList, shareLinksReset, shareLinksRevoke } from '@notrecode/share-links/contracts'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, Ref, type Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { callsUntil, frameMatching } from './screen-frames.ts'

/**
 * The Public pages screen (multiplayer M64, VISION §6 item 32): the share-links plugin's own `tui/pages` module, opened
 * through `/pages` in the real TUI loop over a real kernel. `r` asks first, naming the page and the Public page expiry the
 * new link gets, as Settings › Multiplayer's Reset asks; the second press resets it and the answer shows the new link once.
 * `x` asks first too, then revokes, and the list reads again without the page.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

const at = Date.UTC(2026, 11, 21, 10, 0)

const page = (change: Partial<ShareLink> & Pick<ShareLink, 'id'>): ShareLink => ({
  thread: 'thr_release',
  mode: 'snapshot',
  include: 'text',
  protected: false,
  createdBy: { id: 'local', kind: 'human' },
  createdAt: at,
  expiresAt: at + 7 * 86_400_000,
  revokedAt: null,
  views: 3,
  lastViewedAt: null,
  scope: { kind: 'whole' },
  ...change,
})

/** The real contracts, with an implementation that answers from `listed` and records what the TUI really sent. */
const fixture = (calls: Ref.Ref<ReadonlyArray<Call>>, listed: Ref.Ref<ReadonlyArray<ShareLink>>) => {
  const record = (operation: string, input: Schema.Json) => Ref.update(calls, all => [...all, { operation, input }])
  return definePlugin({
    id: 'share-links-fixture',
    version: '0.1.0',
    operations: [shareLinksList, shareLinksReset, shareLinksRevoke],
    setup: Effect.succeed([
      contribute(shareLinksList).impl({ name: 'share-links-fixture', run: input => Effect.andThen(record('shareLinks.list', input), Ref.get(listed)) }),
      contribute(shareLinksReset).impl({
        name: 'share-links-fixture',
        run: input =>
          Effect.gen(function* () {
            yield* record('shareLinks.reset', input)
            const found = (yield* Ref.get(listed)).find(link => link.id === input.id)
            if (found === undefined) return yield* Effect.die(new Error(`no page ${input.id}`))

            return { share: { ...found, expiresAt: at + 7 * 86_400_000 }, token: 'new-token', path: '/share/new-token' }
          }),
      }),
      contribute(shareLinksRevoke).impl({
        name: 'share-links-fixture',
        run: input =>
          Effect.gen(function* () {
            yield* record('shareLinks.revoke', input)
            const found = (yield* Ref.get(listed)).find(link => link.id === input.id)
            if (found === undefined) return yield* Effect.die(new Error(`no page ${input.id}`))
            yield* Ref.update(listed, all => all.filter(link => link.id !== input.id))

            return { ...found, revokedAt: at }
          }),
      }),
    ]),
  })
}

/** Named after the plugin (`flow-share-links-…`): `proofs:generate` pairs the two sizes as the feature's TUI evidence. */
const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-share-links-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'pages' && seen.text.includes('Public pages ·') && settled(seen)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)
const armedWith = (seen: Seen, key: string) => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === key

/** A real clock: the TUI loop and its frame waits run on it, so `it.live` is what the frames need. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** A real kernel with the fixture's pages, and the TUI's real loop on a terminal of that size, ready for `/pages`. */
const boot = (size: { readonly columns: number; readonly rows: number }) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<Call>>([])
    const listed = yield* Ref.make<ReadonlyArray<ShareLink>>([page({ id: 'sl_1' }), page({ id: 'sl_2', scope: { kind: 'range', fromSeq: 2, toSeq: 4 } })])
    const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
    const connection = localConnection({
      home,
      project: null,
      capabilities: ['models', 'agent-loop'],
      scripted: [{ text: ['Ready.'] }],
      plugins: [fixture(calls, listed)],
    })
    yield* Effect.addFinalizer(() => connection.close)

    const term = yield* makeTestTerminal(size)
    const frames = yield* makeFrames
    const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
      Effect.provideService(Terminal.Terminal, term.terminal),
      Effect.forkScoped,
    )
    yield* frameMatching(frames, seen => seen.model.connection === 'ready', 'the ready connection')
    yield* term.type('/pages')
    yield* term.press('return')
    const opened = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('›'), 'the page rows')

    return { calls, term, frames, tui, opened }
  })

describe('the public pages screen', () => {
  live(
    'lists the pages, Reset asks with the page and its Public page expiry then shows the new link, Revoke asks then drops the page',
    () =>
      Effect.gen(function* () {
        const { calls, term, frames, tui, opened } = yield* boot({ columns: 140, rows: 24 })
        assert.include(opened.text, '● Whole thread · thr_release')
        assert.include(opened.text, '● Messages 2–4 · thr_release')
        assert.include(opened.text, 'sl_1 · 3 views · ends 2026-12-28T10:00Z · by local')
        assert.include(opened.text, '[r] Reset link twice  [x] Revoke twice')
        yield* snapshot('pages', opened)

        // The first press asks, naming the page and the expiry the new link gets; nothing runs until the second.
        const beforeReset = (yield* Ref.get(calls)).length
        yield* term.type('r')
        const asked = yield* frameMatching(frames, seen => armedWith(seen, 'r'), 'the armed reset')
        // This connection loads no config plugin: the optional read failed, so the question names the setting itself.
        assert.include(asked.text, 'Reset the whole thread page: the new link gets the Public page expiry')
        assert.include(asked.text, 'press r again to run it')
        assert.strictEqual((yield* Ref.get(calls)).length, beforeReset, 'the first press runs nothing')
        yield* snapshot('pages-armed', asked)

        yield* term.type('r')
        yield* callsUntil(calls, beforeReset + 1, 'shareLinks.reset')
        assert.deepStrictEqual((yield* Ref.get(calls)).slice(beforeReset), [{ operation: 'shareLinks.reset', input: { id: 'sl_1', confirm: true } }])
        const reset = yield* frameMatching(frames, seen => shows(seen, '/share/new-token'), 'the new link')
        assert.include(reset.text, 'the old link no longer opens; this one is shown once: copy it now.')
        yield* snapshot('pages-reset', reset)

        // Back on the list, Revoke asks with the page too, then drops it.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('›'), 'the list again')
        yield* term.press('down')
        yield* term.type('x')
        const revoking = yield* frameMatching(frames, seen => armedWith(seen, 'x'), 'the armed revoke')
        assert.include(revoking.text, 'Revoke the messages 2–4 page: it stops opening for everyone, for good')
        const beforeRevoke = (yield* Ref.get(calls)).length
        yield* term.type('x')
        yield* callsUntil(calls, beforeRevoke + 1, 'shareLinks.revoke')
        yield* frameMatching(frames, seen => inScreen(seen) && !seen.text.includes('Messages 2–4'), 'the list without the revoked page')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 4 s here, more when the machine is loaded.
    30_000,
  )

  live(
    'draws the list on an 80-column terminal too',
    () =>
      Effect.gen(function* () {
        const { term, tui, opened } = yield* boot({ columns: 80, rows: 24 })
        assert.include(opened.text, '● Whole thread · thr_release')
        yield* snapshot('pages', opened)
        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    30_000,
  )
})
