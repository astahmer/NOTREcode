import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'
import { openSession, platform, runPageCommand, seeAttached, seeText, seeVisible, text, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The Improve panel on the real dev process, desktop 1280 and phone 390: the open proposals the self-improve plugin
 * raised from recorded friction, the evidence each cites and the proof that decides whether it may land, then a
 * person's Dismissal behind its question — the row leaves, and `improve.proposals` says the proposal is dismissed.
 *
 * The friction and the proposal are the installation's, made over the process's own transport (`POST
 * /invoke/improve.record` then `/invoke/improve.review` with the token the page carries), which is the channel an agent
 * and a plugin use: the Improve panel must show what those recorded, not rows a fixture seeded. Three events for one
 * key is the default bar (`self-improve.recurring`: 2 threads or 3 hits), so the signal is recurring without a review
 * model and without spending a token (a `POST /invoke` call has no thread scope, so its events count as one thread and
 * `hits: 3` is what makes them recurring — the same shape as `improve.record` from one session).
 *
 * Each viewport decides a proposal of its own, so both have a live row to dismiss and a capture of the list before it:
 * the phone's round records three more events for the same key and reviews again, which is also the proof that a
 * dismissed key comes back only on new evidence. Nothing here applies a proposal: `improve.apply` writes files, and that
 * path stays plans/17 debt.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/self-improve/artifacts/improve-settings-{desktop,phone}-01-proposals.png` and `-02-dismissed.png`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const mobile: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const viewports: ReadonlyArray<Viewport> = [desktop, mobile]

const phone = (viewport: Viewport) => viewport.width < 640

/** The one friction key this test records, three times per round: the shape `improve.record` writes for a failed call. */
const key = 'failure:shell.run:ToolFailed'
const operationId = 'shell.run'
const excerpt = 'the build step failed again'

/** What the dev entry puts in the page it serves: the address the server bound, and the token that page connects with. */
const meta = (page: Page, name: string) =>
  Effect.map(
    Effect.promise(() => page.locator(`meta[name="${name}"]`).getAttribute('content')),
    value => value ?? '',
  )

/** One operation over the process's own transport, answered as text; a non-200 is the test's own failure. */
const invoke = (options: { readonly server: string; readonly token: string; readonly operation: string; readonly input: unknown }) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.server}/invoke/${options.operation}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(options.input),
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`${options.operation} answered ${response.status}: ${body}`))

    return body
  })

const Listed = Schema.fromJsonString(
  Schema.Struct({ proposals: Schema.Array(Schema.Struct({ id: Schema.String, key: Schema.String, status: Schema.String })) }),
)

/** Three friction events for the one key: the default bar for "this keeps happening" (`hits: 3`). */
const record = (options: { readonly server: string; readonly token: string }) =>
  Effect.forEach([1, 2, 3], () => invoke({ ...options, operation: 'improve.record', input: { kind: 'failure', key, excerpt, operationId } }), { discard: true })

/**
 * One round: three events, one review, and the open proposal it raised for this key. A review that raises nothing is
 * the test's failure, named, instead of a row that never appears.
 */
const propose = (options: { readonly server: string; readonly token: string }) =>
  Effect.gen(function* () {
    yield* record(options)
    yield* invoke({ ...options, operation: 'improve.review', input: {} })
    const open = yield* Schema.decodeUnknownEffect(Listed)(yield* invoke({ ...options, operation: 'improve.proposals', input: { status: 'open' } }))
    const proposal = open.proposals.find(item => item.key === key)
    if (proposal === undefined) return yield* Effect.die(new Error(`improve.review raised no proposal for ${key}: ${JSON.stringify(open.proposals)}`))

    return proposal.id
  })

const statusOf = (options: { readonly server: string; readonly token: string; readonly id: string }) =>
  Effect.gen(function* () {
    const all = yield* Schema.decodeUnknownEffect(Listed)(yield* invoke({ ...options, operation: 'improve.proposals', input: { status: 'all' } }))

    return all.proposals.find(item => item.id === options.id)?.status
  })

describe('web: the Improve panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a recorded proposal is listed with its proof, and a dismissal through its question leaves the list at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]', { artifacts: (yield* Path.Path).resolve(import.meta.dirname, '..', 'artifacts') })
          const first = yield* open(desktop)
          const server = yield* meta(first, 'notrecode-server')
          const token = yield* meta(first, 'notrecode-token')
          assert.match(server, /^http:\/\/127\.0\.0\.1:\d+$/u)
          assert.notStrictEqual(token, '')

          const pages: Array<Page> = [first]
          for (const [index, viewport] of viewports.entries()) {
            const page = pages[index] ?? (yield* open(viewport))
            pages[index] = page
            const id = yield* propose({ server, token })

            yield* runPageCommand({ page, command: 'page.panel.open', input: { kind: 'improve' } })
            yield* seeVisible(page, '#improve-panel')
            // The row the operations raised, with its own evidence and the before/after proof that may let it land.
            yield* seeAttached(page, `#improve-list [data-proposal="${id}"]`)
            // The evidence fold holds the cited events and the before/after proof: open it first.
            yield* Effect.promise(() => page.locator(`[data-proposal-more="${id}"]`).click())
            yield* seeAttached(page, `[data-proposal-proof-before="${id}"]`)
            yield* seeAttached(page, `[data-proposal-proof-after="${id}"]`)
            const facts = yield* text(page, `[data-proposal-facts="${id}"]`)
            assert.match(facts, /^\d+ hits · \d+ threads? · rules$/u, 'the row counts the evidence and names the engine')
            assert.match(yield* text(page, `[data-proposal-evidence="${id}"]`), /\d+ events? counted/u, 'the fold counts the events cited')

            if (phone(viewport)) {
              // 390 px: the panel fits the phone, and both controls on the row are 44 px targets.
              const width = yield* Effect.promise(() => page.locator('#improve-panel').evaluate(element => element.getBoundingClientRect().width))
              assert.isAtMost(width, viewport.width)
              const boxes = yield* Effect.promise(() =>
                page
                  .locator(`[data-proposal="${id}"] [data-proposal-action]`)
                  .evaluateAll(elements => elements.map(element => element.getBoundingClientRect().height)),
              )
              assert.lengthOf(boxes, 2, 'the row offers Apply (it has a proof) and Dismiss')
              for (const height of boxes) assert.isAtLeast(height, 44, 'a control is a 44 px target')
            }

            yield* paths.shoot(page, `improve-settings-${viewport.name}-01-proposals.png`)

            // Dismiss asks why: the row opens its reasons, and one stores the dismissal. Dependabot's and Sentry's set.
            yield* Effect.promise(() => page.locator(`[data-proposal="${id}"] [data-proposal-action="dismiss"]`).click())
            yield* seeAttached(page, `[data-dismiss-menu="${id}"]`)
            yield* Effect.promise(() => page.locator(`[data-dismiss-menu="${id}"] [data-dismiss-reason="wont-fix"]`).click())
            yield* Effect.promise(() => page.locator(`[data-proposal="${id}"]`).waitFor({ state: 'detached', timeout: 0 }))
            yield* seeText(page, '#improve-notice', 'Dismissed')
            assert.strictEqual(yield* Effect.promise(() => page.locator(`[data-proposal="${id}"]`).count()), 0, 'the dismissed row left the open list')

            // What the page shows is what the operations say: the proposal is dismissed, with this reason.
            assert.strictEqual(yield* statusOf({ server, token, id }), 'dismissed', 'improve.proposals says it is dismissed')
            yield* paths.shoot(page, `improve-settings-${viewport.name}-02-dismissed.png`)
          }

          for (const page of new Set(pages)) yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process (Vite and the runtime), Chromium, two viewports, and each round records, reviews and
      // decides a proposal on the live kernel.
      120_000,
    )
  })
})
