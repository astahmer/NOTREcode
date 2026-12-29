import { assert, describe, it } from '@effect/vitest'
import { jj } from '@notrecode/kernel-test/child'
import { openSession, openStatus, platform, seeAttached, seeText, type Viewport, waitStep } from '@notrecode/web-testing'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * How far a thread's workspace is behind its base (VISION 10.62), on the real app: one scratch jj project whose `main`
 * moved two revisions on, and four threads that are both ahead and behind, behind only, ahead only, and neither. Beside
 * the conversation the Changes card says it; folded away, the header's chip does; on a phone that chip is in the ⋯ and
 * the card is Status' strip. `NOTRECODE_SCREENSHOTS=1` writes `plugins/workspace/artifacts/behind-base/`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const Created = Schema.Struct({ id: Schema.String })
const CreatedWorkspace = Schema.Struct({ path: Schema.String })

/** What each thread's places say; null: the chip is not drawn. */
const cases = [
  { key: 'both', title: 'Ahead and behind', ahead: 1, stale: true, chip: '1 to land · 2 behind', fact: '1 into main · 2 behind', line: '1 to land · 2 behind' },
  { key: 'behind', title: 'Behind only', ahead: 0, stale: true, chip: '2 behind', fact: 'Nothing · 2 behind main', line: '0 to land · 2 behind' },
  { key: 'ahead', title: 'Ahead only', ahead: 1, stale: false, chip: '1 to land', fact: '1 revision into main', line: '1 to land' },
  { key: 'neither', title: 'Up to date', ahead: 0, stale: false, chip: null, fact: 'Up to date with main', line: '0 to land' },
] as const

const words = (text: string) => text.replace(/\s+/gu, ' ').trim()

describe('web: how far a workspace is behind its base', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'is said in the Changes card, the header chip and the phone’s ⋯, and nowhere at 0',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-behind-base-' }))
          const project = path.join(root, 'project')
          yield* fs.makeDirectory(project)
          yield* jj({ args: ['git', 'init'], cwd: project })
          yield* fs.writeFileString(path.join(project, 'app.ts'), 'export const app = 1\n')
          yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
          yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
          yield* jj({ args: ['new'], cwd: project })

          const artifacts = path.resolve(import.meta.dirname, '..', 'artifacts')
          yield* fs.makeDirectory(path.join(artifacts, 'behind-base'), { recursive: true })
          const { open, openAt, paths, pageErrors, invoke } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]), {
            devArgs: ['--project', project],
            artifacts,
            env: { NOTRECODE_WEB_OWNER: '1' },
          })
          yield* Effect.flatMap(open(viewports[0] ?? { name: 'desktop', width: 1280, height: 800 }), first => Effect.promise(() => first.close()))

          const threads = new Map<string, string>()
          const make = (one: (typeof cases)[number]) =>
            Effect.gen(function* () {
              const thread = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: one.title, project })).id
              yield* invoke('messages.send', { thread, parts: [{ _tag: 'Text', text: one.title }] })
              const workspace = Schema.decodeUnknownSync(CreatedWorkspace)(yield* invoke('workspaces.create', { thread, project })).path
              if (one.ahead > 0) yield* fs.writeFileString(path.join(workspace, `${one.key}.ts`), 'export const work = true\n')
              threads.set(one.key, thread)
            })
          yield* Effect.forEach(
            cases.filter(one => one.stale),
            make,
          )
          for (const name of ['first', 'second']) {
            yield* jj({ args: ['new', 'main', '-m', `feat: ${name}`], cwd: project })
            yield* fs.writeFileString(path.join(project, `${name}.ts`), `export const ${name} = 1\n`)
            yield* jj({ args: ['bookmark', 'set', 'main', '-r', '@'], cwd: project })
          }
          yield* jj({ args: ['new'], cwd: project })
          yield* Effect.forEach(
            cases.filter(one => !one.stale),
            make,
          )

          for (const viewport of viewports)
            for (const one of cases) {
              const thread = threads.get(one.key) ?? ''
              const page = yield* openAt(viewport, `/?thread=${encodeURIComponent(thread)}`)
              const panel = `[data-thread-panel="${thread}"]`
              const shot = `behind-base/${one.key}-${viewport.name}`
              yield* seeAttached(page, `${panel} [aria-label="Thread actions"]`)
              if (viewport.name === 'desktop') {
                const card = `${panel} [data-context-card="workspace.changes"]`
                yield* seeText(page, card, one.line)
                yield* Effect.promise(() => page.locator(`${card} [aria-expanded="false"]`).first().click())
                yield* seeText(page, card, one.fact)
                yield* paths.shoot(page, `${shot}-card.png`)
                yield* Effect.promise(() => page.locator(`${panel} [data-part="context-fold"]`).click())
              } else {
                yield* openStatus(page, panel)
                yield* seeText(page, `${panel} [data-context-strip]`, one.line)
                yield* paths.shoot(page, `${shot}-status.png`)
                yield* Effect.promise(() => page.locator(`${panel} [data-ui-item="core:status"] button`).dispatchEvent('click'))
                yield* waitStep({ page, step: 'Status folds', locator: page.locator(`${panel} [data-part="thread-status"][data-open]`), state: 'detached' })
                yield* Effect.promise(() => page.locator(`${panel} [aria-label="Thread actions"]`).click())
              }
              const place = page.locator(viewport.name === 'desktop' ? `${panel} header` : '[data-tab-menu-chips]')
              const chip = place.locator('#workspace-land, #workspace-behind')
              if (one.chip === null) yield* seeAttached(page, '[data-workspace-chip="landed"]')
              else yield* Effect.promise(() => chip.waitFor({ state: 'visible' }))
              yield* paths.shoot(page, `${shot}-chip.png`)
              assert.deepStrictEqual((yield* Effect.promise(() => chip.allInnerTexts())).map(words), one.chip === null ? [] : [one.chip])
              if (one.chip !== null) {
                const box = yield* Effect.promise(() => chip.boundingBox())
                assert.isNotNull(box)
                assert.isAtLeast(box?.height ?? 0, viewport.touch === true ? 44 : 28)
                assert.isAtMost((box?.x ?? 0) + (box?.width ?? 0), viewport.width, 'the chip fits the page')
              }
              const pans = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
              assert.isAtMost(pans, 0, 'the page never pans sideways')
              if (one.key === 'behind') {
                // The chip opens the graph, where the base's new revisions are: by keyboard on a desktop, by a tap on a phone.
                yield* Effect.promise(() => (viewport.touch === true ? chip.tap() : chip.press('Enter')))
                yield* seeText(page, 'body', 'feat: second')
                yield* paths.shoot(page, `${shot}-graph.png`)
              }
              yield* Effect.promise(() => page.close())
            }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: boots the dev server and Chromium, makes a jj repository with four workspaces and opens eight pages.
      240_000,
    )
  })
})
