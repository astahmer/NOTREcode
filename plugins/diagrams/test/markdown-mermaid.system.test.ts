import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { fill, openSession, platform, press, type Viewport } from '@notrecode/web-plugin/testing'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]
const turns = [
  { text: ['A plain reply with a [link](https://example.invalid/notes).'] },
  { text: ['```mermaid\nflowchart LR\n  A[Receive task] --> B[Run checks] --> C[Report]\n```'] },
  { text: ['```mermaid\nunknown diagram\n  A --> B\n```'] },
  { text: ['Say hello from the shell:\n\n```bash\necho "ran $((40 + 2)) from the answer"\n```'] },
]
const composer = '#message-draft'

describe('Mermaid fences and code block actions in the web app', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'loads Pele only for a closed fence, renders without external network and preserves unrenderable code',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([...turns, ...turns]), {
            devArgs: ['--default-model', 'scripted/default', '--token', 'web-test-owner'],
            // Run in terminal opens the owner's shell: the page holds the owner's credential, as `notre serve` at this machine gives it.
            env: { NOTRECODE_WEB_OWNER: '1' },
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const origin = new URL(page.url()).origin
            const external: Array<string> = []
            const pele: Array<string> = []
            yield* Effect.promise(() =>
              page.route('**/*', route => {
                const url = new URL(route.request().url())
                if (url.origin !== origin) {
                  external.push(url.origin)
                  return route.abort()
                }
                if (/\/node_modules\/(?:\.pnpm\/pele@|pele\/|\.vite(?:-worker-\d+)?\/deps\/pele(?:_|\.))/u.test(url.pathname)) pele.push(url.pathname)
                return route.continue()
              }),
            )
            const send = (text: string) => fill(page, composer, text).pipe(Effect.andThen(press(page, composer, 'Enter')))
            const complete = () => Effect.promise(() => page.locator('#run-state[data-state="completed"]').waitFor({ state: 'attached', timeout: 15_000 }))
            yield* send('Plain reply')
            yield* Effect.promise(() => page.locator('#messages a[href="https://example.invalid/notes"]').waitFor({ timeout: 15_000 }))
            yield* complete()
            assert.deepStrictEqual(pele, [])

            yield* send('Draw a Mermaid flowchart')
            const frame = page.locator('#messages [data-turn="agent"]:not([aria-busy]) iframe[data-mermaid]').first()
            const rendered = frame.contentFrame()
            yield* Effect.promise(() => rendered.getByText('Run checks', { exact: true }).waitFor({ timeout: 15_000 }))
            assert.strictEqual(yield* Effect.promise(() => rendered.locator('svg').count()), 1)
            assert.strictEqual(yield* Effect.promise(() => frame.getAttribute('sandbox')), '')
            assert.isAtMost(yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth)), viewport.width)
            assert.isAbove(pele.length, 0)
            yield* complete()
            yield* paths.shoot(page, `pui-o-markdown-${viewport.name}.png`)

            yield* send('Show unsupported Mermaid')
            const fallback = page.frameLocator('iframe[data-mermaid]').last().locator('pre code', { hasText: 'unknown diagram' })
            yield* Effect.promise(() => fallback.waitFor({ timeout: 15_000 }))
            yield* complete()

            // A shell block gets the terminal plugin's Run in terminal before its Copy (additions A6).
            yield* send('Show the shell commands')
            const run = page.locator('#messages [data-turn="agent"] [data-code-action="terminal/run"]').last()
            yield* Effect.promise(() => run.waitFor({ timeout: 15_000 }))
            assert.strictEqual(yield* Effect.promise(() => run.textContent()), 'Run in terminal')
            yield* complete()
            yield* paths.shoot(page, `additions/a6/${viewport.name}-01-code-blocks.png`)
            if (viewport.name === 'desktop') {
              // The button opens a terminal on the thread that runs the block once: the shell prints what only running it gives.
              yield* Effect.promise(() => run.click())
              yield* Effect.promise(() =>
                page.locator('[data-terminal-screen] .xterm-rows', { hasText: 'ran 42 from the answer' }).waitFor({ state: 'attached', timeout: 60_000 }),
              )
              yield* paths.shoot(page, 'additions/a6/desktop-02-ran-in-terminal.png')
            }
            assert.deepStrictEqual(external, [])
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      // A real kernel and Chromium, with a cold Vite dependency scan and eight scripted turns.
      120_000,
    )
  })
})
