import { assert, describe, it } from '@effect/vitest'
import { type Frame, type Locator, type Page } from '@playwright/test'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { builtCli, openSession, openThreads, platform, type Viewport, writeScreenshotReported } from '@notrecode/web-testing'

/**
 * The page and diagram cards the artifacts plugin draws under an `artifacts.put` tool row, in the real app.
 *
 * The thread is one real agent turn in the CLI on this session's home (`NOTRECODE_SCRIPTED_MODEL`: the model searches the
 * deferred catalog, finds `artifacts.put`, and stores both kinds), so the rows and their results are the ones the loop
 * writes, not a fixture.
 *
 * What the browser then proves, card by card:
 * - the page card draws in an `<iframe sandbox="allow-scripts">`: an opaque origin that cannot read the page it sits in,
 *   whose own inline script runs, and which reaches no network at all (every request off the dev origin is aborted and
 *   counted, and the count is empty when the page card has drawn);
 * - the diagram card draws through the diagrams plugin's `markdown.code:mermaid` slot (pele, bundled), in a frame with
 *   an empty sandbox, and renders an `svg` with no network at all.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/artifacts/artifacts/cards-<viewport>.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** A page whose inline script rewrites its own text: the frame that runs it has `allow-scripts`. */
const pageSource = '<h1>Release plan</h1><p id="drawn">not drawn</p><script>document.getElementById("drawn").textContent="drawn by the page"</script>'
const diagramSource = 'flowchart LR\n  A[Receive task] --> B[Run checks] --> C[Report]'

/** What the agent asks for: the search that finds the store, then one `artifacts.put` per kind. */
const agentTurns = [
  { toolCalls: [{ name: 'tools_search', params: { query: 'show a page or a diagram: artifacts.put' } }] },
  { toolCalls: [{ name: 'artifacts_put', params: { text: pageSource, mediaType: 'text/html', name: 'plan.html' } }] },
  { toolCalls: [{ name: 'artifacts_put', params: { text: diagramSource, mediaType: 'text/vnd.mermaid', name: 'flow.mmd' } }] },
  { text: ['Stored the page and its diagram.'] },
]

/** `notre chat new` on this session's home: the agent turn whose two tool rows hold the cards. Answers its thread id. */
const storeBothCards = (options: { readonly home: string; readonly project: string; readonly script: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const cli = yield* builtCli
    yield* fs.writeFileString(options.script, JSON.stringify(agentTurns))
    const [code, stdout, stderr] = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cli, 'chat', 'new', 'Show me the release plan', '--yes', '--json'], {
            cwd: options.project,
            env: {
              HOME: options.home,
              NOTRECODE_HOME: options.home,
              NOTRECODE_PROJECT: options.project,
              NOTRECODE_SCRIPTED_MODEL: options.script,
              NOTRECODE_OPEN: '0',
            },
            extendEnv: false,
            stdin: 'ignore',
          }),
        )
        return yield* Effect.all(
          [handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString), handle.stderr.pipe(Stream.decodeText, Stream.mkString)],
          { concurrency: 'unbounded' },
        )
      }),
    )
    if (Number(code) !== 0) return yield* Effect.die(new Error(`the agent turn exited ${Number(code)}: ${stderr}`))
    const turn: unknown = yield* Effect.try(() => {
      const decoded: unknown = JSON.parse(stdout)
      return decoded
    }).pipe(Effect.orDie)
    if (typeof turn !== 'object' || turn === null || !('state' in turn) || turn.state !== 'completed')
      return yield* Effect.die(new Error(`the agent turn did not complete: ${stdout}`))
    if (!('threadId' in turn) || typeof turn.threadId !== 'string') return yield* Effect.die(new Error(`the agent turn answered no threadId: ${stdout}`))

    return turn.threadId
  })

/** An iframe's own document: `locator.contentFrame()` is a frame locator and cannot evaluate, this can. */
const frameOf = (frame: Locator) => Effect.promise(async () => (await frame.elementHandle())?.contentFrame() ?? null)

