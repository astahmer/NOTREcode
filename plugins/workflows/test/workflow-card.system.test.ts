import { assert, describe, it } from '@effect/vitest'
import { Effect, Path, Schema } from 'effect'
import { liveTimeout, notreCli, openLiveSession, platform, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]
const human = { id: 'local', kind: 'human', installation: null } as const
const agent = { id: 'agent', kind: 'agent', installation: null } as const
const at = Date.UTC(2026, 11, 12, 14, 0)
const Imported = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

describe('web: workflow card', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows the outcomes in the transcript and opens a member thread by keyboard',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { openAt, paths, home, pageErrors } = yield* openLiveSession('[]', { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const child = yield* Schema.decodeEffect(Imported)(
            yield* notreCli(home, ['ops', 'run', 'threads.create', JSON.stringify({ title: 'Review navigation' }), '--json']),
          )
          const steps = [
            { id: 'navigation', state: 'done', thread: child.id, answer: 'All links work.', reason: null },
            { id: 'keyboard', state: 'done', thread: child.id, answer: 'Focus returns.', reason: null },
            { id: 'mobile-layout', state: 'failed', thread: child.id, answer: null, reason: 'Inspect the mobile layout thread.' },
            { id: 'publish-report', state: 'skipped', thread: null, answer: null, reason: 'The mobile check failed.' },
          ]
          const document = {
            format: 'notrecode.threads.export',
            version: 1,
            exportedAt: at + 2000,
            thread: {
              id: 'review',
              title: 'Release checks',
              project: null,
              createdBy: human,
              createdAt: at,
              updatedAt: at + 2000,
              archivedAt: null,
              forkedFrom: null,
              importedFrom: null,
            },
            messages: [
              {
                id: 'q',
                thread: 'review',
                seq: 1,
                parts: [{ _tag: 'Text', text: 'Check navigation, keyboard access and mobile layout before publishing the report.' }],
                author: human,
                onBehalfOf: null,
                correlationId: 'q',
                at,
              },
              {
                id: 'a',
                thread: 'review',
                seq: 2,
                author: agent,
                onBehalfOf: null,
                correlationId: 'a',
                at: at + 1000,
                parts: [
                  {
                    _tag: 'ToolCall',
                    tool: 'workflows.run',
                    callId: 'checks',
                    input: { steps: steps.map(step => ({ id: step.id, prompt: `Release checks: review ${step.id}` })) },
                  },
                  { _tag: 'ToolResult', callId: 'checks', output: { steps }, isError: false },
                  { _tag: 'Text', text: 'Navigation and keyboard checks passed. The mobile check failed, so I held the report.' },
                ],
              },
            ],
          }
          const parent = yield* Schema.decodeEffect(Imported)(
            yield* notreCli(home, ['ops', 'run', 'threads.import', JSON.stringify({ document, asNew: true }), '--json']),
          )
          for (const viewport of viewports) {
            // A cold dev server compiles the app inside `goto`; the 30 s default is what a loaded test host overruns.
            const page = yield* openAt(viewport, `/?thread=${encodeURIComponent(parent.id)}`, { navigationTimeout: 90_000 })
            yield* seeVisible(page, '[data-workflow] [data-status="failed"]', 30000)
            const card = page.locator('[data-workflow]')
            yield* seeVisible(page, '[data-workflow] :text-is("Failed 1 of 4")')
            yield* seeVisible(page, '[data-workflow] :text-is("Release checks: review navigation")')
            assert.strictEqual(yield* Effect.promise(() => card.locator('li').count()), 4)
            assert.strictEqual(yield* Effect.promise(() => card.locator('button').count()), 3)
            const first = card.getByRole('button', { name: 'Open thread: navigation, Done' })
            yield* paths.shoot(page, `workflow-card-${viewport.name}.png`)
            yield* Effect.promise(() => first.press('Enter'))
            yield* Effect.promise(() => page.waitForURL(url => url.searchParams.get('thread') === child.id, { timeout: 10000 }))
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      liveTimeout,
    )
  })
})
