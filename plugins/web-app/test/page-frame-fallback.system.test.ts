import { assert, it } from '@effect/vitest'
import { platform, servedSession, type Viewport } from '@notrecode/web-testing'
import { Effect, Schema } from 'effect'
import { pageText, readSeen } from './page-frame-fixture.ts'

const viewport = { name: 'desktop', width: 1280, height: 800 } as const satisfies Viewport
const Created = Schema.Struct({ id: Schema.String })
const cardFrame = 'figure[data-artifact-card="html"] iframe'
// A stored page with its text, a button whose handler would change the text, an inline script and a data: script that would
// each change it, if they ran.
const storedPage =
  `<!doctype html><meta charset="utf-8"><title>Release plan</title><h1>Release plan</h1><p id="drawn">not drawn</p>` +
  `<p id="data">not drawn</p><button id="press" onclick="document.getElementById('drawn').textContent='handler ran'">press</button>` +
  `<script>document.getElementById('drawn').textContent='script ran'</script>` +
  `<script src="data:text/javascript,document.getElementById('data').textContent='data script ran'"></script>`

it.layer(platform, { excludeTestServices: true })(it => {
  it.effect(
    'the served page runs as one document and falls back to static text without Trusted Types',
    () =>
      Effect.gen(function* () {
        // The real card of a stored page, drawn by the app: the frame's own document sees no trustedTypes and
        // stays silent, so the card's fallback draws the page as `srcdoc`, text only.
        const { call, loginLink, open } = yield* servedSession({
          mintedOwner: true,
          script: JSON.stringify([
            { match: 'Draw', toolCalls: [{ name: 'artifacts_put', params: { text: pageText, mediaType: 'text/html', name: 'drawing.html' } }] },
            { match: 'Draw', text: ['Drawn.'] },
            { match: 'Show the plan', toolCalls: [{ name: 'artifacts_put', params: { text: storedPage, mediaType: 'text/html', name: 'plan.html' } }] },
            { match: 'Show the plan', text: ['Stored.'] },
          ]),
          plugins: {
            'agent-loop': { config: { agents: [{ id: 'default', model: 'scripted/default', tools: ['artifacts.put'] }] } },
          },
        })
        yield* call('owner', 'config.set', { key: 'approvals.mode', value: 'full-access' })
        const create = Effect.fn('page thread create')(function* (title: string) {
          const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(yield* call('owner', 'threads.create', { title })).id
          yield* call('owner', 'messages.send', { thread, parts: [{ _tag: 'Text', text: title }] })
          yield* call('owner', 'agent.run', { threadId: thread, wait: true })

          return thread
        })
        const drawing = yield* create('Draw')
        const thread = yield* create('Show the plan')
        const page = yield* open(viewport, 'desktop')
        const link = yield* loginLink('owner')
        yield* Effect.promise(() => page.goto(link))
        yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 60_000 }))
        const origin = new URL(page.url()).origin
        const frame = page.locator(cardFrame).first().contentFrame()
        yield* Effect.promise(async () => {
          await page.goto(`${origin}/?thread=${encodeURIComponent(drawing)}`)
          await frame.locator('#inline').click({ timeout: 60_000 })
          await frame.locator('#attr').click()
          await frame.locator('#write').click()
          const seen = await frame.locator('body').evaluate(readSeen)
          assert.isTrue(seen.inline, 'the inline script of the page ran')
          assert.isTrue(seen.onclick, 'the onclick handler ran')
          assert.isTrue(seen.attr, 'the setAttribute onclick handler ran')
          assert.isTrue(seen.table, 'the innerHTML table is in the page')
          assert.isTrue(seen.drawing, 'the innerHTML drawing is in the page')
          assert.isTrue(seen.made, 'the script made by script ran')
          assert.isTrue(seen.ownFrameEmpty, 'the frame with text of its own has no text')
          assert.isFalse(seen.innerTextInPage, 'the text of that frame is not in the page')
          assert.isTrue(seen.writeRefused, 'the second document.write was refused')
          assert.isFalse(seen.writtenLater, 'the second document.write changed nothing')
          assert.isTrue(seen.docKept, 'the page is the same document after the write')

          await page.context().addInitScript(() => {
            Reflect.deleteProperty(window, 'trustedTypes')
          })
          await page.goto(`${origin}/?thread=${encodeURIComponent(thread)}`)
        })
        // The text is shown: wait for it, no fixed time.
        yield* Effect.promise(() => frame.getByText('Release plan', { exact: true }).waitFor({ timeout: 60_000 }))
        assert.strictEqual(yield* Effect.promise(() => page.locator(cardFrame).first().getAttribute('sandbox')), '')
        // A click on the page's button would run its handler, if it had one.
        yield* Effect.promise(() => frame.locator('#press').click({ timeout: 10_000 }))
        const drawn = yield* Effect.promise(() => frame.locator('#drawn').textContent())
        const dataDrawn = yield* Effect.promise(() => frame.locator('#data').textContent())
        assert.strictEqual(drawn, 'not drawn', 'no inline script of the page ran')
        assert.strictEqual(dataDrawn, 'not drawn', 'no data: script of the page ran')
        assert.strictEqual(yield* Effect.promise(() => frame.locator('#press').textContent()), 'press', 'the page button is still the page button')
      }).pipe(Effect.scoped),
    300_000,
  )
})