describe('web: HTML and Mermaid artifact cards', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a stored page draws in a sandboxed frame with no network, and a stored diagram renders offline',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { home, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Ready.'] }]))
          const project = path.join(home, '..', 'project')
          yield* fs.makeDirectory(project, { recursive: true })
          const thread = yield* storeBothCards({ home, project, script: path.join(home, '..', 'turns.json') })

          const cards = path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'artifacts', 'artifacts')
          const shoot = (page: Page, name: string) =>
            Effect.gen(function* () {
              if (globalThis.process?.env.NOTRECODE_SCREENSHOTS !== '1') return
              yield* fs.makeDirectory(cards, { recursive: true })
              const bytes = yield* Effect.promise(() => page.screenshot({ fullPage: true, animations: 'disabled' }))
              yield* writeScreenshotReported({ file: path.join(cards, name), bytes })
            })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const origin = new URL(page.url()).origin
            /**
             * Every request that left the dev server, aborted, with the frame that made it: a card that loads anything
             * shows up against its own frame.
             */
            const external: Array<{ readonly href: string; readonly frame: Frame }> = []
            const askedBy = (frame: Frame) => external.filter(entry => entry.frame === frame).map(entry => entry.href)
            yield* Effect.promise(() =>
              page.route('**/*', route => {
                const url = new URL(route.request().url())
                if (url.origin !== origin && url.protocol !== 'data:' && url.protocol !== 'blob:') {
                  external.push({ href: url.href, frame: route.request().frame() })
                  return route.abort()
                }
                return route.continue()
              }),
            )
            yield* openThreads(page, viewport)
            yield* Effect.promise(() => page.locator(`#thread-list-island [data-thread="${thread}"]`).click())

            const figure = (kind: string) => page.locator(`figure[data-artifact-card="${kind}"]`)
            yield* Effect.promise(() => figure('html').waitFor({ timeout: 30_000 }))
            const pageFrame = figure('html').locator('iframe')
            assert.strictEqual(yield* Effect.promise(() => pageFrame.getAttribute('sandbox')), 'allow-scripts', 'the page frame is sandboxed')
            const drawn = yield* frameOf(pageFrame)
            assert.isNotNull(drawn)
            yield* Effect.promise(() => drawn.locator('#drawn', { hasText: 'drawn by the page' }).waitFor({ timeout: 15_000 }))
            assert.strictEqual(yield* Effect.promise(() => drawn.locator('h1').innerText()), 'Release plan')
            assert.strictEqual(yield* Effect.promise(() => drawn.evaluate(() => globalThis.origin)), 'null', 'the page frame is an opaque origin')
            assert.strictEqual(
              yield* Effect.promise(() =>
                drawn.evaluate(() => {
                  try {
                    return String(window.parent.document.title)
                  } catch {
                    return 'blocked'
                  }
                }),
              ),
              'blocked',
              'the page frame cannot read the page it sits in',
            )
            assert.deepStrictEqual(askedBy(drawn), [], 'the page card reached no network at all')

            // Expand fills the viewport with the same sandboxed, no-network document, themed by the page's tokens.
            yield* Effect.promise(() => figure('html').getByRole('button', { name: 'Open full screen' }).click())
            const full = page.locator('[data-artifact-fullscreen]')
            yield* Effect.promise(() => full.waitFor({ timeout: 10_000 }))
            const fullFrame = full.locator('iframe')
            assert.strictEqual(yield* Effect.promise(() => fullFrame.getAttribute('sandbox')), 'allow-scripts')
            yield* Effect.promise(() => fullFrame.contentFrame().locator('h1').waitFor({ timeout: 15_000 }))
            const expanded = yield* frameOf(fullFrame)
            assert.isNotNull(expanded)
            assert.include(
              yield* Effect.promise(() => expanded.locator('style').first().innerHTML()),
              '--notre-color-bg:',
              'the expanded page keeps the theme tokens',
            )
            assert.strictEqual(yield* Effect.promise(() => expanded.locator('h1').innerText()), 'Release plan')
            yield* shoot(page, `cards-${viewport.name}-03-fullscreen.png`)
            yield* Effect.promise(() => full.getByRole('button', { name: 'Close full screen' }).click())
            yield* Effect.promise(() => full.waitFor({ state: 'detached', timeout: 10_000 }))

            yield* Effect.promise(() => figure('mermaid').waitFor({ timeout: 30_000 }))
            const diagramFrame = figure('mermaid').locator('[data-slot-item="diagrams.mermaid"] iframe')
            assert.strictEqual(yield* Effect.promise(() => diagramFrame.getAttribute('sandbox')), '', 'the diagram frame is sandboxed')
            const rendering = yield* frameOf(diagramFrame)
            assert.isNotNull(rendering)
            yield* Effect.promise(() => rendering.locator('svg').first().waitFor({ timeout: 15_000 }))
            assert.deepStrictEqual(askedBy(rendering), [], 'the diagram card reached no network at all')
            assert.isAtMost(yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth)), viewport.width)
            // One picture per card, each at the top of the timeline's scroll: the caption under it is evidence too.
            for (const [index, kind] of ['html', 'mermaid'].entries()) {
              yield* Effect.promise(() =>
                figure(kind).evaluate(
                  element =>
                    new Promise(resolve => {
                      element.scrollIntoView({ block: 'start' })
                      // Two frames after the scroll: a frame's own document paints once it is back in the viewport.
                      requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)))
                    }),
                ),
              )
              yield* shoot(page, `cards-${viewport.name}-0${index + 1}-${kind === 'html' ? 'page' : 'diagram'}.png`)
            }
            yield* Effect.promise(() => page.close())
          }
          // Neither card asks the network for anything, so no request was aborted and nothing was logged.
          assert.deepStrictEqual(
            pageErrors.filter(message => !message.startsWith('Failed to load resource')),
            [],
            'no page error and no other console error',
          )
        }),
      // A real kernel and Chromium, a cold Vite dependency scan, an agent turn in another process and two viewports.
      150_000,
    )
  })
})
