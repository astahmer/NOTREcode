import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, openSession, openThreads, platform, press, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A turn of a stricter project in the real app: the server applies other settings, so it holds the turn back. The thread,
 * its row and the inbox say that it waits for a person, why, and the command that runs it; nothing says Working. Trust
 * project asks in place and starts the turn, and Stop ends the wait everywhere. It runs in a browser: whether the card holds its buttons at 390 px is a claim about layout.
 *
 * Screenshots under `plugins/runs/artifacts/held-turn/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const Created = Schema.Struct({ id: Schema.String })

describe("web: a turn held back for its project's own settings", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'says it waits for you, why, and the command, in the thread, the thread list and the inbox, until its project is trusted or it is stopped',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-held-turn-' })
          const { open, openAt, paths, pageErrors, invoke } = yield* openSession(JSON.stringify([{ text: ['The model was asked.'] }]), {
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'held-turn'), { recursive: true })
          for (const viewport of viewports) {
            // A project of its own per viewport: the first one is trusted by the time the second is opened.
            const strict = path.join(root, viewport.name, 'shop')
            yield* fs.makeDirectory(path.join(strict, '.notrecode'), { recursive: true })
            yield* fs.writeFileString(path.join(strict, '.notrecode', 'config.json'), JSON.stringify({ approvals: { mode: 'ask' } }))
            const title = `Update the checkout on ${viewport.name}`
            const { id: thread } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title, project: strict }))
            const page = yield* openAt(viewport, `/?thread=${encodeURIComponent(thread)}`)
            const shoot = (what: string) => paths.shoot(page, `held-turn/${what}-${viewport.width}.png`)
            yield* fill(page, '#message-draft', 'Update the checkout page')
            yield* press(page, '#message-draft', 'Enter')

            yield* seeVisible(page, '#run-held', 30_000)
            yield* seeText(page, '#run-held-line', 'Waits for you: project not trusted')
            yield* seeText(page, '#run-held', 'This project has its own settings and is not trusted yet, so this turn was not started here.')
            yield* seeText(page, '#run-held-project', strict)
            yield* seeText(page, '#run-held-command', 'notre runs resume')
            const within = yield* Effect.promise(() =>
              page.locator('#run-held').evaluate(card => {
                const { left, right } = card.getBoundingClientRect()

                return ['#run-held-trust', '#run-held-copy', '#run-stop', '#run-held-command'].filter(selector => {
                  const part = card.querySelector(selector)
                  if (part === null) return false
                  const box = part.getBoundingClientRect()

                  // A label wider than its button spills over the border: the box fits, the words do not. The command is one
                  // line that ends in "…" when it is longer: Copy and its tip hold all of it.
                  const wordsFit = part.scrollWidth <= part.clientWidth || getComputedStyle(part).textOverflow === 'ellipsis'
                  return box.width > 0 && box.left >= left && box.right <= right && wordsFit
                })
              }),
            )
            assert.deepStrictEqual(
              within,
              ['#run-held-trust', '#run-held-copy', '#run-stop', '#run-held-command'],
              'the card holds its buttons and its command',
            )
            assert.include(
              yield* Effect.promise(() => page.locator('#run-held-command').getAttribute('data-tip')),
              strict,
              'a command cut at the edge is whole in its tip',
            )
            const lines = yield* Effect.promise(() =>
              page.locator('#run-held-line').evaluate(line => line.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(line).lineHeight)),
            )
            assert.isBelow(lines, 1.5, 'the title keeps to one line')
            yield* seeGone(page, '#messages [data-part="working"]')
            assert.notInclude(yield* Effect.promise(() => page.locator('#messages').innerText()), 'The model was asked.')
            yield* shoot('thread')

            // Another page, so the row and the inbox are read as somebody sees them who is not in the thread.
            const other = yield* open(viewport)
            const shootOther = (what: string) => paths.shoot(other, `held-turn/${what}-${viewport.width}.png`)
            yield* openThreads(other, viewport)
            yield* seeText(other, `[data-thread="${thread}"]`, 'Waits for you: project not trusted')
            yield* shootOther('list')
            const inbox = viewport.name === 'phone' ? '#notification-inbox' : '[data-inbox-popover]'
            if (viewport.name === 'phone') yield* Effect.promise(() => other.goto(new URL('/', other.url()).href))
            yield* Effect.promise(() => other.locator(viewport.name === 'phone' ? '#phone-nav-inbox' : '[data-rail-foot] #open-notifications').click())
            // It waits on a person, so it is under Needs action, like an approval.
            const tab = viewport.name === 'phone' ? '[data-inbox-view="needs-action"]' : '[data-inbox-filter="needs-action"]'
            yield* Effect.promise(() => other.locator(`${inbox} ${tab}`).click())
            yield* seeText(other, inbox, 'Turn waits for you')
            yield* seeText(other, inbox, 'This project has its own settings and is not trusted yet')
            const said = yield* Effect.promise(() => other.locator(inbox).innerText())
            assert.notMatch(said.replaceAll(/`[^`]+`/gu, ''), /[0-9a-f]{8}-[0-9a-f]{3}/u, 'no raw run id outside the command to copy')
            yield* shootOther('inbox')

            // Trust asks in place: the dialog names the folder, and Cancel leaves the turn waiting.
            yield* Effect.promise(() => page.locator('#run-held-trust').click())
            yield* seeText(page, '#page-dialog', strict)
            yield* seeText(page, '#page-dialog', 'config, plugins and hooks')
            yield* shoot('trust')
            yield* Effect.promise(() => page.locator('#page-dialog-cancel').click())
            yield* seeGone(page, '#page-dialog')
            yield* seeVisible(page, '#run-held-trust')
            assert.include(page.url(), encodeURIComponent(thread), 'the person stays in the thread')

            if (viewport.name === 'desktop') {
              // Trusted, the server starts the waiting turn itself, under the project's settings.
              yield* Effect.promise(() => page.locator('#run-held-trust').click())
              // What the row says in every frame from here: a wait that is over must not come back.
              const frames = yield* Effect.promise(() =>
                page.evaluateHandle(id => {
                  const said: Array<string> = []
                  const look = () => {
                    const rows = [...document.querySelectorAll<HTMLElement>(`[data-thread="${id}"]`)]
                    const now = rows.map(row => row.innerText.replaceAll(/\s+/gu, ' ')).join(' | ')
                    if (said.at(-1) !== now) said.push(now)
                    requestAnimationFrame(look)
                  }
                  look()

                  return said
                }, thread),
              )
              yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
              yield* seeGone(page, '#run-held')
              yield* seeVisible(page, '#messages :text("The model was asked.")', 30_000)
              // Nothing waits on the person any more: the row and the inbox stop saying so by themselves.
              yield* seeGone(page, `[data-thread="${thread}"] :text("Waits for you")`)
              yield* seeGone(other, `${inbox} :text("Turn waits for you")`)
              // The row is back among the others before the picture, and no frame showed the wait again once it had ended.
              yield* seeVisible(page, `#section-rows-earlier [data-thread="${thread}"]`)
              const said = yield* Effect.promise(() => frames.jsonValue())
              const ended = said.findIndex(words => !words.includes('Waits for you'))
              assert.isAtLeast(ended, 0, 'the row stopped saying that it waits')
              assert.deepStrictEqual(
                said.slice(ended).filter(words => words.includes('Waits for you')),
                [],
                'a wait that is over does not come back',
              )
              yield* shoot('trusted')
            } else {
              yield* Effect.promise(() => page.locator('#run-stop').click())
              yield* seeGone(page, '#run-held')
            }
            yield* Effect.promise(() => page.close())
            yield* Effect.promise(() => other.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and the browser, then per viewport one held turn read on two pages.
      180_000,
    )
  })
})
