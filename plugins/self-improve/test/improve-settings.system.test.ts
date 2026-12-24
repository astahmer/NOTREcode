import { assert, describe, it } from '@effect/vitest'
import { Effect, Path, Schema } from 'effect'
import { liveTimeout, openLiveSession, platform, runPageCommand, seeAttached, seeText, seeVisible, text, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The Improve panel on the real server, desktop 1280 and phone 390: the open proposals the self-improve plugin
 * raised from recorded friction, the evidence each cites and the proof that decides whether it may land, then a
 * person's Dismissal behind its question — the row leaves, and `improve.proposals` says the proposal is dismissed.
 *
 * The friction and the proposal are the installation's, made through the running server (`improve.record` then
 * `improve.review`), which is the channel an agent and a plugin use: the Improve panel must show what those recorded,
 * not rows a fixture seeded. Three events for one key is the default bar (`self-improve.recurring`: 2 threads or 3 hits), so the signal is recurring without a review
 * model and without spending a token (a call from outside has no thread scope, so its events count as one thread and
 * `hits: 3` is what makes them recurring — the same shape as `improve.record` from one session).
 *
 * Each viewport decides a proposal of its own, so both have a live row to dismiss and a capture of the list before it:
 * the phone's round records three more events for the same key and reviews again, which is also the proof that a
 * dismissed key comes back only on new evidence. Nothing here applies a proposal: `improve.apply` writes files, and that
 * path stays plans/17 debt.
 *
 * The panel's width and its 44 px controls on a phone are measured in `apps/web/test/settings-boxes.system.test.ts`.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/self-improve/artifacts/improve-settings-{desktop,phone}-01-proposals.png` and `-02-dismissed.png`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const mobile: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const viewports: ReadonlyArray<Viewport> = [desktop, mobile]

/** The one friction key this test records, three times per round: the shape `improve.record` writes for a failed call. */
const key = 'failure:shell.run:ToolFailed'
const operationId = 'shell.run'
const excerpt = 'the build step failed again'

type Invoke = (operation: string, input: Schema.Json) => Effect.Effect<unknown>

const Listed = Schema.Struct({ proposals: Schema.Array(Schema.Struct({ id: Schema.String, key: Schema.String, status: Schema.String })) })

/** Three friction events for the one key: the default bar for "this keeps happening" (`hits: 3`). */
const record = (invoke: Invoke) => Effect.forEach([1, 2, 3], () => invoke('improve.record', { kind: 'failure', key, excerpt, operationId }), { discard: true })

/**
 * One round: three events, one review, and the open proposal it raised for this key. A review that raises nothing is
 * the test's failure, named, instead of a row that never appears.
 */
const propose = (invoke: Invoke) =>
  Effect.gen(function* () {
    yield* record(invoke)
    yield* invoke('improve.review', {})
    const open = Schema.decodeUnknownSync(Listed)(yield* invoke('improve.proposals', { status: 'open' }))
    const proposal = open.proposals.find(item => item.key === key)
    if (proposal === undefined) return yield* Effect.die(new Error(`improve.review raised no proposal for ${key}: ${JSON.stringify(open.proposals)}`))

    return proposal.id
  })

const statusOf = (invoke: Invoke, id: string) =>
  Effect.map(invoke('improve.proposals', { status: 'all' }), all => Schema.decodeUnknownSync(Listed)(all).proposals.find(item => item.id === id)?.status)

describe('web: the Improve panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a recorded proposal is listed with its proof, and a dismissal through its question leaves the list at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, invoke } = yield* openLiveSession('[]', {
            artifacts: (yield* Path.Path).resolve(import.meta.dirname, '..', 'artifacts'),
          })
          let dismissed = ''
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const id = yield* propose(invoke)

            yield* runPageCommand({ page, command: 'page.panel.open', input: { kind: 'improve' } })
            yield* seeVisible(page, '#improve-panel')
            // The row the operations raised, with its own evidence and the before/after proof that may let it land.
            yield* seeAttached(page, `#improve-list [data-proposal="${id}"]`)
            if (dismissed !== '')
              assert.strictEqual(
                yield* Effect.promise(() => page.locator(`[data-proposal="${dismissed}"]`).count()),
                0,
                'a page opened later does not list what was dismissed before',
              )
            // The evidence fold holds the cited events and the before/after proof: open it first.
            yield* Effect.promise(() => page.locator(`[data-proposal-more="${id}"]`).click())
            yield* seeAttached(page, `[data-proposal-proof-before="${id}"]`)
            yield* seeAttached(page, `[data-proposal-proof-after="${id}"]`)
            const facts = yield* text(page, `[data-proposal-facts="${id}"]`)
            assert.match(facts, /^\d+ hits · \d+ threads? · rules$/u, 'the row counts the evidence and names the engine')
            assert.match(yield* text(page, `[data-proposal-evidence="${id}"]`), /\d+ events? counted/u, 'the fold counts the events cited')

            assert.strictEqual(
              yield* Effect.promise(() => page.locator(`[data-proposal="${id}"] [data-proposal-action]`).count()),
              2,
              'the row offers Apply (it has a proof) and Dismiss',
            )
            yield* paths.shoot(page, `improve-settings-${viewport.name}-01-proposals.png`)

            // Dismiss asks why: the row opens its reasons, and one stores the dismissal. Dependabot's and Sentry's set.
            yield* Effect.promise(() => page.locator(`[data-proposal="${id}"] [data-proposal-action="dismiss"]`).click())
            yield* seeAttached(page, `[data-dismiss-menu="${id}"]`)
            yield* Effect.promise(() => page.locator(`[data-dismiss-menu="${id}"] [data-dismiss-reason="wont-fix"]`).click())
            yield* Effect.promise(() => page.locator(`[data-proposal="${id}"]`).waitFor({ state: 'detached', timeout: 0 }))
            yield* seeText(page, '#improve-notice', 'Dismissed')
            assert.strictEqual(yield* Effect.promise(() => page.locator(`[data-proposal="${id}"]`).count()), 0, 'the dismissed row left the open list')

            // What the page shows is what the operations say: the proposal is dismissed, with this reason.
            assert.strictEqual(yield* statusOf(invoke, id), 'dismissed', 'improve.proposals says it is dismissed')
            dismissed = id
            yield* paths.shoot(page, `improve-settings-${viewport.name}-02-dismissed.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
