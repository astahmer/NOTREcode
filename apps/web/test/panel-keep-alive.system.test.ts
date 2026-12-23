import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { panelsOf, stateOf } from './all-kinds-session.ts'
import { pairedTools, platform, seeAttached, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * A panel keeps its view while it moves between the main area and a sidebar (the layout keeps each body alive instead of
 * mounting it again), on the real dev app at 1280 and 390 px: a prompt typed into the Prompts panel and not saved is
 * still in its field after the panel moved to the sidebar and back. `NOTRECODE_SCREENSHOTS=1` writes
 * `apps/web/artifacts/panel-keep-alive-<viewport>.png`, the panel in the sidebar with its draft.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const draft = 'Check the edge cases a test would catch, then say what is missing.'

const draftIn = (page: Page, panel: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      ([selector, text]) => {
        const field = document.querySelector(selector)
        return field instanceof HTMLTextAreaElement && field.value === text
      },
      [`[data-wb-body="${panel}"] [data-prompts-text]`, draft] as const,
      { timeout: 15_000 },
    ),
  )

describe('web: a panel keeps its view when it moves', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'an unsaved prompt survives the Prompts panel moving to the sidebar and back',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession('[]', {
            env: { NOTRECODE_WEB_ENABLE: 'prompt-stash' },
          })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const { call } = yield* pairedTools(page, viewport)
            const opened = yield* call('page.layout.open', { kind: 'prompts', params: {} })
            assert.isFalse(opened.isError, opened.content[0]?.text ?? '')
            const prompts = panelsOf(stateOf(opened)).find(each => each.kind === 'prompts')?.id ?? ''
            yield* seeAttached(page, `[data-wb-body="${prompts}"] [data-prompts-text]`)
            yield* Effect.promise(() => page.locator(`[data-wb-body="${prompts}"] [data-prompts-text]`).fill(draft))

            const moved = yield* call('page.layout.move', { panel: prompts, to: { _tag: 'Dock', side: 'left', index: 0 } })
            assert.isFalse(moved.isError, moved.content[0]?.text ?? '')
            yield* call('page.layout.activate', { panel: prompts })
            // A phone draws the one shown panel wherever it lives; a desktop draws it in the sidebar.
            yield* seeAttached(page, viewport.touch === true ? `[data-wb-body="${prompts}"]` : `[data-wb-dock="left"] [data-wb-body="${prompts}"]`)
            yield* draftIn(page, prompts)
            yield* paths.shoot(page, `panel-keep-alive-${viewport.name}.png`)

            const back = yield* call('page.layout.move', { panel: prompts, to: { _tag: 'Root', edge: 'right' } })
            assert.isFalse(back.isError, back.content[0]?.text ?? '')
            yield* call('page.layout.activate', { panel: prompts })
            yield* seeAttached(page, viewport.touch === true ? `[data-wb-body="${prompts}"]` : `[data-wb-center] [data-wb-body="${prompts}"]`)
            yield* draftIn(page, prompts)
            yield* call('page.layout.reset')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
