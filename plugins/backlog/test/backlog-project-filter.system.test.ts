import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { openSession, platform, runPageCommand, seeText, seeVisible, shootInto } from '@notrecode/web-plugin/testing'

/**
 * The board's project filter in Chromium, at 1280 and 390 px: a card names its project, the header keeps one project's
 * items, the link keeps the choice, the item page moves an item to another project, and a board opened from a chosen
 * project's bubble starts on it.
 *
 * Screenshots under `plugins/backlog/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const Item = Schema.Struct({ id: Schema.String, project: Schema.NullOr(Schema.String) })

interface NewItem {
  readonly title: string
  readonly project?: string
  readonly priority?: 'high'
  readonly tags?: ReadonlyArray<string>
}

describe('web: the board’s project filter', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps one project’s items at 1280 and 390, the item page changes an item’s project, and a board opened from a project starts on it',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const shoot = shootInto({ directory: path.join(import.meta.dirname, '..', 'artifacts') })
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'backlog-project-filter-' })
          const website = path.join(root, 'website')
          const viewer = path.join(root, 'scene-viewer')
          yield* Effect.forEach([website, viewer], folder => fs.makeDirectory(folder))
          const session = yield* openSession(JSON.stringify([]), { devArgs: ['--project', website], env: { NOTRECODE_WEB_OWNER: '1' } })
          yield* session.invoke('plugins.enable', { id: 'backlog' })
          yield* session.invoke('projects.add', { path: website })
          yield* session.invoke('projects.add', { path: viewer })
          const create = (input: NewItem) =>
            session.invoke('backlog.create', { status: 'todo', ...input }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Item)))
          const pricing = yield* create({ title: 'New pricing page', project: website, priority: 'high' })
          yield* create({ title: 'Draw shadows under moving objects', project: viewer, tags: ['rendering'] })
          yield* create({ title: 'Renew the domain name' })

          for (const viewport of [
            { name: 'desktop', width: 1280, height: 800 },
            { name: 'phone', width: 390, height: 844, touch: true },
          ]) {
            const page = yield* session.openAt(viewport, '/?view=backlog.board')
            const card = (title: string) => page.locator('#backlog-column-todo').getByText(title, { exact: true })
            yield* seeVisible(page, '#backlog-project', 30_000)
            yield* Effect.promise(() => card('Renew the domain name').waitFor({ timeout: 10_000 }))
            yield* seeVisible(page, `[data-item-project="${viewer}"]`, 10_000)
            const field = yield* Effect.promise(() => page.locator('#backlog-project').boundingBox())
            assert.isNotNull(field)
            assert.isAtMost(field.x + field.width, viewport.width, 'the filter stays inside the header')
            yield* shoot(page, `backlog-${viewport.name}-14-projects.png`)

            yield* Effect.promise(() => page.locator('#backlog-project').click())
            yield* Effect.promise(() => page.getByRole('option', { name: 'website', exact: true }).click())
            yield* Effect.promise(() => card('Renew the domain name').waitFor({ state: 'detached', timeout: 10_000 }))
            assert.strictEqual(yield* Effect.promise(() => card('Draw shadows under moving objects').count()), 0)
            assert.include(decodeURIComponent(page.url()), `project=${website}`, 'the link keeps the project')
            yield* shoot(page, `backlog-${viewport.name}-15-one-project.png`)
            yield* Effect.promise(() => page.reload())
            yield* Effect.promise(() => card('New pricing page').waitFor({ timeout: 30_000 }))
            assert.strictEqual(yield* Effect.promise(() => card('Renew the domain name').count()), 0, 'a reload keeps the filter')

            yield* Effect.promise(() => card('New pricing page').click())
            yield* seeVisible(page, '#backlog-item-project', 10_000)
            yield* shoot(page, `backlog-${viewport.name}-16-item-project.png`)
            if (viewport.name === 'desktop') {
              yield* Effect.promise(() => page.locator('#backlog-item-project').click())
              yield* Effect.promise(() => page.locator(`#backlog-item-project-popup [data-folder-option="pick:${viewer}"]`).click())
              yield* Effect.promise(() => page.locator('#backlog-item-project').getByText('scene-viewer').waitFor({ timeout: 10_000 }))
              const moved = (yield* Schema.decodeUnknownEffect(Schema.Struct({ item: Item }))(yield* session.invoke('backlog.get', { id: pricing.id }))).item
              assert.strictEqual(moved.project, viewer)
              yield* session.invoke('backlog.update', { id: pricing.id, project: website })
            }
            yield* Effect.promise(() => page.close())
          }

          // The page on a project (its bubble chosen): the board opens on that project's items.
          yield* session.invoke('plugins.enable', { id: 'bubblify' })
          const page = yield* session.openAt({ name: 'desktop', width: 1280, height: 800 }, '/')
          yield* runPageCommand({ page, command: 'page.layout.projectscope', input: { on: true } })
          const bubble = `[data-bubblify="rail"] [data-project-bubble="${viewer}"]`
          yield* seeVisible(page, bubble, 30_000)
          yield* Effect.promise(() => page.locator(bubble).click())
          yield* runPageCommand({ page, command: 'page.panel.open', input: { kind: 'backlog.board' } })
          yield* seeText(page, '#backlog-project', 'scene-viewer')
          yield* Effect.promise(() => page.locator('#backlog-column-todo').getByText('Draw shadows under moving objects', { exact: true }).waitFor())
          assert.strictEqual(yield* Effect.promise(() => page.locator('#backlog-column-todo').getByText('New pricing page', { exact: true }).count()), 0)
          assert.deepStrictEqual(session.pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // One dev process and one Chromium, opened at two widths.
      120_000,
    )
  })
})
