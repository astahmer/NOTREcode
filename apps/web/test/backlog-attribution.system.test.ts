import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Schema } from 'effect'
import { click, openMenu, openSession, platform, pressKey, seeAttached, seeGone, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * An attributed done on the board ([plans/17](../../../plans/17-verification-debt.md) AM3): a person publishes a task
 * with `doneWhen: verified`, the verification passes, and the item's sheet shows the done line the activity recorded —
 * the real actor, the person the move was made for, and the reason — on a wide screen and on a phone.
 *
 * The move is the product's own path (`tasks.publish` → `tasks.claim` → `tasks.contribute` → `tasks.verify`), called over
 * the served installation's HTTP door as the two participants the dev entry mints: `dana` publishes and is accountable,
 * the page's own participant claims, contributes and runs the verification. The operation-level attribution of an agent
 * actor is proven in `plugins/task-collab/test/task-collab.test.ts` and `plugins/backlog/test/backlog.test.ts`; this walk
 * proves the board renders the actor, the person and the reason a person reads.
 */
const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** The reviewer agent's scripted answer: the verification passes, so the item moves to the done column. */
const script = JSON.stringify([{ match: 'VERDICT', text: ['The contribution covers the task. VERDICT: PASS'] }])

/** Whose the installation is: the page's own participant, whose token the dev entry takes from `--token`. */
const pageToken = 'web-actor-token'
/** The person accountable for the item: a second participant the dev entry mints from the environment. */
const personToken = 'dana-token'

const Created = Schema.Struct({ id: Schema.String })

/**
 * One unary operation over the served installation's HTTP door (`POST /invoke/<id>`), as any remote client calls it: the
 * decoded body on success, a defect naming the operation and its status otherwise.
 */
const invoke = (server: string, token: string, operation: string, input: Schema.Json) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${server}/invoke/${operation}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`${operation} answered ${response.status}: ${body}`))
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(body)
    if (Option.isNone(decoded)) return yield* Effect.die(new Error(`${operation} answered no JSON: ${body}`))

    return decoded.value
  })

/** The item as the board will show it: created by the person, then published, claimed, contributed and verified. */
const attributedDone = (server: string, title: string) =>
  Effect.gen(function* () {
    const created = yield* invoke(server, personToken, 'backlog.create', { title })
    const id = Schema.decodeUnknownSync(Created)(created).id
    yield* invoke(server, personToken, 'tasks.publish', {
      item: id,
      doneWhen: 'verified',
      // A reviewer agent, because the dev profile loads no `shell.run`: the scripted model answers VERDICT: PASS.
      verification: { _tag: 'Reviewer', agent: 'default', model: 'scripted/default' },
    })
    yield* invoke(server, pageToken, 'tasks.claim', { task: id })
    yield* invoke(server, pageToken, 'tasks.contribute', { task: id, summary: 'fixed the login form', ref: 'src/login.ts' })
    yield* invoke(server, pageToken, 'tasks.verify', { task: id })

    return id
  })

describe('web: an attributed done on the board', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the item sheet shows the actor, the person and the reason of a verified done, desktop and phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script, {
            devArgs: ['--token', pageToken],
            env: {
              NOTRECODE_WEB_ENABLE: 'backlog,task-collab',
              NOTRECODE_WEB_SECOND_PARTICIPANT: 'dana',
              NOTRECODE_WEB_SECOND_TOKEN: personToken,
            },
          })
          const title = 'Verify the login form'
          const first = yield* open(viewports[0]!)
          const server = yield* Effect.promise(() =>
            first.evaluate(() => document.querySelector<HTMLMetaElement>('meta[name="notrecode-server"]')?.content ?? ''),
          )
          assert.notStrictEqual(server, '', 'the page carries the served installation’s address')
          const id = yield* attributedDone(server, title)

          for (const viewport of viewports) {
            const page = viewport === viewports[0] ? first : yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `backlog-attribution-${viewport.name}-${name}.png`)
            yield* openMenu(page, viewport)
            yield* click(page, 'button', 'Board')
            yield* seeVisible(page, '#backlog')
            const card = page.locator(`#backlog-column-done button:has-text("${title}")`)
            yield* Effect.promise(() => card.waitFor({ state: 'visible', timeout: 15_000 }))
            yield* shoot('01-board')
            yield* Effect.promise(() => card.click())
            yield* seeAttached(page, '#backlog-sheet')
            // The done line: the actor that moved it, the person it was done for, and why.
            const line = page.locator('#backlog-sheet li', { hasText: 'on behalf of dana' })
            yield* Effect.promise(() => line.first().waitFor({ state: 'visible', timeout: 15_000 }))
            const spoken = yield* Effect.promise(() => line.first().innerText())
            assert.match(spoken, /^moved · /u, `the line is the moved entry: ${spoken}`)
            assert.include(spoken, '· web-dev ·', `it names the actor that ran the verification: ${spoken}`)
            assert.include(spoken, `on behalf of dana: verified task b:${id}`, `and the person and the reason: ${spoken}`)
            yield* shoot('02-done-line')
            yield* Effect.promise(() => page.locator('#backlog-sheet-close').click())
            yield* seeGone(page, '#backlog-sheet')
            // The board is a panel (9075637c2): Escape with no sheet open leaves it, it closes with its tab.
            yield* pressKey(page, 'Escape')
            yield* seeVisible(page, '#backlog')
            assert.deepStrictEqual(pageErrors, [], `no page errors at ${viewport.name}`)
          }
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, runs one verification, then opens the board twice.
      120_000,
    )
  })
})
