import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Schema } from 'effect'
import { Created, jjIdentity, makeProject, panelsOf, stateOf } from './all-kinds-session.ts'
import { pairedTools, platform, seeAttached, seeText, type Viewport, webmcpBrowser } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The panels the round-28 audit redesigned, on the real dev app at 1280 and
 * 390 px: Operations as an API reference (a namespace unfolded, one plan open inline, the frame filling its pane),
 * Running elsewhere grouped by place with a server that does not answer, and Problems bound to a thread or saying there
 * is none in view. `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/panels-r28/<view>-<viewport>.png`, the pictures
 * the audit compares with its references.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

describe('web: the round-28 panels', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Operations, Running elsewhere and Problems draw their redesigned views on desktop and phone',
      () =>
        Effect.gen(function* () {
          const project = yield* makeProject
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Noted.'] }]), {
            browserArgs: webmcpBrowser,
            devArgs: ['--project', project],
            env: { NOTRECODE_WEB_ENABLE: 'code-intel,compositions', ...jjIdentity },
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/panels-r28`, { recursive: true })
          // Seeded once, on a tab of its own: a setting write starts a new kernel generation, which ends the tab's pairing.
          const threadId = yield* Effect.gen(function* () {
            const page = yield* open(viewports[0]!)
            const { request } = yield* pairedTools(page, viewports[0]!)
            const invoke = (operation: string, input: Schema.Json) =>
              request(operation, input).pipe(
                Effect.tap(reply => (reply.ok ? Effect.void : Effect.die(new Error(`${operation} refused: ${JSON.stringify(reply.body)}`)))),
              )
            const id = Schema.decodeUnknownSync(Created)((yield* invoke('threads.create', { title: 'Fix the flaky login test', project })).body).id
            yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: 'The login test fails one run in five.' }] })
            // A paired server that does not answer: Running elsewhere has a place to report as unreachable.
            yield* request('config.set', {
              key: 'paired-servers.servers',
              value: [{ name: 'build-box', url: 'http://127.0.0.1:9', token: 'secret:BuildBox_TOKEN' }],
            })
            yield* Effect.promise(() => page.close())

            return id
          })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const { call } = yield* pairedTools(page, viewport)
            const openKind = (kind: string, params: Schema.Json) =>
              Effect.gen(function* () {
                const opened = yield* call('page.layout.open', { kind, params })
                assert.isFalse(opened.isError, `${kind} opens: ${opened.content[0]?.text ?? ''}`)
                const panel = panelsOf(stateOf(opened))
                  .filter(each => each.kind === kind)
                  .at(-1)
                assert.isDefined(panel)
                yield* call('page.layout.activate', { panel: panel?.id ?? '' })
                yield* seeAttached(page, `[data-wb-body="${panel?.id ?? ''}"]`)

                return panel?.id ?? ''
              })
            const close = (panel: string) => call('page.layout.close', { panel })

            // Operations: the threads namespace unfolded and one plan open under its line.
            const operations = yield* openKind('compositions.operations', {})
            const panel = page.locator(`[data-wb-body="${operations}"] #operations-panel`)
            yield* Effect.promise(() => panel.locator('[data-namespace="threads"] > button').click({ timeout: 30_000 }))
            yield* Effect.promise(() => panel.locator('[data-operation="threads.create"] > button').click())
            yield* Effect.promise(() => panel.locator('[data-operation="threads.create"] [data-plan-table]').waitFor({ timeout: 30_000 }))
            yield* paths.shoot(page, `panels-r28/operations-${viewport.name}.png`)
            yield* close(operations)

            // Running elsewhere: the local read, then a check that finds the server unreachable.
            const elsewhere = yield* openKind('elsewhere', {})
            yield* seeAttached(page, '[data-elsewhere-empty], [data-elsewhere-list]')
            yield* paths.shoot(page, `panels-r28/elsewhere-before-check-${viewport.name}.png`)
            yield* Effect.promise(() => page.locator('[data-elsewhere-probe]').click())
            yield* Effect.promise(() =>
              page.waitForFunction(() => document.querySelector('[data-elsewhere-panel]')?.getAttribute('aria-busy') === 'false', { timeout: 30_000 }),
            )
            yield* paths.shoot(page, `panels-r28/elsewhere-${viewport.name}.png`)
            yield* close(elsewhere)

            // Problems with no thread in view, then bound to the thread (which wrote no file yet).
            const unbound = yield* openKind('problems', {})
            yield* seeText(page, '[data-wb-panel-unbound="problems"]', 'No thread is focused')
            yield* paths.shoot(page, `panels-r28/problems-unbound-${viewport.name}.png`)
            yield* close(unbound)
            const bound = yield* openKind('problems', { threadId })
            yield* seeAttached(page, '[data-problems-no-files]')
            yield* paths.shoot(page, `panels-r28/problems-bound-${viewport.name}.png`)
            yield* close(bound)

            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
